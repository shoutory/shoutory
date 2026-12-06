-- The fan-out and the scan notice now follow the member's preferences and the chat targets. Both write, in this order and
-- in their own transaction with no call out: a delivery for every target that receives the event's group (whoever the
-- members told are, and even when none is), then the bell row of each person with `in_app` as their switch says, and
-- the mail only for a new row whose person has the mail switch on. A replay writes nothing twice.
CALL app.grant_purposes('email_outbox', 'INSERT', ARRAY['notification_fan_out']);
-- An insert that names a conflict key is also checked against the policy that reads the table.
CALL app.grant_purposes('notification_deliveries', 'SELECT', ARRAY['notification_fan_out', 'notice_create']);
CALL app.grant_purposes('user_profiles', 'SELECT', ARRAY['notification_fan_out']);

SET ROLE shoutory_definer;

-- True when the notice is new. Only a new notice writes the mail row, in the same transaction, so a crash neither
-- loses a mail nor sends one twice.
CREATE OR REPLACE FUNCTION app.notice_create(
  workspace_id uuid, user_id uuid, kind text, subject_id uuid, level text, vars jsonb)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  prior text := current_setting('app.job_purpose', true);
  made uuid;
  address text;
  language text;
  kept jsonb;
  grouped record;
  member uuid;
  in_app boolean;
  mail boolean;
