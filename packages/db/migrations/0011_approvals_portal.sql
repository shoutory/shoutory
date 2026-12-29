-- shoutory:baseline
-- approval policies and requests, comments, the client portal and share links

SET LOCAL check_function_bodies = false;

SET ROLE shoutory_definer;
CREATE FUNCTION app.add_portal_contact(p_ws uuid, p_email text, p_name text, p_locale text) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  made constant uuid := uuidv7();
BEGIN
  PERFORM set_config('app.job_purpose', 'portal_contact_add', true);
  IF p_ws IS NULL OR p_email IS NULL OR char_length(p_email) NOT BETWEEN 3 AND 320 OR p_locale IS NULL
     OR char_length(p_locale) NOT BETWEEN 2 AND 35 OR char_length(p_name) > 200 THEN
    RAISE EXCEPTION 'portal: invalid contact' USING ERRCODE = '22023';
  END IF;
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL OR NOT (p_ws = ANY (app.ws_ids()))
     OR NOT app.has_permission(p_ws, caller, 'portal.manage') THEN
    RAISE EXCEPTION 'portal: refused' USING ERRCODE = '42501';
  END IF;
  IF (SELECT count(*) FROM app.portal_contacts AS c WHERE c.workspace_id = p_ws) >= 500 THEN
    RAISE EXCEPTION 'portal: contact_cap' USING ERRCODE = '53400';
  END IF;
  BEGIN
    INSERT INTO app.portal_contacts (id, workspace_id, email, display_name, locale)
      VALUES (made, p_ws, p_email, p_name, p_locale);
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'portal: contact_exists' USING ERRCODE = 'SH409';
  END;
  PERFORM app.audit_insert('portal.contact_added', 'portal_contact', made::text, NULL, NULL,
    jsonb_build_object('locale', p_locale));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN made;
END
$$;

ALTER FUNCTION app.add_portal_contact(p_ws uuid, p_email text, p_name text, p_locale text) OWNER TO shoutory_definer;

CREATE FUNCTION app.apply_suggestion(p_ws uuid, p_comment uuid, p_expected uuid, p_snapshot jsonb, p_hash bytea) RETURNS TABLE(outcome text, version_id uuid, pending_changes uuid[])
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  home uuid;
  live uuid;
  cm record;
  shown text;
  written record;
  closed integer;
  locked uuid[];
BEGIN
  PERFORM set_config('app.job_purpose', 'post_save', true);
  PERFORM app.media_caller(p_ws, 3, false);
  PERFORM set_config('app.job_purpose', 'comment_apply', true);
  SELECT c.post_id INTO home FROM app.content_comments AS c WHERE c.workspace_id = p_ws AND c.id = p_comment;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'comment: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'post_save', true);
  -- Requests are locked before the post, the order every approval takes them in.
  locked := app.approval_lock_open(p_ws, home);
  SELECT p.current_version_id INTO live FROM app.posts AS p
    WHERE p.workspace_id = p_ws AND p.id = home AND p.deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'comment: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM app.post_variants AS v WHERE v.workspace_id = p_ws AND v.post_id = home FOR UPDATE;
  PERFORM set_config('app.job_purpose', 'comment_apply', true);
  SELECT c.* INTO cm FROM app.content_comments AS c WHERE c.workspace_id = p_ws AND c.id = p_comment FOR UPDATE;
  IF NOT FOUND OR cm.suggestion IS NULL OR cm.anchor IS NULL OR cm.applied_version_id IS NOT NULL
     OR cm.resolved_at IS NOT NULL OR cm.deleted_at IS NOT NULL THEN
    RAISE EXCEPTION 'comment: not_open_suggestion' USING ERRCODE = 'SH409';
  END IF;
  IF live IS DISTINCT FROM p_expected THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN QUERY SELECT 'stale'::text, live, '{}'::uuid[];
    RETURN;
  END IF;
  PERFORM set_config('app.job_purpose', 'post_save', true);
  SELECT e ->> 'text' INTO shown
    FROM app.post_versions AS v, jsonb_array_elements(v.snapshot -> 'draft' -> 'variants') AS e
    WHERE v.workspace_id = p_ws AND v.id = live AND e ->> 'channel_id' = cm.anchor -> 'variant' ->> 'channel_id'
      AND (e ->> 'locale') IS NOT DISTINCT FROM (cm.anchor -> 'variant' ->> 'locale') LIMIT 1;
  IF shown IS NULL OR substr(shown, (cm.anchor ->> 'start')::integer + 1,
       (cm.anchor ->> 'end')::integer - (cm.anchor ->> 'start')::integer) IS DISTINCT FROM cm.anchor ->> 'quote' THEN
    RAISE EXCEPTION 'comment: anchor_moved' USING ERRCODE = 'SH409';
  END IF;
  SELECT w.* INTO written FROM app.post_write_version(p_ws, home, p_expected, p_snapshot, p_hash, 'save') AS w;
  PERFORM app.approval_edit_supersede(p_ws, home, locked);
  PERFORM set_config('app.job_purpose', 'comment_apply', true);
  UPDATE app.content_comments AS c SET applied_version_id = written.version_id, resolved_at = clock_timestamp()
    WHERE c.workspace_id = p_ws AND c.id = p_comment AND c.applied_version_id IS NULL AND c.resolved_at IS NULL;
  GET DIAGNOSTICS closed = ROW_COUNT;
  IF closed = 0 THEN
    RAISE EXCEPTION 'comment: not_open_suggestion' USING ERRCODE = 'SH409';
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN QUERY SELECT written.outcome, written.version_id, written.pending_changes;
END
$$;

ALTER FUNCTION app.apply_suggestion(p_ws uuid, p_comment uuid, p_expected uuid, p_snapshot jsonb, p_hash bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.acting_user(actor uuid) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  person uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'acting_user', true);
  SELECT coalesce(
      (SELECT k.created_by_actor_ref FROM app.api_keys AS k WHERE k.id = acting_user.actor),
      (SELECT g.user_id FROM app.oauth_workspace_grants AS g WHERE g.id = acting_user.actor),
      -- The key or the app is gone; the record of who it acted for is not.
      (SELECT h.user_id FROM app.agent_people AS h WHERE h.agent_id = acting_user.actor LIMIT 1))
    INTO person;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN coalesce(person, acting_user.actor);
END
$$;

