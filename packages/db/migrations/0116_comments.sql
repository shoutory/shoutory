-- Comments on a post, anchored to a range of one version's variant text, and suggestions a member can apply. Every
-- write goes through a definer: the runtime role reads the table and nothing else.

CREATE TABLE app.content_comments (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  workspace_id uuid NOT NULL,
  post_id uuid NOT NULL,
  version_id uuid NOT NULL,
  -- {variant: {channel_id, locale}, start, end, quote}; the offsets count code points.
  anchor jsonb CHECK (jsonb_typeof(anchor) = 'object' AND octet_length(anchor::text) <= 4096),
  visibility text NOT NULL DEFAULT 'team' CHECK (visibility IN ('team', 'client')),
  author_kind text NOT NULL CHECK (author_kind IN ('member', 'portal')),
  author_id uuid NOT NULL,
  body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 2000),
  -- {replacement}
  suggestion jsonb CHECK (
    jsonb_typeof(suggestion) = 'object' AND jsonb_typeof(suggestion -> 'replacement') = 'string'
    AND char_length(suggestion ->> 'replacement') <= 100000),
  applied_version_id uuid,
  resolved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT content_comments_suggestion_anchor_check CHECK (suggestion IS NULL OR anchor IS NOT NULL),
  CONSTRAINT content_comments_applied_check CHECK (applied_version_id IS NULL OR suggestion IS NOT NULL),
  FOREIGN KEY (workspace_id, post_id) REFERENCES app.posts (workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, post_id, version_id) REFERENCES app.post_versions (workspace_id, post_id, id)
);
-- shoutory:accepted-lock new empty table in this file
CREATE INDEX content_comments_post_idx ON app.content_comments (workspace_id, post_id, created_at, id);
SELECT app.apply_rls_template('app.content_comments'::regclass, 'W');

GRANT SELECT ON app.content_comments TO shoutory_app;
GRANT SELECT, INSERT ON app.content_comments TO shoutory_definer;
GRANT UPDATE (visibility, resolved_at, applied_version_id) ON app.content_comments TO shoutory_definer;

-- The principal check reads the tenancy tables under the purpose of the definer that calls it.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['workspaces', 'workspace_members', 'organization_members', 'roles'] LOOP
    CALL app.grant_purposes(t, 'SELECT', ARRAY['comment_create', 'comment_visibility', 'comment_resolve']);
  END LOOP;
  CALL app.grant_purposes('posts', 'SELECT', ARRAY['comment_create']);
  FOREACH t IN ARRAY ARRAY['comment_create', 'comment_visibility', 'comment_resolve', 'comment_apply'] LOOP
    CALL app.grant_purposes('content_comments', 'SELECT', ARRAY[t]);
  END LOOP;
END
$$;
CALL app.grant_purposes('content_comments', 'INSERT', ARRAY['comment_create']);
CALL app.grant_purposes('content_comments', 'UPDATE', ARRAY['comment_visibility', 'comment_resolve', 'comment_apply']);

SET ROLE shoutory_definer;

-- A refusal looks the same for a foreign workspace, a missing post and a caller who is not a member. The author is
-- always the caller; nobody writes a comment in another member's name.
CREATE FUNCTION app.comment_create(
  p_ws uuid, p_post uuid, p_version uuid, p_anchor jsonb, p_visibility text, p_body text, p_suggestion jsonb)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  made constant uuid := uuidv7();
BEGIN
  PERFORM set_config('app.job_purpose', 'comment_create', true);
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL OR NOT (p_ws = ANY (app.ws_ids()))
     OR app.tenancy_rank(p_ws, caller) < app.role_weight('viewer') THEN
    RAISE EXCEPTION 'comment: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM app.posts AS p WHERE p.workspace_id = p_ws AND p.id = p_post AND p.deleted_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'comment: refused' USING ERRCODE = '42501';
  END IF;
  INSERT INTO app.content_comments (id, workspace_id, post_id, version_id, anchor, visibility, author_kind, author_id,
    body, suggestion)
    VALUES (made, p_ws, p_post, p_version, p_anchor, p_visibility, 'member', caller, p_body, p_suggestion);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN made;
END
$$;

