-- A post that was missed, failed, held by its media or turned back to a draft was told to its author only. When the
-- author is suspended or no longer a member, nobody heard of it. The people who manage the workspace are told instead.

SET LOCAL check_function_bodies = false;

SET ROLE shoutory_definer;

CREATE OR REPLACE FUNCTION app.notification_fan_out(p_type text, p_outbox_id uuid, p_ws uuid, p_payload jsonb) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $_$
#variable_conflict use_column
DECLARE
  prior text := current_setting('app.job_purpose', true);
  shape constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  code constant text := '^[a-z_]{1,64}$';
  request_id uuid := CASE WHEN p_payload ->> 'request_id' ~ shape THEN (p_payload ->> 'request_id')::uuid END;
  operation_id uuid := CASE WHEN p_payload ->> 'operation_id' ~ shape THEN (p_payload ->> 'operation_id')::uuid END;
  variant_id uuid := CASE WHEN p_payload ->> 'variant_id' ~ shape THEN (p_payload ->> 'variant_id')::uuid END;
  actor_id uuid := CASE WHEN p_payload ->> 'actor_id' ~ shape THEN (p_payload ->> 'actor_id')::uuid END;
  reason text := CASE WHEN p_payload ->> 'reason' ~ code THEN p_payload ->> 'reason' END;
  held_post uuid := CASE WHEN p_payload ->> 'post_id' ~ shape THEN (p_payload ->> 'post_id')::uuid END;
  source uuid := p_outbox_id;
  req record;
  op record;
  post uuid;
  author uuid;
  barred uuid[];
  step jsonb;
  channel_name text;
  to_author boolean := true;
  to_admins boolean := false;
  to_candidates boolean := false;
  to_owners boolean := false;
  to_developers boolean := false;
  to_managers boolean := false;
  ai_key record;
  key_id uuid := CASE WHEN p_payload ->> 'credential_id' ~ shape THEN (p_payload ->> 'credential_id')::uuid END;
  endpoint_id uuid := CASE WHEN p_payload ->> 'endpoint_id' ~ shape THEN (p_payload ->> 'endpoint_id')::uuid END;
  subject uuid;
  made_kind text;
  made_level text;
  made_vars jsonb := '{}';
  recipients uuid[] := '{}';
  fresh uuid[] := '{}';
  grouped record;
  written integer := 0;