BEGIN
  PERFORM app.ledger_caller();
  PERFORM set_config('app.job_purpose', 'notice_create', true);
  IF notice_create.kind IS NULL OR notice_create.kind NOT IN ('token_expiry', 'reconnect_deadline', 'needs_human',
      'unverified', 'held_media', 'drafts_day_30', 'feed_failing', 'target_failing')
     OR notice_create.level IS NULL OR char_length(notice_create.level) NOT BETWEEN 1 AND 16
     OR jsonb_typeof(notice_create.vars) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'notice_create: the kind, the level or the variables are not valid' USING ERRCODE = '22023';
  END IF;
  SELECT m.id INTO member FROM app.workspace_members AS m WHERE m.workspace_id = notice_create.workspace_id
    AND m.user_id = notice_create.user_id AND m.status = 'active';
  IF member IS NULL THEN
    RAISE EXCEPTION 'notice_create: refused' USING ERRCODE = '42501';
  END IF;
  SELECT coalesce(jsonb_object_agg(e.key, CASE WHEN jsonb_typeof(e.value) = 'string'
      THEN to_jsonb(left(e.value #>> '{}', 128)) ELSE e.value END), '{}') INTO kept
    FROM jsonb_each(notice_create.vars) AS e
    WHERE e.key IN ('name', 'days') AND jsonb_typeof(e.value) IN ('string', 'number');
  SELECT g.event_group, g.default_in_app, g.default_email INTO grouped FROM app.notification_kind_groups AS g
    WHERE g.kind = notice_create.kind;
  -- A failing target is told to the Admins and never to the chat targets, which would only repeat it.
  IF notice_create.kind <> 'target_failing' THEN
    INSERT INTO app.notification_deliveries (workspace_id, target_id, kind, subject_id, level)
      SELECT notice_create.workspace_id, t.id, notice_create.kind, notice_create.subject_id, notice_create.level
        FROM app.notification_targets AS t
        WHERE t.workspace_id = notice_create.workspace_id AND grouped.event_group = ANY (t.event_groups)
      ON CONFLICT (workspace_id, target_id, kind, subject_id, level) WHERE source_outbox_id IS NULL DO NOTHING;
  END IF;
  in_app := coalesce((SELECT p.enabled FROM app.notification_preferences AS p
    WHERE p.workspace_id = notice_create.workspace_id AND p.member_id = member
      AND p.event_type = grouped.event_group AND p.channel = 'in_app'), grouped.default_in_app);
  mail := coalesce((SELECT p.enabled FROM app.notification_preferences AS p
    WHERE p.workspace_id = notice_create.workspace_id AND p.member_id = member
      AND p.event_type = grouped.event_group AND p.channel = 'email'), grouped.default_email);
  INSERT INTO app.notifications (workspace_id, user_id, kind, subject_id, level, vars, xid, in_app)
    VALUES (notice_create.workspace_id, notice_create.user_id, notice_create.kind, notice_create.subject_id,
      notice_create.level, kept, pg_current_xact_id(), in_app)
    ON CONFLICT DO NOTHING
    RETURNING id INTO made;
  IF made IS NULL THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN false;
  END IF;
  IF mail THEN
    SELECT u.email, coalesce(p.locale, 'en') INTO address, language FROM auth."user" AS u
      LEFT JOIN app.user_profiles AS p ON p.user_id = u.id WHERE u.id = notice_create.user_id;
    INSERT INTO app.email_outbox (id, workspace_id, recipient, template, locale, vars)
      VALUES (uuidv7(), notice_create.workspace_id, address, notice_create.kind, language,
        kept || jsonb_build_object('level', notice_create.level));
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN true;
END
$$;

-- The notification an outbox row gives, once for each person it is for, and the delivery it gives each chat target
-- that receives its group. Every id of the payload is looked up inside the workspace of the row, and the people come
-- from the database, never from the payload: an author who is a user and an active member, the candidates of the step
-- a request waits at, or the Owners and Admins. A request that has closed or left its step, an object the workspace
-- does not hold and a type that notifies nobody write nothing, and none of them raises, so the relay never retries
-- them. The answer is the number of bell rows written.
CREATE OR REPLACE FUNCTION app.notification_fan_out(p_type text, p_outbox_id uuid, p_ws uuid, p_payload jsonb)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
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
  req record;
  op record;
  post uuid;
  author uuid;
  creator uuid;
  step jsonb;
  channel_name text;
  to_author boolean := true;
  to_admins boolean := false;
  to_candidates boolean := false;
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
       'approval.no_eligible_approver', 'operation.failed', 'operation.late_evidence', 'operation.missed') THEN
    RAISE EXCEPTION 'notification_fan_out: the type, the row or the payload is not valid' USING ERRCODE = '22023';
  END IF;
  IF p_type LIKE 'operation.%' THEN
    SELECT o.id, o.variant_id, v.post_id, left(o.reason_code, 64) AS reason_code, c.display_name INTO op
      FROM app.operations AS o
      JOIN app.post_variants AS v ON v.workspace_id = o.workspace_id AND v.id = o.variant_id
      LEFT JOIN app.channels AS c ON c.workspace_id = o.workspace_id AND c.id = o.channel_id
      WHERE o.workspace_id = p_ws AND o.id = operation_id;
    IF FOUND THEN
      subject := op.id;
      post := op.post_id;
      made_kind := 'operation_' || substr(p_type, 11);
      made_level := substr(p_type, 11);
      channel_name := left(op.display_name, 128);
      made_vars := jsonb_strip_nulls(jsonb_build_object('post_id', post, 'variant_id', op.variant_id,
        'name', channel_name, 'reason', CASE WHEN op.reason_code ~ code THEN op.reason_code END));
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
    SELECT x.id, x.post_id, x.version_id, x.state, x.current_step, x.cycle, x.step_plan INTO req
      FROM app.approval_requests AS x WHERE x.workspace_id = p_ws AND x.id = request_id;
    IF FOUND THEN
      subject := req.id;
      post := req.post_id;
      made_vars := jsonb_build_object('post_id', post, 'request_id', req.id);
      SELECT f.created_by INTO creator FROM app.post_versions AS f WHERE f.workspace_id = p_ws AND f.id = req.version_id;
      IF p_type = 'approval.requested'
         OR (p_type = 'approval.decided' AND p_payload ->> 'outcome' = 'recorded') THEN
        to_author := false;
        to_candidates := req.state = 'open';
        made_kind := CASE p_type WHEN 'approval.requested' THEN 'approval_requested' ELSE 'approval_progress' END;
        made_level := CASE p_type WHEN 'approval.requested' THEN 'requested' ELSE 'recorded' END;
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
  INSERT INTO app.notification_deliveries (workspace_id, target_id, source_outbox_id, kind, subject_id, level)
    SELECT p_ws, t.id, p_outbox_id, made_kind, subject, made_level FROM app.notification_targets AS t
      WHERE t.workspace_id = p_ws AND grouped.event_group = ANY (t.event_groups)
    ON CONFLICT (workspace_id, target_id, source_outbox_id) WHERE source_outbox_id IS NOT NULL DO NOTHING;
  SELECT p.author_id INTO author FROM app.posts AS p
    WHERE p.workspace_id = p_ws AND p.id = post AND p.author_kind = 'user';
  IF to_author AND author IS NOT NULL AND (p_type <> 'approval.withdrawn' OR actor_id IS DISTINCT FROM author) THEN
    recipients := ARRAY[author];
  ELSIF to_admins THEN
    recipients := ARRAY(SELECT m.user_id FROM app.workspace_members AS m JOIN app.roles AS r ON r.id = m.role_id
      WHERE m.workspace_id = p_ws AND m.status = 'active' AND r.workspace_id IS NULL AND r.key IN ('owner', 'admin'));
  ELSIF to_candidates THEN
    SELECT e INTO step FROM jsonb_array_elements(req.step_plan) AS e WHERE (e ->> 'step_no')::integer = req.current_step;
    recipients := ARRAY(SELECT c FROM unnest(CASE WHEN step IS NULL THEN '{}'::uuid[]
        ELSE app.approval_step_candidates(p_ws, step) END) AS c
      WHERE c IS DISTINCT FROM author AND c IS DISTINCT FROM creator
        AND NOT EXISTS (SELECT 1 FROM app.approval_decisions AS d WHERE d.workspace_id = p_ws
          AND d.request_id = req.id AND d.step_no = req.current_step AND d.cycle = req.cycle
          AND d.decider_kind = 'member' AND d.decider_id = c
          AND d.decision IN ('approve', 'request_changes', 'reject')));
  END IF;
  WITH made AS (
    INSERT INTO app.notifications (workspace_id, user_id, kind, subject_id, level, vars, source_outbox_id, xid, in_app)
      SELECT p_ws, w.user_id, made_kind, subject, made_level, made_vars, p_outbox_id, pg_current_xact_id(),
          coalesce((SELECT q.enabled FROM app.notification_preferences AS q WHERE q.workspace_id = p_ws
            AND q.member_id = w.id AND q.event_type = grouped.event_group AND q.channel = 'in_app'),
            grouped.default_in_app)
        FROM app.workspace_members AS w
        WHERE w.workspace_id = p_ws AND w.user_id = ANY (recipients) AND w.status = 'active'
      ON CONFLICT (workspace_id, user_id, source_outbox_id) WHERE source_outbox_id IS NOT NULL DO NOTHING
      RETURNING user_id)
  SELECT coalesce(array_agg(made.user_id), '{}') INTO fresh FROM made;
  written := coalesce(array_length(fresh, 1), 0);
  INSERT INTO app.email_outbox (id, workspace_id, recipient, template, locale, vars)
    SELECT uuidv7(), p_ws, u.email, made_kind, coalesce(p.locale, 'en'),
        jsonb_strip_nulls(jsonb_build_object('level', made_level, 'name', channel_name))
      FROM unnest(fresh) AS f
      JOIN auth."user" AS u ON u.id = f
      JOIN app.workspace_members AS w ON w.workspace_id = p_ws AND w.user_id = f
      LEFT JOIN app.user_profiles AS p ON p.user_id = u.id
      WHERE coalesce((SELECT q.enabled FROM app.notification_preferences AS q WHERE q.workspace_id = p_ws
        AND q.member_id = w.id AND q.event_type = grouped.event_group AND q.channel = 'email'), grouped.default_email);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN written;
END
$$;

REVOKE ALL ON FUNCTION app.notice_create(uuid, uuid, text, uuid, text, jsonb),
  app.notification_fan_out(text, uuid, uuid, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.notice_create(uuid, uuid, text, uuid, text, jsonb),
  app.notification_fan_out(text, uuid, uuid, jsonb) TO shoutory_worker;
RESET ROLE;
