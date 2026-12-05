-- The notification centre's writers and readers. A notification of a request-side event is written by one definer from
-- its outbox row, once per person (the replayed row finds the unique key). The scan job keeps writing its notices through
-- notice_create, which now also stamps the transaction so the stream carries them. A person reads their own rows and
-- marks them read only through the two read-state definers; the stream reads through two definers of its own.

-- The scan job's key is now the partial index of file 0127. The table is small (90 days) and the drop is instant.
ALTER TABLE app.notifications DROP CONSTRAINT notifications_key;

GRANT UPDATE (read_at) ON app.notifications TO shoutory_definer;

CALL app.grant_purposes('notifications', 'SELECT', ARRAY['notification_fan_out', 'notification_mark_read',
  'notification_events_after', 'notification_events_since']);
CALL app.grant_purposes('notifications', 'INSERT', ARRAY['notification_fan_out']);
CALL app.grant_purposes('notifications', 'UPDATE', ARRAY['notification_mark_read']);

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['workspace_members', 'roles', 'posts', 'post_variants', 'operations', 'channels',
      'approval_requests', 'approval_decisions', 'post_versions'] LOOP
    CALL app.grant_purposes(t, 'SELECT', ARRAY['notification_fan_out']);
  END LOOP;
END
$$;
CALL app.grant_purposes('workspace_members', 'SELECT', ARRAY['notification_mark_read', 'notification_events_after']);

SET ROLE shoutory_definer;

-- A new notification wakes the stream readers, which read the table.
CREATE FUNCTION app.notifications_notify()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM pg_notify('shoutory_events', '');
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION app.notifications_notify() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.notifications_notify() TO shoutory_owner;

-- The table belongs to the migration owner, so its trigger is made under that role, which holds the right to run the
-- function only while it makes it.
RESET ROLE;
CREATE TRIGGER notifications_notify_trigger AFTER INSERT ON app.notifications
  FOR EACH STATEMENT EXECUTE FUNCTION app.notifications_notify();
SET ROLE shoutory_definer;
REVOKE EXECUTE ON FUNCTION app.notifications_notify() FROM shoutory_owner;

-- The scan job's notice, now also stamped with its transaction. The key is the partial index of file 0127.
CREATE OR REPLACE FUNCTION app.notice_create(
  workspace_id uuid, user_id uuid, kind text, subject_id uuid, level text, vars jsonb)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  made uuid;
  address text;
  language text;
  kept jsonb;