BEGIN
  PERFORM app.ledger_caller();
  PERFORM set_config('app.job_purpose', 'notification_fan_out', true);
  IF p_type IS NULL OR p_outbox_id IS NULL OR p_ws IS NULL OR jsonb_typeof(p_payload) IS DISTINCT FROM 'object'
     OR p_type NOT IN ('approval.requested', 'approval.decided', 'approval.undone', 'approval.admission_blocked',
       'approval.grant_revoked', 'approval.invalidated', 'approval.manifest_changed', 'approval.withdrawn',
       'approval.no_eligible_approver', 'operation.failed', 'operation.late_evidence', 'operation.missed',
       'post.edit_failed', 'post.delete_failed', 'post.held_by_client', 'webhook.disabled', 'ai.key_failing') THEN
    RAISE EXCEPTION 'notification_fan_out: the type, the row or the payload is not valid' USING ERRCODE = '22023';
  END IF;
  IF p_type = 'ai.key_failing' THEN
    SELECT c.id, c.provider_kind, c.scope INTO ai_key FROM app.ai_credentials AS c
      JOIN app.workspaces AS w ON w.id = p_ws AND w.organization_id = c.organization_id

      JOIN app.ai_key_notices AS n ON n.workspace_id = p_ws AND n.credential_id = c.id
        AND n.generation = c.generation
      WHERE c.id = key_id AND c.revoked_at IS NULL AND (c.workspace_id = p_ws OR c.workspace_id IS NULL);
    IF FOUND THEN
      subject := ai_key.id;
      made_kind := 'ai_key_failing';
      made_level := 'attention';
      made_vars := jsonb_build_object('provider', ai_key.provider_kind, 'key_source', ai_key.scope);
      to_author := false;
      to_managers := true;
    END IF;
  ELSIF p_type = 'webhook.disabled' THEN
    SELECT e.id INTO subject FROM app.webhook_endpoints AS e WHERE e.workspace_id = p_ws AND e.id = endpoint_id;
    IF FOUND THEN
      made_kind := 'webhook_disabled';
      made_level := 'disabled';
      to_author := false;
      to_developers := true;
    END IF;
  ELSIF p_type = 'post.held_by_client' THEN
    SELECT p.id INTO post FROM app.posts AS p WHERE p.workspace_id = p_ws AND p.id = held_post;
    IF FOUND THEN
      subject := post;
      made_kind := 'client_hold';
      made_level := 'held';
      made_vars := jsonb_build_object('post_id', post);
    END IF;
  ELSIF p_type LIKE 'operation.%' OR p_type IN ('post.edit_failed', 'post.delete_failed') THEN
    SELECT o.id, o.variant_id, v.post_id, o.kind, left(o.reason_code, 64) AS reason_code, c.display_name INTO op
      FROM app.operations AS o
      JOIN app.post_variants AS v ON v.workspace_id = o.workspace_id AND v.id = o.variant_id
      LEFT JOIN app.channels AS c ON c.workspace_id = o.workspace_id AND c.id = o.channel_id
      WHERE o.workspace_id = p_ws AND o.id = operation_id;

    IF FOUND AND NOT (p_type = 'operation.failed' AND EXISTS (SELECT 1 FROM app.operations AS mine
        JOIN app.operations AS other ON other.workspace_id = mine.workspace_id AND other.variant_id = mine.variant_id
          AND other.part_index = mine.part_index AND other.kind = 'publish' AND other.id <> mine.id
          AND other.state = 'published'
        WHERE mine.workspace_id = p_ws AND mine.id = op.id AND mine.kind = 'publish')) THEN
      subject := op.id;
      post := op.post_id;

      made_level := CASE WHEN p_type LIKE 'post.%' THEN 'failed' ELSE substr(p_type, 11) END;
      made_kind := 'operation_' || made_level;
      channel_name := left(op.display_name, 128);
      made_vars := jsonb_strip_nulls(jsonb_build_object('post_id', post, 'variant_id', op.variant_id,
        'name', channel_name, 'reason', CASE WHEN op.reason_code ~ code THEN op.reason_code END,

        'operation_kind', nullif(op.kind, 'publish'),
        'replacement_stopped', CASE WHEN p_payload -> 'replacement_stopped' = 'true'::jsonb THEN true END));
    END IF;
  ELSIF p_type IN ('approval.admission_blocked', 'approval.grant_revoked') THEN
    SELECT v.post_id INTO post FROM app.post_variants AS v WHERE v.workspace_id = p_ws AND v.id = variant_id;
    IF FOUND THEN
      subject := post;
      made_kind := CASE p_type WHEN 'approval.admission_blocked' THEN 'approval_blocked' ELSE 'approval_grant_revoked' END;
      made_level := CASE WHEN p_type = 'approval.grant_revoked' THEN left(coalesce(reason, 'revoked'), 16) ELSE 'blocked' END;
      made_vars := jsonb_build_object('post_id', post, 'variant_id', variant_id);
    END IF;
  ELSE
    SELECT x.id, x.post_id, x.version_id, x.state, x.current_step, x.cycle, x.step_plan, x.kind, x.requested_by INTO req
      FROM app.approval_requests AS x WHERE x.workspace_id = p_ws AND x.id = request_id;
    IF FOUND THEN
      subject := req.id;
      post := req.post_id;
      made_vars := jsonb_build_object('post_id', post, 'request_id', req.id);
      IF p_type = 'approval.requested'
         OR (p_type = 'approval.decided' AND p_payload ->> 'outcome' = 'recorded') THEN
        to_author := false;
        to_candidates := req.state = 'open';
        made_kind := CASE p_type WHEN 'approval.requested' THEN 'approval_requested' ELSE 'approval_progress' END;
        made_level := CASE p_type WHEN 'approval.requested' THEN 'requested' ELSE 'recorded' END;
        IF req.kind = 'budget' THEN
          to_candidates := false;
          to_owners := req.state = 'open';
          made_kind := 'agent_budget_request';
        END IF;
      ELSIF p_type = 'approval.decided' AND p_payload ->> 'outcome' IN ('approved', 'rejected', 'changes_requested') THEN
        made_kind := 'approval_' || (p_payload ->> 'outcome');
        made_level := CASE WHEN p_payload ->> 'outcome' = 'changes_requested' THEN 'changes' ELSE p_payload ->> 'outcome' END;
        made_vars := made_vars || jsonb_build_object('outcome', p_payload ->> 'outcome');
      ELSIF p_type = 'approval.no_eligible_approver' THEN
        to_author := false;
        to_admins := true;
        made_kind := 'approval_no_approver';
        made_level := 'none';
      ELSIF p_type = 'approval.withdrawn' THEN
        made_kind := 'approval_withdrawn';
        made_level := 'withdrawn';
        made_vars := made_vars || jsonb_strip_nulls(jsonb_build_object('reason', reason));
      ELSIF p_type IN ('approval.undone', 'approval.invalidated', 'approval.manifest_changed') THEN
        made_kind := 'approval_' || substr(p_type, 10);
        made_level := left(coalesce(reason, substr(p_type, 10)), 16);
        IF p_type = 'approval.undone' AND p_payload ->> 'step_no' ~ '^[0-9]{1,4}$' THEN
          made_vars := made_vars || jsonb_build_object('step_no', (p_payload ->> 'step_no')::integer);
        END IF;
      END IF;
    END IF;
  END IF;
  IF subject IS NULL OR made_kind IS NULL THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN 0;
  END IF;
  SELECT g.event_group, g.default_in_app, g.default_email INTO grouped FROM app.notification_kind_groups AS g
    WHERE g.kind = made_kind;

  IF p_type = 'approval.grant_revoked' AND p_payload ? 'changed_at' THEN
    source := md5(p_ws::text || post::text || (p_payload ->> 'changed_at'))::uuid;
  END IF;
  INSERT INTO app.notification_deliveries (workspace_id, target_id, source_outbox_id, kind, subject_id, level)
    SELECT p_ws, t.id, source, made_kind, subject, made_level FROM app.notification_targets AS t
      WHERE t.workspace_id = p_ws AND grouped.event_group = ANY (t.event_groups) AND t.off_since IS NULL
    ON CONFLICT (workspace_id, target_id, source_outbox_id) WHERE source_outbox_id IS NOT NULL DO NOTHING;

  SELECT app.acting_user(CASE WHEN p.author_kind = 'service' THEN p.origin_principal ELSE p.author_id END)
    INTO author FROM app.posts AS p WHERE p.workspace_id = p_ws AND p.id = post;

  IF p_type IN ('approval.admission_blocked', 'post.held_by_client', 'operation.failed', 'operation.missed',
      'operation.late_evidence', 'post.edit_failed', 'post.delete_failed') THEN
    to_admins := app.user_suspended(author) OR NOT EXISTS (SELECT 1 FROM app.workspace_members AS m
      WHERE m.workspace_id = p_ws AND m.user_id = author AND m.status = 'active');
    to_author := NOT to_admins;
  END IF;

  IF p_type = 'approval.withdrawn' THEN
    IF req.kind = 'edit' THEN
      actor_id := app.acting_user(actor_id);
    END IF;
  END IF;
  IF to_author AND author IS NOT NULL AND (p_type <> 'approval.withdrawn' OR actor_id IS DISTINCT FROM author) THEN
    recipients := ARRAY[author];
  END IF;

  IF p_type = 'approval.withdrawn' THEN
    IF req.kind = 'edit' AND app.acting_user(req.requested_by) IS DISTINCT FROM actor_id THEN
      recipients := recipients || app.acting_user(req.requested_by);
    END IF;
  END IF;
  IF to_admins THEN
    recipients := ARRAY(SELECT m.user_id FROM app.workspace_members AS m JOIN app.roles AS r ON r.id = m.role_id
      WHERE m.workspace_id = p_ws AND m.status = 'active'
        AND (CASE WHEN grouped.event_group = 'channel_access' THEN 'channels.manage' ELSE 'settings.manage' END)
          = ANY (r.permissions));
  ELSIF to_owners THEN
    recipients := ARRAY(SELECT m.user_id FROM app.workspace_members AS m
      WHERE m.workspace_id = p_ws AND m.status = 'active'
        AND app.admin_codes() <@ app.member_permissions(p_ws, m.user_id));
  ELSIF to_developers THEN
    recipients := ARRAY(SELECT m.user_id FROM app.workspace_members AS m
      WHERE m.workspace_id = p_ws AND m.status = 'active'
        AND 'developers.manage' = ANY (app.member_permissions(p_ws, m.user_id)));
  ELSIF to_managers THEN
    recipients := ARRAY(SELECT m.user_id FROM app.workspace_members AS m
      WHERE m.workspace_id = p_ws AND m.status = 'active'
        AND 'settings.manage' = ANY (app.member_permissions(p_ws, m.user_id)));
  ELSIF to_candidates THEN
    SELECT e INTO step FROM jsonb_array_elements(req.step_plan) AS e WHERE (e ->> 'step_no')::integer = req.current_step;
    barred := app.approval_barred(p_ws, post, CASE WHEN req.kind IN ('edit', 'delete') THEN req.requested_by
      ELSE (SELECT f.created_by FROM app.post_versions AS f
        WHERE f.workspace_id = p_ws AND f.id = req.version_id) END, false);
    recipients := ARRAY(SELECT c FROM unnest(CASE WHEN step IS NULL THEN '{}'::uuid[]
        ELSE app.approval_step_candidates(p_ws, step) END) AS c
      WHERE NOT c = ANY (barred)
        AND NOT EXISTS (SELECT 1 FROM app.approval_decisions AS d WHERE d.workspace_id = p_ws
          AND d.request_id = req.id AND d.step_no = req.current_step AND d.cycle = req.cycle
          AND d.decider_kind = 'member' AND d.decider_id = c
          AND d.decision IN ('approve', 'request_changes', 'reject')));
  END IF;

  IF p_type = 'approval.no_eligible_approver' THEN
    SELECT app.acting_user(CASE WHEN p.author_kind = 'service' THEN p.origin_principal ELSE p.author_id END)
      INTO author FROM app.posts AS p WHERE p.workspace_id = p_ws AND p.id = post;
    recipients := ARRAY(SELECT DISTINCT r FROM unnest(recipients || author) AS r WHERE r IS NOT NULL);
  END IF;
  WITH made AS (
    INSERT INTO app.notifications (workspace_id, user_id, kind, subject_id, level, vars, source_outbox_id, xid, in_app)
      SELECT p_ws, w.user_id, made_kind, subject, made_level, made_vars, source, pg_current_xact_id(),
          coalesce((SELECT q.enabled FROM app.notification_preferences AS q WHERE q.workspace_id = p_ws
            AND q.member_id = w.id AND q.event_type = grouped.event_group AND q.channel = 'in_app'),
            grouped.default_in_app)
        FROM app.workspace_members AS w
        WHERE w.workspace_id = p_ws AND w.user_id = ANY (recipients) AND w.status = 'active'
          AND NOT app.user_suspended(w.user_id)
      ON CONFLICT (workspace_id, user_id, source_outbox_id) WHERE source_outbox_id IS NOT NULL DO NOTHING
      RETURNING user_id)
  SELECT coalesce(array_agg(made.user_id), '{}') INTO fresh FROM made;
  written := coalesce(array_length(fresh, 1), 0);
  INSERT INTO app.email_outbox (id, workspace_id, recipient, template, locale, vars)
    SELECT uuidv7(), p_ws, u.email, made_kind, coalesce(p.locale, 'en'),
        jsonb_strip_nulls(jsonb_build_object('level', made_level, 'name', channel_name,
          'operation_kind', made_vars -> 'operation_kind', 'replacement_stopped', made_vars -> 'replacement_stopped',
          'post_id', made_vars -> 'post_id', 'request_id', made_vars -> 'request_id',
          'endpoint_id', CASE WHEN made_kind = 'webhook_disabled' THEN subject END,
          'provider', made_vars -> 'provider', 'key_source', made_vars -> 'key_source'))
      FROM unnest(fresh) AS f
      JOIN auth."user" AS u ON u.id = f
      JOIN app.workspace_members AS w ON w.workspace_id = p_ws AND w.user_id = f
      LEFT JOIN app.user_profiles AS p ON p.user_id = u.id
      WHERE coalesce((SELECT q.enabled FROM app.notification_preferences AS q WHERE q.workspace_id = p_ws
        AND q.member_id = w.id AND q.event_type = grouped.event_group AND q.channel = 'email'), grouped.default_email);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN written;
