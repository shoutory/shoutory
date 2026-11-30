-- The calendar read: a view of the scheduled targets that runs as the caller, and two readers of the operation events in
-- the outbox. The view holds no definer and no policy of its own, so row security applies as the person asking. The readers
-- answer ids and states only; the replay reader serves one workspace the caller belongs to, and the live reader serves the
-- central stream reader, which fans out to the streams by workspace in memory.

-- The outbox belongs to the definer role, so the statements on it run as that role.
SET ROLE shoutory_definer;

-- An insert into the outbox wakes the readers. PostgreSQL delivers the notification only at commit, and a statement
-- trigger sends one for a statement that inserts many rows. The notification carries nothing: the reader reads the outbox.
CREATE FUNCTION app.outbox_notify()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM pg_notify('shoutory_events', '');
  RETURN NULL;
END
$$;
CREATE TRIGGER outbox_notify_trigger AFTER INSERT ON app.outbox
  FOR EACH STATEMENT EXECUTE FUNCTION app.outbox_notify();
REVOKE ALL ON FUNCTION app.outbox_notify() FROM PUBLIC;

-- Both indexes are plain builds on the partitioned parent. The outbox keeps about seven days of daily leaves and each new
-- leaf inherits them, so the build holds the write lock for a short while. A concurrent build is not supported on a
-- partitioned table, and the per-leaf form needs one file per leaf, which are not known here
-- (https://www.postgresql.org/docs/18/sql-createindex.html, accessed 2026-11-30).
-- shoutory:accepted-lock the outbox holds about seven days of leaves and a concurrent build is not supported on a partitioned table
CREATE INDEX outbox_replay_idx ON app.outbox (workspace_id, xid, id);
-- shoutory:accepted-lock the outbox holds about seven days of leaves and a concurrent build is not supported on a partitioned table
CREATE INDEX outbox_live_idx ON app.outbox (xid, id);
CREATE POLICY calendar_events_after_select ON app.outbox FOR SELECT TO shoutory_definer
  USING ((SELECT app.job_purpose()) = 'calendar_events_after');
CREATE POLICY calendar_events_since_select ON app.outbox FOR SELECT TO shoutory_definer
  USING ((SELECT app.job_purpose()) = 'calendar_events_since');
RESET ROLE;

-- The readers see the operations, the targets and the posts under their own purposes, and nothing else.
CALL app.grant_purposes('operations', 'SELECT', ARRAY['calendar_events_after', 'calendar_events_since']);
CALL app.grant_purposes('post_variants', 'SELECT', ARRAY['calendar_events_after', 'calendar_events_since']);
CALL app.grant_purposes('posts', 'SELECT', ARRAY['calendar_events_after', 'calendar_events_since']);

SET ROLE shoutory_definer;

-- The state of a target as the calendar shows it: the latest state of its first publish operation, else its schedule state
-- (which is `missed` for a target that never ran). Invoker SQL: the view and the readers both use it, as the caller.
CREATE FUNCTION app.calendar_state(p_ws uuid, p_variant uuid, p_schedule_state text)
RETURNS text
LANGUAGE sql STABLE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT coalesce((SELECT o.state FROM app.operations AS o
      WHERE o.workspace_id = p_ws AND o.variant_id = p_variant AND o.kind = 'publish' AND o.part_index = 0
      ORDER BY o.created_at DESC, o.id DESC LIMIT 1), p_schedule_state)
$$;

CREATE VIEW app.calendar_items_v WITH (security_invoker = true) AS
  SELECT s.workspace_id, s.id AS variant_id, s.post_id, s.channel_id, c.provider_id, s.due_at,
    to_char(s.local_due, 'YYYY-MM-DD"T"HH24:MI') AS local_due, s.due_tz,
    app.calendar_state(s.workspace_id, s.id, s.schedule_state) AS state,
    s.schedule_state, s.presence, s.published_at,
    CASE WHEN s.schedule_state = 'scheduled' AND app.media_held(s.workspace_id, s.frozen_version_id) THEN 'held_media'
      WHEN s.schedule_state = 'scheduled' AND EXISTS (SELECT 1 FROM app.queues AS q
        WHERE q.workspace_id = p.workspace_id AND q.id = p.queue_id AND q.paused_at IS NOT NULL)
        THEN 'held_queue_paused' END AS hold_reason,
    p.author_kind, p.author_id, p.campaign_id,
    (SELECT o.state FROM app.operations AS o WHERE o.workspace_id = s.workspace_id AND o.variant_id = s.id
      ORDER BY o.created_at DESC, o.id DESC LIMIT 1) AS operation_state,
    (SELECT o.effect FROM app.operations AS o WHERE o.workspace_id = s.workspace_id AND o.variant_id = s.id
      ORDER BY o.created_at DESC, o.id DESC LIMIT 1) AS operation_effect,
    (SELECT left(v.snapshot -> 'draft' -> 'variants' -> 0 ->> 'text', 140) FROM app.post_versions AS v
      WHERE v.workspace_id = p.workspace_id AND v.id = p.current_version_id) AS excerpt,
    coalesce((SELECT jsonb_agg(jsonb_build_object('id', l.id, 'name', l.name, 'colour', l.colour)
        ORDER BY lower(l.name), l.id)
      FROM app.post_labels AS j JOIN app.labels AS l ON l.workspace_id = j.workspace_id AND l.id = j.label_id
      WHERE j.workspace_id = s.workspace_id AND j.post_id = s.post_id), '[]'::jsonb) AS labels
  FROM app.post_variants AS s
    JOIN app.posts AS p ON p.workspace_id = s.workspace_id AND p.id = s.post_id
    JOIN app.channels AS c ON c.workspace_id = s.workspace_id AND c.id = s.channel_id
  WHERE s.due_at IS NOT NULL AND p.deleted_at IS NULL;

-- The operation events after a cursor, for one workspace the caller belongs to. The cursor is (xid, id), and only rows below
-- the visibility horizon are read, so a transaction that commits late with a lower id is never skipped. A cursor older than
-- the oldest row the whole outbox still holds is refused, because events may have been dropped since: leaves age out for
-- every workspace at once, and the floor of the whole outbox says nothing about another workspace. Every answer ends with
-- one row that has no id and carries the horizon the read used, so a reader whose page is short can move its cursor to it.
CREATE FUNCTION app.calendar_events_after(workspace_id uuid, after_xid xid8, after_id uuid, lim integer)
RETURNS TABLE (xid text, id uuid, type text, post_id uuid, variant_id uuid, state text, horizon text)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  read_horizon xid8 := pg_snapshot_xmin(pg_current_snapshot());
BEGIN
  IF app.principal_kind() NOT IN ('user', 'service')
      OR NOT (calendar_events_after.workspace_id = ANY (app.ws_ids())) THEN
    RAISE EXCEPTION 'calendar: refused' USING ERRCODE = '42501';
  END IF;
  IF lim IS NULL OR lim NOT BETWEEN 1 AND 500 OR after_xid IS NULL OR after_id IS NULL THEN
    RAISE EXCEPTION 'calendar: the limit is 1 to 500 and the cursor is whole' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'calendar_events_after', true);
  IF after_xid < (SELECT o.xid FROM app.outbox AS o ORDER BY o.xid LIMIT 1) THEN
    RAISE EXCEPTION 'calendar: cursor_expired' USING ERRCODE = 'SH410';
  END IF;
  RETURN QUERY
    SELECT o.xid::text, o.id, o.type, x.post_id, x.variant_id,
        app.calendar_state(x.workspace_id, x.variant_id, x.schedule_state), NULL::text
      FROM app.outbox AS o
      -- The lateral is fenced with OFFSET 0: the CASE match cannot be estimated, so a leaf with no statistics would
      -- otherwise be joined as a cross product.
      CROSS JOIN LATERAL (
        SELECT p.id AS post_id, v.id AS variant_id, v.workspace_id, v.schedule_state
          FROM app.operations AS op
          JOIN app.post_variants AS v ON v.workspace_id = op.workspace_id AND v.id = op.variant_id
          JOIN app.posts AS p ON p.workspace_id = v.workspace_id AND p.id = v.post_id AND p.deleted_at IS NULL
          WHERE op.workspace_id = o.workspace_id
            AND op.id = CASE WHEN o.payload ->> 'operation_id' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
              THEN (o.payload ->> 'operation_id')::uuid END
          OFFSET 0) AS x
      WHERE o.workspace_id = calendar_events_after.workspace_id AND o.type LIKE 'operation.%'
        AND (o.xid, o.id) > (calendar_events_after.after_xid, calendar_events_after.after_id)
        AND o.xid < read_horizon
      ORDER BY o.xid, o.id LIMIT calendar_events_after.lim;
  RETURN QUERY SELECT NULL::text, NULL::uuid, NULL::text, NULL::uuid, NULL::uuid, NULL::text, read_horizon::text;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- The same events of every workspace, for the one reader of a process, which holds the system purpose of the calendar.