BEGIN
  PERFORM app.ledger_caller();
  PERFORM set_config('app.job_purpose', 'notice_create', true);
  IF notice_create.kind IS NULL OR notice_create.kind NOT IN ('token_expiry', 'reconnect_deadline', 'needs_human',
      'unverified', 'held_media', 'drafts_day_30', 'feed_failing')
     OR notice_create.level IS NULL OR char_length(notice_create.level) NOT BETWEEN 1 AND 16
     OR jsonb_typeof(notice_create.vars) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'notice_create: the kind, the level or the variables are not valid' USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM app.workspace_members AS m WHERE m.workspace_id = notice_create.workspace_id
      AND m.user_id = notice_create.user_id AND m.status = 'active') THEN
    RAISE EXCEPTION 'notice_create: refused' USING ERRCODE = '42501';
  END IF;
  SELECT coalesce(jsonb_object_agg(e.key, CASE WHEN jsonb_typeof(e.value) = 'string'
      THEN to_jsonb(left(e.value #>> '{}', 128)) ELSE e.value END), '{}') INTO kept
    FROM jsonb_each(notice_create.vars) AS e
    WHERE e.key IN ('name', 'days') AND jsonb_typeof(e.value) IN ('string', 'number');
  INSERT INTO app.notifications (workspace_id, user_id, kind, subject_id, level, vars, xid)
    VALUES (notice_create.workspace_id, notice_create.user_id, notice_create.kind, notice_create.subject_id,
      notice_create.level, kept, pg_current_xact_id())
    ON CONFLICT DO NOTHING
    RETURNING id INTO made;
  IF made IS NULL THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN false;
  END IF;
  SELECT u.email, coalesce(p.locale, 'en') INTO address, language FROM auth."user" AS u
    LEFT JOIN app.user_profiles AS p ON p.user_id = u.id WHERE u.id = notice_create.user_id;
  INSERT INTO app.email_outbox (id, workspace_id, recipient, template, locale, vars)
    VALUES (uuidv7(), notice_create.workspace_id, address, notice_create.kind, language,
      kept || jsonb_build_object('level', notice_create.level));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN true;
END
$$;

-- The notification an outbox row gives, once for each person it is for. Every id of the payload is looked up inside
-- the workspace of the row, and the people come from the database, never from the payload: an author who is a user and
-- an active member, the candidates of the step a request waits at, or the Owners and Admins. A request that has closed
-- or left its step, an object the workspace does not hold and a type that notifies nobody write nothing, and none of
-- them raises, so the relay never retries them. The answer is the number of rows written.
CREATE FUNCTION app.notification_fan_out(p_type text, p_outbox_id uuid, p_ws uuid, p_payload jsonb)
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
  INSERT INTO app.notifications (workspace_id, user_id, kind, subject_id, level, vars, source_outbox_id, xid)
    SELECT p_ws, w, made_kind, subject, made_level, made_vars, p_outbox_id, pg_current_xact_id()
      FROM unnest(recipients) AS w
      WHERE EXISTS (SELECT 1 FROM app.workspace_members AS m WHERE m.workspace_id = p_ws AND m.user_id = w
        AND m.status = 'active')
    ON CONFLICT (workspace_id, user_id, source_outbox_id) WHERE source_outbox_id IS NOT NULL DO NOTHING;
  GET DIAGNOSTICS written = ROW_COUNT;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN written;
END
$$;

-- A user who is an active member of the workspace marks their own notification read, with every other level of the same
-- item. The answer is the number of items it changed: 0 for an id that is not theirs, not here or already read, so
-- nothing says whether it exists.
CREATE FUNCTION app.notification_mark_read(p_ws uuid, p_id uuid)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  changed integer;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL OR p_ws IS NULL OR p_id IS NULL THEN
    RAISE EXCEPTION 'notification: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'notification_mark_read', true);
  IF NOT EXISTS (SELECT 1 FROM app.workspace_members AS m WHERE m.workspace_id = p_ws AND m.user_id = caller
      AND m.status = 'active') THEN
    RAISE EXCEPTION 'notification: refused' USING ERRCODE = '42501';
  END IF;
  UPDATE app.notifications AS n SET read_at = clock_timestamp()
    FROM app.notifications AS mine
    WHERE mine.workspace_id = p_ws AND mine.user_id = caller AND mine.id = p_id
      AND n.workspace_id = p_ws AND n.user_id = caller AND n.kind = mine.kind AND n.subject_id = mine.subject_id
      AND n.created_at <= mine.created_at AND n.read_at IS NULL;
  changed := CASE WHEN FOUND THEN 1 ELSE 0 END;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN changed;
END
$$;

-- The same for the unread items of the caller in the workspace that were there at the newest time the screen showed
-- (a JSON time keeps milliseconds, so the rows are compared at that precision); one that came after it stays unread.
-- The answer is the number of items.
CREATE FUNCTION app.notification_mark_all_read(p_ws uuid, p_up_to timestamptz)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  changed integer;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL OR p_ws IS NULL OR p_up_to IS NULL THEN
    RAISE EXCEPTION 'notification: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'notification_mark_read', true);
  IF NOT EXISTS (SELECT 1 FROM app.workspace_members AS m WHERE m.workspace_id = p_ws AND m.user_id = caller
      AND m.status = 'active') THEN
    RAISE EXCEPTION 'notification: refused' USING ERRCODE = '42501';
  END IF;
  WITH marked AS (
    UPDATE app.notifications AS n SET read_at = clock_timestamp()
      WHERE n.workspace_id = p_ws AND n.user_id = caller AND n.read_at IS NULL
        AND date_trunc('milliseconds', n.created_at) <= p_up_to
      RETURNING n.kind, n.subject_id)
  SELECT count(*)::integer INTO changed FROM (SELECT DISTINCT kind, subject_id FROM marked) AS items;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN changed;
END
$$;

-- The caller's notifications after a cursor in one workspace, for the stream that reconnects. Only rows below the
-- visibility horizon are read, so a transaction that commits late with a lower id is never skipped; the answer ends
-- with one row that has no id and carries the horizon. Ids and kinds only: never the variables.
CREATE FUNCTION app.notification_events_after(p_ws uuid, after_xid xid8, after_id uuid, lim integer)
RETURNS TABLE (xid text, id uuid, kind text, horizon text)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  read_horizon xid8 := pg_snapshot_xmin(pg_current_snapshot());
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL OR p_ws IS NULL
     OR NOT (p_ws = ANY (app.ws_ids())) THEN
    RAISE EXCEPTION 'notification: refused' USING ERRCODE = '42501';
  END IF;
  IF lim IS NULL OR lim NOT BETWEEN 1 AND 500 OR after_xid IS NULL OR after_id IS NULL THEN
    RAISE EXCEPTION 'notification: the limit is 1 to 500 and the cursor is whole' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'notification_events_after', true);
  IF NOT EXISTS (SELECT 1 FROM app.workspace_members AS m WHERE m.workspace_id = p_ws AND m.user_id = caller
      AND m.status = 'active') THEN
    RAISE EXCEPTION 'notification: refused' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT n.xid::text, n.id, n.kind, NULL::text FROM app.notifications AS n
      WHERE n.workspace_id = p_ws AND n.user_id = caller AND n.xid IS NOT NULL
        AND (n.xid, n.id) > (notification_events_after.after_xid, notification_events_after.after_id)
        AND n.xid < read_horizon
      ORDER BY n.xid, n.id LIMIT notification_events_after.lim;
  RETURN QUERY SELECT NULL::text, NULL::uuid, NULL::text, read_horizon::text;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- The same of every person and workspace, for the one reader of a process, which holds the system purpose of the calendar.
CREATE FUNCTION app.notification_events_since(after_xid xid8, after_id uuid, lim integer)
RETURNS TABLE (xid text, id uuid, workspace_id uuid, user_id uuid, kind text, created_at timestamptz, horizon text)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  read_horizon xid8 := pg_snapshot_xmin(pg_current_snapshot());
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'calendar_events' THEN
    RAISE EXCEPTION 'notification: refused' USING ERRCODE = '42501';
  END IF;
  IF lim IS NULL OR lim NOT BETWEEN 1 AND 500 OR after_xid IS NULL OR after_id IS NULL THEN
    RAISE EXCEPTION 'notification: the limit is 1 to 500 and the cursor is whole' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'notification_events_since', true);
  RETURN QUERY
    SELECT n.xid::text, n.id, n.workspace_id, n.user_id, n.kind, n.created_at, NULL::text
      FROM app.notifications AS n
      WHERE n.xid IS NOT NULL AND (n.xid, n.id) > (notification_events_since.after_xid, notification_events_since.after_id)
        AND n.xid < read_horizon
      ORDER BY n.xid, n.id LIMIT notification_events_since.lim;
  RETURN QUERY SELECT NULL::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::timestamptz,
    read_horizon::text;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

REVOKE ALL ON FUNCTION app.notice_create(uuid, uuid, text, uuid, text, jsonb),
  app.notification_fan_out(text, uuid, uuid, jsonb), app.notification_events_since(xid8, uuid, integer),
  app.notification_mark_read(uuid, uuid), app.notification_mark_all_read(uuid, timestamptz),
  app.notification_events_after(uuid, xid8, uuid, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.notice_create(uuid, uuid, text, uuid, text, jsonb),
  app.notification_fan_out(text, uuid, uuid, jsonb) TO shoutory_worker;
-- The stream's reader runs on the application pool, as the calendar's does.
GRANT EXECUTE ON FUNCTION app.notification_mark_read(uuid, uuid), app.notification_mark_all_read(uuid, timestamptz),
  app.notification_events_after(uuid, xid8, uuid, integer), app.notification_events_since(xid8, uuid, integer)
  TO shoutory_app;

RESET ROLE;
