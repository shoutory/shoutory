-- The notice of a refused AI key: its kind and its group, what turns an event into it, and the two functions that
-- name the groups a member may switch.

ALTER TABLE app.notification_kind_groups DROP CONSTRAINT notification_kind_groups_event_group_check;
ALTER TABLE app.notification_kind_groups ADD CONSTRAINT notification_kind_groups_event_group_check CHECK ((event_group IN ('approval_requests', 'approval_results', 'published', 'post_failed', 'post_missed', 'post_held', 'needs_check', 'channel_access', 'feed_stopped', 'webhooks', 'ai_key'))) NOT VALID;
ALTER TABLE app.notification_preferences DROP CONSTRAINT notification_preferences_event_type_check;
ALTER TABLE app.notification_preferences ADD CONSTRAINT notification_preferences_event_type_check CHECK ((event_type IN ('approval_requests', 'approval_results', 'published', 'post_failed', 'post_missed', 'post_held', 'needs_check', 'channel_access', 'feed_stopped', 'webhooks', 'ai_key', 'digest_schedule'))) NOT VALID;
ALTER TABLE app.notification_targets DROP CONSTRAINT notification_targets_event_groups_check;
ALTER TABLE app.notification_targets ADD CONSTRAINT notification_targets_event_groups_check CHECK ((event_groups <@ ARRAY['approval_requests'::text, 'approval_results'::text, 'post_failed'::text, 'post_missed'::text, 'post_held'::text, 'needs_check'::text, 'channel_access'::text, 'feed_stopped'::text, 'webhooks'::text, 'ai_key'::text])) NOT VALID;
ALTER TABLE app.notifications DROP CONSTRAINT notifications_kind_check;
ALTER TABLE app.notifications ADD CONSTRAINT notifications_kind_check CHECK ((kind = ANY (ARRAY['token_expiry'::text, 'reconnect_deadline'::text, 'needs_human'::text, 'unverified'::text, 'held_media'::text, 'drafts_day_30'::text, 'feed_failing'::text, 'approval_requested'::text, 'agent_budget_request'::text, 'approval_progress'::text, 'approval_approved'::text, 'approval_rejected'::text, 'approval_changes_requested'::text, 'approval_undone'::text, 'approval_blocked'::text, 'approval_grant_revoked'::text, 'approval_invalidated'::text, 'approval_manifest_changed'::text, 'approval_withdrawn'::text, 'approval_no_approver'::text, 'operation_failed'::text, 'operation_late_evidence'::text, 'operation_missed'::text, 'target_failing'::text, 'webhook_disabled'::text, 'client_hold'::text, 'channel_at_risk'::text, 'post_published'::text, 'approval_reminder'::text, 'ai_key_failing'::text]))) NOT VALID;

ALTER TABLE ONLY app.notification_kind_groups NO FORCE ROW LEVEL SECURITY;

INSERT INTO app.notification_kind_groups (kind, event_group, default_in_app, default_email, default_digest) VALUES ('ai_key_failing', 'ai_key', true, true, false);