ALTER FUNCTION app.acting_user(actor uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.approval_admission_check(p_ws uuid, p_variant uuid, p_kind text) RETURNS TABLE(blocked boolean, grant_id uuid)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  live record;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  blocked := false;
  grant_id := NULL;
  IF app.approval_needs_grant(p_ws, p_variant, p_kind) THEN
    PERFORM 1 FROM app.post_variants AS v WHERE v.workspace_id = p_ws AND v.id = p_variant FOR NO KEY UPDATE;
    SELECT g.id, g.fingerprint INTO live FROM app.approval_grants AS g
      WHERE g.workspace_id = p_ws AND g.variant_id = p_variant AND g.kind = p_kind AND g.consumed_at IS NULL
        AND g.revoked_at IS NULL FOR UPDATE;
    IF FOUND AND live.fingerprint = app.approval_fingerprint_for(p_ws, p_variant, p_kind, NULL) THEN
      grant_id := live.id;
    ELSE
      IF FOUND THEN
        UPDATE app.approval_grants AS g SET revoked_at = clock_timestamp(), revoke_reason = 'fingerprint_mismatch'
          WHERE g.workspace_id = p_ws AND g.id = live.id;
      END IF;
      UPDATE app.post_variants AS v SET schedule_state = 'needs_approval', updated_at = clock_timestamp()
        WHERE v.workspace_id = p_ws AND v.id = p_variant AND v.schedule_state = 'scheduled';
      INSERT INTO app.outbox (workspace_id, type, payload)
        VALUES (p_ws, 'approval.admission_blocked', jsonb_build_object('variant_id', p_variant));
      blocked := true;
    END IF;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN NEXT;
END
$$;

ALTER FUNCTION app.approval_admission_check(p_ws uuid, p_variant uuid, p_kind text) OWNER TO shoutory_definer;

CREATE FUNCTION app.approval_bulk_decide(p_ws uuid, p_requests uuid[], p_request_id text, p_ip bytea) RETURNS TABLE(request_id uuid, outcome text, sqlstate text, message text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  eligible uuid[];
  item uuid;
  kind_of text;
  done record;
  code text;
  msg text;
  answers jsonb := '[]';
  decided jsonb := '[]';
  entry jsonb;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL OR p_ws IS NULL OR NOT (p_ws = ANY (app.ws_ids())) THEN
    RAISE EXCEPTION 'approval: refused' USING ERRCODE = '42501';
  END IF;
  IF p_requests IS NULL OR cardinality(p_requests) NOT BETWEEN 1 AND 25 THEN
    RAISE EXCEPTION 'approval: refused' USING ERRCODE = '22023';
  END IF;
  -- Every lock an item takes is taken here in rank order, so two calls over the same requests in opposite order wait for
  -- each other and never deadlock: the policy, the requests by id, then the posts and their variants by id.
  PERFORM 1 FROM app.approval_policies AS x WHERE x.workspace_id = p_ws AND x.active FOR SHARE;
  eligible := ARRAY(SELECT x.id FROM app.approval_requests AS x
    WHERE x.workspace_id = p_ws AND x.id = ANY (p_requests) ORDER BY x.id FOR UPDATE);
  eligible := ARRAY(SELECT x.id FROM app.approval_requests AS x
    WHERE x.workspace_id = p_ws AND x.id = ANY (eligible) AND x.state = 'open' AND x.kind = 'publish');
  PERFORM 1 FROM app.posts AS p WHERE p.workspace_id = p_ws
    AND p.id IN (SELECT x.post_id FROM app.approval_requests AS x WHERE x.workspace_id = p_ws AND x.id = ANY (eligible))
    ORDER BY p.id FOR NO KEY UPDATE;
  PERFORM 1 FROM app.post_variants AS v WHERE v.workspace_id = p_ws
    AND v.id IN (SELECT k::uuid FROM app.approval_requests AS x, jsonb_object_keys(x.variant_fingerprints) AS k
      WHERE x.workspace_id = p_ws AND x.id = ANY (eligible))
    ORDER BY v.id FOR NO KEY UPDATE;
  FOREACH item IN ARRAY p_requests LOOP
    SELECT x.kind INTO kind_of FROM app.approval_requests AS x WHERE x.workspace_id = p_ws AND x.id = item;
    IF FOUND AND kind_of <> 'publish' THEN
      answers := answers || jsonb_build_object('request_id', item, 'outcome', 'not_publish');
      CONTINUE;
    END IF;
    BEGIN
      SELECT d.* INTO done FROM app.approval_decide(p_ws, item, 'member', caller, NULL, NULL, NULL, 'approve', NULL,
        NULL) AS d;
      answers := answers || jsonb_build_object('request_id', item, 'outcome', done.outcome);
      IF done.outcome <> 'stale_version' THEN
        decided := decided || jsonb_build_object('request_id', item, 'outcome', done.outcome,
          'step_no', done.decided_step, 'post_id', done.decided_post);
      END IF;
    EXCEPTION
      WHEN SQLSTATE 'SH403' OR SQLSTATE 'SH409' OR SQLSTATE 'SH422' OR SQLSTATE '22023' OR SQLSTATE '42501' THEN
        GET STACKED DIAGNOSTICS code = RETURNED_SQLSTATE, msg = MESSAGE_TEXT;
        IF msg NOT LIKE 'approval: %' THEN
          RAISE;
        END IF;
        answers := answers || jsonb_build_object('request_id', item, 'outcome', 'refused', 'sqlstate', code,
          'message', msg);
    END;
  END LOOP;
  FOR entry IN SELECT e.value FROM jsonb_array_elements(decided) WITH ORDINALITY AS e (value, ord) ORDER BY e.ord LOOP
    PERFORM app.audit_insert('approval.decided', 'approval_request', entry ->> 'request_id', p_request_id, p_ip,
      jsonb_build_object('decision', 'approve', 'step_no', entry -> 'step_no', 'outcome', entry ->> 'outcome',
        'post_id', entry ->> 'post_id'));
  END LOOP;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN QUERY SELECT (e.value ->> 'request_id')::uuid, e.value ->> 'outcome', e.value ->> 'sqlstate',
      e.value ->> 'message'
    FROM jsonb_array_elements(answers) WITH ORDINALITY AS e (value, ord) ORDER BY e.ord;
END
$$;

ALTER FUNCTION app.approval_bulk_decide(p_ws uuid, p_requests uuid[], p_request_id text, p_ip bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.approval_consume_grant(p_ws uuid, p_grant uuid, p_operation uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  UPDATE app.approval_grants AS g SET consumed_at = clock_timestamp(), consumed_by_operation_id = p_operation
    WHERE g.workspace_id = p_ws AND g.id = p_grant AND g.consumed_at IS NULL AND g.revoked_at IS NULL;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.approval_consume_grant(p_ws uuid, p_grant uuid, p_operation uuid) OWNER TO shoutory_definer;

-- The posts of the list that need approval to publish. The bound is one page of the calendar.
CREATE FUNCTION app.approval_covered_posts(p_ws uuid, p_posts uuid[]) RETURNS SETOF uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF app.principal_kind() IN ('user', 'service') AND NOT (p_ws = ANY (app.ws_ids())) THEN
    RAISE EXCEPTION 'approval: refused' USING ERRCODE = '42501';
  END IF;
  IF cardinality(p_posts) > 1001 THEN
    RAISE EXCEPTION 'approval: at most 1001 posts' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  -- With no active policy and no supervised agent the rule answers 'none' for every post.
  IF EXISTS (SELECT 1 FROM app.approval_policies AS x WHERE x.workspace_id = p_ws AND x.active)
      OR EXISTS (SELECT 1 FROM app.agent_policies AS a WHERE a.workspace_id = p_ws AND a.mode = 'supervised') THEN
    -- Any version that could still go out: each target not yet published, and the current one. Posts that agree in
    -- all the rule reads get one answer, so it is asked once for each such group.
    RETURN QUERY
      SELECT DISTINCT unnest(g.posts) FROM (
          SELECT array_agg(p.id) AS posts, f.created_by AS second
          FROM (SELECT v.post_id, coalesce(v.frozen_version_id, x.current_version_id) AS version_id
              FROM app.post_variants AS v JOIN app.posts AS x ON x.workspace_id = v.workspace_id AND x.id = v.post_id
              WHERE v.workspace_id = p_ws AND v.post_id = ANY (p_posts) AND v.published_at IS NULL
            UNION
            SELECT x.id, x.current_version_id FROM app.posts AS x
              WHERE x.workspace_id = p_ws AND x.id = ANY (p_posts)) AS s
          JOIN app.posts AS p ON p.workspace_id = p_ws AND p.id = s.post_id
          LEFT JOIN app.post_versions AS f ON f.workspace_id = p_ws AND f.id = s.version_id
          GROUP BY p.origin, CASE WHEN p.author_kind = 'service' THEN p.origin_principal ELSE p.author_id END,
            f.created_by, p.approval_asked_by) AS g
        WHERE app.approval_coverage(p_ws, g.posts[1], 'publish', g.second) <> 'none';
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.approval_covered_posts(p_ws uuid, p_posts uuid[]) OWNER TO shoutory_definer;

CREATE FUNCTION app.approval_covers(p_ws uuid, p_post uuid) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
BEGIN
  RETURN EXISTS (SELECT 1 FROM app.approval_covered_posts(p_ws, ARRAY[p_post]));
END
$$;

ALTER FUNCTION app.approval_covers(p_ws uuid, p_post uuid) OWNER TO shoutory_definer;

-- A person marked as needing approval. A stored mark on someone who holds the admin codes is ignored.
CREATE FUNCTION app.approval_marked(p_ws uuid, p_user uuid) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  marked boolean;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  marked := EXISTS (SELECT 1 FROM app.workspace_members AS m
      WHERE m.workspace_id = p_ws AND m.user_id = p_user AND m.needs_approval)
    AND NOT app.admin_codes() <@ app.member_permissions(p_ws, p_user);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN marked;
END
$$;

ALTER FUNCTION app.approval_marked(p_ws uuid, p_user uuid) OWNER TO shoutory_definer;

-- The one answer to "does this need a second person, and which": the policy's steps, an Owner or Admin, or nobody.
-- The writers are the post's author and the second one given: who saved the version that goes out, or who asks to
-- edit or delete. A post sent for approval needs the policy's steps whatever its writers and origin.
CREATE FUNCTION app.approval_coverage(p_ws uuid, p_post uuid, p_kind text, p_second uuid) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  post record;
  supervised boolean;
  marked boolean;
  answer text;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  SELECT p.origin, CASE WHEN p.author_kind = 'service' THEN p.origin_principal ELSE p.author_id END AS author,
      p.approval_asked_by IS NOT NULL AS asked, p.approval_asked_by AS asker INTO post
    FROM app.posts AS p WHERE p.workspace_id = p_ws AND p.id = p_post;
  SELECT coalesce(bool_or(EXISTS (SELECT 1 FROM app.agent_policies AS a WHERE a.workspace_id = p_ws
        AND a.mode = 'supervised' AND (a.api_key_id = w.id OR a.oauth_grant_id = w.id))), false),
      coalesce(bool_or(app.approval_marked(p_ws, app.acting_user(w.id))), false)
    INTO supervised, marked FROM unnest(ARRAY[post.author, p_second]) AS w (id) WHERE w.id IS NOT NULL;
  -- A supervised agent that sent the post out is counted too: with no policy its step is what holds the post.
  IF p_kind = 'publish' AND EXISTS (SELECT 1 FROM app.agent_policies AS a WHERE a.workspace_id = p_ws
      AND a.mode = 'supervised' AND (a.api_key_id = post.asker OR a.oauth_grant_id = post.asker)) THEN
    supervised := true;
  END IF;
  answer := CASE
    WHEN (post.asked OR supervised OR marked) AND EXISTS (SELECT 1 FROM app.approval_policies AS x
        WHERE x.workspace_id = p_ws AND x.active
        AND (post.asked OR x.covered_origins IS NULL OR post.origin = ANY (x.covered_origins))
        AND (p_kind <> 'delete' OR x.deletes_need_approval)) THEN 'policy'
    WHEN supervised THEN 'owner_or_admin'
    ELSE 'none' END;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN answer;
END
$$;

ALTER FUNCTION app.approval_coverage(p_ws uuid, p_post uuid, p_kind text, p_second uuid) OWNER TO shoutory_definer;

-- The people who may not decide this post: whoever stands behind a writer that makes it wait, and whoever stands behind
-- the one who sent it for approval. The writers are the ones approval_coverage reads. Their agents never decide it; a
-- person who holds the admin codes may still decide in person what their own supervised agent wrote.
CREATE FUNCTION app.approval_barred(p_ws uuid, p_post uuid, p_second uuid, p_agent boolean, p_asker boolean DEFAULT true) RETURNS uuid[]
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  author uuid;
  asker uuid;
  barred uuid[];
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  SELECT CASE WHEN p.author_kind = 'service' THEN p.origin_principal ELSE p.author_id END, p.approval_asked_by
    INTO author, asker FROM app.posts AS p WHERE p.workspace_id = p_ws AND p.id = p_post;
  -- Whoever sent the post out by their own hand, or with an agent that is not supervised, never decides it.
  SELECT coalesce(array_agg(h.holder), '{}') INTO barred
    FROM unnest(ARRAY[author, p_second, asker], ARRAY[false, false, true]) AS w (id, asked)
    CROSS JOIN LATERAL (SELECT app.acting_user(w.id) AS holder, EXISTS (SELECT 1 FROM app.agent_policies AS a
      WHERE a.workspace_id = p_ws AND a.mode = 'supervised' AND (a.api_key_id = w.id OR a.oauth_grant_id = w.id))
      AS supervised) AS h
    WHERE w.id IS NOT NULL AND ((p_asker AND w.asked AND NOT h.supervised) OR app.approval_marked(p_ws, h.holder)
      OR (h.supervised AND (p_agent OR NOT app.admin_codes() <@ app.member_permissions(p_ws, h.holder))));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN barred;
END
$$;

ALTER FUNCTION app.approval_barred(p_ws uuid, p_post uuid, p_second uuid, p_agent boolean, p_asker boolean) OWNER TO shoutory_definer;

-- A target sent over its agent's daily cap waits until the budget is decided and its grant used. A target the request
-- does not name is not held by it.
CREATE FUNCTION app.approval_budget_waiting(p_ws uuid[], p_variants uuid[]) RETURNS TABLE(ws uuid, variant uuid)
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  SELECT t.ws, t.variant FROM unnest(p_ws, p_variants) AS t (ws, variant)
    WHERE EXISTS (SELECT 1 FROM app.post_variants AS v
      JOIN app.approval_requests AS r ON r.workspace_id = v.workspace_id AND r.post_id = v.post_id
      WHERE v.workspace_id = t.ws AND v.id = t.variant AND r.kind = 'budget'
        AND r.variant_fingerprints ? t.variant::text
        AND (r.state = 'open' OR (r.state = 'approved' AND EXISTS (SELECT 1 FROM app.approval_grants AS g
          WHERE g.workspace_id = r.workspace_id AND g.request_id = r.id AND g.variant_id = t.variant
            AND g.consumed_at IS NULL AND g.revoked_at IS NULL))))
$$;

ALTER FUNCTION app.approval_budget_waiting(p_ws uuid[], p_variants uuid[]) OWNER TO shoutory_definer;

CREATE FUNCTION app.approval_budget_held(p_ws uuid, p_variant uuid) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  held boolean;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  held := EXISTS (SELECT 1 FROM app.approval_budget_waiting(ARRAY[p_ws], ARRAY[p_variant]));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN held;
END
$$;

ALTER FUNCTION app.approval_budget_held(p_ws uuid, p_variant uuid) OWNER TO shoutory_definer;

-- Who may take back an ask: a signed-in holder of the admin codes, or the person who stands behind it while they are
-- not marked. A key or an agent never does.
CREATE FUNCTION app.approval_may_cancel(p_ws uuid, p_asker uuid) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  may boolean := false;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  IF app.principal_kind() = 'user' AND caller IS NOT NULL THEN
    may := coalesce(app.admin_codes() <@ app.member_permissions(p_ws, caller)
      OR (app.acting_user(p_asker) = caller AND NOT app.approval_marked(p_ws, caller)), false);
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN may;
END
$$;

ALTER FUNCTION app.approval_may_cancel(p_ws uuid, p_asker uuid) OWNER TO shoutory_definer;

-- Records who sent the post for approval. The caller holds the post. A later ask takes the first one over only when
-- this person could have taken it back.
CREATE FUNCTION app.approval_ask_set(p_ws uuid, p_post uuid, p_needs_policy boolean) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  present uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  IF p_needs_policy
      AND NOT EXISTS (SELECT 1 FROM app.approval_policies AS x WHERE x.workspace_id = p_ws AND x.active) THEN
    RAISE EXCEPTION 'approval: no_approval_policy' USING ERRCODE = 'SH409';
  END IF;
  SELECT p.approval_asked_by INTO present FROM app.posts AS p
    WHERE p.workspace_id = p_ws AND p.id = p_post FOR NO KEY UPDATE;
  IF present IS NULL OR app.approval_may_cancel(p_ws, present) THEN
    UPDATE app.posts AS p SET approval_asked_by = app.principal_id(), updated_at = clock_timestamp()
      WHERE p.workspace_id = p_ws AND p.id = p_post;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.approval_ask_set(p_ws uuid, p_post uuid, p_needs_policy boolean) OWNER TO shoutory_definer;

-- What turning the policy off does to each waiting variant: a post that was sent for approval, or that a supervised
-- agent wrote, goes back to draft, and the rest goes out at its time. One held by its budget request stays held, unless
-- the post was sent for approval.
CREATE FUNCTION app.approval_off_plan(p_ws uuid) RETURNS TABLE(post_id uuid, variant_id uuid, to_draft boolean)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  RETURN QUERY SELECT v.post_id, v.id, p.approval_asked_by IS NOT NULL OR EXISTS (SELECT 1 FROM app.agent_policies AS a
      WHERE a.workspace_id = p_ws AND a.mode = 'supervised'
        AND (ARRAY[a.api_key_id, a.oauth_grant_id] && ARRAY[
          CASE WHEN p.author_kind = 'service' THEN p.origin_principal ELSE p.author_id END,
          (SELECT f.created_by FROM app.post_versions AS f
            WHERE f.workspace_id = p_ws AND f.id = coalesce(v.frozen_version_id, p.current_version_id))]))
    FROM app.post_variants AS v
    JOIN app.posts AS p ON p.workspace_id = v.workspace_id AND p.id = v.post_id
    WHERE v.workspace_id = p_ws AND v.schedule_state = 'needs_approval' AND p.deleted_at IS NULL
      AND (p.approval_asked_by IS NOT NULL OR NOT EXISTS (SELECT 1 FROM app.approval_requests AS b
        WHERE b.workspace_id = p_ws AND b.post_id = v.post_id AND b.kind = 'budget' AND b.state = 'open'
          AND b.variant_fingerprints ? v.id::text));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.approval_off_plan(p_ws uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.approval_deactivate_apply(p_ws uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  affected uuid[];
  releasing uuid[];
  drafting uuid[];
  moved uuid;
  ended record;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  PERFORM app.approval_lock_policy(p_ws);
  PERFORM 1 FROM app.approval_requests AS x WHERE x.workspace_id = p_ws AND x.state IN ('open', 'changes_requested')
    ORDER BY x.id FOR UPDATE;
  affected := ARRAY(SELECT v.post_id FROM app.post_variants AS v
    WHERE v.workspace_id = p_ws AND v.schedule_state = 'needs_approval'
    UNION SELECT p.id FROM app.posts AS p WHERE p.workspace_id = p_ws AND p.approval_asked_by IS NOT NULL);
  PERFORM 1 FROM app.posts AS p WHERE p.workspace_id = p_ws AND p.id = ANY (affected) ORDER BY p.id
    FOR NO KEY UPDATE;
  PERFORM 1 FROM app.post_variants AS v WHERE v.workspace_id = p_ws AND v.post_id = ANY (affected) ORDER BY v.id
    FOR NO KEY UPDATE;
  -- What the plan leaves out waits on a budget request, which is not the policy's and stays open.
  SELECT coalesce(array_agg(o.variant_id) FILTER (WHERE NOT o.to_draft), '{}'),
      coalesce(array_agg(o.variant_id) FILTER (WHERE o.to_draft), '{}')
    INTO releasing, drafting FROM app.approval_off_plan(p_ws) AS o;
  -- A post sent for approval goes back to draft, so its budget request has nothing left to hold.
  FOR ended IN
    UPDATE app.approval_requests AS x SET state = 'invalidated', closed_reason = 'policy_changed',
        updated_at = clock_timestamp()
      WHERE x.workspace_id = p_ws AND x.state IN ('open', 'changes_requested')
        AND (x.kind <> 'budget' OR EXISTS (SELECT 1 FROM app.posts AS p
          WHERE p.workspace_id = p_ws AND p.id = x.post_id AND p.approval_asked_by IS NOT NULL))
      RETURNING x.id, x.post_id
  LOOP
    INSERT INTO app.outbox (workspace_id, type, payload)
      VALUES (p_ws, 'approval.invalidated',
        jsonb_build_object('request_id', ended.id, 'post_id', ended.post_id, 'reason', 'policy_changed'));
  END LOOP;
  UPDATE app.post_variants AS v SET schedule_state = 'scheduled', updated_at = clock_timestamp()
    WHERE v.workspace_id = p_ws AND v.id = ANY (releasing);
  FOR moved IN SELECT DISTINCT v.post_id FROM app.post_variants AS v
    WHERE v.workspace_id = p_ws AND v.id = ANY (drafting) ORDER BY v.post_id
  LOOP
    PERFORM app.approval_variants_to_draft(p_ws, moved, drafting);
  END LOOP;
  UPDATE app.posts AS p SET approval_asked_by = NULL
    WHERE p.workspace_id = p_ws AND p.approval_asked_by IS NOT NULL;
  -- An agent's channel let go here may hold no unit yet.
  FOR moved IN SELECT DISTINCT v.post_id FROM app.post_variants AS v
    WHERE v.workspace_id = p_ws AND v.id = ANY (releasing) ORDER BY v.post_id
  LOOP
    PERFORM app.agent_budget_ask(p_ws, moved);
  END LOOP;
  UPDATE app.posts AS p SET status = 'scheduled', updated_at = clock_timestamp()
    WHERE p.workspace_id = p_ws AND p.id = ANY (affected) AND p.status IN ('in_review', 'changes_requested')
      AND NOT EXISTS (SELECT 1 FROM app.post_variants AS v WHERE v.workspace_id = p_ws AND v.post_id = p.id
        AND v.schedule_state = 'needs_approval');
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.approval_deactivate_apply(p_ws uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.approval_decidable_count(p_ws uuid) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  decidable integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL OR NOT (p_ws = ANY (app.ws_ids())) THEN
    RAISE EXCEPTION 'approval: refused' USING ERRCODE = '42501';
  END IF;
  WITH open AS (
    SELECT x.id, x.cycle, x.current_step, x.post_id,
      CASE WHEN x.kind IN ('edit', 'delete') THEN x.requested_by ELSE own.created_by END AS second,
      (SELECT e FROM jsonb_array_elements(x.step_plan) AS e WHERE (e ->> 'step_no')::integer = x.current_step) AS step
    FROM app.approval_requests AS x
    JOIN app.post_versions AS own ON own.workspace_id = x.workspace_id AND own.id = x.version_id
    WHERE x.workspace_id = p_ws AND x.state = 'open'
  ), asked AS MATERIALIZED (
    SELECT s.step, app.approval_step_candidates(p_ws, s.step) AS candidates
    FROM (SELECT DISTINCT o.step FROM open AS o) AS s
  )
  SELECT count(*)::integer INTO decidable
    FROM open AS o JOIN asked AS a ON a.step IS NOT DISTINCT FROM o.step
    WHERE caller = ANY (a.candidates)
      AND NOT caller = ANY (app.approval_barred(p_ws, o.post_id, o.second, false))
      AND NOT EXISTS (SELECT 1 FROM app.approval_decisions AS d WHERE d.workspace_id = p_ws
        AND d.request_id = o.id AND d.step_no = o.current_step AND d.cycle = o.cycle
        AND d.decider_kind = 'member' AND d.decider_id = caller
        AND d.decision IN ('approve', 'request_changes', 'reject'));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN decidable;
END
$$;

ALTER FUNCTION app.approval_decidable_count(p_ws uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.approval_decide(p_ws uuid, p_request uuid, p_kind text, p_decider uuid, p_grant uuid, p_claimed_name text, p_claimed_email text, p_decision text, p_note text, p_providers jsonb) RETURNS TABLE(outcome text, request_state text, decided_step integer, decided_post uuid, decided_id uuid)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  made constant uuid := uuidv7();
  req record;
  step jsonb;
  in_step boolean;
  identity uuid;
  result text;
  closing text;
  ended text;
  upcoming integer;
  second uuid;
  maker uuid;
  eff constant uuid := CASE WHEN p_kind = 'agent' THEN app.acting_user(p_decider) ELSE p_decider END;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  PERFORM 1 FROM app.approval_policies AS x WHERE x.workspace_id = p_ws AND x.active FOR SHARE;
  SELECT x.* INTO req FROM app.approval_requests AS x WHERE x.workspace_id = p_ws AND x.id = p_request FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'approval: refused' USING ERRCODE = '42501';
  END IF;
  IF req.state IN ('approved', 'changes_requested') THEN
    RAISE EXCEPTION 'approval: already_decided' USING ERRCODE = 'SH409';
  ELSIF req.state <> 'open' THEN
    RAISE EXCEPTION 'approval: request_not_open' USING ERRCODE = 'SH409';
  ELSIF req.kind = 'budget' THEN
    -- Only the budget decision takes it, by a person who holds the admin permissions.
    RAISE EXCEPTION 'approval: budget_needs_admin' USING ERRCODE = 'SH409';
  END IF;
  second := CASE WHEN req.kind IN ('edit', 'delete') THEN req.requested_by
    ELSE (SELECT f.created_by FROM app.post_versions AS f
      WHERE f.workspace_id = p_ws AND f.id = req.version_id) END;
  -- A link a member copied decides for the client, so that member is judged: only for work they could not send out
  -- themselves, which the asking alone is not.
  IF p_kind = 'portal' THEN
    SELECT g.created_by INTO maker FROM app.portal_grants AS g
      WHERE g.workspace_id = p_ws AND g.id = p_grant AND g.handed;
  END IF;
  IF (p_kind IN ('member', 'agent')
        AND eff = ANY (app.approval_barred(p_ws, req.post_id, second, p_kind = 'agent')))
     OR (maker IS NOT NULL AND maker = ANY (app.approval_barred(p_ws, req.post_id, second, false, false))) THEN
    RAISE EXCEPTION 'approval: self_approval_forbidden' USING ERRCODE = 'SH403';
  END IF;
  IF p_kind IN ('member', 'agent') AND EXISTS (SELECT 1 FROM app.approval_decisions AS d
      WHERE d.workspace_id = p_ws AND d.request_id = p_request AND d.cycle = req.cycle
        AND d.decision IN ('approve', 'request_changes', 'reject') AND d.decider_kind IN ('member', 'agent')
        AND (d.decider_kind = 'agent' OR p_kind = 'agent')
        AND CASE d.decider_kind WHEN 'agent' THEN d.acted_for ELSE d.decider_id END = eff
        AND NOT (d.decider_kind = p_kind AND d.decider_id = p_decider)) THEN
    RAISE EXCEPTION 'approval: one_decider' USING ERRCODE = 'SH403';
  END IF;
  SELECT e INTO step FROM jsonb_array_elements(req.step_plan) AS e WHERE (e ->> 'step_no')::integer = req.current_step;
  in_step := CASE
    WHEN p_kind = 'portal' THEN step ->> 'kind' = 'portal' AND step -> 'contacts' @> to_jsonb(p_decider::text)
    WHEN step ->> 'kind' = 'members' THEN step -> 'approvers' @> to_jsonb(eff::text)
    WHEN step ->> 'kind' = 'owner_or_admin' THEN true
    WHEN step ->> 'kind' = 'role' THEN EXISTS (SELECT 1 FROM app.workspace_members AS m
      JOIN app.roles AS ro ON ro.id = m.role_id
      WHERE m.workspace_id = p_ws AND m.user_id = eff AND m.status = 'active' AND ro.id = (SELECT w.id FROM app.role_by_key(p_ws, step ->> 'role_key') AS w))
    ELSE false END;
  IF NOT in_step THEN
    RAISE EXCEPTION 'approval: not_in_step' USING ERRCODE = 'SH403';
  ELSIF NOT (eff = ANY (app.approval_step_candidates(p_ws, step))) THEN
    RAISE EXCEPTION 'approval: role_lost' USING ERRCODE = 'SH403';
  END IF;
  IF EXISTS (SELECT 1 FROM app.approval_decisions AS d WHERE d.workspace_id = p_ws AND d.request_id = p_request
      AND d.step_no = req.current_step AND d.cycle = req.cycle AND d.decider_kind = p_kind AND d.decider_id = p_decider
      AND d.decision IN ('approve', 'request_changes', 'reject')) THEN
    RAISE EXCEPTION 'approval: already_decided' USING ERRCODE = 'SH409';
  END IF;
  PERFORM 1 FROM app.posts AS p WHERE p.workspace_id = p_ws AND p.id = req.post_id FOR NO KEY UPDATE;
  PERFORM 1 FROM app.post_variants AS v WHERE v.workspace_id = p_ws
    AND v.id IN (SELECT k::uuid FROM jsonb_object_keys(req.variant_fingerprints) AS k) ORDER BY v.id FOR NO KEY UPDATE;
  IF EXISTS (SELECT 1 FROM jsonb_each_text(req.variant_fingerprints) AS f
      LEFT JOIN app.post_variants AS v ON v.workspace_id = p_ws AND v.id = f.key::uuid
      WHERE v.id IS NULL OR (req.kind = 'publish' AND v.schedule_state <> 'needs_approval')
        OR app.approval_fingerprint_for(p_ws, f.key::uuid, req.kind,
          CASE WHEN req.kind = 'edit' THEN req.version_id END) IS DISTINCT FROM f.value) THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN QUERY SELECT 'stale_version'::text, req.state, req.current_step, req.post_id, NULL::uuid;
    RETURN;
  END IF;
  IF p_kind = 'portal' THEN
    identity := uuidv7();
    INSERT INTO app.portal_contact_identities (id, workspace_id, portal_contact_id, claimed_name, claimed_email)
      VALUES (identity, p_ws, p_decider, p_claimed_name, p_claimed_email);
  END IF;
  INSERT INTO app.approval_decisions (id, workspace_id, request_id, step_no, decider_kind, decider_id, decision, cycle,
      comment, claimed_identity_id, portal_grant_id, handed_by, acted_for)
    VALUES (made, p_ws, p_request, req.current_step, p_kind, p_decider, p_decision, req.cycle, p_note, identity,
      p_grant, maker, CASE WHEN p_kind = 'agent' THEN eff END);
  IF p_decision <> 'approve' THEN
    closing := CASE p_decision WHEN 'reject' THEN 'rejected' ELSE 'changes_requested' END;
    UPDATE app.approval_requests AS x SET state = 'changes_requested', closed_reason = closing,
        updated_at = clock_timestamp() WHERE x.workspace_id = p_ws AND x.id = p_request;
    UPDATE app.posts AS p SET status = 'changes_requested', updated_at = clock_timestamp()
      WHERE p.workspace_id = p_ws AND p.id = req.post_id AND p.status = 'in_review';
    result := closing;
  ELSIF (SELECT count(DISTINCT CASE d.decider_kind WHEN 'agent' THEN d.acted_for ELSE d.decider_id END)
      FROM app.approval_decisions AS d WHERE d.workspace_id = p_ws AND d.request_id = p_request
      AND d.step_no = req.current_step AND d.cycle = req.cycle AND d.decision = 'approve')
      < (step ->> 'min_approvals')::integer THEN
    result := 'recorded';
  ELSIF EXISTS (SELECT 1 FROM jsonb_array_elements(req.step_plan) AS e WHERE (e ->> 'step_no')::integer > req.current_step) THEN
    SELECT min((e ->> 'step_no')::integer) INTO upcoming FROM jsonb_array_elements(req.step_plan) AS e
      WHERE (e ->> 'step_no')::integer > req.current_step;
    UPDATE app.approval_requests AS x SET current_step = upcoming, updated_at = clock_timestamp()
      WHERE x.workspace_id = p_ws AND x.id = p_request;
    PERFORM app.approval_scope_rows(p_ws, req.post_id, req.version_id,
      (SELECT e FROM jsonb_array_elements(req.step_plan) AS e WHERE (e ->> 'step_no')::integer = upcoming));
    result := 'recorded';
  ELSE
    PERFORM app.approval_finalize(p_ws, p_request, p_providers);
    result := 'approved';
  END IF;
  INSERT INTO app.outbox (workspace_id, type, payload)
    VALUES (p_ws, 'approval.decided', jsonb_build_object('request_id', p_request, 'post_id', req.post_id,
      'decision', p_decision, 'step_no', req.current_step, 'outcome', result)
      || CASE WHEN maker IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('handed_by', maker) END);
  SELECT x.state INTO ended FROM app.approval_requests AS x WHERE x.workspace_id = p_ws AND x.id = p_request;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN QUERY SELECT result, ended, req.current_step, req.post_id, made;
END
$$;

ALTER FUNCTION app.approval_decide(p_ws uuid, p_request uuid, p_kind text, p_decider uuid, p_grant uuid, p_claimed_name text, p_claimed_email text, p_decision text, p_note text, p_providers jsonb) OWNER TO shoutory_definer;

CREATE FUNCTION app.approval_eligible(perms text[]) RETURNS boolean
    LANGUAGE sql IMMUTABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  SELECT 'approval.decide' = ANY (perms) OR 'posts.edit' = ANY (perms)
$$;

ALTER FUNCTION app.approval_eligible(perms text[]) OWNER TO shoutory_definer;

CREATE FUNCTION app.approval_finalize(p_ws uuid, p_request uuid, p_providers jsonb) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  req record;
  r record;
  element jsonb;
  secs integer;
  window_secs integer;
  held uuid;
  top record;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  -- The caller holds these locks; taking them again in rank order keeps the order checkable from this function alone.
  SELECT x.* INTO req FROM app.approval_requests AS x WHERE x.workspace_id = p_ws AND x.id = p_request FOR UPDATE;
  IF req.kind = 'budget' THEN
    req.kind := 'publish';
  END IF;
  IF req.kind <> 'publish' AND jsonb_typeof(p_providers) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'approval: refused' USING ERRCODE = '22023';
  END IF;
  PERFORM 1 FROM app.posts AS p WHERE p.workspace_id = p_ws AND p.id = req.post_id FOR NO KEY UPDATE;
  PERFORM 1 FROM app.post_variants AS v WHERE v.workspace_id = p_ws
    AND v.id IN (SELECT k::uuid FROM jsonb_object_keys(req.variant_fingerprints) AS k) ORDER BY v.id FOR NO KEY UPDATE;
  IF req.kind = 'publish' THEN
    PERFORM app.approval_finalize_publish(p_ws, p_request);
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN;
  END IF;
  FOR r IN
    SELECT v.id, v.channel_id, v.locale, v.published_at, v.schedule_state, v.presence, c.provider_id,
        EXISTS (SELECT 1 FROM app.operations AS o WHERE o.workspace_id = v.workspace_id AND o.variant_id = v.id
          AND o.state NOT IN ('published', 'failed', 'cancelled', 'missed', 'superseded_after_unknown_outcome')) AS busy
      FROM jsonb_object_keys(req.variant_fingerprints) AS k
      JOIN app.post_variants AS v ON v.workspace_id = p_ws AND v.id = k::uuid
      JOIN app.channels AS c ON c.workspace_id = v.workspace_id AND c.id = v.channel_id
      WHERE req.kind <> 'publish' ORDER BY v.id
  LOOP
    IF r.busy OR r.schedule_state IN ('held', 'in_progress') THEN
      RAISE EXCEPTION 'post: post_in_flight' USING ERRCODE = 'SH409';
    ELSIF r.published_at IS NULL OR r.presence <> 'present' THEN
      RAISE EXCEPTION 'post: not_published' USING ERRCODE = 'SH409';
    END IF;
    secs := (p_providers -> r.provider_id -> 'lease_seconds' ->> req.kind)::integer;
    IF secs IS NULL THEN
      RAISE EXCEPTION 'post: capability_missing' USING ERRCODE = 'SH422';
    END IF;
    window_secs := (p_providers -> r.provider_id ->> (req.kind || '_window_seconds'))::integer;
    IF window_secs IS NOT NULL AND clock_timestamp() > r.published_at + make_interval(secs => window_secs) THEN
      RAISE EXCEPTION 'post: %', req.kind || '_window_closed' USING ERRCODE = 'SH409';
    END IF;
    IF req.kind = 'edit' THEN
      SELECT e.value INTO element FROM app.post_versions AS pv,
          jsonb_array_elements(pv.snapshot -> 'draft' -> 'variants') AS e (value)
        WHERE pv.workspace_id = p_ws AND pv.id = req.version_id AND (e.value ->> 'channel_id')::uuid = r.channel_id
          AND r.locale IS NOT DISTINCT FROM (e.value ->> 'locale');
      IF NOT FOUND THEN
        RAISE EXCEPTION 'approval: refused' USING ERRCODE = '22023';
      END IF;
      PERFORM app.post_edit_apply_variant(p_ws, r.id, element);
    END IF;
  END LOOP;
  UPDATE app.approval_grants AS g SET revoked_at = clock_timestamp(), revoke_reason = 'superseded'
    WHERE g.workspace_id = p_ws AND g.kind = req.kind AND g.consumed_at IS NULL AND g.revoked_at IS NULL
      AND g.variant_id IN (SELECT k::uuid FROM jsonb_object_keys(req.variant_fingerprints) AS k);
  INSERT INTO app.approval_grants (workspace_id, variant_id, request_id, kind, fingerprint, manifest_digest)
    SELECT p_ws, v.id, p_request, req.kind,
        CASE WHEN req.kind = 'edit' THEN app.approval_fingerprint_for(p_ws, v.id, 'edit', req.version_id)
          ELSE f.value END,
        coalesce(pv.snapshot -> 'resolved' -> 'manifestDigest' ->> v.channel_id::text, 'unrecorded')
      FROM jsonb_each_text(req.variant_fingerprints) AS f
      JOIN app.post_variants AS v ON v.workspace_id = p_ws AND v.id = f.key::uuid
      JOIN app.post_versions AS pv ON pv.workspace_id = p_ws
        AND pv.id = CASE WHEN req.kind = 'edit' THEN req.version_id ELSE v.frozen_version_id END;
  FOR r IN
    SELECT v.id, v.channel_id, c.provider_id FROM jsonb_object_keys(req.variant_fingerprints) AS k
      JOIN app.post_variants AS v ON v.workspace_id = p_ws AND v.id = k::uuid
      JOIN app.channels AS c ON c.workspace_id = v.workspace_id AND c.id = v.channel_id ORDER BY v.id
  LOOP
    secs := (p_providers -> r.provider_id -> 'lease_seconds' ->> req.kind)::integer;
    SELECT g.id INTO held FROM app.approval_grants AS g WHERE g.workspace_id = p_ws AND g.request_id = p_request
      AND g.variant_id = r.id AND g.kind = req.kind AND g.consumed_at IS NULL AND g.revoked_at IS NULL;
    IF req.kind = 'edit' THEN
      PERFORM app.ledger_admit_target(p_ws, r.id, r.channel_id, r.provider_id, 'edit', 0, NULL, clock_timestamp(),
        false, req.requested_by, secs, req.version_id, 'edit-' || uuidv7()::text, true, false, NULL, NULL, NULL,
        held);
    ELSE
      SELECT o.part_index, o.frozen_version_id INTO top FROM app.operations AS o
        WHERE o.workspace_id = p_ws AND o.variant_id = r.id AND o.kind = 'publish' AND o.state = 'published'
        ORDER BY o.part_index DESC LIMIT 1;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'post: not_published' USING ERRCODE = 'SH409';
      END IF;
      PERFORM app.ledger_admit_target(p_ws, r.id, r.channel_id, r.provider_id, 'delete', top.part_index, NULL,
        clock_timestamp(), false, req.requested_by, secs, top.frozen_version_id,
        'delete-' || uuidv7()::text || '-' || top.part_index, false, false, NULL, NULL, NULL, held);
    END IF;
  END LOOP;
  IF req.kind = 'edit' THEN
    UPDATE app.posts AS p SET current_version_id = req.version_id, updated_at = clock_timestamp()
      WHERE p.workspace_id = p_ws AND p.id = req.post_id AND (SELECT cv.version_no FROM app.post_versions AS cv
        WHERE cv.workspace_id = p_ws AND cv.id = p.current_version_id) < (SELECT nv.version_no
        FROM app.post_versions AS nv WHERE nv.workspace_id = p_ws AND nv.id = req.version_id);
  END IF;
  UPDATE app.approval_requests AS x SET state = 'approved', updated_at = clock_timestamp()
    WHERE x.workspace_id = p_ws AND x.id = p_request;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.approval_finalize(p_ws uuid, p_request uuid, p_providers jsonb) OWNER TO shoutory_definer;

CREATE FUNCTION app.approval_finalize_publish(p_ws uuid, p_request uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  req record;
  granted uuid[];
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  SELECT x.* INTO req FROM app.approval_requests AS x WHERE x.workspace_id = p_ws AND x.id = p_request FOR UPDATE;
  PERFORM 1 FROM app.posts AS p WHERE p.workspace_id = p_ws AND p.id = req.post_id FOR NO KEY UPDATE;
  PERFORM 1 FROM app.post_variants AS v WHERE v.workspace_id = p_ws
    AND v.id IN (SELECT k::uuid FROM jsonb_object_keys(req.variant_fingerprints) AS k) ORDER BY v.id FOR NO KEY UPDATE;
  -- A channel that another open budget request names waits for that decision too.
  granted := ARRAY(SELECT k::uuid FROM jsonb_object_keys(req.variant_fingerprints) AS k
    WHERE NOT EXISTS (SELECT 1 FROM app.approval_requests AS b WHERE b.workspace_id = p_ws AND b.post_id = req.post_id
      AND b.kind = 'budget' AND b.state = 'open' AND b.id <> p_request AND b.variant_fingerprints ? k));
  UPDATE app.approval_grants AS g SET revoked_at = clock_timestamp(), revoke_reason = 'superseded'
    WHERE g.workspace_id = p_ws AND g.kind = 'publish' AND g.consumed_at IS NULL AND g.revoked_at IS NULL
      AND g.variant_id = ANY (granted);
  INSERT INTO app.approval_grants (workspace_id, variant_id, request_id, kind, fingerprint, manifest_digest)
    SELECT p_ws, v.id, p_request, 'publish', f.value,
        coalesce(pv.snapshot -> 'resolved' -> 'manifestDigest' ->> v.channel_id::text, 'unrecorded')
      FROM jsonb_each_text(req.variant_fingerprints) AS f
      JOIN app.post_variants AS v ON v.workspace_id = p_ws AND v.id = f.key::uuid AND v.id = ANY (granted)
      JOIN app.post_versions AS pv ON pv.workspace_id = p_ws AND pv.id = v.frozen_version_id;
  UPDATE app.post_variants AS v SET schedule_state = 'scheduled', updated_at = clock_timestamp()
    WHERE v.workspace_id = p_ws AND v.schedule_state = 'needs_approval' AND v.id = ANY (granted);
  UPDATE app.posts AS p SET status = 'scheduled', updated_at = clock_timestamp()
    WHERE p.workspace_id = p_ws AND p.id = req.post_id AND p.status IN ('in_review', 'changes_requested')
      AND NOT EXISTS (SELECT 1 FROM app.post_variants AS v WHERE v.workspace_id = p_ws AND v.post_id = req.post_id
        AND v.schedule_state = 'needs_approval');
  UPDATE app.approval_requests AS x SET state = 'approved', updated_at = clock_timestamp()
    WHERE x.workspace_id = p_ws AND x.id = p_request;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.approval_finalize_publish(p_ws uuid, p_request uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.approval_fingerprint_for(p_ws uuid, p_variant uuid, p_kind text, p_version uuid) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  made text;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  SELECT encode(sha256(convert_to(concat_ws('|', p_kind, v.id, v.channel_id, coalesce(v.locale, ''), v.post_type,
      encode(pv.snapshot_hash, 'hex'), coalesce(to_char(v.local_due, 'YYYY-MM-DD"T"HH24:MI:SS.US'), ''),
      coalesce(v.due_tz, '')), 'UTF8')), 'hex') INTO made
    FROM app.post_variants AS v
    JOIN app.post_versions AS pv ON pv.workspace_id = v.workspace_id AND pv.id = coalesce(p_version, v.frozen_version_id)
    WHERE v.workspace_id = p_ws AND v.id = p_variant;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN made;
END
$$;

ALTER FUNCTION app.approval_fingerprint_for(p_ws uuid, p_variant uuid, p_kind text, p_version uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.approval_inbox(p_ws uuid, p_after jsonb, p_limit integer) RETURNS TABLE(request_id uuid, post_id uuid, kind text, version_id uuid, version_no integer, current_step integer, step_count integer, due_at timestamp with time zone, stale boolean, created_at timestamp with time zone)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  after_due constant timestamptz := (p_after ->> 'due_at')::timestamptz;
  after_id constant uuid := (p_after ->> 'id')::uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL OR NOT (p_ws = ANY (app.ws_ids())) THEN
    RAISE EXCEPTION 'approval: refused' USING ERRCODE = '42501';
  END IF;
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'approval: refused' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
    SELECT s.id, s.post_id, s.kind, s.version_id, s.version_no, s.current_step, jsonb_array_length(s.step_plan),
        s.due, app.approval_is_stale(p_ws, s.kind, s.version_id, s.variant_fingerprints), s.created_at
      FROM (
        SELECT x.*, own.version_no, (SELECT coalesce(min(v.due_at), 'infinity'::timestamptz) FROM app.post_variants AS v
            WHERE v.workspace_id = p_ws AND v.id IN (SELECT k::uuid FROM jsonb_object_keys(x.variant_fingerprints) AS k)) AS due
          FROM app.approval_requests AS x
          JOIN app.post_versions AS own ON own.workspace_id = x.workspace_id AND own.id = x.version_id
          WHERE x.workspace_id = p_ws AND x.state = 'open'
            AND NOT caller = ANY (app.approval_barred(p_ws, x.post_id,
              CASE WHEN x.kind IN ('edit', 'delete') THEN x.requested_by ELSE own.created_by END, false))
            AND caller = ANY (app.approval_step_candidates(p_ws, (SELECT e FROM jsonb_array_elements(x.step_plan) AS e
              WHERE (e ->> 'step_no')::integer = x.current_step)))
            AND NOT EXISTS (SELECT 1 FROM app.approval_decisions AS d WHERE d.workspace_id = p_ws
              AND d.request_id = x.id AND d.step_no = x.current_step AND d.cycle = x.cycle
              AND d.decider_kind = 'member' AND d.decider_id = caller
              AND d.decision IN ('approve', 'request_changes', 'reject'))
      ) AS s
      WHERE after_id IS NULL OR (s.due, s.id) > (after_due, after_id)
      ORDER BY s.due, s.id
      LIMIT p_limit;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.approval_inbox(p_ws uuid, p_after jsonb, p_limit integer) OWNER TO shoutory_definer;

CREATE FUNCTION app.approval_is_stale(p_ws uuid, p_kind text, p_version uuid, p_fingerprints jsonb) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  stale boolean;
  -- A request over an agent's budget waits to publish, so it goes stale as one to publish does.
  as_kind constant text := CASE WHEN p_kind = 'budget' THEN 'publish' ELSE p_kind END;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  SELECT EXISTS (SELECT 1 FROM jsonb_each_text(p_fingerprints) AS f
      LEFT JOIN app.post_variants AS v ON v.workspace_id = p_ws AND v.id = f.key::uuid
      WHERE v.id IS NULL OR (as_kind = 'publish' AND v.schedule_state <> 'needs_approval')
        OR app.approval_fingerprint_for(p_ws, f.key::uuid, as_kind,
          CASE WHEN as_kind = 'edit' THEN p_version END) IS DISTINCT FROM f.value) INTO stale;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN stale;
END
$$;

ALTER FUNCTION app.approval_is_stale(p_ws uuid, p_kind text, p_version uuid, p_fingerprints jsonb) OWNER TO shoutory_definer;

CREATE FUNCTION app.approval_lock_grants(p_ws uuid, p_post uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  targets uuid[];
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  targets := ARRAY(SELECT v.id FROM app.post_variants AS v WHERE v.workspace_id = p_ws AND v.post_id = p_post);
  PERFORM 1 FROM app.approval_grants AS g
    WHERE g.workspace_id = p_ws AND g.consumed_at IS NULL AND g.revoked_at IS NULL AND g.variant_id = ANY (targets)
    ORDER BY g.id FOR UPDATE;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.approval_lock_grants(p_ws uuid, p_post uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.approval_lock_held(p_ws uuid, p_post uuid) RETURNS uuid[]
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  ids uuid[];
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  PERFORM 1 FROM app.approval_policies AS x WHERE x.workspace_id = p_ws AND x.active FOR SHARE;
  ids := ARRAY(SELECT r.id FROM app.approval_requests AS r
    WHERE r.workspace_id = p_ws AND r.post_id = p_post AND r.state IN ('open', 'changes_requested') ORDER BY r.id);
  PERFORM 1 FROM app.approval_requests AS r WHERE r.workspace_id = p_ws AND r.id = ANY (ids) ORDER BY r.id FOR UPDATE;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN ids;
END
$$;

ALTER FUNCTION app.approval_lock_held(p_ws uuid, p_post uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.approval_lock_open(p_ws uuid, p_post uuid) RETURNS uuid[]
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  ids uuid[];
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  PERFORM 1 FROM app.approval_policies AS x WHERE x.workspace_id = p_ws AND x.active FOR SHARE;
  ids := ARRAY(SELECT r.id FROM app.approval_requests AS r
    WHERE r.workspace_id = p_ws AND r.post_id = p_post AND r.state = 'open' ORDER BY r.id);
  PERFORM 1 FROM app.approval_requests AS r WHERE r.workspace_id = p_ws AND r.id = ANY (ids) ORDER BY r.id FOR UPDATE;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN ids;
END
$$;

ALTER FUNCTION app.approval_lock_open(p_ws uuid, p_post uuid) OWNER TO shoutory_definer;

-- The same for a change that moves many posts: every open request of all of them is locked in one statement, by id,
-- so that two such changes cannot hold each other.
CREATE FUNCTION app.approval_lock_open_all(p_ws uuid, p_posts uuid[]) RETURNS uuid[]
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  ids uuid[];
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  PERFORM 1 FROM app.approval_policies AS x WHERE x.workspace_id = p_ws AND x.active FOR SHARE;
  ids := ARRAY(SELECT r.id FROM app.approval_requests AS r
    WHERE r.workspace_id = p_ws AND r.post_id = ANY (p_posts) AND r.state = 'open' ORDER BY r.id);
  PERFORM 1 FROM app.approval_requests AS r WHERE r.workspace_id = p_ws AND r.id = ANY (ids) ORDER BY r.id FOR UPDATE;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN ids;
END
$$;

ALTER FUNCTION app.approval_lock_open_all(p_ws uuid, p_posts uuid[]) OWNER TO shoutory_definer;

CREATE FUNCTION app.approval_lock_policy(p_ws uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  PERFORM 1 FROM app.approval_policies AS x WHERE x.workspace_id = p_ws AND x.active FOR SHARE;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.approval_lock_policy(p_ws uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.approval_manifest_recheck(p_digests jsonb, p_limit integer) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  hit record;
  stale uuid[];
  changed integer := 0;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR jsonb_typeof(p_digests) IS DISTINCT FROM 'object'
     OR p_limit NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'approval: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  stale := ARRAY(SELECT g.variant_id FROM app.approval_grants AS g
    JOIN app.post_variants AS v ON v.workspace_id = g.workspace_id AND v.id = g.variant_id
    JOIN app.channels AS c ON c.workspace_id = v.workspace_id AND c.id = v.channel_id
    WHERE g.consumed_at IS NULL AND g.revoked_at IS NULL AND g.manifest_digest <> 'unrecorded'
      AND p_digests ->> c.provider_id IS NOT NULL AND g.manifest_digest <> p_digests ->> c.provider_id
    ORDER BY g.id LIMIT p_limit);
  PERFORM 1 FROM app.post_variants AS v WHERE v.id = ANY (stale) ORDER BY v.id FOR NO KEY UPDATE;
  FOR hit IN
    SELECT g.id, g.workspace_id, g.variant_id, g.request_id, v.post_id, c.provider_id
      FROM app.approval_grants AS g
      JOIN app.post_variants AS v ON v.workspace_id = g.workspace_id AND v.id = g.variant_id
      JOIN app.channels AS c ON c.workspace_id = v.workspace_id AND c.id = v.channel_id
      WHERE g.variant_id = ANY (stale) AND g.consumed_at IS NULL AND g.revoked_at IS NULL
        AND g.manifest_digest <> 'unrecorded' AND p_digests ->> c.provider_id IS NOT NULL
        AND g.manifest_digest <> p_digests ->> c.provider_id
      ORDER BY g.id FOR UPDATE OF g
  LOOP
    UPDATE app.approval_grants AS g SET revoked_at = clock_timestamp(), revoke_reason = 'manifest_changed'
      WHERE g.workspace_id = hit.workspace_id AND g.id = hit.id;
    UPDATE app.post_variants AS v SET schedule_state = 'needs_approval', updated_at = clock_timestamp()
      WHERE v.workspace_id = hit.workspace_id AND v.id = hit.variant_id AND v.schedule_state = 'scheduled';
    INSERT INTO app.outbox (workspace_id, type, payload)
      VALUES (hit.workspace_id, 'approval.manifest_changed', jsonb_build_object('request_id', hit.request_id,
        'post_id', hit.post_id, 'variant_id', hit.variant_id, 'provider_id', hit.provider_id));
    changed := changed + 1;
  END LOOP;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN changed;
END
$$;

ALTER FUNCTION app.approval_manifest_recheck(p_digests jsonb, p_limit integer) OWNER TO shoutory_definer;

CREATE FUNCTION app.approval_may_decide(p_ws uuid, p_request uuid, p_caller uuid) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  decidable boolean;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  SELECT x.state = 'open'
      AND NOT p_caller = ANY (app.approval_barred(p_ws, x.post_id,
        CASE WHEN x.kind IN ('edit', 'delete') THEN x.requested_by ELSE own.created_by END, false))
      AND p_caller = ANY (app.approval_step_candidates(p_ws, (SELECT e FROM jsonb_array_elements(x.step_plan) AS e
        WHERE (e ->> 'step_no')::integer = x.current_step)))
      AND NOT EXISTS (SELECT 1 FROM app.approval_decisions AS d WHERE d.workspace_id = p_ws
        AND d.request_id = x.id AND d.step_no = x.current_step AND d.cycle = x.cycle
        AND d.decider_kind = 'member' AND d.decider_id = p_caller
        AND d.decision IN ('approve', 'request_changes', 'reject'))
    INTO decidable
    FROM app.approval_requests AS x
    JOIN app.post_versions AS own ON own.workspace_id = x.workspace_id AND own.id = x.version_id
    WHERE x.workspace_id = p_ws AND x.id = p_request;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN coalesce(decidable, false);
END
$$;

ALTER FUNCTION app.approval_may_decide(p_ws uuid, p_request uuid, p_caller uuid) OWNER TO shoutory_definer;

-- Which of these targets need a grant to publish: what approval_needs_grant says of one, for a whole batch.
CREATE FUNCTION app.approval_needing_grant(p_variants uuid[]) RETURNS SETOF uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  RETURN QUERY
    WITH asked AS MATERIALIZED (
      SELECT v.id, v.workspace_id, v.post_id, p.origin, p.approval_asked_by, f.created_by AS saver,
          CASE WHEN p.author_kind = 'service' THEN p.origin_principal ELSE p.author_id END AS author
        FROM unnest(p_variants) AS u (id)
          JOIN app.post_variants AS v ON v.id = u.id
          JOIN app.posts AS p ON p.workspace_id = v.workspace_id AND p.id = v.post_id
          LEFT JOIN app.post_versions AS f ON f.workspace_id = v.workspace_id
            AND f.id = coalesce(v.frozen_version_id, p.current_version_id)),
    -- With no active policy and no supervised agent the rule answers 'none' for every post of a workspace.
    ruled AS (
      SELECT w.workspace_id FROM (SELECT DISTINCT a.workspace_id FROM asked AS a) AS w
        WHERE EXISTS (SELECT 1 FROM app.approval_policies AS x
            WHERE x.workspace_id = w.workspace_id AND x.active)
          OR EXISTS (SELECT 1 FROM app.agent_policies AS s
            WHERE s.workspace_id = w.workspace_id AND s.mode = 'supervised')),
    -- Posts that agree in all the rule reads get one answer, so it is asked once for each such group.
    alike AS (
      SELECT a.workspace_id, array_agg(a.id) AS variants, (array_agg(a.post_id))[1] AS post, a.saver
        FROM asked AS a WHERE a.workspace_id IN (SELECT r.workspace_id FROM ruled AS r)
        GROUP BY a.workspace_id, a.origin, a.author, a.saver, a.approval_asked_by)
    SELECT unnest(g.variants) FROM alike AS g
      WHERE app.approval_coverage(g.workspace_id, g.post, 'publish', g.saver) <> 'none'
    UNION
    SELECT a.id FROM asked AS a
      WHERE (a.workspace_id, a.id) IN (SELECT b.ws, b.variant FROM app.approval_budget_waiting(
        ARRAY(SELECT x.workspace_id FROM asked AS x ORDER BY x.id),
        ARRAY(SELECT x.id FROM asked AS x ORDER BY x.id)) AS b);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.approval_needing_grant(p_variants uuid[]) OWNER TO shoutory_definer;

CREATE FUNCTION app.approval_needs_grant(p_ws uuid, p_variant uuid, p_kind text, p_asker uuid DEFAULT NULL) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  needed boolean;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  SELECT EXISTS (SELECT 1 FROM app.post_variants AS v
      JOIN app.posts AS p ON p.workspace_id = v.workspace_id AND p.id = v.post_id
      WHERE v.workspace_id = p_ws AND v.id = p_variant AND (
        app.approval_coverage(p_ws, p.id, p_kind, CASE WHEN p_kind = 'publish'
          THEN (SELECT f.created_by FROM app.post_versions AS f
            WHERE f.workspace_id = p_ws AND f.id = coalesce(v.frozen_version_id, p.current_version_id))
          ELSE p_asker END) <> 'none'
        OR (p_kind = 'publish' AND app.approval_budget_held(p_ws, v.id))))
    INTO needed;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN needed;
END
$$;

ALTER FUNCTION app.approval_needs_grant(p_ws uuid, p_variant uuid, p_kind text, p_asker uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.approval_no_eligible(p_ws uuid, p_plan jsonb, p_post uuid, p_second uuid, p_request uuid) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  barred uuid[];
  step jsonb;
  given uuid[];
  stuck integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  barred := app.approval_barred(p_ws, p_post, p_second, false);
  FOR step IN SELECT e FROM jsonb_array_elements(p_plan) AS e LOOP
    -- A step can still finish when what was approved in it, plus the people who have not yet, reach its minimum.
    given := ARRAY(SELECT DISTINCT CASE d.decider_kind WHEN 'agent' THEN d.acted_for ELSE d.decider_id END
        FROM app.approval_requests AS x JOIN app.approval_decisions AS d
          ON d.workspace_id = x.workspace_id AND d.request_id = x.id AND d.cycle = x.cycle
        WHERE x.workspace_id = p_ws AND x.id = p_request AND d.step_no = (step ->> 'step_no')::integer
          AND d.decision = 'approve');
    IF cardinality(given) + (SELECT count(*) FROM unnest(app.approval_step_candidates(p_ws, step)) AS c
        WHERE NOT c = ANY (barred) AND NOT c = ANY (given)) < (step ->> 'min_approvals')::integer THEN
      stuck := (step ->> 'step_no')::integer;
      EXIT;
    END IF;
  END LOOP;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN stuck;
END
$$;

ALTER FUNCTION app.approval_no_eligible(p_ws uuid, p_plan jsonb, p_post uuid, p_second uuid, p_request uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.approval_open_all(p_after jsonb, p_limit integer) RETURNS TABLE(workspace_id uuid, request_id uuid, post_id uuid, kind text, version_id uuid, version_no integer, created_at timestamp with time zone, may_decide boolean, stale boolean)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  after_at constant timestamptz := (p_after ->> 'created_at')::timestamptz;
  after_id constant uuid := (p_after ->> 'id')::uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL THEN
    RAISE EXCEPTION 'approval: refused' USING ERRCODE = '42501';
  END IF;
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'approval: refused' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
    SELECT x.workspace_id, x.id, x.post_id, x.kind, x.version_id, own.version_no, x.created_at,
        app.approval_may_decide(x.workspace_id, x.id, caller),
        app.approval_is_stale(x.workspace_id, x.kind, x.version_id, x.variant_fingerprints)
      FROM app.approval_requests AS x
      JOIN app.post_versions AS own ON own.workspace_id = x.workspace_id AND own.id = x.version_id
      WHERE x.workspace_id = ANY (app.ws_ids()) AND x.state = 'open'
        AND (after_id IS NULL OR (x.created_at, x.id) > (after_at, after_id))
      ORDER BY x.created_at, x.id
      LIMIT p_limit;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.approval_open_all(p_after jsonb, p_limit integer) OWNER TO shoutory_definer;

CREATE FUNCTION app.approval_recheck_deciders(p_ws uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  r record;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  FOR r IN
    SELECT x.id, x.post_id, x.version_id, x.step_plan, x.current_step, x.kind, x.requested_by
      FROM app.approval_requests AS x
      WHERE x.workspace_id = p_ws AND x.state = 'open' ORDER BY x.id FOR UPDATE
  LOOP
    IF app.approval_no_eligible(p_ws, (SELECT jsonb_agg(e.value) FROM jsonb_array_elements(r.step_plan) AS e (value)
        WHERE (e.value ->> 'step_no')::integer >= r.current_step), r.post_id,
        CASE WHEN r.kind IN ('edit', 'delete') THEN r.requested_by ELSE (SELECT f.created_by
          FROM app.post_versions AS f WHERE f.workspace_id = p_ws AND f.id = r.version_id) END, r.id) IS NOT NULL THEN
      UPDATE app.approval_requests AS x SET state = 'no_eligible_approver', closed_reason = 'no_eligible_approver',
          updated_at = clock_timestamp() WHERE x.workspace_id = p_ws AND x.id = r.id;
      INSERT INTO app.outbox (workspace_id, type, payload)
        VALUES (p_ws, 'approval.no_eligible_approver',
          jsonb_build_object('request_id', r.id, 'post_id', r.post_id));
    END IF;
  END LOOP;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.approval_recheck_deciders(p_ws uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.approval_request_view(p_ws uuid, p_request uuid) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  req record;
  editor uuid;
  step jsonb;
  is_stale boolean;
  in_step boolean;
  decided boolean;
  followed boolean;
  reason text;
  my_role text;
  mine timestamptz;
  undo timestamptz;
  successor uuid;
  steps jsonb;
  decisions jsonb;
  targets jsonb;
  vno integer;
  may_resolve boolean;
  may_portal boolean;
  late_minutes integer;
  ws_held boolean;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL OR NOT (p_ws = ANY (app.ws_ids())) THEN
    RAISE EXCEPTION 'approval: refused' USING ERRCODE = '42501';
  END IF;
  SELECT x.* INTO req FROM app.approval_requests AS x WHERE x.workspace_id = p_ws AND x.id = p_request;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'approval: refused' USING ERRCODE = '42501';
  END IF;
  SELECT f.created_by, f.version_no INTO editor, vno FROM app.post_versions AS f
    WHERE f.workspace_id = p_ws AND f.id = req.version_id;
  SELECT ro.key INTO my_role FROM app.workspace_members AS wm JOIN app.roles AS ro ON ro.id = wm.role_id
    WHERE wm.workspace_id = p_ws AND wm.user_id = caller AND wm.status = 'active';
  may_resolve := app.has_permission(p_ws, caller, 'publish.resolve');
  may_portal := app.has_permission(p_ws, caller, 'portal.manage');
  SELECT (extract(epoch FROM w.lateness_tolerance) / 60)::integer, w.restore_hold_at IS NOT NULL
    INTO late_minutes, ws_held FROM app.workspaces AS w WHERE w.id = p_ws;
  is_stale := req.state = 'open'
    AND app.approval_is_stale(p_ws, req.kind, req.version_id, req.variant_fingerprints);
  followed := EXISTS (SELECT 1 FROM app.approval_requests AS n WHERE n.workspace_id = p_ws AND n.post_id = req.post_id
    AND n.kind = req.kind AND (n.created_at, n.id) > (req.created_at, req.id));

  SELECT e INTO step FROM jsonb_array_elements(req.step_plan) AS e WHERE (e ->> 'step_no')::integer = req.current_step;
  in_step := CASE WHEN step ->> 'kind' = 'members' THEN step -> 'approvers' @> to_jsonb(caller::text)
    WHEN step ->> 'kind' = 'owner_or_admin' THEN true
    ELSE my_role IS NOT DISTINCT FROM step ->> 'role_key' END;
  decided := EXISTS (SELECT 1 FROM app.approval_decisions AS d WHERE d.workspace_id = p_ws AND d.request_id = req.id
    AND d.step_no = req.current_step AND d.cycle = req.cycle AND d.decider_kind = 'member' AND d.decider_id = caller
    AND d.decision IN ('approve', 'request_changes', 'reject'));
  reason := CASE
    WHEN req.state IN ('approved', 'changes_requested') THEN 'already_decided'
    WHEN req.state <> 'open' THEN 'request_not_open'
    WHEN caller = ANY (app.approval_barred(p_ws, req.post_id,
      CASE WHEN req.kind IN ('edit', 'delete') THEN req.requested_by ELSE editor END, false)) THEN 'own_post'
    WHEN NOT in_step THEN 'not_in_step'
    WHEN NOT (caller = ANY (app.approval_step_candidates(p_ws, step))) THEN 'role_lost'
    WHEN decided THEN 'already_decided'
    WHEN is_stale THEN 'stale'
  END;

  SELECT d.created_at INTO mine FROM app.approval_decisions AS d WHERE d.workspace_id = p_ws AND d.request_id = req.id
    AND d.cycle = req.cycle AND d.decider_kind IN ('member', 'owner_budget_override') AND d.decider_id = caller
    AND d.decision = 'approve'
    ORDER BY d.created_at DESC, d.id DESC LIMIT 1;
  IF req.state IN ('open', 'approved') AND mine IS NOT NULL AND NOT followed
     AND clock_timestamp() <= app.approval_undo_until(mine)
     AND NOT EXISTS (SELECT 1 FROM app.approval_grants AS g WHERE g.workspace_id = p_ws AND g.request_id = req.id
       AND g.consumed_at IS NOT NULL) THEN
    undo := app.approval_undo_until(mine);
  END IF;

  IF req.state = 'withdrawn' AND req.closed_reason = 'superseded_by_new_version' THEN
    SELECT n.id INTO successor FROM app.approval_requests AS n WHERE n.workspace_id = p_ws AND n.post_id = req.post_id
      AND n.kind = req.kind AND n.state = 'open' AND n.id <> req.id ORDER BY n.created_at DESC, n.id DESC LIMIT 1;
  END IF;

  SELECT coalesce(jsonb_agg(jsonb_build_object(
      'step_no', (e.value ->> 'step_no')::integer, 'kind', e.value ->> 'kind', 'role_key', e.value ->> 'role_key',
      'role_label', (SELECT ro.name FROM app.roles AS ro
        WHERE ro.id = (SELECT w.id FROM app.role_by_key(p_ws, e.value ->> 'role_key') AS w)),
      'min_approvals', (e.value ->> 'min_approvals')::integer,
      'approvals', (SELECT count(*) FROM app.approval_decisions AS d WHERE d.workspace_id = p_ws AND d.request_id = req.id
        AND d.step_no = (e.value ->> 'step_no')::integer AND d.cycle = req.cycle AND d.decision = 'approve'),
      'approvers', coalesce((SELECT jsonb_agg(jsonb_build_object(
          'name', CASE WHEN m.status = 'active' THEN u.name END,
          'former_member', m.user_id IS NULL OR m.status <> 'active') ORDER BY a.ord)
        FROM jsonb_array_elements_text(e.value -> 'approvers') WITH ORDINALITY AS a (id, ord)
        LEFT JOIN app.workspace_members AS m ON m.workspace_id = p_ws AND m.user_id = a.id::uuid
        LEFT JOIN auth."user" AS u ON u.id = m.user_id), '[]'::jsonb),
      -- The names are what the portal's own contact list shows, and to the same people; never an address.
      -- The ids are cast before they are compared: under row security a comparison holding a cast is no index condition.
      'contacts', coalesce((SELECT jsonb_agg(jsonb_build_object('name', nullif(c.display_name, '')) ORDER BY a.ord)
        FROM (SELECT x.id::uuid AS id, x.ord
          FROM jsonb_array_elements_text(e.value -> 'contacts') WITH ORDINALITY AS x (id, ord) OFFSET 0) AS a
        CROSS JOIN LATERAL (SELECT k.display_name FROM app.portal_contacts AS k
          WHERE k.workspace_id = p_ws AND k.id = a.id OFFSET 0) AS c
        WHERE may_portal), '[]'::jsonb),
      'live_grant', CASE WHEN e.value ->> 'kind' = 'portal' AND (e.value ->> 'step_no')::integer = req.current_step THEN
        EXISTS (SELECT 1 FROM (SELECT x.id::uuid AS id
            FROM jsonb_array_elements_text(e.value -> 'contacts') AS x (id) OFFSET 0) AS a
          CROSS JOIN LATERAL (SELECT k.id FROM app.portal_contacts AS k
            WHERE k.workspace_id = p_ws AND k.id = a.id AND k.status = 'active' OFFSET 0) AS c
          CROSS JOIN LATERAL (SELECT g.id FROM app.portal_grants AS g
            WHERE g.workspace_id = p_ws AND g.portal_contact_id = c.id AND g.revoked_at IS NULL
              AND g.expires_at > clock_timestamp() OFFSET 0) AS live
          JOIN app.client_review_items AS i ON i.workspace_id = p_ws AND i.grant_id = live.id
            AND i.version_id = req.version_id AND i.post_id = req.post_id AND i.revoked_at IS NULL
            AND i.expires_at > clock_timestamp()) END)
      ORDER BY (e.value ->> 'step_no')::integer), '[]'::jsonb)
    INTO steps FROM jsonb_array_elements(req.step_plan) AS e;

  -- A client reads by the name their contact holds, never by the address, which every viewer of the post would see.
  SELECT coalesce(jsonb_agg(jsonb_build_object('step_no', d.step_no, 'decision', d.decision, 'comment', d.comment,
      'decided_at', d.created_at,
      'name', CASE WHEN d.decider_kind = 'portal' THEN nullif(pc.display_name, '')
        WHEN m.status = 'active' THEN u.name END,
      'former_member', d.decider_kind <> 'portal' AND (m.user_id IS NULL OR m.status <> 'active'),
      -- The key or app an agent decided through; null once it is gone, and for every other decider.
      'via', coalesce(ak.name, oc.name),
      'client', d.decider_kind = 'portal',
      'handed_by', CASE WHEN d.handed_by IS NOT NULL THEN jsonb_build_object(
        'name', CASE WHEN hm.status = 'active' THEN hu.name END,
        'former_member', hm.user_id IS NULL OR hm.status <> 'active') END)
      ORDER BY d.created_at, d.id), '[]'::jsonb)
    INTO decisions FROM app.approval_decisions AS d
    -- The person who answers for a decision: an agent's is whoever it acts for.
    CROSS JOIN LATERAL (SELECT CASE WHEN d.decider_kind = 'agent' THEN d.acted_for
      WHEN d.decider_kind IN ('member', 'owner_budget_override') THEN d.decider_id END AS person) AS by
    LEFT JOIN app.workspace_members AS m ON m.workspace_id = p_ws AND m.user_id = by.person
    LEFT JOIN auth."user" AS u ON u.id = m.user_id
    LEFT JOIN app.api_keys AS ak ON ak.id = d.decider_id AND d.decider_kind = 'agent'
    LEFT JOIN app.oauth_workspace_grants AS og ON og.workspace_id = p_ws AND og.id = d.decider_id
      AND d.decider_kind = 'agent'
    LEFT JOIN auth.oauth_client AS oc ON oc.client_id = og.client_id
    LEFT JOIN app.portal_contacts AS pc ON pc.workspace_id = p_ws AND pc.id = d.decider_id AND d.decider_kind = 'portal'
    LEFT JOIN app.workspace_members AS hm ON hm.workspace_id = p_ws AND hm.user_id = d.handed_by
    LEFT JOIN auth."user" AS hu ON hu.id = hm.user_id
    WHERE d.workspace_id = p_ws AND d.request_id = req.id AND d.cycle = req.cycle AND d.decision <> 'undone';

  SELECT coalesce(jsonb_agg(jsonb_build_object('variant_id', v.id, 'channel_id', v.channel_id, 'locale', v.locale,
      'post_type', v.post_type, 'local_due', to_char(v.local_due, 'YYYY-MM-DD"T"HH24:MI:SS'), 'due_tz', v.due_tz,
      'due_at', v.due_at,
      -- What would keep the send from starting after an approval, by the conditions admission itself has.
      -- An approved edit or delete is admitted at once and no claim of it looks at a hold.
      'held', CASE WHEN req.kind NOT IN ('publish', 'budget') THEN NULL
        WHEN ws_held OR v.restore_held_at IS NOT NULL THEN 'held_restore'
        WHEN v.held_at IS NOT NULL THEN 'held_client'
        WHEN app.variant_held(v.workspace_id, v.id, req.version_id) THEN 'held_media'
        WHEN EXISTS (SELECT 1 FROM app.posts AS p
            JOIN app.queues AS q ON q.workspace_id = p.workspace_id AND q.id = p.queue_id
          WHERE p.workspace_id = v.workspace_id AND p.id = v.post_id AND q.paused_at IS NOT NULL
            AND p.queue_slot_at = v.due_at) THEN 'held_queue_paused' END) ORDER BY v.id), '[]'::jsonb)
    INTO targets FROM app.post_variants AS v
    WHERE v.workspace_id = p_ws AND v.id IN (SELECT k::uuid FROM jsonb_object_keys(req.variant_fingerprints) AS k);

  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN jsonb_build_object(
    'request_id', req.id, 'post_id', req.post_id, 'kind', req.kind, 'state', req.state,
    'closed_reason', req.closed_reason, 'version_id', req.version_id, 'version_no', vno,
    'current_step', req.current_step, 'cycle', req.cycle, 'created_at', req.created_at,
    'stale', is_stale, 'successor_request_id', successor, 'steps', steps, 'decisions', decisions, 'targets', targets,
    'lateness_tolerance_minutes', late_minutes,
    'can_decide', reason IS NULL, 'decide_reason', reason, 'undo_until', undo,
    'can_withdraw', req.state IN ('open', 'changes_requested')
      AND (caller IS NOT DISTINCT FROM req.requested_by OR may_resolve));
END
$$;

ALTER FUNCTION app.approval_request_view(p_ws uuid, p_request uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.approval_resubmit(p_ws uuid, p_post uuid, p_locked uuid[], p_moved uuid[], p_reason text) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  version uuid;
  everyone uuid[];
  made uuid;
  asked uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  -- The caller holds these locks; taking them again in rank order keeps the order checkable from this function alone.
  PERFORM app.approval_lock_open(p_ws, p_post);
  PERFORM 1 FROM app.posts AS p WHERE p.workspace_id = p_ws AND p.id = p_post FOR NO KEY UPDATE;
  PERFORM 1 FROM app.post_variants AS v WHERE v.workspace_id = p_ws AND v.post_id = p_post ORDER BY v.id
    FOR NO KEY UPDATE;
  SELECT v.frozen_version_id INTO version FROM app.post_variants AS v
    WHERE v.workspace_id = p_ws AND v.post_id = p_post AND v.frozen_version_id IS NOT NULL
      AND (v.id = ANY (p_moved) OR v.schedule_state = 'needs_approval')
    ORDER BY (v.id = ANY (p_moved)) DESC, v.id LIMIT 1;
  IF version IS NOT NULL THEN
    everyone := ARRAY(SELECT v.id FROM app.post_variants AS v
      WHERE v.workspace_id = p_ws AND v.post_id = p_post AND v.frozen_version_id IS NOT NULL
        AND (v.id = ANY (p_moved) OR v.schedule_state = 'needs_approval') ORDER BY v.id);
    -- Asked before the grants are touched: it may send a channel back to draft.
    asked := app.agent_budget_ask(p_ws, p_post, version, p_moved);
  END IF;
  PERFORM app.approval_supersede(p_ws, p_post, p_locked, p_reason, 'publish');
  IF version IS NOT NULL THEN
    PERFORM app.approval_revoke_live(p_ws, everyone, 'publish', 'resubmitted');
    PERFORM 1 FROM app.approval_grants AS g WHERE g.workspace_id = p_ws AND g.variant_id = ANY (everyone)
      ORDER BY g.id FOR UPDATE;
    made := coalesce(app.approval_submit(p_ws, p_post, version, 'publish', everyone, app.principal_id()), asked);
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN made;
END
$$;

ALTER FUNCTION app.approval_resubmit(p_ws uuid, p_post uuid, p_locked uuid[], p_moved uuid[], p_reason text) OWNER TO shoutory_definer;

-- What the composer is told about asking for approval of a post: whether it was asked, whether the caller could ask
-- as far as the policy, the ask and their own mark go, and whether they may take it back.
CREATE FUNCTION app.approval_ask_view(p_ws uuid, p_post uuid) RETURNS TABLE(asked boolean, askable boolean, cancellable boolean)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  asker uuid;
BEGIN
  IF app.principal_id() IS NULL OR NOT (p_ws = ANY (app.ws_ids())) THEN
    RAISE EXCEPTION 'approval: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  SELECT p.approval_asked_by INTO asker FROM app.posts AS p WHERE p.workspace_id = p_ws AND p.id = p_post;
  asked := asker IS NOT NULL;
  askable := NOT asked AND NOT app.approval_marked(p_ws, app.acting_user(app.principal_id()))
    AND EXISTS (SELECT 1 FROM app.approval_policies AS x WHERE x.workspace_id = p_ws AND x.active);
  cancellable := asked AND app.approval_may_cancel(p_ws, asker);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN NEXT;
END
$$;

ALTER FUNCTION app.approval_ask_view(p_ws uuid, p_post uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.approval_reviewers(p_ws uuid) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  listed jsonb;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  IF app.principal_kind() IS DISTINCT FROM 'user' OR app.principal_id() IS NULL OR NOT (p_ws = ANY (app.ws_ids())) THEN
    RAISE EXCEPTION 'approval: refused' USING ERRCODE = '42501';
  END IF;
  SELECT jsonb_agg(jsonb_build_object('step_no', s.step_no, 'kind', s.kind, 'min_approvals', s.min_approvals,
      'role_label', (SELECT ro.name FROM app.roles AS ro
        WHERE ro.id = (SELECT w.id FROM app.role_by_key(p_ws, s.role_key) AS w)),
      -- The person looking is left out: nobody is shown themselves as the one who will approve.
      'names', coalesce((SELECT jsonb_agg(u.name ORDER BY u.name, m.user_id) FROM app.approval_step_approvers AS a
        JOIN app.workspace_members AS m ON m.workspace_id = p_ws AND m.user_id = a.user_id AND m.status = 'active'
        JOIN auth."user" AS u ON u.id = m.user_id
        WHERE a.workspace_id = p_ws AND a.step_id = s.id AND m.user_id <> app.principal_id()), '[]'::jsonb))
      ORDER BY s.step_no) INTO listed
    FROM app.approval_policy_steps AS s JOIN app.approval_policies AS p
      ON p.workspace_id = s.workspace_id AND p.id = s.policy_id AND p.active
    WHERE s.workspace_id = p_ws;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN listed;
END
$$;

ALTER FUNCTION app.approval_reviewers(p_ws uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.approval_revoke_live(p_ws uuid, p_variants uuid[], p_kind text, p_reason text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  UPDATE app.approval_grants AS g SET revoked_at = clock_timestamp(), revoke_reason = p_reason
    WHERE g.workspace_id = p_ws AND g.variant_id = ANY (p_variants) AND (p_kind IS NULL OR g.kind = p_kind)
      AND g.consumed_at IS NULL AND g.revoked_at IS NULL;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.approval_revoke_live(p_ws uuid, p_variants uuid[], p_kind text, p_reason text) OWNER TO shoutory_definer;

CREATE FUNCTION app.approval_scope_rows(p_ws uuid, p_post uuid, p_version uuid, p_step jsonb) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  IF p_step ->> 'kind' = 'portal' THEN
    INSERT INTO app.client_review_items (workspace_id, grant_id, post_id, version_id, expires_at)
      SELECT p_ws, g.id, p_post, p_version, g.expires_at FROM app.portal_grants AS g
        WHERE g.workspace_id = p_ws AND g.scope = 'workspace_review_scope' AND g.revoked_at IS NULL
          AND g.expires_at > clock_timestamp() AND p_step -> 'contacts' @> to_jsonb(g.portal_contact_id::text)
      ON CONFLICT DO NOTHING;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.approval_scope_rows(p_ws uuid, p_post uuid, p_version uuid, p_step jsonb) OWNER TO shoutory_definer;

CREATE FUNCTION app.approval_step_candidates(p_ws uuid, p_step jsonb) RETURNS uuid[]
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  found uuid[];
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  IF p_step ->> 'kind' = 'portal' THEN
    -- The ids are cast before they are compared: under row security a comparison holding a cast is no index condition.
    SELECT coalesce(array_agg(c.id ORDER BY c.id), '{}') INTO found
      FROM (SELECT DISTINCT x.id::uuid AS id
        FROM jsonb_array_elements_text(p_step -> 'contacts') AS x (id) OFFSET 0) AS a
      CROSS JOIN LATERAL (SELECT k.id FROM app.portal_contacts AS k
        WHERE k.workspace_id = p_ws AND k.id = a.id AND k.status = 'active' OFFSET 0) AS c;
  ELSE
    SELECT coalesce(array_agg(m.user_id ORDER BY m.user_id), '{}') INTO found
      FROM app.workspace_members AS m JOIN app.roles AS r ON r.id = m.role_id
      WHERE m.workspace_id = p_ws AND m.status = 'active' AND app.approval_eligible(r.permissions)
        AND NOT app.user_suspended(m.user_id)
        AND CASE p_step ->> 'kind'
          WHEN 'members' THEN m.user_id::text IN (SELECT jsonb_array_elements_text(p_step -> 'approvers'))
          WHEN 'owner_or_admin' THEN app.admin_codes() <@ r.permissions
          ELSE r.id = (SELECT w.id FROM app.role_by_key(p_ws, p_step ->> 'role_key') AS w) END;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN found;
END
$$;

ALTER FUNCTION app.approval_step_candidates(p_ws uuid, p_step jsonb) OWNER TO shoutory_definer;

CREATE FUNCTION app.approval_submit(p_ws uuid, p_post uuid, p_version uuid, p_kind text, p_variants uuid[], p_requested_by uuid) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  asked_by uuid;
  pol record;
  agent_id uuid;
  version uuid := p_version;
  base uuid[] := p_variants;
  waiting uuid[] := p_variants;
  second uuid := p_requested_by;
  answer text;
  pol_id uuid;
  pol_ver integer := 1;
  plan jsonb;
  prints jsonb;
  made uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  SELECT p.approval_asked_by INTO asked_by FROM app.posts AS p WHERE p.workspace_id = p_ws AND p.id = p_post;
  SELECT x.id, x.version INTO pol FROM app.approval_policies AS x WHERE x.workspace_id = p_ws AND x.active FOR SHARE;
  -- A channel that waits for a budget is not asked for here, nor one that asking for it sent back to draft.
  IF p_kind = 'publish' THEN
    base := ARRAY(SELECT v.id FROM app.post_variants AS v
      WHERE v.workspace_id = p_ws AND v.id = ANY (p_variants) AND v.schedule_state <> 'draft'
        AND NOT EXISTS (SELECT 1 FROM app.approval_requests AS r WHERE r.workspace_id = p_ws AND r.post_id = p_post
          AND r.kind = 'budget' AND r.state = 'open' AND r.variant_fingerprints ? v.id::text)
      ORDER BY v.id);
    waiting := base;
  END IF;
  -- Each target is judged on the version that would go out for it. One that no longer needs approval stops waiting.
  IF p_kind = 'publish' THEN
    waiting := ARRAY(SELECT v.id FROM app.post_variants AS v
      WHERE v.workspace_id = p_ws AND v.id = ANY (base)
        AND app.approval_coverage(p_ws, p_post, p_kind, (SELECT f.created_by FROM app.post_versions AS f
          WHERE f.workspace_id = p_ws AND f.id = coalesce(v.frozen_version_id, p_version))) <> 'none'
      ORDER BY v.id);
    UPDATE app.post_variants AS v SET schedule_state = 'scheduled', updated_at = clock_timestamp()
      WHERE v.workspace_id = p_ws AND v.id = ANY (base) AND v.id <> ALL (waiting)
        AND v.schedule_state = 'needs_approval';
    IF cardinality(waiting) = 0 THEN
      UPDATE app.posts AS p SET status = 'scheduled', updated_at = clock_timestamp()
        WHERE p.workspace_id = p_ws AND p.id = p_post AND p.status = 'in_review'
          AND NOT EXISTS (SELECT 1 FROM app.post_variants AS v WHERE v.workspace_id = p_ws AND v.post_id = p_post
            AND v.schedule_state = 'needs_approval');
      PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
      RETURN NULL;
    END IF;
    -- One request covers one version: targets waiting on different ones cannot share it.
    IF (SELECT count(DISTINCT coalesce(v.frozen_version_id, p_version)) FROM app.post_variants AS v
        WHERE v.workspace_id = p_ws AND v.id = ANY (waiting)) > 1 THEN
      RAISE EXCEPTION 'approval: request_already_open' USING ERRCODE = 'SH409';
    END IF;
    SELECT coalesce(v.frozen_version_id, p_version) INTO version FROM app.post_variants AS v
      WHERE v.workspace_id = p_ws AND v.id = waiting[1];
  END IF;
  IF p_kind IN ('publish', 'budget') THEN
    SELECT f.created_by INTO second FROM app.post_versions AS f WHERE f.workspace_id = p_ws AND f.id = version;
  END IF;
  answer := CASE WHEN p_kind = 'budget' THEN 'owner_or_admin'
    ELSE app.approval_coverage(p_ws, p_post, p_kind, second) END;
  IF answer = 'none' THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN NULL;
  END IF;
  SELECT o.policy_id INTO agent_id FROM app.agent_channel_owners(p_ws, p_post) AS o
    WHERE o.variant_id = ANY (waiting) ORDER BY o.variant_id LIMIT 1;
  IF answer = 'owner_or_admin' THEN
    plan := jsonb_build_array(jsonb_build_object('step_no', 1, 'kind', 'owner_or_admin', 'min_approvals', 1));
    -- A supervised agent that only changed or sent out a person's post: the request records that agent.
    IF agent_id IS NULL THEN
      SELECT a.id INTO agent_id FROM app.agent_policies AS a
        WHERE a.workspace_id = p_ws AND (a.api_key_id IN (second, asked_by) OR a.oauth_grant_id IN (second, asked_by))
        ORDER BY coalesce(a.api_key_id, a.oauth_grant_id) = second DESC LIMIT 1;
    END IF;
  ELSE
    pol_id := pol.id;
    pol_ver := pol.version;
    SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object('step_no', s.step_no, 'kind', s.kind,
      'min_approvals', s.min_approvals, 'role_key', s.role_key)) || CASE WHEN s.kind = 'portal'
      THEN jsonb_build_object('contacts', coalesce((SELECT jsonb_agg(c.portal_contact_id ORDER BY c.portal_contact_id)
        FROM app.approval_step_portal_contacts AS c WHERE c.workspace_id = s.workspace_id AND c.step_id = s.id),
        '[]'::jsonb))
      ELSE jsonb_build_object('approvers', coalesce((SELECT jsonb_agg(a.user_id ORDER BY a.user_id)
        FROM app.approval_step_approvers AS a WHERE a.workspace_id = s.workspace_id AND a.step_id = s.id),
        '[]'::jsonb)) END ORDER BY s.step_no) INTO plan
    FROM app.approval_policy_steps AS s WHERE s.workspace_id = p_ws AND s.policy_id = pol.id;
  END IF;
  IF app.approval_no_eligible(p_ws, plan, p_post, second, NULL) IS NOT NULL THEN
    RAISE EXCEPTION 'approval: no_eligible_approver' USING ERRCODE = 'SH409';
  END IF;
  IF p_kind IN ('publish', 'budget') THEN
    UPDATE app.posts AS p SET status = 'in_review', updated_at = clock_timestamp()
      WHERE p.workspace_id = p_ws AND p.id = p_post AND p.status <> 'archived';
    UPDATE app.post_variants AS v SET frozen_version_id = version
      WHERE v.workspace_id = p_ws AND v.id = ANY (waiting) AND v.frozen_version_id IS DISTINCT FROM version;
    UPDATE app.post_variants AS v SET schedule_state = 'needs_approval'
      WHERE v.workspace_id = p_ws AND v.id = ANY (waiting) AND v.schedule_state = 'scheduled';
  END IF;
  SELECT jsonb_object_agg(v::text, app.approval_fingerprint_for(p_ws, v,
      CASE WHEN p_kind = 'budget' THEN 'publish' ELSE p_kind END,
      CASE WHEN p_kind = 'edit' THEN version END)) INTO prints FROM unnest(waiting) AS v;
  BEGIN
    INSERT INTO app.approval_requests (workspace_id, post_id, version_id, kind, policy_id, policy_version, step_plan,
        variant_fingerprints, requested_by, agent_policy_id)
      VALUES (p_ws, p_post, version, p_kind, pol_id, pol_ver, plan, prints, p_requested_by, agent_id)
      RETURNING id INTO made;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'approval: request_already_open' USING ERRCODE = 'SH409';
  END;
  INSERT INTO app.outbox (workspace_id, type, payload)
    VALUES (p_ws, 'approval.requested', jsonb_build_object('request_id', made, 'post_id', p_post, 'kind', p_kind));
  PERFORM app.approval_scope_rows(p_ws, p_post, version, plan -> 0);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN made;
END
$$;

ALTER FUNCTION app.approval_submit(p_ws uuid, p_post uuid, p_version uuid, p_kind text, p_variants uuid[], p_requested_by uuid) OWNER TO shoutory_definer;

-- Asked once the post is locked: a request that opened after the caller took its request locks can no longer be
-- locked in order, so the write is refused.
CREATE FUNCTION app.approval_require_locked(p_ws uuid, p_post uuid, p_locked uuid[]) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  IF EXISTS (SELECT 1 FROM app.approval_requests AS x WHERE x.workspace_id = p_ws AND x.post_id = p_post
      AND x.state = 'open' AND x.id <> ALL (p_locked)) THEN
    RAISE EXCEPTION 'approval: request_already_open' USING ERRCODE = 'SH409';
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.approval_require_locked(p_ws uuid, p_post uuid, p_locked uuid[]) OWNER TO shoutory_definer;

-- Ends the caller's own waiting edit, in the transaction that has written the new version. The asker is the person
-- with their agents; anyone else's waiting edit refuses the write.
CREATE FUNCTION app.approval_edit_supersede(p_ws uuid, p_post uuid, p_locked uuid[]) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  r record;
BEGIN
  PERFORM app.approval_require_locked(p_ws, p_post, p_locked);
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  FOR r IN SELECT x.requested_by FROM app.approval_requests AS x
    WHERE x.workspace_id = p_ws AND x.post_id = p_post AND x.kind = 'edit' AND x.state = 'open'
  LOOP
    IF app.acting_user(r.requested_by) IS DISTINCT FROM app.acting_user(app.principal_id()) THEN
      RAISE EXCEPTION 'approval: request_already_open' USING ERRCODE = 'SH409';
    END IF;
  END LOOP;
  PERFORM app.approval_supersede(p_ws, p_post, p_locked, 'superseded_by_new_version', 'edit');
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.approval_edit_supersede(p_ws uuid, p_post uuid, p_locked uuid[]) OWNER TO shoutory_definer;

CREATE FUNCTION app.approval_supersede(p_ws uuid, p_post uuid, p_locked uuid[], p_reason text, p_kind text DEFAULT NULL::text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  r record;
  ended uuid[] := '{}';
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  IF EXISTS (SELECT 1 FROM app.approval_requests AS x WHERE x.workspace_id = p_ws AND x.post_id = p_post
      AND x.state = 'open' AND x.id <> ALL (p_locked) AND (p_kind IS NULL OR x.kind = p_kind)) THEN
    RAISE EXCEPTION 'approval: request_already_open' USING ERRCODE = 'SH409';
  END IF;
  FOR r IN
    UPDATE app.approval_requests AS x SET state = 'withdrawn', closed_reason = p_reason, updated_at = clock_timestamp()
      WHERE x.workspace_id = p_ws AND x.post_id = p_post AND x.id = ANY (p_locked) AND x.state = 'open'
        AND (p_kind IS NULL OR x.kind = p_kind)
      RETURNING x.id, x.kind
  LOOP
    ended := ended || r.id;
    -- Events no person causes are joined from two parts, so the audit-code scan does not mistake them for actions.
    INSERT INTO app.outbox (workspace_id, type, payload)
      VALUES (p_ws, 'approval.withdrawn',
        jsonb_build_object('request_id', r.id, 'post_id', p_post, 'reason', p_reason, 'actor_id', app.principal_id()));
  END LOOP;
  UPDATE app.approval_grants AS g SET revoked_at = clock_timestamp(), revoke_reason = p_reason
    WHERE g.workspace_id = p_ws AND g.request_id = ANY (ended) AND g.consumed_at IS NULL AND g.revoked_at IS NULL;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.approval_supersede(p_ws uuid, p_post uuid, p_locked uuid[], p_reason text, p_kind text) OWNER TO shoutory_definer;

CREATE FUNCTION app.approval_take_grant(p_ws uuid, p_variant uuid, p_kind text, p_version uuid, p_part integer, p_grant uuid, p_asker uuid DEFAULT NULL) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  held record;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  -- A valid grant is honoured whatever would be asked now; an approved delete of a thread starts at its last part.
  IF p_grant IS NULL THEN
    IF p_part = 0 AND app.approval_needs_grant(p_ws, p_variant, p_kind, p_asker) THEN
      RAISE EXCEPTION 'approval: grant_required' USING ERRCODE = 'SH409';
    END IF;
  ELSE
    SELECT g.fingerprint INTO held FROM app.approval_grants AS g
      WHERE g.workspace_id = p_ws AND g.id = p_grant AND g.variant_id = p_variant AND g.kind = p_kind
        AND g.consumed_at IS NULL AND g.revoked_at IS NULL FOR UPDATE;
    IF NOT FOUND OR held.fingerprint IS DISTINCT FROM app.approval_fingerprint_for(p_ws, p_variant, p_kind,
        CASE WHEN p_kind = 'edit' THEN p_version END) THEN
      RAISE EXCEPTION 'approval: grant_stale' USING ERRCODE = 'SH409';
    END IF;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.approval_take_grant(p_ws uuid, p_variant uuid, p_kind text, p_version uuid, p_part integer, p_grant uuid, p_asker uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.approval_undo(p_ws uuid, p_request uuid, p_kind text, p_decider uuid, p_grant uuid) RETURNS TABLE(undone_step integer, undone_post uuid, undone_identity uuid)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  asked uuid;
  req record;
  mine record;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  -- Asking about the budget below takes every open request of the post, so all of them are taken before this one.
  SELECT x.post_id INTO asked FROM app.approval_requests AS x WHERE x.workspace_id = p_ws AND x.id = p_request;
  PERFORM app.approval_lock_open(p_ws, asked);
  SELECT x.* INTO req FROM app.approval_requests AS x WHERE x.workspace_id = p_ws AND x.id = p_request FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'approval: refused' USING ERRCODE = '42501';
  END IF;
  SELECT d.step_no, d.created_at, d.claimed_identity_id INTO mine FROM app.approval_decisions AS d
    WHERE d.workspace_id = p_ws AND d.request_id = p_request AND d.cycle = req.cycle
      -- A solo Owner's decision over a budget is that member's own.
      AND (d.decider_kind = p_kind OR (p_kind = 'member' AND d.decider_kind = 'owner_budget_override'))
      AND d.decider_id = p_decider AND d.decision = 'approve' AND (p_grant IS NULL OR d.portal_grant_id = p_grant)
    ORDER BY d.created_at DESC, d.id DESC LIMIT 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'approval: not_decider' USING ERRCODE = 'SH403';
  ELSIF req.state NOT IN ('open', 'approved') THEN
    RAISE EXCEPTION 'approval: request_not_open' USING ERRCODE = 'SH409';
  ELSIF clock_timestamp() > app.approval_undo_until(mine.created_at) THEN
    RAISE EXCEPTION 'approval: undo_window_closed' USING ERRCODE = 'SH409';
  END IF;
  PERFORM 1 FROM app.posts AS p WHERE p.workspace_id = p_ws AND p.id = req.post_id FOR NO KEY UPDATE;
  -- A new request is inserted only by a caller holding this post lock, so after it the answer cannot change.
  -- A budget approval is also overtaken once the approval policy has asked in its turn, however that ended.
  IF EXISTS (SELECT 1 FROM app.approval_requests AS n WHERE n.workspace_id = p_ws AND n.post_id = req.post_id
      AND (n.kind = req.kind OR (req.kind = 'budget' AND n.kind = 'publish'))
      AND (n.created_at, n.id) > (req.created_at, req.id)) THEN
    RAISE EXCEPTION 'approval: request_replaced' USING ERRCODE = 'SH409';
  END IF;
  PERFORM 1 FROM app.post_variants AS v WHERE v.workspace_id = p_ws
    AND v.id IN (SELECT k::uuid FROM jsonb_object_keys(req.variant_fingerprints) AS k) ORDER BY v.id FOR NO KEY UPDATE;
  -- A slot claim ranks before the counters, and asking about the budget below may release it.
  PERFORM 1 FROM app.queue_slot_claims AS c WHERE c.workspace_id = p_ws AND c.post_id = req.post_id FOR UPDATE;
  PERFORM 1 FROM app.approval_grants AS g WHERE g.workspace_id = p_ws AND g.request_id = p_request ORDER BY g.id
    FOR UPDATE;
  -- A channel can also be published without a grant being used, as when it is said to have gone out after a restore.
  -- A request to edit or delete names published channels by its nature.
  IF EXISTS (SELECT 1 FROM app.approval_grants AS g WHERE g.workspace_id = p_ws AND g.request_id = p_request
      AND g.consumed_at IS NOT NULL)
    OR (req.kind IN ('publish', 'budget') AND EXISTS (SELECT 1 FROM app.post_variants AS v
      WHERE v.workspace_id = p_ws AND v.post_id = req.post_id AND req.variant_fingerprints ? v.id::text
        AND v.published_at IS NOT NULL)) THEN
    RAISE EXCEPTION 'approval: grant_consumed' USING ERRCODE = 'SH409';
  END IF;
  INSERT INTO app.approval_decisions (workspace_id, request_id, step_no, decider_kind, decider_id, decision, cycle,
      claimed_identity_id, portal_grant_id, acted_for)
    VALUES (p_ws, p_request, mine.step_no, p_kind, p_decider, 'undone', req.cycle, mine.claimed_identity_id, p_grant,
      CASE WHEN p_kind = 'agent' THEN app.acting_user(p_decider) END);
  UPDATE app.approval_grants AS g SET revoked_at = clock_timestamp(), revoke_reason = 'decision_undone'
    WHERE g.workspace_id = p_ws AND g.request_id = p_request AND g.consumed_at IS NULL AND g.revoked_at IS NULL;
  -- The units the approval gave go back.
  IF req.kind = 'budget' THEN
    PERFORM app.agent_units_sync(p_ws, req.post_id, '{}', ARRAY(SELECT o.policy_id
      FROM app.agent_channel_owners(p_ws, req.post_id) AS o WHERE req.variant_fingerprints ? o.variant_id::text));
  END IF;
  -- A budget request takes back agents' channels only: one a person holds by now stays as it is.
  IF req.kind IN ('publish', 'budget') THEN
    UPDATE app.post_variants AS v SET schedule_state = 'needs_approval', updated_at = clock_timestamp()
      WHERE v.workspace_id = p_ws AND v.schedule_state = 'scheduled'
        AND v.id IN (SELECT k::uuid FROM jsonb_object_keys(req.variant_fingerprints) AS k)
        AND (req.kind = 'publish' OR v.id IN (SELECT o.variant_id
          FROM app.agent_channel_owners(p_ws, req.post_id) AS o));
    IF FOUND THEN
      UPDATE app.posts AS p SET status = 'in_review', updated_at = clock_timestamp()
        WHERE p.workspace_id = p_ws AND p.id = req.post_id AND p.status = 'scheduled';
    END IF;
  END IF;
  UPDATE app.approval_requests AS x SET state = 'open', current_step = 1, cycle = req.cycle + 1,
      updated_at = clock_timestamp() WHERE x.workspace_id = p_ws AND x.id = p_request;
  PERFORM app.approval_scope_rows(p_ws, req.post_id, req.version_id,
    (SELECT e FROM jsonb_array_elements(req.step_plan) AS e WHERE (e ->> 'step_no')::integer = 1));
  INSERT INTO app.outbox (workspace_id, type, payload)
    VALUES (p_ws, 'approval.undone', jsonb_build_object('request_id', p_request, 'post_id', req.post_id,
      'step_no', mine.step_no));
  -- The reopened request stays only if it still shows what waits; else another takes its place.
  IF req.kind = 'budget' THEN
    PERFORM app.agent_budget_ask(p_ws, req.post_id);
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN QUERY SELECT mine.step_no, req.post_id, mine.claimed_identity_id;
END
$$;

ALTER FUNCTION app.approval_undo(p_ws uuid, p_request uuid, p_kind text, p_decider uuid, p_grant uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.approval_undo_until(p_decided timestamp with time zone) RETURNS timestamp with time zone
    LANGUAGE sql IMMUTABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  SELECT p_decided + interval '10 minutes'
$$;

ALTER FUNCTION app.approval_undo_until(p_decided timestamp with time zone) OWNER TO shoutory_definer;

-- Takes unsent targets out of the schedule, freeing their queue slot. The caller holds the locks.
CREATE FUNCTION app.approval_draft(p_ws uuid, p_post uuid, p_variants uuid[]) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  moved uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  PERFORM app.release_queue_slot(p_ws, p_post, p_variants);
  FOR moved IN
    UPDATE app.post_variants AS v SET schedule_state = 'draft', publish_now = false, frozen_version_id = NULL,
        local_due = NULL, due_tz = NULL, due_at = NULL, due_disambiguation = NULL, updated_at = clock_timestamp()
      WHERE v.workspace_id = p_ws AND v.post_id = p_post AND v.id = ANY (p_variants)
        AND v.schedule_state IN ('scheduled', 'needs_approval')
      RETURNING v.id
  LOOP
    PERFORM app.ledger_rollup(p_ws, moved, NULL);
  END LOOP;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.approval_draft(p_ws uuid, p_post uuid, p_variants uuid[]) OWNER TO shoutory_definer;

-- The same, and what the post's agents still have waiting is brought up to date and asked for.
CREATE FUNCTION app.approval_variants_to_draft(p_ws uuid, p_post uuid, p_variants uuid[]) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
BEGIN
  PERFORM app.approval_lock_open(p_ws, p_post);
  PERFORM app.approval_draft(p_ws, p_post, p_variants);
  PERFORM app.agent_budget_ask(p_ws, p_post);
END
$$;

ALTER FUNCTION app.approval_variants_to_draft(p_ws uuid, p_post uuid, p_variants uuid[]) OWNER TO shoutory_definer;

-- What still waits on a publish or budget request goes back to draft; the caller holds the request. A request to edit
-- or delete moves nothing, since the published post stays as it is.
CREATE FUNCTION app.approval_request_to_draft(p_ws uuid, p_request uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  req record;
  theirs uuid[];
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  SELECT x.post_id, x.variant_fingerprints INTO req FROM app.approval_requests AS x
    WHERE x.workspace_id = p_ws AND x.id = p_request AND x.kind IN ('publish', 'budget');
  IF FOUND THEN
    PERFORM app.approval_lock_open(p_ws, req.post_id);
    PERFORM 1 FROM app.posts AS p WHERE p.workspace_id = p_ws AND p.id = req.post_id FOR NO KEY UPDATE;
    PERFORM 1 FROM app.post_variants AS v WHERE v.workspace_id = p_ws AND v.post_id = req.post_id ORDER BY v.id
      FOR NO KEY UPDATE;
    -- A target a later request of the post holds stays with that request.
    theirs := ARRAY(SELECT v.id FROM app.post_variants AS v
      WHERE v.workspace_id = p_ws AND v.post_id = req.post_id AND v.schedule_state = 'needs_approval'
        AND req.variant_fingerprints ? v.id::text
        AND NOT EXISTS (SELECT 1 FROM app.approval_requests AS o WHERE o.workspace_id = p_ws
          AND o.post_id = req.post_id AND o.id <> p_request AND o.state = 'open'
          AND o.variant_fingerprints ? v.id::text));
    -- Drafting nothing would still free the queue slot the other request's targets wait in.
    IF cardinality(theirs) > 0 THEN
      PERFORM app.approval_variants_to_draft(p_ws, req.post_id, theirs);
    END IF;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.approval_request_to_draft(p_ws uuid, p_request uuid) OWNER TO shoutory_definer;

-- Gives back the queue slot of a post when the one target about to become a draft was what held it. A slot ranks with
-- its post, so a caller takes it before it takes any grant.
CREATE FUNCTION app.approval_release_slot(p_ws uuid, p_post uuid, p_variant uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  IF EXISTS (SELECT 1 FROM app.post_variants AS v WHERE v.workspace_id = p_ws AND v.id = p_variant
      AND v.schedule_state IN ('scheduled', 'needs_approval')) THEN
    PERFORM app.release_queue_slot(p_ws, p_post, ARRAY[p_variant]);
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.approval_release_slot(p_ws uuid, p_post uuid, p_variant uuid) OWNER TO shoutory_definer;

-- A target whose post turned out to be published stops waiting. Its request goes on for the other targets and is
-- withdrawn only when nothing is left in it. The caller holds the requests, the post, the target and the grants.
CREATE FUNCTION app.approval_withdraw_variant(p_ws uuid, p_post uuid, p_variant uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  r record;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  PERFORM app.approval_lock_policy(p_ws);
  FOR r IN
    UPDATE app.approval_requests AS x SET variant_fingerprints = x.variant_fingerprints - p_variant::text,
        updated_at = clock_timestamp()
      WHERE x.workspace_id = p_ws AND x.post_id = p_post AND x.state = 'open' AND x.kind IN ('publish', 'budget')
        AND x.variant_fingerprints ? p_variant::text
      RETURNING x.id, x.variant_fingerprints = '{}'::jsonb AS emptied
  LOOP
    IF r.emptied THEN
      UPDATE app.approval_requests AS x SET state = 'withdrawn', closed_reason = 'already_published'
        WHERE x.workspace_id = p_ws AND x.id = r.id;
      INSERT INTO app.outbox (workspace_id, type, payload)
        VALUES (p_ws, 'approval.withdrawn',
          jsonb_build_object('request_id', r.id, 'post_id', p_post, 'reason', 'already_published'));
    END IF;
  END LOOP;
  PERFORM 1 FROM app.post_variants AS v WHERE v.workspace_id = p_ws AND v.id = p_variant FOR NO KEY UPDATE;
  PERFORM app.approval_release_slot(p_ws, p_post, p_variant);
  UPDATE app.approval_grants AS g SET revoked_at = clock_timestamp(), revoke_reason = 'already_published'
    WHERE g.workspace_id = p_ws AND g.variant_id = p_variant AND g.kind = 'publish' AND g.consumed_at IS NULL
      AND g.revoked_at IS NULL;
  IF EXISTS (SELECT 1 FROM app.post_variants AS v WHERE v.workspace_id = p_ws AND v.id = p_variant
      AND v.schedule_state IN ('scheduled', 'needs_approval')) THEN
    PERFORM app.approval_variants_to_draft(p_ws, p_post, ARRAY[p_variant]);
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.approval_withdraw_variant(p_ws uuid, p_post uuid, p_variant uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.approval_unschedule_hold(p_ws uuid, p_locked uuid[], p_stopped uuid[]) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  may constant boolean := app.has_permission(p_ws, caller, 'publish.resolve');
  r record;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  FOR r IN
    SELECT x.id, x.post_id, x.requested_by, x.state, x.kind, x.created_at FROM app.approval_requests AS x
      WHERE x.workspace_id = p_ws AND x.id = ANY (p_locked) AND x.state IN ('open', 'changes_requested')
        -- A budget request that names none of the stopped channels is not the caller's to answer and stays.
        AND (x.kind <> 'budget' OR x.variant_fingerprints ?| p_stopped::text[])
      ORDER BY x.id
  LOOP
    -- A refused request bars nobody once it is about a budget or the post has a later one. An open budget request
    -- does not bar an agent that owns every channel it stops.
    IF NOT may AND caller IS DISTINCT FROM r.requested_by AND (CASE
        WHEN r.kind = 'budget' THEN r.state = 'open' AND EXISTS (SELECT 1 FROM unnest(p_stopped) AS s (id)
          WHERE NOT EXISTS (SELECT 1 FROM app.agent_channel_owners(p_ws, r.post_id) AS o
            JOIN app.agent_policies AS a ON a.workspace_id = p_ws AND a.id = o.policy_id
            WHERE o.variant_id = s.id AND caller IN (a.api_key_id, a.oauth_grant_id)))
        ELSE r.state = 'open' OR NOT EXISTS (SELECT 1 FROM app.approval_requests AS n WHERE n.workspace_id = p_ws
          AND n.post_id = r.post_id AND (n.created_at, n.id) > (r.created_at, r.id)) END) THEN
      RAISE EXCEPTION 'approval: not_requester' USING ERRCODE = 'SH403';
    END IF;
    IF r.state = 'changes_requested' THEN
      UPDATE app.approval_requests AS x SET state = 'withdrawn', closed_reason = 'unscheduled',
          updated_at = clock_timestamp() WHERE x.workspace_id = p_ws AND x.id = r.id;
      INSERT INTO app.outbox (workspace_id, type, payload)
        VALUES (p_ws, 'approval.withdrawn',
          jsonb_build_object('request_id', r.id, 'post_id', r.post_id, 'reason', 'unscheduled', 'actor_id', caller));
    END IF;
  END LOOP;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.approval_unschedule_hold(p_ws uuid, p_locked uuid[], p_stopped uuid[]) OWNER TO shoutory_definer;

CREATE FUNCTION app.comment_create(p_ws uuid, p_post uuid, p_version uuid, p_anchor jsonb, p_visibility text, p_body text, p_suggestion jsonb) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  made constant uuid := uuidv7();
BEGIN
  PERFORM set_config('app.job_purpose', 'comment_create', true);
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL OR NOT (p_ws = ANY (app.ws_ids()))
     OR app.tenancy_rank(p_ws, caller) < 1 THEN
    RAISE EXCEPTION 'comment: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM app.posts AS p WHERE p.workspace_id = p_ws AND p.id = p_post AND p.deleted_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'comment: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM app.post_versions AS f WHERE f.workspace_id = p_ws AND f.post_id = p_post AND f.id = p_version
    FOR NO KEY UPDATE;
  IF (SELECT count(*) FROM app.content_comments AS k
        WHERE k.workspace_id = p_ws AND k.post_id = p_post AND k.version_id = p_version AND k.deleted_at IS NULL
          AND k.author_kind <> 'share'
      ) >= 200 THEN
    RAISE EXCEPTION 'comment: comment_cap' USING ERRCODE = '53400';
  END IF;
  INSERT INTO app.content_comments (id, workspace_id, post_id, version_id, anchor, visibility, author_kind, author_id,
    body, suggestion)
    VALUES (made, p_ws, p_post, p_version, p_anchor, p_visibility, 'member', caller, p_body, p_suggestion);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN made;
END
$$;

ALTER FUNCTION app.comment_create(p_ws uuid, p_post uuid, p_version uuid, p_anchor jsonb, p_visibility text, p_body text, p_suggestion jsonb) OWNER TO shoutory_definer;

CREATE FUNCTION app.comment_resolve(p_ws uuid, p_comment uuid, p_resolved boolean) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
BEGIN
  PERFORM set_config('app.job_purpose', 'comment_resolve', true);
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL OR NOT (p_ws = ANY (app.ws_ids()))
     OR app.tenancy_rank(p_ws, caller) < 1 THEN
    RAISE EXCEPTION 'comment: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM app.content_comments AS c
    WHERE c.workspace_id = p_ws AND c.id = p_comment AND c.deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'comment: refused' USING ERRCODE = '42501';
  END IF;
  UPDATE app.content_comments AS c
    SET resolved_at = CASE WHEN p_resolved THEN coalesce(c.resolved_at, clock_timestamp()) END
    WHERE c.workspace_id = p_ws AND c.id = p_comment;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.comment_resolve(p_ws uuid, p_comment uuid, p_resolved boolean) OWNER TO shoutory_definer;

-- Only the member who wrote a comment rewrites it.
CREATE FUNCTION app.comment_edit(p_ws uuid, p_comment uuid, p_body text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  stored record;
BEGIN
  PERFORM set_config('app.job_purpose', 'comment_edit', true);
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL OR NOT (p_ws = ANY (app.ws_ids()))
     OR app.tenancy_rank(p_ws, caller) < 1 THEN
    RAISE EXCEPTION 'comment: refused' USING ERRCODE = '42501';
  END IF;
  IF p_body IS NULL OR char_length(p_body) NOT BETWEEN 1 AND 2000 THEN
    RAISE EXCEPTION 'comment: invalid body' USING ERRCODE = '22023';
  END IF;
  SELECT c.author_kind, c.author_id INTO stored FROM app.content_comments AS c
    WHERE c.workspace_id = p_ws AND c.id = p_comment AND c.deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'comment: refused' USING ERRCODE = '42501';
  ELSIF stored.author_kind <> 'member' OR stored.author_id <> caller THEN
    RAISE EXCEPTION 'comment: not_author' USING ERRCODE = 'SH403';
  END IF;
  -- Saving the same words is no edit, so nothing is marked.
  UPDATE app.content_comments AS c SET body = p_body, edited_at = clock_timestamp()
    WHERE c.workspace_id = p_ws AND c.id = p_comment AND c.body IS DISTINCT FROM p_body;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.comment_edit(p_ws uuid, p_comment uuid, p_body text) OWNER TO shoutory_definer;

-- A member deletes their own comment; whoever manages share links deletes a visitor's. The words go and the row stays.
CREATE FUNCTION app.comment_delete(p_ws uuid, p_comment uuid, p_request_id text, p_ip bytea) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  stored record;
BEGIN
  PERFORM set_config('app.job_purpose', 'comment_delete', true);
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL OR NOT (p_ws = ANY (app.ws_ids()))
     OR app.tenancy_rank(p_ws, caller) < 1 THEN
    RAISE EXCEPTION 'comment: refused' USING ERRCODE = '42501';
  END IF;
  SELECT c.post_id, c.author_kind, c.author_id INTO stored FROM app.content_comments AS c
    WHERE c.workspace_id = p_ws AND c.id = p_comment AND c.deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'comment: refused' USING ERRCODE = '42501';
  ELSIF NOT (stored.author_kind = 'member' AND stored.author_id = caller)
     AND NOT (stored.author_kind = 'share' AND app.has_permission(p_ws, caller, 'share.manage')) THEN
    RAISE EXCEPTION 'comment: not_author' USING ERRCODE = 'SH403';
  END IF;
  UPDATE app.content_comments AS c
    SET body = '', suggestion = NULL, author_name = NULL, deleted_at = clock_timestamp()
    WHERE c.workspace_id = p_ws AND c.id = p_comment;
  PERFORM app.audit_insert('comment.deleted', 'comment', p_comment::text, p_request_id, p_ip,
    jsonb_build_object('post_id', stored.post_id, 'comment_id', p_comment));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.comment_delete(p_ws uuid, p_comment uuid, p_request_id text, p_ip bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.comment_set_visibility(p_ws uuid, p_comment uuid, p_visibility text, p_request_id text, p_ip bytea) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  stored record;
BEGIN
  PERFORM set_config('app.job_purpose', 'comment_visibility', true);
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL OR NOT (p_ws = ANY (app.ws_ids()))
     OR app.tenancy_rank(p_ws, caller) < 1 THEN
    RAISE EXCEPTION 'comment: refused' USING ERRCODE = '42501';
  END IF;
  IF p_visibility IS NULL THEN
    RAISE EXCEPTION 'comment: visibility required' USING ERRCODE = '22023';
  END IF;
  SELECT c.* INTO stored FROM app.content_comments AS c
    WHERE c.workspace_id = p_ws AND c.id = p_comment AND c.deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'comment: refused' USING ERRCODE = '42501';
  ELSIF NOT (stored.author_kind = 'member' AND stored.author_id = caller)
     AND NOT app.has_permission(p_ws, caller, 'settings.manage') THEN
    RAISE EXCEPTION 'comment: not_author' USING ERRCODE = 'SH403';
  END IF;
  IF stored.visibility <> p_visibility THEN
    UPDATE app.content_comments AS c SET visibility = p_visibility WHERE c.workspace_id = p_ws AND c.id = p_comment;
    PERFORM app.audit_insert('comment.visibility_changed', 'comment', p_comment::text, p_request_id, p_ip,
      jsonb_build_object('post_id', stored.post_id, 'comment_id', p_comment, 'from', stored.visibility,
        'to', p_visibility));
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.comment_set_visibility(p_ws uuid, p_comment uuid, p_visibility text, p_request_id text, p_ip bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.create_share_link(p_ws uuid, p_kind text, p_post uuid, p_expires timestamp with time zone, p_token_hash bytea, p_provider text DEFAULT NULL::text, p_host text DEFAULT NULL::text, p_expected text DEFAULT NULL::text) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  made constant uuid := uuidv7();
  stamp constant timestamptz := clock_timestamp();
  pinned uuid;
  violated text;
BEGIN
  PERFORM set_config('app.job_purpose', 'share_admin', true);
  IF p_ws IS NULL OR p_kind IS NULL OR p_expires IS NULL OR p_token_hash IS NULL
     OR octet_length(p_token_hash) <> 32 OR p_kind NOT IN ('calendar', 'preview', 'connect')
     OR (p_kind = 'preview') <> (p_post IS NOT NULL) OR (p_kind = 'connect') <> (p_provider IS NOT NULL)
     OR (p_kind <> 'connect' AND (p_host IS NOT NULL OR p_expected IS NOT NULL))
     OR p_expires <= stamp OR p_expires > stamp + interval '90 days' THEN
    RAISE EXCEPTION 'share: invalid link' USING ERRCODE = '22023';
  END IF;
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL OR NOT (p_ws = ANY (app.ws_ids()))
     OR NOT app.has_permission(p_ws, caller, 'share.manage') THEN
    RAISE EXCEPTION 'share: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM app.workspaces AS w WHERE w.id = p_ws AND w.archived_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'share: refused' USING ERRCODE = '42501';
  END IF;
  IF p_kind = 'preview' THEN
    SELECT p.current_version_id INTO pinned
      FROM app.posts AS p WHERE p.workspace_id = p_ws AND p.id = p_post AND p.deleted_at IS NULL;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'share: refused' USING ERRCODE = '42501';
    ELSIF pinned IS NULL THEN
      RAISE EXCEPTION 'share: invalid link' USING ERRCODE = '22023';
    END IF;
  END IF;
  IF (SELECT count(*) FROM app.share_links AS l
      WHERE l.workspace_id = p_ws AND l.revoked_at IS NULL AND l.expires_at > stamp) >= 200 THEN
    RAISE EXCEPTION 'share: share_link_cap' USING ERRCODE = '53400';
  END IF;
  BEGIN
    INSERT INTO app.share_links (id, workspace_id, kind, token_hash, expires_at, created_by)
      VALUES (made, p_ws, p_kind, p_token_hash, p_expires, caller);
  EXCEPTION WHEN unique_violation THEN
    GET STACKED DIAGNOSTICS violated = CONSTRAINT_NAME;
    IF violated IS DISTINCT FROM 'share_links_token_key' THEN
      RAISE;
    END IF;
    RAISE EXCEPTION 'share: token_reused' USING ERRCODE = 'SH409';
  END;
  IF p_kind = 'preview' THEN
    INSERT INTO app.share_link_items (workspace_id, link_id, post_id, version_id) VALUES (p_ws, made, p_post, pinned);
  ELSIF p_kind = 'connect' THEN
    INSERT INTO app.share_link_connect (workspace_id, link_id, provider_id, instance_host, expected_account)
      VALUES (p_ws, made, p_provider, p_host, p_expected);
  END IF;
  PERFORM app.audit_insert('share.created', 'share_link', made::text, NULL, NULL,
    jsonb_build_object('kind', p_kind, 'expires_at', p_expires));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN made;
END
$$;

ALTER FUNCTION app.create_share_link(p_ws uuid, p_kind text, p_post uuid, p_expires timestamp with time zone, p_token_hash bytea, p_provider text, p_host text, p_expected text) OWNER TO shoutory_definer;

CREATE FUNCTION app.deactivate_approval_policy(workspace_id uuid, expected_version integer, confirm boolean) RETURNS TABLE(policy_id uuid, version integer, waiting integer, drafted integer, deactivated boolean)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  held record;
  releasing integer;
  drafting integer;
  at_version integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_policy_deactivate', true);
  PERFORM app.tenancy_enter('approval_policy', deactivate_approval_policy.workspace_id, app.principal_id(), 4);
  SELECT x.id, x.version INTO held FROM app.approval_policies AS x
    WHERE x.workspace_id = deactivate_approval_policy.workspace_id AND x.active FOR UPDATE;
  IF NOT FOUND OR held.version IS DISTINCT FROM deactivate_approval_policy.expected_version THEN
    RAISE EXCEPTION 'approval_policy: version_changed' USING ERRCODE = 'SH409';
  END IF;
  SELECT count(DISTINCT o.post_id) FILTER (WHERE NOT o.to_draft), count(DISTINCT o.post_id) FILTER (WHERE o.to_draft)
    INTO releasing, drafting FROM app.approval_off_plan(deactivate_approval_policy.workspace_id) AS o;
  at_version := held.version;
  IF deactivate_approval_policy.confirm IS TRUE THEN
    UPDATE app.approval_policies AS x SET active = false, version = x.version + 1, updated_at = clock_timestamp()
      WHERE x.workspace_id = deactivate_approval_policy.workspace_id AND x.id = held.id
      RETURNING x.version INTO at_version;
    PERFORM app.approval_deactivate_apply(deactivate_approval_policy.workspace_id);
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN QUERY SELECT held.id, at_version, releasing, drafting, deactivate_approval_policy.confirm IS TRUE;
END
$$;

ALTER FUNCTION app.deactivate_approval_policy(workspace_id uuid, expected_version integer, confirm boolean) OWNER TO shoutory_definer;

CREATE FUNCTION app.decide_approval_step(p_ws uuid, p_request uuid, p_decision text, p_comment text, p_providers jsonb, p_request_id text, p_ip bytea) RETURNS TABLE(outcome text, request_state text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  note constant text := nullif(btrim(p_comment), '');
  deciding text := 'member';
  done record;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  IF NOT (p_ws = ANY (app.ws_ids())) THEN
    RAISE EXCEPTION 'approval: refused' USING ERRCODE = '42501';
  END IF;
  IF app.principal_kind() = 'service' THEN
    PERFORM app.agent_gate(p_ws);
    PERFORM app.agent_decider(p_ws, 'approvals:decide');
    deciding := 'agent';
  ELSIF app.principal_kind() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'approval: refused' USING ERRCODE = '42501';
  END IF;
  IF caller IS NULL OR NOT (p_ws = ANY (app.ws_ids())) THEN
    RAISE EXCEPTION 'approval: refused' USING ERRCODE = '42501';
  END IF;
  IF p_decision IS NULL OR p_decision NOT IN ('approve', 'request_changes', 'reject')
     OR (p_decision = 'request_changes' AND note IS NULL) THEN
    RAISE EXCEPTION 'approval: refused' USING ERRCODE = '22023';
  END IF;
  SELECT d.* INTO done FROM app.approval_decide(p_ws, p_request, deciding, caller, NULL, NULL, NULL, p_decision, note,
    p_providers) AS d;
  IF done.outcome <> 'stale_version' THEN
    PERFORM app.audit_insert('approval.decided', 'approval_request', p_request::text, p_request_id, p_ip,
      jsonb_build_object('decision', p_decision, 'step_no', done.decided_step, 'outcome', done.outcome,
        'post_id', done.decided_post));
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN QUERY SELECT done.outcome, done.request_state;
END
$$;

ALTER FUNCTION app.decide_approval_step(p_ws uuid, p_request uuid, p_decision text, p_comment text, p_providers jsonb, p_request_id text, p_ip bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.issue_portal_grant(p_ws uuid, p_contact uuid, p_scope text, p_items jsonb, p_token_hash bytea, p_expires timestamp with time zone, p_handed boolean DEFAULT false) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $_$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  stamp constant timestamptz := clock_timestamp();
  made uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'portal_grant_admin', true);
  IF p_ws IS NULL OR p_contact IS NULL OR p_scope IS NULL OR p_token_hash IS NULL OR p_expires IS NULL THEN
    RAISE EXCEPTION 'portal: invalid grant' USING ERRCODE = '22023';
  END IF;
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL OR NOT (p_ws = ANY (app.ws_ids()))
     OR NOT app.has_permission(p_ws, caller, 'portal.manage') THEN
    RAISE EXCEPTION 'portal: refused' USING ERRCODE = '42501';
  END IF;
  IF p_scope NOT IN ('items', 'workspace_review_scope') OR p_expires <= stamp
     OR p_expires > stamp + interval '90 days'
     OR (p_scope = 'items' AND (jsonb_typeof(p_items) IS DISTINCT FROM 'array'
       OR jsonb_array_length(p_items) NOT BETWEEN 1 AND 100))
     OR (p_scope <> 'items' AND p_items IS NOT NULL)
     OR p_handed IS NULL OR (p_handed AND p_scope <> 'workspace_review_scope') THEN
    RAISE EXCEPTION 'portal: invalid grant' USING ERRCODE = '22023';
  END IF;
  -- The lock makes a make that runs beside the switch going off wait, and then read it off.
  IF p_handed THEN
    PERFORM 1 FROM app.workspaces AS w WHERE w.id = p_ws AND w.portal_handed_links FOR SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'portal: handed_links_off' USING ERRCODE = 'SH409';
    END IF;
  END IF;
  IF p_scope = 'items' AND EXISTS (SELECT 1 FROM jsonb_array_elements(p_items) AS e
      WHERE jsonb_typeof(e) IS DISTINCT FROM 'object'
        OR NOT coalesce(e ->> 'post_id' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$', false)
        OR NOT coalesce(e ->> 'version_id' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$', false))
  THEN
    RAISE EXCEPTION 'portal: invalid grant' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (SELECT 1 FROM app.portal_contacts AS c
      WHERE c.workspace_id = p_ws AND c.id = p_contact AND c.status = 'disabled') THEN
    RAISE EXCEPTION 'portal: contact_disabled' USING ERRCODE = 'SH409';
  END IF;
  made := app.portal_swap_grant(p_ws, p_contact, p_scope, p_items, p_token_hash, p_expires, caller, NULL, p_handed);
  IF made IS NULL THEN
    RAISE EXCEPTION 'portal: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM app.audit_insert('portal.grant_issued', 'portal_grant', made::text, NULL, NULL,
    jsonb_build_object('portal_contact_id', p_contact, 'scope', p_scope, 'expires_at', p_expires, 'handed', p_handed));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN made;
END
$_$;

ALTER FUNCTION app.issue_portal_grant(p_ws uuid, p_contact uuid, p_scope text, p_items jsonb, p_token_hash bytea, p_expires timestamp with time zone, p_handed boolean) OWNER TO shoutory_definer;

CREATE FUNCTION app.portal_branding_logo(p_ws uuid) RETURNS TABLE(object_key text, mime text, byte_size bigint, sha256 text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'portal_session', true);
  PERFORM app.portal_lock_grant(p_ws);
  RETURN QUERY
    SELECT d.object_key, a.mime, d.byte_size, encode(d.sha256, 'hex')
      FROM app.branding_resolved(p_ws) AS r
      JOIN app.media_assets AS a ON a.workspace_id = r.logo_workspace_id AND a.id = r.logo_media_id
        AND a.state = 'ready'
      JOIN app.media_derivatives AS d ON d.workspace_id = a.workspace_id AND d.media_id = a.id
        AND d.profile = 'stripped' AND d.state = 'ready';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'portal: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.portal_branding_logo(p_ws uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.portal_comment(p_ws uuid, p_post uuid, p_version uuid, p_anchor jsonb, p_body text, p_request_id text, p_ip bytea) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  made constant uuid := uuidv7();
  note constant text := nullif(btrim(p_body), '');
  mine constant uuid := app.portal_grant_id();
  contact uuid;
  org uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'portal_session', true);
  contact := app.portal_lock_grant(p_ws);
  PERFORM 1 FROM app.client_review_items AS i
    WHERE i.workspace_id = p_ws AND i.grant_id = mine AND i.post_id = p_post AND i.version_id = p_version
      AND i.revoked_at IS NULL AND i.expires_at > clock_timestamp();
  IF NOT FOUND THEN
    RAISE EXCEPTION 'portal: refused' USING ERRCODE = '42501';
  ELSIF note IS NULL OR char_length(note) > 2000 OR octet_length(p_ip) IS DISTINCT FROM 32
     OR (p_anchor IS NOT NULL AND jsonb_typeof(p_anchor) IS DISTINCT FROM 'object') THEN
    RAISE EXCEPTION 'portal: invalid comment' USING ERRCODE = '22023';
  END IF;
  PERFORM 1 FROM app.post_versions AS f WHERE f.workspace_id = p_ws AND f.post_id = p_post AND f.id = p_version
    FOR NO KEY UPDATE;
  IF (SELECT count(*) FROM app.content_comments AS k
        WHERE k.workspace_id = p_ws AND k.post_id = p_post AND k.version_id = p_version AND k.deleted_at IS NULL
          AND k.author_kind <> 'share'
      ) >= 200 THEN
    RAISE EXCEPTION 'portal: comment_cap' USING ERRCODE = '53400';
  END IF;
  INSERT INTO app.content_comments (id, workspace_id, post_id, version_id, anchor, visibility, author_kind, author_id,
      body)
    VALUES (made, p_ws, p_post, p_version, p_anchor, 'client', 'portal', contact, note);
  SELECT w.organization_id INTO org FROM app.workspaces AS w WHERE w.id = p_ws;
  PERFORM app.audit_append(p_ws, org, 'portal', contact::text, 'portal.comment_created', 'comment', made::text,
    p_request_id, p_ip, jsonb_build_object('post_id', p_post, 'version_id', p_version, 'portal_grant_id', mine));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN made;
END
$$;

ALTER FUNCTION app.portal_comment(p_ws uuid, p_post uuid, p_version uuid, p_anchor jsonb, p_body text, p_request_id text, p_ip bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.portal_comments(p_ws uuid, p_post uuid, p_version uuid, p_after uuid, p_limit integer) RETURNS TABLE(id uuid, body text, anchor jsonb, resolved boolean, created_at timestamp with time zone, mine boolean, from_team boolean, edited boolean)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  mine constant uuid := app.portal_grant_id();
  contact uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'portal_session', true);
  contact := app.portal_lock_grant(p_ws);
  IF p_post IS NULL OR p_version IS NULL OR p_limit IS NULL OR p_limit <= 0 THEN
    RAISE EXCEPTION 'portal: invalid comments' USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM app.client_review_items AS i
      WHERE i.workspace_id = p_ws AND i.grant_id = mine AND i.post_id = p_post AND i.version_id = p_version
        AND i.revoked_at IS NULL AND i.expires_at > clock_timestamp()) THEN
    RAISE EXCEPTION 'portal: refused' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT k.id, k.body, k.anchor, k.resolved_at IS NOT NULL, k.created_at,
        k.author_kind = 'portal', k.author_kind = 'member', k.edited_at IS NOT NULL
      FROM app.content_comments AS k
      WHERE k.workspace_id = p_ws AND k.post_id = p_post AND k.version_id = p_version AND k.visibility = 'client'
        AND k.deleted_at IS NULL
        AND (k.author_kind = 'member' OR (k.author_kind = 'portal' AND k.author_id = contact))
        AND (p_after IS NULL OR (k.created_at, k.id) > (SELECT c.created_at, c.id FROM app.content_comments AS c
          WHERE c.workspace_id = p_ws AND c.post_id = p_post AND c.version_id = p_version AND c.id = p_after))
      ORDER BY k.created_at, k.id
      LIMIT least(p_limit, 50);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.portal_comments(p_ws uuid, p_post uuid, p_version uuid, p_after uuid, p_limit integer) OWNER TO shoutory_definer;

CREATE FUNCTION app.portal_context(p_device bytea) RETURNS TABLE(grant_id uuid, workspace_id uuid, organization_id uuid, portal_contact_id uuid, scope text, expires_at timestamp with time zone)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR app.job_purpose() IS DISTINCT FROM 'portal_context' THEN
    RAISE EXCEPTION 'portal: refused' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY SELECT g.id, g.workspace_id, w.organization_id, g.portal_contact_id, g.scope, g.expires_at
    FROM app.portal_grants AS g
    JOIN app.portal_contacts AS c ON c.workspace_id = g.workspace_id AND c.id = g.portal_contact_id
      AND c.status = 'active'
    JOIN app.workspaces AS w ON w.id = g.workspace_id AND w.archived_at IS NULL
    WHERE g.device_cookie_hash = p_device AND g.revoked_at IS NULL AND g.expires_at > clock_timestamp()
      AND (NOT g.handed OR app.portal_maker_ok(g.workspace_id, g.created_by));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.portal_context(p_device bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.portal_decide(p_ws uuid, p_request uuid, p_decision text, p_note text, p_providers jsonb, p_request_id text, p_ip bytea, p_ip_raw inet, p_claimed_name text, p_claimed_email text) RETURNS TABLE(outcome text, request_state text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  mine constant uuid := app.portal_grant_id();
  note constant text := nullif(btrim(p_note), '');
  name constant text := btrim(p_claimed_name);
  email constant text := btrim(p_claimed_email);
  contact uuid;
  org uuid;
  identity uuid;
  by_hand uuid;
  req record;
  done record;
BEGIN
  PERFORM set_config('app.job_purpose', 'portal_session', true);
  IF p_ws IS NULL THEN
    RAISE EXCEPTION 'portal: invalid decision' USING ERRCODE = '22023';
  END IF;
  -- A caller that is not a live review session is refused before any lock; the policy row is taken before the grant.
  IF app.principal_kind() IS DISTINCT FROM 'portal' OR app.portal_link_kind() IS DISTINCT FROM 'review'
     OR mine IS NULL OR NOT (p_ws = ANY (app.ws_ids())) OR NOT EXISTS (SELECT 1 FROM app.portal_grants AS g
       WHERE g.workspace_id = p_ws AND g.id = mine AND g.revoked_at IS NULL AND g.expires_at > clock_timestamp()) THEN
    RAISE EXCEPTION 'portal: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM app.approval_lock_policy(p_ws);
  contact := app.portal_lock_grant(p_ws);
  IF p_request IS NULL OR p_decision IS NULL OR p_decision NOT IN ('approve', 'request_changes')
     OR (p_decision = 'request_changes' AND note IS NULL) OR p_providers IS NULL
     OR coalesce(char_length(name), 0) NOT BETWEEN 1 AND 200 OR coalesce(char_length(email), 0) NOT BETWEEN 3 AND 320
     OR p_ip_raw IS NULL OR octet_length(p_ip) IS DISTINCT FROM 32 THEN
    RAISE EXCEPTION 'portal: invalid decision' USING ERRCODE = '22023';
  END IF;
  SELECT x.post_id, x.version_id INTO req FROM app.approval_requests AS x
    WHERE x.workspace_id = p_ws AND x.id = p_request;
  IF NOT FOUND OR NOT EXISTS (SELECT 1 FROM app.client_review_items AS i
      WHERE i.workspace_id = p_ws AND i.grant_id = mine AND i.post_id = req.post_id
        AND i.version_id = req.version_id AND i.revoked_at IS NULL AND i.expires_at > clock_timestamp()) THEN
    RAISE EXCEPTION 'portal: refused' USING ERRCODE = '42501';
  END IF;
  SELECT d.* INTO done FROM app.approval_decide(p_ws, p_request, 'portal', contact, mine, name, email, p_decision,
    note, p_providers) AS d;
  IF done.outcome <> 'stale_version' THEN
    SELECT x.claimed_identity_id, x.handed_by INTO identity, by_hand FROM app.approval_decisions AS x
      WHERE x.workspace_id = p_ws AND x.id = done.decided_id;
    SELECT w.organization_id INTO org FROM app.workspaces AS w WHERE w.id = p_ws;
    PERFORM app.audit_append(p_ws, org, 'portal', contact::text, 'approval.decided', 'approval_request',
      p_request::text, p_request_id, p_ip, jsonb_build_object('decision', p_decision, 'step_no', done.decided_step,
        'outcome', done.outcome, 'post_id', done.decided_post, 'portal_grant_id', mine,
        'claimed_identity_id', identity)
        || CASE WHEN by_hand IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('handed_by', by_hand) END);
    INSERT INTO app.portal_decision_ips (decision_id, workspace_id, ip, ip_hmac)
      VALUES (done.decided_id, p_ws, substring(inet_send(p_ip_raw) FROM 5), p_ip);
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN QUERY SELECT done.outcome, done.request_state;
END
$$;

ALTER FUNCTION app.portal_decide(p_ws uuid, p_request uuid, p_decision text, p_note text, p_providers jsonb, p_request_id text, p_ip bytea, p_ip_raw inet, p_claimed_name text, p_claimed_email text) OWNER TO shoutory_definer;

RESET ROLE;
CREATE FUNCTION app.portal_grant_id() RETURNS uuid
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $_$
  SELECT CASE WHEN v ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN v::uuid END
  FROM (SELECT current_setting('app.portal_grant_id', true) AS v) AS setting
$_$;

ALTER FUNCTION app.portal_grant_id() OWNER TO shoutory_owner;

SET ROLE shoutory_definer;
CREATE FUNCTION app.portal_has_open_comment(p_ws uuid, p_post uuid, p_version uuid) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  mine constant uuid := app.portal_grant_id();
  contact uuid;
  found boolean;
BEGIN
  PERFORM set_config('app.job_purpose', 'portal_session', true);
  contact := app.portal_lock_grant(p_ws);
  IF p_post IS NULL OR p_version IS NULL THEN
    RAISE EXCEPTION 'portal: invalid comments' USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM app.client_review_items AS i
      WHERE i.workspace_id = p_ws AND i.grant_id = mine AND i.post_id = p_post AND i.version_id = p_version
        AND i.revoked_at IS NULL AND i.expires_at > clock_timestamp()) THEN
    RAISE EXCEPTION 'portal: refused' USING ERRCODE = '42501';
  END IF;
  SELECT EXISTS (SELECT 1 FROM app.content_comments AS k
      WHERE k.workspace_id = p_ws AND k.post_id = p_post AND k.version_id = p_version AND k.visibility = 'client'
        AND k.resolved_at IS NULL AND k.deleted_at IS NULL
        AND (k.author_kind = 'member' OR (k.author_kind = 'portal' AND k.author_id = contact))) INTO found;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN found;
END
$$;

ALTER FUNCTION app.portal_has_open_comment(p_ws uuid, p_post uuid, p_version uuid) OWNER TO shoutory_definer;

-- What a hold would answer for a variant: the one reading that the hold, the review page and the list of approved
-- posts that have not gone out all use. It reads with the caller's rights.
CREATE FUNCTION app.portal_send_answer(p_ws uuid, p_variant uuid) RETURNS text
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  SELECT CASE
      WHEN v.held_at IS NOT NULL THEN 'already_on_hold'
      WHEN live.state = 'needs_human' AND live.effect = 'none' THEN 'not_waiting'
      WHEN live.state IN ('pending', 'retry_wait', 'paused', 'blocked_reconnect') AND live.effect = 'none'
        AND live.part_index = 0 THEN 'held'
      WHEN live.state IS NOT NULL OR v.schedule_state = 'in_progress' THEN 'already_being_sent'
      WHEN v.schedule_state IN ('scheduled', 'needs_approval') THEN 'held'
      ELSE 'not_waiting' END
    FROM app.post_variants AS v
    LEFT JOIN LATERAL (SELECT o.state, o.effect, o.part_index FROM app.operations AS o
      WHERE o.workspace_id = v.workspace_id AND o.variant_id = v.id AND o.kind = 'publish'
        AND o.state NOT IN ('published', 'failed', 'cancelled', 'missed', 'superseded_after_unknown_outcome')
      ORDER BY o.part_index DESC LIMIT 1) AS live ON true
    WHERE v.workspace_id = p_ws AND v.id = p_variant
$$;

ALTER FUNCTION app.portal_send_answer(p_ws uuid, p_variant uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.portal_hold(p_ws uuid, p_request uuid, p_note text, p_request_id text, p_ip bytea) RETURNS TABLE(variant_id uuid, answer text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  mine constant uuid := app.portal_grant_id();
  note constant text := nullif(btrim(p_note), '');
  contact uuid;
  req record;
  r record;
  org uuid;
  ids uuid[];
  answers text[];
  held uuid[];
  units uuid[];
  cancelled uuid[] := '{}';
BEGIN
  PERFORM set_config('app.job_purpose', 'portal_session', true);
  contact := app.portal_lock_grant(p_ws);
  IF p_request IS NULL OR note IS NULL OR char_length(note) > 2000 OR p_request_id IS NULL
     OR octet_length(p_ip) IS DISTINCT FROM 32 THEN
    RAISE EXCEPTION 'portal: invalid hold' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'portal_hold', true);
  SELECT x.post_id, x.version_id, x.cycle, x.variant_fingerprints INTO req FROM app.approval_requests AS x
    WHERE x.workspace_id = p_ws AND x.id = p_request AND x.kind IN ('publish', 'budget');
  IF NOT FOUND OR NOT EXISTS (SELECT 1 FROM app.client_review_items AS i
      WHERE i.workspace_id = p_ws AND i.grant_id = mine AND i.post_id = req.post_id
        AND i.version_id = req.version_id AND i.revoked_at IS NULL AND i.expires_at > clock_timestamp())
    OR NOT EXISTS (SELECT 1 FROM app.approval_decisions AS d
      WHERE d.workspace_id = p_ws AND d.request_id = p_request AND d.cycle = req.cycle
        AND d.decider_kind = 'portal' AND d.decider_id = contact AND d.decision = 'approve') THEN
    RAISE EXCEPTION 'portal: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM app.posts AS p WHERE p.workspace_id = p_ws AND p.id = req.post_id AND p.deleted_at IS NULL
    FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'post: hold_not_possible' USING ERRCODE = 'SH409';
  END IF;
  SELECT coalesce(array_agg(l.id), '{}') INTO ids FROM (SELECT v.id FROM app.post_variants AS v
    WHERE v.workspace_id = p_ws AND v.post_id = req.post_id AND jsonb_exists(req.variant_fingerprints, v.id::text)
      AND (v.frozen_version_id IS NULL OR v.frozen_version_id = req.version_id)
    ORDER BY v.id FOR NO KEY UPDATE) AS l;
  -- A claim in progress holds its row, so the states read after this are the ones the claim left.
  PERFORM 1 FROM app.operations AS o WHERE o.workspace_id = p_ws AND o.variant_id = ANY (ids) AND o.kind = 'publish'
    ORDER BY o.id FOR UPDATE;
  SELECT array_agg(a.id ORDER BY a.id), array_agg(app.portal_send_answer(p_ws, a.id) ORDER BY a.id)
    INTO ids, answers
    FROM unnest(ids) AS a (id);
  IF NOT coalesce('held' = ANY (answers), false) THEN
    RAISE EXCEPTION 'post: %', CASE WHEN 'already_being_sent' = ANY (answers) THEN 'already_being_sent'
      WHEN 'already_on_hold' = ANY (answers) THEN 'already_on_hold' ELSE 'hold_not_possible' END USING ERRCODE = 'SH409';
  END IF;
  held := ARRAY(SELECT u.id FROM unnest(ids, answers) AS u (id, said) WHERE u.said = 'held');
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  units := ARRAY(SELECT u.policy_id FROM app.agent_post_units AS u WHERE u.workspace_id = p_ws AND u.post_id = req.post_id);
  PERFORM set_config('app.job_purpose', 'portal_hold', true);
  INSERT INTO app.content_comments (workspace_id, post_id, version_id, visibility, author_kind, author_id, body)
    VALUES (p_ws, req.post_id, req.version_id, 'client', 'portal', contact, note);
  UPDATE app.post_variants AS v SET held_at = clock_timestamp(), held_by_contact = contact,
      updated_at = clock_timestamp()
    WHERE v.workspace_id = p_ws AND v.id = ANY (held);
  FOR r IN SELECT o.id AS oid, o.state AS was, o.variant_id AS vid FROM app.operations AS o
      WHERE o.workspace_id = p_ws AND o.variant_id = ANY (held) AND o.kind = 'publish'
        AND o.state IN ('pending', 'retry_wait', 'paused', 'blocked_reconnect') ORDER BY o.id
  LOOP
    UPDATE app.operations AS o SET state = 'cancelled', last_actor = 'U', reason_code = NULL, blocked_since = NULL,
        lease_owner = NULL, lease_expires_at = NULL, heartbeat_at = NULL, processing_deadline = NULL,
        poll_deadline = NULL
      WHERE o.workspace_id = p_ws AND o.id = r.oid AND o.state = r.was AND o.effect = 'none';
    IF NOT FOUND THEN
      RAISE EXCEPTION 'portal_hold: an operation changed under its lock';
    END IF;
    INSERT INTO app.outbox (workspace_id, type, payload)
      VALUES (p_ws, 'operation.cancelled', jsonb_build_object('operation_id', r.oid, 'from', r.was, 'to', 'cancelled'));
    cancelled := cancelled || r.vid;
  END LOOP;
  IF cardinality(cancelled) > 0 THEN
    -- The rollup of a cancelled send leaves a draft; a held post is still scheduled.
    UPDATE app.post_variants AS v SET schedule_state = 'scheduled', admit_skip_until = NULL,
        updated_at = clock_timestamp()
      WHERE v.workspace_id = p_ws AND v.id = ANY (cancelled);
    UPDATE app.posts AS p SET
        status = CASE WHEN p.status = 'archived' THEN p.status
          WHEN EXISTS (SELECT 1 FROM app.post_variants AS s WHERE s.workspace_id = p_ws AND s.post_id = p.id
            AND s.schedule_state = 'held') THEN 'needs_attention' ELSE 'scheduled' END,
        targets_total = (SELECT count(*) FROM app.post_variants AS s WHERE s.workspace_id = p_ws AND s.post_id = p.id
          AND s.schedule_state <> 'draft'),
        updated_at = clock_timestamp()
      WHERE p.workspace_id = p_ws AND p.id = req.post_id;
    -- The cancel gave units up for a moment: their agents take them back, over the cap if that is how they had them.
    PERFORM app.agent_units_sync(p_ws, req.post_id, units);
    PERFORM set_config('app.job_purpose', 'portal_hold', true);
  END IF;
  INSERT INTO app.outbox (workspace_id, type, payload)
    VALUES (p_ws, 'post.held_by_client', jsonb_build_object('post_id', req.post_id));
  SELECT w.organization_id INTO org FROM app.workspaces AS w WHERE w.id = p_ws;
  PERFORM app.audit_append(p_ws, org, 'portal', contact::text, 'post.held', 'post', req.post_id::text, p_request_id,
    p_ip, jsonb_build_object('version_id', req.version_id, 'variant_ids', to_jsonb(held), 'portal_grant_id', mine));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN QUERY SELECT u.id, u.said FROM unnest(ids, answers) AS u (id, said);
END
$$;

ALTER FUNCTION app.portal_hold(p_ws uuid, p_request uuid, p_note text, p_request_id text, p_ip bytea) OWNER TO shoutory_definer;

RESET ROLE;
CREATE FUNCTION app.portal_link_kind() RETURNS text
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  SELECT CASE WHEN v IN ('review', 'calendar', 'preview', 'connect') THEN v END
  FROM (SELECT current_setting('app.portal_link_kind', true) AS v) AS setting
$$;

ALTER FUNCTION app.portal_link_kind() OWNER TO shoutory_owner;

SET ROLE shoutory_definer;
CREATE FUNCTION app.portal_lock_grant(p_ws uuid) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  mine constant uuid := app.portal_grant_id();
  contact uuid;
  by_hand boolean;
  maker uuid;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'portal' OR app.portal_link_kind() IS DISTINCT FROM 'review'
     OR mine IS NULL OR NOT (p_ws = ANY (app.ws_ids())) THEN
    RAISE EXCEPTION 'portal: refused' USING ERRCODE = '42501';
  END IF;
  SELECT g.portal_contact_id, g.handed, g.created_by INTO contact, by_hand, maker FROM app.portal_grants AS g
    WHERE g.workspace_id = p_ws AND g.id = mine AND g.revoked_at IS NULL AND g.expires_at > clock_timestamp()
    FOR SHARE;
  IF by_hand AND NOT app.portal_maker_ok(p_ws, maker) THEN
    RAISE EXCEPTION 'portal: refused' USING ERRCODE = '42501';
  END IF;
  IF contact IS NULL OR NOT EXISTS (SELECT 1 FROM app.portal_contacts AS c
      WHERE c.workspace_id = p_ws AND c.id = contact AND c.status = 'active') THEN
    RAISE EXCEPTION 'portal: refused' USING ERRCODE = '42501';
  END IF;
  RETURN contact;
END
$$;

ALTER FUNCTION app.portal_lock_grant(p_ws uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.portal_media(p_ws uuid, p_media uuid, p_profile text) RETURNS TABLE(object_key text, mime text, byte_size bigint, sha256 text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $_$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  mine constant uuid := app.portal_grant_id();
BEGIN
  PERFORM set_config('app.job_purpose', 'portal_session', true);
  PERFORM app.portal_lock_grant(p_ws);
  IF p_media IS NULL OR p_profile IS NULL THEN
    RAISE EXCEPTION 'portal: invalid media' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
    SELECT d.object_key, a.mime, d.byte_size, encode(d.sha256, 'hex')
      FROM app.media_derivatives AS d
      JOIN app.media_assets AS a ON a.workspace_id = d.workspace_id AND a.id = d.media_id AND a.state = 'ready'
      WHERE d.workspace_id = p_ws AND d.media_id = p_media AND d.profile = p_profile
        AND d.state = 'ready'
        AND EXISTS (SELECT 1 FROM app.client_review_items AS i
          JOIN app.post_versions AS f ON f.workspace_id = i.workspace_id AND f.post_id = i.post_id
            AND f.id = i.version_id
          WHERE i.workspace_id = p_ws AND i.grant_id = mine AND i.revoked_at IS NULL
            AND i.expires_at > clock_timestamp()
            AND (jsonb_path_exists(f.snapshot, '$.draft.variants[*].media[*] ? (@.media_id == $m)',
                jsonb_build_object('m', p_media::text))
              OR jsonb_path_exists(f.snapshot, '$.draft.variants[*].card.image ? (@.media_id == $m)',
                jsonb_build_object('m', p_media::text)))
            -- A smaller copy is shown only where the version shown sends it.
            AND (p_profile IN ('thumb', 'stripped') OR jsonb_path_exists(f.snapshot,
              '$.resolved.variants[*].fit.keyvalue() ? (@.key == $m && @.value == $p)',
              jsonb_build_object('m', p_media::text, 'p', p_profile))));
  IF NOT FOUND THEN
    RAISE EXCEPTION 'portal: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$_$;

ALTER FUNCTION app.portal_media(p_ws uuid, p_media uuid, p_profile text) OWNER TO shoutory_definer;

CREATE FUNCTION app.portal_open(p_token bytea, p_device bytea, p_current bytea, p_request_id text, p_ip bytea, p_drained boolean) RETURNS TABLE(outcome text, own_device boolean, grant_id uuid, workspace_id uuid, organization_id uuid, scope text, expires_at timestamp with time zone, contact_email text, contact_locale text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  opened record;
  seen record;
  org uuid;
  ended boolean;
  own boolean;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR app.job_purpose() IS DISTINCT FROM 'portal_open' THEN
    RAISE EXCEPTION 'portal: refused' USING ERRCODE = '42501';
  END IF;
  IF p_token IS NULL OR octet_length(p_token) <> 32 OR p_device IS NULL OR octet_length(p_device) <> 32
     OR (p_current IS NOT NULL AND octet_length(p_current) <> 32) OR p_request_id IS NULL
     OR char_length(p_request_id) NOT BETWEEN 1 AND 128 OR p_ip IS NULL OR octet_length(p_ip) <> 32
     OR p_drained IS NULL THEN
    RAISE EXCEPTION 'portal: invalid open' USING ERRCODE = '22023';
  END IF;
  UPDATE app.portal_grants AS g SET token_consumed_at = clock_timestamp(), device_cookie_hash = p_device
    FROM app.portal_contacts AS c
    WHERE g.token_hash = p_token AND g.token_consumed_at IS NULL AND g.revoked_at IS NULL
      AND g.expires_at > clock_timestamp()
      AND c.workspace_id = g.workspace_id AND c.id = g.portal_contact_id AND c.status = 'active'
      AND (NOT g.handed OR app.portal_maker_ok(g.workspace_id, g.created_by))
    RETURNING g.id, g.workspace_id, g.portal_contact_id, g.scope, g.expires_at INTO opened;
  IF FOUND THEN
    SELECT w.organization_id INTO org FROM app.workspaces AS w WHERE w.id = opened.workspace_id;
    PERFORM app.audit_append(opened.workspace_id, org, 'portal', opened.portal_contact_id::text,
      'portal.link_opened', 'portal_grant', opened.id::text, p_request_id, p_ip, '{}');
    RETURN QUERY SELECT 'opened', false, opened.id, opened.workspace_id, org, opened.scope, opened.expires_at,
      NULL::text, NULL::text;
  ELSE
    SELECT g.id, g.workspace_id, g.portal_contact_id, g.scope, g.revoked_at, g.expires_at, g.token_consumed_at,
        g.device_cookie_hash, g.handed, g.created_by, c.email, c.locale, c.status INTO seen
      FROM app.portal_grants AS g
      JOIN app.portal_contacts AS c ON c.workspace_id = g.workspace_id AND c.id = g.portal_contact_id
      WHERE g.token_hash = p_token;
    IF NOT FOUND THEN
      RETURN QUERY SELECT 'unknown', false, NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::timestamptz,
        NULL::text, NULL::text;
    ELSE
      ended := seen.revoked_at IS NOT NULL OR seen.expires_at <= clock_timestamp() OR seen.status <> 'active'
        OR (seen.handed AND NOT app.portal_maker_ok(seen.workspace_id, seen.created_by));
      own := p_current IS NOT NULL AND p_current = seen.device_cookie_hash;
      -- A press from the opening device is no failure: the caller gives its tokens back, so it locks nothing.
      IF p_drained AND (ended OR NOT own) THEN
        SELECT w.organization_id INTO org FROM app.workspaces AS w WHERE w.id = seen.workspace_id;
        PERFORM app.audit_append(seen.workspace_id, org, 'portal', seen.portal_contact_id::text,
          'portal.link_locked', 'portal_grant', seen.id::text, p_request_id, p_ip, '{}');
      END IF;
      IF ended THEN
        RETURN QUERY SELECT 'dead', false, seen.id, seen.workspace_id, NULL::uuid, seen.scope, seen.expires_at,
          CASE WHEN seen.revoked_at IS NULL THEN seen.email END, CASE WHEN seen.revoked_at IS NULL THEN seen.locale END;
      ELSE
        RETURN QUERY SELECT 'consumed', own, seen.id,
          seen.workspace_id, NULL::uuid, seen.scope, seen.expires_at, seen.email, seen.locale;
      END IF;
    END IF;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.portal_open(p_token bytea, p_device bytea, p_current bytea, p_request_id text, p_ip bytea, p_drained boolean) OWNER TO shoutory_definer;

CREATE FUNCTION app.portal_request_new_link(p_token bytea, p_new_hash bytea, p_request_id text, p_ip bytea) RETURNS TABLE(grant_id uuid, workspace_id uuid, organization_id uuid, contact_email text, contact_locale text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  old record;
  items jsonb;
  made uuid;
  org uuid;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR app.job_purpose() IS DISTINCT FROM 'portal_link' THEN
    RAISE EXCEPTION 'portal: refused' USING ERRCODE = '42501';
  END IF;
  IF p_token IS NULL OR octet_length(p_token) <> 32 OR p_new_hash IS NULL OR octet_length(p_new_hash) <> 32
     OR p_request_id IS NULL OR char_length(p_request_id) NOT BETWEEN 1 AND 128 OR p_ip IS NULL
     OR octet_length(p_ip) <> 32 THEN
    RAISE EXCEPTION 'portal: invalid request' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'portal_grant_admin', true);
  SELECT g.id, g.workspace_id, g.portal_contact_id, g.scope, g.created_by INTO old
    FROM app.portal_grants AS g WHERE g.token_hash = p_token;
  IF NOT FOUND THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN;
  END IF;
  IF old.scope = 'items' THEN
    SELECT jsonb_agg(jsonb_build_object('post_id', i.post_id, 'version_id', i.version_id)) INTO items
      FROM app.client_review_items AS i
      WHERE i.workspace_id = old.workspace_id AND i.grant_id = old.id AND EXISTS (SELECT 1 FROM app.posts AS p
        WHERE p.workspace_id = i.workspace_id AND p.id = i.post_id AND p.deleted_at IS NULL);
  END IF;
  IF old.scope = 'items' AND items IS NULL THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN;
  END IF;
  made := app.portal_swap_grant(old.workspace_id, old.portal_contact_id, old.scope, items, p_new_hash,
    clock_timestamp() + interval '14 days', old.created_by, old.id, false);
  IF made IS NOT NULL THEN
    SELECT w.organization_id INTO org FROM app.workspaces AS w WHERE w.id = old.workspace_id;
    PERFORM app.audit_append(old.workspace_id, org, 'portal', old.portal_contact_id::text,
      'portal.new_link_requested', 'portal_grant', made::text, p_request_id, p_ip,
      jsonb_build_object('previous_grant_id', old.id));
    RETURN QUERY SELECT made, old.workspace_id, org, c.email, c.locale FROM app.portal_contacts AS c
      WHERE c.workspace_id = old.workspace_id AND c.id = old.portal_contact_id;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.portal_request_new_link(p_token bytea, p_new_hash bytea, p_request_id text, p_ip bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.portal_review_list(p_ws uuid, p_decided boolean, p_after jsonb, p_unsent boolean DEFAULT false) RETURNS TABLE(request_id uuid, post_id uuid, version_id uuid, kind text, due_at timestamp with time zone, preview text, channels jsonb, thumb_media_id uuid, decision text, decided_at timestamp with time zone, open_comments integer, held boolean)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $_$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  mine constant uuid := app.portal_grant_id();
  contact uuid;
  after_id uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'portal_session', true);
  contact := app.portal_lock_grant(p_ws);
  IF p_decided IS NULL OR (p_after IS NOT NULL AND (jsonb_typeof(p_after) IS DISTINCT FROM 'object'
      OR p_after ->> 'request_id' !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')) THEN
    RAISE EXCEPTION 'portal: invalid list' USING ERRCODE = '22023';
  END IF;
  after_id := (p_after ->> 'request_id')::uuid;
  RETURN QUERY
    SELECT s.id, s.post_id, s.version_id, s.kind,
        (SELECT min(v.due_at) FROM app.post_variants AS v WHERE v.workspace_id = p_ws
          AND v.id IN (SELECT k::uuid FROM jsonb_object_keys(s.variant_fingerprints) AS k)),
        left(f.snapshot -> 'draft' -> 'variants' -> 0 ->> 'text', 140),
        (SELECT coalesce(jsonb_agg(c.display_name ORDER BY c.display_name), '[]'::jsonb) FROM app.channels AS c
          WHERE c.workspace_id = p_ws AND c.id IN (SELECT (e ->> 'channel_id')::uuid
            FROM jsonb_array_elements(f.snapshot -> 'draft' -> 'variants') AS e)),
        (SELECT (m ->> 'media_id')::uuid FROM jsonb_array_elements(f.snapshot -> 'draft' -> 'variants' -> 0 -> 'media')
          AS m LIMIT 1),
        s.decision, s.decided_at,
        (SELECT count(*)::integer FROM app.content_comments AS k WHERE k.workspace_id = p_ws
          AND k.post_id = s.post_id AND k.version_id = s.version_id AND k.visibility = 'client'
          AND k.resolved_at IS NULL AND k.deleted_at IS NULL
          AND (k.author_kind = 'member' OR (k.author_kind = 'portal' AND k.author_id = contact))),
        EXISTS (SELECT 1 FROM app.post_variants AS v WHERE v.workspace_id = p_ws AND v.post_id = s.post_id
          AND v.held_at IS NOT NULL AND jsonb_exists(s.variant_fingerprints, v.id::text))
      FROM (
        SELECT x.*, CASE WHEN p_unsent THEN 'approve' ELSE last.decision END AS decision,
            CASE WHEN p_unsent THEN NULL ELSE last.created_at END AS decided_at
          FROM app.approval_requests AS x
          LEFT JOIN LATERAL (SELECT d.decision, d.created_at FROM app.approval_decisions AS d
            WHERE d.workspace_id = p_ws AND d.request_id = x.id AND d.cycle = x.cycle AND d.portal_grant_id = mine
              AND d.decision IN ('approve', 'request_changes') ORDER BY d.created_at DESC, d.id DESC LIMIT 1) AS last
            ON true
          WHERE x.workspace_id = p_ws AND (after_id IS NULL OR x.id > after_id)
            AND EXISTS (SELECT 1 FROM app.posts AS p WHERE p.workspace_id = p_ws AND p.id = x.post_id
              AND p.deleted_at IS NULL)
            AND CASE WHEN p_unsent THEN x.kind IN ('publish', 'budget')
                AND EXISTS (SELECT 1 FROM app.approval_decisions AS d WHERE d.workspace_id = p_ws
                  AND d.request_id = x.id AND d.cycle = x.cycle AND d.decider_kind = 'portal' AND d.decider_id = contact
                  AND d.decision = 'approve')
                AND EXISTS (SELECT 1 FROM app.client_review_items AS i
                  WHERE i.workspace_id = p_ws AND i.grant_id = mine AND i.post_id = x.post_id
                    AND i.version_id = x.version_id AND i.revoked_at IS NULL AND i.expires_at > clock_timestamp())
                -- A channel is still to go out, or is on hold; a later version has not taken it over.
                AND EXISTS (SELECT 1 FROM app.post_variants AS v WHERE v.workspace_id = p_ws AND v.post_id = x.post_id
                  AND jsonb_exists(x.variant_fingerprints, v.id::text)
                  AND (v.frozen_version_id IS NULL OR v.frozen_version_id = x.version_id)
                  AND app.portal_send_answer(p_ws, v.id) IN ('held', 'already_on_hold'))
                -- One card for a post: the newest request of it that this contact approved and this link shows.
                AND NOT EXISTS (SELECT 1 FROM app.approval_requests AS n WHERE n.workspace_id = p_ws
                  AND n.post_id = x.post_id AND (n.created_at, n.id) > (x.created_at, x.id)
                  AND EXISTS (SELECT 1 FROM app.approval_decisions AS d WHERE d.workspace_id = p_ws
                    AND d.request_id = n.id AND d.cycle = n.cycle AND d.decider_kind = 'portal'
                    AND d.decider_id = contact AND d.decision = 'approve')
                  AND EXISTS (SELECT 1 FROM app.client_review_items AS i
                    WHERE i.workspace_id = p_ws AND i.grant_id = mine AND i.post_id = n.post_id
                      AND i.version_id = n.version_id AND i.revoked_at IS NULL AND i.expires_at > clock_timestamp()))
              WHEN p_decided THEN last.decision IS NOT NULL
              ELSE last.decision IS NULL AND x.state = 'open'
                AND NOT EXISTS (SELECT 1 FROM app.approval_decisions AS d WHERE d.workspace_id = p_ws
                  AND d.request_id = x.id AND d.step_no = x.current_step AND d.cycle = x.cycle
                  AND d.decider_kind = 'portal' AND d.decider_id = contact
                  AND d.decision IN ('approve', 'request_changes'))
                AND EXISTS (SELECT 1 FROM app.client_review_items AS i
                  WHERE i.workspace_id = p_ws AND i.grant_id = mine AND i.post_id = x.post_id
                    AND i.version_id = x.version_id AND i.revoked_at IS NULL AND i.expires_at > clock_timestamp())
                AND EXISTS (SELECT 1 FROM jsonb_array_elements(x.step_plan) AS e
                  WHERE (e ->> 'step_no')::integer = x.current_step AND e ->> 'kind' = 'portal'
                    AND e -> 'contacts' @> to_jsonb(contact::text)) END
          ORDER BY x.id LIMIT 50
      ) AS s
      JOIN app.post_versions AS f ON f.workspace_id = p_ws AND f.id = s.version_id
      ORDER BY s.id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$_$;

ALTER FUNCTION app.portal_review_list(p_ws uuid, p_decided boolean, p_after jsonb, p_unsent boolean) OWNER TO shoutory_definer;

CREATE FUNCTION app.portal_review_view(p_ws uuid, p_request uuid) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  mine constant uuid := app.portal_grant_id();
  contact uuid;
  req record;
  step jsonb;
  is_stale boolean;
  in_step boolean;
  decided boolean;
  followed boolean;
  reason text;
  approved_at timestamptz;
  undo timestamptz;
  vno integer;
  snap jsonb;
  targets jsonb;
  channel_facts jsonb;
  copies jsonb;
  mine_decisions jsonb;
  due timestamptz;
  approver boolean;
  sends jsonb := '{}';
BEGIN
  PERFORM set_config('app.job_purpose', 'portal_session', true);
  contact := app.portal_lock_grant(p_ws);
  IF p_request IS NULL THEN
    RAISE EXCEPTION 'portal: invalid request' USING ERRCODE = '22023';
  END IF;
  SELECT x.* INTO req FROM app.approval_requests AS x WHERE x.workspace_id = p_ws AND x.id = p_request;
  IF NOT FOUND OR NOT EXISTS (SELECT 1 FROM app.client_review_items AS i
      WHERE i.workspace_id = p_ws AND i.grant_id = mine AND i.post_id = req.post_id
        AND i.version_id = req.version_id AND i.revoked_at IS NULL AND i.expires_at > clock_timestamp()) THEN
    RAISE EXCEPTION 'portal: refused' USING ERRCODE = '42501';
  END IF;
  SELECT f.version_no, f.snapshot INTO vno, snap FROM app.post_versions AS f
    WHERE f.workspace_id = p_ws AND f.id = req.version_id;
  is_stale := req.state = 'open'
    AND app.approval_is_stale(p_ws, req.kind, req.version_id, req.variant_fingerprints);
  followed := EXISTS (SELECT 1 FROM app.approval_requests AS n WHERE n.workspace_id = p_ws AND n.post_id = req.post_id
    AND n.kind = req.kind AND (n.created_at, n.id) > (req.created_at, req.id));
  SELECT e INTO step FROM jsonb_array_elements(req.step_plan) AS e WHERE (e ->> 'step_no')::integer = req.current_step;
  in_step := step ->> 'kind' = 'portal' AND step -> 'contacts' @> to_jsonb(contact::text);
  decided := EXISTS (SELECT 1 FROM app.approval_decisions AS d WHERE d.workspace_id = p_ws AND d.request_id = req.id
    AND d.step_no = req.current_step AND d.cycle = req.cycle AND d.decider_kind = 'portal' AND d.decider_id = contact
    AND d.decision IN ('approve', 'request_changes'));
  reason := CASE
    WHEN req.state IN ('approved', 'changes_requested') THEN 'already_decided'
    WHEN req.state <> 'open' THEN 'request_not_open'
    WHEN EXISTS (SELECT 1 FROM app.portal_grants AS g WHERE g.workspace_id = p_ws AND g.id = mine AND g.handed
      AND g.created_by = ANY (app.approval_barred(p_ws, req.post_id,
        CASE WHEN req.kind IN ('edit', 'delete') THEN req.requested_by
          ELSE (SELECT f.created_by FROM app.post_versions AS f
            WHERE f.workspace_id = p_ws AND f.id = req.version_id) END, false, false))) THEN 'own_post'
    WHEN NOT in_step THEN 'not_in_step'
    WHEN NOT (contact = ANY (app.approval_step_candidates(p_ws, step))) THEN 'role_lost'
    WHEN decided THEN 'already_decided'
    WHEN is_stale THEN 'stale'
  END;
  SELECT d.created_at INTO approved_at FROM app.approval_decisions AS d WHERE d.workspace_id = p_ws
    AND d.request_id = req.id AND d.cycle = req.cycle AND d.decider_kind = 'portal' AND d.decider_id = contact
    AND d.portal_grant_id = mine AND d.decision = 'approve' ORDER BY d.created_at DESC, d.id DESC LIMIT 1;
  IF req.state IN ('open', 'approved') AND approved_at IS NOT NULL AND NOT followed
     AND clock_timestamp() <= app.approval_undo_until(approved_at)
     AND NOT EXISTS (SELECT 1 FROM app.approval_grants AS g WHERE g.workspace_id = p_ws AND g.request_id = req.id
       AND g.consumed_at IS NOT NULL) THEN
    undo := app.approval_undo_until(approved_at);
  END IF;
  SELECT coalesce(jsonb_agg(jsonb_build_object('decision', d.decision, 'comment', d.comment,
      'decided_at', d.created_at, 'claimed_name', i.claimed_name) ORDER BY d.created_at, d.id), '[]'::jsonb)
    INTO mine_decisions FROM app.approval_decisions AS d
    LEFT JOIN app.portal_contact_identities AS i ON i.workspace_id = d.workspace_id AND i.id = d.claimed_identity_id
    -- A renewed link also shows the approval the contact gave under the link before it; only this link can undo one.
    WHERE d.workspace_id = p_ws AND d.request_id = req.id AND d.cycle = req.cycle
      AND (d.portal_grant_id = mine
        OR (d.decider_kind = 'portal' AND d.decider_id = contact AND d.decision = 'approve'))
      AND d.decision IN ('approve', 'request_changes');
  approver := req.kind IN ('publish', 'budget') AND EXISTS (SELECT 1 FROM app.approval_decisions AS d
    WHERE d.workspace_id = p_ws AND d.request_id = req.id AND d.cycle = req.cycle AND d.decider_kind = 'portal'
      AND d.decider_id = contact AND d.decision = 'approve');
  IF approver THEN
    SELECT coalesce(jsonb_object_agg(v.id::text, app.portal_send_answer(p_ws, v.id)), '{}') INTO sends
      FROM app.post_variants AS v
      WHERE v.workspace_id = p_ws AND v.post_id = req.post_id AND jsonb_exists(req.variant_fingerprints, v.id::text)
        AND (v.frozen_version_id IS NULL OR v.frozen_version_id = req.version_id);
  END IF;
  SELECT coalesce(jsonb_agg(jsonb_build_object('variant_id', v.id, 'channel_id', v.channel_id, 'locale', v.locale,
      'post_type', v.post_type, 'local_due', to_char(v.local_due, 'YYYY-MM-DD"T"HH24:MI:SS'), 'due_tz', v.due_tz,
      'due_at', v.due_at) ORDER BY v.id), '[]'::jsonb), min(v.due_at)
    INTO targets, due FROM app.post_variants AS v
    WHERE v.workspace_id = p_ws AND v.id IN (SELECT k::uuid FROM jsonb_object_keys(req.variant_fingerprints) AS k);
  SELECT coalesce(jsonb_object_agg(c.id::text, jsonb_build_object('display_name', c.display_name,
      'handle', c.handle, 'provider_id', c.provider_id)), '{}'::jsonb) INTO channel_facts FROM app.channels AS c
    WHERE c.workspace_id = p_ws AND c.id IN (SELECT (t ->> 'channel_id')::uuid FROM jsonb_array_elements(targets) AS t);
  SELECT coalesce(jsonb_agg(DISTINCT d.media_id || '/' || d.profile), '[]'::jsonb) INTO copies
    FROM jsonb_path_query(snap, '$.resolved.variants[*].fit.keyvalue()') AS f (k)
    JOIN app.media_derivatives AS d ON d.workspace_id = p_ws AND d.media_id::text = f.k ->> 'key'
      AND d.profile = f.k ->> 'value' AND d.state = 'ready';
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN jsonb_build_object(
    'ready_copies', copies, 'request_id', req.id, 'post_id', req.post_id, 'version_id', req.version_id, 'version_no', vno,
    'kind', req.kind, 'state', req.state, 'closed_reason', req.closed_reason, 'current_step', req.current_step,
    'cycle', req.cycle, 'stale', is_stale,
    'replaced', (req.state = 'withdrawn' AND req.closed_reason = 'superseded_by_new_version') OR followed,
    'can_decide', reason IS NULL, 'decide_reason', reason, 'undo_until', undo, 'decisions', mine_decisions,
    'due_at', due, 'targets', targets, 'channels', channel_facts, 'snapshot', snap, 'sends', sends,
    'can_hold', EXISTS (SELECT 1 FROM jsonb_each_text(sends) AS e WHERE e.value = 'held'),
    'held', EXISTS (SELECT 1 FROM jsonb_each_text(sends) AS e WHERE e.value = 'already_on_hold'));
END
$$;

ALTER FUNCTION app.portal_review_view(p_ws uuid, p_request uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.portal_shell(p_ws uuid) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  mine constant uuid := app.portal_grant_id();
  contact uuid;
  shown jsonb;
BEGIN
  PERFORM set_config('app.job_purpose', 'portal_session', true);
  contact := app.portal_lock_grant(p_ws);
  SELECT jsonb_build_object('contact_name', coalesce(c.display_name, ''), 'workspace_name', w.name,
      'locale', CASE WHEN c.locale IN ('en', 'ar') THEN c.locale ELSE w.portal_default_locale END,
      'expires_at', g.expires_at, 'branding', app.branding_view(p_ws))
    INTO shown FROM app.portal_grants AS g
    JOIN app.portal_contacts AS c ON c.workspace_id = g.workspace_id AND c.id = g.portal_contact_id
    JOIN app.workspaces AS w ON w.id = g.workspace_id
    WHERE g.workspace_id = p_ws AND g.id = mine AND c.id = contact;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN shown;
END
$$;

ALTER FUNCTION app.portal_shell(p_ws uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.portal_swap_grant(p_ws uuid, p_contact uuid, p_scope text, p_items jsonb, p_token_hash bytea, p_expires timestamp with time zone, p_by uuid, p_replace uuid, p_handed boolean) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  made constant uuid := uuidv7();
  stamp constant timestamptz := clock_timestamp();
  asked integer;
  seen integer;
  violated text;
BEGIN
  PERFORM 1 FROM app.approval_policies AS x WHERE x.workspace_id = p_ws AND x.active FOR UPDATE;
  PERFORM 1 FROM app.portal_contacts AS c
    WHERE c.workspace_id = p_ws AND c.id = p_contact AND c.status = 'active' FOR UPDATE;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  IF p_scope = 'items' THEN
    WITH n AS (SELECT DISTINCT (e ->> 'post_id')::uuid AS pid, (e ->> 'version_id')::uuid AS vid
      FROM jsonb_array_elements(p_items) AS e)
    SELECT count(*), count(*) FILTER (WHERE EXISTS (SELECT 1 FROM app.post_versions AS v
        JOIN app.posts AS p ON p.workspace_id = v.workspace_id AND p.id = v.post_id AND p.deleted_at IS NULL
        WHERE v.workspace_id = p_ws AND v.post_id = n.pid AND v.id = n.vid)) INTO asked, seen FROM n;
    IF asked <> seen THEN
      RAISE EXCEPTION 'portal: refused' USING ERRCODE = '42501';
    END IF;
  END IF;
  PERFORM 1 FROM app.portal_grants AS g
    WHERE g.workspace_id = p_ws AND g.portal_contact_id = p_contact AND g.revoked_at IS NULL ORDER BY g.id FOR UPDATE;
  IF p_replace IS NOT NULL AND NOT EXISTS (SELECT 1 FROM app.portal_grants AS g
      WHERE g.workspace_id = p_ws AND g.id = p_replace AND g.revoked_at IS NULL
        AND (g.expires_at <= stamp OR g.token_consumed_at IS NOT NULL
          OR (g.handed AND NOT app.portal_maker_ok(g.workspace_id, g.created_by)))) THEN
    RETURN NULL;
  END IF;
  UPDATE app.client_review_items AS i SET revoked_at = stamp
    WHERE i.workspace_id = p_ws AND i.revoked_at IS NULL
      AND i.grant_id IN (SELECT g.id FROM app.portal_grants AS g
        WHERE g.workspace_id = p_ws AND g.portal_contact_id = p_contact AND g.revoked_at IS NULL);
  UPDATE app.portal_grants AS g SET revoked_at = stamp
    WHERE g.workspace_id = p_ws AND g.portal_contact_id = p_contact AND g.revoked_at IS NULL;
  BEGIN
    INSERT INTO app.portal_grants (id, workspace_id, portal_contact_id, scope, expires_at, created_by, token_hash, handed)
      VALUES (made, p_ws, p_contact, p_scope, p_expires, p_by, p_token_hash, p_handed);
  EXCEPTION WHEN unique_violation THEN
    GET STACKED DIAGNOSTICS violated = CONSTRAINT_NAME;
    IF violated IS DISTINCT FROM 'portal_grants_token_key' THEN
      RAISE;
    END IF;
    RAISE EXCEPTION 'portal: token_reused' USING ERRCODE = 'SH409';
  END;
  IF p_scope = 'items' THEN
    INSERT INTO app.client_review_items (workspace_id, grant_id, post_id, version_id, expires_at)
      SELECT DISTINCT p_ws, made, (e ->> 'post_id')::uuid, (e ->> 'version_id')::uuid, p_expires
        FROM jsonb_array_elements(p_items) AS e;
  ELSE
    INSERT INTO app.client_review_items (workspace_id, grant_id, post_id, version_id, expires_at)
      SELECT r.workspace_id, made, r.post_id, r.version_id, p_expires FROM app.approval_requests AS r
        WHERE r.workspace_id = p_ws AND r.state = 'open'
          AND EXISTS (SELECT 1 FROM jsonb_array_elements(r.step_plan) AS e
            WHERE (e ->> 'step_no')::integer = r.current_step AND e ->> 'kind' = 'portal'
              AND e -> 'contacts' @> to_jsonb(p_contact::text))
      ON CONFLICT DO NOTHING;
  END IF;
  -- Posts this contact approved and that have not gone out come along, so that they can still be held.
  INSERT INTO app.client_review_items (workspace_id, grant_id, post_id, version_id, expires_at)
    SELECT r.workspace_id, made, r.post_id, r.version_id, p_expires
      FROM app.approval_decisions AS d
      JOIN app.approval_requests AS r ON r.workspace_id = d.workspace_id AND r.id = d.request_id AND r.cycle = d.cycle
      JOIN app.posts AS p ON p.workspace_id = r.workspace_id AND p.id = r.post_id AND p.deleted_at IS NULL
      WHERE d.workspace_id = p_ws AND d.decider_kind = 'portal' AND d.decider_id = p_contact AND d.decision = 'approve'
        AND r.kind IN ('publish', 'budget')
        AND NOT EXISTS (SELECT 1 FROM app.approval_requests AS later
          WHERE later.workspace_id = r.workspace_id AND later.post_id = r.post_id AND later.kind IN ('publish', 'budget')
            AND (later.created_at, later.id) > (r.created_at, r.id))
        AND EXISTS (SELECT 1 FROM app.post_variants AS v
          WHERE v.workspace_id = r.workspace_id AND v.post_id = r.post_id AND v.frozen_version_id = r.version_id
            AND v.published_at IS NULL AND v.schedule_state <> 'settled')
    ON CONFLICT DO NOTHING;
  RETURN made;
END
$$;

ALTER FUNCTION app.portal_swap_grant(p_ws uuid, p_contact uuid, p_scope text, p_items jsonb, p_token_hash bytea, p_expires timestamp with time zone, p_by uuid, p_replace uuid, p_handed boolean) OWNER TO shoutory_definer;

CREATE FUNCTION app.portal_maker_ok(p_ws uuid, p_user uuid) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  held boolean;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' AND NOT coalesce(p_ws = ANY (app.ws_ids()), false) THEN
    RAISE EXCEPTION 'portal: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'portal_maker', true);
  held := app.has_permission(p_ws, p_user, 'portal.manage') AND NOT app.user_suspended(p_user);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN held;
END
$$;

ALTER FUNCTION app.portal_maker_ok(p_ws uuid, p_user uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.portal_handed_links_set(p_ws uuid, p_enabled boolean, p_request_id text, p_ip_hmac bytea) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  stamp timestamptz;
  cur record;
  ended integer := 0;
BEGIN
  PERFORM set_config('app.job_purpose', 'portal_handed_links_set', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'portal_handed_links_set: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM app.tenancy_enter('portal_handed_links_set', p_ws, caller, 1);
  IF NOT app.has_permission(p_ws, caller, 'workspace.danger') THEN
    RAISE EXCEPTION 'portal_handed_links_set: rank_too_low' USING ERRCODE = 'SH403';
  END IF;
  IF p_enabled IS NULL THEN
    RAISE EXCEPTION 'portal_handed_links_set: invalid' USING ERRCODE = '22023';
  END IF;
  SELECT w.organization_id, w.portal_handed_links AS enabled INTO cur FROM app.workspaces AS w WHERE w.id = p_ws;
  IF p_enabled <> cur.enabled THEN
    UPDATE app.workspaces AS w SET portal_handed_links = p_enabled WHERE w.id = p_ws;
    IF NOT p_enabled THEN
      PERFORM 1 FROM app.approval_policies AS x WHERE x.workspace_id = p_ws AND x.active FOR UPDATE;
      PERFORM 1 FROM app.portal_contacts AS c WHERE c.workspace_id = p_ws
        AND EXISTS (SELECT 1 FROM app.portal_grants AS g WHERE g.workspace_id = p_ws AND g.portal_contact_id = c.id
          AND g.handed AND g.revoked_at IS NULL)
        ORDER BY c.id FOR UPDATE;
      PERFORM 1 FROM app.portal_grants AS g
        WHERE g.workspace_id = p_ws AND g.handed AND g.revoked_at IS NULL ORDER BY g.id FOR UPDATE;
      stamp := clock_timestamp();
      UPDATE app.client_review_items AS i SET revoked_at = stamp
        WHERE i.workspace_id = p_ws AND i.revoked_at IS NULL
          AND i.grant_id IN (SELECT g.id FROM app.portal_grants AS g
            WHERE g.workspace_id = p_ws AND g.handed AND g.revoked_at IS NULL);
      UPDATE app.portal_grants AS g SET revoked_at = stamp
        WHERE g.workspace_id = p_ws AND g.handed AND g.revoked_at IS NULL;
      GET DIAGNOSTICS ended = ROW_COUNT;
    END IF;
    IF p_enabled THEN
      PERFORM app.audit_append(p_ws, cur.organization_id, 'user', caller::text, 'portal.handed_links_on',
        'workspace', p_ws::text, p_request_id, p_ip_hmac, '{}'::jsonb);
    ELSE
      PERFORM app.audit_append(p_ws, cur.organization_id, 'user', caller::text, 'portal.handed_links_off',
        'workspace', p_ws::text, p_request_id, p_ip_hmac, jsonb_build_object('ended', ended));
    END IF;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.portal_handed_links_set(p_ws uuid, p_enabled boolean, p_request_id text, p_ip_hmac bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.portal_undo(p_ws uuid, p_request uuid, p_request_id text, p_ip bytea) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  mine constant uuid := app.portal_grant_id();
  contact uuid;
  org uuid;
  req record;
  done record;
BEGIN
  PERFORM set_config('app.job_purpose', 'portal_session', true);
  IF app.principal_kind() IS DISTINCT FROM 'portal' OR app.portal_link_kind() IS DISTINCT FROM 'review'
     OR mine IS NULL OR NOT (p_ws = ANY (app.ws_ids())) OR NOT EXISTS (SELECT 1 FROM app.portal_grants AS g
       WHERE g.workspace_id = p_ws AND g.id = mine AND g.revoked_at IS NULL AND g.expires_at > clock_timestamp()) THEN
    RAISE EXCEPTION 'portal: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM app.approval_lock_policy(p_ws);
  contact := app.portal_lock_grant(p_ws);
  IF p_request IS NULL OR octet_length(p_ip) IS DISTINCT FROM 32 THEN
    RAISE EXCEPTION 'portal: invalid undo' USING ERRCODE = '22023';
  END IF;
  SELECT x.post_id, x.version_id INTO req FROM app.approval_requests AS x
    WHERE x.workspace_id = p_ws AND x.id = p_request;
  IF NOT FOUND OR NOT EXISTS (SELECT 1 FROM app.client_review_items AS i
      WHERE i.workspace_id = p_ws AND i.grant_id = mine AND i.post_id = req.post_id
        AND i.version_id = req.version_id AND i.revoked_at IS NULL AND i.expires_at > clock_timestamp()) THEN
    RAISE EXCEPTION 'portal: refused' USING ERRCODE = '42501';
  END IF;
  SELECT u.* INTO done FROM app.approval_undo(p_ws, p_request, 'portal', contact, mine) AS u;
  SELECT w.organization_id INTO org FROM app.workspaces AS w WHERE w.id = p_ws;
  PERFORM app.audit_append(p_ws, org, 'portal', contact::text, 'approval.undone', 'approval_request',
    p_request::text, p_request_id, p_ip, jsonb_build_object('step_no', done.undone_step, 'post_id', done.undone_post,
      'portal_grant_id', mine, 'claimed_identity_id', done.undone_identity));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN 'open';
END
$$;

ALTER FUNCTION app.portal_undo(p_ws uuid, p_request uuid, p_request_id text, p_ip bytea) OWNER TO shoutory_definer;

-- A disabled contact loses every review link, and a review that waited for nobody else ends. Share links name no
-- contact, so they stay. Answers whether anything changed, and null when the workspace has no such contact.
CREATE FUNCTION app.portal_contact_set(p_ws uuid, p_contact uuid, p_active boolean) RETURNS boolean
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  stamp constant timestamptz := clock_timestamp();
  wanted constant text := CASE WHEN p_active THEN 'active' ELSE 'disabled' END;
  held text;
BEGIN
  PERFORM set_config('app.job_purpose', 'portal_grant_admin', true);
  -- The order a decision takes its locks in: the policy, the contact, the grants, then the requests.
  IF NOT p_active THEN
    PERFORM 1 FROM app.approval_policies AS x WHERE x.workspace_id = p_ws AND x.active FOR UPDATE;
  END IF;
  SELECT c.status INTO held FROM app.portal_contacts AS c
    WHERE c.workspace_id = p_ws AND c.id = p_contact FOR UPDATE;
  IF held IS DISTINCT FROM wanted AND held IS NOT NULL THEN
    IF NOT p_active THEN
      PERFORM 1 FROM app.portal_grants AS g
        WHERE g.workspace_id = p_ws AND g.portal_contact_id = p_contact AND g.revoked_at IS NULL ORDER BY g.id FOR UPDATE;
    END IF;
    UPDATE app.portal_contacts AS c SET status = wanted WHERE c.workspace_id = p_ws AND c.id = p_contact;
    IF NOT p_active THEN
      UPDATE app.client_review_items AS i SET revoked_at = stamp
        WHERE i.workspace_id = p_ws AND i.revoked_at IS NULL AND i.grant_id IN (SELECT g.id FROM app.portal_grants AS g
          WHERE g.workspace_id = p_ws AND g.portal_contact_id = p_contact);
      UPDATE app.portal_grants AS g SET revoked_at = stamp
        WHERE g.workspace_id = p_ws AND g.portal_contact_id = p_contact AND g.revoked_at IS NULL;
      PERFORM app.approval_recheck_deciders(p_ws);
    END IF;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN held <> wanted;
END
$$;

ALTER FUNCTION app.portal_contact_set(p_ws uuid, p_contact uuid, p_active boolean) OWNER TO shoutory_definer;

CREATE FUNCTION app.portal_contact_disable(p_ws uuid, p_contact uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  changed boolean;
BEGIN
  PERFORM set_config('app.job_purpose', 'portal_grant_admin', true);
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL OR NOT (p_ws = ANY (app.ws_ids()))
     OR NOT app.has_permission(p_ws, caller, 'portal.manage') THEN
    RAISE EXCEPTION 'portal: refused' USING ERRCODE = '42501';
  END IF;
  changed := app.portal_contact_set(p_ws, p_contact, false);
  IF changed IS NULL THEN
    RAISE EXCEPTION 'portal: refused' USING ERRCODE = '42501';
  END IF;
  IF changed THEN
    PERFORM app.audit_insert('portal.contact_disabled', 'portal_contact', p_contact::text, NULL, NULL, '{}');
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.portal_contact_disable(p_ws uuid, p_contact uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.portal_contact_enable(p_ws uuid, p_contact uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  changed boolean;
BEGIN
  PERFORM set_config('app.job_purpose', 'portal_grant_admin', true);
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL OR NOT (p_ws = ANY (app.ws_ids()))
     OR NOT app.has_permission(p_ws, caller, 'portal.manage') THEN
    RAISE EXCEPTION 'portal: refused' USING ERRCODE = '42501';
  END IF;
  changed := app.portal_contact_set(p_ws, p_contact, true);
  IF changed IS NULL THEN
    RAISE EXCEPTION 'portal: refused' USING ERRCODE = '42501';
  END IF;
  IF changed THEN
    PERFORM app.audit_insert('portal.contact_enabled', 'portal_contact', p_contact::text, NULL, NULL, '{}');
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.portal_contact_enable(p_ws uuid, p_contact uuid) OWNER TO shoutory_definer;

-- The portal steps of the active policy that each contact holds up: without that contact, fewer people than the step
-- needs could approve.
CREATE FUNCTION app.portal_contact_needed_steps(p_ws uuid) RETURNS TABLE(portal_contact_id uuid, step_no integer)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
#variable_conflict use_column
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  step record;
  held uuid[];
BEGIN
  PERFORM set_config('app.job_purpose', 'portal_grant_admin', true);
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL OR NOT (p_ws = ANY (app.ws_ids()))
     OR NOT app.has_permission(p_ws, caller, 'portal.manage') THEN
    RAISE EXCEPTION 'portal: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  FOR step IN SELECT s.id, s.step_no, s.min_approvals FROM app.approval_policy_steps AS s
    JOIN app.approval_policies AS x ON x.workspace_id = s.workspace_id AND x.id = s.policy_id AND x.active
    WHERE s.workspace_id = p_ws AND s.kind = 'portal' ORDER BY s.step_no LOOP
    held := app.approval_step_candidates(p_ws, jsonb_build_object('kind', 'portal', 'contacts',
      (SELECT coalesce(jsonb_agg(c.portal_contact_id), '[]') FROM app.approval_step_portal_contacts AS c
        WHERE c.workspace_id = p_ws AND c.step_id = step.id)));
    IF cardinality(held) - 1 < step.min_approvals THEN
      RETURN QUERY SELECT one.id, step.step_no::integer FROM unnest(held) AS one (id);
    END IF;
  END LOOP;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.portal_contact_needed_steps(p_ws uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.revoke_portal_grant(p_ws uuid, p_grant uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  stamp constant timestamptz := clock_timestamp();
  held record;
  ended timestamptz;
BEGIN
  PERFORM set_config('app.job_purpose', 'portal_grant_admin', true);
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL OR NOT (p_ws = ANY (app.ws_ids()))
     OR NOT app.has_permission(p_ws, caller, 'portal.manage') THEN
    RAISE EXCEPTION 'portal: refused' USING ERRCODE = '42501';
  END IF;
  SELECT g.scope, g.portal_contact_id INTO held FROM app.portal_grants AS g
    WHERE g.workspace_id = p_ws AND g.id = p_grant;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'portal: refused' USING ERRCODE = '42501';
  END IF;
  IF held.scope = 'workspace_review_scope' THEN
    PERFORM 1 FROM app.approval_policies AS x WHERE x.workspace_id = p_ws AND x.active FOR UPDATE;
  END IF;
  PERFORM 1 FROM app.portal_contacts AS c WHERE c.workspace_id = p_ws AND c.id = held.portal_contact_id FOR UPDATE;
  SELECT g.revoked_at INTO ended FROM app.portal_grants AS g WHERE g.workspace_id = p_ws AND g.id = p_grant FOR UPDATE;
  IF ended IS NULL THEN
    UPDATE app.portal_grants AS g SET revoked_at = stamp WHERE g.workspace_id = p_ws AND g.id = p_grant;
    UPDATE app.client_review_items AS i SET revoked_at = stamp
      WHERE i.workspace_id = p_ws AND i.grant_id = p_grant AND i.revoked_at IS NULL;
    PERFORM app.audit_insert('portal.grant_revoked', 'portal_grant', p_grant::text, NULL, NULL,
      jsonb_build_object('portal_contact_id', held.portal_contact_id, 'scope', held.scope));
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.revoke_portal_grant(p_ws uuid, p_grant uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.revoke_share_link(p_ws uuid, p_link uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  ended timestamptz;
  found_kind text;
BEGIN
  PERFORM set_config('app.job_purpose', 'share_admin', true);
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL OR p_ws IS NULL OR p_link IS NULL
     OR NOT (p_ws = ANY (app.ws_ids())) OR NOT app.has_permission(p_ws, caller, 'share.manage') THEN
    RAISE EXCEPTION 'share: refused' USING ERRCODE = '42501';
  END IF;
  SELECT l.revoked_at, l.kind INTO ended, found_kind FROM app.share_links AS l
    WHERE l.workspace_id = p_ws AND l.id = p_link FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'share: refused' USING ERRCODE = '42501';
  END IF;
  IF ended IS NULL THEN
    UPDATE app.share_links AS l SET revoked_at = clock_timestamp() WHERE l.workspace_id = p_ws AND l.id = p_link;
    PERFORM app.audit_insert('share.revoked', 'share_link', p_link::text, NULL, NULL,
      jsonb_build_object('kind', found_kind));
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.revoke_share_link(p_ws uuid, p_link uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.save_approval_policy(workspace_id uuid, expected_version integer, deletes_need_approval boolean, covered_origins text[], steps jsonb) RETURNS TABLE(policy_id uuid, version integer)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $_$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  origins text[];
  held record;
  saved uuid;
  newer integer;
  step record;
  step_row uuid;
  kind text;
  role_key text;
  listed uuid[];
  contacts uuid[];
  added uuid[];
  already uuid[];
  min_needed integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_policy_save', true);
  PERFORM app.tenancy_enter('approval_policy', save_approval_policy.workspace_id, app.principal_id(), 4);
  IF save_approval_policy.deletes_need_approval IS NULL THEN
    RAISE EXCEPTION 'approval_policy: the switches are required' USING ERRCODE = '22023';
  END IF;
  IF save_approval_policy.covered_origins IS NOT NULL THEN
    origins := ARRAY(SELECT DISTINCT o FROM unnest(save_approval_policy.covered_origins) AS o ORDER BY o);
    IF cardinality(origins) = 0 OR NOT origins <@ ARRAY['ui', 'csv', 'rss', 'recurrence', 'evergreen', 'api', 'mcp', 'cli']::text[] THEN
      RAISE EXCEPTION 'approval_policy: the covered origins are out of bounds' USING ERRCODE = '22023';
    END IF;
  END IF;
  IF jsonb_typeof(save_approval_policy.steps) IS DISTINCT FROM 'array'
     OR jsonb_array_length(save_approval_policy.steps) = 0 THEN
    RAISE EXCEPTION 'approval_policy: a policy has at least one step' USING ERRCODE = '22023';
  END IF;
  IF jsonb_array_length(save_approval_policy.steps) > 5 THEN
    RAISE EXCEPTION 'approval_policy: step_cap' USING ERRCODE = 'SH429';
  END IF;

  IF save_approval_policy.expected_version IS NULL THEN
    PERFORM 1 FROM app.approval_policies AS x WHERE x.workspace_id = save_approval_policy.workspace_id AND x.active;
    IF FOUND THEN
      RAISE EXCEPTION 'approval_policy: policy_exists' USING ERRCODE = 'SH409';
    END IF;
    BEGIN
      -- A policy made after an earlier one was turned off continues the workspace's version numbers, so a version
      -- read from the old policy never matches the new one.
      INSERT INTO app.approval_policies AS x (workspace_id, deletes_need_approval, covered_origins, version)
        VALUES (save_approval_policy.workspace_id, save_approval_policy.deletes_need_approval, origins,
          coalesce((SELECT max(o.version) FROM app.approval_policies AS o
            WHERE o.workspace_id = save_approval_policy.workspace_id), 0) + 1)
        RETURNING x.id, x.version INTO saved, newer;
    EXCEPTION WHEN unique_violation THEN
      RAISE EXCEPTION 'approval_policy: policy_exists' USING ERRCODE = 'SH409';
    END;
  ELSE
    SELECT x.id, x.version INTO held FROM app.approval_policies AS x
      WHERE x.workspace_id = save_approval_policy.workspace_id AND x.active FOR UPDATE;
    IF NOT FOUND OR held.version IS DISTINCT FROM save_approval_policy.expected_version THEN
      RAISE EXCEPTION 'approval_policy: version_changed' USING ERRCODE = 'SH409';
    END IF;
    UPDATE app.approval_policies AS x SET deletes_need_approval = save_approval_policy.deletes_need_approval, covered_origins = origins,
        version = x.version + 1, updated_at = clock_timestamp()
      WHERE x.workspace_id = save_approval_policy.workspace_id AND x.id = held.id
      RETURNING x.id, x.version INTO saved, newer;
  END IF;

  already := ARRAY(SELECT a.user_id FROM app.approval_step_approvers AS a
    JOIN app.approval_policy_steps AS t ON t.workspace_id = a.workspace_id AND t.id = a.step_id
    WHERE t.workspace_id = save_approval_policy.workspace_id AND t.policy_id = saved);

  FOR step IN SELECT s.ord::integer AS no, s.e AS body
      FROM jsonb_array_elements(save_approval_policy.steps) WITH ORDINALITY AS s (e, ord) LOOP
    kind := step.body ->> 'kind';
    role_key := step.body ->> 'role_key';
    IF kind IS DISTINCT FROM 'members' AND kind IS DISTINCT FROM 'role' AND kind IS DISTINCT FROM 'portal' THEN
      RAISE EXCEPTION 'approval_policy: unknown step kind' USING ERRCODE = '22023';
    END IF;
    IF step.body ->> 'min_approvals' IS NULL OR step.body ->> 'min_approvals' !~ '^[0-9]{1,2}$'
       OR (step.body ->> 'min_approvals')::integer NOT BETWEEN 1 AND 25 THEN
      RAISE EXCEPTION 'approval_policy: min_approvals is from 1 to 25' USING ERRCODE = '22023';
    END IF;
    min_needed := (step.body ->> 'min_approvals')::integer;
    listed := ARRAY[]::uuid[];
    contacts := ARRAY[]::uuid[];
    IF kind = 'role' THEN
      IF role_key IS NULL OR NOT EXISTS (SELECT 1 FROM app.role_by_key(save_approval_policy.workspace_id, role_key) AS w
          WHERE app.approval_eligible(w.permissions)) THEN
        RAISE EXCEPTION 'approval_policy: approver_not_eligible' USING ERRCODE = 'SH422';
      END IF;
    ELSIF kind = 'portal' THEN
      role_key := NULL;
      IF jsonb_typeof(step.body -> 'contacts') IS DISTINCT FROM 'array' THEN
        RAISE EXCEPTION 'approval_policy: a portal step lists its contacts' USING ERRCODE = '22023';
      END IF;
      IF jsonb_array_length(step.body -> 'contacts') > 25 THEN
        RAISE EXCEPTION 'approval_policy: contact_cap' USING ERRCODE = 'SH429';
      END IF;
      contacts := ARRAY(SELECT DISTINCT (a.v)::uuid FROM jsonb_array_elements_text(step.body -> 'contacts') AS a (v));
      IF cardinality(contacts) = 0 OR min_needed > cardinality(contacts) THEN
        RAISE EXCEPTION 'approval_policy: min_approvals exceeds the listed contacts' USING ERRCODE = '22023';
      END IF;
      IF (SELECT count(*) FROM app.portal_contacts AS c
          WHERE c.workspace_id = save_approval_policy.workspace_id AND c.id = ANY (contacts)
            AND c.status = 'active') <> cardinality(contacts) THEN
        RAISE EXCEPTION 'approval_policy: contact_disabled' USING ERRCODE = 'SH422';
      END IF;
    ELSE
      role_key := NULL;
      IF jsonb_typeof(step.body -> 'approvers') IS DISTINCT FROM 'array' THEN
        RAISE EXCEPTION 'approval_policy: a members step lists its members' USING ERRCODE = '22023';
      END IF;
      IF jsonb_array_length(step.body -> 'approvers') > 25 THEN
        RAISE EXCEPTION 'approval_policy: approver_cap' USING ERRCODE = 'SH429';
      END IF;
      listed := ARRAY(SELECT DISTINCT (a.v)::uuid FROM jsonb_array_elements_text(step.body -> 'approvers') AS a (v));
      IF cardinality(listed) = 0 OR min_needed > cardinality(listed) THEN
        RAISE EXCEPTION 'approval_policy: min_approvals exceeds the listed members' USING ERRCODE = '22023';
      END IF;
      -- Only a member this save adds must be able to approve now; one already listed keeps their place.
      added := ARRAY(SELECT u FROM unnest(listed) AS u WHERE u <> ALL (already));
      IF (SELECT count(*) FROM app.workspace_members AS m JOIN app.roles AS r ON r.id = m.role_id
          WHERE m.workspace_id = save_approval_policy.workspace_id AND m.user_id = ANY (added) AND m.status = 'active'
            AND app.approval_eligible(r.permissions)) <> cardinality(added) THEN
        RAISE EXCEPTION 'approval_policy: approver_not_eligible' USING ERRCODE = 'SH422';
      END IF;
    END IF;
    INSERT INTO app.approval_policy_steps AS t (workspace_id, policy_id, step_no, kind, role_key, min_approvals)
      VALUES (save_approval_policy.workspace_id, saved, step.no, kind, role_key, min_needed)
      ON CONFLICT ON CONSTRAINT approval_policy_steps_no_key
      DO UPDATE SET kind = EXCLUDED.kind, role_key = EXCLUDED.role_key, min_approvals = EXCLUDED.min_approvals
      RETURNING t.id INTO step_row;
    DELETE FROM app.approval_step_approvers AS a
      WHERE a.workspace_id = save_approval_policy.workspace_id AND a.step_id = step_row AND a.user_id <> ALL (listed);
    INSERT INTO app.approval_step_approvers (workspace_id, step_id, user_id)
      SELECT save_approval_policy.workspace_id, step_row, u FROM unnest(listed) AS u
      ON CONFLICT DO NOTHING;
    DELETE FROM app.approval_step_portal_contacts AS c
      WHERE c.workspace_id = save_approval_policy.workspace_id AND c.step_id = step_row
        AND c.portal_contact_id <> ALL (contacts);
    INSERT INTO app.approval_step_portal_contacts (workspace_id, step_id, portal_contact_id)
      SELECT save_approval_policy.workspace_id, step_row, u FROM unnest(contacts) AS u
      ON CONFLICT DO NOTHING;
  END LOOP;
  DELETE FROM app.approval_policy_steps AS t
    WHERE t.workspace_id = save_approval_policy.workspace_id AND t.policy_id = saved
      AND t.step_no > jsonb_array_length(save_approval_policy.steps);

  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN QUERY SELECT saved, newer;
END
$_$;

ALTER FUNCTION app.save_approval_policy(workspace_id uuid, expected_version integer, deletes_need_approval boolean, covered_origins text[], steps jsonb) OWNER TO shoutory_definer;

CREATE FUNCTION app.share_branding(p_ws uuid, p_kind text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  shown jsonb;
BEGIN
  -- The link is locked under the purpose of its own kind; the connect kind is the one that checks the member who made it.
  PERFORM set_config('app.job_purpose', CASE WHEN p_kind = 'connect' THEN 'connect_link' ELSE 'share_session' END,
    true);
  PERFORM app.share_lock_link(p_ws, p_kind);
  PERFORM set_config('app.job_purpose', 'share_branding', true);
  shown := app.branding_view(p_ws);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN shown;
END
$$;

ALTER FUNCTION app.share_branding(p_ws uuid, p_kind text) OWNER TO shoutory_definer;

CREATE FUNCTION app.share_branding_logo(p_ws uuid, p_kind text) RETURNS TABLE(object_key text, mime text, byte_size bigint, sha256 text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', CASE WHEN p_kind = 'connect' THEN 'connect_link' ELSE 'share_session' END,
    true);
  PERFORM app.share_lock_link(p_ws, p_kind);
  PERFORM set_config('app.job_purpose', 'share_branding', true);
  RETURN QUERY
    SELECT d.object_key, a.mime, d.byte_size, encode(d.sha256, 'hex')
      FROM app.branding_resolved(p_ws) AS r
      JOIN app.media_assets AS a ON a.workspace_id = r.logo_workspace_id AND a.id = r.logo_media_id
        AND a.state = 'ready'
      JOIN app.media_derivatives AS d ON d.workspace_id = a.workspace_id AND d.media_id = a.id
        AND d.profile = 'stripped' AND d.state = 'ready';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'share: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.share_branding_logo(p_ws uuid, p_kind text) OWNER TO shoutory_definer;

CREATE FUNCTION app.share_calendar_range(p_ws uuid, p_from timestamp with time zone, p_to timestamp with time zone) RETURNS TABLE(ref integer, local_due text, due_tz text, status text, excerpt text, channel_name text, truncated boolean)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
#variable_conflict use_column
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'share_session', true);
  PERFORM app.share_lock_link(p_ws, 'calendar');
  IF p_from IS NULL OR p_to IS NULL OR p_to <= p_from OR p_to > p_from + interval '62 days' THEN
    RAISE EXCEPTION 'share: invalid range' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
    SELECT y.n, y.local, y.tz, y.stat, y.snippet, y.chan, y.total > 1000
      FROM (SELECT (row_number() OVER (ORDER BY x.due, x.vid))::integer AS n, count(*) OVER () AS total,
          x.local, x.tz, x.stat, x.snippet, x.chan
      FROM (SELECT s.id AS vid, s.due_at AS due, to_char(s.local_due, 'YYYY-MM-DD"T"HH24:MI') AS local,
          s.due_tz AS tz,
          CASE WHEN coalesce(f.state, s.schedule_state) IN ('scheduled', 'held', 'in_progress', 'pending', 'claimed',
              'processing', 'dispatching', 'provider_accepted', 'retry_wait', 'paused', 'reconciling',
              'blocked_reconnect', 'unknown_external_state', 'needs_human', 'unverified') THEN 'scheduled'
            WHEN coalesce(f.state, s.schedule_state) IN ('published', 'settled') THEN 'published' END AS stat,
          (SELECT left(e ->> 'text', 140)
            FROM app.post_versions AS v,
              jsonb_array_elements(CASE WHEN jsonb_typeof(v.snapshot -> 'draft' -> 'variants') = 'array'
                THEN v.snapshot -> 'draft' -> 'variants' ELSE '[]'::jsonb END) AS e
            WHERE v.workspace_id = s.workspace_id AND v.id = s.frozen_version_id
              AND lower(e ->> 'channel_id') = s.channel_id::text AND e ->> 'locale' IS NOT DISTINCT FROM s.locale
            LIMIT 1) AS snippet,
          c.display_name AS chan
        FROM app.post_variants AS s
          JOIN app.posts AS p ON p.workspace_id = s.workspace_id AND p.id = s.post_id AND p.deleted_at IS NULL
          JOIN app.channels AS c ON c.workspace_id = s.workspace_id AND c.id = s.channel_id
          LEFT JOIN LATERAL (SELECT o.state FROM app.operations AS o
            WHERE o.workspace_id = s.workspace_id AND o.variant_id = s.id AND o.kind = 'publish'
              AND (o.state NOT IN ('published', 'failed', 'cancelled', 'missed', 'superseded_after_unknown_outcome')
                OR o.part_index = 0)
              AND (o.state, o.reason_code) IS DISTINCT FROM ('cancelled', 'already_published')
              AND NOT (o.state IN ('failed', 'missed', 'cancelled', 'superseded_after_unknown_outcome') AND EXISTS (
                SELECT 1 FROM app.operations AS live WHERE live.workspace_id = s.workspace_id AND live.variant_id = s.id
                  AND live.kind = 'publish' AND live.part_index = o.part_index AND live.state = 'published'))
            ORDER BY (o.state NOT IN ('published', 'failed', 'cancelled', 'missed',
              'superseded_after_unknown_outcome')) DESC, o.created_at DESC, o.id DESC LIMIT 1) AS f ON true
        WHERE s.workspace_id = p_ws AND s.due_at >= p_from AND s.due_at < p_to) AS x
      WHERE x.stat IS NOT NULL) AS y
      WHERE y.n <= 1000
      ORDER BY y.n;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.share_calendar_range(p_ws uuid, p_from timestamp with time zone, p_to timestamp with time zone) OWNER TO shoutory_definer;

CREATE FUNCTION app.share_context(p_device bytea) RETURNS TABLE(link_id uuid, workspace_id uuid, organization_id uuid, kind text, expires_at timestamp with time zone)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
#variable_conflict use_column
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR app.job_purpose() IS DISTINCT FROM 'share_context' THEN
    RAISE EXCEPTION 'share: refused' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY SELECT l.id, l.workspace_id, w.organization_id, l.kind, l.expires_at
    FROM app.share_links AS l
    JOIN app.workspaces AS w ON w.id = l.workspace_id AND w.archived_at IS NULL
    WHERE l.revoked_at IS NULL AND l.expires_at > clock_timestamp()
      AND (l.device_cookie_hash = p_device
        OR (l.kind = 'connect' AND EXISTS (SELECT 1 FROM app.share_link_devices AS d
          WHERE d.workspace_id = l.workspace_id AND d.link_id = l.id AND d.device_cookie_hash = p_device)));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.share_context(p_device bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.share_lock_link(p_ws uuid, p_kind text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  mine constant uuid := app.portal_grant_id();
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'portal' OR app.portal_link_kind() IS DISTINCT FROM p_kind
     OR mine IS NULL OR p_ws IS NULL OR NOT (p_ws = ANY (app.ws_ids())) THEN
    RAISE EXCEPTION 'share: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM app.share_links AS l JOIN app.workspaces AS w ON w.id = l.workspace_id AND w.archived_at IS NULL
    WHERE l.workspace_id = p_ws AND l.id = mine AND l.kind = p_kind AND l.revoked_at IS NULL
      AND l.expires_at > clock_timestamp()
      AND (p_kind <> 'connect' OR app.has_permission(p_ws, l.created_by, 'share.manage')) FOR SHARE OF l;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'share: refused' USING ERRCODE = '42501';
  END IF;
END
$$;

ALTER FUNCTION app.share_lock_link(p_ws uuid, p_kind text) OWNER TO shoutory_definer;

CREATE FUNCTION app.share_media(p_ws uuid, p_media uuid, p_profile text) RETURNS TABLE(object_key text, mime text, byte_size bigint, sha256 text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $_$
#variable_conflict use_column
DECLARE
  prior text := current_setting('app.job_purpose', true);
  mine constant uuid := app.portal_grant_id();
BEGIN
  PERFORM set_config('app.job_purpose', 'share_session', true);
  PERFORM app.share_lock_link(p_ws, 'preview');
  IF p_media IS NULL OR p_profile IS NULL THEN
    RAISE EXCEPTION 'share: invalid media' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
    SELECT d.object_key, a.mime, d.byte_size, encode(d.sha256, 'hex')
      FROM app.media_derivatives AS d
      JOIN app.media_assets AS a ON a.workspace_id = d.workspace_id AND a.id = d.media_id AND a.state = 'ready'
      WHERE d.workspace_id = p_ws AND d.media_id = p_media AND d.profile = p_profile
        AND d.state = 'ready'
        AND EXISTS (SELECT 1 FROM app.share_link_items AS i
          JOIN app.posts AS p ON p.workspace_id = i.workspace_id AND p.id = i.post_id AND p.deleted_at IS NULL
          JOIN app.post_versions AS f ON f.workspace_id = i.workspace_id AND f.post_id = i.post_id
            AND f.id = i.version_id
          WHERE i.workspace_id = p_ws AND i.link_id = mine
            AND (jsonb_path_exists(f.snapshot, '$.draft.variants[*].media[*] ? (@.media_id == $m)',
                jsonb_build_object('m', p_media::text))
              OR jsonb_path_exists(f.snapshot, '$.draft.variants[*].card.image ? (@.media_id == $m)',
                jsonb_build_object('m', p_media::text)))
            -- A smaller copy is shown only where the version shown sends it.
            AND (p_profile IN ('thumb', 'stripped') OR jsonb_path_exists(f.snapshot,
              '$.resolved.variants[*].fit.keyvalue() ? (@.key == $m && @.value == $p)',
              jsonb_build_object('m', p_media::text, 'p', p_profile))));
  IF NOT FOUND THEN
    RAISE EXCEPTION 'share: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$_$;

ALTER FUNCTION app.share_media(p_ws uuid, p_media uuid, p_profile text) OWNER TO shoutory_definer;

CREATE FUNCTION app.share_open(p_token bytea, p_kind text, p_new_device bytea, p_current bytea, p_request_id text, p_ip bytea, p_drained boolean) RETURNS TABLE(outcome text, own_device boolean, expires_at timestamp with time zone)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
#variable_conflict use_column
DECLARE
  prior text := current_setting('app.job_purpose', true);
  opened record;
  seen record;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR app.job_purpose() IS DISTINCT FROM 'share_open' THEN
    RAISE EXCEPTION 'share: refused' USING ERRCODE = '42501';
  END IF;
  IF p_token IS NULL OR octet_length(p_token) <> 32 OR p_kind IS NULL
     OR p_kind NOT IN ('calendar', 'preview', 'connect')
     OR p_new_device IS NULL OR octet_length(p_new_device) <> 32
     OR (p_current IS NOT NULL AND octet_length(p_current) <> 32) OR p_request_id IS NULL
     OR char_length(p_request_id) NOT BETWEEN 1 AND 128 OR p_ip IS NULL OR octet_length(p_ip) <> 32
     OR p_drained IS NULL THEN
    RAISE EXCEPTION 'share: invalid open' USING ERRCODE = '22023';
  END IF;
  UPDATE app.share_links AS l
    SET consumed_at = CASE WHEN l.kind = 'preview' THEN clock_timestamp() ELSE l.consumed_at END,
      device_cookie_hash = CASE WHEN l.kind = 'connect' THEN l.device_cookie_hash ELSE p_new_device END,
      last_used_at = clock_timestamp()
    FROM app.workspaces AS w
    WHERE l.token_hash = p_token AND l.kind = p_kind AND l.revoked_at IS NULL AND l.expires_at > clock_timestamp()
      AND (l.kind <> 'preview' OR l.consumed_at IS NULL) AND w.id = l.workspace_id AND w.archived_at IS NULL
    RETURNING l.id, l.workspace_id AS ws, l.kind AS k, l.expires_at AS ex, w.organization_id AS org INTO opened;
  IF FOUND THEN
    IF opened.k = 'connect' THEN
      WITH replaced AS (
        DELETE FROM app.share_link_devices AS d
          WHERE d.workspace_id = opened.ws AND d.link_id = opened.id AND d.device_cookie_hash = p_current
          RETURNING d.device_cookie_hash)
      INSERT INTO app.share_link_devices (workspace_id, link_id, device_cookie_hash)
        SELECT opened.ws, opened.id, p_new_device ON CONFLICT DO NOTHING;
      DELETE FROM app.share_link_devices AS d
        WHERE d.workspace_id = opened.ws AND d.link_id = opened.id AND d.device_cookie_hash IN (
          SELECT x.device_cookie_hash FROM app.share_link_devices AS x
            WHERE x.workspace_id = opened.ws AND x.link_id = opened.id
            ORDER BY x.created_at DESC, x.device_cookie_hash OFFSET 10);
    END IF;
    PERFORM app.audit_append(opened.ws, opened.org, 'share', opened.id::text, 'share.opened', 'share_link',
      opened.id::text, p_request_id, p_ip, '{}');
    IF p_drained THEN
      PERFORM app.audit_append(opened.ws, opened.org, 'share', opened.id::text, 'share.link_locked', 'share_link',
        opened.id::text, p_request_id, p_ip, '{}');
    END IF;
    RETURN QUERY SELECT 'opened', false, opened.ex;
  ELSE
    SELECT l.id, l.workspace_id AS ws, l.kind AS k, l.revoked_at, l.expires_at AS ex, l.consumed_at,
        l.device_cookie_hash AS device, w.archived_at AS archived, w.organization_id AS org INTO seen
      FROM app.share_links AS l JOIN app.workspaces AS w ON w.id = l.workspace_id
      WHERE l.token_hash = p_token;
    IF FOUND AND p_drained THEN
      PERFORM app.audit_append(seen.ws, seen.org, 'share', seen.id::text, 'share.link_locked', 'share_link',
        seen.id::text, p_request_id, p_ip, '{}');
    END IF;
    IF NOT FOUND OR seen.k <> p_kind OR seen.revoked_at IS NOT NULL OR seen.ex <= clock_timestamp() THEN
      RETURN QUERY SELECT 'dead', false, NULL::timestamptz;
    ELSIF seen.archived IS NOT NULL THEN
      RETURN QUERY SELECT 'unavailable', false, NULL::timestamptz;
    ELSIF p_kind = 'preview' AND seen.consumed_at IS NOT NULL THEN
      RETURN QUERY SELECT 'consumed', p_current IS NOT NULL AND p_current = seen.device, seen.ex;
    ELSE
      RETURN QUERY SELECT 'dead', false, NULL::timestamptz;
    END IF;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.share_open(p_token bytea, p_kind text, p_new_device bytea, p_current bytea, p_request_id text, p_ip bytea, p_drained boolean) OWNER TO shoutory_definer;

CREATE FUNCTION app.share_preview(p_ws uuid) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  mine constant uuid := app.portal_grant_id();
  item record;
  link record;
  targets jsonb;
  channel_facts jsonb;
  copies jsonb;
BEGIN
  PERFORM set_config('app.job_purpose', 'share_session', true);
  PERFORM app.share_lock_link(p_ws, 'preview');
  SELECT i.post_id, v.snapshot INTO item FROM app.share_link_items AS i
    JOIN app.posts AS p ON p.workspace_id = i.workspace_id AND p.id = i.post_id AND p.deleted_at IS NULL
    JOIN app.post_versions AS v ON v.workspace_id = i.workspace_id AND v.post_id = i.post_id AND v.id = i.version_id
    WHERE i.workspace_id = p_ws AND i.link_id = mine;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'share: refused' USING ERRCODE = '42501';
  END IF;
  SELECT l.comment_window_at, l.comment_count, l.comment_total, l.expires_at INTO link FROM app.share_links AS l
    WHERE l.workspace_id = p_ws AND l.id = mine;
  SELECT coalesce(jsonb_agg(jsonb_build_object('channel_id', c.id, 'locale', t.e ->> 'locale',
      'post_type', t.e ->> 'post_type', 'local_due', to_char(s.local_due, 'YYYY-MM-DD"T"HH24:MI:SS'),
      'due_tz', s.due_tz, 'due_at', s.due_at, 'published_at', s.published_at) ORDER BY t.pos), '[]'::jsonb) INTO targets
    FROM jsonb_array_elements(CASE WHEN jsonb_typeof(item.snapshot -> 'draft' -> 'variants') = 'array'
      THEN item.snapshot -> 'draft' -> 'variants' ELSE '[]'::jsonb END) WITH ORDINALITY AS t(e, pos)
      JOIN app.channels AS c ON c.workspace_id = p_ws AND c.id::text = lower(t.e ->> 'channel_id')
      LEFT JOIN app.post_variants AS s ON s.workspace_id = p_ws AND s.post_id = item.post_id AND s.channel_id = c.id
        AND s.locale IS NOT DISTINCT FROM (t.e ->> 'locale');
  SELECT coalesce(jsonb_object_agg(c.id::text, jsonb_build_object('display_name', c.display_name,
      'provider_id', c.provider_id)), '{}'::jsonb)
    INTO channel_facts FROM app.channels AS c
    WHERE c.workspace_id = p_ws AND c.id IN (SELECT (t ->> 'channel_id')::uuid FROM jsonb_array_elements(targets) AS t);
  SELECT coalesce(jsonb_agg(DISTINCT d.media_id || '/' || d.profile), '[]'::jsonb) INTO copies
    FROM jsonb_path_query(item.snapshot, '$.resolved.variants[*].fit.keyvalue()') AS f (k)
    JOIN app.media_derivatives AS d ON d.workspace_id = p_ws AND d.media_id::text = f.k ->> 'key'
      AND d.profile = f.k ->> 'value' AND d.state = 'ready';
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN jsonb_build_object('snapshot', item.snapshot, 'targets', targets, 'channels', channel_facts,
    'ready_copies', copies,
    'can_comment', link.comment_total < 200
      AND (link.comment_count < 20 OR link.comment_window_at <= clock_timestamp() - interval '1 hour'),
    'expires_at', link.expires_at);
END
$$;

ALTER FUNCTION app.share_preview(p_ws uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.share_preview_comment(p_ws uuid, p_body text, p_name text, p_request_id text, p_ip bytea) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  mine constant uuid := app.portal_grant_id();
  made constant uuid := uuidv7();
  note constant text := nullif(btrim(p_body), '');
  typed constant text := nullif(btrim(p_name), '');
  item record;
  org uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'share_session', true);
  IF app.principal_kind() IS DISTINCT FROM 'portal' OR app.portal_link_kind() IS DISTINCT FROM 'preview'
     OR mine IS NULL OR p_ws IS NULL OR NOT (p_ws = ANY (app.ws_ids())) THEN
    RAISE EXCEPTION 'share: refused' USING ERRCODE = '42501';
  END IF;
  IF note IS NULL OR char_length(note) > 2000 OR typed IS NULL OR char_length(typed) > 80 OR p_ip IS NULL
     OR octet_length(p_ip) <> 32 OR p_request_id IS NULL OR char_length(p_request_id) NOT BETWEEN 1 AND 128 THEN
    RAISE EXCEPTION 'share: invalid comment' USING ERRCODE = '22023';
  END IF;
  -- Twenty in an hour and two hundred in its life for one link. The update holds the link row, so two at once cannot
  -- both take the last one.
  UPDATE app.share_links AS l SET
      comment_total = l.comment_total + 1,
      comment_window_at = CASE WHEN l.comment_window_at > clock_timestamp() - interval '1 hour'
        THEN l.comment_window_at ELSE clock_timestamp() END,
      comment_count = CASE WHEN l.comment_window_at > clock_timestamp() - interval '1 hour'
        THEN l.comment_count + 1 ELSE 1 END
    FROM app.workspaces AS w
    WHERE l.workspace_id = p_ws AND l.id = mine AND l.kind = 'preview' AND l.revoked_at IS NULL
      AND l.expires_at > clock_timestamp() AND w.id = l.workspace_id AND w.archived_at IS NULL
      AND l.comment_total < 200
      AND (l.comment_count < 20 OR l.comment_window_at <= clock_timestamp() - interval '1 hour')
    RETURNING w.organization_id INTO org;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'share: refused' USING ERRCODE = '42501';
  END IF;
  SELECT i.post_id, i.version_id INTO item FROM app.share_link_items AS i
    JOIN app.posts AS p ON p.workspace_id = i.workspace_id AND p.id = i.post_id AND p.deleted_at IS NULL
    WHERE i.workspace_id = p_ws AND i.link_id = mine;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'share: refused' USING ERRCODE = '42501';
  END IF;
  INSERT INTO app.content_comments (id, workspace_id, post_id, version_id, visibility, author_kind, author_id, body,
      author_name)
    VALUES (made, p_ws, item.post_id, item.version_id, 'team', 'share', mine, note, typed);
  PERFORM app.audit_append(p_ws, org, 'share', mine::text, 'share.commented', 'share_link', mine::text, p_request_id,
    p_ip, '{}');
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN made;
END
$$;

ALTER FUNCTION app.share_preview_comment(p_ws uuid, p_body text, p_name text, p_request_id text, p_ip bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.withdraw_approval_request(p_ws uuid, p_request uuid, p_request_id text, p_ip bytea) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  asked uuid;
  req record;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL OR NOT (p_ws = ANY (app.ws_ids())) THEN
    RAISE EXCEPTION 'approval: refused' USING ERRCODE = '42501';
  END IF;
  -- Drafting below takes every open request of the post, and this one may have been sent back for changes. The open
  -- ones and those sent back are taken together, by id, as a stop of the post takes them.
  SELECT x.post_id INTO asked FROM app.approval_requests AS x WHERE x.workspace_id = p_ws AND x.id = p_request;
  PERFORM app.approval_lock_held(p_ws, asked);
  SELECT x.* INTO req FROM app.approval_requests AS x WHERE x.workspace_id = p_ws AND x.id = p_request FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'approval: refused' USING ERRCODE = '42501';
  ELSIF caller IS DISTINCT FROM req.requested_by AND NOT app.has_permission(p_ws, caller, 'publish.resolve') THEN
    RAISE EXCEPTION 'approval: not_requester' USING ERRCODE = 'SH403';
  ELSIF req.state NOT IN ('open', 'changes_requested') THEN
    RAISE EXCEPTION 'approval: request_not_open' USING ERRCODE = 'SH409';
  END IF;
  UPDATE app.approval_requests AS x SET state = 'withdrawn', closed_reason = 'withdrawn', updated_at = clock_timestamp()
    WHERE x.workspace_id = p_ws AND x.id = p_request;
  PERFORM app.approval_request_to_draft(p_ws, p_request);
  INSERT INTO app.outbox (workspace_id, type, payload)
    VALUES (p_ws, 'approval.withdrawn',
      jsonb_build_object('request_id', p_request, 'post_id', req.post_id, 'reason', 'withdrawn',
        'actor_id', caller));
  PERFORM app.audit_insert('approval.withdrawn', 'approval_request', p_request::text, p_request_id, p_ip,
    jsonb_build_object('post_id', req.post_id));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.withdraw_approval_request(p_ws uuid, p_request uuid, p_request_id text, p_ip bytea) OWNER TO shoutory_definer;

-- Takes the ask back: what waits on it goes back to draft, and a budget request stays. A published or approved post has
-- nothing left to take back, and keeps its ask.
CREATE FUNCTION app.post_approval_cancel(p_ws uuid, p_post uuid, p_request_id text, p_ip bytea) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  held uuid[];
  locked uuid[];
  live uuid[];
  waiting uuid[];
  post record;
  ended record;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL OR NOT (p_ws = ANY (app.ws_ids())) THEN
    RAISE EXCEPTION 'approval: refused' USING ERRCODE = '42501';
  END IF;
  -- A budget request ranks with the others, and drafting below takes it. The open ones and those sent back for
  -- changes are taken together, by id, as a stop of the post takes them; the budget one is then left out.
  held := app.approval_lock_held(p_ws, p_post);
  locked := ARRAY(SELECT r.id FROM app.approval_requests AS r
    WHERE r.workspace_id = p_ws AND r.id = ANY (held) AND r.kind <> 'budget' ORDER BY r.id);
  SELECT p.approval_asked_by AS asker INTO post FROM app.posts AS p
    WHERE p.workspace_id = p_ws AND p.id = p_post AND p.deleted_at IS NULL FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'approval: refused' USING ERRCODE = '42501';
  ELSIF post.asker IS NULL AND app.has_permission(p_ws, caller, 'posts.edit') THEN
    RAISE EXCEPTION 'approval: not_asked' USING ERRCODE = 'SH409';
  ELSIF post.asker IS NULL OR NOT app.approval_may_cancel(p_ws, post.asker) THEN
    RAISE EXCEPTION 'approval: refused' USING ERRCODE = '42501';
  END IF;
  -- A request made while the post was being locked is not held here; the person asks again.
  IF EXISTS (SELECT 1 FROM app.approval_requests AS r WHERE r.workspace_id = p_ws AND r.post_id = p_post
      AND r.kind <> 'budget' AND r.state = 'open' AND r.id <> ALL (locked)) THEN
    RAISE EXCEPTION 'approval: request_replaced' USING ERRCODE = 'SH409';
  END IF;
  PERFORM 1 FROM app.post_variants AS v WHERE v.workspace_id = p_ws AND v.post_id = p_post ORDER BY v.id
    FOR NO KEY UPDATE;
  -- A rejected edit or delete of a published post is history and is left as it is.
  live := ARRAY(SELECT r.id FROM app.approval_requests AS r WHERE r.workspace_id = p_ws AND r.id = ANY (locked)
    AND r.state IN ('open', 'changes_requested') AND (r.kind = 'publish' OR r.closed_reason IS DISTINCT FROM 'rejected'));
  waiting := ARRAY(SELECT v.id FROM app.post_variants AS v
    WHERE v.workspace_id = p_ws AND v.post_id = p_post AND v.schedule_state = 'needs_approval'
      AND NOT EXISTS (SELECT 1 FROM app.approval_requests AS b WHERE b.workspace_id = p_ws AND b.post_id = p_post
        AND b.kind = 'budget' AND b.state = 'open' AND b.variant_fingerprints ? v.id::text));
  IF cardinality(live) = 0
      AND NOT EXISTS (SELECT 1 FROM app.post_variants AS v WHERE v.workspace_id = p_ws AND v.post_id = p_post
        AND v.schedule_state = 'needs_approval')
      AND EXISTS (SELECT 1 FROM app.approval_grants AS g
        JOIN app.post_variants AS v ON v.workspace_id = g.workspace_id AND v.id = g.variant_id
        WHERE g.workspace_id = p_ws AND v.post_id = p_post AND g.revoked_at IS NULL) THEN
    RAISE EXCEPTION 'approval: already_decided' USING ERRCODE = 'SH409';
  END IF;
  UPDATE app.posts AS p SET approval_asked_by = NULL, updated_at = clock_timestamp()
    WHERE p.workspace_id = p_ws AND p.id = p_post;
  FOR ended IN
    UPDATE app.approval_requests AS x SET state = 'withdrawn', closed_reason = 'withdrawn',
        updated_at = clock_timestamp()
      WHERE x.workspace_id = p_ws AND x.id = ANY (live) RETURNING x.id
  LOOP
    INSERT INTO app.outbox (workspace_id, type, payload)
      VALUES (p_ws, 'approval.withdrawn',
        jsonb_build_object('request_id', ended.id, 'post_id', p_post, 'reason', 'withdrawn', 'actor_id', caller));
  END LOOP;
  IF cardinality(waiting) > 0 THEN
    PERFORM app.approval_variants_to_draft(p_ws, p_post, waiting);
  END IF;
  PERFORM app.audit_insert('approval.ask_cancelled', 'post', p_post::text, p_request_id, p_ip, '{}');
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.post_approval_cancel(p_ws uuid, p_post uuid, p_request_id text, p_ip bytea) OWNER TO shoutory_definer;

RESET ROLE;
CREATE TABLE app.approval_decisions (
    id uuid DEFAULT uuidv7() NOT NULL,
    workspace_id uuid NOT NULL,
    request_id uuid NOT NULL,
    step_no integer NOT NULL,
    decider_kind text NOT NULL,
    decider_id uuid NOT NULL,
    decision text NOT NULL,
    cycle integer NOT NULL,
    claimed_identity_id uuid,
    comment text,
    fingerprint text,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    portal_grant_id uuid,
    -- Who copied the link this decision came through. It outlives the grant and the contact.
    handed_by uuid,
    -- The person an agent's decision stood for when it was made: a key can be given to another person later.
    acted_for uuid,
    CONSTRAINT approval_decisions_acted_for_check CHECK (((decider_kind <> 'agent'::text) OR (acted_for IS NOT NULL))),
    CONSTRAINT approval_decisions_comment_check CHECK ((char_length(comment) <= 2000)),
    CONSTRAINT approval_decisions_cycle_check CHECK ((cycle >= 0)),
    CONSTRAINT approval_decisions_decider_kind_check CHECK ((decider_kind = ANY (ARRAY['member'::text, 'portal'::text, 'agent'::text, 'owner_budget_override'::text]))),
    CONSTRAINT approval_decisions_decision_check CHECK ((decision = ANY (ARRAY['approve'::text, 'request_changes'::text, 'reject'::text, 'comment'::text, 'undone'::text]))),
    CONSTRAINT approval_decisions_fingerprint_check CHECK ((char_length(fingerprint) <= 128)),
    CONSTRAINT approval_decisions_step_no_check CHECK (((step_no >= 1) AND (step_no <= 5)))
);

ALTER TABLE ONLY app.approval_decisions FORCE ROW LEVEL SECURITY;

ALTER TABLE app.approval_decisions OWNER TO shoutory_owner;

CREATE TABLE app.approval_grants (
    id uuid DEFAULT uuidv7() NOT NULL,
    workspace_id uuid NOT NULL,
    variant_id uuid NOT NULL,
    request_id uuid NOT NULL,
    kind text NOT NULL,
    fingerprint text NOT NULL,
    manifest_digest text NOT NULL,
    consumed_at timestamp with time zone,
    consumed_by_operation_id uuid,
    revoked_at timestamp with time zone,
    revoke_reason text,
    CONSTRAINT approval_grants_fingerprint_check CHECK (((char_length(fingerprint) >= 1) AND (char_length(fingerprint) <= 128))),
    CONSTRAINT approval_grants_kind_check CHECK ((kind = ANY (ARRAY['publish'::text, 'edit'::text, 'delete'::text]))),
    CONSTRAINT approval_grants_manifest_digest_check CHECK (((char_length(manifest_digest) >= 1) AND (char_length(manifest_digest) <= 256))),
    CONSTRAINT approval_grants_one_end_check CHECK (((consumed_at IS NULL) OR (revoked_at IS NULL))),
    CONSTRAINT approval_grants_revoke_check CHECK (((revoked_at IS NULL) = (revoke_reason IS NULL))),
    CONSTRAINT approval_grants_revoke_reason_check CHECK ((char_length(revoke_reason) <= 64))
);

ALTER TABLE ONLY app.approval_grants FORCE ROW LEVEL SECURITY;

ALTER TABLE app.approval_grants OWNER TO shoutory_owner;

CREATE TABLE app.approval_policies (
    id uuid DEFAULT uuidv7() NOT NULL,
    workspace_id uuid NOT NULL,
    active boolean DEFAULT true NOT NULL,
    deletes_need_approval boolean DEFAULT true NOT NULL,
    covered_origins text[],
    version integer DEFAULT 1 NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT approval_policies_covered_origins_check CHECK (((covered_origins IS NULL) OR ((cardinality(covered_origins) BETWEEN 1 AND 8) AND (covered_origins <@ ARRAY['ui'::text, 'csv'::text, 'rss'::text, 'recurrence'::text, 'evergreen'::text, 'api'::text, 'mcp'::text, 'cli'::text])))),
    CONSTRAINT approval_policies_version_check CHECK ((version > 0))
);

ALTER TABLE ONLY app.approval_policies FORCE ROW LEVEL SECURITY;

ALTER TABLE app.approval_policies OWNER TO shoutory_owner;

CREATE TABLE app.approval_policy_steps (
    id uuid DEFAULT uuidv7() NOT NULL,
    workspace_id uuid NOT NULL,
    policy_id uuid NOT NULL,
    step_no integer NOT NULL,
    kind text NOT NULL,
    role_key text,
    min_approvals integer NOT NULL,
    CONSTRAINT approval_policy_steps_kind_check CHECK ((kind = ANY (ARRAY['members'::text, 'role'::text, 'portal'::text]))),
    CONSTRAINT approval_policy_steps_kind_role_check CHECK (((kind = 'role'::text) = (role_key IS NOT NULL))),
    CONSTRAINT approval_policy_steps_min_approvals_check CHECK (((min_approvals >= 1) AND (min_approvals <= 25))),
    CONSTRAINT approval_policy_steps_step_no_check CHECK (((step_no >= 1) AND (step_no <= 5)))
);

ALTER TABLE ONLY app.approval_policy_steps FORCE ROW LEVEL SECURITY;

ALTER TABLE app.approval_policy_steps OWNER TO shoutory_owner;

CREATE TABLE app.approval_requests (
    id uuid DEFAULT uuidv7() NOT NULL,
    workspace_id uuid NOT NULL,
    post_id uuid NOT NULL,
    version_id uuid NOT NULL,
    kind text NOT NULL,
    policy_id uuid,
    policy_version integer NOT NULL,
    step_plan jsonb NOT NULL,
    state text DEFAULT 'open'::text NOT NULL,
    closed_reason text,
    current_step integer DEFAULT 1 NOT NULL,
    cycle integer DEFAULT 0 NOT NULL,
    variant_fingerprints jsonb NOT NULL,
    requested_by uuid NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    agent_policy_id uuid,
    CONSTRAINT approval_requests_policy_origin_check CHECK (((state <> 'open'::text) OR (policy_id IS NOT NULL) OR (kind = 'budget'::text) OR (agent_policy_id IS NOT NULL))),
    CONSTRAINT approval_requests_closed_reason_check CHECK ((char_length(closed_reason) <= 64)),
    CONSTRAINT approval_requests_current_step_check CHECK (((current_step >= 1) AND (current_step <= 5))),
    CONSTRAINT approval_requests_cycle_check CHECK ((cycle >= 0)),
    CONSTRAINT approval_requests_kind_check CHECK ((kind = ANY (ARRAY['publish'::text, 'edit'::text, 'delete'::text, 'budget'::text]))),
    CONSTRAINT approval_requests_policy_version_check CHECK ((policy_version > 0)),
    CONSTRAINT approval_requests_state_check CHECK ((state = ANY (ARRAY['open'::text, 'approved'::text, 'changes_requested'::text, 'withdrawn'::text, 'invalidated'::text, 'no_eligible_approver'::text]))),
    CONSTRAINT approval_requests_step_plan_check CHECK (((jsonb_typeof(step_plan) = 'array'::text) AND (octet_length((step_plan)::text) <= 65536))),
    CONSTRAINT approval_requests_variant_fingerprints_check CHECK (((jsonb_typeof(variant_fingerprints) = 'object'::text) AND (octet_length((variant_fingerprints)::text) <= 65536)))
);

ALTER TABLE ONLY app.approval_requests FORCE ROW LEVEL SECURITY;

ALTER TABLE app.approval_requests OWNER TO shoutory_owner;

CREATE TABLE app.approval_step_approvers (
    workspace_id uuid NOT NULL,
    step_id uuid NOT NULL,
    user_id uuid NOT NULL
);

ALTER TABLE ONLY app.approval_step_approvers FORCE ROW LEVEL SECURITY;

ALTER TABLE app.approval_step_approvers OWNER TO shoutory_owner;

CREATE TABLE app.approval_step_portal_contacts (
    workspace_id uuid NOT NULL,
    step_id uuid NOT NULL,
    portal_contact_id uuid NOT NULL
);

ALTER TABLE ONLY app.approval_step_portal_contacts FORCE ROW LEVEL SECURITY;

ALTER TABLE app.approval_step_portal_contacts OWNER TO shoutory_owner;

CREATE TABLE app.client_review_items (
    workspace_id uuid NOT NULL,
    grant_id uuid NOT NULL,
    post_id uuid NOT NULL,
    version_id uuid NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    revoked_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL
);

ALTER TABLE ONLY app.client_review_items FORCE ROW LEVEL SECURITY;

ALTER TABLE app.client_review_items OWNER TO shoutory_owner;

CREATE TABLE app.content_comments (
    id uuid DEFAULT uuidv7() NOT NULL,
    workspace_id uuid NOT NULL,
    post_id uuid NOT NULL,
    version_id uuid NOT NULL,
    anchor jsonb,
    visibility text DEFAULT 'team'::text NOT NULL,
    author_kind text NOT NULL,
    author_id uuid NOT NULL,
    body text NOT NULL,
    suggestion jsonb,
    applied_version_id uuid,
    resolved_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    author_name text,
    edited_at timestamp with time zone,
    deleted_at timestamp with time zone,
    CONSTRAINT content_comments_author_name_check CHECK (((author_name IS NULL) OR ((author_kind = 'share'::text) AND (char_length(author_name) <= 80)))),
    CONSTRAINT content_comments_anchor_check CHECK (((jsonb_typeof(anchor) = 'object'::text) AND (octet_length((anchor)::text) <= 4096))),
    CONSTRAINT content_comments_applied_check CHECK (((applied_version_id IS NULL) OR (suggestion IS NOT NULL) OR (deleted_at IS NOT NULL))),
    CONSTRAINT content_comments_author_kind_check CHECK ((author_kind = ANY (ARRAY['member'::text, 'portal'::text, 'share'::text]))),
    CONSTRAINT content_comments_body_check CHECK ((((char_length(body) >= 1) AND (char_length(body) <= 2000)) OR ((deleted_at IS NOT NULL) AND (body = ''::text)))),
    CONSTRAINT content_comments_suggestion_anchor_check CHECK (((suggestion IS NULL) OR (anchor IS NOT NULL))),
    CONSTRAINT content_comments_suggestion_check CHECK (((jsonb_typeof(suggestion) = 'object'::text) AND (jsonb_typeof((suggestion -> 'replacement'::text)) = 'string'::text) AND (char_length((suggestion ->> 'replacement'::text)) <= 100000))),
    CONSTRAINT content_comments_visibility_check CHECK ((visibility = ANY (ARRAY['team'::text, 'client'::text])))
);

ALTER TABLE ONLY app.content_comments FORCE ROW LEVEL SECURITY;

ALTER TABLE app.content_comments OWNER TO shoutory_owner;

CREATE TABLE app.portal_contact_identities (
    id uuid DEFAULT uuidv7() NOT NULL,
    workspace_id uuid NOT NULL,
    portal_contact_id uuid NOT NULL,
    claimed_name text NOT NULL,
    claimed_email text NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT portal_contact_identities_claimed_email_check CHECK (((char_length(claimed_email) >= 3) AND (char_length(claimed_email) <= 320))),
    CONSTRAINT portal_contact_identities_claimed_name_check CHECK (((char_length(claimed_name) >= 1) AND (char_length(claimed_name) <= 200)))
);

ALTER TABLE ONLY app.portal_contact_identities FORCE ROW LEVEL SECURITY;

ALTER TABLE app.portal_contact_identities OWNER TO shoutory_owner;

CREATE TABLE app.portal_contacts (
    id uuid DEFAULT uuidv7() NOT NULL,
    workspace_id uuid NOT NULL,
    email text NOT NULL,
    display_name text,
    locale text DEFAULT 'en'::text NOT NULL,
    status text DEFAULT 'active'::text NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT portal_contacts_display_name_check CHECK ((char_length(display_name) <= 200)),
    CONSTRAINT portal_contacts_email_check CHECK (((char_length(email) >= 3) AND (char_length(email) <= 320))),
    CONSTRAINT portal_contacts_locale_check CHECK (((char_length(locale) >= 2) AND (char_length(locale) <= 35))),
    CONSTRAINT portal_contacts_status_check CHECK ((status = ANY (ARRAY['active'::text, 'disabled'::text])))
);

ALTER TABLE ONLY app.portal_contacts FORCE ROW LEVEL SECURITY;

ALTER TABLE app.portal_contacts OWNER TO shoutory_owner;

CREATE TABLE app.portal_decision_ips (
    decision_id uuid NOT NULL,
    workspace_id uuid NOT NULL,
    ip bytea NOT NULL,
    ip_hmac bytea NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT portal_decision_ips_ip_check CHECK (((octet_length(ip) >= 4) AND (octet_length(ip) <= 16))),
    CONSTRAINT portal_decision_ips_ip_hmac_check CHECK ((octet_length(ip_hmac) = 32))
);

ALTER TABLE ONLY app.portal_decision_ips FORCE ROW LEVEL SECURITY;

ALTER TABLE app.portal_decision_ips OWNER TO shoutory_owner;

CREATE TABLE app.portal_grants (
    id uuid DEFAULT uuidv7() NOT NULL,
    workspace_id uuid NOT NULL,
    portal_contact_id uuid NOT NULL,
    scope text NOT NULL,
    expires_at timestamp with time zone DEFAULT (clock_timestamp() + '14 days'::interval) NOT NULL,
    revoked_at timestamp with time zone,
    created_by uuid NOT NULL,
    token_hash bytea NOT NULL,
    device_cookie_hash bytea,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    token_consumed_at timestamp with time zone,
    -- The maker copied the link and sends it themselves, so it stands only while their own right to make it does.
    handed boolean DEFAULT false NOT NULL,
    CONSTRAINT portal_grants_device_cookie_hash_check CHECK ((octet_length(device_cookie_hash) = 32)),
    CONSTRAINT portal_grants_scope_check CHECK ((scope = ANY (ARRAY['items'::text, 'workspace_review_scope'::text]))),
    CONSTRAINT portal_grants_token_hash_check CHECK ((octet_length(token_hash) = 32))
);

ALTER TABLE ONLY app.portal_grants FORCE ROW LEVEL SECURITY;

ALTER TABLE app.portal_grants OWNER TO shoutory_owner;

CREATE TABLE app.share_link_connect (
    workspace_id uuid NOT NULL,
    link_id uuid NOT NULL,
    provider_id text NOT NULL,
    instance_host text,
    expected_account text,
    CONSTRAINT share_link_connect_expected_account_check CHECK (((char_length(expected_account) >= 1) AND (char_length(expected_account) <= 256))),
    CONSTRAINT share_link_connect_instance_host_check CHECK (((char_length(instance_host) >= 1) AND (char_length(instance_host) <= 253))),
    CONSTRAINT share_link_connect_provider_id_check CHECK (((char_length(provider_id) >= 1) AND (char_length(provider_id) <= 64)))
);

ALTER TABLE ONLY app.share_link_connect FORCE ROW LEVEL SECURITY;

ALTER TABLE app.share_link_connect OWNER TO shoutory_owner;

CREATE TABLE app.share_link_devices (
    workspace_id uuid NOT NULL,
    link_id uuid NOT NULL,
    device_cookie_hash bytea NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT share_link_devices_device_cookie_hash_check CHECK ((octet_length(device_cookie_hash) = 32))
);

ALTER TABLE ONLY app.share_link_devices FORCE ROW LEVEL SECURITY;

ALTER TABLE app.share_link_devices OWNER TO shoutory_owner;

CREATE TABLE app.share_link_items (
    workspace_id uuid NOT NULL,
    link_id uuid NOT NULL,
    post_id uuid NOT NULL,
    version_id uuid NOT NULL
);

ALTER TABLE ONLY app.share_link_items FORCE ROW LEVEL SECURITY;

ALTER TABLE app.share_link_items OWNER TO shoutory_owner;

CREATE TABLE app.share_links (
    id uuid DEFAULT uuidv7() NOT NULL,
    workspace_id uuid NOT NULL,
    kind text NOT NULL,
    token_hash bytea NOT NULL,
    device_cookie_hash bytea,
    expires_at timestamp with time zone DEFAULT (clock_timestamp() + '14 days'::interval) NOT NULL,
    revoked_at timestamp with time zone,
    last_used_at timestamp with time zone,
    consumed_at timestamp with time zone,
    comment_window_at timestamp with time zone,
    comment_count integer DEFAULT 0 NOT NULL,
    comment_total integer DEFAULT 0 NOT NULL,
    created_by uuid NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT share_links_device_cookie_hash_check CHECK ((octet_length(device_cookie_hash) = 32)),
    CONSTRAINT share_links_kind_check CHECK ((kind = ANY (ARRAY['calendar'::text, 'preview'::text, 'connect'::text]))),
    CONSTRAINT share_links_token_hash_check CHECK ((octet_length(token_hash) = 32))
);

ALTER TABLE ONLY app.share_links FORCE ROW LEVEL SECURITY;

ALTER TABLE app.share_links OWNER TO shoutory_owner;

ALTER TABLE ONLY app.approval_decisions
    ADD CONSTRAINT approval_decisions_pkey PRIMARY KEY (id);

ALTER TABLE ONLY app.approval_decisions
    ADD CONSTRAINT approval_decisions_workspace_id_key UNIQUE (workspace_id, id);

ALTER TABLE ONLY app.approval_grants
    ADD CONSTRAINT approval_grants_pkey PRIMARY KEY (id);

ALTER TABLE ONLY app.approval_grants
    ADD CONSTRAINT approval_grants_workspace_id_key UNIQUE (workspace_id, id);

ALTER TABLE ONLY app.approval_policies
    ADD CONSTRAINT approval_policies_pkey PRIMARY KEY (id);

ALTER TABLE ONLY app.approval_policies
    ADD CONSTRAINT approval_policies_workspace_id_key UNIQUE (workspace_id, id);

ALTER TABLE ONLY app.approval_policy_steps
    ADD CONSTRAINT approval_policy_steps_no_key UNIQUE (workspace_id, policy_id, step_no);

ALTER TABLE ONLY app.approval_policy_steps
    ADD CONSTRAINT approval_policy_steps_pkey PRIMARY KEY (id);

ALTER TABLE ONLY app.approval_policy_steps
    ADD CONSTRAINT approval_policy_steps_workspace_id_key UNIQUE (workspace_id, id);

ALTER TABLE ONLY app.approval_requests
    ADD CONSTRAINT approval_requests_pkey PRIMARY KEY (id);

ALTER TABLE ONLY app.approval_requests
    ADD CONSTRAINT approval_requests_workspace_id_key UNIQUE (workspace_id, id);

ALTER TABLE ONLY app.approval_step_approvers
    ADD CONSTRAINT approval_step_approvers_pkey PRIMARY KEY (workspace_id, step_id, user_id);

ALTER TABLE ONLY app.approval_step_portal_contacts
    ADD CONSTRAINT approval_step_portal_contacts_pkey PRIMARY KEY (workspace_id, step_id, portal_contact_id);

ALTER TABLE ONLY app.client_review_items
    ADD CONSTRAINT client_review_items_pkey PRIMARY KEY (workspace_id, grant_id, version_id);

ALTER TABLE ONLY app.content_comments
    ADD CONSTRAINT content_comments_pkey PRIMARY KEY (id);

ALTER TABLE ONLY app.portal_contact_identities
    ADD CONSTRAINT portal_contact_identities_pkey PRIMARY KEY (id);

ALTER TABLE ONLY app.portal_contact_identities
    ADD CONSTRAINT portal_contact_identities_workspace_id_key UNIQUE (workspace_id, id);

ALTER TABLE ONLY app.portal_contacts
    ADD CONSTRAINT portal_contacts_pkey PRIMARY KEY (id);

ALTER TABLE ONLY app.portal_contacts
    ADD CONSTRAINT portal_contacts_workspace_id_key UNIQUE (workspace_id, id);

ALTER TABLE ONLY app.portal_decision_ips
    ADD CONSTRAINT portal_decision_ips_pkey PRIMARY KEY (workspace_id, decision_id);

ALTER TABLE ONLY app.portal_grants
    ADD CONSTRAINT portal_grants_pkey PRIMARY KEY (id);

ALTER TABLE ONLY app.portal_grants
    ADD CONSTRAINT portal_grants_workspace_id_key UNIQUE (workspace_id, id);

ALTER TABLE ONLY app.share_link_connect
    ADD CONSTRAINT share_link_connect_pkey PRIMARY KEY (workspace_id, link_id);

ALTER TABLE ONLY app.share_link_devices
    ADD CONSTRAINT share_link_devices_pkey PRIMARY KEY (workspace_id, link_id, device_cookie_hash);

ALTER TABLE ONLY app.share_link_items
    ADD CONSTRAINT share_link_items_pkey PRIMARY KEY (workspace_id, link_id, post_id);

ALTER TABLE ONLY app.share_links
    ADD CONSTRAINT share_links_pkey PRIMARY KEY (id);

ALTER TABLE ONLY app.share_links
    ADD CONSTRAINT share_links_workspace_id_key UNIQUE (workspace_id, id);

CREATE UNIQUE INDEX approval_decisions_decider_key ON app.approval_decisions USING btree (workspace_id, request_id, step_no, cycle, decider_kind, decider_id) WHERE (decision = ANY (ARRAY['approve'::text, 'request_changes'::text, 'reject'::text]));

CREATE UNIQUE INDEX approval_grants_live_key ON app.approval_grants USING btree (workspace_id, variant_id, kind) WHERE ((consumed_at IS NULL) AND (revoked_at IS NULL));

CREATE UNIQUE INDEX approval_policies_active_key ON app.approval_policies USING btree (workspace_id) WHERE active;

CREATE UNIQUE INDEX approval_requests_open_key ON app.approval_requests USING btree (workspace_id, post_id, kind) WHERE (state = 'open'::text);

CREATE UNIQUE INDEX portal_contacts_email_key ON app.portal_contacts USING btree (workspace_id, lower(email));

CREATE UNIQUE INDEX portal_grants_contact_idx ON app.portal_grants USING btree (workspace_id, portal_contact_id) WHERE (revoked_at IS NULL);

CREATE UNIQUE INDEX portal_grants_device_key ON app.portal_grants USING btree (device_cookie_hash) WHERE (device_cookie_hash IS NOT NULL);

CREATE UNIQUE INDEX portal_grants_token_key ON app.portal_grants USING btree (token_hash);

CREATE UNIQUE INDEX share_link_devices_device_key ON app.share_link_devices USING btree (device_cookie_hash);

CREATE UNIQUE INDEX share_links_device_key ON app.share_links USING btree (device_cookie_hash) WHERE (device_cookie_hash IS NOT NULL);

CREATE UNIQUE INDEX share_links_token_key ON app.share_links USING btree (token_hash);

ALTER TABLE ONLY app.approval_decisions
    ADD CONSTRAINT approval_decisions_workspace_id_request_id_fkey FOREIGN KEY (workspace_id, request_id) REFERENCES app.approval_requests(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY app.approval_grants
    ADD CONSTRAINT approval_grants_workspace_id_request_id_fkey FOREIGN KEY (workspace_id, request_id) REFERENCES app.approval_requests(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY app.approval_grants
    ADD CONSTRAINT approval_grants_workspace_id_variant_id_fkey FOREIGN KEY (workspace_id, variant_id) REFERENCES app.post_variants(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY app.approval_policies
    ADD CONSTRAINT approval_policies_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES app.workspaces(id);

ALTER TABLE ONLY app.approval_policy_steps
    ADD CONSTRAINT approval_policy_steps_workspace_id_policy_id_fkey FOREIGN KEY (workspace_id, policy_id) REFERENCES app.approval_policies(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY app.approval_requests
    ADD CONSTRAINT approval_requests_workspace_id_policy_id_fkey FOREIGN KEY (workspace_id, policy_id) REFERENCES app.approval_policies(workspace_id, id);

ALTER TABLE ONLY app.approval_requests
    ADD CONSTRAINT approval_requests_workspace_id_post_id_fkey FOREIGN KEY (workspace_id, post_id) REFERENCES app.posts(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY app.approval_requests
    ADD CONSTRAINT approval_requests_workspace_id_post_id_version_id_fkey FOREIGN KEY (workspace_id, post_id, version_id) REFERENCES app.post_versions(workspace_id, post_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY app.approval_step_approvers
    ADD CONSTRAINT approval_step_approvers_workspace_id_step_id_fkey FOREIGN KEY (workspace_id, step_id) REFERENCES app.approval_policy_steps(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY app.approval_step_approvers
    ADD CONSTRAINT approval_step_approvers_workspace_id_user_id_fkey FOREIGN KEY (workspace_id, user_id) REFERENCES app.workspace_members(workspace_id, user_id) ON DELETE CASCADE;

ALTER TABLE ONLY app.approval_step_portal_contacts
    ADD CONSTRAINT approval_step_portal_contacts_workspace_id_portal_contact__fkey FOREIGN KEY (workspace_id, portal_contact_id) REFERENCES app.portal_contacts(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY app.approval_step_portal_contacts
    ADD CONSTRAINT approval_step_portal_contacts_workspace_id_step_id_fkey FOREIGN KEY (workspace_id, step_id) REFERENCES app.approval_policy_steps(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY app.channels
    ADD CONSTRAINT channels_connected_via_fkey FOREIGN KEY (workspace_id, connected_via_share_link_id) REFERENCES app.share_links(workspace_id, id) ON DELETE SET NULL (connected_via_share_link_id);

ALTER TABLE ONLY app.client_review_items
    ADD CONSTRAINT client_review_items_workspace_id_grant_id_fkey FOREIGN KEY (workspace_id, grant_id) REFERENCES app.portal_grants(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY app.client_review_items
    ADD CONSTRAINT client_review_items_workspace_id_post_id_fkey FOREIGN KEY (workspace_id, post_id) REFERENCES app.posts(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY app.client_review_items
    ADD CONSTRAINT client_review_items_workspace_id_post_id_version_id_fkey FOREIGN KEY (workspace_id, post_id, version_id) REFERENCES app.post_versions(workspace_id, post_id, id);

ALTER TABLE ONLY app.content_comments
    ADD CONSTRAINT content_comments_workspace_id_post_id_fkey FOREIGN KEY (workspace_id, post_id) REFERENCES app.posts(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY app.content_comments
    ADD CONSTRAINT content_comments_workspace_id_post_id_version_id_fkey FOREIGN KEY (workspace_id, post_id, version_id) REFERENCES app.post_versions(workspace_id, post_id, id);

ALTER TABLE ONLY app.oauth_flows
    ADD CONSTRAINT oauth_flows_share_link_fkey FOREIGN KEY (workspace_id, share_link_id) REFERENCES app.share_links(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY app.operations
    ADD CONSTRAINT operations_approval_grant_fkey FOREIGN KEY (workspace_id, approval_grant_id) REFERENCES app.approval_grants(workspace_id, id);

ALTER TABLE ONLY app.portal_contact_identities
    ADD CONSTRAINT portal_contact_identities_workspace_id_portal_contact_id_fkey FOREIGN KEY (workspace_id, portal_contact_id) REFERENCES app.portal_contacts(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY app.portal_contacts
    ADD CONSTRAINT portal_contacts_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES app.workspaces(id);

ALTER TABLE ONLY app.portal_decision_ips
    ADD CONSTRAINT portal_decision_ips_workspace_id_decision_id_fkey FOREIGN KEY (workspace_id, decision_id) REFERENCES app.approval_decisions(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY app.portal_decision_ips
    ADD CONSTRAINT portal_decision_ips_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES app.workspaces(id);

ALTER TABLE ONLY app.portal_grants
    ADD CONSTRAINT portal_grants_workspace_id_portal_contact_id_fkey FOREIGN KEY (workspace_id, portal_contact_id) REFERENCES app.portal_contacts(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY app.share_link_connect
    ADD CONSTRAINT share_link_connect_workspace_id_link_id_fkey FOREIGN KEY (workspace_id, link_id) REFERENCES app.share_links(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY app.share_link_devices
    ADD CONSTRAINT share_link_devices_workspace_id_link_id_fkey FOREIGN KEY (workspace_id, link_id) REFERENCES app.share_links(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY app.share_link_items
    ADD CONSTRAINT share_link_items_workspace_id_link_id_fkey FOREIGN KEY (workspace_id, link_id) REFERENCES app.share_links(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY app.share_link_items
    ADD CONSTRAINT share_link_items_workspace_id_post_id_fkey FOREIGN KEY (workspace_id, post_id) REFERENCES app.posts(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY app.share_link_items
    ADD CONSTRAINT share_link_items_workspace_id_post_id_version_id_fkey FOREIGN KEY (workspace_id, post_id, version_id) REFERENCES app.post_versions(workspace_id, post_id, id);

ALTER TABLE ONLY app.share_links
    ADD CONSTRAINT share_links_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES app.workspaces(id);

ALTER TABLE app.approval_decisions ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.approval_grants ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.approval_policies ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.approval_policy_steps ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.approval_requests ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.approval_step_approvers ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.approval_step_portal_contacts ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.client_review_items ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.content_comments ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.portal_contact_identities ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.portal_contacts ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.portal_decision_ips ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.portal_grants ENABLE ROW LEVEL SECURITY;

CREATE POLICY portal_restrictive ON app.approval_decisions AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY portal_restrictive ON app.approval_grants AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY portal_restrictive ON app.approval_policies AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY portal_restrictive ON app.approval_policy_steps AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY portal_restrictive ON app.approval_requests AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY portal_restrictive ON app.approval_step_approvers AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY portal_restrictive ON app.approval_step_portal_contacts AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY portal_restrictive ON app.client_review_items AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY portal_restrictive ON app.content_comments AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY portal_restrictive ON app.portal_contact_identities AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY portal_restrictive ON app.portal_contacts AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY portal_restrictive ON app.portal_decision_ips AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY portal_restrictive ON app.portal_grants AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY portal_restrictive ON app.share_link_connect AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY portal_restrictive ON app.share_link_devices AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY portal_restrictive ON app.share_link_items AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY portal_restrictive ON app.share_links AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

ALTER TABLE app.share_link_connect ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.share_link_devices ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.share_link_items ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.share_links ENABLE ROW LEVEL SECURITY;

CREATE POLICY w_delete ON app.approval_grants FOR DELETE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_delete ON app.approval_policies FOR DELETE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_delete ON app.approval_policy_steps FOR DELETE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_delete ON app.approval_requests FOR DELETE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_delete ON app.approval_step_approvers FOR DELETE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_delete ON app.approval_step_portal_contacts FOR DELETE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_delete ON app.client_review_items FOR DELETE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_delete ON app.content_comments FOR DELETE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_delete ON app.portal_contact_identities FOR DELETE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_delete ON app.portal_contacts FOR DELETE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_delete ON app.portal_decision_ips FOR DELETE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_delete ON app.portal_grants FOR DELETE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_delete ON app.share_link_connect FOR DELETE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_delete ON app.share_link_devices FOR DELETE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_delete ON app.share_link_items FOR DELETE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_delete ON app.share_links FOR DELETE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_insert ON app.approval_grants FOR INSERT TO shoutory_app, shoutory_worker WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_insert ON app.approval_policies FOR INSERT TO shoutory_app, shoutory_worker WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_insert ON app.approval_policy_steps FOR INSERT TO shoutory_app, shoutory_worker WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_insert ON app.approval_requests FOR INSERT TO shoutory_app, shoutory_worker WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_insert ON app.approval_step_approvers FOR INSERT TO shoutory_app, shoutory_worker WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_insert ON app.approval_step_portal_contacts FOR INSERT TO shoutory_app, shoutory_worker WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_insert ON app.client_review_items FOR INSERT TO shoutory_app, shoutory_worker WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_insert ON app.content_comments FOR INSERT TO shoutory_app, shoutory_worker WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_insert ON app.portal_contact_identities FOR INSERT TO shoutory_app, shoutory_worker WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_insert ON app.portal_contacts FOR INSERT TO shoutory_app, shoutory_worker WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_insert ON app.portal_decision_ips FOR INSERT TO shoutory_app, shoutory_worker WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_insert ON app.portal_grants FOR INSERT TO shoutory_app, shoutory_worker WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_insert ON app.share_link_connect FOR INSERT TO shoutory_app, shoutory_worker WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_insert ON app.share_link_devices FOR INSERT TO shoutory_app, shoutory_worker WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_insert ON app.share_link_items FOR INSERT TO shoutory_app, shoutory_worker WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_insert ON app.share_links FOR INSERT TO shoutory_app, shoutory_worker WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_select ON app.approval_decisions FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

CREATE POLICY w_select ON app.approval_grants FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

CREATE POLICY w_select ON app.approval_policies FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

CREATE POLICY w_select ON app.approval_policy_steps FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

CREATE POLICY w_select ON app.approval_requests FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

CREATE POLICY w_select ON app.approval_step_approvers FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

CREATE POLICY w_select ON app.approval_step_portal_contacts FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

CREATE POLICY w_select ON app.client_review_items FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

CREATE POLICY w_select ON app.content_comments FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

CREATE POLICY w_select ON app.portal_contact_identities FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

CREATE POLICY w_select ON app.portal_contacts FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

CREATE POLICY w_select ON app.portal_decision_ips FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

CREATE POLICY w_select ON app.portal_grants FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

CREATE POLICY w_select ON app.share_link_connect FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

CREATE POLICY w_select ON app.share_link_devices FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

CREATE POLICY w_select ON app.share_link_items FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

CREATE POLICY w_select ON app.share_links FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

CREATE POLICY w_update ON app.approval_grants FOR UPDATE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])))) WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_update ON app.approval_policies FOR UPDATE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])))) WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_update ON app.approval_policy_steps FOR UPDATE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])))) WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_update ON app.approval_requests FOR UPDATE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])))) WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_update ON app.approval_step_approvers FOR UPDATE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])))) WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_update ON app.approval_step_portal_contacts FOR UPDATE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])))) WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_update ON app.client_review_items FOR UPDATE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])))) WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_update ON app.content_comments FOR UPDATE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])))) WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_update ON app.portal_contact_identities FOR UPDATE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])))) WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_update ON app.portal_contacts FOR UPDATE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])))) WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_update ON app.portal_decision_ips FOR UPDATE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])))) WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_update ON app.portal_grants FOR UPDATE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])))) WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_update ON app.share_link_connect FOR UPDATE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])))) WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_update ON app.share_link_devices FOR UPDATE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])))) WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_update ON app.share_link_items FOR UPDATE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])))) WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_update ON app.share_links FOR UPDATE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])))) WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

