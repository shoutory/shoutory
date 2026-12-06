-- The marks and the stream skip a notification the member switched off in the app, and mark all read takes the rows
-- the list's snapshot could see: a row that commits after the list was read is left unread, whatever its time. A row
-- written before the transaction id was recorded (no `xid`) goes by the newest time the screen showed.
SET ROLE shoutory_definer;

DROP FUNCTION app.notification_mark_all_read(uuid, timestamptz);

CREATE OR REPLACE FUNCTION app.notification_mark_read(p_ws uuid, p_id uuid)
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
    WHERE mine.workspace_id = p_ws AND mine.user_id = caller AND mine.id = p_id AND mine.in_app
      AND n.workspace_id = p_ws AND n.user_id = caller AND n.kind = mine.kind AND n.subject_id = mine.subject_id
      AND n.created_at <= mine.created_at AND n.read_at IS NULL;
  changed := CASE WHEN FOUND THEN 1 ELSE 0 END;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN changed;
END
$$;

CREATE FUNCTION app.notification_mark_all_read(p_ws uuid, p_up_to timestamptz, p_snapshot pg_snapshot)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  changed integer;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL OR p_ws IS NULL OR p_up_to IS NULL
     OR p_snapshot IS NULL THEN
    RAISE EXCEPTION 'notification: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'notification_mark_read', true);
  IF NOT EXISTS (SELECT 1 FROM app.workspace_members AS m WHERE m.workspace_id = p_ws AND m.user_id = caller
      AND m.status = 'active') THEN
    RAISE EXCEPTION 'notification: refused' USING ERRCODE = '42501';
  END IF;
  WITH marked AS (
    UPDATE app.notifications AS n SET read_at = clock_timestamp()
      WHERE n.workspace_id = p_ws AND n.user_id = caller AND n.read_at IS NULL AND n.in_app
        AND CASE WHEN n.xid IS NULL THEN date_trunc('milliseconds', n.created_at) <= p_up_to
          ELSE pg_visible_in_snapshot(n.xid, p_snapshot) END
      RETURNING n.kind, n.subject_id)
  SELECT count(*)::integer INTO changed FROM (SELECT DISTINCT kind, subject_id FROM marked) AS items;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN changed;
END
$$;

CREATE OR REPLACE FUNCTION app.notification_events_after(p_ws uuid, after_xid xid8, after_id uuid, lim integer)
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
      WHERE n.workspace_id = p_ws AND n.user_id = caller AND n.xid IS NOT NULL AND n.in_app
        AND (n.xid, n.id) > (notification_events_after.after_xid, notification_events_after.after_id)
        AND n.xid < read_horizon
      ORDER BY n.xid, n.id LIMIT notification_events_after.lim;
  RETURN QUERY SELECT NULL::text, NULL::uuid, NULL::text, read_horizon::text;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

CREATE OR REPLACE FUNCTION app.notification_events_since(after_xid xid8, after_id uuid, lim integer)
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
      WHERE n.xid IS NOT NULL AND n.in_app
        AND (n.xid, n.id) > (notification_events_since.after_xid, notification_events_since.after_id)
        AND n.xid < read_horizon
      ORDER BY n.xid, n.id LIMIT notification_events_since.lim;
  RETURN QUERY SELECT NULL::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::timestamptz,
    read_horizon::text;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

REVOKE ALL ON FUNCTION app.notification_mark_read(uuid, uuid),
  app.notification_mark_all_read(uuid, timestamptz, pg_snapshot),
  app.notification_events_after(uuid, xid8, uuid, integer),
  app.notification_events_since(xid8, uuid, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.notification_mark_read(uuid, uuid),
  app.notification_mark_all_read(uuid, timestamptz, pg_snapshot),
  app.notification_events_after(uuid, xid8, uuid, integer),
  app.notification_events_since(xid8, uuid, integer) TO shoutory_app;
RESET ROLE;