ALTER TABLE ONLY app.notification_kind_groups FORCE ROW LEVEL SECURITY;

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
  to_owners boolean := false; -- everyone holding the admin codes, an organization admin included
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
      -- A key replaced since the refusal is another key, which no provider has refused.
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
    -- A send that failed beside a published send of the same part failed nobody: the post is out.
    IF FOUND AND NOT (p_type = 'operation.failed' AND EXISTS (SELECT 1 FROM app.operations AS mine
        JOIN app.operations AS other ON other.workspace_id = mine.workspace_id AND other.variant_id = mine.variant_id
          AND other.part_index = mine.part_index AND other.kind = 'publish' AND other.id <> mine.id
          AND other.state = 'published'
        WHERE mine.workspace_id = p_ws AND mine.id = op.id AND mine.kind = 'publish')) THEN
      subject := op.id;
      post := op.post_id;
      -- A failed edit or delete is told as any failed operation is.
      made_level := CASE WHEN p_type LIKE 'post.%' THEN 'failed' ELSE substr(p_type, 11) END;
      made_kind := 'operation_' || made_level;
      channel_name := left(op.display_name, 128);
      made_vars := jsonb_strip_nulls(jsonb_build_object('post_id', post, 'variant_id', op.variant_id,
        'name', channel_name, 'reason', CASE WHEN op.reason_code ~ code THEN op.reason_code END,
        -- A failed edit or delete leaves the post on the channel, so it is told in other words than a send.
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
  -- The events one change wrote for the channels of a post name one source, so the unique keys keep one notice.
  IF p_type = 'approval.grant_revoked' AND p_payload ? 'changed_at' THEN
    source := md5(p_ws::text || post::text || (p_payload ->> 'changed_at'))::uuid;
  END IF;
  INSERT INTO app.notification_deliveries (workspace_id, target_id, source_outbox_id, kind, subject_id, level)
    SELECT p_ws, t.id, source, made_kind, subject, made_level FROM app.notification_targets AS t
      WHERE t.workspace_id = p_ws AND grouped.event_group = ANY (t.event_groups) AND t.off_since IS NULL
    ON CONFLICT (workspace_id, target_id, source_outbox_id) WHERE source_outbox_id IS NOT NULL DO NOTHING;
  -- A post is its author's, or the person's an agent wrote it for.
  SELECT app.acting_user(CASE WHEN p.author_kind = 'service' THEN p.origin_principal ELSE p.author_id END)
    INTO author FROM app.posts AS p WHERE p.workspace_id = p_ws AND p.id = post;
  -- A held post nobody is there to answer for is told to the admins.
  IF p_type IN ('approval.admission_blocked', 'post.held_by_client') THEN
    to_admins := app.user_suspended(author) OR NOT EXISTS (SELECT 1 FROM app.workspace_members AS m
      WHERE m.workspace_id = p_ws AND m.user_id = author AND m.status = 'active');
    to_author := NOT to_admins;
  END IF;
  -- For a waiting edit, a person and their agents are one: what their agent ended, they ended.
  IF p_type = 'approval.withdrawn' THEN
    IF req.kind = 'edit' THEN
      actor_id := app.acting_user(actor_id);
    END IF;
  END IF;
  IF to_author AND author IS NOT NULL AND (p_type <> 'approval.withdrawn' OR actor_id IS DISTINCT FROM author) THEN
    recipients := ARRAY[author];
  END IF;
  -- A withdrawn edit is also told to the person who asked for it, unless they or their agent ended it.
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
  -- Whoever wrote the post, or stands behind the agent that did, is told too that it will not go out.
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

CREATE OR REPLACE FUNCTION app.notification_preference_set(p_ws uuid, p_group text, p_channel text, p_enabled boolean) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  member uuid;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL OR p_ws IS NULL THEN
    RAISE EXCEPTION 'notification_preference: refused' USING ERRCODE = '42501';
  END IF;
  IF p_group IS NULL OR p_group NOT IN ('approval_requests', 'approval_results', 'published', 'post_failed',
       'post_missed', 'post_held', 'needs_check', 'channel_access', 'feed_stopped', 'webhooks', 'ai_key')
     OR p_channel IS NULL OR p_channel NOT IN ('in_app', 'email', 'digest') OR p_enabled IS NULL THEN
    RAISE EXCEPTION 'notification_preference: the group, the channel or the switch is not valid'
      USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'notification_preference_set', true);
  SELECT m.id INTO member FROM app.workspace_members AS m
    WHERE m.workspace_id = p_ws AND m.user_id = caller AND m.status = 'active';
  IF member IS NULL THEN
    RAISE EXCEPTION 'notification_preference: refused' USING ERRCODE = '42501';
  END IF;
  INSERT INTO app.notification_preferences (workspace_id, member_id, event_type, channel, enabled)
    VALUES (p_ws, member, p_group, p_channel, p_enabled)
    ON CONFLICT (workspace_id, member_id, event_type, channel)
    DO UPDATE SET enabled = excluded.enabled, updated_at = clock_timestamp();
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN p_enabled;
END
$$;

CREATE OR REPLACE FUNCTION app.notification_preferences_read(p_ws uuid) RETURNS TABLE(event_group text, in_app boolean, email boolean, digest boolean, default_in_app boolean, default_email boolean, default_digest boolean)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  member uuid;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL OR p_ws IS NULL THEN
    RAISE EXCEPTION 'notification_preference: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'notification_preferences_read', true);
  SELECT m.id INTO member FROM app.workspace_members AS m
    WHERE m.workspace_id = p_ws AND m.user_id = caller AND m.status = 'active';
  IF member IS NULL THEN
    RAISE EXCEPTION 'notification_preference: refused' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT g.event_group,
        coalesce((SELECT p.enabled FROM app.notification_preferences AS p WHERE p.workspace_id = p_ws
          AND p.member_id = member AND p.event_type = g.event_group AND p.channel = 'in_app'), g.d_in_app),
        coalesce((SELECT p.enabled FROM app.notification_preferences AS p WHERE p.workspace_id = p_ws
          AND p.member_id = member AND p.event_type = g.event_group AND p.channel = 'email'), g.d_email),
        coalesce((SELECT p.enabled FROM app.notification_preferences AS p WHERE p.workspace_id = p_ws
          AND p.member_id = member AND p.event_type = g.event_group AND p.channel = 'digest'), g.d_digest),
        g.d_in_app, g.d_email, g.d_digest
      FROM (SELECT k.event_group, bool_and(k.default_in_app) AS d_in_app, bool_and(k.default_email) AS d_email,
          bool_and(k.default_digest) AS d_digest FROM app.notification_kind_groups AS k GROUP BY k.event_group) AS g
      ORDER BY array_position(ARRAY['approval_requests', 'approval_results', 'published', 'post_failed', 'post_missed',
        'post_held','needs_check', 'channel_access', 'feed_stopped', 'webhooks', 'ai_key'], g.event_group);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

RESET ROLE;

INSERT INTO app.definer_purposes (table_name, command, purpose, check_allowed) VALUES
  ('ai_credentials', 'select', 'notification_fan_out', false),
  ('ai_key_notices', 'select', 'notification_fan_out', false);

CALL app.rebuild_definer_policies('ai_credentials');
CALL app.rebuild_definer_policies('ai_key_notices');