REVOKE ALL ON FUNCTION app.comment_create(uuid, uuid, uuid, jsonb, text, text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.comment_create(uuid, uuid, uuid, jsonb, text, text, jsonb) TO shoutory_app;

-- Its author, or an Admin or Owner of the workspace (an organization admin counts), says who may read a comment.
CREATE FUNCTION app.comment_set_visibility(p_ws uuid, p_comment uuid, p_visibility text, p_request_id text, p_ip bytea)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  stored record;
BEGIN
  PERFORM set_config('app.job_purpose', 'comment_visibility', true);
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL OR NOT (p_ws = ANY (app.ws_ids()))
     OR app.tenancy_rank(p_ws, caller) < app.role_weight('viewer') THEN
    RAISE EXCEPTION 'comment: refused' USING ERRCODE = '42501';
  END IF;
  IF p_visibility IS NULL THEN
    RAISE EXCEPTION 'comment: visibility required' USING ERRCODE = '22023';
  END IF;
  SELECT c.* INTO stored FROM app.content_comments AS c WHERE c.workspace_id = p_ws AND c.id = p_comment FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'comment: refused' USING ERRCODE = '42501';
  ELSIF NOT (stored.author_kind = 'member' AND stored.author_id = caller)
     AND app.tenancy_rank(p_ws, caller) < app.role_weight('admin') THEN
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

-- Any member who can see the post resolves a comment or reopens it.
CREATE FUNCTION app.comment_resolve(p_ws uuid, p_comment uuid, p_resolved boolean)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
BEGIN
  PERFORM set_config('app.job_purpose', 'comment_resolve', true);
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL OR NOT (p_ws = ANY (app.ws_ids()))
     OR app.tenancy_rank(p_ws, caller) < app.role_weight('viewer') THEN
    RAISE EXCEPTION 'comment: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM app.content_comments AS c WHERE c.workspace_id = p_ws AND c.id = p_comment FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'comment: refused' USING ERRCODE = '42501';
  END IF;
  UPDATE app.content_comments AS c
    SET resolved_at = CASE WHEN p_resolved THEN coalesce(c.resolved_at, clock_timestamp()) END
    WHERE c.workspace_id = p_ws AND c.id = p_comment;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- The same rank check as the visibility change: an organization admin has no member row but may withdraw.
CREATE OR REPLACE FUNCTION app.withdraw_approval_request(p_ws uuid, p_request uuid, p_request_id text, p_ip bytea)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  req record;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL OR NOT (p_ws = ANY (app.ws_ids())) THEN
    RAISE EXCEPTION 'approval: refused' USING ERRCODE = '42501';
  END IF;
  SELECT x.* INTO req FROM app.approval_requests AS x WHERE x.workspace_id = p_ws AND x.id = p_request FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'approval: refused' USING ERRCODE = '42501';
  ELSIF caller IS DISTINCT FROM req.requested_by AND app.tenancy_rank(p_ws, caller) < app.role_weight('admin') THEN
    RAISE EXCEPTION 'approval: not_requester' USING ERRCODE = 'SH403';
  ELSIF req.state NOT IN ('open', 'changes_requested') THEN
    RAISE EXCEPTION 'approval: request_not_open' USING ERRCODE = 'SH409';
  END IF;
  UPDATE app.approval_requests AS x SET state = 'withdrawn', closed_reason = 'withdrawn', updated_at = clock_timestamp()
    WHERE x.workspace_id = p_ws AND x.id = p_request;
  INSERT INTO app.outbox (workspace_id, type, payload)
    VALUES (p_ws, 'approval.withdrawn',
      jsonb_build_object('request_id', p_request, 'post_id', req.post_id, 'reason', 'withdrawn'));
  PERFORM app.audit_insert('approval.withdrawn', 'approval_request', p_request::text, p_request_id, p_ip,
    jsonb_build_object('post_id', req.post_id));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- The snapshot is the post's current draft with the stored replacement spliced into the commented range; the route
-- builds it from the stored comment alone. The post and its variants are locked first, then the comment (rank order,
-- before the version write takes the media rows), so two applies of one suggestion serialise on the post and the
-- second finds it closed. The quote must still sit at its stored range
-- in the current version. The version is written as a save, so a frozen variant stays pending and its grant is
-- revoked only when the author schedules it again.
CREATE FUNCTION app.apply_suggestion(p_ws uuid, p_comment uuid, p_expected uuid, p_snapshot jsonb, p_hash bytea)
RETURNS TABLE (outcome text, version_id uuid, pending_changes uuid[])
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  home uuid;
  live uuid;
  cm record;
  shown text;
  written record;
  closed integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'post_save', true);
  PERFORM app.media_caller(p_ws, 3, false);
  PERFORM set_config('app.job_purpose', 'comment_apply', true);
  SELECT c.post_id INTO home FROM app.content_comments AS c WHERE c.workspace_id = p_ws AND c.id = p_comment;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'comment: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'post_save', true);
  SELECT p.current_version_id INTO live FROM app.posts AS p
    WHERE p.workspace_id = p_ws AND p.id = home AND p.deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'comment: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM app.post_variants AS v WHERE v.workspace_id = p_ws AND v.post_id = home FOR UPDATE;
  PERFORM set_config('app.job_purpose', 'comment_apply', true);
  SELECT c.* INTO cm FROM app.content_comments AS c WHERE c.workspace_id = p_ws AND c.id = p_comment FOR UPDATE;
  IF NOT FOUND OR cm.suggestion IS NULL OR cm.anchor IS NULL OR cm.applied_version_id IS NOT NULL
     OR cm.resolved_at IS NOT NULL THEN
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