SET ROLE shoutory_definer;
REVOKE ALL ON FUNCTION app.acting_user(actor uuid) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.add_portal_contact(p_ws uuid, p_email text, p_name text, p_locale text) FROM PUBLIC;
GRANT ALL ON FUNCTION app.add_portal_contact(p_ws uuid, p_email text, p_name text, p_locale text) TO shoutory_app;

REVOKE ALL ON FUNCTION app.apply_suggestion(p_ws uuid, p_comment uuid, p_expected uuid, p_snapshot jsonb, p_hash bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.apply_suggestion(p_ws uuid, p_comment uuid, p_expected uuid, p_snapshot jsonb, p_hash bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.approval_admission_check(p_ws uuid, p_variant uuid, p_kind text) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.approval_bulk_decide(p_ws uuid, p_requests uuid[], p_request_id text, p_ip bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.approval_bulk_decide(p_ws uuid, p_requests uuid[], p_request_id text, p_ip bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.approval_consume_grant(p_ws uuid, p_grant uuid, p_operation uuid) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.approval_covered_posts(p_ws uuid, p_posts uuid[]) FROM PUBLIC;
GRANT ALL ON FUNCTION app.approval_covered_posts(p_ws uuid, p_posts uuid[]) TO shoutory_app;
GRANT ALL ON FUNCTION app.approval_covered_posts(p_ws uuid, p_posts uuid[]) TO shoutory_worker;
REVOKE ALL ON FUNCTION app.approval_covers(p_ws uuid, p_post uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.approval_covers(p_ws uuid, p_post uuid) TO shoutory_app;
GRANT ALL ON FUNCTION app.approval_covers(p_ws uuid, p_post uuid) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.approval_off_plan(p_ws uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.approval_deactivate_apply(p_ws uuid) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.approval_decidable_count(p_ws uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.approval_decidable_count(p_ws uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.approval_decide(p_ws uuid, p_request uuid, p_kind text, p_decider uuid, p_grant uuid, p_claimed_name text, p_claimed_email text, p_decision text, p_note text, p_providers jsonb) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.approval_eligible(perms text[]) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.approval_finalize(p_ws uuid, p_request uuid, p_providers jsonb) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.approval_finalize_publish(p_ws uuid, p_request uuid) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.approval_fingerprint_for(p_ws uuid, p_variant uuid, p_kind text, p_version uuid) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.approval_inbox(p_ws uuid, p_after jsonb, p_limit integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.approval_inbox(p_ws uuid, p_after jsonb, p_limit integer) TO shoutory_app;

REVOKE ALL ON FUNCTION app.approval_is_stale(p_ws uuid, p_kind text, p_version uuid, p_fingerprints jsonb) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.approval_lock_grants(p_ws uuid, p_post uuid) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.approval_lock_held(p_ws uuid, p_post uuid) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.approval_lock_open(p_ws uuid, p_post uuid) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.approval_lock_policy(p_ws uuid) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.approval_manifest_recheck(p_digests jsonb, p_limit integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.approval_manifest_recheck(p_digests jsonb, p_limit integer) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.approval_may_decide(p_ws uuid, p_request uuid, p_caller uuid) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.approval_needs_grant(p_ws uuid, p_variant uuid, p_kind text, p_asker uuid) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.approval_marked(p_ws uuid, p_user uuid) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.approval_coverage(p_ws uuid, p_post uuid, p_kind text, p_second uuid) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.approval_budget_held(p_ws uuid, p_variant uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.approval_budget_waiting(p_ws uuid[], p_variants uuid[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.approval_needing_grant(p_variants uuid[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.approval_may_cancel(p_ws uuid, p_asker uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.approval_ask_set(p_ws uuid, p_post uuid, p_needs_policy boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.approval_ask_view(p_ws uuid, p_post uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.approval_ask_view(p_ws uuid, p_post uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.approval_barred(p_ws uuid, p_post uuid, p_second uuid, p_agent boolean, p_asker boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.approval_no_eligible(p_ws uuid, p_plan jsonb, p_post uuid, p_second uuid, p_request uuid) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.approval_open_all(p_after jsonb, p_limit integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.approval_open_all(p_after jsonb, p_limit integer) TO shoutory_app;

REVOKE ALL ON FUNCTION app.approval_recheck_deciders(p_ws uuid) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.approval_request_view(p_ws uuid, p_request uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.approval_request_view(p_ws uuid, p_request uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.approval_resubmit(p_ws uuid, p_post uuid, p_locked uuid[], p_moved uuid[], p_reason text) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.approval_reviewers(p_ws uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.approval_reviewers(p_ws uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.approval_revoke_live(p_ws uuid, p_variants uuid[], p_kind text, p_reason text) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.approval_scope_rows(p_ws uuid, p_post uuid, p_version uuid, p_step jsonb) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.approval_step_candidates(p_ws uuid, p_step jsonb) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.approval_submit(p_ws uuid, p_post uuid, p_version uuid, p_kind text, p_variants uuid[], p_requested_by uuid) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.approval_edit_supersede(p_ws uuid, p_post uuid, p_locked uuid[]) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.approval_lock_open_all(p_ws uuid, p_posts uuid[]) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.approval_require_locked(p_ws uuid, p_post uuid, p_locked uuid[]) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.approval_supersede(p_ws uuid, p_post uuid, p_locked uuid[], p_reason text, p_kind text) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.approval_take_grant(p_ws uuid, p_variant uuid, p_kind text, p_version uuid, p_part integer, p_grant uuid, p_asker uuid) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.approval_undo(p_ws uuid, p_request uuid, p_kind text, p_decider uuid, p_grant uuid) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.approval_undo_until(p_decided timestamp with time zone) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.approval_draft(p_ws uuid, p_post uuid, p_variants uuid[]) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.approval_variants_to_draft(p_ws uuid, p_post uuid, p_variants uuid[]) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.approval_release_slot(p_ws uuid, p_post uuid, p_variant uuid) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.approval_withdraw_variant(p_ws uuid, p_post uuid, p_variant uuid) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.approval_request_to_draft(p_ws uuid, p_request uuid) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.approval_unschedule_hold(p_ws uuid, p_locked uuid[], p_stopped uuid[]) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.comment_create(p_ws uuid, p_post uuid, p_version uuid, p_anchor jsonb, p_visibility text, p_body text, p_suggestion jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION app.comment_create(p_ws uuid, p_post uuid, p_version uuid, p_anchor jsonb, p_visibility text, p_body text, p_suggestion jsonb) TO shoutory_app;

REVOKE ALL ON FUNCTION app.comment_resolve(p_ws uuid, p_comment uuid, p_resolved boolean) FROM PUBLIC;
GRANT ALL ON FUNCTION app.comment_resolve(p_ws uuid, p_comment uuid, p_resolved boolean) TO shoutory_app;

REVOKE ALL ON FUNCTION app.comment_edit(p_ws uuid, p_comment uuid, p_body text) FROM PUBLIC;
GRANT ALL ON FUNCTION app.comment_edit(p_ws uuid, p_comment uuid, p_body text) TO shoutory_app;

REVOKE ALL ON FUNCTION app.comment_delete(p_ws uuid, p_comment uuid, p_request_id text, p_ip bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.comment_delete(p_ws uuid, p_comment uuid, p_request_id text, p_ip bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.comment_set_visibility(p_ws uuid, p_comment uuid, p_visibility text, p_request_id text, p_ip bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.comment_set_visibility(p_ws uuid, p_comment uuid, p_visibility text, p_request_id text, p_ip bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.create_share_link(p_ws uuid, p_kind text, p_post uuid, p_expires timestamp with time zone, p_token_hash bytea, p_provider text, p_host text, p_expected text) FROM PUBLIC;
GRANT ALL ON FUNCTION app.create_share_link(p_ws uuid, p_kind text, p_post uuid, p_expires timestamp with time zone, p_token_hash bytea, p_provider text, p_host text, p_expected text) TO shoutory_app;

REVOKE ALL ON FUNCTION app.deactivate_approval_policy(workspace_id uuid, expected_version integer, confirm boolean) FROM PUBLIC;
GRANT ALL ON FUNCTION app.deactivate_approval_policy(workspace_id uuid, expected_version integer, confirm boolean) TO shoutory_app;

REVOKE ALL ON FUNCTION app.decide_approval_step(p_ws uuid, p_request uuid, p_decision text, p_comment text, p_providers jsonb, p_request_id text, p_ip bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.decide_approval_step(p_ws uuid, p_request uuid, p_decision text, p_comment text, p_providers jsonb, p_request_id text, p_ip bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.issue_portal_grant(p_ws uuid, p_contact uuid, p_scope text, p_items jsonb, p_token_hash bytea, p_expires timestamp with time zone, p_handed boolean) FROM PUBLIC;
GRANT ALL ON FUNCTION app.issue_portal_grant(p_ws uuid, p_contact uuid, p_scope text, p_items jsonb, p_token_hash bytea, p_expires timestamp with time zone, p_handed boolean) TO shoutory_app;

REVOKE ALL ON FUNCTION app.portal_branding_logo(p_ws uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.portal_branding_logo(p_ws uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.portal_comment(p_ws uuid, p_post uuid, p_version uuid, p_anchor jsonb, p_body text, p_request_id text, p_ip bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.portal_comment(p_ws uuid, p_post uuid, p_version uuid, p_anchor jsonb, p_body text, p_request_id text, p_ip bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.portal_comments(p_ws uuid, p_post uuid, p_version uuid, p_after uuid, p_limit integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.portal_comments(p_ws uuid, p_post uuid, p_version uuid, p_after uuid, p_limit integer) TO shoutory_app;

REVOKE ALL ON FUNCTION app.portal_context(p_device bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.portal_context(p_device bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.portal_decide(p_ws uuid, p_request uuid, p_decision text, p_note text, p_providers jsonb, p_request_id text, p_ip bytea, p_ip_raw inet, p_claimed_name text, p_claimed_email text) FROM PUBLIC;
GRANT ALL ON FUNCTION app.portal_decide(p_ws uuid, p_request uuid, p_decision text, p_note text, p_providers jsonb, p_request_id text, p_ip bytea, p_ip_raw inet, p_claimed_name text, p_claimed_email text) TO shoutory_app;

RESET ROLE;
REVOKE ALL ON FUNCTION app.portal_grant_id() FROM PUBLIC;
GRANT ALL ON FUNCTION app.portal_grant_id() TO shoutory_app;
GRANT ALL ON FUNCTION app.portal_grant_id() TO shoutory_worker;
GRANT ALL ON FUNCTION app.portal_grant_id() TO shoutory_definer;

SET ROLE shoutory_definer;
REVOKE ALL ON FUNCTION app.portal_has_open_comment(p_ws uuid, p_post uuid, p_version uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.portal_has_open_comment(p_ws uuid, p_post uuid, p_version uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.portal_send_answer(p_ws uuid, p_variant uuid) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.portal_hold(p_ws uuid, p_request uuid, p_note text, p_request_id text, p_ip bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.portal_hold(p_ws uuid, p_request uuid, p_note text, p_request_id text, p_ip bytea) TO shoutory_app;

RESET ROLE;
REVOKE ALL ON FUNCTION app.portal_link_kind() FROM PUBLIC;
GRANT ALL ON FUNCTION app.portal_link_kind() TO shoutory_app;
GRANT ALL ON FUNCTION app.portal_link_kind() TO shoutory_worker;
GRANT ALL ON FUNCTION app.portal_link_kind() TO shoutory_definer;

SET ROLE shoutory_definer;
REVOKE ALL ON FUNCTION app.portal_lock_grant(p_ws uuid) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.portal_media(p_ws uuid, p_media uuid, p_profile text) FROM PUBLIC;
GRANT ALL ON FUNCTION app.portal_media(p_ws uuid, p_media uuid, p_profile text) TO shoutory_app;

REVOKE ALL ON FUNCTION app.portal_open(p_token bytea, p_device bytea, p_current bytea, p_request_id text, p_ip bytea, p_drained boolean) FROM PUBLIC;
GRANT ALL ON FUNCTION app.portal_open(p_token bytea, p_device bytea, p_current bytea, p_request_id text, p_ip bytea, p_drained boolean) TO shoutory_app;

REVOKE ALL ON FUNCTION app.portal_request_new_link(p_token bytea, p_new_hash bytea, p_request_id text, p_ip bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.portal_request_new_link(p_token bytea, p_new_hash bytea, p_request_id text, p_ip bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.portal_review_list(p_ws uuid, p_decided boolean, p_after jsonb, p_unsent boolean) FROM PUBLIC;
GRANT ALL ON FUNCTION app.portal_review_list(p_ws uuid, p_decided boolean, p_after jsonb, p_unsent boolean) TO shoutory_app;

REVOKE ALL ON FUNCTION app.portal_review_view(p_ws uuid, p_request uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.portal_review_view(p_ws uuid, p_request uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.portal_shell(p_ws uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.portal_shell(p_ws uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.portal_swap_grant(p_ws uuid, p_contact uuid, p_scope text, p_items jsonb, p_token_hash bytea, p_expires timestamp with time zone, p_by uuid, p_replace uuid, p_handed boolean) FROM PUBLIC;
-- Behind every handed link: whether its maker may still make one. The share links list reads it too.
REVOKE ALL ON FUNCTION app.portal_maker_ok(p_ws uuid, p_user uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.portal_maker_ok(p_ws uuid, p_user uuid) TO shoutory_app;
REVOKE ALL ON FUNCTION app.portal_handed_links_set(p_ws uuid, p_enabled boolean, p_request_id text, p_ip_hmac bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.portal_handed_links_set(p_ws uuid, p_enabled boolean, p_request_id text, p_ip_hmac bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.portal_undo(p_ws uuid, p_request uuid, p_request_id text, p_ip bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.portal_undo(p_ws uuid, p_request uuid, p_request_id text, p_ip bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.portal_contact_disable(p_ws uuid, p_contact uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.portal_contact_disable(p_ws uuid, p_contact uuid) TO shoutory_app;
REVOKE ALL ON FUNCTION app.portal_contact_enable(p_ws uuid, p_contact uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.portal_contact_enable(p_ws uuid, p_contact uuid) TO shoutory_app;
REVOKE ALL ON FUNCTION app.portal_contact_set(p_ws uuid, p_contact uuid, p_active boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.portal_contact_needed_steps(p_ws uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.portal_contact_needed_steps(p_ws uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.revoke_portal_grant(p_ws uuid, p_grant uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.revoke_portal_grant(p_ws uuid, p_grant uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.revoke_share_link(p_ws uuid, p_link uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.revoke_share_link(p_ws uuid, p_link uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.save_approval_policy(workspace_id uuid, expected_version integer, deletes_need_approval boolean, covered_origins text[], steps jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION app.save_approval_policy(workspace_id uuid, expected_version integer, deletes_need_approval boolean, covered_origins text[], steps jsonb) TO shoutory_app;

REVOKE ALL ON FUNCTION app.share_branding(p_ws uuid, p_kind text) FROM PUBLIC;
GRANT ALL ON FUNCTION app.share_branding(p_ws uuid, p_kind text) TO shoutory_app;

REVOKE ALL ON FUNCTION app.share_branding_logo(p_ws uuid, p_kind text) FROM PUBLIC;
GRANT ALL ON FUNCTION app.share_branding_logo(p_ws uuid, p_kind text) TO shoutory_app;

REVOKE ALL ON FUNCTION app.share_calendar_range(p_ws uuid, p_from timestamp with time zone, p_to timestamp with time zone) FROM PUBLIC;
GRANT ALL ON FUNCTION app.share_calendar_range(p_ws uuid, p_from timestamp with time zone, p_to timestamp with time zone) TO shoutory_app;

REVOKE ALL ON FUNCTION app.share_context(p_device bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.share_context(p_device bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.share_lock_link(p_ws uuid, p_kind text) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.share_media(p_ws uuid, p_media uuid, p_profile text) FROM PUBLIC;
GRANT ALL ON FUNCTION app.share_media(p_ws uuid, p_media uuid, p_profile text) TO shoutory_app;

REVOKE ALL ON FUNCTION app.share_open(p_token bytea, p_kind text, p_new_device bytea, p_current bytea, p_request_id text, p_ip bytea, p_drained boolean) FROM PUBLIC;
GRANT ALL ON FUNCTION app.share_open(p_token bytea, p_kind text, p_new_device bytea, p_current bytea, p_request_id text, p_ip bytea, p_drained boolean) TO shoutory_app;

REVOKE ALL ON FUNCTION app.share_preview(p_ws uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.share_preview(p_ws uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.share_preview_comment(p_ws uuid, p_body text, p_name text, p_request_id text, p_ip bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.share_preview_comment(p_ws uuid, p_body text, p_name text, p_request_id text, p_ip bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.post_approval_cancel(p_ws uuid, p_post uuid, p_request_id text, p_ip bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.post_approval_cancel(p_ws uuid, p_post uuid, p_request_id text, p_ip bytea) TO shoutory_app;
REVOKE ALL ON FUNCTION app.withdraw_approval_request(p_ws uuid, p_request uuid, p_request_id text, p_ip bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.withdraw_approval_request(p_ws uuid, p_request uuid, p_request_id text, p_ip bytea) TO shoutory_app;

RESET ROLE;
GRANT SELECT ON TABLE app.approval_decisions TO shoutory_app;
GRANT SELECT,INSERT,DELETE ON TABLE app.approval_decisions TO shoutory_definer;

GRANT SELECT ON TABLE app.approval_grants TO shoutory_app;
GRANT SELECT,INSERT,DELETE ON TABLE app.approval_grants TO shoutory_definer;

GRANT UPDATE(consumed_at) ON TABLE app.approval_grants TO shoutory_definer;

GRANT UPDATE(consumed_by_operation_id) ON TABLE app.approval_grants TO shoutory_definer;

GRANT UPDATE(revoked_at) ON TABLE app.approval_grants TO shoutory_definer;

GRANT UPDATE(revoke_reason) ON TABLE app.approval_grants TO shoutory_definer;

GRANT SELECT ON TABLE app.approval_policies TO shoutory_app;
GRANT SELECT,INSERT,DELETE ON TABLE app.approval_policies TO shoutory_definer;

GRANT UPDATE(active) ON TABLE app.approval_policies TO shoutory_definer;


GRANT UPDATE(deletes_need_approval) ON TABLE app.approval_policies TO shoutory_definer;

GRANT UPDATE(covered_origins) ON TABLE app.approval_policies TO shoutory_definer;

GRANT UPDATE(version) ON TABLE app.approval_policies TO shoutory_definer;

GRANT UPDATE(updated_at) ON TABLE app.approval_policies TO shoutory_definer;

GRANT SELECT ON TABLE app.approval_policy_steps TO shoutory_app;
GRANT SELECT,INSERT,DELETE ON TABLE app.approval_policy_steps TO shoutory_definer;

GRANT UPDATE(kind) ON TABLE app.approval_policy_steps TO shoutory_definer;

GRANT UPDATE(role_key) ON TABLE app.approval_policy_steps TO shoutory_definer;

GRANT UPDATE(min_approvals) ON TABLE app.approval_policy_steps TO shoutory_definer;

GRANT SELECT ON TABLE app.approval_requests TO shoutory_app;
GRANT SELECT,INSERT,DELETE ON TABLE app.approval_requests TO shoutory_definer;

GRANT UPDATE(state) ON TABLE app.approval_requests TO shoutory_definer;

GRANT UPDATE(closed_reason) ON TABLE app.approval_requests TO shoutory_definer;

GRANT UPDATE(current_step) ON TABLE app.approval_requests TO shoutory_definer;

GRANT UPDATE(cycle) ON TABLE app.approval_requests TO shoutory_definer;

GRANT UPDATE(variant_fingerprints) ON TABLE app.approval_requests TO shoutory_definer;

GRANT UPDATE(updated_at) ON TABLE app.approval_requests TO shoutory_definer;

GRANT SELECT ON TABLE app.approval_step_approvers TO shoutory_app;
GRANT SELECT,INSERT,DELETE ON TABLE app.approval_step_approvers TO shoutory_definer;

GRANT SELECT ON TABLE app.approval_step_portal_contacts TO shoutory_app;
GRANT SELECT,INSERT,DELETE ON TABLE app.approval_step_portal_contacts TO shoutory_definer;

GRANT SELECT ON TABLE app.client_review_items TO shoutory_app;
GRANT SELECT,INSERT,DELETE ON TABLE app.client_review_items TO shoutory_definer;

GRANT UPDATE(revoked_at) ON TABLE app.client_review_items TO shoutory_definer;

GRANT SELECT ON TABLE app.content_comments TO shoutory_app;
GRANT SELECT,INSERT,DELETE ON TABLE app.content_comments TO shoutory_definer;

GRANT UPDATE(visibility) ON TABLE app.content_comments TO shoutory_definer;

GRANT UPDATE(applied_version_id) ON TABLE app.content_comments TO shoutory_definer;

GRANT UPDATE(resolved_at) ON TABLE app.content_comments TO shoutory_definer;
GRANT UPDATE(body) ON TABLE app.content_comments TO shoutory_definer;
GRANT UPDATE(suggestion) ON TABLE app.content_comments TO shoutory_definer;
GRANT UPDATE(author_name) ON TABLE app.content_comments TO shoutory_definer;
GRANT UPDATE(edited_at) ON TABLE app.content_comments TO shoutory_definer;
GRANT UPDATE(deleted_at) ON TABLE app.content_comments TO shoutory_definer;

GRANT SELECT ON TABLE app.portal_contact_identities TO shoutory_app;
GRANT SELECT,INSERT,DELETE ON TABLE app.portal_contact_identities TO shoutory_definer;

GRANT SELECT ON TABLE app.portal_contacts TO shoutory_app;
GRANT SELECT,INSERT,DELETE ON TABLE app.portal_contacts TO shoutory_definer;

GRANT UPDATE(status) ON TABLE app.portal_contacts TO shoutory_definer;

GRANT SELECT,INSERT,DELETE ON TABLE app.portal_decision_ips TO shoutory_definer;

GRANT SELECT,INSERT,DELETE ON TABLE app.portal_grants TO shoutory_definer;

GRANT SELECT(id) ON TABLE app.portal_grants TO shoutory_app;

GRANT SELECT(workspace_id) ON TABLE app.portal_grants TO shoutory_app;

GRANT SELECT(portal_contact_id) ON TABLE app.portal_grants TO shoutory_app;

GRANT SELECT(scope) ON TABLE app.portal_grants TO shoutory_app;

GRANT SELECT(expires_at) ON TABLE app.portal_grants TO shoutory_app;

GRANT SELECT(revoked_at) ON TABLE app.portal_grants TO shoutory_app;
GRANT UPDATE(revoked_at) ON TABLE app.portal_grants TO shoutory_definer;

GRANT SELECT(created_by) ON TABLE app.portal_grants TO shoutory_app;
GRANT SELECT(handed) ON TABLE app.portal_grants TO shoutory_app;

GRANT UPDATE(device_cookie_hash) ON TABLE app.portal_grants TO shoutory_definer;

GRANT SELECT(created_at) ON TABLE app.portal_grants TO shoutory_app;

GRANT SELECT(token_consumed_at) ON TABLE app.portal_grants TO shoutory_app;
GRANT UPDATE(token_consumed_at) ON TABLE app.portal_grants TO shoutory_definer;

GRANT SELECT ON TABLE app.share_link_connect TO shoutory_app;
GRANT SELECT,INSERT,DELETE ON TABLE app.share_link_connect TO shoutory_definer;

GRANT SELECT,INSERT,DELETE ON TABLE app.share_link_devices TO shoutory_definer;

GRANT SELECT ON TABLE app.share_link_items TO shoutory_app;
GRANT SELECT,INSERT,DELETE ON TABLE app.share_link_items TO shoutory_definer;

GRANT SELECT,INSERT,DELETE ON TABLE app.share_links TO shoutory_definer;

GRANT SELECT(id) ON TABLE app.share_links TO shoutory_app;

GRANT SELECT(workspace_id) ON TABLE app.share_links TO shoutory_app;

GRANT SELECT(kind) ON TABLE app.share_links TO shoutory_app;

GRANT UPDATE(device_cookie_hash) ON TABLE app.share_links TO shoutory_definer;

GRANT SELECT(expires_at) ON TABLE app.share_links TO shoutory_app;

GRANT SELECT(revoked_at) ON TABLE app.share_links TO shoutory_app;
GRANT UPDATE(revoked_at) ON TABLE app.share_links TO shoutory_definer;

GRANT SELECT(last_used_at) ON TABLE app.share_links TO shoutory_app;
GRANT UPDATE(last_used_at) ON TABLE app.share_links TO shoutory_definer;

GRANT SELECT(consumed_at) ON TABLE app.share_links TO shoutory_app;
GRANT UPDATE(consumed_at) ON TABLE app.share_links TO shoutory_definer;

GRANT UPDATE(comment_window_at) ON TABLE app.share_links TO shoutory_definer;
GRANT UPDATE(comment_count) ON TABLE app.share_links TO shoutory_definer;
GRANT UPDATE(comment_total) ON TABLE app.share_links TO shoutory_definer;

GRANT SELECT(created_by) ON TABLE app.share_links TO shoutory_app;

GRANT SELECT(created_at) ON TABLE app.share_links TO shoutory_app;