CREATE FUNCTION app.calendar_events_since(after_xid xid8, after_id uuid, lim integer)
RETURNS TABLE (xid text, id uuid, workspace_id uuid, type text, post_id uuid, variant_id uuid, state text,
  created_at timestamptz, horizon text)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  read_horizon xid8 := pg_snapshot_xmin(pg_current_snapshot());
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'calendar_events' THEN
    RAISE EXCEPTION 'calendar: refused' USING ERRCODE = '42501';
  END IF;
  IF lim IS NULL OR lim NOT BETWEEN 1 AND 500 OR after_xid IS NULL OR after_id IS NULL THEN
    RAISE EXCEPTION 'calendar: the limit is 1 to 500 and the cursor is whole' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'calendar_events_since', true);
  RETURN QUERY
    SELECT o.xid::text, o.id, o.workspace_id, o.type, x.post_id, x.variant_id,
        app.calendar_state(x.workspace_id, x.variant_id, x.schedule_state), o.created_at, NULL::text
      FROM app.outbox AS o
      -- The lateral is fenced with OFFSET 0: the CASE match cannot be estimated, so a leaf with no statistics would
      -- otherwise be joined as a cross product.
      CROSS JOIN LATERAL (
        SELECT p.id AS post_id, v.id AS variant_id, v.workspace_id, v.schedule_state
          FROM app.operations AS op
          JOIN app.post_variants AS v ON v.workspace_id = op.workspace_id AND v.id = op.variant_id
          JOIN app.posts AS p ON p.workspace_id = v.workspace_id AND p.id = v.post_id AND p.deleted_at IS NULL
          WHERE op.workspace_id = o.workspace_id
            AND op.id = CASE WHEN o.payload ->> 'operation_id' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
              THEN (o.payload ->> 'operation_id')::uuid END
          OFFSET 0) AS x
      WHERE o.type LIKE 'operation.%'
        AND (o.xid, o.id) > (calendar_events_since.after_xid, calendar_events_since.after_id)
        AND o.xid < read_horizon
      ORDER BY o.xid, o.id LIMIT calendar_events_since.lim;
  RETURN QUERY SELECT NULL::text, NULL::uuid, NULL::uuid, NULL::text, NULL::uuid, NULL::uuid, NULL::text,
    NULL::timestamptz, read_horizon::text;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

REVOKE ALL ON FUNCTION app.calendar_state(uuid, uuid, text), app.calendar_events_after(uuid, xid8, uuid, integer),
  app.calendar_events_since(xid8, uuid, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.calendar_state(uuid, uuid, text) TO shoutory_app, shoutory_worker;
GRANT EXECUTE ON FUNCTION app.calendar_events_after(uuid, xid8, uuid, integer),
  app.calendar_events_since(xid8, uuid, integer) TO shoutory_app;
GRANT SELECT ON app.calendar_items_v TO shoutory_app;
RESET ROLE;