REVOKE ALL ON FUNCTION app.comment_set_visibility(uuid, uuid, text, text, bytea),
  app.comment_resolve(uuid, uuid, boolean), app.apply_suggestion(uuid, uuid, uuid, jsonb, bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.comment_set_visibility(uuid, uuid, text, text, bytea),
  app.comment_resolve(uuid, uuid, boolean), app.apply_suggestion(uuid, uuid, uuid, jsonb, bytea) TO shoutory_app;

-- An occurrence that is removed takes its comments with it, under the post's lock, before its requests are ended
-- and before its versions go.
CREATE OR REPLACE FUNCTION app.recurrence_clear(workspace_id uuid, rule_id uuid, margin_seconds integer)
RETURNS integer
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  cutoff constant timestamptz := clock_timestamp() + make_interval(secs => recurrence_clear.margin_seconds);
  candidate uuid;
  total integer;
  held integer;
  plain boolean;
  removed integer := 0;
  asked jsonb := '{}';
BEGIN
  FOR candidate IN
    SELECT p.id FROM app.posts AS p
      WHERE p.workspace_id = recurrence_clear.workspace_id AND p.recurrence_rule_id = recurrence_clear.rule_id
        AND p.status = 'scheduled' AND p.deleted_at IS NULL
      ORDER BY p.id
  LOOP
    asked := asked || jsonb_build_object(candidate::text,
      to_jsonb(app.approval_lock_open(recurrence_clear.workspace_id, candidate)));
  END LOOP;
  FOR candidate IN
    SELECT p.id FROM app.posts AS p
      WHERE p.workspace_id = recurrence_clear.workspace_id AND p.recurrence_rule_id = recurrence_clear.rule_id
        AND p.status = 'scheduled' AND p.deleted_at IS NULL
      ORDER BY p.id FOR UPDATE SKIP LOCKED
  LOOP
    SELECT count(*) INTO total FROM app.post_variants AS v
      WHERE v.workspace_id = recurrence_clear.workspace_id AND v.post_id = candidate;
    SELECT count(*) INTO held FROM (
      SELECT v.id FROM app.post_variants AS v
        WHERE v.workspace_id = recurrence_clear.workspace_id AND v.post_id = candidate
        ORDER BY v.id FOR UPDATE SKIP LOCKED) AS locked;
    CONTINUE WHEN total = 0 OR held <> total;
    plain := app.recurrence_plain(recurrence_clear.workspace_id, candidate, cutoff);
    CONTINUE WHEN NOT plain;
    DELETE FROM app.content_comments AS c
      WHERE c.workspace_id = recurrence_clear.workspace_id AND c.post_id = candidate;
    PERFORM app.approval_supersede(recurrence_clear.workspace_id, candidate,
      ARRAY(SELECT jsonb_array_elements_text(asked -> candidate::text)::uuid), 'post_removed');
    DELETE FROM app.post_media AS m WHERE m.workspace_id = recurrence_clear.workspace_id AND m.variant_id IN (
      SELECT v.id FROM app.post_variants AS v
        WHERE v.workspace_id = recurrence_clear.workspace_id AND v.post_id = candidate);
    DELETE FROM app.post_variants AS v
      WHERE v.workspace_id = recurrence_clear.workspace_id AND v.post_id = candidate;
    UPDATE app.posts AS p SET current_version_id = NULL
      WHERE p.workspace_id = recurrence_clear.workspace_id AND p.id = candidate;
    DELETE FROM app.post_versions AS f
      WHERE f.workspace_id = recurrence_clear.workspace_id AND f.post_id = candidate;
    DELETE FROM app.posts AS p WHERE p.workspace_id = recurrence_clear.workspace_id AND p.id = candidate;
    removed := removed + 1;
  END LOOP;
  RETURN removed;
END
$$;
RESET ROLE;

GRANT DELETE ON app.content_comments TO shoutory_definer;
CALL app.grant_purposes('content_comments', 'SELECT', ARRAY['recurrence_save', 'recurrence_pause', 'recurrence_delete']);
CALL app.grant_purposes('content_comments', 'DELETE', ARRAY['recurrence_save', 'recurrence_pause', 'recurrence_delete']);

-- An old autosave that a comment names stays, as one a variant or an operation names does. The migration owner needs
-- policies to change the class row; they are dropped in this file.
CREATE POLICY retention_seed_select ON app.retention_classes FOR SELECT TO shoutory_owner USING (true);
CREATE POLICY retention_seed_update ON app.retention_classes FOR UPDATE TO shoutory_owner USING (true) WITH CHECK (true);
DO $$
DECLARE
  changed integer;
BEGIN
  UPDATE app.retention_classes AS k
    SET event_column = replace(k.event_column, 'AND o.frozen_version_id = post_versions.id)',
      'AND o.frozen_version_id = post_versions.id)
    AND NOT EXISTS (SELECT 1 FROM app.content_comments AS cc WHERE cc.workspace_id = post_versions.workspace_id
      AND cc.version_id = post_versions.id)')
    WHERE k.class = 'app.post_versions_autosave' AND k.event_column LIKE '%AND o.frozen_version_id = post_versions.id)%';
  GET DIAGNOSTICS changed = ROW_COUNT;
  IF changed <> 1 THEN
    RAISE EXCEPTION 'the autosave retention class was not found in the expected form';
  END IF;
END
$$;
DROP POLICY retention_seed_select ON app.retention_classes;
DROP POLICY retention_seed_update ON app.retention_classes;
CALL app.grant_purposes('content_comments', 'SELECT', ARRAY['purge_expired']);