END
$_$;

CREATE OR REPLACE FUNCTION app.notice_people(workspace_id uuid, kind text, subject_id uuid) RETURNS TABLE(user_id uuid, email text, locale text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  post uuid;
  channel_known boolean := false;
  feed_creator uuid;
  creator_member boolean := false;
  approvers uuid[] := '{}';
  -- Whether the author of the post can no longer be told of it.
  orphaned boolean := false;
BEGIN
  PERFORM set_config('app.job_purpose', 'notice_recipients', true);
  IF notice_people.kind IS NULL OR notice_people.kind NOT IN ('token_expiry', 'reconnect_deadline',
      'needs_human', 'unverified', 'held_media', 'drafts_day_30', 'feed_failing', 'channel_at_risk',
      'post_published', 'approval_reminder') THEN
    RAISE EXCEPTION 'notice_recipients: the kind is not known' USING ERRCODE = '22023';
  END IF;
  IF notice_people.kind IN ('token_expiry', 'reconnect_deadline') THEN
    SELECT true INTO channel_known FROM app.channel_credentials AS k
      WHERE k.workspace_id = notice_people.workspace_id AND k.id = notice_people.subject_id;
  ELSIF notice_people.kind = 'channel_at_risk' THEN
    SELECT true INTO channel_known FROM app.channels AS c
      WHERE c.workspace_id = notice_people.workspace_id AND c.id = notice_people.subject_id;
  ELSIF notice_people.kind IN ('needs_human', 'unverified') THEN
    SELECT v.post_id INTO post FROM app.operations AS o
      JOIN app.post_variants AS v ON v.workspace_id = o.workspace_id AND v.id = o.variant_id
      WHERE o.workspace_id = notice_people.workspace_id AND o.id = notice_people.subject_id;
  ELSIF notice_people.kind = 'held_media' THEN
    SELECT v.post_id INTO post FROM app.post_variants AS v
      WHERE v.workspace_id = notice_people.workspace_id AND v.id = notice_people.subject_id;
  ELSIF notice_people.kind = 'feed_failing' THEN
    SELECT f.created_by INTO feed_creator FROM app.rss_feeds AS f
      WHERE f.workspace_id = notice_people.workspace_id AND f.id = notice_people.subject_id;
    creator_member := feed_creator IS NOT NULL AND NOT app.user_suspended(feed_creator)
      AND EXISTS (SELECT 1 FROM app.workspace_members AS m WHERE m.workspace_id = notice_people.workspace_id
        AND m.user_id = feed_creator AND m.status = 'active');
  ELSIF notice_people.kind = 'approval_reminder' THEN

    SELECT coalesce(array_agg(c), '{}') INTO approvers

      FROM (SELECT x.* FROM app.approval_requests AS x
        WHERE x.workspace_id = notice_people.workspace_id AND x.id = notice_people.subject_id OFFSET 0) AS r
      CROSS JOIN LATERAL (SELECT app.approval_barred(r.workspace_id, r.post_id, CASE WHEN r.kind IN ('edit', 'delete')
          THEN r.requested_by ELSE (SELECT f.created_by FROM app.post_versions AS f
            WHERE f.workspace_id = r.workspace_id AND f.id = r.version_id) END, false) AS ids) AS barred
      CROSS JOIN LATERAL (SELECT e AS step FROM jsonb_array_elements(r.step_plan) AS e
        WHERE (e ->> 'step_no')::integer = r.current_step) AS s
      CROSS JOIN LATERAL unnest(app.approval_step_candidates(r.workspace_id, s.step)) AS c
      WHERE r.state = 'open' AND NOT c = ANY (barred.ids)
        AND NOT EXISTS (SELECT 1 FROM app.approval_decisions AS d WHERE d.workspace_id = r.workspace_id
          AND d.request_id = r.id AND d.step_no = r.current_step AND d.cycle = r.cycle
          AND d.decider_kind = 'member' AND d.decider_id = c
          AND d.decision IN ('approve', 'request_changes', 'reject'));
  ELSE
    post := notice_people.subject_id;
  END IF;
  IF notice_people.kind IN ('held_media', 'drafts_day_30') THEN
    SELECT a.id IS NULL OR app.user_suspended(a.id) OR NOT EXISTS (SELECT 1 FROM app.workspace_members AS m
        WHERE m.workspace_id = notice_people.workspace_id AND m.user_id = a.id AND m.status = 'active')
      INTO orphaned
      FROM app.posts AS p
      CROSS JOIN LATERAL (SELECT app.acting_user(CASE WHEN p.author_kind = 'service' THEN p.origin_principal
        ELSE p.author_id END) AS id) AS a
      WHERE p.workspace_id = notice_people.workspace_id AND p.id = post;
  END IF;
  RETURN QUERY
    WITH wanted AS (
      SELECT m.user_id AS who FROM app.workspace_members AS m JOIN app.roles AS r ON r.id = m.role_id
        WHERE m.workspace_id = notice_people.workspace_id AND m.status = 'active'
          AND (CASE WHEN notice_people.kind IN ('token_expiry', 'reconnect_deadline', 'channel_at_risk')
              THEN 'channels.manage' ELSE 'settings.manage' END) = ANY (r.permissions)
          AND (channel_known OR (post IS NOT NULL AND notice_people.kind IN ('needs_human', 'unverified'))
            OR orphaned OR (feed_creator IS NOT NULL AND NOT creator_member))
      UNION

      SELECT app.acting_user(CASE WHEN p.author_kind = 'service' THEN p.origin_principal ELSE p.author_id END)
        FROM app.posts AS p
        WHERE p.workspace_id = notice_people.workspace_id AND p.id = post
          AND notice_people.kind IN ('needs_human', 'unverified', 'held_media', 'drafts_day_30')
      UNION

      SELECT m.user_id FROM app.posts AS p
        JOIN app.workspace_members AS m ON m.workspace_id = p.workspace_id
          AND m.user_id = CASE WHEN p.author_kind = 'user' THEN p.author_id
            ELSE app.acting_user(p.origin_principal) END
        JOIN app.roles AS r ON r.id = m.role_id
        WHERE notice_people.kind = 'post_published' AND p.workspace_id = notice_people.workspace_id
          AND p.id = post AND m.status = 'active' AND 'posts.view' = ANY (r.permissions)
      UNION
      SELECT feed_creator WHERE creator_member
      UNION
      SELECT unnest(approvers))
    SELECT u.id, u.email, coalesce(pr.locale, 'en') FROM wanted AS w
      JOIN auth."user" AS u ON u.id = w.who
      JOIN app.workspace_members AS m ON m.workspace_id = notice_people.workspace_id AND m.user_id = u.id
        AND m.status = 'active'
      LEFT JOIN app.user_profiles AS pr ON pr.user_id = u.id
      WHERE NOT app.user_suspended(u.id)
      ORDER BY u.id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

CREATE OR REPLACE FUNCTION app.notice_candidates(p_kind text, p_limit integer) RETURNS TABLE(kind text, workspace_id uuid, subject_id uuid, level text, step integer, vars jsonb)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $_$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  target record;
  tolerance interval;
  channel_name text;
  listed integer := 0;
  batch tid[];
BEGIN
  PERFORM app.ledger_caller();
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'notice_candidates: the limit is 1 to 500' USING ERRCODE = '22023';
  END IF;

  IF p_kind IS NULL OR p_kind NOT IN ('token_expiry', 'reconnect_deadline', 'channel_at_risk', 'post_published',
      'approval_reminder', 'needs_human', 'unverified', 'held_media', 'drafts_day_30', 'feed_failing') THEN
    RAISE EXCEPTION 'notice_candidates: unknown kind' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'notice_candidates', true);

  IF p_kind = 'token_expiry' THEN
  RETURN QUERY
    SELECT 'token_expiry'::text, c.workspace_id, k.id, 'g' || k.generation || ':' || w.days || 'd', 0,
        jsonb_build_object('name', coalesce(c.nickname, c.display_name), 'days', w.days, 'channel_id', c.id)

      FROM (SELECT x.* FROM app.channel_credentials AS x
        WHERE x.kind = 'channel_token' AND x.state = 'active' AND x.refresh_token_digest IS NULL
          AND x.access_expires_at > statement_timestamp()
          AND x.access_expires_at <= statement_timestamp() + interval '14 days'
        OFFSET 0) AS k
      CROSS JOIN LATERAL (SELECT x.* FROM app.channels AS x
        WHERE x.workspace_id = k.workspace_id AND x.id = k.channel_id OFFSET 0) AS c
      CROSS JOIN LATERAL (SELECT CASE WHEN k.access_expires_at <= clock_timestamp() + interval '1 day' THEN 1
        WHEN k.access_expires_at <= clock_timestamp() + interval '7 days' THEN 7 ELSE 14 END AS days) AS w
      WHERE c.connection_state = 'connected'
        AND NOT EXISTS (SELECT 1 FROM app.notifications AS n WHERE n.workspace_id = c.workspace_id
          AND n.kind = 'token_expiry' AND n.subject_id = k.id
          AND n.level = 'g' || k.generation || ':' || w.days || 'd')
      ORDER BY k.access_expires_at, c.id LIMIT p_limit;


  ELSIF p_kind = 'reconnect_deadline' THEN
  RETURN QUERY
    SELECT 'reconnect_deadline'::text, c.workspace_id, k.id, 'g' || k.generation || ':' || w.step || 'd', 0,
        jsonb_build_object('name', coalesce(c.nickname, c.display_name), 'days', CASE WHEN w.step = 30
          THEN ceil(extract(epoch FROM c.reconnect_deadline - clock_timestamp()) / 86400)::integer ELSE w.step END,
          'channel_id', c.id)

      FROM (SELECT x.* FROM app.channels AS x
        WHERE x.connection_state IN ('needs_reconnect', 'disconnected', 'revoked_by_provider')
          AND x.reconnect_deadline > statement_timestamp()
        OFFSET 0) AS c
      CROSS JOIN LATERAL (SELECT x.id, x.generation FROM app.channel_credentials AS x
        WHERE x.workspace_id = c.workspace_id AND x.channel_id = c.id ORDER BY x.generation DESC LIMIT 1) AS k
      CROSS JOIN LATERAL (SELECT CASE WHEN c.reconnect_deadline <= clock_timestamp() + interval '1 day' THEN 1
        WHEN c.reconnect_deadline <= clock_timestamp() + interval '7 days' THEN 7
        WHEN c.reconnect_deadline <= clock_timestamp() + interval '14 days' THEN 14 ELSE 30 END AS step) AS w
      WHERE (w.step < 30 OR c.connection_state <> 'disconnected')
        AND NOT EXISTS (SELECT 1 FROM app.notifications AS n WHERE n.workspace_id = c.workspace_id
          AND n.kind = 'reconnect_deadline' AND n.subject_id = k.id
          AND n.level = 'g' || k.generation || ':' || w.step || 'd')
      ORDER BY c.reconnect_deadline, c.id LIMIT p_limit;

  ELSIF p_kind = 'channel_at_risk' THEN
  RETURN QUERY
    SELECT 'channel_at_risk'::text, c.workspace_id, c.id, 'e' || c.health_episode, 0,
        jsonb_build_object('name', coalesce(c.nickname, c.display_name), 'channel_id', c.id)

      FROM (SELECT x.* FROM app.channels AS x WHERE x.health_refused OFFSET 0) AS c
      JOIN app.workspaces AS w ON w.id = c.workspace_id
      WHERE w.archived_at IS NULL AND c.connection_state = 'connected' AND c.health = 'failing'
        AND c.health_episode > 0
        AND NOT EXISTS (SELECT 1 FROM app.notifications AS n WHERE n.workspace_id = c.workspace_id
          AND n.kind = 'channel_at_risk' AND n.subject_id = c.id AND n.level = 'e' || c.health_episode)
      ORDER BY c.health_checked_at, c.id LIMIT p_limit;

  ELSIF p_kind = 'post_published' THEN

  SET LOCAL enable_sort TO off;

  batch := ARRAY(SELECT x.ctid FROM app.post_variants AS x
    WHERE x.schedule_state = 'settled' AND x.published_at IS NOT NULL
      AND x.notice_next_at IS DISTINCT FROM 'infinity'
      AND coalesce(x.notice_next_at, x.published_at) > statement_timestamp() - interval '24 hours'
      AND coalesce(x.notice_next_at, x.published_at) <= statement_timestamp()
    ORDER BY coalesce(x.notice_next_at, x.published_at), x.id LIMIT p_limit FOR UPDATE OF x SKIP LOCKED);
  SET LOCAL enable_sort TO DEFAULT;
  RETURN QUERY
    WITH taken AS MATERIALIZED (
    SELECT x.workspace_id AS ws, x.post_id AS post, x.due_at AS due,
        coalesce(x.notice_next_at, x.published_at) AS place
      FROM app.post_variants AS x WHERE x.ctid = ANY (batch)),
    shared AS MATERIALIZED (
    SELECT t.ws, t.post, t.due, min(t.place) AS place FROM taken AS t GROUP BY t.ws, t.post, t.due),

    held AS MATERIALIZED (
    SELECT s.ws, s.post, s.due, v.ctid AS at FROM shared AS s
      CROSS JOIN LATERAL (SELECT x.ctid FROM app.post_variants AS x
        WHERE x.workspace_id = s.ws AND x.post_id = s.post AND x.due_at IS NOT DISTINCT FROM s.due
          AND x.schedule_state = 'settled' AND x.published_at IS NOT NULL
          AND x.notice_next_at IS DISTINCT FROM 'infinity' FOR UPDATE OF x SKIP LOCKED) AS v),
    written AS MATERIALIZED (
    SELECT s.ws, s.post, s.due, p.author_kind, p.author_id, p.origin_principal,
        row_number() OVER (PARTITION BY s.ws, p.author_kind, p.author_id, p.origin_principal) AS nth
      FROM shared AS s
      JOIN app.posts AS p ON p.workspace_id = s.ws AND p.id = s.post
      JOIN app.workspaces AS w ON w.id = s.ws
      WHERE s.due IS NOT NULL AND w.archived_at IS NULL AND p.deleted_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM app.notifications AS n WHERE n.workspace_id = s.ws
          AND n.kind = 'post_published' AND n.subject_id = s.post
          AND n.level = 'd' || extract(epoch FROM s.due)::bigint)),
    asked AS MATERIALIZED (
    SELECT a.*, CASE WHEN a.nth = 1
        THEN EXISTS (SELECT 1 FROM app.notice_people(a.ws, 'post_published', a.post)) END AS answer
      FROM written AS a),
    reachable AS MATERIALIZED (
    SELECT a.ws, a.post, a.due,
        bool_or(a.answer) OVER (PARTITION BY a.ws, a.author_kind, a.author_id, a.origin_principal) AS told
      FROM asked AS a),
    judged AS MATERIALIZED (
    SELECT s.ws, s.post, s.due, s.place, g.channels, g.published, g.name,

        r.told IS NOT TRUE OR g.last <= clock_timestamp() - interval '24 hours' AS done,
        g.published > 0 AND (g.settled OR g.last <= clock_timestamp() - interval '1 hour') AS ready
      FROM shared AS s
      LEFT JOIN reachable AS r ON r.ws = s.ws AND r.post = s.post AND r.due = s.due
      LEFT JOIN LATERAL (SELECT count(*) AS channels,
          count(*) FILTER (WHERE v.schedule_state = 'settled' AND v.published_at IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM app.operations AS o WHERE o.workspace_id = v.workspace_id AND o.variant_id = v.id
              AND o.kind = 'publish' AND o.part_index > 0
              AND o.state IN ('failed', 'cancelled', 'missed', 'superseded_after_unknown_outcome')
              AND NOT EXISTS (SELECT 1 FROM app.operations AS d WHERE d.workspace_id = o.workspace_id
                AND d.variant_id = o.variant_id AND d.kind = 'publish' AND d.part_index = o.part_index
                AND d.state = 'published'))) AS published,
          bool_and(v.schedule_state = 'settled' OR v.held_at IS NOT NULL OR v.restore_held_at IS NOT NULL) AS settled,
          max(v.published_at) AS last,
          nullif(left(btrim(regexp_replace((array_agg(v.text ORDER BY v.id))[1], '\s+', ' ', 'g')), 128), '') AS name
        FROM app.post_variants AS v
        WHERE r.told AND v.workspace_id = s.ws AND v.post_id = s.post AND v.due_at = s.due) AS g ON true),
    moved AS (
    UPDATE app.post_variants AS v
      SET notice_next_at = CASE WHEN j.done THEN 'infinity'::timestamptz ELSE clock_timestamp() + interval '1 minute' END
      FROM held AS h
      JOIN judged AS j ON j.ws = h.ws AND j.post = h.post AND j.due IS NOT DISTINCT FROM h.due
      WHERE v.ctid = h.at)
    SELECT 'post_published'::text, j.ws, j.post, 'd' || extract(epoch FROM j.due)::bigint, 0,
        jsonb_build_object('name', j.name, 'published', j.published, 'channels', j.channels, 'post_id', j.post)
      FROM judged AS j
      WHERE j.done IS NOT TRUE AND j.ready
      ORDER BY j.place, j.post;

  ELSIF p_kind = 'approval_reminder' THEN
  RETURN QUERY
    WITH soon AS MATERIALIZED (
    SELECT DISTINCT v.workspace_id AS ws, v.post_id AS post FROM app.post_variants AS v
      WHERE v.schedule_state = 'needs_approval' AND v.due_at > statement_timestamp()
        AND v.due_at <= statement_timestamp() + interval '24 hours'),
    untold AS MATERIALIZED (
    SELECT r.workspace_id AS ws, r.id AS request, r.post_id AS post, d.due
      FROM soon AS s

      CROSS JOIN LATERAL (SELECT x.* FROM app.approval_requests AS x
        WHERE x.workspace_id = s.ws AND x.post_id = s.post OFFSET 0) AS r
      JOIN app.workspaces AS w ON w.id = r.workspace_id
      CROSS JOIN LATERAL (SELECT x.deleted_at FROM app.posts AS x
        WHERE x.workspace_id = s.ws AND x.id = s.post OFFSET 0) AS p
      CROSS JOIN LATERAL (SELECT min(v.due_at) AS due FROM app.post_variants AS v
        WHERE v.workspace_id = r.workspace_id AND v.post_id = r.post_id AND r.variant_fingerprints ? v.id::text
          AND v.published_at IS NULL) AS d
      WHERE r.state = 'open' AND r.kind <> 'budget' AND w.archived_at IS NULL AND p.deleted_at IS NULL
        AND d.due > clock_timestamp()
        AND clock_timestamp() >= d.due - least(interval '24 hours', (d.due - r.created_at) / 2)
        AND NOT EXISTS (SELECT 1 FROM app.notifications AS n WHERE n.workspace_id = r.workspace_id
          AND n.kind = 'approval_reminder' AND n.subject_id = r.id))
    SELECT 'approval_reminder'::text, u.ws, u.request, 'due'::text, 0, jsonb_build_object('post_id', u.post,
        'request_id', u.request)
      FROM untold AS u
      WHERE EXISTS (SELECT 1 FROM app.notice_people(u.ws, 'approval_reminder', u.request))
      ORDER BY u.due, u.request LIMIT p_limit;

  ELSIF p_kind IN ('needs_human', 'unverified') THEN
  RETURN QUERY
    SELECT o.state, o.workspace_id, o.id, 'escalation_' || s.next_step, s.next_step,
        jsonb_build_object('name', coalesce(c.nickname, c.display_name), 'post_id', (SELECT v.post_id
          FROM app.post_variants AS v WHERE v.workspace_id = o.workspace_id AND v.id = o.variant_id))
      FROM app.operations AS o
      JOIN app.channels AS c ON c.workspace_id = o.workspace_id AND c.id = o.channel_id
      CROSS JOIN LATERAL (SELECT coalesce(max(substring(n.level FROM 12)::integer) + 1, 0) AS next_step
        FROM app.notifications AS n WHERE n.workspace_id = o.workspace_id AND n.kind = o.state
          AND n.subject_id = o.id AND n.level ~ '^escalation_[0-9]{1,6}$') AS s

      WHERE o.state IN ('needs_human', 'unverified') AND o.state = p_kind AND o.next_escalation_at <= statement_timestamp()
      ORDER BY o.next_escalation_at, o.id LIMIT p_limit;


  ELSIF p_kind = 'held_media' THEN

  SET LOCAL enable_sort TO off;
  FOR target IN

    SELECT v.workspace_id, v.id, v.post_id, v.channel_id, v.frozen_version_id, v.due_at, v.publish_now
      FROM app.post_variants AS v
      WHERE v.schedule_state = 'scheduled' AND v.due_at <= statement_timestamp() AND v.held_at IS NULL
        AND v.restore_held_at IS NULL AND v.frozen_version_id IS NOT NULL
      ORDER BY v.due_at, v.id
  LOOP
    CONTINUE WHEN EXISTS (SELECT 1 FROM app.notifications AS n WHERE n.workspace_id = target.workspace_id
      AND n.kind = 'held_media' AND n.subject_id = target.id AND n.level = 'held');
    SELECT w.lateness_tolerance, coalesce(c.nickname, c.display_name) INTO tolerance, channel_name
      FROM app.workspaces AS w
      JOIN app.posts AS p ON p.workspace_id = w.id AND p.id = target.post_id
      JOIN app.channels AS c ON c.workspace_id = w.id AND c.id = target.channel_id
      WHERE w.id = target.workspace_id AND w.archived_at IS NULL AND p.deleted_at IS NULL
        AND p.status <> 'archived';
    CONTINUE WHEN NOT FOUND;

    CONTINUE WHEN clock_timestamp() > app.ledger_window_start(target.workspace_id, target.id, target.due_at,
        target.publish_now) + tolerance
      OR NOT app.variant_held(target.workspace_id, target.id, target.frozen_version_id);
    RETURN QUERY SELECT 'held_media'::text, target.workspace_id, target.id, 'held'::text, 0,
      jsonb_build_object('name', channel_name, 'post_id', target.post_id);
    listed := listed + 1;
    EXIT WHEN listed = p_limit;
  END LOOP;
  SET LOCAL enable_sort TO DEFAULT;

  ELSIF p_kind = 'drafts_day_30' THEN
  RETURN QUERY
    SELECT 'drafts_day_30'::text, d.workspace_id, d.post_id, '30d'::text, 0,
        jsonb_build_object('name', d.name, 'days', 30, 'post_id', d.post_id)
      FROM (SELECT DISTINCT ON (v.workspace_id, v.post_id) v.workspace_id, v.post_id, o.settled_at,
          coalesce(c.nickname, c.display_name) AS name
        FROM app.channels AS c

        CROSS JOIN LATERAL (SELECT s.workspace_id, s.variant_id, s.settled_at FROM app.operations AS s
          WHERE s.workspace_id = c.workspace_id AND s.channel_id = c.id AND s.state = 'cancelled' AND s.last_actor = 'S'
            AND s.settled_at >= greatest(c.reconnect_deadline, now() - interval '7 days')
          OFFSET 0) AS o
        CROSS JOIN LATERAL (SELECT x.workspace_id, x.post_id FROM app.post_variants AS x
          WHERE x.workspace_id = o.workspace_id AND x.id = o.variant_id OFFSET 0) AS v
        WHERE c.connection_state <> 'connected' AND c.reconnect_deadline <= now()
          AND EXISTS (SELECT 1 FROM app.notice_people(v.workspace_id, 'drafts_day_30', v.post_id))
          AND NOT EXISTS (SELECT 1 FROM app.notifications AS n WHERE n.workspace_id = v.workspace_id
            AND n.kind = 'drafts_day_30' AND n.subject_id = v.post_id AND n.level = '30d')
        ORDER BY v.workspace_id, v.post_id, o.settled_at) AS d
      ORDER BY d.settled_at, d.post_id LIMIT p_limit;

  ELSE
  RETURN QUERY
    SELECT 'feed_failing'::text, f.workspace_id, f.id, 's' || f.notice_streak, 0,
        jsonb_build_object('name', substring(f.url FROM '^https://([^/:?#]+)'))

      FROM (SELECT x.* FROM app.rss_feeds AS x
        WHERE (x.active AND x.failures >= 5)
          OR (NOT x.active AND x.pause_reason IN ('author_unavailable', 'channels_unavailable'))
        OFFSET 0) AS f
      JOIN app.workspaces AS w ON w.id = f.workspace_id
      WHERE w.archived_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM app.notifications AS n WHERE n.workspace_id = f.workspace_id
          AND n.kind = 'feed_failing' AND n.subject_id = f.id AND n.level = 's' || f.notice_streak)
      ORDER BY f.updated_at, f.id LIMIT p_limit;
  END IF;

  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$_$;

RESET ROLE;
