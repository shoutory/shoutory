-- shoutory:baseline
-- posts, versions, variants, labels, campaigns, import, feeds, evergreen, queues, recurrence and saved text

SET LOCAL check_function_bodies = false;

SET ROLE shoutory_definer;
CREATE FUNCTION app.allocate_queue_slot(workspace_id uuid, queue_id uuid, post_id uuid, mode text, candidates timestamp with time zone[], lead_seconds integer, expected_version uuid, variant_ids uuid[] DEFAULT NULL::uuid[], local_due timestamp without time zone DEFAULT NULL::timestamp without time zone, due_tz text DEFAULT NULL::text, due_disambiguation text DEFAULT NULL::text, ask boolean DEFAULT false) RETURNS TABLE(slot_at timestamp with time zone, picked uuid[], outcome text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  moment constant timestamptz := clock_timestamp();
  zone text;
  held_queue uuid;
  held_slot timestamptz;
  shared boolean;
  moving uuid[];
  chosen timestamptz;
BEGIN
  PERFORM set_config('app.job_purpose', 'allocate_queue_slot', true);
  PERFORM app.media_caller(allocate_queue_slot.workspace_id, 3, false);
  PERFORM app.agent_policy_hold(allocate_queue_slot.workspace_id);
  IF allocate_queue_slot.mode IS DISTINCT FROM 'slot' AND allocate_queue_slot.mode IS DISTINCT FROM 'date'
      OR allocate_queue_slot.lead_seconds IS NULL OR allocate_queue_slot.lead_seconds NOT BETWEEN 0 AND 86400
      OR allocate_queue_slot.candidates IS NULL OR cardinality(allocate_queue_slot.candidates) NOT BETWEEN 1 AND 100
      OR EXISTS (SELECT 1 FROM unnest(allocate_queue_slot.candidates) AS c WHERE c IS NULL)
      OR EXISTS (SELECT 1 FROM unnest(allocate_queue_slot.candidates) WITH ORDINALITY AS a (moment, n)
        JOIN unnest(allocate_queue_slot.candidates) WITH ORDINALITY AS b (moment, n) ON b.n = a.n + 1
        WHERE b.moment <= a.moment)
      OR (allocate_queue_slot.mode = 'slot'
        AND allocate_queue_slot.candidates[cardinality(allocate_queue_slot.candidates)] > moment + interval '60 days')
      OR (allocate_queue_slot.mode = 'date' AND (cardinality(allocate_queue_slot.candidates) <> 1
        OR allocate_queue_slot.local_due IS NULL OR char_length(coalesce(allocate_queue_slot.due_tz, '')) NOT BETWEEN 1 AND 64)) THEN
    RAISE EXCEPTION 'queue: the candidates or the lead are out of bounds' USING ERRCODE = '22023';
  END IF;
  SELECT q.tz INTO zone FROM app.queues AS q
    WHERE q.workspace_id = allocate_queue_slot.workspace_id AND q.id = allocate_queue_slot.queue_id FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'queue: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM app.approval_lock_open(allocate_queue_slot.workspace_id, allocate_queue_slot.post_id);
  PERFORM 1 FROM app.posts AS p
    WHERE p.workspace_id = allocate_queue_slot.workspace_id AND p.id = allocate_queue_slot.post_id AND p.deleted_at IS NULL
    FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'queue: refused' USING ERRCODE = '42501';
  END IF;
  IF EXISTS (SELECT 1 FROM app.post_variants AS v
      WHERE v.workspace_id = allocate_queue_slot.workspace_id AND v.post_id = allocate_queue_slot.post_id
        AND (allocate_queue_slot.variant_ids IS NULL OR v.id = ANY (allocate_queue_slot.variant_ids))
        AND NOT EXISTS (SELECT 1 FROM app.queue_channels AS qc WHERE qc.workspace_id = v.workspace_id
          AND qc.queue_id = allocate_queue_slot.queue_id AND qc.channel_id = v.channel_id)) THEN
    RAISE EXCEPTION 'queue: channel_not_in_queue' USING ERRCODE = 'SH422';
  END IF;
  SELECT c.queue_id, c.slot_at INTO held_queue, held_slot FROM app.queue_slot_claims AS c
    WHERE c.workspace_id = allocate_queue_slot.workspace_id AND c.post_id = allocate_queue_slot.post_id;
  IF FOUND THEN
    -- The claim is the post's, so it is let go only when no variant left out of this request is still at its slot.
    shared := EXISTS (SELECT 1 FROM app.post_variants AS v WHERE v.workspace_id = allocate_queue_slot.workspace_id
      AND v.post_id = allocate_queue_slot.post_id AND v.schedule_state = 'scheduled' AND v.due_at = held_slot
      AND NOT (allocate_queue_slot.variant_ids IS NULL OR v.id = ANY (allocate_queue_slot.variant_ids)));
    IF allocate_queue_slot.mode = 'slot' AND held_queue = allocate_queue_slot.queue_id
        AND held_slot > moment + make_interval(secs => allocate_queue_slot.lead_seconds)
        AND held_slot = ANY (allocate_queue_slot.candidates)
        AND EXISTS (SELECT 1 FROM app.post_variants AS v WHERE v.workspace_id = allocate_queue_slot.workspace_id
          AND v.post_id = allocate_queue_slot.post_id AND v.schedule_state = 'scheduled' AND v.due_at = held_slot) THEN
      SELECT coalesce(array_agg(v.id ORDER BY v.id), '{}') INTO moving FROM app.post_variants AS v
        WHERE v.workspace_id = allocate_queue_slot.workspace_id AND v.post_id = allocate_queue_slot.post_id
          AND (allocate_queue_slot.variant_ids IS NULL OR v.id = ANY (allocate_queue_slot.variant_ids))
          AND (allocate_queue_slot.ask OR NOT (v.schedule_state = 'scheduled' AND v.due_at = held_slot));
      IF cardinality(moving) > 0 THEN
        PERFORM app.post_schedule(allocate_queue_slot.workspace_id, allocate_queue_slot.post_id, moving,
          (held_slot AT TIME ZONE zone)::timestamp, zone, held_slot, false, allocate_queue_slot.expected_version, NULL,
          allocate_queue_slot.ask);
      END IF;
      slot_at := held_slot;
      SELECT coalesce(array_agg(v.id ORDER BY v.id), '{}') INTO picked FROM app.post_variants AS v
        WHERE v.workspace_id = allocate_queue_slot.workspace_id AND v.post_id = allocate_queue_slot.post_id
          AND (allocate_queue_slot.variant_ids IS NULL OR v.id = ANY (allocate_queue_slot.variant_ids));
      outcome := CASE WHEN EXISTS (SELECT 1 FROM app.post_variants AS v
          WHERE v.workspace_id = allocate_queue_slot.workspace_id AND v.id = ANY (picked)
            AND v.schedule_state = 'needs_approval') THEN 'needs_approval' ELSE 'scheduled' END;
      PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
      RETURN NEXT;
      RETURN;
    END IF;
    IF shared THEN
      RAISE EXCEPTION 'queue: queue_slot_shared' USING ERRCODE = 'SH409';
    END IF;
    DELETE FROM app.queue_slot_claims AS c
      WHERE c.workspace_id = allocate_queue_slot.workspace_id AND c.post_id = allocate_queue_slot.post_id;
  END IF;
  IF allocate_queue_slot.mode = 'slot' THEN
    chosen := app.queue_slot_take(allocate_queue_slot.workspace_id, allocate_queue_slot.queue_id,
      allocate_queue_slot.post_id, allocate_queue_slot.candidates,
      moment + make_interval(secs => allocate_queue_slot.lead_seconds));
    IF chosen IS NULL THEN
      RAISE EXCEPTION 'queue: no_free_slot' USING ERRCODE = 'SH422';
    END IF;
  END IF;
  IF allocate_queue_slot.mode = 'slot' THEN
    UPDATE app.posts AS p SET queue_id = allocate_queue_slot.queue_id, queue_slot_at = chosen
      WHERE p.workspace_id = allocate_queue_slot.workspace_id AND p.id = allocate_queue_slot.post_id;
    SELECT s.variant_ids INTO picked FROM app.post_schedule(allocate_queue_slot.workspace_id,
      allocate_queue_slot.post_id, allocate_queue_slot.variant_ids, (chosen AT TIME ZONE zone)::timestamp, zone,
      chosen, false, allocate_queue_slot.expected_version, NULL, allocate_queue_slot.ask) AS s;
  ELSE
    SELECT s.variant_ids INTO picked FROM app.post_schedule(allocate_queue_slot.workspace_id,
      allocate_queue_slot.post_id, allocate_queue_slot.variant_ids, allocate_queue_slot.local_due,
      allocate_queue_slot.due_tz, allocate_queue_slot.candidates[1], false, allocate_queue_slot.expected_version,
      allocate_queue_slot.due_disambiguation, allocate_queue_slot.ask) AS s;
    UPDATE app.posts AS p SET queue_id = allocate_queue_slot.queue_id, queue_slot_at = NULL
      WHERE p.workspace_id = allocate_queue_slot.workspace_id AND p.id = allocate_queue_slot.post_id;
  END IF;
  slot_at := chosen;
  outcome := CASE WHEN EXISTS (SELECT 1 FROM app.post_variants AS v
      WHERE v.workspace_id = allocate_queue_slot.workspace_id AND v.id = ANY (picked)
        AND v.schedule_state = 'needs_approval') THEN 'needs_approval' ELSE 'scheduled' END;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN NEXT;
END
$$;

ALTER FUNCTION app.allocate_queue_slot(workspace_id uuid, queue_id uuid, post_id uuid, mode text, candidates timestamp with time zone[], lead_seconds integer, expected_version uuid, variant_ids uuid[], local_due timestamp without time zone, due_tz text, due_disambiguation text, ask boolean) OWNER TO shoutory_definer;

-- Claims for a post the first of the candidate instants after p_after that nobody holds, under the caller's purpose.
CREATE FUNCTION app.queue_slot_take(p_ws uuid, p_queue uuid, p_post uuid, p_candidates timestamp with time zone[], p_after timestamp with time zone) RETURNS timestamp with time zone
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  candidate timestamptz;
  inserted integer;
BEGIN
  FOREACH candidate IN ARRAY p_candidates LOOP
    CONTINUE WHEN candidate <= p_after;
    INSERT INTO app.queue_slot_claims (workspace_id, queue_id, slot_at, post_id)
      VALUES (p_ws, p_queue, candidate, p_post)
      ON CONFLICT ON CONSTRAINT queue_slot_claims_pkey DO NOTHING;
    GET DIAGNOSTICS inserted = ROW_COUNT;
    IF inserted = 1 THEN
      RETURN candidate;
    END IF;
  END LOOP;
  RETURN NULL;
END
$$;

ALTER FUNCTION app.queue_slot_take(p_ws uuid, p_queue uuid, p_post uuid, p_candidates timestamp with time zone[], p_after timestamp with time zone) OWNER TO shoutory_definer;

CREATE FUNCTION app.calendar_events_after(workspace_id uuid, after_xid xid8, after_id uuid, lim integer) RETURNS TABLE(xid text, id uuid, type text, post_id uuid, variant_id uuid, state text, horizon text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $_$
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
      -- Each step is fenced with OFFSET 0, the ids read out of the payload first, as in the reader above.
      CROSS JOIN LATERAL (
        SELECT CASE WHEN o.type = 'post.rescheduled'
              AND o.payload ->> 'variant_id' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
            THEN (o.payload ->> 'variant_id')::uuid END AS variant_id,
          CASE WHEN o.type <> 'post.rescheduled'
              AND o.payload ->> 'operation_id' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
            THEN (o.payload ->> 'operation_id')::uuid END AS operation_id
          OFFSET 0) AS named
      CROSS JOIN LATERAL (
        SELECT coalesce(named.variant_id, (SELECT op.variant_id FROM app.operations AS op
          WHERE op.workspace_id = o.workspace_id AND op.id = named.operation_id)) AS id OFFSET 0) AS target
      CROSS JOIN LATERAL (
        SELECT p.id AS post_id, v.id AS variant_id, v.workspace_id, v.schedule_state
          FROM app.post_variants AS v
          JOIN app.posts AS p ON p.workspace_id = v.workspace_id AND p.id = v.post_id AND p.deleted_at IS NULL
          WHERE v.workspace_id = o.workspace_id AND v.id = target.id
          OFFSET 0) AS x
      -- The outcome of an edit or a delete is announced under a post name in place of the operation name.
      WHERE o.workspace_id = calendar_events_after.workspace_id
        AND (o.type LIKE 'operation.%' OR o.type IN ('post.rescheduled', 'post.edit_published', 'post.edit_failed',
          'post.deleted', 'post.delete_failed'))
        AND (o.xid, o.id) > (calendar_events_after.after_xid, calendar_events_after.after_id)
        AND o.xid < read_horizon
      ORDER BY o.xid, o.id LIMIT calendar_events_after.lim;
  RETURN QUERY SELECT NULL::text, NULL::uuid, NULL::text, NULL::uuid, NULL::uuid, NULL::text, read_horizon::text;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$_$;

ALTER FUNCTION app.calendar_events_after(workspace_id uuid, after_xid xid8, after_id uuid, lim integer) OWNER TO shoutory_definer;

CREATE FUNCTION app.calendar_events_since(after_xid xid8, after_id uuid, lim integer) RETURNS TABLE(xid text, id uuid, workspace_id uuid, type text, post_id uuid, variant_id uuid, state text, created_at timestamp with time zone, horizon text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $_$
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
      -- Each step is fenced with OFFSET 0. The ids are read out of the payload first: row security keeps a condition
      -- that does this out of an index, so inside the match each event would read all its workspace's rows.
      CROSS JOIN LATERAL (
        SELECT CASE WHEN o.type = 'post.rescheduled'
              AND o.payload ->> 'variant_id' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
            THEN (o.payload ->> 'variant_id')::uuid END AS variant_id,
          CASE WHEN o.type <> 'post.rescheduled'
              AND o.payload ->> 'operation_id' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
            THEN (o.payload ->> 'operation_id')::uuid END AS operation_id
          OFFSET 0) AS named
      CROSS JOIN LATERAL (
        SELECT coalesce(named.variant_id, (SELECT op.variant_id FROM app.operations AS op
          WHERE op.workspace_id = o.workspace_id AND op.id = named.operation_id)) AS id OFFSET 0) AS target
      CROSS JOIN LATERAL (
        SELECT p.id AS post_id, v.id AS variant_id, v.workspace_id, v.schedule_state
          FROM app.post_variants AS v
          JOIN app.posts AS p ON p.workspace_id = v.workspace_id AND p.id = v.post_id AND p.deleted_at IS NULL
          WHERE v.workspace_id = o.workspace_id AND v.id = target.id
          OFFSET 0) AS x
      WHERE (o.type LIKE 'operation.%' OR o.type IN ('post.rescheduled', 'post.edit_published', 'post.edit_failed',
          'post.deleted', 'post.delete_failed'))
        AND (o.xid, o.id) > (calendar_events_since.after_xid, calendar_events_since.after_id)
        AND o.xid < read_horizon
      ORDER BY o.xid, o.id LIMIT calendar_events_since.lim;
  RETURN QUERY SELECT NULL::text, NULL::uuid, NULL::uuid, NULL::text, NULL::uuid, NULL::uuid, NULL::text,
    NULL::timestamptz, read_horizon::text;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$_$;

ALTER FUNCTION app.calendar_events_since(after_xid xid8, after_id uuid, lim integer) OWNER TO shoutory_definer;

CREATE FUNCTION app.calendar_state(p_ws uuid, p_variant uuid, p_schedule_state text) RETURNS text
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  -- A thread or a first comment still to go is being sent, though its first part is out. A target that waits to go
  -- says so, whatever an earlier send of it came to.
  SELECT CASE WHEN p_schedule_state IN ('scheduled', 'approved', 'needs_approval') THEN p_schedule_state
    ELSE coalesce((SELECT
        CASE WHEN p_schedule_state = 'in_progress' AND o.state = 'published' THEN 'in_progress' ELSE o.state END
      FROM app.operations AS o
      WHERE o.workspace_id = p_ws AND o.variant_id = p_variant AND o.kind = 'publish' AND o.part_index = 0
        AND (o.state, o.reason_code) IS DISTINCT FROM ('cancelled', 'already_published')
        -- A send that ended without going out says nothing of a part another send published.
        AND NOT (o.state IN ('failed', 'missed', 'cancelled', 'superseded_after_unknown_outcome') AND EXISTS (
          SELECT 1 FROM app.operations AS live WHERE live.workspace_id = p_ws AND live.variant_id = p_variant
            AND live.kind = 'publish' AND live.part_index = 0 AND live.state = 'published'))
      ORDER BY o.created_at DESC, o.id DESC LIMIT 1), p_schedule_state) END
$$;

ALTER FUNCTION app.calendar_state(p_ws uuid, p_variant uuid, p_schedule_state text) OWNER TO shoutory_definer;

CREATE FUNCTION app.campaign_archive(workspace_id uuid, campaign_id uuid) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  newer integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'campaign_archive', true);
  PERFORM app.media_caller(campaign_archive.workspace_id, 3, false);
  UPDATE app.campaigns AS c SET archived_at = clock_timestamp(), version = c.version + 1,
      updated_at = clock_timestamp()
    WHERE c.workspace_id = campaign_archive.workspace_id AND c.id = campaign_archive.campaign_id
      AND c.archived_at IS NULL
    RETURNING c.version INTO newer;
  IF newer IS NULL THEN
    SELECT c.version INTO newer FROM app.campaigns AS c
      WHERE c.workspace_id = campaign_archive.workspace_id AND c.id = campaign_archive.campaign_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'campaign: refused' USING ERRCODE = '42501';
    END IF;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN newer;
END
$$;

ALTER FUNCTION app.campaign_archive(workspace_id uuid, campaign_id uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.campaign_save(workspace_id uuid, target_campaign uuid, name text, colour text, expected_version integer) RETURNS TABLE(campaign_id uuid, version integer)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  saved uuid;
  newer integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'campaign_save', true);
  PERFORM app.media_caller(campaign_save.workspace_id, 3, false);
  IF char_length(btrim(coalesce(campaign_save.name, ''))) NOT BETWEEN 1 AND 80
      OR campaign_save.colour IS NULL
      OR campaign_save.colour NOT IN ('red', 'orange', 'green', 'teal', 'blue', 'purple', 'pink', 'grey') THEN
    RAISE EXCEPTION 'campaign: the name or colour is out of bounds' USING ERRCODE = '22023';
  END IF;
  BEGIN
    IF campaign_save.target_campaign IS NULL THEN
      IF campaign_save.expected_version IS NOT NULL THEN
        RAISE EXCEPTION 'campaign: a new campaign has no version' USING ERRCODE = '22023';
      END IF;
      PERFORM 1 FROM app.workspaces AS w WHERE w.id = campaign_save.workspace_id FOR NO KEY UPDATE;
      IF (SELECT count(*) FROM app.campaigns AS c WHERE c.workspace_id = campaign_save.workspace_id) >= 100 THEN
        RAISE EXCEPTION 'campaign: campaign_cap' USING ERRCODE = '53400';
      END IF;
      INSERT INTO app.campaigns (workspace_id, name, colour)
        VALUES (campaign_save.workspace_id, btrim(campaign_save.name), campaign_save.colour)
        RETURNING campaigns.id, campaigns.version INTO saved, newer;
    ELSE
      UPDATE app.campaigns AS c SET name = btrim(campaign_save.name), colour = campaign_save.colour,
          version = c.version + 1, updated_at = clock_timestamp()
        WHERE c.workspace_id = campaign_save.workspace_id AND c.id = campaign_save.target_campaign
          AND c.version = campaign_save.expected_version
        RETURNING c.id, c.version INTO saved, newer;
      IF saved IS NULL THEN
        IF NOT EXISTS (SELECT 1 FROM app.campaigns AS c
            WHERE c.workspace_id = campaign_save.workspace_id AND c.id = campaign_save.target_campaign) THEN
          RAISE EXCEPTION 'campaign: refused' USING ERRCODE = '42501';
        END IF;
        RAISE EXCEPTION 'campaign: version_changed' USING ERRCODE = 'SH409';
      END IF;
    END IF;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'campaign: campaign_exists' USING ERRCODE = 'SH409';
  END;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN QUERY SELECT saved, newer;
END
$$;

ALTER FUNCTION app.campaign_save(workspace_id uuid, target_campaign uuid, name text, colour text, expected_version integer) OWNER TO shoutory_definer;

CREATE FUNCTION app.commit_import(workspace_id uuid, job_id uuid, rows jsonb) RETURNS TABLE(job_state text, imported integer, failed integer)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  held text;
  creator uuid;
  held_mode text;
  new_post uuid;
  new_version uuid;
  wanted uuid[];
  kept integer;
  archived timestamptz;
  can_edit boolean;
  can_library boolean;
  item jsonb;
  stored record;
  slot jsonb;
  claimed timestamptz;
  candidate timestamptz;
  queue_zone text;
  numbered integer;
  reason text;
  said text;
  added integer := 0;
  lost integer := 0;
  rest integer;
  scheduled uuid[];
BEGIN
  PERFORM app.import_job_caller(commit_import.workspace_id, 'import_commit');
  PERFORM set_config('app.job_purpose', 'commit_import', true);
  IF jsonb_typeof(commit_import.rows) IS DISTINCT FROM 'array' OR jsonb_array_length(commit_import.rows) > 50 THEN
    RAISE EXCEPTION 'import: the batch is out of bounds' USING ERRCODE = '22023';
  END IF;
  PERFORM 1 FROM app.queues AS q
    WHERE q.workspace_id = commit_import.workspace_id AND q.id IN (
      SELECT (x -> 'claim' ->> 'queue_id')::uuid FROM jsonb_array_elements(commit_import.rows) AS x
      WHERE x -> 'claim' IS NOT NULL)
    ORDER BY q.id FOR SHARE;
  PERFORM app.approval_lock_policy(commit_import.workspace_id);
  SELECT j.state, j.created_by, j.mode INTO held, creator, held_mode FROM app.import_jobs AS j
    WHERE j.workspace_id = commit_import.workspace_id AND j.id = commit_import.job_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'import: refused' USING ERRCODE = '42501';
  END IF;
  IF held NOT IN ('committing', 'done') THEN
    RAISE EXCEPTION 'import: import_wrong_state' USING ERRCODE = 'SH409';
  END IF;
  can_edit := app.has_permission(commit_import.workspace_id, creator, 'posts.edit');
  can_library := app.has_permission(commit_import.workspace_id, creator, 'library.edit');
  FOR item IN SELECT x FROM jsonb_array_elements(CASE WHEN held = 'done' THEN '[]'::jsonb ELSE commit_import.rows END) AS x
      ORDER BY (x ->> 'row_no')::integer LOOP
    numbered := (item ->> 'row_no')::integer;
    SELECT r.post_id, r.commit_error, r.errors INTO stored FROM app.import_rows AS r
      WHERE r.workspace_id = commit_import.workspace_id AND r.job_id = commit_import.job_id AND r.row_no = numbered;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'import: the batch is out of bounds' USING ERRCODE = '22023';
    END IF;
    IF stored.post_id IS NOT NULL OR stored.commit_error IS NOT NULL OR stored.errors <> '[]'::jsonb THEN
      CONTINUE;
    END IF;
    reason := CASE
      WHEN NOT can_edit THEN 'posts_edit_required'
      WHEN NOT can_library AND jsonb_array_length(coalesce(item -> 'media_ids', '[]'::jsonb)) > 0
        THEN 'library_edit_required'
      ELSE item ->> 'error' END;
    IF reason IS NOT NULL THEN
      IF reason <> ALL (ARRAY['channels_required', 'unknown_channel', 'channel_not_connected',
          'duplicate_channel', 'bad_date', 'bad_time', 'bad_zone', 'invalid_zone', 'bad_fold', 'text_has_nul',
          'unknown_media', 'media_unavailable', 'mixed_media', 'unknown_label', 'too_many_labels',
          'unknown_campaign', 'campaign_archived', 'in_the_past', 'local_time_nonexistent',
          'local_time_ambiguous', 'text_too_long', 'text_empty', 'post_type_unsupported', 'media_too_many',
          'media_too_large', 'media_too_long', 'provider_unavailable', 'capability_missing', 'not_importable',
          'library_edit_required', 'posts_edit_required', 'no_free_slot', 'queue_choice_required',
          'set_a_schedule_or_write_the_date', 'settings_undeclared', 'settings_type']) THEN
        RAISE EXCEPTION 'import: the batch is out of bounds' USING ERRCODE = '22023';
      END IF;
      UPDATE app.import_rows AS r SET commit_error = reason
        WHERE r.workspace_id = commit_import.workspace_id AND r.job_id = commit_import.job_id AND r.row_no = numbered;
      lost := lost + 1;
      CONTINUE;
    END IF;
    BEGIN
      -- The post is the creator's, made as the library's own post definer makes it.
      new_post := uuidv7();
      new_version := uuidv7();
      INSERT INTO app.posts (id, workspace_id, author_kind, author_id, origin)
        VALUES (new_post, commit_import.workspace_id, 'user', creator, 'csv');
      INSERT INTO app.post_versions (id, workspace_id, post_id, version_no, kind, snapshot, snapshot_hash, created_by)
        VALUES (new_version, commit_import.workspace_id, new_post, 1, 'save', item -> 'snapshot',
          decode(item ->> 'snapshot_hash', 'hex'), creator);
      PERFORM app.post_apply_draft(commit_import.workspace_id, new_post, item -> 'snapshot' -> 'draft');
      UPDATE app.posts AS p SET current_version_id = new_version, updated_at = clock_timestamp()
        WHERE p.workspace_id = commit_import.workspace_id AND p.id = new_post;
      slot := item -> 'variants' -> 0;
      IF held_mode IS DISTINCT FROM 'drafts' THEN
        IF item -> 'claim' IS NOT NULL THEN
          SELECT q.tz INTO queue_zone FROM app.queues AS q
            WHERE q.workspace_id = commit_import.workspace_id AND q.id = (item -> 'claim' ->> 'queue_id')::uuid;
          IF NOT FOUND THEN
            RAISE EXCEPTION 'queue: refused' USING ERRCODE = '42501';
          END IF;
          claimed := NULL;
          -- A slot taken while this runs is met as a unique violation after the other transaction ends, and the next
          -- candidate is tried.
          FOR candidate IN
            SELECT c.at FROM (SELECT jsonb_array_elements_text(item -> 'claim' -> 'candidates')::timestamptz) AS c (at)
              WHERE c.at > clock_timestamp()
                AND NOT EXISTS (SELECT 1 FROM app.queue_slot_claims AS k
                  WHERE k.workspace_id = commit_import.workspace_id AND k.queue_id = (item -> 'claim' ->> 'queue_id')::uuid
                    AND k.slot_at = c.at)
              ORDER BY c.at LOOP
            BEGIN
              INSERT INTO app.queue_slot_claims (workspace_id, queue_id, slot_at, post_id)
                VALUES (commit_import.workspace_id, (item -> 'claim' ->> 'queue_id')::uuid, candidate, new_post);
              claimed := candidate;
              EXIT;
            EXCEPTION WHEN unique_violation THEN
              NULL;
            END;
          END LOOP;
          IF claimed IS NULL THEN
            RAISE EXCEPTION 'queue: no_free_slot' USING ERRCODE = 'SH422';
          END IF;
          UPDATE app.posts AS p SET queue_id = (item -> 'claim' ->> 'queue_id')::uuid, queue_slot_at = claimed
            WHERE p.workspace_id = commit_import.workspace_id AND p.id = new_post;
          scheduled := app.post_schedule_apply(commit_import.workspace_id, new_post, NULL::uuid[],
            (claimed AT TIME ZONE queue_zone)::timestamp, queue_zone, claimed, false, new_version, NULL);
        ELSE
          scheduled := app.post_schedule_apply(commit_import.workspace_id, new_post, NULL::uuid[],
            (slot ->> 'local_due')::timestamp, slot ->> 'due_tz', (slot ->> 'due_at')::timestamptz, false,
            new_version, slot ->> 'fold');
        END IF;
        PERFORM app.approval_submit(commit_import.workspace_id, new_post, new_version, 'publish', scheduled, creator);
      END IF;
      IF jsonb_array_length(coalesce(item -> 'label_ids', '[]'::jsonb)) > 0 THEN
        SELECT coalesce(array_agg(DISTINCT x::uuid ORDER BY x::uuid), '{}') INTO wanted
          FROM jsonb_array_elements_text(item -> 'label_ids') AS x;
        IF cardinality(wanted) > 10 THEN
          RAISE EXCEPTION 'label: post_label_cap' USING ERRCODE = '53400';
        END IF;
        SELECT count(*) INTO kept FROM (SELECT l.id FROM app.labels AS l
          WHERE l.workspace_id = commit_import.workspace_id AND l.id = ANY (wanted) ORDER BY l.id FOR KEY SHARE) AS locked;
        IF kept <> cardinality(wanted) THEN
          RAISE EXCEPTION 'label: refused' USING ERRCODE = '42501';
        END IF;
        INSERT INTO app.post_labels (workspace_id, post_id, label_id)
          SELECT commit_import.workspace_id, new_post, x FROM unnest(wanted) AS x;
      END IF;
      IF item ->> 'campaign_id' IS NOT NULL THEN
        SELECT c.archived_at INTO archived FROM app.campaigns AS c
          WHERE c.workspace_id = commit_import.workspace_id AND c.id = (item ->> 'campaign_id')::uuid FOR SHARE;
        IF NOT FOUND THEN
          RAISE EXCEPTION 'campaign: refused' USING ERRCODE = '42501';
        END IF;
        IF archived IS NOT NULL THEN
          RAISE EXCEPTION 'campaign: campaign_archived' USING ERRCODE = 'SH422';
        END IF;
        UPDATE app.posts AS p SET campaign_id = (item ->> 'campaign_id')::uuid
          WHERE p.workspace_id = commit_import.workspace_id AND p.id = new_post;
      END IF;
      UPDATE app.import_rows AS r SET post_id = new_post,
          slot_queue = CASE WHEN item -> 'claim' IS NOT NULL AND held_mode IS DISTINCT FROM 'drafts'
            THEN (item -> 'claim' ->> 'queue_id')::uuid ELSE r.slot_queue END,
          slot_at = CASE WHEN item -> 'claim' IS NOT NULL AND held_mode IS DISTINCT FROM 'drafts' THEN claimed
            ELSE r.slot_at END,
          slot_reason = CASE WHEN item -> 'claim' IS NOT NULL AND held_mode IS DISTINCT FROM 'drafts' THEN NULL
            ELSE r.slot_reason END
        WHERE r.workspace_id = commit_import.workspace_id AND r.job_id = commit_import.job_id AND r.row_no = numbered;
      added := added + 1;
    EXCEPTION WHEN SQLSTATE 'SH409' OR SQLSTATE 'SH422' OR SQLSTATE '42501' OR SQLSTATE '53400' THEN
      GET STACKED DIAGNOSTICS said = MESSAGE_TEXT;
      reason := CASE said
        WHEN 'post: media_unavailable' THEN 'media_unavailable'
        WHEN 'post: channel_not_connected' THEN 'channel_not_connected'
        WHEN 'post: in_the_past' THEN 'in_the_past'
        WHEN 'label: refused' THEN 'unknown_label'
        WHEN 'label: post_label_cap' THEN 'too_many_labels'
        WHEN 'campaign: refused' THEN 'unknown_campaign'
        WHEN 'campaign: campaign_archived' THEN 'campaign_archived'
        WHEN 'approval: no_eligible_approver' THEN 'no_eligible_approver'
        WHEN 'queue: no_free_slot' THEN 'no_free_slot'
        ELSE 'not_importable'
      END;
      UPDATE app.import_rows AS r SET commit_error = reason
        WHERE r.workspace_id = commit_import.workspace_id AND r.job_id = commit_import.job_id AND r.row_no = numbered;
      lost := lost + 1;
    END;
  END LOOP;
  SELECT count(*) INTO rest FROM app.import_rows AS r
    WHERE r.workspace_id = commit_import.workspace_id AND r.job_id = commit_import.job_id
      AND r.errors = '[]'::jsonb AND r.post_id IS NULL AND r.commit_error IS NULL;
  IF held <> 'done' THEN
    UPDATE app.import_jobs AS j SET state = CASE WHEN rest = 0 THEN 'done' ELSE 'committing' END,
        imported_rows = j.imported_rows + added, failed_rows = j.failed_rows + lost, updated_at = clock_timestamp()
      WHERE j.workspace_id = commit_import.workspace_id AND j.id = commit_import.job_id;
  END IF;
  SELECT j.state, j.imported_rows, j.failed_rows INTO job_state, imported, failed FROM app.import_jobs AS j
    WHERE j.workspace_id = commit_import.workspace_id AND j.id = commit_import.job_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN NEXT;
END
$$;

ALTER FUNCTION app.commit_import(workspace_id uuid, job_id uuid, rows jsonb) OWNER TO shoutory_definer;

CREATE FUNCTION app.evergreen_fill_apply(p_workspace uuid, p_pool uuid, p_version integer, p_picks jsonb, p_status text) RETURNS TABLE(created integer, status text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  pool_queue uuid;
  zone text;
  paused timestamptz;
  pool app.evergreen_pools%ROWTYPE;
  pick record;
  it app.evergreen_items%ROWTYPE;
  snap jsonb;
  snap_hash bytea;
  snap_by uuid;
  new_post uuid;
  new_version uuid;
  claimed integer;
  made integer := 0;
  stopped boolean := false;
  media_failed boolean := false;
  no_approver boolean := false;
  unusable boolean := false;
  failure text;
  recorded text;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' THEN
    RAISE EXCEPTION 'evergreen: refused' USING ERRCODE = '42501';
  END IF;
  IF jsonb_typeof(p_picks) IS DISTINCT FROM 'array' OR jsonb_array_length(p_picks) > 50
      OR p_status IS NULL OR p_status NOT IN ('ok', 'pool_empty', 'too_soon', 'within_gap', 'channel_not_in_queue',
        'channel_not_connected', 'source_deleted', 'media_unavailable', 'author_unavailable', 'queue_paused',
        'no_free_slot') THEN
    RAISE EXCEPTION 'evergreen: the picks or the status are out of bounds' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'evergreen_fill_apply', true);
  SELECT x.queue_id INTO pool_queue FROM app.evergreen_pools AS x WHERE x.workspace_id = p_workspace AND x.id = p_pool;
  IF NOT FOUND THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN QUERY SELECT 0, 'stale'::text;
    RETURN;
  END IF;
  SELECT q.tz, q.paused_at INTO zone, paused FROM app.queues AS q
    WHERE q.workspace_id = p_workspace AND q.id = pool_queue FOR UPDATE;
  SELECT x.* INTO pool FROM app.evergreen_pools AS x WHERE x.workspace_id = p_workspace AND x.id = p_pool FOR UPDATE;
  IF NOT FOUND OR pool.version <> p_version THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN QUERY SELECT 0, 'stale'::text;
    RETURN;
  END IF;
  PERFORM app.approval_lock_policy(p_workspace);
  recorded := CASE
    WHEN paused IS NOT NULL THEN 'queue_paused'
    WHEN app.tenancy_rank(p_workspace, pool.created_by) < 3 THEN 'author_unavailable'
  END;
  IF recorded IS NULL THEN
    FOR pick IN
      SELECT (e.value ->> 'slot')::timestamptz AS slot, (e.value ->> 'item_id')::uuid AS item_id,
          (e.value ->> 'last_used_at')::timestamptz AS last_used, (e.value ->> 'uses')::integer AS uses
        FROM jsonb_array_elements(p_picks) WITH ORDINALITY AS e (value, ord) ORDER BY e.ord
    LOOP
      EXIT WHEN stopped;
      SELECT i.* INTO it FROM app.evergreen_items AS i
        WHERE i.workspace_id = p_workspace AND i.pool_id = p_pool AND i.id = pick.item_id FOR UPDATE;
      IF NOT FOUND OR it.uses <> pick.uses
          OR date_trunc('milliseconds', it.last_used_at) <> date_trunc('milliseconds', pick.last_used)
          OR pick.slot <= clock_timestamp() THEN
        stopped := true;
        CONTINUE;
      END IF;
      BEGIN
        SELECT f.snapshot, f.snapshot_hash, f.created_by INTO snap, snap_hash, snap_by FROM app.post_versions AS f
          WHERE f.workspace_id = p_workspace AND f.id = it.source_version_id;
        IF EXISTS (SELECT 1 FROM app.posts AS sp
              WHERE sp.workspace_id = p_workspace AND sp.id = it.post_id AND sp.deleted_at IS NOT NULL)
            OR EXISTS (SELECT 1 FROM app.post_variants AS pv
              WHERE pv.workspace_id = p_workspace AND pv.post_id = it.post_id AND pv.presence <> 'present')
            OR EXISTS (SELECT 1 FROM jsonb_array_elements(snap -> 'draft' -> 'variants') AS e (v)
              LEFT JOIN app.channels AS ch ON ch.workspace_id = p_workspace AND ch.id = (e.v ->> 'channel_id')::uuid
              LEFT JOIN app.queue_channels AS qc ON qc.workspace_id = p_workspace AND qc.queue_id = pool_queue
                AND qc.channel_id = ch.id
              WHERE qc.channel_id IS NULL OR ch.connection_state NOT IN ('connected', 'disabled')) THEN
          stopped := true;
          CONTINUE;
        END IF;
        INSERT INTO app.posts (workspace_id, author_kind, author_id, status, origin, evergreen_item_id)
          VALUES (p_workspace, 'user', pool.created_by, 'scheduled', 'evergreen', it.id)
          RETURNING posts.id INTO new_post;
        -- The claim is taken before the draft is written, which locks media: a slot held by someone else ends the pick
        -- before anything else is done for it.
        INSERT INTO app.queue_slot_claims (workspace_id, queue_id, slot_at, post_id)
          VALUES (p_workspace, pool_queue, pick.slot, new_post)
          ON CONFLICT ON CONSTRAINT queue_slot_claims_pkey DO NOTHING;
        GET DIAGNOSTICS claimed = ROW_COUNT;
        IF claimed = 0 THEN
          RAISE EXCEPTION 'evergreen: slot_taken' USING ERRCODE = 'SH409';
        END IF;
        INSERT INTO app.post_versions (workspace_id, post_id, version_no, kind, snapshot, snapshot_hash, created_by)
          VALUES (p_workspace, new_post, 1, 'scheduled', snap, snap_hash, snap_by)
          RETURNING post_versions.id INTO new_version;
        PERFORM app.post_apply_draft(p_workspace, new_post, snap -> 'draft');
        UPDATE app.posts AS p SET current_version_id = new_version WHERE p.workspace_id = p_workspace AND p.id = new_post;
        UPDATE app.post_variants AS v SET schedule_state = 'scheduled', frozen_version_id = new_version,
            local_due = (pick.slot AT TIME ZONE zone)::timestamp, due_tz = zone, due_at = pick.slot,
            due_disambiguation = NULL, publish_now = false, admit_skip_until = NULL, updated_at = clock_timestamp()
          WHERE v.workspace_id = p_workspace AND v.post_id = new_post;
        PERFORM app.approval_submit(p_workspace, new_post, new_version, 'publish',
          ARRAY(SELECT v.id FROM app.post_variants AS v WHERE v.workspace_id = p_workspace AND v.post_id = new_post
            ORDER BY v.id), pool.created_by);
        UPDATE app.posts AS p SET queue_id = pool_queue, queue_slot_at = pick.slot
          WHERE p.workspace_id = p_workspace AND p.id = new_post;
        UPDATE app.evergreen_items AS i SET last_used_at = pick.slot, uses = i.uses + 1
          WHERE i.workspace_id = p_workspace AND i.id = it.id;
        made := made + 1;
      EXCEPTION
        WHEN SQLSTATE 'SH409' OR SQLSTATE 'SH422' OR data_exception OR integrity_constraint_violation THEN
          GET STACKED DIAGNOSTICS failure = MESSAGE_TEXT;
          stopped := true;
          media_failed := failure = 'post: media_unavailable';
          no_approver := failure = 'approval: no_eligible_approver';
          unusable := failure NOT IN ('evergreen: slot_taken', 'post: media_unavailable',
            'approval: no_eligible_approver');
      END;
    END LOOP;
  END IF;
  UPDATE app.evergreen_pools AS x SET last_fill_at = clock_timestamp(),
      last_fill_status = CASE WHEN media_failed THEN 'media_unavailable' WHEN no_approver THEN 'no_eligible_approver'
        WHEN unusable THEN 'item_unusable'
        ELSE coalesce(recorded, p_status) END,
      updated_at = clock_timestamp()
    WHERE x.workspace_id = p_workspace AND x.id = p_pool;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN QUERY SELECT made, coalesce(recorded, 'done');
END
$$;

ALTER FUNCTION app.evergreen_fill_apply(p_workspace uuid, p_pool uuid, p_version integer, p_picks jsonb, p_status text) OWNER TO shoutory_definer;

CREATE FUNCTION app.evergreen_item_add(workspace_id uuid, pool_id uuid, post_id uuid) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  pool_queue uuid;
  post_origin text;
  pinned uuid;
  went_out timestamptz;
  held_id uuid;
  held_pool uuid;
  item uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'evergreen_item_add', true);
  PERFORM app.media_caller(evergreen_item_add.workspace_id, 3, false);
  SELECT x.queue_id INTO pool_queue FROM app.evergreen_pools AS x
    WHERE x.workspace_id = evergreen_item_add.workspace_id AND x.id = evergreen_item_add.pool_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'evergreen: refused' USING ERRCODE = '42501';
  END IF;
  SELECT p.origin INTO post_origin FROM app.posts AS p
    WHERE p.workspace_id = evergreen_item_add.workspace_id AND p.id = evergreen_item_add.post_id AND p.deleted_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'evergreen: refused' USING ERRCODE = '42501';
  END IF;
  IF post_origin = 'evergreen' THEN
    RAISE EXCEPTION 'evergreen: is_copy' USING ERRCODE = 'SH422';
  END IF;
  SELECT v.frozen_version_id, v.published_at INTO pinned, went_out FROM app.post_variants AS v
    WHERE v.workspace_id = evergreen_item_add.workspace_id AND v.post_id = evergreen_item_add.post_id
      AND v.published_at IS NOT NULL AND v.frozen_version_id IS NOT NULL
    ORDER BY v.published_at DESC, v.id LIMIT 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'evergreen: not_published' USING ERRCODE = 'SH409';
  END IF;
  IF EXISTS (SELECT 1 FROM app.post_versions AS f,
        jsonb_array_elements(f.snapshot -> 'draft' -> 'variants') AS e (v)
      WHERE f.workspace_id = evergreen_item_add.workspace_id AND f.id = pinned
        AND NOT EXISTS (SELECT 1 FROM app.queue_channels AS qc
          WHERE qc.workspace_id = f.workspace_id AND qc.queue_id = pool_queue
            AND qc.channel_id = (e.v ->> 'channel_id')::uuid)) THEN
    RAISE EXCEPTION 'evergreen: channel_not_in_queue' USING ERRCODE = 'SH422';
  END IF;
  -- The pool sends the post to every channel of the version it keeps, so each must have it now.
  IF EXISTS (SELECT 1 FROM app.post_versions AS f,
        jsonb_array_elements(f.snapshot -> 'draft' -> 'variants') AS e (v)
      WHERE f.workspace_id = evergreen_item_add.workspace_id AND f.id = pinned
        AND NOT EXISTS (SELECT 1 FROM app.post_variants AS pv
          WHERE pv.workspace_id = f.workspace_id AND pv.post_id = evergreen_item_add.post_id
            AND pv.channel_id = (e.v ->> 'channel_id')::uuid AND pv.locale IS NOT DISTINCT FROM (e.v ->> 'locale')
            AND pv.published_at IS NOT NULL AND pv.presence = 'present')) THEN
    RAISE EXCEPTION 'evergreen: not_published' USING ERRCODE = 'SH409';
  END IF;
  SELECT i.id, i.pool_id INTO held_id, held_pool FROM app.evergreen_items AS i
    WHERE i.workspace_id = evergreen_item_add.workspace_id AND i.post_id = evergreen_item_add.post_id;
  IF FOUND THEN
    IF held_pool <> evergreen_item_add.pool_id THEN
      RAISE EXCEPTION 'evergreen: already_in_pool' USING ERRCODE = 'SH409';
    END IF;
    UPDATE app.evergreen_items AS i SET source_version_id = pinned
      WHERE i.workspace_id = evergreen_item_add.workspace_id AND i.id = held_id;
    item := held_id;
  ELSE
    IF (SELECT count(*) FROM app.evergreen_items AS i
        WHERE i.workspace_id = evergreen_item_add.workspace_id AND i.pool_id = evergreen_item_add.pool_id) >= 500 THEN
      RAISE EXCEPTION 'evergreen: item_cap' USING ERRCODE = 'SH429';
    END IF;
    BEGIN
      INSERT INTO app.evergreen_items (workspace_id, pool_id, post_id, source_version_id, last_used_at)
        VALUES (evergreen_item_add.workspace_id, evergreen_item_add.pool_id, evergreen_item_add.post_id, pinned, went_out)
        RETURNING evergreen_items.id INTO item;
    EXCEPTION WHEN unique_violation THEN
      RAISE EXCEPTION 'evergreen: already_in_pool' USING ERRCODE = 'SH409';
    END;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN item;
END
$$;

ALTER FUNCTION app.evergreen_item_add(workspace_id uuid, pool_id uuid, post_id uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.evergreen_item_remove(workspace_id uuid, item_id uuid) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  held_pool uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'evergreen_item_remove', true);
  PERFORM app.media_caller(evergreen_item_remove.workspace_id, 3, false);
  SELECT i.pool_id INTO held_pool FROM app.evergreen_items AS i
    WHERE i.workspace_id = evergreen_item_remove.workspace_id AND i.id = evergreen_item_remove.item_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'evergreen: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM app.evergreen_pools AS x
    WHERE x.workspace_id = evergreen_item_remove.workspace_id AND x.id = held_pool FOR UPDATE;
  DELETE FROM app.evergreen_items AS i
    WHERE i.workspace_id = evergreen_item_remove.workspace_id AND i.id = evergreen_item_remove.item_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN true;
END
$$;

ALTER FUNCTION app.evergreen_item_remove(workspace_id uuid, item_id uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.evergreen_pool_delete(workspace_id uuid, pool_id uuid) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'evergreen_pool_delete', true);
  PERFORM app.media_caller(evergreen_pool_delete.workspace_id, 3, false);
  PERFORM 1 FROM app.evergreen_pools AS x
    WHERE x.workspace_id = evergreen_pool_delete.workspace_id AND x.id = evergreen_pool_delete.pool_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'evergreen: refused' USING ERRCODE = '42501';
  END IF;
  DELETE FROM app.evergreen_pools AS x
    WHERE x.workspace_id = evergreen_pool_delete.workspace_id AND x.id = evergreen_pool_delete.pool_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN true;
END
$$;

ALTER FUNCTION app.evergreen_pool_delete(workspace_id uuid, pool_id uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.evergreen_pool_facts(p_workspace uuid, p_pool uuid, p_limit integer, p_held_seconds integer) RETURNS TABLE(pool_id uuid, workspace_id uuid, version integer, min_gap_days integer, queue_id uuid, tz text, paused boolean, slots jsonb, held jsonb, author_rank integer, items jsonb)
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
    SELECT p.id, p.workspace_id, p.version, p.min_gap_days, p.queue_id, q.tz,
        q.paused_at IS NOT NULL,
        coalesce((SELECT jsonb_agg(jsonb_build_object('weekday', s.weekday, 'local_time', to_char(s.local_time, 'HH24:MI'))
            ORDER BY s.weekday, s.local_time)
          FROM app.queue_slots AS s WHERE s.workspace_id = p.workspace_id AND s.queue_id = p.queue_id), '[]'::jsonb),
        coalesce((SELECT jsonb_agg(to_char(c.slot_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') ORDER BY c.slot_at)
          FROM app.queue_slot_claims AS c WHERE c.workspace_id = p.workspace_id AND c.queue_id = p.queue_id
            AND c.slot_at > clock_timestamp() AND c.slot_at <= clock_timestamp() + make_interval(secs => p_held_seconds)), '[]'::jsonb),
        app.tenancy_rank(p.workspace_id, p.created_by),
        coalesce((SELECT jsonb_agg(jsonb_build_object(
              'id', i.id,
              'last_used_at', to_char(date_trunc('milliseconds', i.last_used_at) AT TIME ZONE 'UTC',
                'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
              'uses', i.uses, 'provider_ids', c.providers, 'blocked', c.blocked)
            ORDER BY i.last_used_at, i.uses, i.id)
          FROM app.evergreen_items AS i
          JOIN app.posts AS sp ON sp.workspace_id = i.workspace_id AND sp.id = i.post_id
          JOIN app.post_versions AS f ON f.workspace_id = i.workspace_id AND f.id = i.source_version_id
          CROSS JOIN LATERAL (
            SELECT coalesce(array_agg(DISTINCT ch.provider_id), '{}') AS providers,
                CASE
                  -- Removed, being removed or of unknown removal; a removal that failed leaves the post present.
                  WHEN sp.deleted_at IS NOT NULL OR EXISTS (SELECT 1 FROM app.post_variants AS pv
                      WHERE pv.workspace_id = i.workspace_id AND pv.post_id = i.post_id AND pv.presence <> 'present')
                    THEN 'source_deleted'
                  WHEN bool_or(ch.id IS NULL OR qc.channel_id IS NULL) THEN 'channel_not_in_queue'
                  WHEN bool_or(ch.connection_state NOT IN ('connected', 'disabled')) THEN 'channel_not_connected'
                  WHEN bool_or(EXISTS (SELECT 1
                      FROM (SELECT (x.value ->> 'media_id')::uuid AS media_id
                        FROM jsonb_array_elements(app.sent_media(e.v)) AS x (value) OFFSET 0) AS m
                      LEFT JOIN LATERAL (SELECT y.id, y.state, y.deleted_at FROM app.media_assets AS y
                        WHERE y.workspace_id = i.workspace_id AND y.id = m.media_id OFFSET 0) AS a ON true
                      WHERE a.id IS NULL OR a.state <> 'ready' OR a.deleted_at IS NOT NULL)) THEN 'media_unavailable'
                END AS blocked
              FROM jsonb_array_elements(f.snapshot -> 'draft' -> 'variants') AS e (v)
              LEFT JOIN app.channels AS ch ON ch.workspace_id = i.workspace_id AND ch.id = (e.v ->> 'channel_id')::uuid
              LEFT JOIN app.queue_channels AS qc ON qc.workspace_id = i.workspace_id AND qc.queue_id = p.queue_id
                AND qc.channel_id = ch.id) AS c
          WHERE i.workspace_id = p.workspace_id AND i.pool_id = p.id), '[]'::jsonb)
      FROM app.evergreen_pools AS p
      JOIN app.queues AS q ON q.workspace_id = p.workspace_id AND q.id = p.queue_id
      JOIN app.workspaces AS w ON w.id = p.workspace_id
      WHERE w.archived_at IS NULL AND (p_workspace IS NULL OR p.workspace_id = p_workspace)
        AND (p_pool IS NULL OR p.id = p_pool)
      ORDER BY p.last_fill_at NULLS FIRST, p.id LIMIT p_limit
$$;

ALTER FUNCTION app.evergreen_pool_facts(p_workspace uuid, p_pool uuid, p_limit integer, p_held_seconds integer) OWNER TO shoutory_definer;

CREATE FUNCTION app.evergreen_pool_preview(p_workspace uuid, p_pool uuid, p_held_seconds integer) RETURNS TABLE(pool_id uuid, workspace_id uuid, version integer, min_gap_days integer, queue_id uuid, tz text, paused boolean, slots jsonb, held jsonb, author_rank integer, items jsonb)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'evergreen_pool_preview', true);
  PERFORM app.media_caller(p_workspace, 1, false);
  IF p_held_seconds IS NULL OR p_held_seconds NOT BETWEEN 1 AND 5184000 THEN
    RAISE EXCEPTION 'evergreen_pool_preview: the held window is up to 60 days' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY SELECT f.* FROM app.evergreen_pool_facts(p_workspace, p_pool, 1, p_held_seconds) AS f;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.evergreen_pool_preview(p_workspace uuid, p_pool uuid, p_held_seconds integer) OWNER TO shoutory_definer;

CREATE FUNCTION app.evergreen_pool_save(workspace_id uuid, target_pool uuid, queue_id uuid, min_gap_days integer, expected_version integer) RETURNS TABLE(pool_id uuid, version integer)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  saved uuid;
  newer integer;
  stored integer;
  held_queue uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'evergreen_pool_save', true);
  PERFORM app.media_caller(evergreen_pool_save.workspace_id, 3, false);
  IF evergreen_pool_save.min_gap_days IS NULL OR evergreen_pool_save.min_gap_days NOT BETWEEN 1 AND 365 THEN
    RAISE EXCEPTION 'evergreen: the minimum gap is out of bounds' USING ERRCODE = '22023';
  END IF;
  IF evergreen_pool_save.target_pool IS NULL THEN
    IF evergreen_pool_save.expected_version IS NOT NULL OR evergreen_pool_save.queue_id IS NULL THEN
      RAISE EXCEPTION 'evergreen: a new pool has a queue and no version' USING ERRCODE = '22023';
    END IF;
    PERFORM 1 FROM app.workspaces AS w WHERE w.id = evergreen_pool_save.workspace_id FOR NO KEY UPDATE;
    PERFORM 1 FROM app.queues AS q
      WHERE q.workspace_id = evergreen_pool_save.workspace_id AND q.id = evergreen_pool_save.queue_id FOR SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'evergreen: refused' USING ERRCODE = '42501';
    END IF;
    -- The same member asking again for the pool they made answers that pool, so a retried request makes no second one.
    SELECT x.id, x.version INTO saved, newer FROM app.evergreen_pools AS x
      WHERE x.workspace_id = evergreen_pool_save.workspace_id AND x.queue_id = evergreen_pool_save.queue_id
        AND x.min_gap_days = evergreen_pool_save.min_gap_days AND x.created_by = app.principal_id();
    IF FOUND THEN
      PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
      RETURN QUERY SELECT saved, newer;
      RETURN;
    END IF;
    IF (SELECT count(*) FROM app.evergreen_pools AS x WHERE x.workspace_id = evergreen_pool_save.workspace_id) >= 20 THEN
      RAISE EXCEPTION 'evergreen: pool_cap' USING ERRCODE = 'SH429';
    END IF;
    BEGIN
      INSERT INTO app.evergreen_pools (workspace_id, queue_id, min_gap_days, created_by)
        VALUES (evergreen_pool_save.workspace_id, evergreen_pool_save.queue_id, evergreen_pool_save.min_gap_days,
          app.principal_id())
        RETURNING evergreen_pools.id, evergreen_pools.version INTO saved, newer;
    EXCEPTION WHEN unique_violation THEN
      RAISE EXCEPTION 'evergreen: pool_exists' USING ERRCODE = 'SH409';
    END;
  ELSE
    SELECT x.version, x.queue_id INTO stored, held_queue FROM app.evergreen_pools AS x
      WHERE x.workspace_id = evergreen_pool_save.workspace_id AND x.id = evergreen_pool_save.target_pool FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'evergreen: refused' USING ERRCODE = '42501';
    END IF;
    IF evergreen_pool_save.queue_id IS NOT NULL AND evergreen_pool_save.queue_id <> held_queue THEN
      RAISE EXCEPTION 'evergreen: the queue of a pool does not change' USING ERRCODE = '22023';
    END IF;
    IF stored IS DISTINCT FROM evergreen_pool_save.expected_version THEN
      RAISE EXCEPTION 'evergreen: version_changed' USING ERRCODE = 'SH409';
    END IF;
    UPDATE app.evergreen_pools AS x SET min_gap_days = evergreen_pool_save.min_gap_days,
        created_by = app.principal_id(), version = x.version + 1, updated_at = clock_timestamp()
      WHERE x.workspace_id = evergreen_pool_save.workspace_id AND x.id = evergreen_pool_save.target_pool
      RETURNING x.id, x.version INTO saved, newer;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN QUERY SELECT saved, newer;
END
$$;

ALTER FUNCTION app.evergreen_pool_save(workspace_id uuid, target_pool uuid, queue_id uuid, min_gap_days integer, expected_version integer) OWNER TO shoutory_definer;

CREATE FUNCTION app.evergreen_pools_page(p_limit integer, p_held_seconds integer) RETURNS TABLE(pool_id uuid, workspace_id uuid, version integer, min_gap_days integer, queue_id uuid, tz text, paused boolean, slots jsonb, held jsonb, author_rank integer, items jsonb)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' THEN
    RAISE EXCEPTION 'evergreen: refused' USING ERRCODE = '42501';
  END IF;
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 10 OR p_held_seconds IS NULL
      OR p_held_seconds NOT BETWEEN 1 AND 5184000 THEN
    RAISE EXCEPTION 'evergreen_pools_page: the limit is 1 to 10 and the held window up to 60 days'
      USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'evergreen_pools_page', true);
  RETURN QUERY SELECT f.* FROM app.evergreen_pool_facts(NULL, NULL, p_limit, p_held_seconds) AS f;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.evergreen_pools_page(p_limit integer, p_held_seconds integer) OWNER TO shoutory_definer;

CREATE FUNCTION app.hashtag_group_delete(workspace_id uuid, group_id uuid) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'hashtag_group_delete', true);
  PERFORM app.media_caller(hashtag_group_delete.workspace_id, 3, false);
  PERFORM 1 FROM app.hashtag_groups AS g
    WHERE g.workspace_id = hashtag_group_delete.workspace_id AND g.id = hashtag_group_delete.group_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'hashtag_group: refused' USING ERRCODE = '42501';
  END IF;
  DELETE FROM app.hashtag_groups AS g
    WHERE g.workspace_id = hashtag_group_delete.workspace_id AND g.id = hashtag_group_delete.group_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN true;
END
$$;

ALTER FUNCTION app.hashtag_group_delete(workspace_id uuid, group_id uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.hashtag_group_save(workspace_id uuid, target_group uuid, name text, tags text[], expected_version integer) RETURNS TABLE(group_id uuid, version integer)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  saved uuid;
  newer integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'hashtag_group_save', true);
  PERFORM app.media_caller(hashtag_group_save.workspace_id, 3, false);
  IF char_length(btrim(coalesce(hashtag_group_save.name, ''))) NOT BETWEEN 1 AND 60
      OR hashtag_group_save.tags IS NULL
      OR cardinality(hashtag_group_save.tags) NOT BETWEEN 1 AND 60
      OR EXISTS (SELECT 1 FROM unnest(hashtag_group_save.tags) AS t (tag)
        WHERE t.tag IS NULL OR char_length(t.tag) NOT BETWEEN 1 AND 100
          OR replace(t.tag, '_', '') ~ '[[:space:][:punct:][:cntrl:]]') THEN
    RAISE EXCEPTION 'hashtag_group: the name or tags are out of bounds' USING ERRCODE = '22023';
  END IF;
  BEGIN
    IF hashtag_group_save.target_group IS NULL THEN
      IF hashtag_group_save.expected_version IS NOT NULL THEN
        RAISE EXCEPTION 'hashtag_group: a new group has no version' USING ERRCODE = '22023';
      END IF;
      PERFORM 1 FROM app.workspaces AS w WHERE w.id = hashtag_group_save.workspace_id FOR NO KEY UPDATE;
      IF (SELECT count(*) FROM app.hashtag_groups AS g
          WHERE g.workspace_id = hashtag_group_save.workspace_id) >= 100 THEN
        RAISE EXCEPTION 'hashtag_group: hashtag_group_cap' USING ERRCODE = '53400';
      END IF;
      INSERT INTO app.hashtag_groups (workspace_id, name, tags, created_by)
        VALUES (hashtag_group_save.workspace_id, btrim(hashtag_group_save.name), hashtag_group_save.tags,
          app.principal_id())
        RETURNING hashtag_groups.id, hashtag_groups.version INTO saved, newer;
    ELSE
      PERFORM 1 FROM app.hashtag_groups AS g
        WHERE g.workspace_id = hashtag_group_save.workspace_id AND g.id = hashtag_group_save.target_group FOR UPDATE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'hashtag_group: refused' USING ERRCODE = '42501';
      END IF;
      UPDATE app.hashtag_groups AS g SET name = btrim(hashtag_group_save.name), tags = hashtag_group_save.tags,
          version = g.version + 1, updated_at = clock_timestamp()
        WHERE g.workspace_id = hashtag_group_save.workspace_id AND g.id = hashtag_group_save.target_group
          AND g.version = hashtag_group_save.expected_version
        RETURNING g.id, g.version INTO saved, newer;
      IF saved IS NULL THEN
        RAISE EXCEPTION 'hashtag_group: version_changed' USING ERRCODE = 'SH409';
      END IF;
    END IF;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'hashtag_group: hashtag_group_exists' USING ERRCODE = 'SH409';
  END;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN QUERY SELECT saved, newer;
END
$$;

ALTER FUNCTION app.hashtag_group_save(workspace_id uuid, target_group uuid, name text, tags text[], expected_version integer) OWNER TO shoutory_definer;

CREATE FUNCTION app.idea_delete(workspace_id uuid, idea_id uuid) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'idea_delete', true);
  PERFORM app.media_caller(idea_delete.workspace_id, 3, false);
  PERFORM 1 FROM app.ideas AS i
    WHERE i.workspace_id = idea_delete.workspace_id AND i.id = idea_delete.idea_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'idea: refused' USING ERRCODE = '42501';
  END IF;
  DELETE FROM app.ideas AS i WHERE i.workspace_id = idea_delete.workspace_id AND i.id = idea_delete.idea_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN true;
END
$$;

ALTER FUNCTION app.idea_delete(workspace_id uuid, idea_id uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.idea_link(workspace_id uuid, idea_id uuid, post_id uuid) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'idea_link', true);
  PERFORM app.media_caller(idea_link.workspace_id, 3, false);
  PERFORM 1 FROM app.ideas AS i
    WHERE i.workspace_id = idea_link.workspace_id AND i.id = idea_link.idea_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'idea: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM app.posts AS p
    WHERE p.workspace_id = idea_link.workspace_id AND p.id = idea_link.post_id AND p.deleted_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'idea: refused' USING ERRCODE = '42501';
  END IF;
  INSERT INTO app.idea_posts (workspace_id, idea_id, post_id)
    VALUES (idea_link.workspace_id, idea_link.idea_id, idea_link.post_id)
    ON CONFLICT DO NOTHING;
  UPDATE app.ideas AS i SET status = 'converted', updated_at = clock_timestamp()
    WHERE i.workspace_id = idea_link.workspace_id AND i.id = idea_link.idea_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN true;
END
$$;

ALTER FUNCTION app.idea_link(workspace_id uuid, idea_id uuid, post_id uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.idea_save(workspace_id uuid, target_idea uuid, title text, body text, expected_version integer) RETURNS TABLE(idea_id uuid, version integer)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  saved uuid;
  newer integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'idea_save', true);
  PERFORM app.media_caller(idea_save.workspace_id, 3, false);
  IF char_length(btrim(coalesce(idea_save.title, ''))) NOT BETWEEN 1 AND 120
      OR char_length(coalesce(idea_save.body, '')) > 5000 THEN
    RAISE EXCEPTION 'idea: the title or body is out of bounds' USING ERRCODE = '22023';
  END IF;
  IF idea_save.target_idea IS NULL THEN
    IF idea_save.expected_version IS NOT NULL THEN
      RAISE EXCEPTION 'idea: a new idea has no version' USING ERRCODE = '22023';
    END IF;
    PERFORM 1 FROM app.workspaces AS w WHERE w.id = idea_save.workspace_id FOR NO KEY UPDATE;
    IF (SELECT count(*) FROM app.ideas AS i WHERE i.workspace_id = idea_save.workspace_id) >= 1000 THEN
      RAISE EXCEPTION 'idea: idea_cap' USING ERRCODE = '53400';
    END IF;
    INSERT INTO app.ideas (workspace_id, title, body, created_by)
      VALUES (idea_save.workspace_id, btrim(idea_save.title), coalesce(idea_save.body, ''), app.principal_id())
      RETURNING ideas.id, ideas.version INTO saved, newer;
  ELSE
    PERFORM 1 FROM app.ideas AS i
      WHERE i.workspace_id = idea_save.workspace_id AND i.id = idea_save.target_idea FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'idea: refused' USING ERRCODE = '42501';
    END IF;
    UPDATE app.ideas AS i SET title = btrim(idea_save.title), body = coalesce(idea_save.body, ''),
        version = i.version + 1, updated_at = clock_timestamp()
      WHERE i.workspace_id = idea_save.workspace_id AND i.id = idea_save.target_idea
        AND i.version = idea_save.expected_version
      RETURNING i.id, i.version INTO saved, newer;
    IF saved IS NULL THEN
      RAISE EXCEPTION 'idea: version_changed' USING ERRCODE = 'SH409';
    END IF;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN QUERY SELECT saved, newer;
END
$$;

ALTER FUNCTION app.idea_save(workspace_id uuid, target_idea uuid, title text, body text, expected_version integer) OWNER TO shoutory_definer;

CREATE FUNCTION app.import_cancel(workspace_id uuid, job_id uuid) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  held text;
  kept integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'import_cancel', true);
  PERFORM app.media_caller(import_cancel.workspace_id, 3, false);
  SELECT j.state INTO held FROM app.import_jobs AS j
    WHERE j.workspace_id = import_cancel.workspace_id AND j.id = import_cancel.job_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'import: refused' USING ERRCODE = '42501';
  END IF;
  IF held NOT IN ('staged', 'fetching', 'validated') THEN
    RAISE EXCEPTION 'import: import_wrong_state' USING ERRCODE = 'SH409';
  END IF;
  SELECT count(*) INTO kept FROM app.import_media AS m
    WHERE m.workspace_id = import_cancel.workspace_id AND m.job_id = import_cancel.job_id;
  DELETE FROM app.import_jobs AS j
    WHERE j.workspace_id = import_cancel.workspace_id AND j.id = import_cancel.job_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN kept;
END
$$;

ALTER FUNCTION app.import_cancel(workspace_id uuid, job_id uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.import_commit_request(workspace_id uuid, job_id uuid, mode text) RETURNS TABLE(job_state text, job_mode text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  held text;
  stored text;
BEGIN
  PERFORM set_config('app.job_purpose', 'import_commit_request', true);
  PERFORM app.media_caller(import_commit_request.workspace_id, 3, false);
  IF import_commit_request.mode IS NULL OR import_commit_request.mode NOT IN ('schedule', 'drafts') THEN
    RAISE EXCEPTION 'import: the mode is out of bounds' USING ERRCODE = '22023';
  END IF;
  SELECT j.state, j.mode INTO held, stored FROM app.import_jobs AS j
    WHERE j.workspace_id = import_commit_request.workspace_id AND j.id = import_commit_request.job_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'import: refused' USING ERRCODE = '42501';
  END IF;
  IF held IN ('committing', 'done') THEN
    IF stored IS DISTINCT FROM import_commit_request.mode THEN
      RAISE EXCEPTION 'import: mode_conflict' USING ERRCODE = 'SH409';
    END IF;
  ELSIF held = 'validated' THEN
    INSERT INTO app.outbox (workspace_id, type, payload)
      VALUES (import_commit_request.workspace_id, 'import.commit',
        jsonb_build_object('job_id', import_commit_request.job_id));
    UPDATE app.import_jobs AS j SET state = 'committing', mode = import_commit_request.mode,
        updated_at = clock_timestamp()
      WHERE j.workspace_id = import_commit_request.workspace_id AND j.id = import_commit_request.job_id;
    held := 'committing';
  ELSE
    RAISE EXCEPTION 'import: import_wrong_state' USING ERRCODE = 'SH409';
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  job_state := held;
  job_mode := import_commit_request.mode;
  RETURN NEXT;
END
$$;

ALTER FUNCTION app.import_commit_request(workspace_id uuid, job_id uuid, mode text) OWNER TO shoutory_definer;

CREATE FUNCTION app.import_fetch_attach(workspace_id uuid, job_id uuid, row_no integer, url_digest bytea, live_id uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  held text;
BEGIN
  PERFORM app.import_job_caller(import_fetch_attach.workspace_id, 'import_fetch');
  PERFORM set_config('app.job_purpose', 'import_fetch_attach', true);
  SELECT j.state INTO held FROM app.import_jobs AS j
    WHERE j.workspace_id = import_fetch_attach.workspace_id AND j.id = import_fetch_attach.job_id FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'import: import_wrong_state' USING ERRCODE = 'SH409';
  END IF;
  IF held <> 'fetching' THEN
    RAISE EXCEPTION 'import: import_wrong_state' USING ERRCODE = 'SH409';
  END IF;
  UPDATE app.import_media AS m SET live_id = import_fetch_attach.live_id
    WHERE m.workspace_id = import_fetch_attach.workspace_id AND m.job_id = import_fetch_attach.job_id
      AND m.url_sha256 = import_fetch_attach.url_digest AND m.media_id <> import_fetch_attach.live_id;
  UPDATE app.import_rows AS r SET media = array_append(r.media, import_fetch_attach.live_id)
    WHERE r.workspace_id = import_fetch_attach.workspace_id AND r.job_id = import_fetch_attach.job_id
      AND r.row_no = import_fetch_attach.row_no AND NOT import_fetch_attach.live_id = ANY (r.media);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.import_fetch_attach(workspace_id uuid, job_id uuid, row_no integer, url_digest bytea, live_id uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.import_fetch_begin(workspace_id uuid, job_id uuid, row_no integer) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  creator uuid;
  held text;
  cell text;
  found_errors jsonb;
  done boolean;
  lacks text;
BEGIN
  PERFORM app.import_job_caller(import_fetch_begin.workspace_id, 'import_fetch');
  PERFORM set_config('app.job_purpose', 'import_fetch_begin', true);
  SELECT j.created_by, j.state INTO creator, held FROM app.import_jobs AS j
    WHERE j.workspace_id = import_fetch_begin.workspace_id AND j.id = import_fetch_begin.job_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'import: import_wrong_state' USING ERRCODE = 'SH409';
  END IF;
  SELECT r.raw ->> 'media_urls', r.errors, r.fetched INTO cell, found_errors, done FROM app.import_rows AS r
    WHERE r.workspace_id = import_fetch_begin.workspace_id AND r.job_id = import_fetch_begin.job_id
      AND r.row_no = import_fetch_begin.row_no;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'import: refused' USING ERRCODE = '42501';
  END IF;
  IF held <> 'fetching' OR done OR found_errors <> '[]'::jsonb OR coalesce(cell, '') = '' THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN NULL;
  END IF;
  lacks := CASE
    WHEN NOT app.has_permission(import_fetch_begin.workspace_id, creator, 'posts.edit') THEN 'posts_edit_required'
    WHEN NOT app.has_permission(import_fetch_begin.workspace_id, creator, 'library.edit') THEN 'library_edit_required'
  END;
  IF lacks IS NOT NULL THEN
    UPDATE app.import_rows AS r SET errors = jsonb_build_array(jsonb_build_object('reason', lacks, 'column', 'media_urls'))
      WHERE r.workspace_id = import_fetch_begin.workspace_id AND r.job_id = import_fetch_begin.job_id
        AND r.row_no = import_fetch_begin.row_no;
    cell := NULL;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN cell;
END
$$;

ALTER FUNCTION app.import_fetch_begin(workspace_id uuid, job_id uuid, row_no integer) OWNER TO shoutory_definer;

CREATE FUNCTION app.import_fetch_finish(workspace_id uuid, job_id uuid, row_no integer, reason text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  held text;
  queued boolean;
BEGIN
  PERFORM app.import_job_caller(import_fetch_finish.workspace_id, 'import_fetch');
  PERFORM set_config('app.job_purpose', 'import_fetch_finish', true);
  SELECT j.state, j.validate_queued INTO held, queued FROM app.import_jobs AS j
    WHERE j.workspace_id = import_fetch_finish.workspace_id AND j.id = import_fetch_finish.job_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'import: import_wrong_state' USING ERRCODE = 'SH409';
  END IF;
  IF held <> 'fetching' THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN;
  END IF;
  UPDATE app.import_rows AS r SET fetched = true,
      errors = CASE WHEN import_fetch_finish.reason IS NOT NULL AND r.errors = '[]'::jsonb
        THEN jsonb_build_array(jsonb_build_object('reason', import_fetch_finish.reason, 'column', 'media_urls'))
        ELSE r.errors END
    WHERE r.workspace_id = import_fetch_finish.workspace_id AND r.job_id = import_fetch_finish.job_id
      AND r.row_no = import_fetch_finish.row_no;
  IF NOT queued AND NOT EXISTS (SELECT 1 FROM app.import_rows AS r
      WHERE r.workspace_id = import_fetch_finish.workspace_id AND r.job_id = import_fetch_finish.job_id
        AND NOT r.fetched) THEN
    INSERT INTO app.outbox (workspace_id, type, payload)
      VALUES (import_fetch_finish.workspace_id, 'import.validate',
        jsonb_build_object('job_id', import_fetch_finish.job_id));
    UPDATE app.import_jobs AS j SET validate_queued = true, updated_at = clock_timestamp()
      WHERE j.workspace_id = import_fetch_finish.workspace_id AND j.id = import_fetch_finish.job_id;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.import_fetch_finish(workspace_id uuid, job_id uuid, row_no integer, reason text) OWNER TO shoutory_definer;

CREATE FUNCTION app.import_job_caller(workspace_id uuid, purpose text) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR app.job_purpose() IS DISTINCT FROM import_job_caller.purpose
      OR NOT (import_job_caller.workspace_id = ANY (app.ws_ids())) THEN
    RAISE EXCEPTION 'import: refused' USING ERRCODE = '42501';
  END IF;
END
$$;

ALTER FUNCTION app.import_job_caller(workspace_id uuid, purpose text) OWNER TO shoutory_definer;

CREATE FUNCTION app.import_job_read(workspace_id uuid, job_id uuid) RETURNS TABLE(state text, mode text, total_rows integer)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF prior IS DISTINCT FROM 'import_fetch' AND prior IS DISTINCT FROM 'import_commit' THEN
    RAISE EXCEPTION 'import: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM app.import_job_caller(import_job_read.workspace_id, prior);
  PERFORM set_config('app.job_purpose', 'import_job_read', true);
  RETURN QUERY SELECT j.state, j.mode, j.total_rows FROM app.import_jobs AS j
    WHERE j.workspace_id = import_job_read.workspace_id AND j.id = import_job_read.job_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.import_job_read(workspace_id uuid, job_id uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.import_media_mark(workspace_id uuid, job_id uuid, asset_id uuid, digest bytea, byte_size bigint, mime text) RETURNS TABLE(outcome text, live_id uuid)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  was text;
  declared bigint;
  existing uuid;
BEGIN
  PERFORM app.import_job_caller(import_media_mark.workspace_id, 'import_fetch');
  PERFORM set_config('app.job_purpose', 'import_media_mark', true);
  PERFORM 1 FROM app.import_media AS m
    WHERE m.workspace_id = import_media_mark.workspace_id AND m.job_id = import_media_mark.job_id
      AND import_media_mark.asset_id IN (m.media_id, m.live_id);
  IF NOT FOUND THEN
    RAISE EXCEPTION 'import: refused' USING ERRCODE = '42501';
  END IF;
  IF octet_length(import_media_mark.digest) IS DISTINCT FROM 32 THEN
    RAISE EXCEPTION 'import: the hash must be 32 bytes' USING ERRCODE = '22023';
  END IF;
  SELECT a.state INTO was FROM app.media_assets AS a
    WHERE a.workspace_id = import_media_mark.workspace_id AND a.id = import_media_mark.asset_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'import: refused' USING ERRCODE = '42501';
  END IF;
  IF was <> 'pending_upload' THEN
    -- A step that ran before (redelivered after a crash, or the same link in another row) is answered with what it
    -- came to: the medium itself, or the one the library held with the same bytes.
    IF was = 'deleted' THEN
      SELECT a.id INTO existing FROM app.media_assets AS a
        WHERE a.workspace_id = import_media_mark.workspace_id AND a.sha256 = import_media_mark.digest
          AND a.state IN ('uploaded', 'scanning', 'processing', 'ready') ORDER BY a.created_at LIMIT 1;
    ELSIF was IN ('uploaded', 'scanning', 'processing', 'ready') THEN
      existing := import_media_mark.asset_id;
    END IF;
    IF existing IS NULL THEN
      RAISE EXCEPTION 'import: the medium is not pending' USING ERRCODE = 'SH409';
    END IF;
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    outcome := CASE WHEN existing = import_media_mark.asset_id THEN 'ok' ELSE 'duplicate' END;
    live_id := existing;
    RETURN NEXT;
    RETURN;
  END IF;
  SELECT u.declared_size INTO declared FROM app.media_uploads AS u
    WHERE u.workspace_id = import_media_mark.workspace_id AND u.media_id = import_media_mark.asset_id
      AND u.completed_at IS NULL;
  IF import_media_mark.byte_size > declared THEN
    RAISE EXCEPTION 'import: too_large' USING ERRCODE = 'SH422';
  END IF;
  BEGIN
    UPDATE app.media_assets AS a SET sha256 = import_media_mark.digest, byte_size = import_media_mark.byte_size,
        mime = import_media_mark.mime, state = 'uploaded'
      WHERE a.workspace_id = import_media_mark.workspace_id AND a.id = import_media_mark.asset_id;
    existing := import_media_mark.asset_id;
    outcome := 'ok';
  EXCEPTION WHEN unique_violation THEN
    SELECT a.id INTO existing FROM app.media_assets AS a
      WHERE a.workspace_id = import_media_mark.workspace_id AND a.sha256 = import_media_mark.digest
        AND a.state IN ('uploaded', 'scanning', 'processing', 'ready') ORDER BY a.created_at LIMIT 1;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'import: the live medium is gone, try again' USING ERRCODE = 'SH409';
    END IF;
    UPDATE app.media_assets AS a SET state = 'deleted', deleted_at = clock_timestamp()
      WHERE a.workspace_id = import_media_mark.workspace_id AND a.id = import_media_mark.asset_id;
    outcome := 'duplicate';
  END;
  UPDATE app.media_uploads AS u SET completed_at = clock_timestamp()
    WHERE u.workspace_id = import_media_mark.workspace_id AND u.media_id = import_media_mark.asset_id
      AND u.completed_at IS NULL;
  IF outcome = 'ok' THEN
    INSERT INTO app.outbox (workspace_id, type, payload)
      VALUES (import_media_mark.workspace_id, 'media.uploaded',
        jsonb_build_object('media_id', import_media_mark.asset_id));
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  live_id := existing;
  RETURN NEXT;
END
$$;

ALTER FUNCTION app.import_media_mark(workspace_id uuid, job_id uuid, asset_id uuid, digest bytea, byte_size bigint, mime text) OWNER TO shoutory_definer;

CREATE FUNCTION app.import_media_register(workspace_id uuid, job_id uuid, row_no integer, url_digest bytea, file_name text, mime text, declared_size bigint, workspace_max_bytes bigint) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  ws constant uuid := import_media_register.workspace_id;
  new_id constant uuid := uuidv7();
  creator uuid;
  known record;
BEGIN
  PERFORM app.import_job_caller(import_media_register.workspace_id, 'import_fetch');
  PERFORM set_config('app.job_purpose', 'import_media_register', true);
  IF octet_length(import_media_register.url_digest) IS DISTINCT FROM 32
      OR import_media_register.declared_size IS NULL
      OR import_media_register.declared_size NOT BETWEEN 1 AND 5368709120 THEN
    RAISE EXCEPTION 'import: the link digest or the size is out of bounds' USING ERRCODE = '22023';
  END IF;
  PERFORM 1 FROM app.workspaces AS w WHERE w.id = import_media_register.workspace_id FOR NO KEY UPDATE;
  SELECT j.created_by INTO creator FROM app.import_jobs AS j
    WHERE j.workspace_id = import_media_register.workspace_id AND j.id = import_media_register.job_id
      AND j.state IN ('staged', 'fetching') FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'import: import_wrong_state' USING ERRCODE = 'SH409';
  END IF;
  IF NOT app.has_permission(import_media_register.workspace_id, creator, 'posts.edit') THEN
    RAISE EXCEPTION 'import: posts_edit_required' USING ERRCODE = 'SH422';
  END IF;
  IF NOT app.has_permission(import_media_register.workspace_id, creator, 'library.edit') THEN
    RAISE EXCEPTION 'import: library_edit_required' USING ERRCODE = 'SH422';
  END IF;
  SELECT m.media_id, m.live_id INTO known FROM app.import_media AS m
    WHERE m.workspace_id = import_media_register.workspace_id AND m.job_id = import_media_register.job_id
      AND m.url_sha256 = import_media_register.url_digest;
  IF FOUND THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN coalesce(known.live_id, known.media_id);
  END IF;
  IF (SELECT count(*) FROM app.media_assets AS a WHERE a.workspace_id = ws AND a.state = 'pending_upload') >= 100 THEN
    RAISE EXCEPTION 'import: pending_uploads_full' USING ERRCODE = '53400';
  END IF;
  IF (SELECT coalesce(sum(u.declared_size), 0) FROM app.import_media AS m
        JOIN app.media_uploads AS u ON u.workspace_id = m.workspace_id AND u.media_id = m.media_id
        WHERE m.workspace_id = ws AND m.job_id = import_media_register.job_id)
      + import_media_register.declared_size > 2147483648 THEN
    RAISE EXCEPTION 'import: budget_exceeded' USING ERRCODE = 'SH422';
  END IF;
  IF import_media_register.workspace_max_bytes IS NOT NULL
     AND app.stored_bytes(ws) + import_media_register.declared_size > import_media_register.workspace_max_bytes THEN
    RAISE EXCEPTION 'import: storage_full' USING ERRCODE = 'SH422';
  END IF;
  INSERT INTO app.media_assets (id, workspace_id, object_key, file_name, mime, source, source_ref, created_by)
    VALUES (new_id, ws, 'ws/' || ws::text || '/' || new_id::text || '/1/original', import_media_register.file_name,
      import_media_register.mime, 'url_import', NULL, creator);
  INSERT INTO app.media_uploads (workspace_id, media_id, multipart_upload_id, part_size, declared_size, expires_at)
    VALUES (ws, new_id, NULL, NULL, import_media_register.declared_size, clock_timestamp() + interval '24 hours');
  INSERT INTO app.import_media (workspace_id, job_id, url_sha256, media_id)
    VALUES (ws, import_media_register.job_id, import_media_register.url_digest, new_id);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN new_id;
END
$$;

ALTER FUNCTION app.import_media_register(workspace_id uuid, job_id uuid, row_no integer, url_digest bytea, file_name text, mime text, declared_size bigint, workspace_max_bytes bigint) OWNER TO shoutory_definer;

CREATE FUNCTION app.import_row_edit(workspace_id uuid, job_id uuid, row_no integer, expected_version integer, patch jsonb) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $_$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  held text;
  have integer;
  key text;
  piece jsonb;
  ids text;
  cells jsonb;
  total integer;
  good integer;
  next_errors jsonb := '[]'::jsonb;
  next_slot jsonb;
BEGIN
  PERFORM set_config('app.job_purpose', 'import_row_edit', true);
  PERFORM app.media_caller(import_row_edit.workspace_id, 3, false);
  IF jsonb_typeof(import_row_edit.patch) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'import: the edit is out of bounds' USING ERRCODE = '22023';
  END IF;
  SELECT j.state, j.total_rows INTO held, total FROM app.import_jobs AS j
    WHERE j.workspace_id = import_row_edit.workspace_id AND j.id = import_row_edit.job_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'import: refused' USING ERRCODE = '42501';
  END IF;
  IF held <> 'validated' THEN
    RAISE EXCEPTION 'import: import_wrong_state' USING ERRCODE = 'SH409';
  END IF;
  SELECT r.version, r.raw INTO have, cells FROM app.import_rows AS r
    WHERE r.workspace_id = import_row_edit.workspace_id AND r.job_id = import_row_edit.job_id
      AND r.row_no = import_row_edit.row_no FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'import: refused' USING ERRCODE = '42501';
  END IF;
  IF have IS DISTINCT FROM import_row_edit.expected_version THEN
    RAISE EXCEPTION 'import: version_conflict' USING ERRCODE = 'SH409';
  END IF;
  FOR key, piece IN SELECT p.key, p.value FROM jsonb_each(import_row_edit.patch) AS p LOOP
    IF key = 'errors' THEN
      IF jsonb_typeof(piece) IS DISTINCT FROM 'array' THEN
        RAISE EXCEPTION 'import: the edit is out of bounds' USING ERRCODE = '22023';
      END IF;
      next_errors := piece;
    ELSIF key = 'slot' THEN
      IF jsonb_typeof(piece) IS DISTINCT FROM 'object' THEN
        RAISE EXCEPTION 'import: the edit is out of bounds' USING ERRCODE = '22023';
      END IF;
      next_slot := piece;
    ELSIF key = 'media_ids' AND jsonb_typeof(piece) = 'array' THEN
      SELECT string_agg(i.value, ';') INTO ids FROM jsonb_array_elements_text(piece) AS i;
      IF EXISTS (SELECT 1 FROM jsonb_array_elements_text(piece) AS i
          WHERE NOT EXISTS (SELECT 1 FROM app.media_assets AS a
            WHERE a.workspace_id = import_row_edit.workspace_id AND a.id::text = i.value
              AND a.state IN ('uploaded', 'scanning', 'processing', 'ready'))) THEN
        RAISE EXCEPTION 'import: unknown_media' USING ERRCODE = 'SH422';
      END IF;
      cells := cells || jsonb_build_object('media_ids', coalesce(ids, ''));
    ELSIF key = 'media_urls' AND jsonb_typeof(piece) = 'string'
        AND (piece #>> '{}') IS DISTINCT FROM coalesce(cells ->> 'media_urls', '') THEN
      RAISE EXCEPTION 'import: media_urls_locked' USING ERRCODE = 'SH422';
    ELSIF jsonb_typeof(piece) = 'string' AND (key IN ('channels', 'local_date', 'local_time', 'text', 'time_zone',
        'fold', 'media_ids', 'labels', 'campaign', 'link', 'title', 'alt_text', 'first_comment', 'media_urls')
        OR key ~ '^setting\.[a-z][a-z0-9_]{0,39}$') THEN
      cells := cells || jsonb_build_object(key, piece);
    ELSE
      RAISE EXCEPTION 'import: the edit is out of bounds' USING ERRCODE = '22023';
    END IF;
  END LOOP;
  IF octet_length(cells::text) > 65536 THEN
    RAISE EXCEPTION 'import: the edit is out of bounds' USING ERRCODE = '22023';
  END IF;
  UPDATE app.import_rows AS r SET raw = cells, errors = next_errors, version = r.version + 1,
      slot_queue = CASE WHEN next_slot IS NOT NULL THEN nullif(next_slot ->> 'slot_queue', '')::uuid
        WHEN import_row_edit.patch ?| ARRAY['local_date', 'local_time'] THEN NULL ELSE r.slot_queue END,
      slot_at = CASE WHEN next_slot IS NOT NULL THEN nullif(next_slot ->> 'slot_at', '')::timestamptz
        WHEN import_row_edit.patch ?| ARRAY['local_date', 'local_time'] THEN NULL ELSE r.slot_at END,
      slot_reason = CASE WHEN next_slot IS NOT NULL THEN nullif(next_slot ->> 'slot_reason', '')
        WHEN import_row_edit.patch ?| ARRAY['local_date', 'local_time'] THEN NULL ELSE r.slot_reason END
    WHERE r.workspace_id = import_row_edit.workspace_id AND r.job_id = import_row_edit.job_id
      AND r.row_no = import_row_edit.row_no;
  SELECT count(*) INTO good FROM app.import_rows AS r
    WHERE r.workspace_id = import_row_edit.workspace_id AND r.job_id = import_row_edit.job_id
      AND r.errors = '[]'::jsonb;
  UPDATE app.import_jobs AS j SET valid_rows = good, invalid_rows = total - good, updated_at = clock_timestamp()
    WHERE j.workspace_id = import_row_edit.workspace_id AND j.id = import_row_edit.job_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN have + 1;
END
$_$;

ALTER FUNCTION app.import_row_edit(workspace_id uuid, job_id uuid, row_no integer, expected_version integer, patch jsonb) OWNER TO shoutory_definer;

CREATE FUNCTION app.import_rows_read(workspace_id uuid, job_id uuid, after_row integer, lim integer) RETURNS TABLE(row_no integer, raw jsonb, media uuid[], errors jsonb, post_id uuid, commit_error text, slot_queue uuid, slot_at timestamp with time zone, slot_reason text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF prior IS DISTINCT FROM 'import_fetch' AND prior IS DISTINCT FROM 'import_commit' THEN
    RAISE EXCEPTION 'import: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM app.import_job_caller(import_rows_read.workspace_id, prior);
  IF import_rows_read.lim IS NULL OR import_rows_read.lim NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'import: the page is out of bounds' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'import_rows_read', true);
  RETURN QUERY SELECT r.row_no, r.raw, r.media, r.errors, r.post_id, r.commit_error, r.slot_queue, r.slot_at,
      r.slot_reason
    FROM app.import_rows AS r
    WHERE r.workspace_id = import_rows_read.workspace_id AND r.job_id = import_rows_read.job_id
      AND r.row_no > coalesce(import_rows_read.after_row, 0)
    ORDER BY r.row_no LIMIT import_rows_read.lim;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.import_rows_read(workspace_id uuid, job_id uuid, after_row integer, lim integer) OWNER TO shoutory_definer;

CREATE FUNCTION app.import_rows_set(workspace_id uuid, job_id uuid, results jsonb) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  held text;
  total integer;
  touched integer;
  good integer;
BEGIN
  PERFORM app.import_job_caller(import_rows_set.workspace_id, 'import_fetch');
  PERFORM set_config('app.job_purpose', 'import_rows_set', true);
  SELECT j.state, j.total_rows INTO held, total FROM app.import_jobs AS j
    WHERE j.workspace_id = import_rows_set.workspace_id AND j.id = import_rows_set.job_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'import: refused' USING ERRCODE = '42501';
  END IF;
  IF held NOT IN ('staged', 'fetching', 'validated') THEN
    RAISE EXCEPTION 'import: import_wrong_state' USING ERRCODE = 'SH409';
  END IF;
  IF jsonb_typeof(import_rows_set.results) IS DISTINCT FROM 'array'
      OR jsonb_array_length(import_rows_set.results) <> total THEN
    RAISE EXCEPTION 'import: the results are out of bounds' USING ERRCODE = '22023';
  END IF;
  UPDATE app.import_rows AS r SET errors = coalesce(x -> 'errors', '[]'::jsonb),
      slot_queue = nullif(x ->> 'slot_queue', '')::uuid, slot_at = nullif(x ->> 'slot_at', '')::timestamptz,
      slot_reason = nullif(x ->> 'slot_reason', '')
    FROM jsonb_array_elements(import_rows_set.results) AS x
    WHERE r.workspace_id = import_rows_set.workspace_id AND r.job_id = import_rows_set.job_id
      AND r.row_no = (x ->> 'row_no')::integer;
  GET DIAGNOSTICS touched = ROW_COUNT;
  IF touched <> total THEN
    RAISE EXCEPTION 'import: the results are out of bounds' USING ERRCODE = '22023';
  END IF;
  SELECT count(*) INTO good FROM app.import_rows AS r
    WHERE r.workspace_id = import_rows_set.workspace_id AND r.job_id = import_rows_set.job_id
      AND r.errors = '[]'::jsonb;
  UPDATE app.import_jobs AS j SET state = 'validated', valid_rows = good, invalid_rows = total - good,
      updated_at = clock_timestamp()
    WHERE j.workspace_id = import_rows_set.workspace_id AND j.id = import_rows_set.job_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN good;
END
$$;

ALTER FUNCTION app.import_rows_set(workspace_id uuid, job_id uuid, results jsonb) OWNER TO shoutory_definer;

CREATE FUNCTION app.import_stage(workspace_id uuid, file_name text, file_sha256 bytea, raw_rows jsonb) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  staged uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'import_stage', true);
  PERFORM app.media_caller(import_stage.workspace_id, 3, false);
  IF char_length(coalesce(import_stage.file_name, '')) NOT BETWEEN 1 AND 200
      OR octet_length(import_stage.file_sha256) IS DISTINCT FROM 32
      OR jsonb_typeof(import_stage.raw_rows) IS DISTINCT FROM 'array'
      OR jsonb_array_length(import_stage.raw_rows) NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'import: the file is out of bounds' USING ERRCODE = '22023';
  END IF;
  PERFORM 1 FROM app.workspaces AS w WHERE w.id = import_stage.workspace_id FOR NO KEY UPDATE;
  IF (SELECT count(*) FROM app.import_jobs AS j
      WHERE j.workspace_id = import_stage.workspace_id AND j.state <> 'done'
        AND j.updated_at > clock_timestamp() - interval '24 hours') >= 10 THEN
    RAISE EXCEPTION 'import: open_job_cap' USING ERRCODE = 'SH429';
  END IF;
  BEGIN
    INSERT INTO app.import_jobs (workspace_id, created_by, file_name, file_sha256, total_rows)
      VALUES (import_stage.workspace_id, app.principal_id(), import_stage.file_name, import_stage.file_sha256,
        jsonb_array_length(import_stage.raw_rows))
      RETURNING id INTO staged;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'import: duplicate_file' USING ERRCODE = 'SH409';
  END;
  INSERT INTO app.import_rows (workspace_id, job_id, row_no, raw)
    SELECT import_stage.workspace_id, staged, (x ->> 'row_no')::integer, x -> 'raw'
    FROM jsonb_array_elements(import_stage.raw_rows) AS x;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN staged;
END
$$;

ALTER FUNCTION app.import_stage(workspace_id uuid, file_name text, file_sha256 bytea, raw_rows jsonb) OWNER TO shoutory_definer;

CREATE FUNCTION app.import_sweep() RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  late record;
  touched integer := 0;
  moved integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'import_sweep', true);
  UPDATE app.import_jobs AS j SET state = 'validated', updated_at = clock_timestamp()
    WHERE j.state = 'committing' AND j.updated_at < clock_timestamp() - interval '5 minutes'
      AND NOT EXISTS (SELECT 1 FROM app.outbox AS o WHERE o.type = 'import.commit'
        AND o.payload ->> 'job_id' = j.id::text AND o.dispatched_at IS NULL AND o.dead_at IS NULL);
  GET DIAGNOSTICS moved = ROW_COUNT;
  touched := moved;
  FOR late IN SELECT j.workspace_id, j.id FROM app.import_jobs AS j
      WHERE j.state = 'fetching' AND j.fetch_until < clock_timestamp() AND NOT j.validate_queued
      ORDER BY j.id FOR UPDATE SKIP LOCKED LOOP
    UPDATE app.import_rows AS r SET fetched = true,
        errors = CASE WHEN r.errors = '[]'::jsonb
          THEN jsonb_build_array(jsonb_build_object('reason', 'media_fetch_failed', 'column', 'media_urls'))
          ELSE r.errors END
      WHERE r.workspace_id = late.workspace_id AND r.job_id = late.id AND NOT r.fetched;
    INSERT INTO app.outbox (workspace_id, type, payload)
      VALUES (late.workspace_id, 'import.validate', jsonb_build_object('job_id', late.id));
    UPDATE app.import_jobs AS j SET validate_queued = true, updated_at = clock_timestamp()
      WHERE j.workspace_id = late.workspace_id AND j.id = late.id;
    touched := touched + 1;
  END LOOP;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN touched;
END
$$;

ALTER FUNCTION app.import_sweep() OWNER TO shoutory_definer;

CREATE FUNCTION app.import_validate_request(workspace_id uuid, job_id uuid) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  held text;
  linked integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'import_validate_request', true);
  PERFORM app.media_caller(import_validate_request.workspace_id, 3, false);
  SELECT j.state INTO held FROM app.import_jobs AS j
    WHERE j.workspace_id = import_validate_request.workspace_id AND j.id = import_validate_request.job_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'import: refused' USING ERRCODE = '42501';
  END IF;
  IF held = 'fetching' THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN 'fetching';
  END IF;
  IF held <> 'staged' THEN
    RAISE EXCEPTION 'import: import_wrong_state' USING ERRCODE = 'SH409';
  END IF;
  UPDATE app.import_rows AS r SET fetched = coalesce(r.raw ->> 'media_urls', '') = ''
    WHERE r.workspace_id = import_validate_request.workspace_id AND r.job_id = import_validate_request.job_id;
  INSERT INTO app.outbox (workspace_id, type, payload)
    SELECT import_validate_request.workspace_id, 'import.fetch',
      jsonb_build_object('job_id', import_validate_request.job_id, 'row_no', r.row_no)
    FROM app.import_rows AS r
    WHERE r.workspace_id = import_validate_request.workspace_id AND r.job_id = import_validate_request.job_id
      AND NOT r.fetched ORDER BY r.row_no;
  GET DIAGNOSTICS linked = ROW_COUNT;
  IF linked = 0 THEN
    INSERT INTO app.outbox (workspace_id, type, payload)
      VALUES (import_validate_request.workspace_id, 'import.validate',
        jsonb_build_object('job_id', import_validate_request.job_id));
  END IF;
  UPDATE app.import_jobs AS j SET state = 'fetching', fetch_until = clock_timestamp() + interval '2 hours',
      validate_queued = (linked = 0), updated_at = clock_timestamp()
    WHERE j.workspace_id = import_validate_request.workspace_id AND j.id = import_validate_request.job_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN 'fetching';
END
$$;

ALTER FUNCTION app.import_validate_request(workspace_id uuid, job_id uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.label_delete(workspace_id uuid, label_id uuid) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  carried integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'label_delete', true);
  PERFORM app.media_caller(label_delete.workspace_id, 3, false);
  SELECT count(*) INTO carried FROM app.post_labels AS j
    WHERE j.workspace_id = label_delete.workspace_id AND j.label_id = label_delete.label_id;
  DELETE FROM app.labels AS l WHERE l.workspace_id = label_delete.workspace_id AND l.id = label_delete.label_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'label: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN carried;
END
$$;

ALTER FUNCTION app.label_delete(workspace_id uuid, label_id uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.label_save(workspace_id uuid, target_label uuid, name text, colour text, expected_version integer) RETURNS TABLE(label_id uuid, version integer)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  saved uuid;
  newer integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'label_save', true);
  PERFORM app.media_caller(label_save.workspace_id, 3, false);
  IF char_length(btrim(coalesce(label_save.name, ''))) NOT BETWEEN 1 AND 60
      OR label_save.colour IS NULL
      OR label_save.colour NOT IN ('red', 'orange', 'green', 'teal', 'blue', 'purple', 'pink', 'grey') THEN
    RAISE EXCEPTION 'label: the name or colour is out of bounds' USING ERRCODE = '22023';
  END IF;
  BEGIN
    IF label_save.target_label IS NULL THEN
      IF label_save.expected_version IS NOT NULL THEN
        RAISE EXCEPTION 'label: a new label has no version' USING ERRCODE = '22023';
      END IF;
      PERFORM 1 FROM app.workspaces AS w WHERE w.id = label_save.workspace_id FOR NO KEY UPDATE;
      IF (SELECT count(*) FROM app.labels AS l WHERE l.workspace_id = label_save.workspace_id) >= 100 THEN
        RAISE EXCEPTION 'label: label_cap' USING ERRCODE = '53400';
      END IF;
      INSERT INTO app.labels (workspace_id, name, colour)
        VALUES (label_save.workspace_id, btrim(label_save.name), label_save.colour)
        RETURNING labels.id, labels.version INTO saved, newer;
    ELSE
      UPDATE app.labels AS l SET name = btrim(label_save.name), colour = label_save.colour, version = l.version + 1,
          updated_at = clock_timestamp()
        WHERE l.workspace_id = label_save.workspace_id AND l.id = label_save.target_label
          AND l.version = label_save.expected_version
        RETURNING l.id, l.version INTO saved, newer;
      IF saved IS NULL THEN
        IF NOT EXISTS (SELECT 1 FROM app.labels AS l
            WHERE l.workspace_id = label_save.workspace_id AND l.id = label_save.target_label) THEN
          RAISE EXCEPTION 'label: refused' USING ERRCODE = '42501';
        END IF;
        RAISE EXCEPTION 'label: version_changed' USING ERRCODE = 'SH409';
      END IF;
    END IF;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'label: label_exists' USING ERRCODE = 'SH409';
  END;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN QUERY SELECT saved, newer;
END
$$;

ALTER FUNCTION app.label_save(workspace_id uuid, target_label uuid, name text, colour text, expected_version integer) OWNER TO shoutory_definer;

CREATE FUNCTION app.link_shortener_config_delete(workspace_id uuid) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  removed integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'link_shortener_config_delete', true);
  PERFORM app.credential_caller(link_shortener_config_delete.workspace_id, 'settings.manage');
  PERFORM 1 FROM app.link_shortener_configs AS c
    WHERE c.workspace_id = link_shortener_config_delete.workspace_id FOR UPDATE;
  DELETE FROM app.link_shortener_configs AS c WHERE c.workspace_id = link_shortener_config_delete.workspace_id;
  GET DIAGNOSTICS removed = ROW_COUNT;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN removed > 0;
END
$$;

ALTER FUNCTION app.link_shortener_config_delete(workspace_id uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.link_shortener_config_put(workspace_id uuid, config_id uuid, endpoint text, url_field text, auth_header text, response_path text, generation integer, key_format_version integer, key_key_id text, key_iv bytea, key_ciphertext bytea, key_auth_tag bytea, key_wrap_iv bytea, key_wrap_tag bytea, key_wrapped_dek bytea) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  held record;
BEGIN
  PERFORM set_config('app.job_purpose', 'link_shortener_config_put', true);
  PERFORM app.credential_caller(link_shortener_config_put.workspace_id, 'settings.manage');
  SELECT c.id, c.generation INTO held FROM app.link_shortener_configs AS c
    WHERE c.workspace_id = link_shortener_config_put.workspace_id FOR UPDATE;
  BEGIN
    IF NOT FOUND THEN
      IF link_shortener_config_put.generation <> 1 THEN
        RAISE EXCEPTION 'link_shortener: version_changed' USING ERRCODE = 'SH409';
      END IF;
      INSERT INTO app.link_shortener_configs (id, workspace_id, endpoint, url_field, auth_header, response_path,
          generation, key_format_version, key_key_id, key_iv, key_ciphertext, key_auth_tag, key_wrap_iv,
          key_wrap_tag, key_wrapped_dek, created_by)
        VALUES (link_shortener_config_put.config_id, link_shortener_config_put.workspace_id,
          link_shortener_config_put.endpoint, link_shortener_config_put.url_field,
          link_shortener_config_put.auth_header, link_shortener_config_put.response_path,
          link_shortener_config_put.generation, link_shortener_config_put.key_format_version,
          link_shortener_config_put.key_key_id, link_shortener_config_put.key_iv,
          link_shortener_config_put.key_ciphertext, link_shortener_config_put.key_auth_tag,
          link_shortener_config_put.key_wrap_iv, link_shortener_config_put.key_wrap_tag,
          link_shortener_config_put.key_wrapped_dek, app.principal_id());
    ELSE
      IF held.id <> link_shortener_config_put.config_id
          OR held.generation + 1 <> link_shortener_config_put.generation THEN
        RAISE EXCEPTION 'link_shortener: version_changed' USING ERRCODE = 'SH409';
      END IF;
      UPDATE app.link_shortener_configs AS c SET endpoint = link_shortener_config_put.endpoint,
          url_field = link_shortener_config_put.url_field, auth_header = link_shortener_config_put.auth_header,
          response_path = link_shortener_config_put.response_path, generation = link_shortener_config_put.generation,
          key_format_version = link_shortener_config_put.key_format_version,
          key_key_id = link_shortener_config_put.key_key_id, key_iv = link_shortener_config_put.key_iv,
          key_ciphertext = link_shortener_config_put.key_ciphertext,
          key_auth_tag = link_shortener_config_put.key_auth_tag, key_wrap_iv = link_shortener_config_put.key_wrap_iv,
          key_wrap_tag = link_shortener_config_put.key_wrap_tag,
          key_wrapped_dek = link_shortener_config_put.key_wrapped_dek, updated_at = clock_timestamp()
        WHERE c.id = held.id;
    END IF;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'link_shortener: version_changed' USING ERRCODE = 'SH409';
  END;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN link_shortener_config_put.generation;
END
$$;

ALTER FUNCTION app.link_shortener_config_put(workspace_id uuid, config_id uuid, endpoint text, url_field text, auth_header text, response_path text, generation integer, key_format_version integer, key_key_id text, key_iv bytea, key_ciphertext bytea, key_auth_tag bytea, key_wrap_iv bytea, key_wrap_tag bytea, key_wrapped_dek bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.link_shortener_configs_reseal_batch(lim integer, active_key_id text, after_id uuid) RETURNS TABLE(id uuid, workspace_id uuid, generation integer, key_format_version integer, key_key_id text, key_iv bytea, key_ciphertext bytea, key_auth_tag bytea, key_wrap_iv bytea, key_wrap_tag bytea, key_wrapped_dek bytea, salt bytea)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF lim IS NULL OR lim NOT BETWEEN 1 AND 500 OR link_shortener_configs_reseal_batch.active_key_id IS NULL THEN
    RAISE EXCEPTION 'link_shortener_configs_reseal_batch refuses this limit or key id' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'link_shortener_configs_reseal_batch', true);
  RETURN QUERY
    SELECT c.id, c.workspace_id, c.generation, c.key_format_version, c.key_key_id, c.key_iv, c.key_ciphertext,
        c.key_auth_tag, c.key_wrap_iv, c.key_wrap_tag, c.key_wrapped_dek, s.salt
      FROM app.link_shortener_configs AS c
      LEFT JOIN app.workspace_key_salts AS s ON s.workspace_id = c.workspace_id
      WHERE c.key_key_id <> link_shortener_configs_reseal_batch.active_key_id AND (after_id IS NULL OR c.id > after_id)
      ORDER BY c.id LIMIT lim;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.link_shortener_configs_reseal_batch(lim integer, active_key_id text, after_id uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.link_shortener_configs_reseal_write(p_id uuid, p_generation integer, p_ciphertext bytea, p_iv bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_key_id text, p_format_version integer) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  stored integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'link_shortener_configs_reseal_write', true);
  SELECT c.generation INTO stored FROM app.link_shortener_configs AS c WHERE c.id = p_id FOR UPDATE;
  IF NOT FOUND OR stored <> p_generation THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN 'busy';
  END IF;
  UPDATE app.link_shortener_configs AS c SET key_ciphertext = p_ciphertext, key_iv = p_iv, key_auth_tag = p_auth_tag,
      key_wrap_iv = p_wrap_iv, key_wrap_tag = p_wrap_tag, key_wrapped_dek = p_wrapped_dek, key_key_id = p_key_id,
      key_format_version = p_format_version, generation = p_generation + 1
    WHERE c.id = p_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN 'resealed';
END
$$;

ALTER FUNCTION app.link_shortener_configs_reseal_write(p_id uuid, p_generation integer, p_ciphertext bytea, p_iv bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_key_id text, p_format_version integer) OWNER TO shoutory_definer;

CREATE FUNCTION app.link_shortener_key_open(workspace_id uuid) RETURNS TABLE(id uuid, generation integer, endpoint text, url_field text, auth_header text, response_path text, key_format_version integer, key_key_id text, key_iv bytea, key_ciphertext bytea, key_auth_tag bytea, key_wrap_iv bytea, key_wrap_tag bytea, key_wrapped_dek bytea, salt bytea)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'link_shortener_key_open', true);
  PERFORM app.media_caller(link_shortener_key_open.workspace_id, 3, false);
  RETURN QUERY
    SELECT c.id, c.generation, c.endpoint, c.url_field, c.auth_header, c.response_path, c.key_format_version,
        c.key_key_id, c.key_iv, c.key_ciphertext, c.key_auth_tag, c.key_wrap_iv, c.key_wrap_tag, c.key_wrapped_dek,
        s.salt
      FROM app.link_shortener_configs AS c
      LEFT JOIN app.workspace_key_salts AS s ON s.workspace_id = c.workspace_id
      WHERE c.workspace_id = link_shortener_key_open.workspace_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.link_shortener_key_open(workspace_id uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.pause_queue(workspace_id uuid, queue_id uuid) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  saved integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'pause_queue', true);
  PERFORM app.media_caller(pause_queue.workspace_id, 3, false);
  UPDATE app.queues AS q SET paused_at = clock_timestamp(), version = q.version + 1, updated_at = clock_timestamp()
    WHERE q.workspace_id = pause_queue.workspace_id AND q.id = pause_queue.queue_id AND q.paused_at IS NULL
    RETURNING q.version INTO saved;
  IF NOT FOUND THEN
    SELECT q.version INTO saved FROM app.queues AS q
      WHERE q.workspace_id = pause_queue.workspace_id AND q.id = pause_queue.queue_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'queue: refused' USING ERRCODE = '42501';
    END IF;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN saved;
END
$$;

ALTER FUNCTION app.pause_queue(workspace_id uuid, queue_id uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.post_apply_draft(workspace_id uuid, post_id uuid, draft jsonb) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  r record;
  vid uuid;
  gone uuid;
  kept uuid[] := '{}';
  freed uuid[] := '{}';
  named uuid[];
BEGIN
  IF jsonb_typeof(post_apply_draft.draft) IS DISTINCT FROM 'object'
     OR jsonb_typeof(post_apply_draft.draft -> 'variants') IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'post: the snapshot needs a draft object with a variants array' USING ERRCODE = '22023';
  END IF;
  IF jsonb_array_length(post_apply_draft.draft -> 'variants') > 100 THEN
    RAISE EXCEPTION 'post: a draft holds at most 100 variants' USING ERRCODE = '23514';
  END IF;
  PERFORM 1 FROM app.posts AS p
    WHERE p.workspace_id = post_apply_draft.workspace_id AND p.id = post_apply_draft.post_id FOR UPDATE;
  PERFORM 1 FROM app.post_variants AS v
    WHERE v.workspace_id = post_apply_draft.workspace_id AND v.post_id = post_apply_draft.post_id ORDER BY v.id FOR UPDATE;
  PERFORM app.approval_lock_grants(post_apply_draft.workspace_id, post_apply_draft.post_id);
  SELECT coalesce(array_agg(DISTINCT (m.value ->> 'media_id')::uuid), '{}') INTO named
    FROM jsonb_array_elements(post_apply_draft.draft -> 'variants') AS e (value),
      jsonb_array_elements(app.sent_media(e.value)) AS m (value);
  PERFORM set_config('app.job_purpose', 'post_apply_draft', true);
  PERFORM 1 FROM app.media_assets AS a
    WHERE a.workspace_id = post_apply_draft.workspace_id AND a.id = ANY (named) ORDER BY a.id FOR UPDATE;
  UPDATE app.media_assets AS a SET unreferenced_since = NULL
    WHERE a.workspace_id = post_apply_draft.workspace_id AND a.id = ANY (named) AND a.unreferenced_since IS NOT NULL;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  FOR r IN
    SELECT e.value AS element, x.* FROM jsonb_array_elements(post_apply_draft.draft -> 'variants') AS e (value),
      jsonb_to_record(e.value) AS x (channel_id uuid, locale text, post_type text, "text" text, parts jsonb,
        settings jsonb, media jsonb)
  LOOP
    SELECT v.id INTO vid FROM app.post_variants AS v
      WHERE v.workspace_id = post_apply_draft.workspace_id AND v.post_id = post_apply_draft.post_id
        AND v.channel_id = r.channel_id AND v.locale IS NOT DISTINCT FROM r.locale;
    IF vid IS NOT NULL AND vid = ANY (kept) THEN
      RAISE EXCEPTION 'post: two variants of one channel and locale' USING ERRCODE = '23505';
    ELSIF vid IS NOT NULL AND app.post_variant_body(r.element)
        IS NOT DISTINCT FROM app.post_variant_stored(post_apply_draft.workspace_id, vid) THEN
      kept := kept || vid;
      vid := NULL;
      CONTINUE;
    ELSIF vid IS NOT NULL THEN
      IF app.post_guard_variant(post_apply_draft.workspace_id, vid, false) THEN
        freed := freed || vid;
      END IF;
      UPDATE app.post_variants SET post_type = coalesce(r.post_type, 'text'), "text" = coalesce(r."text", ''),
        parts = coalesce(r.parts, '[]'), settings = coalesce(r.settings, '{}'), card = r.element -> 'card',
        updated_at = clock_timestamp()
        WHERE id = vid;
    ELSE
      INSERT INTO app.post_variants (workspace_id, post_id, channel_id, locale, post_type, "text", parts, settings, card)
        VALUES (post_apply_draft.workspace_id, post_apply_draft.post_id, r.channel_id, r.locale,
          coalesce(r.post_type, 'text'), coalesce(r."text", ''), coalesce(r.parts, '[]'), coalesce(r.settings, '{}'),
          r.element -> 'card')
        RETURNING id INTO vid;
    END IF;
    kept := kept || vid;
    DELETE FROM app.post_media AS m WHERE m.workspace_id = post_apply_draft.workspace_id AND m.variant_id = vid;
    INSERT INTO app.post_media (workspace_id, variant_id, position, media_id, alt_text, crop, role)
      SELECT post_apply_draft.workspace_id, vid, (m.ord - 1)::integer, (m.value ->> 'media_id')::uuid,
        m.value ->> 'alt_text', m.value -> 'crop',
        CASE WHEN r.element ? 'card' THEN 'card' ELSE 'attachment' END
      FROM jsonb_array_elements(app.sent_media(r.element)) WITH ORDINALITY AS m (value, ord);
    vid := NULL;
  END LOOP;
  FOR gone IN SELECT v.id FROM app.post_variants AS v
    WHERE v.workspace_id = post_apply_draft.workspace_id AND v.post_id = post_apply_draft.post_id AND v.id <> ALL (kept)
    ORDER BY v.id
  LOOP
    PERFORM app.post_guard_variant(post_apply_draft.workspace_id, gone, true);
  END LOOP;
  DELETE FROM app.post_variants AS v
    WHERE v.workspace_id = post_apply_draft.workspace_id AND v.post_id = post_apply_draft.post_id AND v.id <> ALL (kept);
  FOREACH gone IN ARRAY freed LOOP
    PERFORM app.ledger_rollup(post_apply_draft.workspace_id, gone, NULL);
  END LOOP;
END
$$;

ALTER FUNCTION app.post_apply_draft(workspace_id uuid, post_id uuid, draft jsonb) OWNER TO shoutory_definer;

CREATE FUNCTION app.post_autosave(workspace_id uuid, post_id uuid, expected_version uuid, snapshot jsonb, snapshot_hash bytea) RETURNS TABLE(outcome text, version_id uuid, pending_changes uuid[])
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  locked uuid[];
  written record;
BEGIN
  PERFORM set_config('app.job_purpose', 'post_autosave', true);
  PERFORM app.media_caller(post_autosave.workspace_id, 3, false);
  locked := app.approval_lock_open(post_autosave.workspace_id, post_autosave.post_id);
  SELECT w.* INTO written FROM app.post_write_version(post_autosave.workspace_id, post_autosave.post_id,
    post_autosave.expected_version, post_autosave.snapshot, post_autosave.snapshot_hash, 'autosave') AS w;
  IF written.outcome = 'ok' THEN
    PERFORM app.approval_edit_supersede(post_autosave.workspace_id, post_autosave.post_id, locked);
  END IF;
  RETURN QUERY SELECT written.outcome, written.version_id, written.pending_changes;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.post_autosave(workspace_id uuid, post_id uuid, expected_version uuid, snapshot jsonb, snapshot_hash bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.post_campaign_set(workspace_id uuid, post_id uuid, campaign_id uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  current_campaign uuid;
  archived timestamptz;
BEGIN
  PERFORM set_config('app.job_purpose', 'post_campaign_set', true);
  PERFORM app.media_caller(post_campaign_set.workspace_id, 3, false);
  SELECT p.campaign_id INTO current_campaign FROM app.posts AS p
    WHERE p.workspace_id = post_campaign_set.workspace_id AND p.id = post_campaign_set.post_id AND p.deleted_at IS NULL
    FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'campaign: refused' USING ERRCODE = '42501';
  END IF;
  IF post_campaign_set.campaign_id IS NOT NULL
      AND post_campaign_set.campaign_id IS DISTINCT FROM current_campaign THEN
    SELECT c.archived_at INTO archived FROM app.campaigns AS c
      WHERE c.workspace_id = post_campaign_set.workspace_id AND c.id = post_campaign_set.campaign_id
      FOR SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'campaign: refused' USING ERRCODE = '42501';
    END IF;
    IF archived IS NOT NULL THEN
      RAISE EXCEPTION 'campaign: campaign_archived' USING ERRCODE = 'SH422';
    END IF;
  END IF;
  UPDATE app.posts AS p SET campaign_id = post_campaign_set.campaign_id
    WHERE p.workspace_id = post_campaign_set.workspace_id AND p.id = post_campaign_set.post_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.post_campaign_set(workspace_id uuid, post_id uuid, campaign_id uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.post_create(workspace_id uuid, snapshot jsonb, snapshot_hash bytea, origin_hint text DEFAULT NULL) RETURNS TABLE(post_id uuid, version_id uuid)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  new_post constant uuid := uuidv7();
  new_version constant uuid := uuidv7();
BEGIN
  PERFORM set_config('app.job_purpose', 'post_create', true);
  PERFORM app.media_caller(post_create.workspace_id, 3, false);
  IF post_create.origin_hint IS NOT NULL AND (post_create.origin_hint <> 'mcp' OR app.principal_kind() <> 'service') THEN
    RAISE EXCEPTION 'post_create: the origin is not one this caller may state' USING ERRCODE = '22023';
  END IF;
  INSERT INTO app.posts (id, workspace_id, author_kind, author_id, origin, origin_principal)
    VALUES (new_post, post_create.workspace_id, app.principal_kind(), app.principal_id(),
      CASE WHEN app.principal_kind() <> 'service' THEN 'ui'
        WHEN post_create.origin_hint IS NOT NULL THEN post_create.origin_hint
        -- A grant of our own command line client is the one credential that is not plain API.
        WHEN EXISTS (SELECT 1 FROM app.oauth_workspace_grants AS g WHERE g.id = app.principal_id()
          AND g.workspace_id = post_create.workspace_id AND g.client_id = 'shoutory-cli') THEN 'cli'
        ELSE 'api' END,
      CASE WHEN app.principal_kind() = 'service' THEN app.principal_id() END);
  INSERT INTO app.post_versions (id, workspace_id, post_id, version_no, kind, snapshot, snapshot_hash, created_by)
    VALUES (new_version, post_create.workspace_id, new_post, 1, 'save', post_create.snapshot,
      post_create.snapshot_hash, app.principal_id());
  PERFORM app.post_apply_draft(post_create.workspace_id, new_post, post_create.snapshot -> 'draft');
  UPDATE app.posts AS p SET current_version_id = new_version, updated_at = clock_timestamp() WHERE p.id = new_post;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  post_id := new_post;
  version_id := new_version;
  RETURN NEXT;
END
$$;

ALTER FUNCTION app.post_create(workspace_id uuid, snapshot jsonb, snapshot_hash bytea, origin_hint text) OWNER TO shoutory_definer;

CREATE FUNCTION app.post_delete(workspace_id uuid, post_id uuid, expected_version uuid, variant_ids uuid[], providers jsonb, request_id text, ip_hmac bytea) RETURNS TABLE(outcome text, version_id uuid, operation_ids uuid[], approval_request_id uuid)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  current_id uuid;
  who constant uuid := app.principal_id();
  picked uuid[];
  r record;
  top record;
  secs integer;
  window_secs integer;
  made uuid;
  locked uuid[];
  covered boolean;
BEGIN
  PERFORM set_config('app.job_purpose', 'post_delete', true);
  PERFORM app.media_caller(post_delete.workspace_id, 3, false);
  IF jsonb_typeof(post_delete.providers) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'post: the delete needs the provider facts' USING ERRCODE = '22023';
  END IF;
  locked := app.approval_lock_open(post_delete.workspace_id, post_delete.post_id);
  SELECT p.current_version_id INTO current_id FROM app.posts AS p
    WHERE p.workspace_id = post_delete.workspace_id AND p.id = post_delete.post_id AND p.deleted_at IS NULL
    FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'post: refused' USING ERRCODE = '42501';
  END IF;
  outcome := 'ok'; version_id := current_id; operation_ids := '{}'; approval_request_id := NULL;
  IF current_id IS DISTINCT FROM post_delete.expected_version THEN
    outcome := 'stale';
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN NEXT;
    RETURN;
  END IF;
  SELECT coalesce(array_agg(v.id ORDER BY v.id), '{}') INTO picked FROM app.post_variants AS v
    WHERE v.workspace_id = post_delete.workspace_id AND v.post_id = post_delete.post_id
      AND (v.id = ANY (post_delete.variant_ids) OR (post_delete.variant_ids IS NULL AND (v.published_at IS NOT NULL
        OR v.schedule_state IN ('held', 'in_progress'))));
  IF post_delete.variant_ids IS NOT NULL AND cardinality(picked) <> (SELECT count(DISTINCT x) FROM unnest(post_delete.variant_ids) AS x) THEN
    RAISE EXCEPTION 'post: refused' USING ERRCODE = '42501';
  ELSIF cardinality(picked) = 0 THEN
    RAISE EXCEPTION 'post: not_published' USING ERRCODE = 'SH409';
  END IF;
  covered := app.approval_needs_grant(post_delete.workspace_id, picked[1], 'delete', who);
  PERFORM 1 FROM app.post_variants AS v WHERE v.workspace_id = post_delete.workspace_id AND v.id = ANY (picked)
    ORDER BY v.id FOR NO KEY UPDATE;
  FOR r IN
    SELECT v.id, v.channel_id, c.provider_id, v.published_at, v.schedule_state, v.presence,
        EXISTS (SELECT 1 FROM app.operations AS o WHERE o.workspace_id = v.workspace_id AND o.variant_id = v.id
          AND o.state NOT IN ('published', 'failed', 'cancelled', 'missed', 'superseded_after_unknown_outcome')) AS busy
      FROM app.post_variants AS v
      JOIN app.channels AS c ON c.workspace_id = v.workspace_id AND c.id = v.channel_id
      WHERE v.workspace_id = post_delete.workspace_id AND v.id = ANY (picked) ORDER BY v.id
  LOOP
    IF r.busy OR r.schedule_state IN ('held', 'in_progress') THEN
      RAISE EXCEPTION 'post: post_in_flight' USING ERRCODE = 'SH409';
    ELSIF r.published_at IS NULL OR r.presence <> 'present' THEN
      RAISE EXCEPTION 'post: not_published' USING ERRCODE = 'SH409';
    END IF;
    secs := (post_delete.providers -> r.provider_id -> 'lease_seconds' ->> 'delete')::integer;
    IF secs IS NULL THEN
      RAISE EXCEPTION 'post: capability_missing' USING ERRCODE = 'SH422';
    END IF;
    window_secs := (post_delete.providers -> r.provider_id ->> 'delete_window_seconds')::integer;
    IF window_secs IS NOT NULL AND clock_timestamp() > r.published_at + make_interval(secs => window_secs) THEN
      RAISE EXCEPTION 'post: delete_window_closed' USING ERRCODE = 'SH409';
    END IF;
    SELECT o.part_index, o.frozen_version_id INTO top FROM app.operations AS o
      WHERE o.workspace_id = post_delete.workspace_id AND o.variant_id = r.id AND o.kind = 'publish'
        AND o.state = 'published'
      ORDER BY o.part_index DESC LIMIT 1;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'post: not_published' USING ERRCODE = 'SH409';
    END IF;
    IF NOT covered THEN
      SELECT f.new_operation INTO made FROM app.ledger_admit_target(post_delete.workspace_id, r.id, r.channel_id,
        r.provider_id, 'delete', top.part_index, NULL, clock_timestamp(), false, who, secs, top.frozen_version_id,
        'delete-' || uuidv7()::text || '-' || top.part_index, false, false, 'post.delete_requested',
        post_delete.request_id, post_delete.ip_hmac, NULL) AS f;
      operation_ids := operation_ids || made;
    END IF;
  END LOOP;
  IF covered THEN
    PERFORM app.approval_supersede(post_delete.workspace_id, post_delete.post_id, locked,
      'superseded_by_new_version', 'delete');
    PERFORM app.approval_revoke_live(post_delete.workspace_id, picked, 'delete', 'resubmitted');
    approval_request_id := app.approval_submit(post_delete.workspace_id, post_delete.post_id, current_id, 'delete',
      picked, who);
    outcome := 'needs_approval';
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN NEXT;
END
$$;

ALTER FUNCTION app.post_delete(workspace_id uuid, post_id uuid, expected_version uuid, variant_ids uuid[], providers jsonb, request_id text, ip_hmac bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.post_discard(workspace_id uuid, post_id uuid, expected_version uuid) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  current_id uuid;
  gone timestamp with time zone;
  locked uuid[];
  everyone uuid[];
BEGIN
  PERFORM set_config('app.job_purpose', 'post_discard', true);
  PERFORM app.media_caller(post_discard.workspace_id, 3, false);
  PERFORM app.agent_policy_hold(post_discard.workspace_id);
  locked := app.approval_lock_open(post_discard.workspace_id, post_discard.post_id);
  SELECT p.current_version_id, p.deleted_at INTO current_id, gone FROM app.posts AS p
    WHERE p.workspace_id = post_discard.workspace_id AND p.id = post_discard.post_id
    FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'post: refused' USING ERRCODE = '42501';
  END IF;
  IF gone IS NOT NULL THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN 'already_discarded';
  END IF;
  IF current_id IS DISTINCT FROM post_discard.expected_version THEN
    RAISE EXCEPTION 'post: version_changed' USING ERRCODE = 'SH409';
  END IF;
  PERFORM 1 FROM app.post_variants AS v WHERE v.workspace_id = post_discard.workspace_id
    AND v.post_id = post_discard.post_id ORDER BY v.id FOR NO KEY UPDATE;
  SELECT coalesce(array_agg(v.id), '{}') INTO everyone FROM app.post_variants AS v
    WHERE v.workspace_id = post_discard.workspace_id AND v.post_id = post_discard.post_id;
  -- An ended send is history the post keeps; one that no worker has taken is cancelled with it.
  IF EXISTS (SELECT 1 FROM app.operations AS o WHERE o.workspace_id = post_discard.workspace_id
      AND o.variant_id = ANY (everyone)
      AND o.state IN ('published', 'failed', 'missed', 'superseded_after_unknown_outcome')) THEN
    RAISE EXCEPTION 'post: has_operations' USING ERRCODE = 'SH409';
  END IF;
  PERFORM app.post_require_cancel(post_discard.workspace_id, post_discard.post_id, everyone);
  IF EXISTS (SELECT 1 FROM app.recurrence_rules AS r WHERE r.workspace_id = post_discard.workspace_id
      AND r.template_post_id = post_discard.post_id) THEN
    RAISE EXCEPTION 'post: recurrence_template' USING ERRCODE = 'SH409';
  END IF;
  PERFORM app.release_queue_slot(post_discard.workspace_id, post_discard.post_id, everyone);
  PERFORM app.approval_supersede(post_discard.workspace_id, post_discard.post_id, locked, 'post_removed');
  PERFORM app.post_cancel_sends(post_discard.workspace_id, everyone);
  UPDATE app.posts AS p SET deleted_at = clock_timestamp(), updated_at = clock_timestamp()
    WHERE p.workspace_id = post_discard.workspace_id AND p.id = post_discard.post_id;
  PERFORM app.agent_units_sync(post_discard.workspace_id, post_discard.post_id);
  PERFORM app.audit_insert('post.discarded', 'post', post_discard.post_id::text, NULL, NULL,
    jsonb_build_object('post_id', post_discard.post_id, 'version_id', current_id));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN 'discarded';
END
$$;

ALTER FUNCTION app.post_discard(workspace_id uuid, post_id uuid, expected_version uuid) OWNER TO shoutory_definer;

-- Refuses unless every send of these variants that has not ended is one no worker holds and that had no effect,
-- and, on another author's post, the caller may resolve it.
CREATE FUNCTION app.post_require_cancel(p_ws uuid, p_post uuid, p_variants uuid[]) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  who constant uuid := app.principal_id();
  live boolean;
  taken boolean;
BEGIN
  PERFORM set_config('app.job_purpose', 'post_bulk_discard', true);
  SELECT count(*) > 0,
      coalesce(bool_or(o.state NOT IN ('pending', 'retry_wait', 'paused', 'blocked_reconnect', 'needs_human')
        OR o.effect <> 'none'), false)
    INTO live, taken FROM app.operations AS o
    WHERE o.workspace_id = p_ws AND o.variant_id = ANY (p_variants) AND o.state NOT IN ('failed', 'cancelled', 'missed');
  IF taken THEN
    RAISE EXCEPTION 'post: post_in_flight' USING ERRCODE = 'SH409';
  ELSIF live AND NOT app.has_permission(p_ws, who, 'publish.resolve')
      AND NOT EXISTS (SELECT 1 FROM app.posts AS p WHERE p.workspace_id = p_ws AND p.id = p_post AND p.author_id = who)
  THEN
    RAISE EXCEPTION 'post: publish_resolve_needed' USING ERRCODE = 'SH403';
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.post_require_cancel(p_ws uuid, p_post uuid, p_variants uuid[]) OWNER TO shoutory_definer;

-- Cancels those sends and makes their variants drafts again. A send that moved since it was read, as when a worker
-- took it, refuses the whole call.
CREATE FUNCTION app.post_cancel_sends(p_ws uuid, p_variants uuid[]) RETURNS uuid[]
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  cancelled uuid[] := '{}';
  one record;
BEGIN
  PERFORM set_config('app.job_purpose', 'post_bulk_discard', true);
  -- Cancelling takes the budget counters, so every row written here or by a trigger is locked before the first one.
  PERFORM 1 FROM app.posts AS p WHERE p.workspace_id = p_ws AND p.id IN (SELECT v.post_id FROM app.post_variants AS v
    WHERE v.workspace_id = p_ws AND v.id = ANY (p_variants)) ORDER BY p.id FOR NO KEY UPDATE;
  PERFORM 1 FROM app.post_variants AS v WHERE v.workspace_id = p_ws AND v.id = ANY (p_variants)
    ORDER BY v.id FOR NO KEY UPDATE;
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  PERFORM 1 FROM app.approval_grants AS g WHERE g.workspace_id = p_ws AND g.variant_id = ANY (p_variants)
    AND g.consumed_at IS NULL AND g.revoked_at IS NULL ORDER BY g.id FOR NO KEY UPDATE;
  PERFORM set_config('app.job_purpose', 'post_bulk_discard', true);
  FOR one IN SELECT o.id, o.variant_id, o.state, o.effect FROM app.operations AS o
    WHERE o.workspace_id = p_ws AND o.variant_id = ANY (p_variants) AND o.state NOT IN ('failed', 'cancelled', 'missed')
    ORDER BY o.id
  LOOP
    UPDATE app.operations AS o SET state = 'cancelled', last_actor = 'U', reason_code = NULL, blocked_since = NULL,
        lease_owner = NULL, lease_expires_at = NULL, heartbeat_at = NULL, processing_deadline = NULL,
        poll_deadline = NULL, effect = 'none'
      WHERE o.workspace_id = p_ws AND o.id = one.id AND o.state = one.state AND o.effect = one.effect;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'post: post_in_flight' USING ERRCODE = 'SH409';
    END IF;
    INSERT INTO app.outbox (workspace_id, type, payload)
      VALUES (p_ws, 'operation.cancelled', jsonb_build_object('operation_id', one.id, 'from', one.state, 'to', 'cancelled'));
    cancelled := cancelled || one.variant_id;
  END LOOP;
  UPDATE app.post_variants AS v SET schedule_state = 'draft', publish_now = false, frozen_version_id = NULL,
      local_due = NULL, due_tz = NULL, due_at = NULL, due_disambiguation = NULL, updated_at = clock_timestamp()
    WHERE v.workspace_id = p_ws AND v.id = ANY (cancelled);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN cancelled;
END
$$;

ALTER FUNCTION app.post_cancel_sends(p_ws uuid, p_variants uuid[]) OWNER TO shoutory_definer;

-- Deletes one post of a bulk delete and keeps for ten minutes what an undo can give back. A send that still waits is
-- cancelled; one that is under way, or any published part, refuses the post.
CREATE FUNCTION app.post_bulk_discard(p_ws uuid, p_post uuid) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  who constant uuid := app.principal_id();
  locked uuid[];
  author record;
  everyone uuid[];
  kept uuid[];
  waiting uuid[];
  cancelled uuid[];
  held_queue uuid;
  held_slot timestamp with time zone;
BEGIN
  PERFORM set_config('app.job_purpose', 'post_bulk_discard', true);
  PERFORM app.media_caller(p_ws, 3, false);
  PERFORM app.agent_policy_hold(p_ws);
  IF app.principal_kind() = 'service' THEN
    PERFORM app.agent_decider(p_ws, 'posts:delete');
  END IF;
  locked := app.approval_lock_open(p_ws, p_post);
  SELECT p.author_kind, p.author_id, p.current_version_id, p.deleted_at, p.queue_id, p.queue_slot_at INTO author
    FROM app.posts AS p WHERE p.workspace_id = p_ws AND p.id = p_post FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'post: refused' USING ERRCODE = '42501';
  END IF;
  IF author.deleted_at IS NOT NULL THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN 'already_discarded';
  END IF;
  PERFORM 1 FROM app.post_variants AS v WHERE v.workspace_id = p_ws AND v.post_id = p_post
    ORDER BY v.id FOR NO KEY UPDATE;
  SELECT coalesce(array_agg(v.id ORDER BY v.id), '{}') INTO everyone FROM app.post_variants AS v
    WHERE v.workspace_id = p_ws AND v.post_id = p_post;
  IF EXISTS (SELECT 1 FROM app.operations AS o WHERE o.workspace_id = p_ws AND o.variant_id = ANY (everyone)
      AND (o.state = 'published' OR o.effect = 'confirmed')) THEN
    RAISE EXCEPTION 'post: post_published' USING ERRCODE = 'SH409';
  ELSIF EXISTS (SELECT 1 FROM app.operations AS o WHERE o.workspace_id = p_ws AND o.variant_id = ANY (everyone)
      AND o.state IN ('unknown_external_state', 'reconciling', 'unverified', 'superseded_after_unknown_outcome')) THEN
    RAISE EXCEPTION 'post: post_unknown_state' USING ERRCODE = 'SH409';
  END IF;
  PERFORM app.post_require_cancel(p_ws, p_post, everyone);
  IF EXISTS (SELECT 1 FROM app.recurrence_rules AS r WHERE r.workspace_id = p_ws AND r.template_post_id = p_post) THEN
    RAISE EXCEPTION 'post: recurrence_template' USING ERRCODE = 'SH409';
  END IF;
  SELECT coalesce(array_agg(v.id ORDER BY v.id), '{}') INTO kept FROM app.post_variants AS v
    WHERE v.workspace_id = p_ws AND v.post_id = p_post AND v.schedule_state IN ('scheduled', 'needs_approval')
      AND NOT EXISTS (SELECT 1 FROM app.operations AS o WHERE o.workspace_id = p_ws AND o.variant_id = v.id
        AND o.state NOT IN ('failed', 'cancelled', 'missed'));
  SELECT coalesce(array_agg(v.id ORDER BY v.id), '{}') INTO waiting FROM app.post_variants AS v
    WHERE v.workspace_id = p_ws AND v.id = ANY (kept) AND v.schedule_state = 'needs_approval';
  -- Before any send is cancelled: cancelling takes the budget counters, which rank after these rows.
  held_queue := author.queue_id;
  held_slot := author.queue_slot_at;
  PERFORM app.release_queue_slot(p_ws, p_post, everyone);
  PERFORM app.approval_supersede(p_ws, p_post, locked, 'post_removed');
  PERFORM app.approval_revoke_live(p_ws, everyone, NULL, 'post_removed');
  cancelled := app.post_cancel_sends(p_ws, everyone);
  INSERT INTO app.post_undo (workspace_id, post_id, expires_at, targets, waiting, drafted, queue_id, slot_at)
    VALUES (p_ws, p_post, clock_timestamp() + interval '10 minutes', kept, waiting, cardinality(cancelled) > 0,
      held_queue, held_slot)
    ON CONFLICT ON CONSTRAINT post_undo_pkey DO UPDATE SET expires_at = EXCLUDED.expires_at,
      targets = EXCLUDED.targets, waiting = EXCLUDED.waiting, drafted = EXCLUDED.drafted,
      queue_id = EXCLUDED.queue_id, slot_at = EXCLUDED.slot_at;
  UPDATE app.posts AS p SET deleted_at = clock_timestamp(), updated_at = clock_timestamp()
    WHERE p.workspace_id = p_ws AND p.id = p_post;
  PERFORM app.agent_units_sync(p_ws, p_post);
  PERFORM app.audit_insert('post.discarded', 'post', p_post::text, NULL, NULL,
    jsonb_build_object('post_id', p_post, 'version_id', author.current_version_id));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN 'discarded';
END
$$;

ALTER FUNCTION app.post_bulk_discard(p_ws uuid, p_post uuid) OWNER TO shoutory_definer;

-- Takes a delete back within its ten minutes. A target that still waits gets its time and slot again, unless one of
-- them is gone, and asks for approval again where a policy covers it; a target whose send was cancelled stays a draft.
-- A deleted post is never better off than one left alone: a target that waited for approval and gets no new request,
-- or whose request cannot be opened, comes back as a draft.
CREATE FUNCTION app.post_undiscard(p_ws uuid, p_post uuid) RETURNS TABLE(outcome text, gone text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  record_queue uuid;
  kept record;
  locked uuid[];
  made uuid;
  taken integer;
  live uuid[];
  ended uuid[] := '{}';
BEGIN
  PERFORM set_config('app.job_purpose', 'post_undiscard', true);
  PERFORM app.media_caller(p_ws, 3, false);
  IF app.principal_kind() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'post: refused' USING ERRCODE = '42501';
  END IF;
  SELECT u.queue_id INTO record_queue FROM app.post_undo AS u WHERE u.workspace_id = p_ws AND u.post_id = p_post;
  PERFORM 1 FROM app.queues AS q WHERE q.workspace_id = p_ws AND q.id = record_queue FOR SHARE;
  locked := app.approval_lock_open(p_ws, p_post);
  PERFORM 1 FROM app.posts AS p WHERE p.workspace_id = p_ws AND p.id = p_post AND p.deleted_at IS NOT NULL
    FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'post: nothing_to_undo' USING ERRCODE = 'SH409';
  END IF;
  PERFORM 1 FROM app.post_variants AS v WHERE v.workspace_id = p_ws AND v.post_id = p_post
    ORDER BY v.id FOR NO KEY UPDATE;
  SELECT u.expires_at, u.targets, u.waiting, u.drafted, u.queue_id, u.slot_at INTO kept FROM app.post_undo AS u
    WHERE u.workspace_id = p_ws AND u.post_id = p_post FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'post: nothing_to_undo' USING ERRCODE = 'SH409';
  END IF;
  IF kept.expires_at <= clock_timestamp() THEN
    RAISE EXCEPTION 'post: undo_expired' USING ERRCODE = 'SH409';
  END IF;
  UPDATE app.posts AS p SET deleted_at = NULL, updated_at = clock_timestamp()
    WHERE p.workspace_id = p_ws AND p.id = p_post;
  -- A target that lost its time or its version meanwhile is a draft already.
  live := ARRAY(SELECT v.id FROM app.post_variants AS v WHERE v.workspace_id = p_ws AND v.id = ANY (kept.targets)
    AND v.schedule_state IN ('scheduled', 'needs_approval') AND v.due_at IS NOT NULL
    AND v.frozen_version_id IS NOT NULL ORDER BY v.id);
  IF EXISTS (SELECT 1 FROM app.post_variants AS v WHERE v.workspace_id = p_ws AND v.id = ANY (live)
      AND v.due_at <= clock_timestamp()) THEN
    gone := 'time_passed';
  ELSIF cardinality(live) > 0 THEN
    IF kept.slot_at IS NOT NULL THEN
      INSERT INTO app.queue_slot_claims (workspace_id, queue_id, slot_at, post_id)
        SELECT p_ws, q.id, kept.slot_at, p_post FROM app.queues AS q
          WHERE q.workspace_id = p_ws AND q.id = kept.queue_id
        ON CONFLICT ON CONSTRAINT queue_slot_claims_pkey DO NOTHING;
      GET DIAGNOSTICS taken = ROW_COUNT;
      IF taken = 0 THEN
        gone := 'slot_taken';
      END IF;
    END IF;
    UPDATE app.posts AS p SET queue_id = q.id, queue_slot_at = kept.slot_at FROM app.queues AS q
      WHERE gone IS NULL AND p.workspace_id = p_ws AND p.id = p_post AND q.workspace_id = p_ws
        AND q.id = kept.queue_id;
  END IF;
  IF gone IS NOT NULL THEN
    PERFORM app.approval_variants_to_draft(p_ws, p_post, live);
  ELSIF cardinality(live) > 0 THEN
    -- An approval taken back since the delete left its target waiting too.
    kept.waiting := kept.waiting || ARRAY(SELECT v.id FROM app.post_variants AS v WHERE v.workspace_id = p_ws
      AND v.id = ANY (live) AND v.schedule_state = 'needs_approval');
    UPDATE app.post_variants AS v SET schedule_state = 'scheduled', updated_at = clock_timestamp()
      WHERE v.workspace_id = p_ws AND v.id = ANY (live);
    BEGIN
      made := app.approval_resubmit(p_ws, p_post, locked, live, 'restored');
      ended := ARRAY(SELECT v.id FROM app.post_variants AS v WHERE v.workspace_id = p_ws AND v.id = ANY (live)
        AND v.id = ANY (kept.waiting) AND v.schedule_state = 'scheduled');
      IF cardinality(ended) > 0 THEN
        gone := 'approval_ended';
      END IF;
    EXCEPTION WHEN SQLSTATE 'SH409' THEN
      IF SQLERRM NOT IN ('approval: no_eligible_approver', 'approval: request_already_open') THEN
        RAISE;
      END IF;
      ended := live;
      gone := 'no_approver';
    END;
    IF cardinality(ended) > 0 THEN
      PERFORM app.approval_variants_to_draft(p_ws, p_post, ended);
    END IF;
  END IF;
  UPDATE app.posts AS p SET status = CASE
      WHEN made IS NOT NULL THEN p.status
      WHEN EXISTS (SELECT 1 FROM app.post_variants AS v WHERE v.workspace_id = p_ws AND v.post_id = p_post
        AND v.schedule_state = 'scheduled') THEN 'scheduled'
      WHEN EXISTS (SELECT 1 FROM app.post_variants AS v WHERE v.workspace_id = p_ws AND v.post_id = p_post
        AND v.schedule_state = 'settled') THEN p.status
      ELSE 'draft' END
    WHERE p.workspace_id = p_ws AND p.id = p_post AND p.status <> 'archived';
  DELETE FROM app.post_undo AS u WHERE u.workspace_id = p_ws AND u.post_id = p_post;
  outcome := CASE WHEN gone IS NOT NULL OR kept.drafted OR cardinality(live) < cardinality(kept.targets)
    THEN 'restored_as_draft' WHEN made IS NOT NULL THEN 'needs_approval' ELSE 'restored' END;
  PERFORM app.agent_units_sync(p_ws, p_post);
  PERFORM app.audit_insert('post.undiscarded', 'post', p_post::text, NULL, NULL,
    jsonb_build_object('post_id', p_post, 'outcome', outcome));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN NEXT;
END
$$;

ALTER FUNCTION app.post_undiscard(p_ws uuid, p_post uuid) OWNER TO shoutory_definer;

-- The targets an edit of a published post changes. Every target of the post has to be named, so none is left out
-- unnoticed. It takes the edit's locks and keeps them: approval changes live text without moving the version.
CREATE FUNCTION app.post_changed_targets(workspace_id uuid, post_id uuid, expected_version uuid, snapshot jsonb) RETURNS TABLE(channel_id uuid, locale text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  current_id uuid;
  locked uuid[];
BEGIN
  PERFORM set_config('app.job_purpose', 'post_edit', true);
  PERFORM app.media_caller(post_changed_targets.workspace_id, 3, false);
  locked := app.approval_lock_open(post_changed_targets.workspace_id, post_changed_targets.post_id);
  SELECT p.current_version_id INTO current_id FROM app.posts AS p
    WHERE p.workspace_id = post_changed_targets.workspace_id AND p.id = post_changed_targets.post_id
      AND p.deleted_at IS NULL
    FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'post: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM app.approval_require_locked(post_changed_targets.workspace_id, post_changed_targets.post_id, locked);
  -- A stale caller gets no row; the write that follows reports the newer version.
  IF current_id IS NOT DISTINCT FROM post_changed_targets.expected_version THEN
    PERFORM 1 FROM app.post_variants AS v
      WHERE v.workspace_id = post_changed_targets.workspace_id AND v.post_id = post_changed_targets.post_id
      ORDER BY v.id FOR NO KEY UPDATE;
    IF EXISTS (SELECT 1 FROM app.post_variants AS v
        WHERE v.workspace_id = post_changed_targets.workspace_id AND v.post_id = post_changed_targets.post_id
          AND NOT EXISTS (SELECT 1
            FROM jsonb_array_elements(post_changed_targets.snapshot -> 'draft' -> 'variants') AS e (value)
            WHERE (e.value ->> 'channel_id')::uuid = v.channel_id
              AND e.value ->> 'locale' IS NOT DISTINCT FROM v.locale)) THEN
      RAISE EXCEPTION 'post: targets_missing' USING ERRCODE = 'SH409';
    END IF;
    RETURN QUERY SELECT v.channel_id, v.locale
      FROM jsonb_array_elements(post_changed_targets.snapshot -> 'draft' -> 'variants') AS e (value)
      JOIN app.post_variants AS v ON v.workspace_id = post_changed_targets.workspace_id
        AND v.post_id = post_changed_targets.post_id AND v.channel_id = (e.value ->> 'channel_id')::uuid
        AND v.locale IS NOT DISTINCT FROM (e.value ->> 'locale')
      WHERE app.post_variant_body(e.value) IS DISTINCT FROM app.post_variant_stored(v.workspace_id, v.id);
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.post_changed_targets(workspace_id uuid, post_id uuid, expected_version uuid, snapshot jsonb) OWNER TO shoutory_definer;

CREATE FUNCTION app.post_edit(workspace_id uuid, post_id uuid, expected_version uuid, snapshot jsonb, snapshot_hash bytea, providers jsonb, request_id text, ip_hmac bytea) RETURNS TABLE(outcome text, version_id uuid, operation_ids uuid[], approval_request_id uuid)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  current_id uuid;
  post_status text;
  new_version constant uuid := uuidv7();
  who constant uuid := app.principal_id();
  r record;
  secs integer;
  window_secs integer;
  made uuid;
  matched integer := 0;
  locked uuid[];
  covered boolean;
  changed uuid[] := '{}';
  differing jsonb;
  unsent text[] := '{}';
BEGIN
  PERFORM set_config('app.job_purpose', 'post_edit', true);
  PERFORM app.media_caller(post_edit.workspace_id, 3, false);
  PERFORM app.agent_policy_hold(post_edit.workspace_id);
  IF jsonb_typeof(post_edit.providers) IS DISTINCT FROM 'object'
     OR jsonb_typeof(post_edit.snapshot -> 'draft' -> 'variants') IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'post: the edit needs a draft with variants and the provider facts' USING ERRCODE = '22023';
  END IF;
  locked := app.approval_lock_open(post_edit.workspace_id, post_edit.post_id);
  SELECT p.current_version_id, p.status INTO current_id, post_status FROM app.posts AS p
    WHERE p.workspace_id = post_edit.workspace_id AND p.id = post_edit.post_id AND p.deleted_at IS NULL
    FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'post: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM app.approval_require_locked(post_edit.workspace_id, post_edit.post_id, locked);
  IF current_id IS DISTINCT FROM post_edit.expected_version THEN
    outcome := 'stale'; version_id := current_id; operation_ids := '{}'; approval_request_id := NULL;
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN NEXT;
    RETURN;
  END IF;
  IF post_status = 'archived' THEN
    RAISE EXCEPTION 'post: post_archived' USING ERRCODE = 'SH409';
  END IF;
  covered := app.approval_coverage(post_edit.workspace_id, post_edit.post_id, 'edit', who) <> 'none';
  SELECT coalesce(jsonb_agg(to_jsonb(d)), '[]') INTO differing FROM app.post_changed_targets(post_edit.workspace_id,
    post_edit.post_id, post_edit.expected_version, post_edit.snapshot) AS d;
  INSERT INTO app.post_versions (id, workspace_id, post_id, version_no, kind, snapshot, snapshot_hash, created_by)
    SELECT new_version, post_edit.workspace_id, post_edit.post_id, coalesce(max(v.version_no), 0) + 1, 'save',
      post_edit.snapshot, post_edit.snapshot_hash, who
    FROM app.post_versions AS v WHERE v.workspace_id = post_edit.workspace_id AND v.post_id = post_edit.post_id;
  outcome := 'ok'; version_id := new_version; operation_ids := '{}'; approval_request_id := NULL;
  FOR r IN
    SELECT v.id, v.channel_id, c.provider_id, v.published_at, v.schedule_state, v.presence, e.value AS element,
        EXISTS (SELECT 1 FROM app.operations AS o WHERE o.workspace_id = v.workspace_id AND o.variant_id = v.id
          AND o.state NOT IN ('published', 'failed', 'cancelled', 'missed', 'superseded_after_unknown_outcome')) AS busy,
        differing @> jsonb_build_array(jsonb_build_object('channel_id', v.channel_id, 'locale', v.locale)) AS changed
      FROM jsonb_array_elements(post_edit.snapshot -> 'draft' -> 'variants') AS e (value)
      JOIN app.post_variants AS v ON v.workspace_id = post_edit.workspace_id AND v.post_id = post_edit.post_id
        AND v.channel_id = (e.value ->> 'channel_id')::uuid AND v.locale IS NOT DISTINCT FROM (e.value ->> 'locale')
      JOIN app.channels AS c ON c.workspace_id = v.workspace_id AND c.id = v.channel_id
      ORDER BY v.id
  LOOP
    matched := matched + 1;
    IF r.busy OR r.schedule_state IN ('held', 'in_progress') THEN
      RAISE EXCEPTION 'post: post_in_flight' USING ERRCODE = 'SH409';
    ELSIF NOT r.changed THEN
      CONTINUE;
    ELSIF r.published_at IS NULL OR r.presence <> 'present' THEN
      RAISE EXCEPTION 'post: not_published' USING ERRCODE = 'SH409';
    END IF;
    secs := (post_edit.providers -> r.provider_id -> 'lease_seconds' ->> 'edit')::integer;
    IF secs IS NULL THEN
      RAISE EXCEPTION 'post: capability_missing' USING ERRCODE = 'SH422';
    END IF;
    window_secs := (post_edit.providers -> r.provider_id ->> 'edit_window_seconds')::integer;
    IF window_secs IS NOT NULL AND clock_timestamp() > r.published_at + make_interval(secs => window_secs) THEN
      RAISE EXCEPTION 'post: edit_window_closed' USING ERRCODE = 'SH409';
    END IF;
    changed := changed || r.id;
    unsent := unsent || app.post_edit_unsent(post_edit.workspace_id, r.id, r.element,
      post_edit.providers -> r.provider_id -> 'edit_settings');
    IF NOT covered THEN
      PERFORM app.post_edit_apply_variant(post_edit.workspace_id, r.id, r.element);
      SELECT f.new_operation INTO made FROM app.ledger_admit_target(post_edit.workspace_id, r.id, r.channel_id,
        r.provider_id, 'edit', 0, NULL, clock_timestamp(), false, who, secs, new_version, 'edit-' || uuidv7()::text,
        true, false, 'post.edit_requested', post_edit.request_id, post_edit.ip_hmac, NULL) AS f;
      operation_ids := operation_ids || made;
    END IF;
  END LOOP;
  IF matched <> jsonb_array_length(post_edit.snapshot -> 'draft' -> 'variants') THEN
    RAISE EXCEPTION 'post: edit_target_unknown' USING ERRCODE = 'SH422';
  END IF;
  IF cardinality(changed) = 0 THEN
    RAISE EXCEPTION 'post: nothing_changed' USING ERRCODE = 'SH422';
  END IF;
  IF cardinality(unsent) > 0 THEN
    RAISE EXCEPTION 'post: not_editable_after_publish' USING ERRCODE = 'SH409',
      DETAIL = (SELECT jsonb_agg(DISTINCT u.field ORDER BY u.field) FROM unnest(unsent) AS u (field))::text;
  END IF;
  IF covered THEN
    PERFORM app.approval_edit_supersede(post_edit.workspace_id, post_edit.post_id, locked);
    PERFORM app.approval_revoke_live(post_edit.workspace_id, changed, 'edit', 'resubmitted');
    approval_request_id := app.approval_submit(post_edit.workspace_id, post_edit.post_id, new_version, 'edit',
      changed, who);
    outcome := 'needs_approval';
  ELSE
    -- A change that applies at once ends any waiting edit, whoever asked: approving it would send older text.
    PERFORM app.approval_supersede(post_edit.workspace_id, post_edit.post_id, locked, 'superseded_by_new_version',
      'edit');
    UPDATE app.posts AS p SET current_version_id = new_version, updated_at = clock_timestamp()
      WHERE p.workspace_id = post_edit.workspace_id AND p.id = post_edit.post_id;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN NEXT;
END
$$;

ALTER FUNCTION app.post_edit(workspace_id uuid, post_id uuid, expected_version uuid, snapshot jsonb, snapshot_hash bytea, providers jsonb, request_id text, ip_hmac bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.post_edit_apply_variant(p_ws uuid, p_variant uuid, p_element jsonb) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'post_edit', true);
  UPDATE app.post_variants AS v SET post_type = coalesce(p_element ->> 'post_type', 'text'),
      "text" = coalesce(p_element ->> 'text', ''), parts = coalesce(nullif(p_element -> 'parts', 'null'), '[]'),
      settings = coalesce(nullif(p_element -> 'settings', 'null'), '{}'), card = p_element -> 'card',
      updated_at = clock_timestamp()
    WHERE v.workspace_id = p_ws AND v.id = p_variant;
  DELETE FROM app.post_media AS m WHERE m.workspace_id = p_ws AND m.variant_id = p_variant;
  INSERT INTO app.post_media (workspace_id, variant_id, position, media_id, alt_text, crop, role)
    SELECT p_ws, p_variant, (m.ord - 1)::integer, (m.value ->> 'media_id')::uuid, m.value ->> 'alt_text',
      m.value -> 'crop', CASE WHEN p_element ? 'card' THEN 'card' ELSE 'attachment' END
    FROM jsonb_array_elements(app.sent_media(p_element)) WITH ORDINALITY AS m (value, ord);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.post_edit_apply_variant(p_ws uuid, p_variant uuid, p_element jsonb) OWNER TO shoutory_definer;

-- A network's edit sends the first part's text and the settings it takes. Anything else would be stored here
-- and reported as edited, while the network kept the old one.
CREATE FUNCTION app.post_edit_unsent(p_ws uuid, p_variant uuid, p_element jsonb, p_takes jsonb) RETURNS text[]
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  SELECT coalesce(array_agg(d.field), '{}')
    FROM app.post_variants AS v
    CROSS JOIN LATERAL (SELECT coalesce(nullif(p_element -> 'settings', 'null'), '{}') AS settings) AS g
    CROSS JOIN LATERAL (
      SELECT 'post_type' AS field WHERE coalesce(p_element ->> 'post_type', 'text') IS DISTINCT FROM v.post_type
      UNION ALL SELECT 'parts'
        WHERE coalesce(nullif(p_element -> 'parts', 'null'), '[]') IS DISTINCT FROM v.parts
      UNION ALL SELECT 'card'
        WHERE nullif(p_element -> 'card', 'null') IS DISTINCT FROM nullif(v.card, 'null')
      UNION ALL SELECT 'media'
        WHERE (SELECT jsonb_agg(jsonb_build_array((m.value ->> 'media_id')::uuid, m.value ->> 'alt_text',
              nullif(m.value -> 'crop', 'null')) ORDER BY m.ord)
            FROM jsonb_array_elements(app.sent_media(p_element)) WITH ORDINALITY AS m (value, ord))
          IS DISTINCT FROM (SELECT jsonb_agg(jsonb_build_array(pm.media_id, pm.alt_text, nullif(pm.crop, 'null'))
              ORDER BY pm.position)
            FROM app.post_media AS pm WHERE pm.workspace_id = v.workspace_id AND pm.variant_id = v.id)
      UNION ALL SELECT 'settings.' || k.name
        FROM (SELECT jsonb_object_keys(g.settings) UNION SELECT jsonb_object_keys(v.settings)) AS k (name)
        WHERE g.settings -> k.name IS DISTINCT FROM v.settings -> k.name
          AND NOT coalesce(p_takes, '[]') ? k.name
    ) AS d
    WHERE v.workspace_id = p_ws AND v.id = p_variant
$$;

ALTER FUNCTION app.post_edit_unsent(p_ws uuid, p_variant uuid, p_element jsonb, p_takes jsonb) OWNER TO shoutory_definer;

CREATE FUNCTION app.post_guard_variant(workspace_id uuid, variant_id uuid, dropped boolean) RETURNS boolean
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  state text;
  sent timestamptz;
  client_hold timestamptz;
  restore_hold timestamptz;
BEGIN
  SELECT v.schedule_state, v.published_at, v.held_at, v.restore_held_at
    INTO state, sent, client_hold, restore_hold FROM app.post_variants AS v
    WHERE v.workspace_id = post_guard_variant.workspace_id AND v.id = post_guard_variant.variant_id;
  -- A target that may have gone out keeps its mark: dropping it would lose that.
  IF dropped AND restore_hold IS NOT NULL THEN
    RAISE EXCEPTION 'post: held_by_restore' USING ERRCODE = 'SH409';
  END IF;
  IF dropped AND client_hold IS NOT NULL THEN
    RAISE EXCEPTION 'post: held_by_client' USING ERRCODE = 'SH409';
  END IF;
  IF state IN ('held', 'in_progress') OR EXISTS (SELECT 1 FROM app.operations AS o
      WHERE o.workspace_id = post_guard_variant.workspace_id AND o.variant_id = post_guard_variant.variant_id
        AND o.state NOT IN ('published', 'failed', 'cancelled', 'missed', 'superseded_after_unknown_outcome')) THEN
    RAISE EXCEPTION 'post: post_in_flight' USING ERRCODE = 'SH409';
  END IF;
  IF dropped AND EXISTS (SELECT 1 FROM app.operations AS o
      WHERE o.workspace_id = post_guard_variant.workspace_id AND o.variant_id = post_guard_variant.variant_id) THEN
    RAISE EXCEPTION 'post: variant_has_history' USING ERRCODE = 'SH409';
  END IF;
  IF sent IS NOT NULL OR EXISTS (SELECT 1 FROM app.operations AS o
      WHERE o.workspace_id = post_guard_variant.workspace_id AND o.variant_id = post_guard_variant.variant_id
        AND o.kind = 'publish' AND o.state = 'published') THEN
    RAISE EXCEPTION 'post: use_edit' USING ERRCODE = 'SH409';
  END IF;
  -- Dropping it would stop the send without a word.
  IF dropped AND state IN ('scheduled', 'needs_approval', 'approved') THEN
    RAISE EXCEPTION 'post: channel_still_scheduled' USING ERRCODE = 'SH409';
  END IF;
  IF state <> 'settled' OR dropped THEN
    RETURN false;
  END IF;
  UPDATE app.post_variants AS v SET frozen_version_id = NULL
    WHERE v.workspace_id = post_guard_variant.workspace_id AND v.id = post_guard_variant.variant_id;
  RETURN true;
END
$$;

ALTER FUNCTION app.post_guard_variant(workspace_id uuid, variant_id uuid, dropped boolean) OWNER TO shoutory_definer;

CREATE FUNCTION app.post_labels_set(workspace_id uuid, post_id uuid, label_ids uuid[], keep boolean DEFAULT false) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  wanted uuid[];
  held integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'post_labels_set', true);
  PERFORM app.media_caller(post_labels_set.workspace_id, 3, false);
  IF post_labels_set.label_ids IS NULL OR EXISTS (SELECT 1 FROM unnest(post_labels_set.label_ids) AS x WHERE x IS NULL) THEN
    RAISE EXCEPTION 'label: the label list is out of bounds' USING ERRCODE = '22023';
  END IF;
  PERFORM 1 FROM app.posts AS p
    WHERE p.workspace_id = post_labels_set.workspace_id AND p.id = post_labels_set.post_id AND p.deleted_at IS NULL
    FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'label: refused' USING ERRCODE = '42501';
  END IF;
  -- Read under the post's lock, so that two additions at once both stay.
  SELECT coalesce(array_agg(DISTINCT x ORDER BY x), '{}') INTO wanted FROM (
    SELECT unnest(post_labels_set.label_ids) AS x
    UNION ALL
    SELECT j.label_id FROM app.post_labels AS j
      WHERE post_labels_set.keep AND j.workspace_id = post_labels_set.workspace_id
        AND j.post_id = post_labels_set.post_id) AS given;
  IF cardinality(wanted) > 10 THEN
    RAISE EXCEPTION 'label: post_label_cap' USING ERRCODE = '53400';
  END IF;
  SELECT count(*) INTO held FROM (
    SELECT l.id FROM app.labels AS l
      WHERE l.workspace_id = post_labels_set.workspace_id AND l.id = ANY (wanted)
      ORDER BY l.id FOR KEY SHARE) AS locked;
  IF held <> cardinality(wanted) THEN
    RAISE EXCEPTION 'label: refused' USING ERRCODE = '42501';
  END IF;
  DELETE FROM app.post_labels AS j
    WHERE j.workspace_id = post_labels_set.workspace_id AND j.post_id = post_labels_set.post_id
      AND NOT (j.label_id = ANY (wanted));
  INSERT INTO app.post_labels (workspace_id, post_id, label_id)
    SELECT post_labels_set.workspace_id, post_labels_set.post_id, x FROM unnest(wanted) AS x
    ON CONFLICT DO NOTHING;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.post_labels_set(workspace_id uuid, post_id uuid, label_ids uuid[], keep boolean) OWNER TO shoutory_definer;

CREATE FUNCTION app.post_media_guard() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  was text;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.workspace_id = OLD.workspace_id AND NEW.media_id = OLD.media_id THEN
    RETURN NEW;
  END IF;
  PERFORM set_config('app.job_purpose', 'post_media_guard', true);
  SELECT a.state INTO was FROM app.media_assets AS a
    WHERE a.workspace_id = NEW.workspace_id AND a.id = NEW.media_id FOR SHARE;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  IF was IS DISTINCT FROM 'ready' THEN
    RAISE EXCEPTION 'post: media_unavailable' USING ERRCODE = 'SH422';
  END IF;
  RETURN NEW;
END
$$;

ALTER FUNCTION app.post_media_guard() OWNER TO shoutory_definer;

-- Posts are written by many definers, so the events of a post come from the row itself, in the same transaction.
CREATE FUNCTION app.post_events() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  about constant jsonb := jsonb_build_object('post_id', NEW.id, 'state', NEW.status);
BEGIN
  PERFORM set_config('app.job_purpose', 'post_events', true);
  IF TG_NAME = 'post_events' THEN
    IF TG_OP = 'INSERT' THEN
      INSERT INTO app.outbox (workspace_id, type, payload) VALUES (NEW.workspace_id, 'post.created', about);
    END IF;
    IF NEW.status = 'partially_published' AND (TG_OP = 'INSERT' OR OLD.status <> NEW.status) THEN
      INSERT INTO app.outbox (workspace_id, type, payload)
        VALUES (NEW.workspace_id, 'post.partially_published', about);
    END IF;
  -- Run at commit: a post sent on to review in the same transaction was never scheduled, and it is said once.
  ELSIF EXISTS (SELECT 1 FROM app.posts AS p
        WHERE p.workspace_id = NEW.workspace_id AND p.id = NEW.id AND p.status = 'scheduled')
      AND NOT EXISTS (SELECT 1 FROM app.outbox AS o
        WHERE o.workspace_id = NEW.workspace_id AND o.xid = pg_current_xact_id() AND o.created_at >= now()
          AND o.type = 'post.scheduled' AND o.payload ->> 'post_id' = NEW.id::text) THEN
    INSERT INTO app.outbox (workspace_id, type, payload) VALUES (NEW.workspace_id, 'post.scheduled', about);
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN NULL;
END
$$;

ALTER FUNCTION app.post_events() OWNER TO shoutory_definer;

-- A copy is queued with its pending row, so it is queued once, however often a post that sends it is saved.
CREATE FUNCTION app.media_fits_queue(p_ws uuid, p_snapshot jsonb) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $_$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'media_fit_queue', true);
  -- A copy that failed by our own time-out or crash is asked for again; a refusal of the file itself stays.
  WITH again AS (
    UPDATE app.media_derivatives AS d SET state = 'pending', error = NULL
      -- The fenced step makes the uuid first: row security keeps a cast inside the match out of an index.
      FROM (SELECT (x.item ->> 'key')::uuid AS media_id, x.item ->> 'value' AS profile
        FROM jsonb_path_query(p_snapshot, '$.resolved.variants[*].fit.keyvalue()') AS x (item) OFFSET 0) AS f
      WHERE d.workspace_id = p_ws AND d.media_id = f.media_id AND d.profile = f.profile
        AND d.state = 'failed' AND d.error = 'processing_failed'
      RETURNING d.media_id, d.profile),
  made AS (
    INSERT INTO app.media_derivatives (workspace_id, media_id, profile, object_key)
      SELECT DISTINCT a.workspace_id, a.id, f.profile,
          'ws/' || a.workspace_id::text || '/' || a.id::text || '/1/' || f.profile
        FROM (SELECT (x.item ->> 'key')::uuid AS media_id, x.item ->> 'value' AS profile
            FROM jsonb_path_query(p_snapshot, '$.resolved.variants[*].fit.keyvalue()') AS x (item) OFFSET 0) AS f
          CROSS JOIN LATERAL (SELECT y.workspace_id, y.id FROM app.media_assets AS y
            WHERE y.workspace_id = p_ws AND y.id = f.media_id OFFSET 0) AS a
        ORDER BY 2, 3
      ON CONFLICT DO NOTHING
      RETURNING media_id, profile)
  INSERT INTO app.outbox (workspace_id, type, payload)
    SELECT p_ws, 'media.fit', jsonb_build_object('media_id', m.media_id, 'profile', m.profile)
      FROM (SELECT * FROM made UNION ALL SELECT * FROM again) AS m;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$_$;

ALTER FUNCTION app.media_fits_queue(p_ws uuid, p_snapshot jsonb) OWNER TO shoutory_definer;

CREATE FUNCTION app.queue_media_fits() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
BEGIN
  PERFORM app.media_fits_queue(NEW.workspace_id, NEW.snapshot);
  RETURN NEW;
END
$$;

ALTER FUNCTION app.queue_media_fits() OWNER TO shoutory_definer;

CREATE FUNCTION app.post_publish_now(workspace_id uuid, post_id uuid, chosen_variants uuid[], expected_version uuid, ask boolean DEFAULT false) RETURNS TABLE(variant_ids uuid[], outcome text, request_id uuid)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  zone text;
  moment constant timestamptz := clock_timestamp();
BEGIN
  PERFORM set_config('app.job_purpose', 'post_schedule', true);
  SELECT w.default_tz INTO zone FROM app.workspaces AS w WHERE w.id = post_publish_now.workspace_id;
  RETURN QUERY SELECT s.variant_ids, s.outcome, s.request_id FROM app.post_schedule(post_publish_now.workspace_id,
    post_publish_now.post_id, post_publish_now.chosen_variants,
    (moment AT TIME ZONE coalesce(zone, 'UTC'))::timestamp, coalesce(zone, 'UTC'), moment, true,
    post_publish_now.expected_version, NULL, post_publish_now.ask) AS s;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.post_publish_now(workspace_id uuid, post_id uuid, chosen_variants uuid[], expected_version uuid, ask boolean) OWNER TO shoutory_definer;

CREATE FUNCTION app.post_release(workspace_id uuid, post_id uuid) RETURNS uuid[]
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
#variable_conflict use_column
DECLARE
  prior text := current_setting('app.job_purpose', true);
  current_version uuid;
  marked uuid[];
  r record;
BEGIN
  PERFORM set_config('app.job_purpose', 'post_release', true);
  IF app.principal_kind() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'post: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM app.media_caller(post_release.workspace_id, 3, false);
  PERFORM app.approval_lock_open(post_release.workspace_id, post_release.post_id);
  SELECT p.current_version_id INTO current_version FROM app.posts AS p
    WHERE p.workspace_id = post_release.workspace_id AND p.id = post_release.post_id AND p.deleted_at IS NULL
    FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'post: refused' USING ERRCODE = '42501';
  END IF;
  SELECT coalesce(array_agg(l.id), '{}') INTO marked FROM (SELECT v.id FROM app.post_variants AS v
    WHERE v.workspace_id = post_release.workspace_id AND v.post_id = post_release.post_id AND v.held_at IS NOT NULL
    ORDER BY v.id FOR NO KEY UPDATE) AS l;
  PERFORM app.approval_lock_grants(post_release.workspace_id, post_release.post_id);
  -- All or nothing: the first channel that cannot go out as approved refuses the whole post. One still waiting for a
  -- later step only loses the mark.
  FOR r IN SELECT v.id, v.channel_id, v.locale, v.schedule_state, v.due_at, v.publish_now, v.frozen_version_id
      FROM app.post_variants AS v
      WHERE v.workspace_id = post_release.workspace_id AND v.id = ANY (marked) AND v.schedule_state <> 'needs_approval'
      ORDER BY v.id
  LOOP
    IF r.schedule_state = 'scheduled' AND app.post_variant_changed(post_release.workspace_id, r.channel_id, r.locale,
        r.frozen_version_id, current_version) THEN
      RAISE EXCEPTION 'post: held_has_changes' USING ERRCODE = 'SH409';
    ELSIF r.schedule_state <> 'scheduled' OR r.publish_now OR r.due_at IS NULL OR r.due_at <= clock_timestamp()
        OR (app.approval_needs_grant(post_release.workspace_id, r.id, 'publish') AND NOT EXISTS (
          SELECT 1 FROM app.approval_grants AS g
          WHERE g.workspace_id = post_release.workspace_id AND g.variant_id = r.id AND g.kind = 'publish'
            AND g.consumed_at IS NULL AND g.revoked_at IS NULL
            AND g.fingerprint = app.approval_fingerprint_for(post_release.workspace_id, r.id, 'publish', NULL))) THEN
      RAISE EXCEPTION 'post: pick_new_time' USING ERRCODE = 'SH409';
    END IF;
  END LOOP;
  UPDATE app.post_variants AS v SET held_at = NULL, held_by_contact = NULL, admit_skip_until = NULL,
      updated_at = clock_timestamp()
    WHERE v.workspace_id = post_release.workspace_id AND v.id = ANY (marked);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN marked;
END
$$;

ALTER FUNCTION app.post_release(workspace_id uuid, post_id uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.post_reschedule(p_ws uuid, p_variant uuid, p_args jsonb) RETURNS TABLE(variant_ids uuid[], outcome text, request_id uuid)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  pid uuid;
  locked uuid[];
  made uuid;
  resets boolean;
BEGIN
  PERFORM set_config('app.job_purpose', 'post_reschedule', true);
  PERFORM app.media_caller(p_ws, 3, false);
  PERFORM app.agent_policy_hold(p_ws);
  IF jsonb_typeof(p_args) = 'object' AND jsonb_exists(p_args, 'operation_id') THEN
    RAISE EXCEPTION 'post: refused' USING ERRCODE = '22023';
  END IF;
  SELECT v.post_id INTO pid FROM app.post_variants AS v
    WHERE v.workspace_id = p_ws AND v.id = p_variant;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'post: refused' USING ERRCODE = '42501';
  END IF;
  locked := app.approval_lock_open(p_ws, pid);
  resets := app.post_needs_approval(p_ws, pid) OR app.post_move_holds(p_ws, pid);
  PERFORM app.reschedule_target(p_ws, p_variant,
    CASE WHEN jsonb_typeof(p_args) = 'object' THEN p_args - 'confirm_approval_reset' ELSE p_args END, false);
  PERFORM app.approval_ask_for_move(p_ws, pid, ARRAY[p_variant]);
  -- Asked after the move, whose refusal then comes first: nobody is asked to confirm what cannot be done. The raise
  -- takes the move back.
  IF resets AND p_args ->> 'confirm_approval_reset' IS DISTINCT FROM 'true' THEN
    RAISE EXCEPTION 'post: approval_reset_needs_confirm' USING ERRCODE = 'SH409';
  END IF;
  made := app.approval_resubmit(p_ws, pid, locked, ARRAY[p_variant], 'rescheduled');
  variant_ids := ARRAY[p_variant];
  outcome := CASE WHEN made IS NULL THEN 'scheduled' ELSE 'needs_approval' END;
  request_id := made;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN NEXT;
END
$$;

ALTER FUNCTION app.post_reschedule(p_ws uuid, p_variant uuid, p_args jsonb) OWNER TO shoutory_definer;

-- A time is part of what is approved: whoever moves a post that no approval covers yet, and would have to wait for one
-- to send it, holds it. A post that waits only for a budget counts as not covered.
CREATE FUNCTION app.post_move_holds(p_ws uuid, p_post uuid) RETURNS boolean
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  RETURN app.approval_coverage(p_ws, p_post, 'publish', app.principal_id()) <> 'none'
    AND NOT app.approval_covers(p_ws, p_post);
END
$$;

ALTER FUNCTION app.post_move_holds(p_ws uuid, p_post uuid) OWNER TO shoutory_definer;

-- Asked after the move, for the whole post.
CREATE FUNCTION app.approval_ask_for_move(p_ws uuid, p_post uuid, p_moved uuid[]) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF NOT app.post_move_holds(p_ws, p_post) THEN
    RETURN;
  END IF;
  IF EXISTS (SELECT 1 FROM app.post_variants AS v WHERE v.workspace_id = p_ws AND v.post_id = p_post
      AND v.schedule_state IN ('scheduled', 'needs_approval') AND v.restore_held_at IS NULL
      AND v.id <> ALL (p_moved)) THEN
    RAISE EXCEPTION 'post: approval_whole_post' USING ERRCODE = 'SH409';
  END IF;
  PERFORM app.approval_ask_set(p_ws, p_post, false);
END
$$;

ALTER FUNCTION app.approval_ask_for_move(p_ws uuid, p_post uuid, p_moved uuid[]) OWNER TO shoutory_definer;

-- Moves every target of a post that has not gone out to the new times given for them, and asks for approval once.
-- The caller says the earliest waiting time it saw, so a repeated or a second call moves nothing.
CREATE FUNCTION app.post_shift(p_ws uuid, p_post uuid, p_first timestamp with time zone, p_targets jsonb, p_confirm boolean) RETURNS TABLE(outcome text, request_id uuid)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  who constant uuid := app.principal_id();
  locked uuid[];
  waiting uuid[];
  given uuid[];
  earliest timestamp with time zone;
  made uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'post_reschedule', true);
  PERFORM app.media_caller(p_ws, 3, false);
  IF app.principal_kind() = 'service' THEN
    PERFORM app.agent_decider(p_ws, 'posts:schedule');
  END IF;
  PERFORM app.agent_policy_hold(p_ws);
  IF jsonb_typeof(p_targets) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'post: refused' USING ERRCODE = '42501';
  END IF;
  locked := app.approval_lock_open(p_ws, p_post);
  PERFORM 1 FROM app.posts AS p WHERE p.workspace_id = p_ws AND p.id = p_post AND p.deleted_at IS NULL
    FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'post: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM app.post_variants AS v WHERE v.workspace_id = p_ws AND v.post_id = p_post
    ORDER BY v.id FOR NO KEY UPDATE;
  SELECT coalesce(array_agg(v.id ORDER BY v.id), '{}'), min(v.due_at) INTO waiting, earliest
    FROM app.post_variants AS v
    WHERE v.workspace_id = p_ws AND v.post_id = p_post AND v.schedule_state NOT IN ('draft', 'settled');
  IF cardinality(waiting) = 0 THEN
    RAISE EXCEPTION 'post: post_not_scheduled' USING ERRCODE = 'SH409';
  END IF;
  SELECT coalesce(array_agg((t.value ->> 'variant_id')::uuid ORDER BY (t.value ->> 'variant_id')::uuid), '{}')
    INTO given FROM jsonb_array_elements(p_targets) AS t (value);
  IF given IS DISTINCT FROM waiting
      OR date_trunc('milliseconds', earliest) IS DISTINCT FROM date_trunc('milliseconds', p_first) THEN
    RAISE EXCEPTION 'post: version_changed' USING ERRCODE = 'SH409';
  END IF;
  -- A send that was admitted is another author's to move only for someone who may resolve it.
  IF NOT app.has_permission(p_ws, who, 'publish.resolve') AND EXISTS (SELECT 1 FROM app.post_variants AS v
        JOIN app.posts AS p ON p.workspace_id = v.workspace_id AND p.id = v.post_id
        JOIN app.operations AS o ON o.workspace_id = v.workspace_id AND o.variant_id = v.id
      WHERE v.workspace_id = p_ws AND v.id = ANY (waiting) AND v.schedule_state NOT IN ('scheduled', 'needs_approval')
        AND NOT (p.author_kind = 'user' AND p.author_id = who)) THEN
    RAISE EXCEPTION 'post: publish_resolve_needed' USING ERRCODE = 'SH403';
  END IF;
  IF (app.post_needs_approval(p_ws, p_post) OR app.post_move_holds(p_ws, p_post)) AND p_confirm IS NOT TRUE THEN
    RAISE EXCEPTION 'post: approval_reset_needs_confirm' USING ERRCODE = 'SH409';
  END IF;
  PERFORM app.reschedule_target(p_ws, (t.value ->> 'variant_id')::uuid, t.value - 'variant_id', false)
    FROM jsonb_array_elements(p_targets) AS t (value)
    ORDER BY (t.value ->> 'variant_id')::uuid;
  PERFORM app.approval_ask_for_move(p_ws, p_post, waiting);
  made := app.approval_resubmit(p_ws, p_post, locked, waiting, 'rescheduled');
  outcome := CASE WHEN made IS NULL THEN 'scheduled' ELSE 'needs_approval' END;
  request_id := made;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN NEXT;
END
$$;

ALTER FUNCTION app.post_shift(p_ws uuid, p_post uuid, p_first timestamp with time zone, p_targets jsonb, p_confirm boolean) OWNER TO shoutory_definer;

CREATE FUNCTION app.post_restore(workspace_id uuid, post_id uuid, expected_version uuid, source_version uuid) RETURNS TABLE(outcome text, version_id uuid, pending_changes uuid[])
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  old record;
  locked uuid[];
  written record;
BEGIN
  PERFORM set_config('app.job_purpose', 'post_restore', true);
  PERFORM app.media_caller(post_restore.workspace_id, 3, false);
  -- Versions never change, so the source is read before the post is locked.
  SELECT v.snapshot, v.snapshot_hash INTO old FROM app.post_versions AS v
    WHERE v.id = post_restore.source_version AND v.workspace_id = post_restore.workspace_id
      AND v.post_id = post_restore.post_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'post: refused' USING ERRCODE = '42501';
  END IF;
  locked := app.approval_lock_open(post_restore.workspace_id, post_restore.post_id);
  SELECT w.* INTO written FROM app.post_write_version(post_restore.workspace_id, post_restore.post_id,
    post_restore.expected_version, old.snapshot, old.snapshot_hash, 'save') AS w;
  IF written.outcome = 'ok' THEN
    PERFORM app.approval_edit_supersede(post_restore.workspace_id, post_restore.post_id, locked);
  END IF;
  RETURN QUERY SELECT written.outcome, written.version_id, written.pending_changes;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.post_restore(workspace_id uuid, post_id uuid, expected_version uuid, source_version uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.post_save(workspace_id uuid, post_id uuid, expected_version uuid, snapshot jsonb, snapshot_hash bytea) RETURNS TABLE(outcome text, version_id uuid, pending_changes uuid[])
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  locked uuid[];
  written record;
BEGIN
  PERFORM set_config('app.job_purpose', 'post_save', true);
  PERFORM app.media_caller(post_save.workspace_id, 3, false);
  locked := app.approval_lock_open(post_save.workspace_id, post_save.post_id);
  SELECT w.* INTO written FROM app.post_write_version(post_save.workspace_id, post_save.post_id,
    post_save.expected_version, post_save.snapshot, post_save.snapshot_hash, 'save') AS w;
  IF written.outcome = 'ok' THEN
    PERFORM app.approval_edit_supersede(post_save.workspace_id, post_save.post_id, locked);
  END IF;
  RETURN QUERY SELECT written.outcome, written.version_id, written.pending_changes;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.post_save(workspace_id uuid, post_id uuid, expected_version uuid, snapshot jsonb, snapshot_hash bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.post_schedule(workspace_id uuid, post_id uuid, chosen_variants uuid[], local_due timestamp without time zone, due_tz text, due_at timestamp with time zone, publish_now boolean, expected_version uuid, due_disambiguation text, ask boolean DEFAULT false, confirm_hold_release boolean DEFAULT false) RETURNS TABLE(variant_ids uuid[], outcome text, request_id uuid, released uuid[])
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  locked uuid[];
  picked uuid[];
  everyone uuid[];
  made uuid;
  saver uuid;
  held boolean := false;
  asked uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'post_schedule', true);
  PERFORM app.media_caller(post_schedule.workspace_id, 3, false);
  PERFORM app.agent_policy_hold(post_schedule.workspace_id);
  IF post_schedule.publish_now THEN
    PERFORM app.agent_gate(post_schedule.workspace_id, 'publish_now');
  END IF;
  locked := app.approval_lock_open(post_schedule.workspace_id, post_schedule.post_id);
  picked := app.post_schedule_apply(post_schedule.workspace_id, post_schedule.post_id,
    post_schedule.chosen_variants, post_schedule.local_due, post_schedule.due_tz, post_schedule.due_at,
    post_schedule.publish_now, post_schedule.expected_version, post_schedule.due_disambiguation,
    post_schedule.confirm_hold_release);
  -- Past the call above a hold is left only where the caller was allowed to lift it. The lifted ones are answered,
  -- so that the route audits them with the request.
  WITH freed AS (
    UPDATE app.post_variants AS v SET held_at = NULL, held_by_contact = NULL
      WHERE v.workspace_id = post_schedule.workspace_id AND v.id = ANY (picked) AND v.held_at IS NOT NULL
      RETURNING v.id)
  SELECT coalesce(array_agg(f.id ORDER BY f.id), '{}') INTO released FROM freed AS f;
  -- A sender whose own writing would wait, sending somebody else's that would not, is held as if they had asked.
  IF NOT post_schedule.ask THEN
    SELECT f.created_by INTO saver FROM app.post_versions AS f
      WHERE f.workspace_id = post_schedule.workspace_id AND f.id = post_schedule.expected_version;
    held := app.approval_coverage(post_schedule.workspace_id, post_schedule.post_id, 'publish',
        app.principal_id()) <> 'none'
      AND app.approval_coverage(post_schedule.workspace_id, post_schedule.post_id, 'publish', saver) = 'none';
  END IF;
  IF post_schedule.ask OR held THEN
    -- One request is asked for the whole post, so no channel that is still to go out may be left beside it. One a
    -- restore holds is not going out: it is asked for when it is answered.
    IF EXISTS (SELECT 1 FROM app.post_variants AS v WHERE v.workspace_id = post_schedule.workspace_id
        AND v.post_id = post_schedule.post_id AND v.schedule_state IN ('scheduled', 'needs_approval')
        AND v.restore_held_at IS NULL AND v.id <> ALL (picked)) THEN
      RAISE EXCEPTION 'post: approval_whole_post' USING ERRCODE = 'SH409';
    END IF;
    PERFORM app.approval_ask_set(post_schedule.workspace_id, post_schedule.post_id, post_schedule.ask);
  END IF;
  PERFORM app.approval_supersede(post_schedule.workspace_id, post_schedule.post_id, locked,
    'superseded_by_new_version', 'publish');
  SELECT coalesce(array_agg(v.id ORDER BY v.id), '{}') INTO everyone FROM app.post_variants AS v
    WHERE v.workspace_id = post_schedule.workspace_id AND v.post_id = post_schedule.post_id
      AND (v.id = ANY (picked) OR (v.schedule_state = 'needs_approval' AND v.restore_held_at IS NULL));
  -- Asked before the grants are touched: it may send a channel back to draft.
  asked := app.agent_budget_ask(post_schedule.workspace_id, post_schedule.post_id, post_schedule.expected_version,
    picked);
  PERFORM app.approval_revoke_live(post_schedule.workspace_id, everyone, 'publish', 'resubmitted');
  made := coalesce(app.approval_submit(post_schedule.workspace_id, post_schedule.post_id,
    post_schedule.expected_version, 'publish', everyone, app.principal_id()), asked);
  variant_ids := picked;
  outcome := CASE WHEN made IS NULL THEN 'scheduled' ELSE 'needs_approval' END;
  request_id := made;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN NEXT;
END
$$;

ALTER FUNCTION app.post_schedule(workspace_id uuid, post_id uuid, chosen_variants uuid[], local_due timestamp without time zone, due_tz text, due_at timestamp with time zone, publish_now boolean, expected_version uuid, due_disambiguation text, ask boolean, confirm_hold_release boolean) OWNER TO shoutory_definer;

CREATE FUNCTION app.post_schedule_apply(workspace_id uuid, post_id uuid, chosen_variants uuid[], local_due timestamp without time zone, due_tz text, due_at timestamp with time zone, publish_now boolean, expected_version uuid, due_disambiguation text, confirm_hold_release boolean DEFAULT false) RETURNS uuid[]
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  current_version uuid;
  post_status text;
  held_queue uuid;
  held_slot timestamptz;
  picked uuid[];
  -- Only a signed-in member lifts a hold, and only by saying so.
  lifts constant boolean := coalesce(post_schedule_apply.confirm_hold_release, false)
    AND coalesce(app.principal_kind() = 'user', false);
  by_client boolean;
  by_restore boolean;
  r record;
BEGIN
  PERFORM set_config('app.job_purpose', 'post_schedule', true);
  IF post_schedule_apply.local_due IS NULL OR post_schedule_apply.due_tz IS NULL
      OR post_schedule_apply.due_at IS NULL OR (post_schedule_apply.due_disambiguation IS NOT NULL
      AND post_schedule_apply.due_disambiguation NOT IN ('earlier', 'later')) THEN
    RAISE EXCEPTION 'post: refused' USING ERRCODE = '22023';
  END IF;
  SELECT p.current_version_id, p.status, p.queue_id, p.queue_slot_at
    INTO current_version, post_status, held_queue, held_slot FROM app.posts AS p
    WHERE p.workspace_id = post_schedule_apply.workspace_id AND p.id = post_schedule_apply.post_id
      AND p.deleted_at IS NULL
    FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'post: refused' USING ERRCODE = '42501';
  END IF;
  IF post_status = 'archived' THEN
    RAISE EXCEPTION 'post: post_archived' USING ERRCODE = 'SH409';
  END IF;
  IF current_version IS DISTINCT FROM post_schedule_apply.expected_version THEN
    RAISE EXCEPTION 'post: version_changed' USING ERRCODE = 'SH409';
  END IF;
  IF NOT coalesce(post_schedule_apply.publish_now, false) AND post_schedule_apply.due_at <= clock_timestamp() THEN
    RAISE EXCEPTION 'post: in_the_past' USING ERRCODE = 'SH422';
  END IF;
  SELECT coalesce(array_agg(v.id ORDER BY v.id), '{}') INTO picked FROM app.post_variants AS v
    WHERE v.workspace_id = post_schedule_apply.workspace_id AND v.post_id = post_schedule_apply.post_id
      AND (post_schedule_apply.chosen_variants IS NULL OR v.id = ANY (post_schedule_apply.chosen_variants));
  IF cardinality(picked) = 0 OR (post_schedule_apply.chosen_variants IS NOT NULL
      AND cardinality(picked) <> (SELECT count(DISTINCT x) FROM unnest(post_schedule_apply.chosen_variants) AS x)) THEN
    RAISE EXCEPTION 'post: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM app.post_variants AS v
    WHERE v.workspace_id = post_schedule_apply.workspace_id AND v.id = ANY (picked)
    ORDER BY v.id FOR NO KEY UPDATE;
  -- What a restore holds may already have gone out, so it is answered first, with a client's hold named beside it.
  -- The one confirmation lifts both, but a restore's only on a target the request names: one press never sends to a
  -- channel nobody looked at.
  SELECT bool_or(v.held_at IS NOT NULL), bool_or(v.restore_held_at IS NOT NULL) INTO by_client, by_restore
    FROM app.post_variants AS v
    WHERE v.workspace_id = post_schedule_apply.workspace_id AND v.id = ANY (picked);
  IF by_restore AND (NOT lifts OR post_schedule_apply.chosen_variants IS NULL) THEN
    RAISE EXCEPTION 'post: held_by_restore'
      USING ERRCODE = 'SH409', DETAIL = CASE WHEN by_client THEN 'held_by_client' ELSE '' END;
  ELSIF by_client AND NOT lifts THEN
    RAISE EXCEPTION 'post: held_by_client' USING ERRCODE = 'SH409';
  END IF;
  FOR r IN
    SELECT v.id, v.schedule_state, v.published_at, c.connection_state,
        EXISTS (SELECT 1 FROM app.operations AS o WHERE o.workspace_id = v.workspace_id AND o.variant_id = v.id
          AND o.state NOT IN ('published', 'failed', 'cancelled', 'missed', 'superseded_after_unknown_outcome')) AS busy
      FROM app.post_variants AS v
      JOIN app.channels AS c ON c.workspace_id = v.workspace_id AND c.id = v.channel_id
      WHERE v.workspace_id = post_schedule_apply.workspace_id AND v.id = ANY (picked) ORDER BY v.id
  LOOP
    IF r.busy OR r.schedule_state IN ('held', 'in_progress') THEN
      RAISE EXCEPTION 'post: post_in_flight' USING ERRCODE = 'SH409';
    ELSIF r.published_at IS NOT NULL THEN
      RAISE EXCEPTION 'post: use_edit' USING ERRCODE = 'SH409';
    ELSIF r.connection_state NOT IN ('connected', 'disabled') THEN
      RAISE EXCEPTION 'post: channel_not_connected' USING ERRCODE = 'SH409';
    END IF;
  END LOOP;
  UPDATE app.post_versions AS f SET kind = 'scheduled'
    WHERE f.workspace_id = post_schedule_apply.workspace_id AND f.id = current_version
      AND f.kind IN ('autosave', 'save');
  IF held_queue IS NOT NULL AND post_schedule_apply.due_at IS DISTINCT FROM held_slot THEN
    PERFORM app.release_queue_slot(post_schedule_apply.workspace_id, post_schedule_apply.post_id, picked);
  END IF;
  UPDATE app.post_variants AS v SET schedule_state = 'scheduled', frozen_version_id = current_version,
      local_due = post_schedule_apply.local_due, due_tz = post_schedule_apply.due_tz,
      due_at = post_schedule_apply.due_at, due_disambiguation = post_schedule_apply.due_disambiguation,
      publish_now = coalesce(post_schedule_apply.publish_now, false), admit_skip_until = NULL, restore_held_at = NULL,
      sent_by_agent = CASE WHEN app.principal_kind() = 'service' AND app.service_kind() IN ('api_key', 'oauth_client')
        THEN app.principal_id() END,
      updated_at = clock_timestamp()
    WHERE v.workspace_id = post_schedule_apply.workspace_id AND v.id = ANY (picked);
  UPDATE app.posts AS p SET status = 'scheduled', updated_at = clock_timestamp()
    WHERE p.workspace_id = post_schedule_apply.workspace_id AND p.id = post_schedule_apply.post_id;
  PERFORM app.agent_units_sync(post_schedule_apply.workspace_id, post_schedule_apply.post_id);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN picked;
END
$$;

ALTER FUNCTION app.post_schedule_apply(workspace_id uuid, post_id uuid, chosen_variants uuid[], local_due timestamp without time zone, due_tz text, due_at timestamp with time zone, publish_now boolean, expected_version uuid, due_disambiguation text, confirm_hold_release boolean) OWNER TO shoutory_definer;

CREATE FUNCTION app.post_unschedule(workspace_id uuid, post_id uuid, variant_ids uuid[]) RETURNS uuid[]
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  picked uuid[];
  locked uuid[];
  sent boolean;
  r record;
BEGIN
  PERFORM set_config('app.job_purpose', 'post_unschedule', true);
  PERFORM app.media_caller(post_unschedule.workspace_id, 3, false);
  PERFORM app.agent_policy_hold(post_unschedule.workspace_id);
  locked := app.approval_lock_held(post_unschedule.workspace_id, post_unschedule.post_id);
  PERFORM 1 FROM app.posts AS p
    WHERE p.workspace_id = post_unschedule.workspace_id AND p.id = post_unschedule.post_id AND p.deleted_at IS NULL
    FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'post: refused' USING ERRCODE = '42501';
  END IF;
  SELECT coalesce(array_agg(v.id ORDER BY v.id), '{}') INTO picked FROM app.post_variants AS v
    WHERE v.workspace_id = post_unschedule.workspace_id AND v.post_id = post_unschedule.post_id
      AND (post_unschedule.variant_ids IS NULL OR v.id = ANY (post_unschedule.variant_ids));
  IF cardinality(picked) = 0 OR (post_unschedule.variant_ids IS NOT NULL
      AND cardinality(picked) <> (SELECT count(DISTINCT x) FROM unnest(post_unschedule.variant_ids) AS x)) THEN
    RAISE EXCEPTION 'post: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM app.post_variants AS v WHERE v.workspace_id = post_unschedule.workspace_id AND v.id = ANY (picked)
    ORDER BY v.id FOR NO KEY UPDATE;
  -- A draft has nothing to stop and a published channel is edited, so both are passed over.
  SELECT coalesce(array_agg(v.id ORDER BY v.id) FILTER (WHERE NOT s.out AND v.schedule_state <> 'draft'), '{}'),
      coalesce(bool_or(s.out), false)
    INTO picked, sent FROM app.post_variants AS v
    CROSS JOIN LATERAL (SELECT v.published_at IS NOT NULL OR EXISTS (SELECT 1 FROM app.operations AS o
      WHERE o.workspace_id = v.workspace_id AND o.variant_id = v.id
        AND (o.state = 'published' OR o.effect = 'confirmed')) AS out) AS s
    WHERE v.workspace_id = post_unschedule.workspace_id AND v.id = ANY (picked);
  IF cardinality(picked) = 0 AND sent THEN
    RAISE EXCEPTION 'post: use_edit' USING ERRCODE = 'SH409';
  ELSIF cardinality(picked) = 0 THEN
    RAISE EXCEPTION 'post: post_not_scheduled' USING ERRCODE = 'SH409';
  ELSIF EXISTS (SELECT 1 FROM app.post_variants AS v WHERE v.workspace_id = post_unschedule.workspace_id
      AND v.id = ANY (picked) AND v.schedule_state NOT IN ('scheduled', 'needs_approval', 'in_progress', 'held')) THEN
    RAISE EXCEPTION 'post: post_in_flight' USING ERRCODE = 'SH409';
  END IF;
  PERFORM app.post_require_cancel(post_unschedule.workspace_id, post_unschedule.post_id, picked);
  PERFORM app.approval_unschedule_hold(post_unschedule.workspace_id, locked, picked);
  PERFORM app.release_queue_slot(post_unschedule.workspace_id, post_unschedule.post_id, picked);
  PERFORM app.post_cancel_sends(post_unschedule.workspace_id, picked);
  UPDATE app.post_variants AS v SET schedule_state = 'draft', publish_now = false, frozen_version_id = NULL,
      local_due = NULL, due_tz = NULL, due_at = NULL, due_disambiguation = NULL, updated_at = clock_timestamp()
    WHERE v.workspace_id = post_unschedule.workspace_id AND v.id = ANY (picked);
  FOR r IN SELECT x AS id FROM unnest(picked) AS x ORDER BY x LOOP
    PERFORM app.ledger_rollup(post_unschedule.workspace_id, r.id, NULL);
  END LOOP;
  PERFORM app.agent_budget_ask(post_unschedule.workspace_id, post_unschedule.post_id);
  BEGIN
    PERFORM app.approval_resubmit(post_unschedule.workspace_id, post_unschedule.post_id, locked, '{}', 'unscheduled');
  EXCEPTION WHEN SQLSTATE 'SH409' THEN
    -- A stop is never refused for want of someone to ask: what would have waited for the policy goes to draft.
    IF SQLERRM <> 'approval: no_eligible_approver' THEN
      RAISE;
    END IF;
    PERFORM app.approval_supersede(post_unschedule.workspace_id, post_unschedule.post_id, locked, 'unscheduled',
      'publish');
    PERFORM app.approval_variants_to_draft(post_unschedule.workspace_id, post_unschedule.post_id,
      ARRAY(SELECT v.id FROM app.post_variants AS v WHERE v.workspace_id = post_unschedule.workspace_id
        AND v.post_id = post_unschedule.post_id AND v.schedule_state = 'needs_approval'
        AND NOT EXISTS (SELECT 1 FROM app.approval_requests AS b WHERE b.workspace_id = v.workspace_id
          AND b.post_id = v.post_id AND b.kind = 'budget' AND b.state = 'open'
          AND b.variant_fingerprints ? v.id::text)));
  END;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN picked;
END
$$;

ALTER FUNCTION app.post_unschedule(workspace_id uuid, post_id uuid, variant_ids uuid[]) OWNER TO shoutory_definer;

CREATE FUNCTION app.post_variant_body(element jsonb) RETURNS jsonb
    LANGUAGE sql IMMUTABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  SELECT jsonb_build_object('post_type', coalesce(element ->> 'post_type', 'text'),
    'text', coalesce(element ->> 'text', ''), 'parts', coalesce(nullif(element -> 'parts', 'null'), '[]'),
    'settings', coalesce(nullif(element -> 'settings', 'null'), '{}'),
    'media', coalesce((SELECT jsonb_agg(jsonb_build_object('media_id', (m.value ->> 'media_id')::uuid,
        'alt_text', m.value ->> 'alt_text', 'crop', m.value -> 'crop') ORDER BY m.ord)
      FROM jsonb_array_elements(coalesce(nullif(element -> 'media', 'null'), '[]')) WITH ORDINALITY AS m (value, ord)), '[]'))
    -- Only where there is one, so a variant without a card reads as it did before cards.
    || CASE WHEN jsonb_typeof(element -> 'card') = 'object' THEN jsonb_build_object('card', element -> 'card')
      ELSE '{}'::jsonb END
$$;

ALTER FUNCTION app.post_variant_body(element jsonb) OWNER TO shoutory_definer;

-- The files a variant sends: its own, or the picture of its link card.
CREATE FUNCTION app.sent_media(element jsonb) RETURNS jsonb
    LANGUAGE sql IMMUTABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  SELECT CASE
    WHEN jsonb_typeof(element -> 'card' -> 'image') = 'object'
      THEN jsonb_build_array(jsonb_build_object('media_id', element -> 'card' -> 'image' ->> 'media_id'))
    WHEN jsonb_typeof(element -> 'media') = 'array' THEN element -> 'media'
    ELSE '[]'::jsonb END
$$;

ALTER FUNCTION app.sent_media(element jsonb) OWNER TO shoutory_definer;

CREATE FUNCTION app.post_variant_revoke_grants() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  why constant text := CASE WHEN OLD.local_due IS DISTINCT FROM NEW.local_due
    OR OLD.due_tz IS DISTINCT FROM NEW.due_tz THEN 'schedule_changed' ELSE 'bound_field_changed' END;
  revoked integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  UPDATE app.approval_grants AS g SET revoked_at = clock_timestamp(), revoke_reason = why
    WHERE g.workspace_id = NEW.workspace_id AND g.variant_id = NEW.id AND g.consumed_at IS NULL
      AND g.revoked_at IS NULL;
  GET DIAGNOSTICS revoked = ROW_COUNT;
  IF revoked > 0 THEN
    INSERT INTO app.outbox (workspace_id, type, payload)
      -- One change revokes every channel of a post at one time, and the notice of it is told once.
      VALUES (NEW.workspace_id, 'approval.grant_revoked',
        jsonb_build_object('variant_id', NEW.id, 'reason', why, 'changed_at', transaction_timestamp()));
    IF NEW.schedule_state = 'scheduled' AND (app.approval_budget_held(NEW.workspace_id, NEW.id)
        OR app.approval_coverage(NEW.workspace_id, NEW.post_id, 'publish', (SELECT f.created_by
          FROM app.post_versions AS f JOIN app.posts AS p ON p.workspace_id = f.workspace_id AND p.id = f.post_id
          WHERE f.workspace_id = NEW.workspace_id AND p.id = NEW.post_id
            AND f.id = coalesce(NEW.frozen_version_id, p.current_version_id))) <> 'none') THEN
      NEW.schedule_state := 'needs_approval';
    END IF;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN NEW;
END
$$;

ALTER FUNCTION app.post_variant_revoke_grants() OWNER TO shoutory_definer;

CREATE FUNCTION app.post_variant_stored(workspace_id uuid, variant_id uuid) RETURNS jsonb
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  SELECT app.post_variant_body(jsonb_build_object('post_type', v.post_type, 'text', v."text", 'parts', v.parts,
    'settings', v.settings, 'card', v.card, 'media', coalesce((SELECT jsonb_agg(jsonb_build_object(
        'media_id', m.media_id, 'alt_text', m.alt_text, 'crop', m.crop) ORDER BY m.position)
      FROM app.post_media AS m
      WHERE m.workspace_id = v.workspace_id AND m.variant_id = v.id AND m.role = 'attachment'), '[]')))
  FROM app.post_variants AS v
  WHERE v.workspace_id = post_variant_stored.workspace_id AND v.id = post_variant_stored.variant_id
$$;

ALTER FUNCTION app.post_variant_stored(workspace_id uuid, variant_id uuid) OWNER TO shoutory_definer;

-- Whether one channel's content differs between the version that would be sent and the post's present version.
CREATE FUNCTION app.post_variant_changed(p_ws uuid, p_channel uuid, p_locale text, p_frozen uuid, p_current uuid) RETURNS boolean
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  WITH said AS (
    SELECT f.id, app.post_variant_body(e.value) AS body FROM app.post_versions AS f
      CROSS JOIN LATERAL jsonb_array_elements(f.snapshot -> 'draft' -> 'variants') AS e (value)
      WHERE f.workspace_id = p_ws AND f.id IN (p_frozen, p_current)
        AND lower(e.value ->> 'channel_id') = p_channel::text AND e.value ->> 'locale' IS NOT DISTINCT FROM p_locale)
  SELECT p_frozen IS DISTINCT FROM p_current
    AND (SELECT body FROM said WHERE id = p_frozen) IS DISTINCT FROM (SELECT body FROM said WHERE id = p_current)
$$;

ALTER FUNCTION app.post_variant_changed(p_ws uuid, p_channel uuid, p_locale text, p_frozen uuid, p_current uuid) OWNER TO shoutory_definer;

-- Whether anything still points at a saved version. Such a version outlives the autosave limit and its age: removing
-- it would break the reference, or take an approval request with it.
CREATE FUNCTION app.post_version_named(p_ws uuid, p_post uuid, p_version uuid) RETURNS boolean
    LANGUAGE plpgsql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  RETURN EXISTS (SELECT 1 FROM app.posts AS p
      WHERE p.workspace_id = p_ws AND p.id = p_post AND p.current_version_id = p_version)
    OR EXISTS (SELECT 1 FROM app.post_variants AS v
      WHERE v.workspace_id = p_ws AND v.post_id = p_post AND v.frozen_version_id = p_version)
    OR EXISTS (SELECT 1 FROM app.operations AS o WHERE o.workspace_id = p_ws AND o.frozen_version_id = p_version)
    OR EXISTS (SELECT 1 FROM app.content_comments AS c
      WHERE c.workspace_id = p_ws AND c.post_id = p_post AND c.version_id = p_version)
    OR EXISTS (SELECT 1 FROM app.approval_requests AS r
      WHERE r.workspace_id = p_ws AND r.post_id = p_post AND r.version_id = p_version)
    OR EXISTS (SELECT 1 FROM app.share_link_items AS s
      WHERE s.workspace_id = p_ws AND s.post_id = p_post AND s.version_id = p_version)
    OR EXISTS (SELECT 1 FROM app.client_review_items AS i
      WHERE i.workspace_id = p_ws AND i.post_id = p_post AND i.version_id = p_version)
    OR EXISTS (SELECT 1 FROM app.evergreen_items AS e
      WHERE e.workspace_id = p_ws AND e.post_id = p_post AND e.source_version_id = p_version);
END
$$;

ALTER FUNCTION app.post_version_named(p_ws uuid, p_post uuid, p_version uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.post_write_version(workspace_id uuid, post_id uuid, expected_version uuid, snapshot jsonb, snapshot_hash bytea, kind text) RETURNS TABLE(outcome text, version_id uuid, pending_changes uuid[])
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  current_id uuid;
  status text;
  new_version uuid := uuidv7();
  repeated boolean;
BEGIN
  SELECT p.current_version_id, p.status INTO current_id, status FROM app.posts AS p
    WHERE p.id = post_write_version.post_id AND p.workspace_id = post_write_version.workspace_id
      AND p.deleted_at IS NULL
    FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'post: refused' USING ERRCODE = '42501';
  END IF;
  IF current_id IS DISTINCT FROM post_write_version.expected_version THEN
    -- A write sent again because its answer was lost: the current version is that write, made on the named one.
    SELECT c.id = current_id INTO repeated FROM app.post_versions AS c
      WHERE c.workspace_id = post_write_version.workspace_id AND c.post_id = post_write_version.post_id
        AND c.id = current_id AND c.snapshot_hash = post_write_version.snapshot_hash
        AND c.created_by = app.principal_id()
        AND (SELECT b.id FROM app.post_versions AS b WHERE b.workspace_id = c.workspace_id AND b.post_id = c.post_id
          AND b.version_no < c.version_no ORDER BY b.version_no DESC LIMIT 1) = post_write_version.expected_version;
    IF repeated IS NOT TRUE THEN
      outcome := 'stale';
      version_id := current_id;
      pending_changes := '{}';
      RETURN NEXT;
      RETURN;
    END IF;
    new_version := current_id;
  ELSE
    IF status = 'archived' THEN
      RAISE EXCEPTION 'post: post_archived' USING ERRCODE = 'SH409';
    END IF;
    INSERT INTO app.post_versions (id, workspace_id, post_id, version_no, kind, snapshot, snapshot_hash, created_by)
      SELECT new_version, post_write_version.workspace_id, post_write_version.post_id,
        coalesce(max(v.version_no), 0) + 1, post_write_version.kind, post_write_version.snapshot,
        post_write_version.snapshot_hash, app.principal_id()
      FROM app.post_versions AS v
      WHERE v.workspace_id = post_write_version.workspace_id AND v.post_id = post_write_version.post_id;
    PERFORM app.post_apply_draft(post_write_version.workspace_id, post_write_version.post_id,
      post_write_version.snapshot -> 'draft');
    UPDATE app.posts AS p SET current_version_id = new_version, updated_at = clock_timestamp()
      WHERE p.id = post_write_version.post_id;
  END IF;
  IF post_write_version.kind = 'autosave' THEN
    DELETE FROM app.post_versions AS v
      WHERE v.workspace_id = post_write_version.workspace_id AND v.post_id = post_write_version.post_id
        AND v.id IN (SELECT a.id FROM app.post_versions AS a
          WHERE a.workspace_id = post_write_version.workspace_id AND a.post_id = post_write_version.post_id
            AND a.kind = 'autosave' ORDER BY a.version_no DESC OFFSET 50)
        AND NOT app.post_version_named(v.workspace_id, v.post_id, v.id);
  END IF;
  SELECT coalesce(array_agg(v.id ORDER BY v.id), '{}') INTO pending_changes FROM app.post_variants AS v
    WHERE v.workspace_id = post_write_version.workspace_id AND v.post_id = post_write_version.post_id
      AND v.schedule_state IN ('needs_approval', 'approved', 'scheduled')
      AND app.post_variant_stored(v.workspace_id, v.id) IS DISTINCT FROM (
        SELECT app.post_variant_body(e.value) FROM app.post_versions AS f,
          jsonb_array_elements(f.snapshot -> 'draft' -> 'variants') AS e (value)
        WHERE f.workspace_id = v.workspace_id AND f.id = v.frozen_version_id
          AND (e.value ->> 'channel_id')::uuid = v.channel_id AND e.value ->> 'locale' IS NOT DISTINCT FROM v.locale
        LIMIT 1);
  -- A repeat has its own outcome: a save answers it as the first one, and writes nothing that follows a write.
  outcome := CASE WHEN repeated THEN 'repeated' ELSE 'ok' END;
  version_id := new_version;
  RETURN NEXT;
END
$$;

ALTER FUNCTION app.post_write_version(workspace_id uuid, post_id uuid, expected_version uuid, snapshot jsonb, snapshot_hash bytea, kind text) OWNER TO shoutory_definer;

-- Gives posts of a queue other slots: every move of the call happens, or none does. Held posts and posts whose send
-- is under way never move.
CREATE FUNCTION app.queue_arrange(p_ws uuid, p_queue uuid, p_version integer, p_moves jsonb, p_confirm boolean) RETURNS TABLE(post_id uuid, slot_at timestamp with time zone, outcome text, request_id uuid)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  zone text;
  current_version integer;
  posts uuid[];
  targets timestamp with time zone[];
  held timestamp with time zone[];
  moving integer[];
  locked uuid[];
  moved uuid[];
  blocked uuid;
  covered integer;
  made uuid;
  target timestamp with time zone;
  i integer;
  one uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'queue_arrange', true);
  PERFORM app.media_caller(p_ws, 3, false);
  PERFORM app.agent_policy_hold(p_ws);
  IF app.principal_kind() = 'service' THEN
    PERFORM app.agent_decider(p_ws, 'posts:schedule');
  END IF;
  IF jsonb_typeof(p_moves) IS DISTINCT FROM 'array' OR jsonb_array_length(p_moves) NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'queue: refused' USING ERRCODE = '22023';
  END IF;
  SELECT array_agg((m.value ->> 'post_id')::uuid ORDER BY m.n),
      array_agg((m.value ->> 'slot_at')::timestamptz ORDER BY m.n)
    INTO posts, targets FROM jsonb_array_elements(p_moves) WITH ORDINALITY AS m (value, n);
  IF array_position(posts, NULL) IS NOT NULL OR array_position(targets, NULL) IS NOT NULL
      OR (SELECT count(DISTINCT x) FROM unnest(posts) AS x) <> cardinality(posts)
      OR (SELECT count(DISTINCT x) FROM unnest(targets) AS x) <> cardinality(targets) THEN
    RAISE EXCEPTION 'queue: refused' USING ERRCODE = '22023';
  END IF;
  SELECT q.tz, q.version INTO zone, current_version FROM app.queues AS q
    WHERE q.workspace_id = p_ws AND q.id = p_queue FOR NO KEY UPDATE;
  IF NOT FOUND OR (SELECT count(*) FROM app.queue_slot_claims AS c
      WHERE c.workspace_id = p_ws AND c.queue_id = p_queue AND c.post_id = ANY (posts)) <> cardinality(posts) THEN
    RAISE EXCEPTION 'queue: refused' USING ERRCODE = '42501';
  END IF;
  IF current_version IS DISTINCT FROM p_version THEN
    RAISE EXCEPTION 'queue: version_changed' USING ERRCODE = 'SH409';
  END IF;
  locked := app.approval_lock_open_all(p_ws, posts);
  PERFORM 1 FROM app.posts AS p WHERE p.workspace_id = p_ws AND p.id = ANY (posts) AND p.deleted_at IS NULL
    ORDER BY p.id FOR NO KEY UPDATE;
  PERFORM 1 FROM app.post_variants AS v WHERE v.workspace_id = p_ws AND v.post_id = ANY (posts)
    ORDER BY v.id FOR NO KEY UPDATE;
  -- Read again under the locks: a post may have left the queue while they were waited for.
  SELECT array_agg(c.slot_at ORDER BY x.n) INTO held FROM unnest(posts) WITH ORDINALITY AS x (id, n)
    JOIN app.queue_slot_claims AS c ON c.workspace_id = p_ws AND c.queue_id = p_queue AND c.post_id = x.id
    JOIN app.posts AS p ON p.workspace_id = p_ws AND p.id = x.id AND p.deleted_at IS NULL;
  IF coalesce(cardinality(held), 0) <> cardinality(posts) THEN
    RAISE EXCEPTION 'queue: refused' USING ERRCODE = '42501';
  END IF;
  SELECT v.post_id INTO blocked FROM app.post_variants AS v
    WHERE v.workspace_id = p_ws AND v.post_id = ANY (posts) AND v.restore_held_at IS NOT NULL
    ORDER BY array_position(posts, v.post_id) LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'post: held_by_restore' USING ERRCODE = 'SH409', DETAIL = blocked::text;
  END IF;
  SELECT v.post_id INTO blocked FROM app.post_variants AS v
    WHERE v.workspace_id = p_ws AND v.post_id = ANY (posts) AND v.held_at IS NOT NULL
    ORDER BY array_position(posts, v.post_id) LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'post: held_by_client' USING ERRCODE = 'SH409', DETAIL = blocked::text;
  END IF;
  SELECT v.post_id INTO blocked FROM app.post_variants AS v
    WHERE v.workspace_id = p_ws AND v.post_id = ANY (posts)
      AND v.schedule_state NOT IN ('draft', 'scheduled', 'needs_approval')
    ORDER BY array_position(posts, v.post_id) LIMIT 1;
  IF FOUND THEN
    IF EXISTS (SELECT 1 FROM app.operations AS o JOIN app.post_variants AS v
        ON v.workspace_id = o.workspace_id AND v.id = o.variant_id
        WHERE v.workspace_id = p_ws AND v.post_id = blocked
          AND o.state IN ('unknown_external_state', 'unverified', 'superseded_after_unknown_outcome')) THEN
      RAISE EXCEPTION 'post: post_unknown_state' USING ERRCODE = 'SH409', DETAIL = blocked::text;
    END IF;
    RAISE EXCEPTION 'post: post_in_flight' USING ERRCODE = 'SH409', DETAIL = blocked::text;
  END IF;
  SELECT coalesce(array_agg(x.n ORDER BY x.n), '{}') INTO moving
    FROM generate_subscripts(posts, 1) AS x (n) WHERE targets[x.n] <> held[x.n];
  FOREACH i IN ARRAY moving LOOP
    target := targets[i];
    IF target <= clock_timestamp() THEN
      RAISE EXCEPTION 'queue: slot_passed' USING ERRCODE = 'SH422', DETAIL = posts[i]::text;
    END IF;
    -- A slot is one of the queue's weekly times, or one that a post of this call gives up.
    IF target <> ALL (held) AND NOT EXISTS (SELECT 1 FROM app.queue_slots AS s,
        LATERAL (SELECT (target AT TIME ZONE zone)::date - back AS day FROM generate_series(0, 1) AS back) AS d
        WHERE s.workspace_id = p_ws AND s.queue_id = p_queue AND extract(isodow FROM d.day) = s.weekday
          AND ((d.day + s.local_time) AT TIME ZONE zone = target
            OR d.day + s.local_time = target AT TIME ZONE zone)) THEN
      RAISE EXCEPTION 'queue: not_a_slot' USING ERRCODE = 'SH422', DETAIL = posts[i]::text;
    END IF;
    IF EXISTS (SELECT 1 FROM app.queue_slot_claims AS c WHERE c.workspace_id = p_ws AND c.queue_id = p_queue
        AND c.slot_at = target AND c.post_id <> ALL (posts)) THEN
      RAISE EXCEPTION 'queue: slot_taken' USING ERRCODE = 'SH409', DETAIL = posts[i]::text;
    END IF;
  END LOOP;
  SELECT count(*) INTO covered FROM unnest(moving) AS x (n)
    WHERE app.post_needs_approval(p_ws, posts[x.n]) OR app.post_move_holds(p_ws, posts[x.n]);
  DELETE FROM app.queue_slot_claims AS c
    WHERE c.workspace_id = p_ws AND c.post_id IN (SELECT posts[x.n] FROM unnest(moving) AS x (n));
  FOREACH i IN ARRAY moving LOOP
    one := posts[i];
    target := targets[i];
    SELECT coalesce(array_agg(v.id ORDER BY v.id), '{}') INTO moved FROM app.post_variants AS v
      WHERE v.workspace_id = p_ws AND v.post_id = one AND v.due_at = held[i]
        AND v.schedule_state IN ('scheduled', 'needs_approval');
    PERFORM app.reschedule_target(p_ws, x.id, jsonb_build_object('local_due', target AT TIME ZONE zone,
      'due_tz', zone, 'due_at', target), false) FROM unnest(moved) AS x (id);
    PERFORM app.approval_ask_for_move(p_ws, one, moved);
    made := app.approval_resubmit(p_ws, one, locked, moved, 'rescheduled');
    UPDATE app.posts AS p SET queue_id = p_queue, queue_slot_at = target
      WHERE p.workspace_id = p_ws AND p.id = one;
    INSERT INTO app.queue_slot_claims (workspace_id, queue_id, slot_at, post_id)
      VALUES (p_ws, p_queue, target, one);
    post_id := one;
    slot_at := target;
    outcome := CASE WHEN made IS NULL THEN 'scheduled' ELSE 'needs_approval' END;
    request_id := made;
    RETURN NEXT;
  END LOOP;
  -- Asked after the moves, whose refusals then come first: nobody is asked to confirm what cannot be done. The raise
  -- takes every move of the call back.
  IF covered > 0 AND p_confirm IS NOT TRUE THEN
    RAISE EXCEPTION 'post: approval_reset_needs_confirm' USING ERRCODE = 'SH409', DETAIL = covered::text;
  END IF;
  IF cardinality(moving) > 0 THEN
    UPDATE app.queues AS q SET version = q.version + 1, updated_at = clock_timestamp()
      WHERE q.workspace_id = p_ws AND q.id = p_queue;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.queue_arrange(p_ws uuid, p_queue uuid, p_version integer, p_moves jsonb, p_confirm boolean) OWNER TO shoutory_definer;

CREATE FUNCTION app.queue_delete(workspace_id uuid, queue_id uuid, expected_version integer) RETURNS TABLE(name text, unlinked integer)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    SET lock_timeout TO '2s'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  stored integer;
  title text;
  moved integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'queue_delete', true);
  PERFORM app.media_caller(queue_delete.workspace_id, 3, false);
  BEGIN
    -- A feed is locked before its queue, as a read of the feed locks them.
    PERFORM 1 FROM app.rss_feeds AS f
      WHERE f.workspace_id = queue_delete.workspace_id AND f.queue_id = queue_delete.queue_id
      ORDER BY f.id FOR NO KEY UPDATE;
    SELECT q.version, q.name INTO stored, title FROM app.queues AS q
      WHERE q.workspace_id = queue_delete.workspace_id AND q.id = queue_delete.queue_id FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'queue: refused' USING ERRCODE = '42501';
    END IF;
    IF stored IS DISTINCT FROM queue_delete.expected_version THEN
      RAISE EXCEPTION 'queue: version_changed' USING ERRCODE = 'SH409';
    END IF;
    IF EXISTS (SELECT 1 FROM app.evergreen_pools AS x
        WHERE x.workspace_id = queue_delete.workspace_id AND x.queue_id = queue_delete.queue_id) THEN
      RAISE EXCEPTION 'queue: has_pool' USING ERRCODE = 'SH409';
    END IF;
    PERFORM 1 FROM app.posts AS p
      WHERE p.workspace_id = queue_delete.workspace_id AND p.queue_id = queue_delete.queue_id
      ORDER BY p.id FOR NO KEY UPDATE;
    UPDATE app.posts AS p SET queue_id = NULL, queue_slot_at = NULL
      WHERE p.workspace_id = queue_delete.workspace_id AND p.queue_id = queue_delete.queue_id;
    GET DIAGNOSTICS moved = ROW_COUNT;
    DELETE FROM app.queues AS q
      WHERE q.workspace_id = queue_delete.workspace_id AND q.id = queue_delete.queue_id;
  EXCEPTION WHEN lock_not_available OR deadlock_detected THEN
    RAISE EXCEPTION 'queue: busy' USING ERRCODE = 'SH409';
  END;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN QUERY SELECT title, moved;
END
$$;

ALTER FUNCTION app.queue_delete(workspace_id uuid, queue_id uuid, expected_version integer) OWNER TO shoutory_definer;

CREATE FUNCTION app.queue_save(workspace_id uuid, target_queue uuid, name text, tz text, expected_version integer, slots jsonb, channel_ids uuid[]) RETURNS TABLE(queue_id uuid, version integer)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $_$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  saved uuid;
  newer integer;
  stored integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'queue_save', true);
  PERFORM app.media_caller(queue_save.workspace_id, 3, false);
  IF char_length(btrim(coalesce(queue_save.name, ''))) NOT BETWEEN 1 AND 80
      OR char_length(coalesce(queue_save.tz, '')) NOT BETWEEN 1 AND 64
      OR jsonb_typeof(queue_save.slots) IS DISTINCT FROM 'array' OR jsonb_array_length(queue_save.slots) > 50
      OR queue_save.channel_ids IS NULL OR cardinality(queue_save.channel_ids) > 50 THEN
    RAISE EXCEPTION 'queue: the name, zone, slots or channels are out of bounds' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(queue_save.slots) AS e
      WHERE jsonb_typeof(e) IS DISTINCT FROM 'object' OR jsonb_typeof(e -> 'weekday') IS DISTINCT FROM 'number'
        OR coalesce(e ->> 'weekday', '') !~ '^[1-7]$'
        OR coalesce(e ->> 'local_time', '') !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$')
      OR (SELECT count(DISTINCT (e ->> 'weekday') || ' ' || (e ->> 'local_time'))
          FROM jsonb_array_elements(queue_save.slots) AS e) <> jsonb_array_length(queue_save.slots)
      OR (SELECT count(DISTINCT c) FROM unnest(queue_save.channel_ids) AS c) <> cardinality(queue_save.channel_ids)
      OR (SELECT count(*) FROM app.channels AS c WHERE c.workspace_id = queue_save.workspace_id
          AND c.id = ANY (queue_save.channel_ids)) <> cardinality(queue_save.channel_ids) THEN
    RAISE EXCEPTION 'queue: unknown_channel' USING ERRCODE = 'SH422';
  END IF;
  IF queue_save.target_queue IS NULL THEN
    IF queue_save.expected_version IS NOT NULL THEN
      RAISE EXCEPTION 'queue: a new queue has no version' USING ERRCODE = '22023';
    END IF;
    PERFORM 1 FROM app.workspaces AS w WHERE w.id = queue_save.workspace_id FOR NO KEY UPDATE;
    IF (SELECT count(*) FROM app.queues AS q WHERE q.workspace_id = queue_save.workspace_id) >= 50 THEN
      RAISE EXCEPTION 'queue: queue_cap' USING ERRCODE = '53400';
    END IF;
    INSERT INTO app.queues (workspace_id, name, tz)
      VALUES (queue_save.workspace_id, btrim(queue_save.name), queue_save.tz)
      RETURNING queues.id, queues.version INTO saved, newer;
  ELSE
    SELECT q.version INTO stored FROM app.queues AS q
      WHERE q.workspace_id = queue_save.workspace_id AND q.id = queue_save.target_queue FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'queue: refused' USING ERRCODE = '42501';
    END IF;
    IF stored IS DISTINCT FROM queue_save.expected_version THEN
      RAISE EXCEPTION 'queue: version_changed' USING ERRCODE = 'SH409';
    END IF;
    UPDATE app.queues AS q SET name = btrim(queue_save.name), tz = queue_save.tz, version = q.version + 1,
        updated_at = clock_timestamp()
      WHERE q.workspace_id = queue_save.workspace_id AND q.id = queue_save.target_queue
      RETURNING q.id, q.version INTO saved, newer;
    DELETE FROM app.queue_slots AS s WHERE s.workspace_id = queue_save.workspace_id AND s.queue_id = saved;
    DELETE FROM app.queue_channels AS c WHERE c.workspace_id = queue_save.workspace_id AND c.queue_id = saved;
  END IF;
  INSERT INTO app.queue_slots (workspace_id, queue_id, weekday, local_time)
    SELECT queue_save.workspace_id, saved, (e ->> 'weekday')::smallint, (e ->> 'local_time')::time
      FROM jsonb_array_elements(queue_save.slots) AS e;
  INSERT INTO app.queue_channels (workspace_id, queue_id, channel_id)
    SELECT queue_save.workspace_id, saved, c FROM unnest(queue_save.channel_ids) AS c;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN QUERY SELECT saved, newer;
END
$_$;

ALTER FUNCTION app.queue_save(workspace_id uuid, target_queue uuid, name text, tz text, expected_version integer, slots jsonb, channel_ids uuid[]) OWNER TO shoutory_definer;

CREATE FUNCTION app.record_feed_items(workspace_id uuid, feed_id uuid, claim_token uuid, result jsonb) RETURNS TABLE(created integer, failed integer)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  held app.rss_feeds%ROWTYPE;
  entry record;
  outcome text;
  pause text;
  baseline boolean;
  norm text;
  reason text;
  made integer := 0;
  bad integer := 0;
  listed integer;
  new_post uuid;
  new_version uuid;
  snap jsonb;
  snap_hash bytea;
  zone text;
  paused timestamptz;
  candidates timestamptz[];
  lead_seconds integer;
  day_start timestamptz;
  feed_block text;
  drafted text;
  queued timestamptz;
  chosen timestamptz;
  queued_count integer := 0;
  drafts jsonb := '{}';
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' THEN
    RAISE EXCEPTION 'rss: refused' USING ERRCODE = '42501';
  END IF;
  outcome := record_feed_items.result ->> 'outcome';
  IF jsonb_typeof(record_feed_items.result) IS DISTINCT FROM 'object'
      OR jsonb_typeof(record_feed_items.result -> 'items') IS DISTINCT FROM 'array'
      OR jsonb_array_length(record_feed_items.result -> 'items') > 200
      OR outcome IS NULL OR outcome NOT IN ('fetched', 'not_modified')
      OR (record_feed_items.result ->> 'next_fetch_at')::timestamptz IS NULL THEN
    RAISE EXCEPTION 'rss: the result is out of bounds' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'record_feed_items', true);
  SELECT x.* INTO held FROM app.rss_feeds AS x
    WHERE x.workspace_id = record_feed_items.workspace_id AND x.id = record_feed_items.feed_id FOR UPDATE;
  IF NOT FOUND OR NOT held.active OR held.claim_token IS DISTINCT FROM record_feed_items.claim_token THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN;
  END IF;
  pause := CASE
    WHEN outcome = 'not_modified' THEN NULL
    WHEN app.tenancy_rank(held.workspace_id, held.created_by) < 3 THEN 'author_unavailable'
    WHEN NOT EXISTS (SELECT 1 FROM app.rss_feed_channels AS fc
      JOIN app.channels AS c ON c.workspace_id = fc.workspace_id AND c.id = fc.channel_id
      WHERE fc.workspace_id = held.workspace_id AND fc.feed_id = held.id AND c.connection_state = 'connected')
      THEN 'channels_unavailable'
  END;
  IF pause IS NOT NULL THEN
    UPDATE app.rss_feeds AS x SET active = false, pause_reason = pause, claimed_until = NULL, claim_token = NULL,
        version = x.version + 1, updated_at = clock_timestamp()
      WHERE x.workspace_id = held.workspace_id AND x.id = held.id;
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN QUERY SELECT 0, 0;
    RETURN;
  END IF;
  baseline := held.last_fetched_at IS NULL;
  listed := jsonb_array_length(record_feed_items.result -> 'items');
  -- The feed is locked; its queue comes next, then the policy, and only then the posts and their slots.
  IF held.queue_id IS NOT NULL THEN
    SELECT q.tz, q.paused_at INTO zone, paused FROM app.queues AS q
      WHERE q.workspace_id = held.workspace_id AND q.id = held.queue_id FOR SHARE;
    PERFORM app.approval_lock_policy(held.workspace_id);
    day_start := date_trunc('day', clock_timestamp() AT TIME ZONE zone) AT TIME ZONE zone;
    lead_seconds := coalesce((record_feed_items.result ->> 'lead_seconds')::integer, 0);
    candidates := ARRAY(SELECT c.value::timestamptz
      FROM jsonb_array_elements_text(coalesce(record_feed_items.result -> 'candidates', '[]')) AS c (value));
    IF cardinality(candidates) > 100 OR lead_seconds NOT BETWEEN 0 AND 86400 THEN
      RAISE EXCEPTION 'rss: the result is out of bounds' USING ERRCODE = '22023';
    END IF;
    feed_block := CASE
      WHEN paused IS NOT NULL THEN 'queue_paused'
      WHEN EXISTS (SELECT 1 FROM app.rss_feed_channels AS fc
          JOIN app.channels AS c ON c.workspace_id = fc.workspace_id AND c.id = fc.channel_id
          WHERE fc.workspace_id = held.workspace_id AND fc.feed_id = held.id AND c.connection_state <> 'connected')
        THEN 'channel_not_connected'
      WHEN EXISTS (SELECT 1 FROM app.rss_feed_channels AS fc
          WHERE fc.workspace_id = held.workspace_id AND fc.feed_id = held.id
            AND NOT EXISTS (SELECT 1 FROM app.queue_channels AS qc WHERE qc.workspace_id = fc.workspace_id
              AND qc.queue_id = held.queue_id AND qc.channel_id = fc.channel_id))
        THEN 'channel_not_in_queue'
    END;
  END IF;
  IF outcome = 'not_modified' THEN
    UPDATE app.rss_items AS i SET last_seen_at = clock_timestamp()
      WHERE i.workspace_id = held.workspace_id AND i.feed_id = held.id;
  END IF;
  FOR entry IN
    SELECT e.value AS item, decode(e.value ->> 'guid_hash', 'hex') AS guid_hash
      FROM jsonb_array_elements(record_feed_items.result -> 'items') WITH ORDINALITY AS e (value, ord)
      WHERE outcome = 'fetched' ORDER BY e.ord
  LOOP
    IF octet_length(entry.guid_hash) IS DISTINCT FROM 32 THEN
      RAISE EXCEPTION 'rss: the result is out of bounds' USING ERRCODE = '22023';
    END IF;
    UPDATE app.rss_items AS i SET last_seen_at = clock_timestamp()
      WHERE i.workspace_id = held.workspace_id AND i.feed_id = held.id AND i.guid_hash = entry.guid_hash;
    CONTINUE WHEN FOUND;
    norm := nullif(entry.item ->> 'link_norm', '');
    IF norm IS NOT NULL AND EXISTS (SELECT 1 FROM app.rss_items AS i
        WHERE i.workspace_id = held.workspace_id AND i.feed_id = held.id AND i.link_norm = norm) THEN
      INSERT INTO app.rss_items (workspace_id, feed_id, guid_hash, link, skip_reason)
        VALUES (held.workspace_id, held.id, entry.guid_hash, entry.item ->> 'link', 'duplicate_link');
      CONTINUE;
    END IF;
    snap := entry.item -> 'snapshot';
    reason := CASE
      WHEN baseline THEN 'baseline'
      WHEN made >= 10 THEN 'over_limit'
      WHEN snap IS NULL OR jsonb_typeof(snap) <> 'object' THEN 'no_content'
    END;
    IF reason IS NOT NULL THEN
      INSERT INTO app.rss_items (workspace_id, feed_id, guid_hash, link, link_norm, skip_reason)
        VALUES (held.workspace_id, held.id, entry.guid_hash, entry.item ->> 'link', norm, reason);
      CONTINUE;
    END IF;
    BEGIN
      new_post := NULL;
      INSERT INTO app.posts (workspace_id, author_kind, author_id, status, origin)
        VALUES (held.workspace_id, 'user', held.created_by, 'draft', 'rss')
        RETURNING posts.id INTO new_post;
      INSERT INTO app.post_versions (workspace_id, post_id, version_no, kind, snapshot, snapshot_hash, created_by)
        VALUES (held.workspace_id, new_post, 1, 'save', snap, decode(entry.item ->> 'snapshot_hash', 'hex'),
          held.created_by)
        RETURNING post_versions.id INTO new_version;
      drafted := NULL;
      queued := NULL;
      chosen := NULL;
      -- The slot is claimed before the draft is written, which may lock media.
      IF held.queue_id IS NOT NULL THEN
        drafted := coalesce(feed_block, entry.item ->> 'hold', CASE
          WHEN (SELECT count(*) FROM app.rss_items AS i WHERE i.workspace_id = held.workspace_id
              AND i.feed_id = held.id AND i.queued_at >= day_start) >= held.daily_cap THEN 'daily_cap' END);
        IF drafted IS NULL THEN
          chosen := app.queue_slot_take(held.workspace_id, held.queue_id, new_post, candidates,
            clock_timestamp() + make_interval(secs => lead_seconds));
          drafted := CASE WHEN chosen IS NULL THEN 'no_free_slot' END;
        END IF;
      END IF;
      PERFORM app.post_apply_draft(held.workspace_id, new_post, snap -> 'draft');
      UPDATE app.posts AS p SET current_version_id = new_version
        WHERE p.workspace_id = held.workspace_id AND p.id = new_post;
      IF chosen IS NOT NULL THEN
        drafted := app.rss_item_schedule(held.workspace_id, new_post, new_version, held.queue_id, zone, chosen,
          held.created_by);
        IF drafted IS NULL THEN
          queued := clock_timestamp();
          queued_count := queued_count + 1;
        ELSE
          DELETE FROM app.queue_slot_claims AS c WHERE c.workspace_id = held.workspace_id AND c.post_id = new_post;
        END IF;
      END IF;
      IF drafted IS NOT NULL THEN
        drafts := jsonb_set(drafts, ARRAY[drafted], to_jsonb(coalesce((drafts ->> drafted)::integer, 0) + 1));
      END IF;
      INSERT INTO app.rss_items (workspace_id, feed_id, guid_hash, link, link_norm, post_id, skip_reason, queued_at)
        VALUES (held.workspace_id, held.id, entry.guid_hash, entry.item ->> 'link', norm, new_post, drafted, queued);
      made := made + 1;
    EXCEPTION WHEN data_exception OR integrity_constraint_violation OR SQLSTATE 'SH422' THEN
      INSERT INTO app.rss_items (workspace_id, feed_id, guid_hash, link, link_norm, skip_reason)
        VALUES (held.workspace_id, held.id, entry.guid_hash, entry.item ->> 'link', norm, 'draft_failed');
      bad := bad + 1;
    END;
  END LOOP;
  UPDATE app.rss_feeds AS x SET
      etag = CASE WHEN char_length(coalesce(record_feed_items.result ->> 'etag', '')) BETWEEN 1 AND 256
        THEN record_feed_items.result ->> 'etag' WHEN outcome = 'not_modified' THEN x.etag END,
      last_modified = CASE WHEN char_length(coalesce(record_feed_items.result ->> 'last_modified', '')) BETWEEN 1 AND 256
        THEN record_feed_items.result ->> 'last_modified' WHEN outcome = 'not_modified' THEN x.last_modified END,
      failures = 0, last_fetched_at = clock_timestamp(),
      last_status = CASE outcome WHEN 'fetched' THEN 'ok' ELSE 'not_modified' END,
      last_counts = jsonb_build_object('created', made, 'failed', bad, 'listed', listed) || CASE
        WHEN held.queue_id IS NULL THEN '{}'::jsonb
        ELSE jsonb_build_object('queued', queued_count, 'drafts', drafts) END,
      next_fetch_at = (record_feed_items.result ->> 'next_fetch_at')::timestamptz,
      claimed_until = NULL, claim_token = NULL,
      notice_streak = x.notice_streak + CASE WHEN x.failures >= 5 THEN 1 ELSE 0 END,
      updated_at = clock_timestamp()
    WHERE x.workspace_id = held.workspace_id AND x.id = held.id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN QUERY SELECT made, bad;
END
$$;

ALTER FUNCTION app.record_feed_items(workspace_id uuid, feed_id uuid, claim_token uuid, result jsonb) OWNER TO shoutory_definer;

-- Puts a feed's new post into the next free slot, asking for approval wherever the workspace has a policy. It answers
-- why the post stayed a draft, and then nothing of the attempt is left behind.
CREATE FUNCTION app.rss_item_schedule(p_ws uuid, p_post uuid, p_version uuid, p_queue uuid, p_zone text, p_slot timestamp with time zone, p_creator uuid) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  picked uuid[];
  failure text;
BEGIN
  -- The caller holds it already; said here because the policy comes before anything scheduling locks.
  PERFORM app.approval_lock_policy(p_ws);
  BEGIN
    UPDATE app.posts AS p SET queue_id = p_queue, queue_slot_at = p_slot WHERE p.workspace_id = p_ws AND p.id = p_post;
    picked := app.post_schedule_apply(p_ws, p_post, NULL, (p_slot AT TIME ZONE p_zone)::timestamp, p_zone, p_slot,
      false, p_version, NULL);
    -- The creator counts as the one who asked, whatever origins the policy covers, so never as the one who decides.
    IF EXISTS (SELECT 1 FROM app.approval_policies AS x WHERE x.workspace_id = p_ws AND x.active) THEN
      UPDATE app.posts AS p SET approval_asked_by = p_creator WHERE p.workspace_id = p_ws AND p.id = p_post;
    END IF;
    PERFORM app.approval_submit(p_ws, p_post, p_version, 'publish', picked, p_creator);
  EXCEPTION WHEN SQLSTATE 'SH409' OR SQLSTATE 'SH422' OR data_exception OR integrity_constraint_violation THEN
    GET STACKED DIAGNOSTICS failure = MESSAGE_TEXT;
    RETURN CASE failure WHEN 'approval: no_eligible_approver' THEN 'no_eligible_approver' ELSE 'not_scheduled' END;
  END;
  RETURN NULL;
END
$$;

ALTER FUNCTION app.rss_item_schedule(p_ws uuid, p_post uuid, p_version uuid, p_queue uuid, p_zone text, p_slot timestamp with time zone, p_creator uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.recurrence_clear(workspace_id uuid, rule_id uuid, margin_seconds integer) RETURNS integer
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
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
        AND p.status IN ('scheduled', 'in_review') AND p.deleted_at IS NULL
      ORDER BY p.id
  LOOP
    asked := asked || jsonb_build_object(candidate::text,
      to_jsonb(app.approval_lock_open(recurrence_clear.workspace_id, candidate)));
  END LOOP;
  FOR candidate IN
    SELECT p.id FROM app.posts AS p
      WHERE p.workspace_id = recurrence_clear.workspace_id AND p.recurrence_rule_id = recurrence_clear.rule_id
        AND p.status IN ('scheduled', 'in_review') AND p.deleted_at IS NULL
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

ALTER FUNCTION app.recurrence_clear(workspace_id uuid, rule_id uuid, margin_seconds integer) OWNER TO shoutory_definer;

CREATE FUNCTION app.recurrence_delete(workspace_id uuid, rule_id uuid, expected_version integer, margin_seconds integer) RETURNS TABLE(name text, removed integer, kept integer)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    SET lock_timeout TO '2s'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  stored integer;
  title text;
  dropped integer;
  left_over integer;
  candidate uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'recurrence_delete', true);
  PERFORM app.media_caller(recurrence_delete.workspace_id, 3, false);
  IF recurrence_delete.margin_seconds IS NULL OR recurrence_delete.margin_seconds < 0 THEN
    RAISE EXCEPTION 'recurrence: the margin is out of bounds' USING ERRCODE = '22023';
  END IF;
  BEGIN
    SELECT r.version, r.name INTO stored, title FROM app.recurrence_rules AS r
      WHERE r.workspace_id = recurrence_delete.workspace_id AND r.id = recurrence_delete.rule_id FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'recurrence: refused' USING ERRCODE = '42501';
    END IF;
    IF stored IS DISTINCT FROM recurrence_delete.expected_version THEN
      RAISE EXCEPTION 'recurrence: version_changed' USING ERRCODE = 'SH409';
    END IF;
    FOR candidate IN
      SELECT p.id FROM app.posts AS p
        WHERE p.workspace_id = recurrence_delete.workspace_id AND p.recurrence_rule_id = recurrence_delete.rule_id
          AND p.status IN ('scheduled', 'in_review') AND p.deleted_at IS NULL
        ORDER BY p.id
    LOOP
      PERFORM app.approval_lock_open(recurrence_delete.workspace_id, candidate);
    END LOOP;
    FOR candidate IN
      SELECT p.id FROM app.posts AS p
        WHERE p.workspace_id = recurrence_delete.workspace_id AND p.recurrence_rule_id = recurrence_delete.rule_id
          AND p.status IN ('scheduled', 'in_review') AND p.deleted_at IS NULL
        ORDER BY p.id
    LOOP
      PERFORM 1 FROM app.posts AS p
        WHERE p.workspace_id = recurrence_delete.workspace_id AND p.id = candidate FOR UPDATE;
      PERFORM 1 FROM app.post_variants AS v
        WHERE v.workspace_id = recurrence_delete.workspace_id AND v.post_id = candidate ORDER BY v.id FOR UPDATE;
    END LOOP;
    dropped := app.recurrence_clear(recurrence_delete.workspace_id, recurrence_delete.rule_id,
      recurrence_delete.margin_seconds);
    UPDATE app.posts AS p SET recurrence_rule_id = NULL
      WHERE p.workspace_id = recurrence_delete.workspace_id AND p.recurrence_rule_id = recurrence_delete.rule_id;
    GET DIAGNOSTICS left_over = ROW_COUNT;
    DELETE FROM app.recurrence_rules AS r
      WHERE r.workspace_id = recurrence_delete.workspace_id AND r.id = recurrence_delete.rule_id;
  EXCEPTION WHEN lock_not_available OR deadlock_detected THEN
    RAISE EXCEPTION 'recurrence: busy' USING ERRCODE = 'SH409';
  END;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN QUERY SELECT title, dropped, left_over;
END
$$;

ALTER FUNCTION app.recurrence_delete(workspace_id uuid, rule_id uuid, expected_version integer, margin_seconds integer) OWNER TO shoutory_definer;

CREATE FUNCTION app.recurrence_expand_apply(p_workspace uuid, p_rule uuid, p_version integer, p_cursor timestamp without time zone, p_next_cursor timestamp without time zone, p_margin_seconds integer, p_occurrences jsonb, p_rule_invalid boolean, p_next_due timestamp with time zone DEFAULT NULL::timestamp with time zone) RETURNS TABLE(created integer, paused text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  r app.recurrence_rules%ROWTYPE;
  reason text;
  made integer := 0;
  snap jsonb;
  snap_hash bytea;
  snap_by uuid;
  o record;
  new_post uuid;
  new_version uuid;
  failure text;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' THEN
    RAISE EXCEPTION 'recurrence: refused' USING ERRCODE = '42501';
  END IF;
  IF p_margin_seconds IS NULL OR p_margin_seconds < 0
      OR (NOT coalesce(p_rule_invalid, false) AND (jsonb_typeof(p_occurrences) IS DISTINCT FROM 'array'
        OR jsonb_array_length(p_occurrences) > 50)) THEN
    RAISE EXCEPTION 'recurrence: the margin or the occurrences are out of bounds' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'recurrence_expand_apply', true);
  SELECT x.* INTO r FROM app.recurrence_rules AS x WHERE x.workspace_id = p_workspace AND x.id = p_rule FOR UPDATE;
  IF NOT FOUND OR r.version <> p_version OR NOT r.active OR r.last_expanded_local IS DISTINCT FROM p_cursor THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN QUERY SELECT 0, NULL::text;
    RETURN;
  END IF;
  PERFORM app.approval_lock_policy(p_workspace);
  reason := CASE
    WHEN p_rule_invalid THEN 'rule_invalid'
    WHEN app.recurrence_template_problem(r.workspace_id, r.template_post_id) IS NOT NULL THEN 'template_unavailable'
    WHEN EXISTS (SELECT 1 FROM app.post_variants AS v
      JOIN app.channels AS c ON c.workspace_id = v.workspace_id AND c.id = v.channel_id
      WHERE v.workspace_id = r.workspace_id AND v.post_id = r.template_post_id
        AND c.connection_state NOT IN ('connected', 'disabled')) THEN 'channel_disconnected'
    WHEN app.tenancy_rank(r.workspace_id, r.created_by) < 3 THEN 'author_unavailable'
  END;
  IF reason IS NULL THEN
    SELECT f.snapshot, f.snapshot_hash, f.created_by INTO snap, snap_hash, snap_by FROM app.posts AS p
      JOIN app.post_versions AS f ON f.workspace_id = p.workspace_id AND f.id = p.current_version_id
      WHERE p.workspace_id = r.workspace_id AND p.id = r.template_post_id;
    BEGIN
      FOR o IN
        SELECT (e.value ->> 'occurrence_local')::timestamp AS occurrence_local,
            (e.value ->> 'local_due')::timestamp AS local_due, (e.value ->> 'due_at')::timestamptz AS due_at
          FROM jsonb_array_elements(p_occurrences) AS e (value)
          ORDER BY 1
      LOOP
        CONTINUE WHEN o.due_at <= clock_timestamp() + make_interval(secs => p_margin_seconds);
        new_post := NULL;
        INSERT INTO app.posts (workspace_id, author_kind, author_id, status, origin, recurrence_rule_id, occurrence_local)
          VALUES (r.workspace_id, 'user', r.created_by, 'scheduled', 'recurrence', r.id, o.occurrence_local)
          ON CONFLICT (workspace_id, recurrence_rule_id, occurrence_local) WHERE recurrence_rule_id IS NOT NULL DO NOTHING
          RETURNING posts.id INTO new_post;
        CONTINUE WHEN new_post IS NULL;
        INSERT INTO app.post_versions (workspace_id, post_id, version_no, kind, snapshot, snapshot_hash, created_by)
          VALUES (r.workspace_id, new_post, 1, 'scheduled', snap, snap_hash, snap_by)
          RETURNING post_versions.id INTO new_version;
        PERFORM app.post_apply_draft(r.workspace_id, new_post, snap -> 'draft');
        UPDATE app.posts AS p SET current_version_id = new_version
          WHERE p.workspace_id = r.workspace_id AND p.id = new_post;
        UPDATE app.post_variants AS v SET schedule_state = 'scheduled', frozen_version_id = new_version,
            local_due = o.local_due, due_tz = r.tz, due_at = o.due_at, due_disambiguation = NULL,
            publish_now = false, updated_at = v.created_at
          WHERE v.workspace_id = r.workspace_id AND v.post_id = new_post;
        PERFORM app.approval_submit(r.workspace_id, new_post, new_version, 'publish',
          ARRAY(SELECT v.id FROM app.post_variants AS v
            WHERE v.workspace_id = r.workspace_id AND v.post_id = new_post ORDER BY v.id), r.created_by);
        made := made + 1;
      END LOOP;
    EXCEPTION WHEN SQLSTATE 'SH422' OR SQLSTATE 'SH409' THEN
      GET STACKED DIAGNOSTICS failure = MESSAGE_TEXT;
      reason := CASE failure
        WHEN 'post: media_unavailable' THEN 'template_unavailable'
        WHEN 'approval: no_eligible_approver' THEN 'no_eligible_approver'
      END;
      IF reason IS NULL THEN
        RAISE;
      END IF;
      made := 0;
    END;
  END IF;
  IF reason IS NOT NULL THEN
    UPDATE app.recurrence_rules AS x SET active = false, pause_reason = reason, version = x.version + 1,
        updated_at = clock_timestamp()
      WHERE x.workspace_id = r.workspace_id AND x.id = r.id;
  ELSE
    -- Without a time from the caller, the cursor's less the 14 days that are expanded ahead.
    UPDATE app.recurrence_rules AS x SET last_expanded_local = coalesce(p_next_cursor, x.last_expanded_local),
        next_due = coalesce(p_next_due, (p_next_cursor AT TIME ZONE x.tz) - interval '14 days'),
        updated_at = clock_timestamp()
      WHERE x.workspace_id = r.workspace_id AND x.id = r.id;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN QUERY SELECT made, reason;
END
$$;

ALTER FUNCTION app.recurrence_expand_apply(p_workspace uuid, p_rule uuid, p_version integer, p_cursor timestamp without time zone, p_next_cursor timestamp without time zone, p_margin_seconds integer, p_occurrences jsonb, p_rule_invalid boolean, p_next_due timestamp with time zone) OWNER TO shoutory_definer;

CREATE FUNCTION app.recurrence_pause(workspace_id uuid, rule_id uuid, margin_seconds integer) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  removed integer;
  was_active boolean;
  was_reason text;
BEGIN
  PERFORM set_config('app.job_purpose', 'recurrence_pause', true);
  PERFORM app.media_caller(recurrence_pause.workspace_id, 3, false);
  IF recurrence_pause.margin_seconds IS NULL OR recurrence_pause.margin_seconds < 0 THEN
    RAISE EXCEPTION 'recurrence: the margin is out of bounds' USING ERRCODE = '22023';
  END IF;
  SELECT r.active, r.pause_reason INTO was_active, was_reason FROM app.recurrence_rules AS r
    WHERE r.workspace_id = recurrence_pause.workspace_id AND r.id = recurrence_pause.rule_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'recurrence: refused' USING ERRCODE = '42501';
  END IF;
  -- A request that repeats a pause the member already made changes nothing.
  IF NOT was_active AND was_reason = 'user' THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN 0;
  END IF;
  removed := app.recurrence_clear(recurrence_pause.workspace_id, recurrence_pause.rule_id,
    recurrence_pause.margin_seconds);
  UPDATE app.recurrence_rules AS r SET active = false, pause_reason = 'user', version = r.version + 1,
      updated_at = clock_timestamp()
    WHERE r.workspace_id = recurrence_pause.workspace_id AND r.id = recurrence_pause.rule_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN removed;
END
$$;

ALTER FUNCTION app.recurrence_pause(workspace_id uuid, rule_id uuid, margin_seconds integer) OWNER TO shoutory_definer;

CREATE FUNCTION app.recurrence_plain(workspace_id uuid, post_id uuid, cutoff timestamp with time zone) RETURNS boolean
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  SELECT EXISTS (SELECT 1 FROM app.posts AS p
      WHERE p.workspace_id = recurrence_plain.workspace_id AND p.id = recurrence_plain.post_id
        AND p.status IN ('scheduled', 'in_review') AND p.deleted_at IS NULL
        -- An agent's send and its unit of the daily cap would be lost with the post.
        AND NOT EXISTS (SELECT 1 FROM app.post_variants AS s
          WHERE s.workspace_id = p.workspace_id AND s.post_id = p.id AND s.sent_by_agent IS NOT NULL)
        AND NOT EXISTS (SELECT 1 FROM app.agent_post_units AS u WHERE u.workspace_id = p.workspace_id AND u.post_id = p.id))
    AND (SELECT count(*) FROM app.post_versions AS f
      WHERE f.workspace_id = recurrence_plain.workspace_id AND f.post_id = recurrence_plain.post_id) = 1
    AND EXISTS (SELECT 1 FROM app.post_variants AS v
      WHERE v.workspace_id = recurrence_plain.workspace_id AND v.post_id = recurrence_plain.post_id)
    AND NOT EXISTS (SELECT 1 FROM app.post_variants AS v
      JOIN app.posts AS p ON p.workspace_id = v.workspace_id AND p.id = v.post_id
      JOIN app.recurrence_rules AS r ON r.workspace_id = p.workspace_id AND r.id = p.recurrence_rule_id
      WHERE v.workspace_id = recurrence_plain.workspace_id AND v.post_id = recurrence_plain.post_id
        -- Still at the time its rule gave it. A time that the clock change skips is moved forward, as expansion moves it.
        AND NOT (v.schedule_state IN ('scheduled', 'needs_approval', 'approved')
          AND v.due_tz = r.tz AND v.local_due = (p.occurrence_local AT TIME ZONE r.tz) AT TIME ZONE r.tz
          AND v.held_at IS NULL AND v.restore_held_at IS NULL AND coalesce(v.due_at > recurrence_plain.cutoff, false)
          AND NOT EXISTS (SELECT 1 FROM app.operations AS o
            WHERE o.workspace_id = v.workspace_id AND o.variant_id = v.id)))
$$;

ALTER FUNCTION app.recurrence_plain(workspace_id uuid, post_id uuid, cutoff timestamp with time zone) OWNER TO shoutory_definer;

CREATE FUNCTION app.recurrence_resume(workspace_id uuid, rule_id uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'recurrence_resume', true);
  PERFORM app.media_caller(recurrence_resume.workspace_id, 3, false);
  PERFORM 1 FROM app.recurrence_rules AS r
    WHERE r.workspace_id = recurrence_resume.workspace_id AND r.id = recurrence_resume.rule_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'recurrence: refused' USING ERRCODE = '42501';
  END IF;
  -- The copies go out in the name of whoever resumed the rule, so their approval switch applies.
  UPDATE app.recurrence_rules AS r SET active = true, pause_reason = NULL, last_expanded_local = NULL, next_due = NULL,
      created_by = app.principal_id(), version = r.version + 1, updated_at = clock_timestamp()
    WHERE r.workspace_id = recurrence_resume.workspace_id AND r.id = recurrence_resume.rule_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.recurrence_resume(workspace_id uuid, rule_id uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.recurrence_rules_page(p_after uuid, p_limit integer, p_now timestamp with time zone DEFAULT clock_timestamp()) RETURNS TABLE(id uuid, workspace_id uuid, template_post_id uuid, rule text, local_time text, tz text, starts_on date, version integer, last_expanded_local timestamp without time zone, provider_ids text[])
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' THEN
    RAISE EXCEPTION 'recurrence: refused' USING ERRCODE = '42501';
  END IF;
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'recurrence_rules_page: the limit is 1 to 500' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'recurrence_rules_page', true);
  RETURN QUERY
    SELECT r.id, r.workspace_id, r.template_post_id, r.rule, to_char(r.local_time, 'HH24:MI'), r.tz, r.starts_on,
        r.version, r.last_expanded_local,
        coalesce((SELECT array_agg(DISTINCT c.provider_id ORDER BY c.provider_id) FROM app.post_variants AS v
          JOIN app.channels AS c ON c.workspace_id = v.workspace_id AND c.id = v.channel_id
          WHERE v.workspace_id = r.workspace_id AND v.post_id = r.template_post_id), '{}')
      FROM app.recurrence_rules AS r
      JOIN app.workspaces AS w ON w.id = r.workspace_id
      WHERE r.active AND (r.next_due IS NULL OR r.next_due <= p_now) AND w.archived_at IS NULL
        AND (p_after IS NULL OR r.id > p_after)
      ORDER BY r.id LIMIT p_limit;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.recurrence_rules_page(p_after uuid, p_limit integer, p_now timestamp with time zone) OWNER TO shoutory_definer;

CREATE FUNCTION app.recurrence_save(workspace_id uuid, target_rule uuid, template_post uuid, name text, rule text, local_time text, tz text, starts_on date, expected_version integer, margin_seconds integer) RETURNS TABLE(rule_id uuid, version integer, replaced integer)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $_$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  saved uuid;
  newer integer;
  stored integer;
  template uuid := recurrence_save.template_post;
  problem text;
  removed integer := 0;
BEGIN
  PERFORM set_config('app.job_purpose', 'recurrence_save', true);
  PERFORM app.media_caller(recurrence_save.workspace_id, 3, false);
  IF char_length(btrim(coalesce(recurrence_save.name, ''))) NOT BETWEEN 1 AND 80
      OR char_length(coalesce(recurrence_save.rule, '')) NOT BETWEEN 1 AND 200
      OR coalesce(recurrence_save.local_time, '') !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
      OR char_length(coalesce(recurrence_save.tz, '')) NOT BETWEEN 1 AND 64
      OR recurrence_save.starts_on IS NULL
      OR recurrence_save.margin_seconds IS NULL OR recurrence_save.margin_seconds < 0 THEN
    RAISE EXCEPTION 'recurrence: the name, rule, time, zone, start or margin is out of bounds' USING ERRCODE = '22023';
  END IF;
  IF recurrence_save.target_rule IS NULL THEN
    IF recurrence_save.expected_version IS NOT NULL OR template IS NULL THEN
      RAISE EXCEPTION 'recurrence: a new rule has a template and no version' USING ERRCODE = '22023';
    END IF;
    problem := app.recurrence_template_problem(recurrence_save.workspace_id, template);
    IF problem = 'template_has_no_variant' THEN
      RAISE EXCEPTION 'recurrence: template_has_no_variant' USING ERRCODE = 'SH422';
    ELSIF problem = 'template_needs_file' THEN
      RAISE EXCEPTION 'recurrence: template_needs_file' USING ERRCODE = 'SH422';
    ELSIF problem IS NOT NULL THEN
      RAISE EXCEPTION 'recurrence: template_not_draft' USING ERRCODE = 'SH422';
    END IF;
    PERFORM 1 FROM app.workspaces AS w WHERE w.id = recurrence_save.workspace_id FOR NO KEY UPDATE;
    IF (SELECT count(*) FROM app.recurrence_rules AS r WHERE r.workspace_id = recurrence_save.workspace_id) >= 50 THEN
      RAISE EXCEPTION 'recurrence: recurrence_cap' USING ERRCODE = '53400';
    END IF;
    BEGIN
      INSERT INTO app.recurrence_rules (workspace_id, template_post_id, name, rule, local_time, tz, starts_on, created_by)
        VALUES (recurrence_save.workspace_id, template, btrim(recurrence_save.name), recurrence_save.rule,
          recurrence_save.local_time::time, recurrence_save.tz, recurrence_save.starts_on, app.principal_id())
        RETURNING recurrence_rules.id, recurrence_rules.version INTO saved, newer;
    EXCEPTION WHEN unique_violation THEN
      RAISE EXCEPTION 'recurrence: recurrence_exists' USING ERRCODE = 'SH409';
    END;
  ELSE
    SELECT r.version, coalesce(template, r.template_post_id) INTO stored, template FROM app.recurrence_rules AS r
      WHERE r.workspace_id = recurrence_save.workspace_id AND r.id = recurrence_save.target_rule FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'recurrence: refused' USING ERRCODE = '42501';
    END IF;
    IF stored IS DISTINCT FROM recurrence_save.expected_version THEN
      RAISE EXCEPTION 'recurrence: version_changed' USING ERRCODE = 'SH409';
    END IF;
    problem := app.recurrence_template_problem(recurrence_save.workspace_id, template);
    IF problem = 'template_has_no_variant' THEN
      RAISE EXCEPTION 'recurrence: template_has_no_variant' USING ERRCODE = 'SH422';
    ELSIF problem = 'template_needs_file' THEN
      RAISE EXCEPTION 'recurrence: template_needs_file' USING ERRCODE = 'SH422';
    ELSIF problem IS NOT NULL THEN
      RAISE EXCEPTION 'recurrence: template_not_draft' USING ERRCODE = 'SH422';
    END IF;
    removed := app.recurrence_clear(recurrence_save.workspace_id, recurrence_save.target_rule,
      recurrence_save.margin_seconds);
    BEGIN
      UPDATE app.recurrence_rules AS r SET template_post_id = template, name = btrim(recurrence_save.name),
          rule = recurrence_save.rule, local_time = recurrence_save.local_time::time, tz = recurrence_save.tz,
          starts_on = recurrence_save.starts_on, last_expanded_local = NULL, next_due = NULL, version = r.version + 1,
          created_by = app.principal_id(), updated_at = clock_timestamp()
        WHERE r.workspace_id = recurrence_save.workspace_id AND r.id = recurrence_save.target_rule
        RETURNING r.id, r.version INTO saved, newer;
    EXCEPTION WHEN unique_violation THEN
      RAISE EXCEPTION 'recurrence: recurrence_exists' USING ERRCODE = 'SH409';
    END;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN QUERY SELECT saved, newer, removed;
END
$_$;

ALTER FUNCTION app.recurrence_save(workspace_id uuid, target_rule uuid, template_post uuid, name text, rule text, local_time text, tz text, starts_on date, expected_version integer, margin_seconds integer) OWNER TO shoutory_definer;

CREATE FUNCTION app.recurrence_template_problem(workspace_id uuid, post_id uuid) RETURNS text
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  SELECT CASE
    WHEN NOT EXISTS (SELECT 1 FROM app.posts AS p
      WHERE p.workspace_id = recurrence_template_problem.workspace_id AND p.id = recurrence_template_problem.post_id
        AND p.status = 'draft' AND p.deleted_at IS NULL)
      OR EXISTS (SELECT 1 FROM app.post_variants AS v
        WHERE v.workspace_id = recurrence_template_problem.workspace_id
          AND v.post_id = recurrence_template_problem.post_id AND v.schedule_state <> 'draft') THEN 'not_a_draft'
    WHEN NOT EXISTS (SELECT 1 FROM app.post_variants AS v
      WHERE v.workspace_id = recurrence_template_problem.workspace_id
        AND v.post_id = recurrence_template_problem.post_id) THEN 'template_has_no_variant'
    -- The snapshot is what is copied, so it is what is asked: a picture or video post needs a file of its kind here.
    WHEN EXISTS (SELECT 1 FROM app.posts AS p
        JOIN app.post_versions AS f ON f.workspace_id = p.workspace_id AND f.id = p.current_version_id
        CROSS JOIN LATERAL jsonb_array_elements(f.snapshot -> 'draft' -> 'variants') AS e (value)
      WHERE p.workspace_id = recurrence_template_problem.workspace_id AND p.id = recurrence_template_problem.post_id
        AND e.value ->> 'post_type' IN ('image', 'multi_image', 'video')
        AND NOT EXISTS (SELECT 1
          FROM (SELECT (x.value ->> 'media_id')::uuid AS media_id
            FROM jsonb_array_elements(coalesce(e.value -> 'media', '[]'::jsonb)) AS x (value) OFFSET 0) AS m
          CROSS JOIN LATERAL (SELECT y.mime, y.deleted_at FROM app.media_assets AS y
            WHERE y.workspace_id = p.workspace_id AND y.id = m.media_id OFFSET 0) AS a
          WHERE a.deleted_at IS NULL
            AND (e.value ->> 'post_type' <> 'video' OR coalesce(a.mime, 'video/') LIKE 'video/%')))
      THEN 'template_needs_file'
  END
$$;

ALTER FUNCTION app.recurrence_template_problem(workspace_id uuid, post_id uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.release_queue_slot(workspace_id uuid, post_id uuid, picked uuid[], keep_queue boolean DEFAULT false) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  held_queue uuid;
  held_slot timestamptz;
BEGIN
  SELECT p.queue_id, p.queue_slot_at INTO held_queue, held_slot FROM app.posts AS p
    WHERE p.workspace_id = release_queue_slot.workspace_id AND p.id = release_queue_slot.post_id;
  IF held_queue IS NULL OR EXISTS (SELECT 1 FROM app.post_variants AS v
      WHERE v.workspace_id = release_queue_slot.workspace_id AND v.post_id = release_queue_slot.post_id
        AND NOT (v.id = ANY (release_queue_slot.picked))
        AND v.schedule_state IN ('needs_approval', 'approved', 'scheduled')
        AND (held_slot IS NULL OR v.due_at = held_slot)) THEN
    RETURN;
  END IF;
  DELETE FROM app.queue_slot_claims AS c
    WHERE c.workspace_id = release_queue_slot.workspace_id AND c.post_id = release_queue_slot.post_id;
  UPDATE app.posts AS p SET queue_id = CASE WHEN release_queue_slot.keep_queue THEN p.queue_id END, queue_slot_at = NULL
    WHERE p.workspace_id = release_queue_slot.workspace_id AND p.id = release_queue_slot.post_id;
END
$$;

ALTER FUNCTION app.release_queue_slot(workspace_id uuid, post_id uuid, picked uuid[], keep_queue boolean) OWNER TO shoutory_definer;

CREATE FUNCTION app.reschedule_target(p_ws uuid, p_variant uuid, p_args jsonb, p_absence_ok boolean) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  who constant uuid := app.principal_id();
  pid uuid;
  post_state text;
  by_kind text;
  by_id uuid;
  vstate text;
  vdue timestamptz;
  client_hold timestamptz;
  restore_hold timestamptz;
  root record;
  cancels boolean := false;
  shown text;
BEGIN
  IF jsonb_typeof(p_args) IS DISTINCT FROM 'object'
     OR EXISTS (SELECT 1 FROM jsonb_object_keys(p_args) AS k WHERE k <> ALL (ARRAY['variant_id', 'local_due', 'due_tz',
       'due_at', 'expected_due_at', 'due_disambiguation', 'operation_id', 'post_id']))
     OR NOT (jsonb_typeof(p_args -> 'local_due') = 'string' AND jsonb_typeof(p_args -> 'due_tz') = 'string'
       AND jsonb_typeof(p_args -> 'due_at') = 'string')
     OR (jsonb_exists(p_args, 'variant_id') AND p_args ->> 'variant_id' IS DISTINCT FROM p_variant::text)
     OR coalesce(p_args ->> 'due_disambiguation' NOT IN ('earlier', 'later'), false) THEN
    RAISE EXCEPTION 'post: refused' USING ERRCODE = '22023';
  END IF;
  SELECT v.post_id INTO pid FROM app.post_variants AS v WHERE v.workspace_id = p_ws AND v.id = p_variant;
  IF NOT FOUND OR (jsonb_exists(p_args, 'post_id') AND p_args ->> 'post_id' IS DISTINCT FROM pid::text) THEN
    RAISE EXCEPTION 'post: refused' USING ERRCODE = '42501';
  END IF;
  SELECT p.status, p.author_kind, p.author_id INTO post_state, by_kind, by_id FROM app.posts AS p
    WHERE p.workspace_id = p_ws AND p.id = pid AND p.deleted_at IS NULL FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'post: refused' USING ERRCODE = '42501';
  END IF;
  SELECT v.schedule_state, v.due_at, v.held_at, v.restore_held_at INTO vstate, vdue, client_hold, restore_hold
    FROM app.post_variants AS v WHERE v.workspace_id = p_ws AND v.id = p_variant FOR NO KEY UPDATE;
  IF post_state = 'archived' THEN
    RAISE EXCEPTION 'post: post_archived' USING ERRCODE = 'SH409';
  ELSIF restore_hold IS NOT NULL THEN
    RAISE EXCEPTION 'post: held_by_restore' USING ERRCODE = 'SH409';
  ELSIF client_hold IS NOT NULL THEN
    RAISE EXCEPTION 'post: held_by_client' USING ERRCODE = 'SH409';
  END IF;
  IF jsonb_exists(p_args, 'expected_due_at')
     AND date_trunc('milliseconds', vdue) IS DISTINCT FROM date_trunc('milliseconds', (p_args ->> 'expected_due_at')::timestamptz) THEN
    RAISE EXCEPTION 'post: version_changed' USING ERRCODE = 'SH409';
  END IF;
  IF vstate NOT IN ('scheduled', 'needs_approval') THEN
    SELECT o.id, o.state, o.effect INTO root FROM app.operations AS o
      WHERE o.workspace_id = p_ws AND o.variant_id = p_variant AND o.kind = 'publish' AND o.part_index = 0
        AND (o.state, o.reason_code) IS DISTINCT FROM ('cancelled', 'already_published')
        AND NOT (o.state IN ('failed', 'missed', 'cancelled', 'superseded_after_unknown_outcome') AND EXISTS (
          SELECT 1 FROM app.operations AS live WHERE live.workspace_id = p_ws AND live.variant_id = p_variant
            AND live.kind = 'publish' AND live.part_index = 0 AND live.state = 'published'))
      ORDER BY o.created_at DESC, o.id DESC LIMIT 1;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'post: post_not_scheduled' USING ERRCODE = 'SH409';
    END IF;
    IF NOT app.has_permission(p_ws, who, 'publish.resolve') AND NOT (by_kind = 'user' AND by_id = who) THEN
      RAISE EXCEPTION 'post: refused' USING ERRCODE = '42501';
    END IF;
    IF jsonb_exists(p_args, 'operation_id') AND p_args ->> 'operation_id' IS DISTINCT FROM root.id::text THEN
      RAISE EXCEPTION 'post: version_changed' USING ERRCODE = 'SH409';
    END IF;
    IF root.state = 'published' THEN
      RAISE EXCEPTION 'post: use_edit' USING ERRCODE = 'SH409';
    ELSIF root.state IN ('unknown_external_state', 'unverified', 'superseded_after_unknown_outcome') THEN
      RAISE EXCEPTION 'post: post_unknown_state' USING ERRCODE = 'SH409';
    ELSIF root.state IN ('failed', 'cancelled') THEN
      RAISE EXCEPTION 'post: post_not_scheduled' USING ERRCODE = 'SH409';
    ELSIF root.state NOT IN ('pending', 'retry_wait', 'paused', 'blocked_reconnect', 'needs_human', 'missed')
        OR (root.effect <> 'none' AND NOT (root.state = 'needs_human' AND p_absence_ok)) THEN
      RAISE EXCEPTION 'post: post_in_flight' USING ERRCODE = 'SH409';
    END IF;
    cancels := root.state <> 'missed';
  ELSIF jsonb_exists(p_args, 'operation_id') THEN
    RAISE EXCEPTION 'post: version_changed' USING ERRCODE = 'SH409';
  END IF;
  IF (p_args ->> 'due_at')::timestamptz <= clock_timestamp() THEN
    RAISE EXCEPTION 'post: in_the_past' USING ERRCODE = 'SH422';
  END IF;
  PERFORM app.release_queue_slot(p_ws, pid, ARRAY[p_variant], true);
  PERFORM app.approval_revoke_live(p_ws, ARRAY[p_variant], NULL, 'schedule_changed');
  IF cancels THEN
    UPDATE app.operations AS o SET state = 'cancelled', last_actor = 'U', reason_code = NULL, blocked_since = NULL,
        lease_owner = NULL, lease_expires_at = NULL, heartbeat_at = NULL, processing_deadline = NULL, poll_deadline = NULL,
        effect = 'none'
      WHERE o.workspace_id = p_ws AND o.id = root.id AND o.state = root.state AND o.effect = root.effect;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'post: version_changed' USING ERRCODE = 'SH409';
    END IF;
    INSERT INTO app.outbox (workspace_id, type, payload)
      VALUES (p_ws, 'operation.cancelled', jsonb_build_object('operation_id', root.id, 'from', root.state, 'to', 'cancelled'));
  END IF;
  UPDATE app.post_variants AS v SET schedule_state = 'scheduled', local_due = (p_args ->> 'local_due')::timestamp,
      due_tz = p_args ->> 'due_tz', due_at = (p_args ->> 'due_at')::timestamptz,
      due_disambiguation = p_args ->> 'due_disambiguation', publish_now = false, admit_skip_until = NULL,
      updated_at = clock_timestamp()
    WHERE v.workspace_id = p_ws AND v.id = p_variant;
  shown := CASE WHEN EXISTS (SELECT 1 FROM app.post_variants AS s
    WHERE s.workspace_id = p_ws AND s.post_id = pid AND s.schedule_state = 'held') THEN 'needs_attention'
    ELSE 'scheduled' END;
  UPDATE app.posts AS p SET status = shown, updated_at = clock_timestamp()
    WHERE p.workspace_id = p_ws AND p.id = pid AND p.status <> 'archived' AND p.status IS DISTINCT FROM shown;
  INSERT INTO app.outbox (workspace_id, type, payload)
    VALUES (p_ws, 'post.rescheduled', jsonb_build_object('variant_id', p_variant));
END
$$;

ALTER FUNCTION app.reschedule_target(p_ws uuid, p_variant uuid, p_args jsonb, p_absence_ok boolean) OWNER TO shoutory_definer;

CREATE FUNCTION app.resume_queue(workspace_id uuid, queue_id uuid) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  saved integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'resume_queue', true);
  PERFORM app.media_caller(resume_queue.workspace_id, 3, false);
  UPDATE app.queues AS q SET paused_at = NULL, version = q.version + 1, updated_at = clock_timestamp()
    WHERE q.workspace_id = resume_queue.workspace_id AND q.id = resume_queue.queue_id AND q.paused_at IS NOT NULL
    RETURNING q.version INTO saved;
  IF NOT FOUND THEN
    SELECT q.version INTO saved FROM app.queues AS q
      WHERE q.workspace_id = resume_queue.workspace_id AND q.id = resume_queue.queue_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'queue: refused' USING ERRCODE = '42501';
    END IF;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN saved;
END
$$;

ALTER FUNCTION app.resume_queue(workspace_id uuid, queue_id uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.rss_feed_delete(workspace_id uuid, feed_id uuid) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'rss_feed_delete', true);
  PERFORM app.media_caller(rss_feed_delete.workspace_id, 3, false);
  PERFORM 1 FROM app.rss_feeds AS x
    WHERE x.workspace_id = rss_feed_delete.workspace_id AND x.id = rss_feed_delete.feed_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'rss: refused' USING ERRCODE = '42501';
  END IF;
  DELETE FROM app.rss_feeds AS x
    WHERE x.workspace_id = rss_feed_delete.workspace_id AND x.id = rss_feed_delete.feed_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN true;
END
$$;

ALTER FUNCTION app.rss_feed_delete(workspace_id uuid, feed_id uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.rss_feed_failed(workspace_id uuid, feed_id uuid, claim_token uuid, reason text, next_fetch_at timestamp with time zone) RETURNS SETOF integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  held app.rss_feeds%ROWTYPE;
  count_now integer;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' THEN
    RAISE EXCEPTION 'rss: refused' USING ERRCODE = '42501';
  END IF;
  IF char_length(coalesce(rss_feed_failed.reason, '')) NOT BETWEEN 1 AND 64 OR rss_feed_failed.next_fetch_at IS NULL THEN
    RAISE EXCEPTION 'rss: the failure is out of bounds' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'rss_feed_failed', true);
  SELECT x.* INTO held FROM app.rss_feeds AS x
    WHERE x.workspace_id = rss_feed_failed.workspace_id AND x.id = rss_feed_failed.feed_id FOR UPDATE;
  IF FOUND AND held.active AND held.claim_token IS NOT DISTINCT FROM rss_feed_failed.claim_token THEN
    UPDATE app.rss_feeds AS x SET failures = x.failures + 1, last_status = rss_feed_failed.reason,
        next_fetch_at = rss_feed_failed.next_fetch_at, claimed_until = NULL, claim_token = NULL,
        updated_at = clock_timestamp()
      WHERE x.workspace_id = held.workspace_id AND x.id = held.id
      RETURNING x.failures INTO count_now;
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN NEXT count_now;
    RETURN;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.rss_feed_failed(workspace_id uuid, feed_id uuid, claim_token uuid, reason text, next_fetch_at timestamp with time zone) OWNER TO shoutory_definer;

CREATE FUNCTION app.rss_feed_pause(workspace_id uuid, feed_id uuid, expected_version integer) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  held app.rss_feeds%ROWTYPE;
  next_version integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'rss_feed_pause', true);
  PERFORM app.media_caller(rss_feed_pause.workspace_id, 3, false);
  SELECT x.* INTO held FROM app.rss_feeds AS x
    WHERE x.workspace_id = rss_feed_pause.workspace_id AND x.id = rss_feed_pause.feed_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'rss: refused' USING ERRCODE = '42501';
  END IF;
  IF held.version IS DISTINCT FROM rss_feed_pause.expected_version THEN
    RAISE EXCEPTION 'rss: stale' USING ERRCODE = 'SH409';
  END IF;
  UPDATE app.rss_feeds AS x SET active = false, pause_reason = 'user', claimed_until = NULL, claim_token = NULL,
      version = x.version + 1, updated_at = clock_timestamp()
    WHERE x.workspace_id = held.workspace_id AND x.id = held.id
    RETURNING x.version INTO next_version;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN next_version;
END
$$;

ALTER FUNCTION app.rss_feed_pause(workspace_id uuid, feed_id uuid, expected_version integer) OWNER TO shoutory_definer;

-- Sets where a feed's new items go. A read under way was taken for the queue of before, so its claim is dropped.
CREATE FUNCTION app.rss_feed_queue_set(workspace_id uuid, feed_id uuid, expected_version integer, queue_id uuid, daily_cap integer, add_signature boolean DEFAULT NULL) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  held app.rss_feeds%ROWTYPE;
  next_version integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'rss_feed_queue_set', true);
  PERFORM app.media_caller(rss_feed_queue_set.workspace_id, 3, false);
  IF rss_feed_queue_set.daily_cap IS NULL OR rss_feed_queue_set.daily_cap NOT BETWEEN 1 AND 50 THEN
    RAISE EXCEPTION 'rss: the feed is out of bounds' USING ERRCODE = '22023';
  END IF;
  SELECT x.* INTO held FROM app.rss_feeds AS x
    WHERE x.workspace_id = rss_feed_queue_set.workspace_id AND x.id = rss_feed_queue_set.feed_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'rss: refused' USING ERRCODE = '42501';
  END IF;
  IF held.version IS DISTINCT FROM rss_feed_queue_set.expected_version THEN
    RAISE EXCEPTION 'rss: stale' USING ERRCODE = 'SH409';
  END IF;
  IF rss_feed_queue_set.queue_id IS NOT NULL THEN
    PERFORM 1 FROM app.queues AS q
      WHERE q.workspace_id = held.workspace_id AND q.id = rss_feed_queue_set.queue_id FOR SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'rss: refused' USING ERRCODE = '42501';
    END IF;
    IF EXISTS (SELECT 1 FROM app.rss_feed_channels AS fc
        WHERE fc.workspace_id = held.workspace_id AND fc.feed_id = held.id
          AND NOT EXISTS (SELECT 1 FROM app.queue_channels AS qc WHERE qc.workspace_id = fc.workspace_id
            AND qc.queue_id = rss_feed_queue_set.queue_id AND qc.channel_id = fc.channel_id)) THEN
      RAISE EXCEPTION 'rss: channel_not_in_queue' USING ERRCODE = 'SH422';
    END IF;
  END IF;
  UPDATE app.rss_feeds AS x SET queue_id = rss_feed_queue_set.queue_id, daily_cap = rss_feed_queue_set.daily_cap,
      add_signature = coalesce(rss_feed_queue_set.add_signature, x.add_signature),
      claimed_until = NULL, claim_token = NULL, version = x.version + 1, updated_at = clock_timestamp()
    WHERE x.workspace_id = held.workspace_id AND x.id = held.id
    RETURNING x.version INTO next_version;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN next_version;
END
$$;

ALTER FUNCTION app.rss_feed_queue_set(workspace_id uuid, feed_id uuid, expected_version integer, queue_id uuid, daily_cap integer, add_signature boolean) OWNER TO shoutory_definer;

CREATE FUNCTION app.rss_feed_resume(workspace_id uuid, feed_id uuid, expected_version integer) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  held app.rss_feeds%ROWTYPE;
  next_version integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'rss_feed_resume', true);
  PERFORM app.media_caller(rss_feed_resume.workspace_id, 3, false);
  SELECT x.* INTO held FROM app.rss_feeds AS x
    WHERE x.workspace_id = rss_feed_resume.workspace_id AND x.id = rss_feed_resume.feed_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'rss: refused' USING ERRCODE = '42501';
  END IF;
  IF held.version IS DISTINCT FROM rss_feed_resume.expected_version THEN
    RAISE EXCEPTION 'rss: stale' USING ERRCODE = 'SH409';
  END IF;
  UPDATE app.rss_feeds AS x SET active = true, pause_reason = NULL, failures = 0, next_fetch_at = clock_timestamp(),
      claimed_until = NULL, claim_token = NULL,
      created_by = CASE WHEN held.pause_reason = 'author_unavailable' THEN app.principal_id() ELSE x.created_by END,
      notice_streak = x.notice_streak + CASE WHEN held.pause_reason IN ('author_unavailable', 'channels_unavailable')
        OR held.failures >= 5 THEN 1 ELSE 0 END,
      version = x.version + 1, updated_at = clock_timestamp()
    WHERE x.workspace_id = held.workspace_id AND x.id = held.id
    RETURNING x.version INTO next_version;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN next_version;
END
$$;

ALTER FUNCTION app.rss_feed_resume(workspace_id uuid, feed_id uuid, expected_version integer) OWNER TO shoutory_definer;

CREATE FUNCTION app.rss_feed_save(workspace_id uuid, url text, interval_minutes integer, channel_ids uuid[], add_signature boolean DEFAULT false) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  made uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'rss_feed_save', true);
  PERFORM app.media_caller(rss_feed_save.workspace_id, 3, false);
  IF char_length(coalesce(rss_feed_save.url, '')) NOT BETWEEN 1 AND 2048 OR rss_feed_save.url !~ '^https://'
      OR rss_feed_save.interval_minutes IS NULL OR rss_feed_save.interval_minutes NOT BETWEEN 15 AND 1440
      OR coalesce(cardinality(rss_feed_save.channel_ids), 0) NOT BETWEEN 1 AND 20
      OR cardinality(rss_feed_save.channel_ids) <> (SELECT count(DISTINCT c) FROM unnest(rss_feed_save.channel_ids) AS c) THEN
    RAISE EXCEPTION 'rss: the feed is out of bounds' USING ERRCODE = '22023';
  END IF;
  IF (SELECT count(*) FROM app.channels AS c WHERE c.workspace_id = rss_feed_save.workspace_id
      AND c.id = ANY (rss_feed_save.channel_ids)) <> cardinality(rss_feed_save.channel_ids) THEN
    RAISE EXCEPTION 'rss: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM app.workspaces AS w WHERE w.id = rss_feed_save.workspace_id FOR NO KEY UPDATE;
  IF (SELECT count(*) FROM app.rss_feeds AS f WHERE f.workspace_id = rss_feed_save.workspace_id) >= 20 THEN
    RAISE EXCEPTION 'rss: feed_cap' USING ERRCODE = 'SH429';
  END IF;
  BEGIN
    INSERT INTO app.rss_feeds (workspace_id, url, interval_minutes, created_by, add_signature)
      VALUES (rss_feed_save.workspace_id, rss_feed_save.url, rss_feed_save.interval_minutes, app.principal_id(),
        coalesce(rss_feed_save.add_signature, false))
      RETURNING id INTO made;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'rss: duplicate_address' USING ERRCODE = 'SH409';
  END;
  INSERT INTO app.rss_feed_channels (workspace_id, feed_id, channel_id)
    SELECT rss_feed_save.workspace_id, made, c FROM unnest(rss_feed_save.channel_ids) AS c;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN made;
END
$$;

ALTER FUNCTION app.rss_feed_save(workspace_id uuid, url text, interval_minutes integer, channel_ids uuid[], add_signature boolean) OWNER TO shoutory_definer;

CREATE FUNCTION app.rss_feeds_claim(p_limit integer) RETURNS TABLE(id uuid, workspace_id uuid, url text, etag text, last_modified text, interval_minutes integer, failures integer, first_run boolean, claim_token uuid, channels jsonb, queue_tz text, queue_slots jsonb, queue_held jsonb, variables jsonb)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' THEN
    RAISE EXCEPTION 'rss: refused' USING ERRCODE = '42501';
  END IF;
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'rss_feeds_claim: the limit is 1 to 100' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'rss_feeds_claim', true);
  RETURN QUERY
    WITH due AS (
      SELECT f.workspace_id AS ws, f.id AS feed FROM app.rss_feeds AS f
        JOIN app.workspaces AS w ON w.id = f.workspace_id
        WHERE f.active AND w.archived_at IS NULL AND f.next_fetch_at <= clock_timestamp()
          AND (f.claimed_until IS NULL OR f.claimed_until < clock_timestamp())
        ORDER BY f.next_fetch_at, f.id LIMIT p_limit FOR UPDATE OF f SKIP LOCKED),
    taken AS (
      UPDATE app.rss_feeds AS x SET claimed_until = clock_timestamp() + interval '2 minutes',
          claim_token = gen_random_uuid(), updated_at = clock_timestamp()
        FROM due WHERE x.workspace_id = due.ws AND x.id = due.feed
        RETURNING x.id, x.workspace_id, x.url, x.etag, x.last_modified, x.interval_minutes, x.failures,
          x.last_fetched_at, x.claim_token, x.queue_id, x.add_signature)
    SELECT t.id, t.workspace_id, t.url, t.etag, t.last_modified, t.interval_minutes, t.failures,
        t.last_fetched_at IS NULL, t.claim_token,
        coalesce((SELECT jsonb_agg(jsonb_build_object('id', c.id, 'provider_id', c.provider_id, 'limits',
              (SELECT s.limits FROM app.channel_capability_snapshots AS s
                WHERE s.workspace_id = c.workspace_id AND s.channel_id = c.id ORDER BY s.epoch DESC LIMIT 1),
              'signature', (SELECT g.body FROM app.snippets AS g
                WHERE t.add_signature AND g.workspace_id = c.workspace_id AND g.id = c.default_signature_id),
              'utm', (SELECT jsonb_build_object('source', u.source, 'medium', u.medium, 'campaign', u.campaign,
                  'content', u.content, 'term', u.term) FROM app.utm_presets AS u
                WHERE t.add_signature AND u.workspace_id = c.workspace_id AND u.id = c.default_utm_preset_id))
            ORDER BY c.id)
          FROM app.rss_feed_channels AS fc
          JOIN app.channels AS c ON c.workspace_id = fc.workspace_id AND c.id = fc.channel_id
          WHERE fc.workspace_id = t.workspace_id AND fc.feed_id = t.id AND c.connection_state = 'connected'), '[]'),
        q.tz,
        coalesce((SELECT jsonb_agg(jsonb_build_object('weekday', s.weekday, 'local_time', to_char(s.local_time, 'HH24:MI'))
            ORDER BY s.weekday, s.local_time)
          FROM app.queue_slots AS s WHERE s.workspace_id = t.workspace_id AND s.queue_id = t.queue_id), '[]'),
        coalesce((SELECT jsonb_agg(to_char(k.slot_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') ORDER BY k.slot_at)
          FROM app.queue_slot_claims AS k WHERE k.workspace_id = t.workspace_id AND k.queue_id = t.queue_id
            AND k.slot_at > clock_timestamp() AND k.slot_at <= clock_timestamp() + interval '60 days'), '[]'),
        coalesce((SELECT jsonb_object_agg(v.name, v.body) FROM app.snippets AS v
          WHERE t.add_signature AND v.workspace_id = t.workspace_id AND v.kind = 'variable'), '{}')
      FROM taken AS t
      LEFT JOIN app.queues AS q ON q.workspace_id = t.workspace_id AND q.id = t.queue_id
      ORDER BY t.id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.rss_feeds_claim(p_limit integer) OWNER TO shoutory_definer;

RESET ROLE;
CREATE FUNCTION app.search_fold(text) RETURNS text
    LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $_$
  SELECT translate(lower($1),
    U&'\06CC\06A9\0622\0623\0625\0671\0629\0649\0660\0661\0662\0663\0664\0665\0666\0667\0668\0669\06F0\06F1\06F2\06F3\06F4\06F5\06F6\06F7\06F8\06F9\0640\064B\064C\064D\064E\064F\0650\0651\0652\0653\0654\0655\0656\0657\0658\0659\065A\065B\065C\065D\065E\065F\0670',
    U&'\064A\0643\0627\0627\0627\0627\0647\064A0123456789' || '0123456789')
$_$;

ALTER FUNCTION app.search_fold(text) OWNER TO shoutory_owner;

SET ROLE shoutory_definer;
CREATE FUNCTION app.short_link_record(workspace_id uuid, post_id uuid, variant_id uuid, links jsonb) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  written integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'short_link_record', true);
  PERFORM app.media_caller(short_link_record.workspace_id, 3, false);
  IF jsonb_typeof(short_link_record.links) IS DISTINCT FROM 'array' OR jsonb_array_length(short_link_record.links) > 10 THEN
    RAISE EXCEPTION 'short_link: at most 10 links of an array' USING ERRCODE = '22023';
  END IF;
  PERFORM 1 FROM app.post_variants AS v
    WHERE v.workspace_id = short_link_record.workspace_id AND v.post_id = short_link_record.post_id
      AND v.id = short_link_record.variant_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'short_link: refused' USING ERRCODE = '42501';
  END IF;
  INSERT INTO app.short_links (workspace_id, post_id, variant_id, original, shortened)
    SELECT short_link_record.workspace_id, short_link_record.post_id, short_link_record.variant_id, e.original,
        e.shortened
      FROM jsonb_to_recordset(short_link_record.links) AS e (original text, shortened text)
    ON CONFLICT ON CONSTRAINT short_links_variant_url_key DO NOTHING;
  GET DIAGNOSTICS written = ROW_COUNT;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN written;
END
$$;

ALTER FUNCTION app.short_link_record(workspace_id uuid, post_id uuid, variant_id uuid, links jsonb) OWNER TO shoutory_definer;

CREATE FUNCTION app.snippet_delete(workspace_id uuid, snippet_id uuid) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'snippet_delete', true);
  PERFORM app.media_caller(snippet_delete.workspace_id, 3, false);
  PERFORM 1 FROM app.snippets AS s
    WHERE s.workspace_id = snippet_delete.workspace_id AND s.id = snippet_delete.snippet_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'snippet: refused' USING ERRCODE = '42501';
  END IF;
  DELETE FROM app.snippets AS s
    WHERE s.workspace_id = snippet_delete.workspace_id AND s.id = snippet_delete.snippet_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN true;
END
$$;

ALTER FUNCTION app.snippet_delete(workspace_id uuid, snippet_id uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.snippet_save(workspace_id uuid, target_snippet uuid, kind text, name text, body text, expected_version integer) RETURNS TABLE(snippet_id uuid, version integer)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $_$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  saved uuid;
  newer integer;
  stored_kind text;
BEGIN
  PERFORM set_config('app.job_purpose', 'snippet_save', true);
  PERFORM app.media_caller(snippet_save.workspace_id, 3, false);
  IF snippet_save.kind IS NULL OR snippet_save.kind NOT IN ('snippet', 'signature', 'variable')
      OR char_length(btrim(coalesce(snippet_save.name, ''))) NOT BETWEEN 1 AND 60
      OR char_length(coalesce(snippet_save.body, '')) NOT BETWEEN 1 AND 2000
      OR (snippet_save.kind = 'variable' AND (btrim(snippet_save.name) !~ '^[a-z][a-z0-9_]{0,31}$'
        OR char_length(snippet_save.body) > 500)) THEN
    RAISE EXCEPTION 'snippet: the kind, name or body is out of bounds' USING ERRCODE = '22023';
  END IF;
  BEGIN
    IF snippet_save.target_snippet IS NULL THEN
      IF snippet_save.expected_version IS NOT NULL THEN
        RAISE EXCEPTION 'snippet: a new snippet has no version' USING ERRCODE = '22023';
      END IF;
      PERFORM 1 FROM app.workspaces AS w WHERE w.id = snippet_save.workspace_id FOR NO KEY UPDATE;
      IF (SELECT count(*) FROM app.snippets AS s WHERE s.workspace_id = snippet_save.workspace_id) >= 200 THEN
        RAISE EXCEPTION 'snippet: snippet_cap' USING ERRCODE = '53400';
      END IF;
      INSERT INTO app.snippets (workspace_id, kind, name, body, created_by)
        VALUES (snippet_save.workspace_id, snippet_save.kind, btrim(snippet_save.name), snippet_save.body,
          app.principal_id())
        RETURNING snippets.id, snippets.version INTO saved, newer;
    ELSE
      SELECT s.kind INTO stored_kind FROM app.snippets AS s
        WHERE s.workspace_id = snippet_save.workspace_id AND s.id = snippet_save.target_snippet FOR UPDATE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'snippet: refused' USING ERRCODE = '42501';
      END IF;
      IF stored_kind <> snippet_save.kind THEN
        RAISE EXCEPTION 'snippet: snippet_kind_fixed' USING ERRCODE = 'SH422';
      END IF;
      UPDATE app.snippets AS s SET name = btrim(snippet_save.name), body = snippet_save.body,
          version = s.version + 1, updated_at = clock_timestamp()
        WHERE s.workspace_id = snippet_save.workspace_id AND s.id = snippet_save.target_snippet
          AND s.version = snippet_save.expected_version
        RETURNING s.id, s.version INTO saved, newer;
      IF saved IS NULL THEN
        RAISE EXCEPTION 'snippet: version_changed' USING ERRCODE = 'SH409';
      END IF;
    END IF;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'snippet: snippet_exists' USING ERRCODE = 'SH409';
  END;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN QUERY SELECT saved, newer;
END
$_$;

ALTER FUNCTION app.snippet_save(workspace_id uuid, target_snippet uuid, kind text, name text, body text, expected_version integer) OWNER TO shoutory_definer;

CREATE FUNCTION app.template_delete(workspace_id uuid, template_id uuid) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'template_delete', true);
  PERFORM app.media_caller(template_delete.workspace_id, 3, false);
  PERFORM 1 FROM app.templates AS t
    WHERE t.workspace_id = template_delete.workspace_id AND t.id = template_delete.template_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'template: refused' USING ERRCODE = '42501';
  END IF;
  DELETE FROM app.templates AS t
    WHERE t.workspace_id = template_delete.workspace_id AND t.id = template_delete.template_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN true;
END
$$;

ALTER FUNCTION app.template_delete(workspace_id uuid, template_id uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.template_save(workspace_id uuid, target_template uuid, name text, snapshot jsonb, expected_version integer) RETURNS TABLE(template_id uuid, version integer)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  saved uuid;
  newer integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'template_save', true);
  PERFORM app.media_caller(template_save.workspace_id, 3, false);
  IF char_length(btrim(coalesce(template_save.name, ''))) NOT BETWEEN 1 AND 60
      OR (template_save.snapshot IS NULL AND template_save.target_template IS NULL) THEN
    RAISE EXCEPTION 'template: the name or snapshot is out of bounds' USING ERRCODE = '22023';
  END IF;
  IF template_save.snapshot IS NOT NULL THEN
    IF jsonb_typeof(template_save.snapshot) IS DISTINCT FROM 'object'
        OR jsonb_typeof(template_save.snapshot -> 'variants') IS DISTINCT FROM 'array'
        OR jsonb_typeof(coalesce(template_save.snapshot -> 'label_ids', '[]'::jsonb)) <> 'array'
        OR octet_length(template_save.snapshot::text) > 262144 THEN
      RAISE EXCEPTION 'template: the name or snapshot is out of bounds' USING ERRCODE = '22023';
    END IF;
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(template_save.snapshot -> 'variants') AS v (item)
        WHERE jsonb_typeof(v.item) <> 'object'
          OR jsonb_array_length(coalesce(NULLIF(v.item -> 'media', 'null'::jsonb), '[]'::jsonb)) > 0) THEN
      RAISE EXCEPTION 'template: a template holds no media' USING ERRCODE = '22023';
    END IF;
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(template_save.snapshot -> 'variants') AS v (item)
        WHERE NOT EXISTS (SELECT 1 FROM app.channels AS c
          WHERE c.workspace_id = template_save.workspace_id AND c.id::text = lower(v.item ->> 'channel_id')))
       OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(coalesce(template_save.snapshot -> 'label_ids', '[]'::jsonb))
          AS l (label_id)
        WHERE NOT EXISTS (SELECT 1 FROM app.labels AS x
          WHERE x.workspace_id = template_save.workspace_id AND x.id::text = lower(l.label_id))) THEN
      RAISE EXCEPTION 'template: refused' USING ERRCODE = '42501';
    END IF;
  END IF;
  BEGIN
    IF template_save.target_template IS NULL THEN
      IF template_save.expected_version IS NOT NULL THEN
        RAISE EXCEPTION 'template: a new template has no version' USING ERRCODE = '22023';
      END IF;
      PERFORM 1 FROM app.workspaces AS w WHERE w.id = template_save.workspace_id FOR NO KEY UPDATE;
      IF (SELECT count(*) FROM app.templates AS t WHERE t.workspace_id = template_save.workspace_id) >= 100 THEN
        RAISE EXCEPTION 'template: template_cap' USING ERRCODE = '53400';
      END IF;
      INSERT INTO app.templates (workspace_id, name, snapshot, created_by)
        VALUES (template_save.workspace_id, btrim(template_save.name), template_save.snapshot, app.principal_id())
        RETURNING templates.id, templates.version INTO saved, newer;
    ELSE
      PERFORM 1 FROM app.templates AS t
        WHERE t.workspace_id = template_save.workspace_id AND t.id = template_save.target_template FOR UPDATE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'template: refused' USING ERRCODE = '42501';
      END IF;
      UPDATE app.templates AS t SET name = btrim(template_save.name), snapshot = coalesce(template_save.snapshot, t.snapshot),
          version = t.version + 1, updated_at = clock_timestamp()
        WHERE t.workspace_id = template_save.workspace_id AND t.id = template_save.target_template
          AND t.version = template_save.expected_version
        RETURNING t.id, t.version INTO saved, newer;
      IF saved IS NULL THEN
        RAISE EXCEPTION 'template: version_changed' USING ERRCODE = 'SH409';
      END IF;
    END IF;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'template: template_exists' USING ERRCODE = 'SH409';
  END;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN QUERY SELECT saved, newer;
END
$$;

ALTER FUNCTION app.template_save(workspace_id uuid, target_template uuid, name text, snapshot jsonb, expected_version integer) OWNER TO shoutory_definer;

-- What a channel adds to the text it sends. The last change wins.
CREATE FUNCTION app.channel_defaults_set(workspace_id uuid, channel_id uuid, signature_id uuid, utm_preset_id uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
BEGIN
  PERFORM set_config('app.job_purpose', 'channel_defaults_set', true);
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL THEN
    RAISE EXCEPTION 'channel_defaults_set: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM app.permission_enter('channel_defaults_set', channel_defaults_set.workspace_id, caller, 'channels.manage');
  -- Held until the commit, so neither is deleted between the check and the write.
  IF channel_defaults_set.signature_id IS NOT NULL THEN
    PERFORM 1 FROM app.snippets AS s WHERE s.workspace_id = channel_defaults_set.workspace_id
      AND s.id = channel_defaults_set.signature_id AND s.kind = 'signature' FOR KEY SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'channel_defaults_set: refused' USING ERRCODE = '42501';
    END IF;
  END IF;
  IF channel_defaults_set.utm_preset_id IS NOT NULL THEN
    PERFORM 1 FROM app.utm_presets AS u WHERE u.workspace_id = channel_defaults_set.workspace_id
      AND u.id = channel_defaults_set.utm_preset_id FOR KEY SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'channel_defaults_set: refused' USING ERRCODE = '42501';
    END IF;
  END IF;
  UPDATE app.channels AS c SET default_signature_id = channel_defaults_set.signature_id,
      default_utm_preset_id = channel_defaults_set.utm_preset_id
    WHERE c.workspace_id = channel_defaults_set.workspace_id AND c.id = channel_defaults_set.channel_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'channel_defaults_set: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.channel_defaults_set(workspace_id uuid, channel_id uuid, signature_id uuid, utm_preset_id uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.utm_preset_delete(workspace_id uuid, preset_id uuid) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  removed integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'utm_preset_delete', true);
  PERFORM app.media_caller(utm_preset_delete.workspace_id, 3, false);
  PERFORM 1 FROM app.utm_presets AS p
    WHERE p.workspace_id = utm_preset_delete.workspace_id AND p.id = utm_preset_delete.preset_id FOR UPDATE;
  DELETE FROM app.utm_presets AS p
    WHERE p.workspace_id = utm_preset_delete.workspace_id AND p.id = utm_preset_delete.preset_id;
  GET DIAGNOSTICS removed = ROW_COUNT;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN removed > 0;
END
$$;

ALTER FUNCTION app.utm_preset_delete(workspace_id uuid, preset_id uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.utm_preset_save(workspace_id uuid, target_preset uuid, name text, source text, medium text, campaign text, content text, term text) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  saved uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'utm_preset_save', true);
  PERFORM app.media_caller(utm_preset_save.workspace_id, 3, false);
  BEGIN
    IF utm_preset_save.target_preset IS NULL THEN
      PERFORM 1 FROM app.workspaces AS w WHERE w.id = utm_preset_save.workspace_id FOR NO KEY UPDATE;
      IF (SELECT count(*) FROM app.utm_presets AS p WHERE p.workspace_id = utm_preset_save.workspace_id) >= 100 THEN
        RAISE EXCEPTION 'utm_preset: preset_cap' USING ERRCODE = '53400';
      END IF;
      INSERT INTO app.utm_presets (workspace_id, name, source, medium, campaign, content, term, created_by)
        VALUES (utm_preset_save.workspace_id, btrim(utm_preset_save.name), utm_preset_save.source,
          utm_preset_save.medium, utm_preset_save.campaign, utm_preset_save.content, utm_preset_save.term,
          app.principal_id())
        RETURNING utm_presets.id INTO saved;
    ELSE
      UPDATE app.utm_presets AS p SET name = coalesce(btrim(utm_preset_save.name), p.name),
          source = coalesce(utm_preset_save.source, p.source), medium = coalesce(utm_preset_save.medium, p.medium),
          campaign = coalesce(utm_preset_save.campaign, p.campaign),
          content = CASE WHEN utm_preset_save.content IS NULL THEN p.content
            ELSE nullif(utm_preset_save.content, '') END,
          term = CASE WHEN utm_preset_save.term IS NULL THEN p.term ELSE nullif(utm_preset_save.term, '') END,
          updated_at = clock_timestamp()
        WHERE p.workspace_id = utm_preset_save.workspace_id AND p.id = utm_preset_save.target_preset
        RETURNING p.id INTO saved;
      IF saved IS NULL THEN
        RAISE EXCEPTION 'utm_preset: refused' USING ERRCODE = '42501';
      END IF;
    END IF;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'utm_preset: utm_preset_exists' USING ERRCODE = 'SH409';
  END;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN saved;
END
$$;

ALTER FUNCTION app.utm_preset_save(workspace_id uuid, target_preset uuid, name text, source text, medium text, campaign text, content text, term text) OWNER TO shoutory_definer;

RESET ROLE;
CREATE FUNCTION app.variant_search_text(body text, parts jsonb) RETURNS text
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  SELECT app.search_fold(body || ' ' || coalesce((SELECT string_agg(e ->> 'text', ' ')
    FROM jsonb_array_elements(CASE WHEN jsonb_typeof(parts) = 'array' THEN parts ELSE '[]'::jsonb END) AS e), ''))
$$;

ALTER FUNCTION app.variant_search_text(body text, parts jsonb) OWNER TO shoutory_owner;

SET ROLE shoutory_definer;
CREATE FUNCTION app.zone_recompute_apply(p_workspace uuid, p_variant uuid, p_expected_due_at timestamp with time zone, p_new_due_at timestamp with time zone) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  applied boolean := false;
  pid uuid;
  held_queue uuid;
  held_slot timestamptz;
  old_due timestamptz;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' THEN
    RAISE EXCEPTION 'zone recompute: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'zone_recompute_apply', true);
  SELECT v.post_id INTO pid FROM app.post_variants AS v WHERE v.workspace_id = p_workspace AND v.id = p_variant;
  SELECT p.queue_id, p.queue_slot_at INTO held_queue, held_slot FROM app.posts AS p
    WHERE p.workspace_id = p_workspace AND p.id = pid FOR NO KEY UPDATE;
  -- Every channel this call may move, locked in the order of their ids.
  PERFORM 1 FROM app.post_variants AS v WHERE v.workspace_id = p_workspace AND v.post_id = pid
    AND (v.id = p_variant OR v.due_at = held_slot) ORDER BY v.id FOR UPDATE;
  SELECT v.due_at INTO old_due FROM app.post_variants AS v
    JOIN app.posts AS p ON p.workspace_id = v.workspace_id AND p.id = v.post_id
    JOIN app.workspaces AS w ON w.id = v.workspace_id
    WHERE v.workspace_id = p_workspace AND v.id = p_variant
      AND v.schedule_state IN ('needs_approval', 'approved', 'scheduled') AND NOT v.publish_now
      AND v.due_at > clock_timestamp()
      AND p.deleted_at IS NULL AND p.status <> 'archived' AND w.archived_at IS NULL
      AND date_trunc('milliseconds', v.due_at) = date_trunc('milliseconds', p_expected_due_at);
  IF FOUND AND p_new_due_at > clock_timestamp()
      AND NOT EXISTS (SELECT 1 FROM app.operations AS o WHERE o.workspace_id = p_workspace AND o.variant_id = p_variant
        AND o.state NOT IN ('published', 'failed', 'cancelled', 'missed', 'superseded_after_unknown_outcome')) THEN
    IF held_slot = old_due THEN
      -- The post waits at its queue slot, and a paused queue holds only what stands there: the slot moves whole.
      UPDATE app.post_variants AS v SET due_at = p_new_due_at, updated_at = clock_timestamp()
        WHERE v.workspace_id = p_workspace AND v.post_id = pid AND v.due_at = held_slot
          AND v.schedule_state IN ('needs_approval', 'approved', 'scheduled') AND NOT v.publish_now
          AND NOT EXISTS (SELECT 1 FROM app.operations AS o WHERE o.workspace_id = p_workspace AND o.variant_id = v.id
            AND o.state NOT IN ('published', 'failed', 'cancelled', 'missed', 'superseded_after_unknown_outcome'));
      UPDATE app.posts AS p SET queue_slot_at = p_new_due_at WHERE p.workspace_id = p_workspace AND p.id = pid;
      DELETE FROM app.queue_slot_claims AS c WHERE c.workspace_id = p_workspace AND c.post_id = pid;
      IF FOUND THEN
        -- A claim of another post already there stays that post's, and the two share the slot.
        INSERT INTO app.queue_slot_claims (workspace_id, queue_id, slot_at, post_id)
          VALUES (p_workspace, held_queue, p_new_due_at, pid)
          ON CONFLICT ON CONSTRAINT queue_slot_claims_pkey DO NOTHING;
      END IF;
    ELSE
      UPDATE app.post_variants AS v SET due_at = p_new_due_at, updated_at = clock_timestamp()
        WHERE v.workspace_id = p_workspace AND v.id = p_variant;
    END IF;
    applied := true;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN applied;
END
$$;

ALTER FUNCTION app.zone_recompute_apply(p_workspace uuid, p_variant uuid, p_expected_due_at timestamp with time zone, p_new_due_at timestamp with time zone) OWNER TO shoutory_definer;

CREATE FUNCTION app.zone_recompute_candidates(p_after uuid, p_limit integer) RETURNS TABLE(workspace_id uuid, variant_id uuid, local_due timestamp without time zone, due_tz text, due_disambiguation text, due_at timestamp with time zone)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' THEN
    RAISE EXCEPTION 'zone recompute: refused' USING ERRCODE = '42501';
  END IF;
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'zone_recompute_candidates: the limit is 1 to 500' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'zone_recompute_candidates', true);
  RETURN QUERY
    SELECT v.workspace_id, v.id, v.local_due, v.due_tz, v.due_disambiguation, v.due_at
      FROM app.post_variants AS v
      JOIN app.posts AS p ON p.workspace_id = v.workspace_id AND p.id = v.post_id
      JOIN app.workspaces AS w ON w.id = v.workspace_id
      WHERE v.schedule_state IN ('needs_approval', 'approved', 'scheduled') AND NOT v.publish_now
        AND v.due_at > clock_timestamp()
        AND v.local_due IS NOT NULL AND v.due_tz IS NOT NULL
        AND p.deleted_at IS NULL AND p.status <> 'archived' AND w.archived_at IS NULL
        AND (p_after IS NULL OR v.id > p_after)
      ORDER BY v.id LIMIT p_limit;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.zone_recompute_candidates(p_after uuid, p_limit integer) OWNER TO shoutory_definer;

CREATE FUNCTION app.zone_rule_state_read() RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  stored text;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' THEN
    RAISE EXCEPTION 'zone recompute: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'zone_rule_state_read', true);
  SELECT s.rule INTO stored FROM app.zone_rule_state AS s;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN stored;
END
$$;

ALTER FUNCTION app.zone_rule_state_read() OWNER TO shoutory_definer;

CREATE FUNCTION app.zone_rule_state_write(p_rule text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' THEN
    RAISE EXCEPTION 'zone recompute: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'zone_rule_state_write', true);
  INSERT INTO app.zone_rule_state (rule, checked_at) VALUES (p_rule, clock_timestamp())
    ON CONFLICT (only_row) DO UPDATE SET rule = EXCLUDED.rule, checked_at = EXCLUDED.checked_at;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.zone_rule_state_write(p_rule text) OWNER TO shoutory_definer;

RESET ROLE;
CREATE TABLE app.labels (
    id uuid DEFAULT uuidv7() NOT NULL,
    workspace_id uuid NOT NULL,
    name text NOT NULL,
    colour text NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT labels_colour_check CHECK ((colour = ANY (ARRAY['red'::text, 'orange'::text, 'green'::text, 'teal'::text, 'blue'::text, 'purple'::text, 'pink'::text, 'grey'::text]))),
    CONSTRAINT labels_name_check CHECK (((char_length(name) >= 1) AND (char_length(name) <= 60))),
    CONSTRAINT labels_version_check CHECK ((version > 0))
);

ALTER TABLE ONLY app.labels FORCE ROW LEVEL SECURITY;

ALTER TABLE app.labels OWNER TO shoutory_owner;

CREATE TABLE app.post_labels (
    workspace_id uuid NOT NULL,
    post_id uuid NOT NULL,
    label_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL
);

ALTER TABLE ONLY app.post_labels FORCE ROW LEVEL SECURITY;

ALTER TABLE app.post_labels OWNER TO shoutory_owner;

CREATE TABLE app.post_variants (
    id uuid DEFAULT uuidv7() NOT NULL,
    workspace_id uuid NOT NULL,
    post_id uuid NOT NULL,
    channel_id uuid NOT NULL,
    locale text,
    post_type text DEFAULT 'text'::text NOT NULL,
    text text DEFAULT ''::text NOT NULL,
    parts jsonb DEFAULT '[]'::jsonb NOT NULL,
    settings jsonb DEFAULT '{}'::jsonb NOT NULL,
    schedule_state text DEFAULT 'draft'::text NOT NULL,
    local_due timestamp without time zone,
    due_tz text,
    due_at timestamp with time zone,
    frozen_version_id uuid,
    presence text DEFAULT 'present'::text NOT NULL,
    external_id text,
    permalink text,
    published_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    admit_skip_until timestamp with time zone,
    publish_now boolean DEFAULT false NOT NULL,
    due_disambiguation text,
    resume_count integer DEFAULT 0 NOT NULL,
    held_at timestamp with time zone,
    held_by_contact uuid,
    -- Set by a restore on what may already have gone out: it waits for a person.
    restore_held_at timestamp with time zone,
    search_text text GENERATED ALWAYS AS (app.variant_search_text(text, parts)) STORED,
    card jsonb,
    -- When the published notice next looks at this target: empty until it has, infinity once no notice can follow.
    notice_next_at timestamp with time zone,
    -- The key or app that last scheduled or sent this target; empty where a person did, and on a copy.
    sent_by_agent uuid,
    CONSTRAINT post_variants_card_check CHECK ((octet_length((card)::text) <= 16384)),
    CONSTRAINT post_variants_resume_count_check CHECK (((resume_count >= 0) AND (resume_count <= 5))),
    CONSTRAINT post_variants_due_disambiguation_check CHECK ((due_disambiguation = ANY (ARRAY['earlier'::text, 'later'::text]))),
    CONSTRAINT post_variants_due_tz_check CHECK (((char_length(due_tz) >= 1) AND (char_length(due_tz) <= 64))),
    CONSTRAINT post_variants_external_id_check CHECK ((char_length(external_id) <= 512)),
    CONSTRAINT post_variants_locale_check CHECK (((char_length(locale) >= 2) AND (char_length(locale) <= 35))),
    CONSTRAINT post_variants_locale_shape CHECK ((locale ~ '^[A-Za-z]{2,8}(-[A-Za-z0-9]{1,8})*$'::text)),
    CONSTRAINT post_variants_parts_check CHECK (((jsonb_typeof(parts) = 'array'::text) AND (octet_length((parts)::text) <= 262144))),
    CONSTRAINT post_variants_permalink_check CHECK ((char_length(permalink) <= 2048)),
    CONSTRAINT post_variants_post_type_check CHECK ((post_type = ANY (ARRAY['text'::text, 'image'::text, 'multi_image'::text, 'video'::text, 'document'::text, 'article'::text, 'reel'::text, 'story'::text, 'event'::text, 'offer'::text]))),
    CONSTRAINT post_variants_presence_check CHECK ((presence = ANY (ARRAY['present'::text, 'removal_pending'::text, 'removal_unknown'::text, 'removed_at_provider'::text, 'removal_reported'::text]))),
    CONSTRAINT post_variants_schedule_state_check CHECK ((schedule_state = ANY (ARRAY['draft'::text, 'needs_approval'::text, 'approved'::text, 'scheduled'::text, 'held'::text, 'in_progress'::text, 'settled'::text]))),
    CONSTRAINT post_variants_settings_check CHECK (((jsonb_typeof(settings) = 'object'::text) AND (octet_length((settings)::text) <= 65536))),
    CONSTRAINT post_variants_text_check CHECK ((char_length(text) <= 100000))
);

ALTER TABLE ONLY app.post_variants FORCE ROW LEVEL SECURITY;

ALTER TABLE app.post_variants OWNER TO shoutory_owner;

CREATE TABLE app.post_versions (
    id uuid DEFAULT uuidv7() NOT NULL,
    workspace_id uuid NOT NULL,
    post_id uuid NOT NULL,
    version_no integer NOT NULL,
    kind text NOT NULL,
    snapshot jsonb NOT NULL,
    snapshot_hash bytea NOT NULL,
    created_by uuid NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT post_versions_kind_check CHECK ((kind = ANY (ARRAY['autosave'::text, 'save'::text, 'submitted'::text, 'scheduled'::text]))),
    CONSTRAINT post_versions_snapshot_check CHECK (((jsonb_typeof(snapshot) = 'object'::text) AND (octet_length((snapshot)::text) <= 1048576))),
    CONSTRAINT post_versions_snapshot_hash_check CHECK ((octet_length(snapshot_hash) = 32)),
    CONSTRAINT post_versions_version_no_check CHECK ((version_no > 0))
);

ALTER TABLE ONLY app.post_versions FORCE ROW LEVEL SECURITY;

ALTER TABLE app.post_versions OWNER TO shoutory_owner;

CREATE TABLE app.posts (
    id uuid DEFAULT uuidv7() NOT NULL,
    workspace_id uuid NOT NULL,
    author_kind text NOT NULL,
    author_id uuid NOT NULL,
    origin text DEFAULT 'ui'::text NOT NULL,
    status text DEFAULT 'draft'::text NOT NULL,
    targets_total integer DEFAULT 0 NOT NULL,
    targets_published integer DEFAULT 0 NOT NULL,
    targets_published_not_live integer DEFAULT 0 NOT NULL,
    current_version_id uuid,
    first_due_at timestamp with time zone,
    published_at timestamp with time zone,
    deleted_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    queue_id uuid,
    queue_slot_at timestamp with time zone,
    recurrence_rule_id uuid,
    occurrence_local timestamp without time zone,
    campaign_id uuid,
    evergreen_item_id uuid,
    origin_principal uuid,
    approval_asked_by uuid,
    CONSTRAINT posts_author_kind_check CHECK ((author_kind = ANY (ARRAY['user'::text, 'service'::text]))),
    CONSTRAINT posts_origin_check CHECK ((origin = ANY (ARRAY['ui'::text, 'recurrence'::text, 'csv'::text, 'rss'::text, 'evergreen'::text, 'api'::text, 'mcp'::text, 'cli'::text]))),
    CONSTRAINT posts_queue_slot_check CHECK (((queue_slot_at IS NULL) OR (queue_id IS NOT NULL))),
    CONSTRAINT posts_status_check CHECK ((status = ANY (ARRAY['draft'::text, 'in_review'::text, 'changes_requested'::text, 'approved'::text, 'scheduled'::text, 'publishing'::text, 'published'::text, 'partially_published'::text, 'needs_attention'::text, 'failed'::text, 'missed'::text, 'archived'::text]))),
    CONSTRAINT posts_targets_published_check CHECK ((targets_published >= 0)),
    CONSTRAINT posts_targets_published_not_live_check CHECK ((targets_published_not_live >= 0)),
    CONSTRAINT posts_targets_total_check CHECK ((targets_total >= 0))
);

ALTER TABLE ONLY app.posts FORCE ROW LEVEL SECURITY;

ALTER TABLE app.posts OWNER TO shoutory_owner;

CREATE TABLE app.queues (
    id uuid DEFAULT uuidv7() NOT NULL,
    workspace_id uuid NOT NULL,
    name text NOT NULL,
    tz text NOT NULL,
    paused_at timestamp with time zone,
    version integer DEFAULT 1 NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT queues_name_check CHECK (((char_length(name) >= 1) AND (char_length(name) <= 80))),
    CONSTRAINT queues_tz_check CHECK (((char_length(tz) >= 1) AND (char_length(tz) <= 64))),
    CONSTRAINT queues_version_check CHECK ((version > 0))
);

ALTER TABLE ONLY app.queues FORCE ROW LEVEL SECURITY;

ALTER TABLE app.queues OWNER TO shoutory_owner;

CREATE TABLE app.campaigns (
    id uuid DEFAULT uuidv7() NOT NULL,
    workspace_id uuid NOT NULL,
    name text NOT NULL,
    colour text NOT NULL,
    archived_at timestamp with time zone,
    version integer DEFAULT 1 NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT campaigns_colour_check CHECK ((colour = ANY (ARRAY['red'::text, 'orange'::text, 'green'::text, 'teal'::text, 'blue'::text, 'purple'::text, 'pink'::text, 'grey'::text]))),
    CONSTRAINT campaigns_name_check CHECK (((char_length(name) >= 1) AND (char_length(name) <= 80))),
    CONSTRAINT campaigns_version_check CHECK ((version > 0))
);

ALTER TABLE ONLY app.campaigns FORCE ROW LEVEL SECURITY;

ALTER TABLE app.campaigns OWNER TO shoutory_owner;

CREATE TABLE app.evergreen_items (
    id uuid DEFAULT uuidv7() NOT NULL,
    workspace_id uuid NOT NULL,
    pool_id uuid NOT NULL,
    post_id uuid NOT NULL,
    source_version_id uuid NOT NULL,
    last_used_at timestamp with time zone NOT NULL,
    uses integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT evergreen_items_uses_check CHECK ((uses >= 0))
);

ALTER TABLE ONLY app.evergreen_items FORCE ROW LEVEL SECURITY;

ALTER TABLE app.evergreen_items OWNER TO shoutory_owner;

CREATE TABLE app.evergreen_pools (
    id uuid DEFAULT uuidv7() NOT NULL,
    workspace_id uuid NOT NULL,
    queue_id uuid NOT NULL,
    min_gap_days integer NOT NULL,
    created_by uuid NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    last_fill_at timestamp with time zone,
    last_fill_status text,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT evergreen_pools_last_fill_status_check CHECK ((last_fill_status = ANY (ARRAY['ok'::text, 'pool_empty'::text, 'too_soon'::text, 'within_gap'::text, 'channel_not_in_queue'::text, 'channel_not_connected'::text, 'source_deleted'::text, 'media_unavailable'::text, 'author_unavailable'::text, 'queue_paused'::text, 'no_free_slot'::text, 'item_unusable'::text, 'no_eligible_approver'::text]))),
    CONSTRAINT evergreen_pools_min_gap_days_check CHECK (((min_gap_days >= 1) AND (min_gap_days <= 365))),
    CONSTRAINT evergreen_pools_version_check CHECK ((version > 0))
);

ALTER TABLE ONLY app.evergreen_pools FORCE ROW LEVEL SECURITY;

ALTER TABLE app.evergreen_pools OWNER TO shoutory_owner;

CREATE TABLE app.hashtag_groups (
    id uuid DEFAULT uuidv7() NOT NULL,
    workspace_id uuid NOT NULL,
    name text NOT NULL,
    tags text[] NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    created_by uuid NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT hashtag_groups_name_check CHECK (((char_length(name) >= 1) AND (char_length(name) <= 60))),
    CONSTRAINT hashtag_groups_tags_check CHECK (((cardinality(tags) BETWEEN 1 AND 60) AND (array_position(tags, NULL::text) IS NULL) AND (array_position(tags, ''::text) IS NULL) AND (replace(array_to_string(tags, '_'::text), '_'::text, ''::text) !~ '[[:space:][:punct:][:cntrl:]]'::text))),
    CONSTRAINT hashtag_groups_version_check CHECK ((version > 0))
);

ALTER TABLE ONLY app.hashtag_groups FORCE ROW LEVEL SECURITY;

ALTER TABLE app.hashtag_groups OWNER TO shoutory_owner;

CREATE TABLE app.idea_posts (
    workspace_id uuid NOT NULL,
    idea_id uuid NOT NULL,
    post_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL
);

ALTER TABLE ONLY app.idea_posts FORCE ROW LEVEL SECURITY;

ALTER TABLE app.idea_posts OWNER TO shoutory_owner;

CREATE TABLE app.ideas (
    id uuid DEFAULT uuidv7() NOT NULL,
    workspace_id uuid NOT NULL,
    title text NOT NULL,
    body text DEFAULT ''::text NOT NULL,
    status text DEFAULT 'open'::text NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    created_by uuid NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    search_text text GENERATED ALWAYS AS (app.search_fold(((title || ' '::text) || body))) STORED,
    CONSTRAINT ideas_body_check CHECK ((char_length(body) <= 5000)),
    CONSTRAINT ideas_status_check CHECK ((status = ANY (ARRAY['open'::text, 'converted'::text]))),
    CONSTRAINT ideas_title_check CHECK (((char_length(title) >= 1) AND (char_length(title) <= 120))),
    CONSTRAINT ideas_version_check CHECK ((version > 0))
);

ALTER TABLE ONLY app.ideas FORCE ROW LEVEL SECURITY;

ALTER TABLE app.ideas OWNER TO shoutory_owner;

CREATE TABLE app.import_jobs (
    id uuid DEFAULT uuidv7() NOT NULL,
    workspace_id uuid NOT NULL,
    created_by uuid NOT NULL,
    file_name text NOT NULL,
    file_sha256 bytea NOT NULL,
    state text DEFAULT 'staged'::text NOT NULL,
    total_rows integer DEFAULT 0 NOT NULL,
    valid_rows integer DEFAULT 0 NOT NULL,
    invalid_rows integer DEFAULT 0 NOT NULL,
    imported_rows integer DEFAULT 0 NOT NULL,
    failed_rows integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    mode text,
    fetch_until timestamp with time zone,
    validate_queued boolean DEFAULT false NOT NULL,
    CONSTRAINT import_jobs_failed_rows_check CHECK (((failed_rows >= 0) AND (failed_rows <= 500))),
    CONSTRAINT import_jobs_file_name_check CHECK (((char_length(file_name) >= 1) AND (char_length(file_name) <= 200))),
    CONSTRAINT import_jobs_file_sha256_check CHECK ((octet_length(file_sha256) = 32)),
    CONSTRAINT import_jobs_imported_rows_check CHECK (((imported_rows >= 0) AND (imported_rows <= 500))),
    CONSTRAINT import_jobs_invalid_rows_check CHECK (((invalid_rows >= 0) AND (invalid_rows <= 500))),
    CONSTRAINT import_jobs_mode_check CHECK ((mode = ANY (ARRAY['schedule'::text, 'drafts'::text]))),
    CONSTRAINT import_jobs_state_check CHECK ((state = ANY (ARRAY['staged'::text, 'fetching'::text, 'validated'::text, 'committing'::text, 'done'::text]))),
    CONSTRAINT import_jobs_total_rows_check CHECK (((total_rows >= 0) AND (total_rows <= 500))),
    CONSTRAINT import_jobs_valid_rows_check CHECK (((valid_rows >= 0) AND (valid_rows <= 500)))
);

ALTER TABLE ONLY app.import_jobs FORCE ROW LEVEL SECURITY;

ALTER TABLE app.import_jobs OWNER TO shoutory_owner;

CREATE TABLE app.import_media (
    workspace_id uuid NOT NULL,
    job_id uuid NOT NULL,
    url_sha256 bytea NOT NULL,
    media_id uuid NOT NULL,
    live_id uuid,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT import_media_url_sha256_check CHECK ((octet_length(url_sha256) = 32))
);

ALTER TABLE ONLY app.import_media FORCE ROW LEVEL SECURITY;

ALTER TABLE app.import_media OWNER TO shoutory_owner;

CREATE TABLE app.import_rows (
    workspace_id uuid NOT NULL,
    job_id uuid NOT NULL,
    row_no integer NOT NULL,
    raw jsonb NOT NULL,
    errors jsonb DEFAULT '[]'::jsonb NOT NULL,
    post_id uuid,
    commit_error text,
    version integer DEFAULT 1 NOT NULL,
    media uuid[] DEFAULT '{}'::uuid[] NOT NULL,
    fetched boolean DEFAULT false NOT NULL,
    slot_queue uuid,
    slot_at timestamp with time zone,
    slot_reason text,
    CONSTRAINT import_rows_commit_error_check CHECK ((char_length(commit_error) <= 64)),
    CONSTRAINT import_rows_commit_error_reason_check CHECK ((commit_error = ANY (ARRAY['channels_required'::text, 'unknown_channel'::text, 'channel_not_connected'::text, 'duplicate_channel'::text, 'bad_date'::text, 'bad_time'::text, 'bad_zone'::text, 'invalid_zone'::text, 'bad_fold'::text, 'text_has_nul'::text, 'unknown_media'::text, 'media_unavailable'::text, 'mixed_media'::text, 'unknown_label'::text, 'too_many_labels'::text, 'unknown_campaign'::text, 'campaign_archived'::text, 'in_the_past'::text, 'local_time_nonexistent'::text, 'local_time_ambiguous'::text, 'text_too_long'::text, 'text_empty'::text, 'post_type_unsupported'::text, 'media_too_many'::text, 'media_too_large'::text, 'media_too_long'::text, 'provider_unavailable'::text, 'capability_missing'::text, 'not_importable'::text, 'text_or_media_required'::text, 'too_many_media_urls'::text, 'set_a_schedule_or_write_the_date'::text, 'no_eligible_approver'::text, 'settings_undeclared'::text, 'settings_type'::text, 'library_edit_required'::text, 'posts_edit_required'::text, 'address_not_allowed'::text, 'too_large'::text, 'unsupported_type'::text, 'heic_unsupported'::text, 'fetch_failed'::text, 'storage_full'::text, 'pending_uploads_full'::text, 'budget_exceeded'::text, 'fetch_timeout'::text, 'media_fetch_failed'::text, 'no_free_slot'::text, 'queue_choice_required'::text, 'fetching_off'::text]))),
    CONSTRAINT import_rows_errors_check CHECK ((jsonb_typeof(errors) = 'array'::text)),
    CONSTRAINT import_rows_errors_reason_check CHECK ((jsonb_path_query_array(errors, '$[*]."reason"'::jsonpath) <@ to_jsonb(ARRAY['channels_required'::text, 'unknown_channel'::text, 'channel_not_connected'::text, 'duplicate_channel'::text, 'bad_date'::text, 'bad_time'::text, 'bad_zone'::text, 'invalid_zone'::text, 'bad_fold'::text, 'text_has_nul'::text, 'unknown_media'::text, 'media_unavailable'::text, 'mixed_media'::text, 'unknown_label'::text, 'too_many_labels'::text, 'unknown_campaign'::text, 'campaign_archived'::text, 'in_the_past'::text, 'local_time_nonexistent'::text, 'local_time_ambiguous'::text, 'text_too_long'::text, 'text_empty'::text, 'post_type_unsupported'::text, 'media_too_many'::text, 'media_too_large'::text, 'media_too_long'::text, 'provider_unavailable'::text, 'capability_missing'::text, 'not_importable'::text, 'text_or_media_required'::text, 'too_many_media_urls'::text, 'set_a_schedule_or_write_the_date'::text, 'no_eligible_approver'::text, 'settings_undeclared'::text, 'settings_type'::text, 'library_edit_required'::text, 'posts_edit_required'::text, 'address_not_allowed'::text, 'too_large'::text, 'unsupported_type'::text, 'heic_unsupported'::text, 'fetch_failed'::text, 'storage_full'::text, 'pending_uploads_full'::text, 'budget_exceeded'::text, 'fetch_timeout'::text, 'media_fetch_failed'::text, 'no_free_slot'::text, 'queue_choice_required'::text, 'fetching_off'::text]))),
    CONSTRAINT import_rows_media_check CHECK ((cardinality(media) <= 40)),
    CONSTRAINT import_rows_raw_check CHECK ((octet_length((raw)::text) <= 65536)),
    CONSTRAINT import_rows_row_no_check CHECK (((row_no >= 1) AND (row_no <= 500))),
    CONSTRAINT import_rows_slot_check CHECK (((slot_queue IS NULL) = (slot_at IS NULL)))
);

ALTER TABLE ONLY app.import_rows FORCE ROW LEVEL SECURITY;

ALTER TABLE app.import_rows OWNER TO shoutory_owner;

CREATE TABLE app.link_shortener_configs (
    id uuid DEFAULT uuidv7() NOT NULL,
    workspace_id uuid NOT NULL,
    kind text DEFAULT 'generic'::text NOT NULL,
    endpoint text NOT NULL,
    url_field text NOT NULL,
    auth_header text DEFAULT 'authorization'::text NOT NULL,
    response_path text DEFAULT 'link'::text NOT NULL,
    generation integer DEFAULT 1 NOT NULL,
    key_format_version integer NOT NULL,
    key_key_id text NOT NULL,
    key_iv bytea NOT NULL,
    key_ciphertext bytea NOT NULL,
    key_auth_tag bytea NOT NULL,
    key_wrap_iv bytea NOT NULL,
    key_wrap_tag bytea NOT NULL,
    key_wrapped_dek bytea NOT NULL,
    created_by uuid NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT link_shortener_configs_auth_header_check CHECK ((auth_header = ANY (ARRAY['authorization'::text, 'x-api-key'::text]))),
    CONSTRAINT link_shortener_configs_endpoint_check CHECK (((char_length(endpoint) <= 2048) AND (endpoint ~ '^https://[^/?#]'::text) AND (endpoint !~ '[?#]'::text))),
    CONSTRAINT link_shortener_configs_generation_check CHECK ((generation >= 1)),
    CONSTRAINT link_shortener_configs_key_key_id_check CHECK ((key_key_id ~ '^[a-z0-9-]{1,32}$'::text)),
    CONSTRAINT link_shortener_configs_kind_check CHECK ((kind = 'generic'::text)),
    CONSTRAINT link_shortener_configs_response_path_check CHECK ((response_path ~ '^[A-Za-z0-9_.-]{1,200}$'::text)),
    CONSTRAINT link_shortener_configs_url_field_check CHECK ((url_field ~ '^[A-Za-z][A-Za-z0-9_]{0,63}$'::text))
);

ALTER TABLE ONLY app.link_shortener_configs FORCE ROW LEVEL SECURITY;

ALTER TABLE app.link_shortener_configs OWNER TO shoutory_owner;

CREATE TABLE app.post_media (
    workspace_id uuid NOT NULL,
    variant_id uuid NOT NULL,
    "position" smallint NOT NULL,
    media_id uuid NOT NULL,
    alt_text text,
    crop jsonb,
    -- A card's picture is held here like any file of the variant, and is no file of the post.
    role text DEFAULT 'attachment'::text NOT NULL,
    CONSTRAINT post_media_role_check CHECK ((role = ANY (ARRAY['attachment'::text, 'card'::text]))),
    CONSTRAINT post_media_alt_text_check CHECK ((char_length(alt_text) <= 2000)),
    CONSTRAINT post_media_crop_check CHECK ((octet_length((crop)::text) <= 1024)),
    CONSTRAINT post_media_position_check CHECK ((("position" >= 0) AND ("position" <= 31)))
);

ALTER TABLE ONLY app.post_media FORCE ROW LEVEL SECURITY;

ALTER TABLE app.post_media OWNER TO shoutory_owner;

CREATE TABLE app.queue_channels (
    workspace_id uuid NOT NULL,
    queue_id uuid NOT NULL,
    channel_id uuid NOT NULL
);

ALTER TABLE ONLY app.queue_channels FORCE ROW LEVEL SECURITY;

ALTER TABLE app.queue_channels OWNER TO shoutory_owner;

CREATE TABLE app.queue_slot_claims (
    workspace_id uuid NOT NULL,
    queue_id uuid NOT NULL,
    slot_at timestamp with time zone NOT NULL,
    post_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL
);

ALTER TABLE ONLY app.queue_slot_claims FORCE ROW LEVEL SECURITY;

ALTER TABLE app.queue_slot_claims OWNER TO shoutory_owner;

-- What a bulk delete can still give back, per post, until it expires.
CREATE TABLE app.post_undo (
    workspace_id uuid NOT NULL,
    post_id uuid NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    targets uuid[] NOT NULL,
    waiting uuid[] NOT NULL,
    drafted boolean NOT NULL,
    queue_id uuid,
    slot_at timestamp with time zone
);

ALTER TABLE ONLY app.post_undo FORCE ROW LEVEL SECURITY;

ALTER TABLE app.post_undo OWNER TO shoutory_owner;

CREATE TABLE app.queue_slots (
    id uuid DEFAULT uuidv7() NOT NULL,
    workspace_id uuid NOT NULL,
    queue_id uuid NOT NULL,
    weekday smallint NOT NULL,
    local_time time without time zone NOT NULL,
    CONSTRAINT queue_slots_local_time_check CHECK ((EXTRACT(second FROM local_time) = (0)::numeric)),
    CONSTRAINT queue_slots_weekday_check CHECK (((weekday >= 1) AND (weekday <= 7)))
);

ALTER TABLE ONLY app.queue_slots FORCE ROW LEVEL SECURITY;

ALTER TABLE app.queue_slots OWNER TO shoutory_owner;

CREATE TABLE app.recurrence_rules (
    id uuid DEFAULT uuidv7() NOT NULL,
    workspace_id uuid NOT NULL,
    template_post_id uuid NOT NULL,
    name text NOT NULL,
    rule text NOT NULL,
    local_time time without time zone NOT NULL,
    tz text NOT NULL,
    starts_on date NOT NULL,
    active boolean DEFAULT true NOT NULL,
    pause_reason text,
    last_expanded_local timestamp without time zone,
    version integer DEFAULT 1 NOT NULL,
    created_by uuid NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    -- When the worker reads the rule again; null is at once.
    next_due timestamp with time zone,
    CONSTRAINT recurrence_rules_local_time_check CHECK ((EXTRACT(second FROM local_time) = (0)::numeric)),
    CONSTRAINT recurrence_rules_name_check CHECK (((char_length(name) >= 1) AND (char_length(name) <= 80))),
    CONSTRAINT recurrence_rules_pause_reason_check CHECK ((pause_reason = ANY (ARRAY['user'::text, 'template_unavailable'::text, 'channel_disconnected'::text, 'author_unavailable'::text, 'rule_invalid'::text, 'no_eligible_approver'::text]))),
    CONSTRAINT recurrence_rules_rule_check CHECK (((char_length(rule) >= 1) AND (char_length(rule) <= 200))),
    CONSTRAINT recurrence_rules_tz_check CHECK (((char_length(tz) >= 1) AND (char_length(tz) <= 64))),
    CONSTRAINT recurrence_rules_version_check CHECK ((version > 0))
);

ALTER TABLE ONLY app.recurrence_rules FORCE ROW LEVEL SECURITY;

ALTER TABLE app.recurrence_rules OWNER TO shoutory_owner;

CREATE TABLE app.rss_feed_channels (
    workspace_id uuid NOT NULL,
    feed_id uuid NOT NULL,
    channel_id uuid NOT NULL
);

ALTER TABLE ONLY app.rss_feed_channels FORCE ROW LEVEL SECURITY;

ALTER TABLE app.rss_feed_channels OWNER TO shoutory_owner;

CREATE TABLE app.rss_feeds (
    id uuid DEFAULT uuidv7() NOT NULL,
    workspace_id uuid NOT NULL,
    url text NOT NULL,
    mode text DEFAULT 'plain'::text NOT NULL,
    interval_minutes integer DEFAULT 60 NOT NULL,
    etag text,
    last_modified text,
    failures integer DEFAULT 0 NOT NULL,
    next_fetch_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    claimed_until timestamp with time zone,
    claim_token uuid,
    last_fetched_at timestamp with time zone,
    last_status text,
    last_counts jsonb,
    active boolean DEFAULT true NOT NULL,
    pause_reason text,
    notice_streak integer DEFAULT 0 NOT NULL,
    created_by uuid NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    -- The queue new items go into, and how many a day; without a queue they stay drafts.
    queue_id uuid,
    daily_cap integer DEFAULT 10 NOT NULL,
    -- Whether each item goes out with its channel's signature and UTM values.
    add_signature boolean DEFAULT false NOT NULL,
    CONSTRAINT rss_feeds_daily_cap_check CHECK (((daily_cap >= 1) AND (daily_cap <= 50))),
    CONSTRAINT rss_feeds_etag_check CHECK ((char_length(etag) <= 256)),
    CONSTRAINT rss_feeds_failures_check CHECK ((failures >= 0)),
    CONSTRAINT rss_feeds_interval_minutes_check CHECK (((interval_minutes >= 15) AND (interval_minutes <= 1440))),
    CONSTRAINT rss_feeds_last_counts_check CHECK ((jsonb_typeof(last_counts) = 'object'::text)),
    CONSTRAINT rss_feeds_last_modified_check CHECK ((char_length(last_modified) <= 256)),
    CONSTRAINT rss_feeds_last_status_check CHECK ((char_length(last_status) <= 64)),
    CONSTRAINT rss_feeds_mode_check CHECK ((mode = 'plain'::text)),
    CONSTRAINT rss_feeds_notice_streak_check CHECK ((notice_streak >= 0)),
    CONSTRAINT rss_feeds_pause_reason_check CHECK ((pause_reason = ANY (ARRAY['user'::text, 'author_unavailable'::text, 'channels_unavailable'::text]))),
    CONSTRAINT rss_feeds_url_check CHECK (((char_length(url) >= 1) AND (char_length(url) <= 2048))),
    CONSTRAINT rss_feeds_version_check CHECK ((version > 0))
);

ALTER TABLE ONLY app.rss_feeds FORCE ROW LEVEL SECURITY;

ALTER TABLE app.rss_feeds OWNER TO shoutory_owner;

CREATE TABLE app.rss_items (
    workspace_id uuid NOT NULL,
    feed_id uuid NOT NULL,
    guid_hash bytea NOT NULL,
    link text,
    link_norm text,
    last_seen_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    post_id uuid,
    skip_reason text,
    queued_at timestamp with time zone,
    CONSTRAINT rss_items_guid_hash_check CHECK ((octet_length(guid_hash) = 32)),
    CONSTRAINT rss_items_link_check CHECK ((char_length(link) <= 2048)),
    CONSTRAINT rss_items_link_norm_check CHECK ((char_length(link_norm) <= 2048)),
    CONSTRAINT rss_items_skip_reason_check CHECK ((char_length(skip_reason) <= 64))
);

ALTER TABLE ONLY app.rss_items FORCE ROW LEVEL SECURITY;

ALTER TABLE app.rss_items OWNER TO shoutory_owner;

CREATE TABLE app.short_links (
    id uuid DEFAULT uuidv7() NOT NULL,
    workspace_id uuid NOT NULL,
    post_id uuid NOT NULL,
    variant_id uuid NOT NULL,
    original text NOT NULL,
    shortened text NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT short_links_original_check CHECK (((char_length(original) >= 1) AND (char_length(original) <= 2048))),
    CONSTRAINT short_links_shortened_check CHECK (((char_length(shortened) >= 1) AND (char_length(shortened) <= 2048)))
);

ALTER TABLE ONLY app.short_links FORCE ROW LEVEL SECURITY;

ALTER TABLE app.short_links OWNER TO shoutory_owner;

CREATE TABLE app.snippets (
    id uuid DEFAULT uuidv7() NOT NULL,
    workspace_id uuid NOT NULL,
    kind text NOT NULL,
    name text NOT NULL,
    body text NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    created_by uuid NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT snippets_body_check CHECK (((char_length(body) >= 1) AND (char_length(body) <= 2000))),
    CONSTRAINT snippets_kind_check CHECK ((kind = ANY (ARRAY['snippet'::text, 'signature'::text, 'variable'::text]))),
    CONSTRAINT snippets_name_check CHECK (((char_length(name) >= 1) AND (char_length(name) <= 60))),
    CONSTRAINT snippets_variable_check CHECK (((kind <> 'variable'::text) OR ((name ~ '^[a-z][a-z0-9_]{0,31}$'::text) AND (char_length(body) <= 500)))),
    CONSTRAINT snippets_version_check CHECK ((version > 0))
);

ALTER TABLE ONLY app.snippets FORCE ROW LEVEL SECURITY;

ALTER TABLE app.snippets OWNER TO shoutory_owner;

CREATE TABLE app.templates (
    id uuid DEFAULT uuidv7() NOT NULL,
    workspace_id uuid NOT NULL,
    name text NOT NULL,
    snapshot jsonb NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    created_by uuid NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT templates_name_check CHECK (((char_length(name) >= 1) AND (char_length(name) <= 60))),
    CONSTRAINT templates_snapshot_check CHECK (((jsonb_typeof(snapshot) = 'object'::text) AND (octet_length((snapshot)::text) <= 262144))),
    CONSTRAINT templates_version_check CHECK ((version > 0))
);

ALTER TABLE ONLY app.templates FORCE ROW LEVEL SECURITY;

ALTER TABLE app.templates OWNER TO shoutory_owner;

CREATE TABLE app.utm_presets (
    id uuid DEFAULT uuidv7() NOT NULL,
    workspace_id uuid NOT NULL,
    name text NOT NULL,
    source text NOT NULL,
    medium text NOT NULL,
    campaign text NOT NULL,
    content text,
    term text,
    created_by uuid NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT utm_presets_campaign_check CHECK (((char_length(campaign) BETWEEN 1 AND 100) AND (campaign !~ '[[:cntrl:]]'::text))),
    CONSTRAINT utm_presets_content_check CHECK (((char_length(content) BETWEEN 1 AND 100) AND (content !~ '[[:cntrl:]]'::text))),
    CONSTRAINT utm_presets_medium_check CHECK (((char_length(medium) BETWEEN 1 AND 100) AND (medium !~ '[[:cntrl:]]'::text))),
    CONSTRAINT utm_presets_name_check CHECK (((char_length(name) >= 1) AND (char_length(name) <= 60))),
    CONSTRAINT utm_presets_source_check CHECK (((char_length(source) BETWEEN 1 AND 100) AND (source !~ '[[:cntrl:]]'::text))),
    CONSTRAINT utm_presets_term_check CHECK (((char_length(term) BETWEEN 1 AND 100) AND (term !~ '[[:cntrl:]]'::text)))
);

ALTER TABLE ONLY app.utm_presets FORCE ROW LEVEL SECURITY;

ALTER TABLE app.utm_presets OWNER TO shoutory_owner;

CREATE TABLE app.zone_rule_state (
    only_row boolean DEFAULT true NOT NULL,
    rule text NOT NULL,
    checked_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT zone_rule_state_only_row_check CHECK (only_row),
    CONSTRAINT zone_rule_state_rule_check CHECK (((char_length(rule) >= 1) AND (char_length(rule) <= 200)))
);

ALTER TABLE ONLY app.zone_rule_state FORCE ROW LEVEL SECURITY;

ALTER TABLE app.zone_rule_state OWNER TO shoutory_owner;

ALTER TABLE ONLY app.campaigns
    ADD CONSTRAINT campaigns_pkey PRIMARY KEY (id);

ALTER TABLE ONLY app.campaigns
    ADD CONSTRAINT campaigns_workspace_id_key UNIQUE (workspace_id, id);

ALTER TABLE ONLY app.evergreen_items
    ADD CONSTRAINT evergreen_items_pkey PRIMARY KEY (id);

ALTER TABLE ONLY app.evergreen_items
    ADD CONSTRAINT evergreen_items_post_key UNIQUE (workspace_id, post_id);

ALTER TABLE ONLY app.evergreen_items
    ADD CONSTRAINT evergreen_items_workspace_id_key UNIQUE (workspace_id, id);

ALTER TABLE ONLY app.evergreen_pools
    ADD CONSTRAINT evergreen_pools_pkey PRIMARY KEY (id);

ALTER TABLE ONLY app.evergreen_pools
    ADD CONSTRAINT evergreen_pools_queue_key UNIQUE (workspace_id, queue_id);

ALTER TABLE ONLY app.evergreen_pools
    ADD CONSTRAINT evergreen_pools_workspace_id_key UNIQUE (workspace_id, id);

ALTER TABLE ONLY app.hashtag_groups
    ADD CONSTRAINT hashtag_groups_pkey PRIMARY KEY (id);

ALTER TABLE ONLY app.hashtag_groups
    ADD CONSTRAINT hashtag_groups_workspace_id_key UNIQUE (workspace_id, id);

ALTER TABLE ONLY app.idea_posts
    ADD CONSTRAINT idea_posts_pkey PRIMARY KEY (workspace_id, idea_id, post_id);

ALTER TABLE ONLY app.ideas
    ADD CONSTRAINT ideas_pkey PRIMARY KEY (id);

ALTER TABLE ONLY app.ideas
    ADD CONSTRAINT ideas_workspace_id_key UNIQUE (workspace_id, id);

ALTER TABLE ONLY app.import_jobs
    ADD CONSTRAINT import_jobs_file_key UNIQUE (workspace_id, file_sha256);

ALTER TABLE ONLY app.import_jobs
    ADD CONSTRAINT import_jobs_pkey PRIMARY KEY (id);

ALTER TABLE ONLY app.import_jobs
    ADD CONSTRAINT import_jobs_workspace_id_key UNIQUE (workspace_id, id);

ALTER TABLE ONLY app.import_media
    ADD CONSTRAINT import_media_pkey PRIMARY KEY (workspace_id, job_id, url_sha256);

ALTER TABLE ONLY app.import_rows
    ADD CONSTRAINT import_rows_pkey PRIMARY KEY (workspace_id, job_id, row_no);

ALTER TABLE app.import_rows
    ADD CONSTRAINT import_rows_slot_reason_check CHECK (((slot_reason IS NULL) OR ((slot_queue IS NULL) AND (slot_reason = ANY (ARRAY['set_a_schedule_or_write_the_date'::text, 'queue_choice_required'::text, 'no_free_slot'::text]))))) NOT VALID;

ALTER TABLE ONLY app.labels
    ADD CONSTRAINT labels_pkey PRIMARY KEY (id);

ALTER TABLE ONLY app.labels
    ADD CONSTRAINT labels_workspace_id_key UNIQUE (workspace_id, id);

ALTER TABLE ONLY app.link_shortener_configs
    ADD CONSTRAINT link_shortener_configs_pkey PRIMARY KEY (id);

ALTER TABLE ONLY app.link_shortener_configs
    ADD CONSTRAINT link_shortener_configs_workspace_id_key UNIQUE (workspace_id, id);

ALTER TABLE ONLY app.link_shortener_configs
    ADD CONSTRAINT link_shortener_configs_workspace_key UNIQUE (workspace_id);

ALTER TABLE ONLY app.post_labels
    ADD CONSTRAINT post_labels_pkey PRIMARY KEY (workspace_id, post_id, label_id);

ALTER TABLE ONLY app.post_media
    ADD CONSTRAINT post_media_pkey PRIMARY KEY (workspace_id, variant_id, "position");

ALTER TABLE ONLY app.post_variants
    ADD CONSTRAINT post_variants_pkey PRIMARY KEY (id);

ALTER TABLE ONLY app.post_variants
    ADD CONSTRAINT post_variants_target_key UNIQUE NULLS NOT DISTINCT (workspace_id, post_id, channel_id, locale);

ALTER TABLE ONLY app.post_variants
    ADD CONSTRAINT post_variants_workspace_id_key UNIQUE (workspace_id, id);

ALTER TABLE ONLY app.post_versions
    ADD CONSTRAINT post_versions_number_key UNIQUE (workspace_id, post_id, version_no);

ALTER TABLE ONLY app.post_versions
    ADD CONSTRAINT post_versions_pkey PRIMARY KEY (id);

ALTER TABLE ONLY app.post_versions
    ADD CONSTRAINT post_versions_post_key UNIQUE (workspace_id, post_id, id);

ALTER TABLE ONLY app.post_versions
    ADD CONSTRAINT post_versions_workspace_id_key UNIQUE (workspace_id, id);

ALTER TABLE ONLY app.posts
    ADD CONSTRAINT posts_pkey PRIMARY KEY (id);

ALTER TABLE ONLY app.posts
    ADD CONSTRAINT posts_workspace_id_key UNIQUE (workspace_id, id);

ALTER TABLE ONLY app.queue_channels
    ADD CONSTRAINT queue_channels_pkey PRIMARY KEY (workspace_id, queue_id, channel_id);

ALTER TABLE ONLY app.post_undo
    ADD CONSTRAINT post_undo_pkey PRIMARY KEY (workspace_id, post_id);

ALTER TABLE ONLY app.post_undo
    ADD CONSTRAINT post_undo_workspace_id_post_id_fkey FOREIGN KEY (workspace_id, post_id) REFERENCES app.posts(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY app.queue_slot_claims
    ADD CONSTRAINT queue_slot_claims_pkey PRIMARY KEY (workspace_id, queue_id, slot_at);

ALTER TABLE ONLY app.queue_slot_claims
    ADD CONSTRAINT queue_slot_claims_post_key UNIQUE (workspace_id, queue_id, post_id);

ALTER TABLE ONLY app.queue_slots
    ADD CONSTRAINT queue_slots_pkey PRIMARY KEY (id);

ALTER TABLE ONLY app.queue_slots
    ADD CONSTRAINT queue_slots_slot_key UNIQUE (workspace_id, queue_id, weekday, local_time);

ALTER TABLE ONLY app.queues
    ADD CONSTRAINT queues_pkey PRIMARY KEY (id);

ALTER TABLE ONLY app.queues
    ADD CONSTRAINT queues_workspace_id_key UNIQUE (workspace_id, id);

ALTER TABLE ONLY app.recurrence_rules
    ADD CONSTRAINT recurrence_rules_identical_key UNIQUE (workspace_id, template_post_id, rule, local_time, tz, starts_on);

ALTER TABLE ONLY app.recurrence_rules
    ADD CONSTRAINT recurrence_rules_pkey PRIMARY KEY (id);

ALTER TABLE ONLY app.recurrence_rules
    ADD CONSTRAINT recurrence_rules_workspace_id_key UNIQUE (workspace_id, id);

ALTER TABLE ONLY app.rss_feed_channels
    ADD CONSTRAINT rss_feed_channels_pkey PRIMARY KEY (workspace_id, feed_id, channel_id);

ALTER TABLE ONLY app.rss_feeds
    ADD CONSTRAINT rss_feeds_pkey PRIMARY KEY (id);

ALTER TABLE ONLY app.rss_feeds
    ADD CONSTRAINT rss_feeds_url_key UNIQUE (workspace_id, url);

ALTER TABLE ONLY app.rss_feeds
    ADD CONSTRAINT rss_feeds_workspace_id_key UNIQUE (workspace_id, id);

ALTER TABLE ONLY app.rss_items
    ADD CONSTRAINT rss_items_pkey PRIMARY KEY (workspace_id, feed_id, guid_hash);

ALTER TABLE ONLY app.short_links
    ADD CONSTRAINT short_links_pkey PRIMARY KEY (id);

ALTER TABLE ONLY app.short_links
    ADD CONSTRAINT short_links_variant_url_key UNIQUE (workspace_id, variant_id, original);

ALTER TABLE ONLY app.snippets
    ADD CONSTRAINT snippets_pkey PRIMARY KEY (id);

ALTER TABLE ONLY app.snippets
    ADD CONSTRAINT snippets_workspace_id_key UNIQUE (workspace_id, id);

ALTER TABLE ONLY app.templates
    ADD CONSTRAINT templates_pkey PRIMARY KEY (id);

ALTER TABLE ONLY app.templates
    ADD CONSTRAINT templates_workspace_id_key UNIQUE (workspace_id, id);

ALTER TABLE ONLY app.utm_presets
    ADD CONSTRAINT utm_presets_pkey PRIMARY KEY (id);

ALTER TABLE ONLY app.utm_presets
    ADD CONSTRAINT utm_presets_workspace_id_key UNIQUE (workspace_id, id);

ALTER TABLE ONLY app.zone_rule_state
    ADD CONSTRAINT zone_rule_state_pkey PRIMARY KEY (only_row);

CREATE UNIQUE INDEX campaigns_name_key ON app.campaigns USING btree (workspace_id, lower(name));

CREATE UNIQUE INDEX hashtag_groups_name_key ON app.hashtag_groups USING btree (workspace_id, lower(name));

CREATE UNIQUE INDEX labels_name_key ON app.labels USING btree (workspace_id, lower(name));

CREATE UNIQUE INDEX posts_recurrence_occurrence_key ON app.posts USING btree (workspace_id, recurrence_rule_id, occurrence_local) WHERE (recurrence_rule_id IS NOT NULL);

CREATE UNIQUE INDEX rss_items_link_key ON app.rss_items USING btree (workspace_id, feed_id, link_norm) WHERE (link_norm IS NOT NULL);

-- What a feed queued today, for its daily cap.
CREATE INDEX rss_items_queued_idx ON app.rss_items USING btree (workspace_id, feed_id, queued_at) WHERE (queued_at IS NOT NULL);

-- The feeds of a queue, which its delete locks first.
CREATE INDEX rss_feeds_queue_idx ON app.rss_feeds USING btree (workspace_id, queue_id) WHERE (queue_id IS NOT NULL);

CREATE INDEX channels_default_signature_idx ON app.channels USING btree (workspace_id, default_signature_id) WHERE (default_signature_id IS NOT NULL);

CREATE INDEX channels_default_utm_preset_idx ON app.channels USING btree (workspace_id, default_utm_preset_id) WHERE (default_utm_preset_id IS NOT NULL);

CREATE UNIQUE INDEX snippets_name_key ON app.snippets USING btree (workspace_id, kind, lower(name));

CREATE UNIQUE INDEX templates_name_key ON app.templates USING btree (workspace_id, lower(name));

CREATE UNIQUE INDEX utm_presets_name_key ON app.utm_presets USING btree (workspace_id, lower(name));


-- At commit, when the save already holds the files it names, locked in id order: a queued copy reaches its file's row,
-- and two saves that reached it first would then each wait for the other's lock.
CREATE CONSTRAINT TRIGGER queue_media_fits AFTER INSERT ON app.post_versions DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (jsonb_path_exists(new.snapshot, '$.resolved.variants[*].fit')) EXECUTE FUNCTION app.queue_media_fits();

CREATE TRIGGER post_events AFTER INSERT OR UPDATE OF status ON app.posts FOR EACH ROW EXECUTE FUNCTION app.post_events();

CREATE CONSTRAINT TRIGGER post_scheduled_new AFTER INSERT ON app.posts DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (new.status = 'scheduled') EXECUTE FUNCTION app.post_events();

-- A post that returns to waiting after a pause, a reconnect or a retry was scheduled already, so it is not said again.
CREATE CONSTRAINT TRIGGER post_scheduled AFTER UPDATE OF status ON app.posts DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (new.status = 'scheduled' AND old.status IN ('draft', 'in_review', 'changes_requested', 'approved')) EXECUTE FUNCTION app.post_events();

CREATE TRIGGER post_media_guard AFTER INSERT OR UPDATE OF media_id ON app.post_media FOR EACH ROW EXECUTE FUNCTION app.post_media_guard();

CREATE TRIGGER post_variants_revoke_grants BEFORE UPDATE OF frozen_version_id, local_due, due_tz, channel_id, locale, post_type ON app.post_variants FOR EACH ROW WHEN (((old.frozen_version_id IS DISTINCT FROM new.frozen_version_id) OR (old.local_due IS DISTINCT FROM new.local_due) OR (old.due_tz IS DISTINCT FROM new.due_tz) OR (old.channel_id IS DISTINCT FROM new.channel_id) OR (old.locale IS DISTINCT FROM new.locale) OR (old.post_type IS DISTINCT FROM new.post_type))) EXECUTE FUNCTION app.post_variant_revoke_grants();

ALTER TABLE ONLY app.campaigns
    ADD CONSTRAINT campaigns_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES app.workspaces(id);

ALTER TABLE ONLY app.evergreen_items
    ADD CONSTRAINT evergreen_items_workspace_id_pool_id_fkey FOREIGN KEY (workspace_id, pool_id) REFERENCES app.evergreen_pools(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY app.evergreen_items
    ADD CONSTRAINT evergreen_items_workspace_id_post_id_fkey FOREIGN KEY (workspace_id, post_id) REFERENCES app.posts(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY app.evergreen_items
    ADD CONSTRAINT evergreen_items_workspace_id_post_id_source_version_id_fkey FOREIGN KEY (workspace_id, post_id, source_version_id) REFERENCES app.post_versions(workspace_id, post_id, id);

ALTER TABLE ONLY app.evergreen_pools
    ADD CONSTRAINT evergreen_pools_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES app.workspaces(id);

ALTER TABLE ONLY app.evergreen_pools
    ADD CONSTRAINT evergreen_pools_workspace_id_queue_id_fkey FOREIGN KEY (workspace_id, queue_id) REFERENCES app.queues(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY app.hashtag_groups
    ADD CONSTRAINT hashtag_groups_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES app.workspaces(id);

ALTER TABLE ONLY app.idea_posts
    ADD CONSTRAINT idea_posts_workspace_id_idea_id_fkey FOREIGN KEY (workspace_id, idea_id) REFERENCES app.ideas(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY app.idea_posts
    ADD CONSTRAINT idea_posts_workspace_id_post_id_fkey FOREIGN KEY (workspace_id, post_id) REFERENCES app.posts(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY app.ideas
    ADD CONSTRAINT ideas_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES app.workspaces(id);

ALTER TABLE ONLY app.import_jobs
    ADD CONSTRAINT import_jobs_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES app.workspaces(id);

ALTER TABLE ONLY app.import_media
    ADD CONSTRAINT import_media_workspace_id_job_id_fkey FOREIGN KEY (workspace_id, job_id) REFERENCES app.import_jobs(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY app.import_media
    ADD CONSTRAINT import_media_workspace_id_media_id_fkey FOREIGN KEY (workspace_id, media_id) REFERENCES app.media_assets(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY app.import_rows
    ADD CONSTRAINT import_rows_workspace_id_job_id_fkey FOREIGN KEY (workspace_id, job_id) REFERENCES app.import_jobs(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY app.import_rows
    ADD CONSTRAINT import_rows_workspace_id_post_id_fkey FOREIGN KEY (workspace_id, post_id) REFERENCES app.posts(workspace_id, id) ON DELETE SET NULL (post_id);

ALTER TABLE ONLY app.labels
    ADD CONSTRAINT labels_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES app.workspaces(id);

ALTER TABLE ONLY app.link_shortener_configs
    ADD CONSTRAINT link_shortener_configs_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES app.workspaces(id);

ALTER TABLE ONLY app.post_labels
    ADD CONSTRAINT post_labels_workspace_id_label_id_fkey FOREIGN KEY (workspace_id, label_id) REFERENCES app.labels(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY app.post_labels
    ADD CONSTRAINT post_labels_workspace_id_post_id_fkey FOREIGN KEY (workspace_id, post_id) REFERENCES app.posts(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY app.post_media
    ADD CONSTRAINT post_media_workspace_id_media_id_fkey FOREIGN KEY (workspace_id, media_id) REFERENCES app.media_assets(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY app.post_media
    ADD CONSTRAINT post_media_workspace_id_variant_id_fkey FOREIGN KEY (workspace_id, variant_id) REFERENCES app.post_variants(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY app.post_variants
    ADD CONSTRAINT post_variants_workspace_id_channel_id_fkey FOREIGN KEY (workspace_id, channel_id) REFERENCES app.channels(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY app.post_variants
    ADD CONSTRAINT post_variants_workspace_id_post_id_fkey FOREIGN KEY (workspace_id, post_id) REFERENCES app.posts(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY app.post_variants
    ADD CONSTRAINT post_variants_workspace_id_post_id_frozen_version_id_fkey FOREIGN KEY (workspace_id, post_id, frozen_version_id) REFERENCES app.post_versions(workspace_id, post_id, id);

ALTER TABLE ONLY app.post_versions
    ADD CONSTRAINT post_versions_workspace_id_post_id_fkey FOREIGN KEY (workspace_id, post_id) REFERENCES app.posts(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY app.posts
    ADD CONSTRAINT posts_campaign_fkey FOREIGN KEY (workspace_id, campaign_id) REFERENCES app.campaigns(workspace_id, id);

ALTER TABLE ONLY app.posts
    ADD CONSTRAINT posts_current_version_fkey FOREIGN KEY (workspace_id, id, current_version_id) REFERENCES app.post_versions(workspace_id, post_id, id);

ALTER TABLE ONLY app.posts
    ADD CONSTRAINT posts_evergreen_item_fkey FOREIGN KEY (workspace_id, evergreen_item_id) REFERENCES app.evergreen_items(workspace_id, id) ON DELETE SET NULL (evergreen_item_id);

ALTER TABLE ONLY app.posts
    ADD CONSTRAINT posts_queue_fkey FOREIGN KEY (workspace_id, queue_id) REFERENCES app.queues(workspace_id, id);

ALTER TABLE ONLY app.posts
    ADD CONSTRAINT posts_recurrence_rule_fkey FOREIGN KEY (workspace_id, recurrence_rule_id) REFERENCES app.recurrence_rules(workspace_id, id);

ALTER TABLE ONLY app.posts
    ADD CONSTRAINT posts_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES app.workspaces(id);

ALTER TABLE ONLY app.queue_channels
    ADD CONSTRAINT queue_channels_workspace_id_channel_id_fkey FOREIGN KEY (workspace_id, channel_id) REFERENCES app.channels(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY app.queue_channels
    ADD CONSTRAINT queue_channels_workspace_id_queue_id_fkey FOREIGN KEY (workspace_id, queue_id) REFERENCES app.queues(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY app.queue_slot_claims
    ADD CONSTRAINT queue_slot_claims_workspace_id_post_id_fkey FOREIGN KEY (workspace_id, post_id) REFERENCES app.posts(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY app.queue_slot_claims
    ADD CONSTRAINT queue_slot_claims_workspace_id_queue_id_fkey FOREIGN KEY (workspace_id, queue_id) REFERENCES app.queues(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY app.queue_slots
    ADD CONSTRAINT queue_slots_workspace_id_queue_id_fkey FOREIGN KEY (workspace_id, queue_id) REFERENCES app.queues(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY app.queues
    ADD CONSTRAINT queues_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES app.workspaces(id);

ALTER TABLE ONLY app.recurrence_rules
    ADD CONSTRAINT recurrence_rules_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES app.workspaces(id);

ALTER TABLE ONLY app.recurrence_rules
    ADD CONSTRAINT recurrence_rules_workspace_id_template_post_id_fkey FOREIGN KEY (workspace_id, template_post_id) REFERENCES app.posts(workspace_id, id) ON DELETE RESTRICT;

ALTER TABLE ONLY app.rss_feed_channels
    ADD CONSTRAINT rss_feed_channels_workspace_id_channel_id_fkey FOREIGN KEY (workspace_id, channel_id) REFERENCES app.channels(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY app.rss_feed_channels
    ADD CONSTRAINT rss_feed_channels_workspace_id_feed_id_fkey FOREIGN KEY (workspace_id, feed_id) REFERENCES app.rss_feeds(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY app.rss_feeds
    ADD CONSTRAINT rss_feeds_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES app.workspaces(id);

ALTER TABLE ONLY app.rss_feeds
    ADD CONSTRAINT rss_feeds_workspace_id_queue_id_fkey FOREIGN KEY (workspace_id, queue_id) REFERENCES app.queues(workspace_id, id) ON DELETE SET NULL (queue_id);

ALTER TABLE ONLY app.channels
    ADD CONSTRAINT channels_workspace_id_default_signature_id_fkey FOREIGN KEY (workspace_id, default_signature_id) REFERENCES app.snippets(workspace_id, id) ON DELETE SET NULL (default_signature_id);

ALTER TABLE ONLY app.channels
    ADD CONSTRAINT channels_workspace_id_default_utm_preset_id_fkey FOREIGN KEY (workspace_id, default_utm_preset_id) REFERENCES app.utm_presets(workspace_id, id) ON DELETE SET NULL (default_utm_preset_id);

ALTER TABLE ONLY app.rss_items
    ADD CONSTRAINT rss_items_workspace_id_feed_id_fkey FOREIGN KEY (workspace_id, feed_id) REFERENCES app.rss_feeds(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY app.rss_items
    ADD CONSTRAINT rss_items_workspace_id_post_id_fkey FOREIGN KEY (workspace_id, post_id) REFERENCES app.posts(workspace_id, id) ON DELETE SET NULL (post_id);

ALTER TABLE ONLY app.short_links
    ADD CONSTRAINT short_links_workspace_id_post_id_fkey FOREIGN KEY (workspace_id, post_id) REFERENCES app.posts(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY app.short_links
    ADD CONSTRAINT short_links_workspace_id_variant_id_fkey FOREIGN KEY (workspace_id, variant_id) REFERENCES app.post_variants(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY app.snippets
    ADD CONSTRAINT snippets_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES app.workspaces(id);

ALTER TABLE ONLY app.templates
    ADD CONSTRAINT templates_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES app.workspaces(id);

ALTER TABLE ONLY app.utm_presets
    ADD CONSTRAINT utm_presets_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES app.workspaces(id);

ALTER TABLE app.campaigns ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.evergreen_items ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.evergreen_pools ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.hashtag_groups ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.idea_posts ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.ideas ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.import_jobs ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.import_media ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.import_rows ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.labels ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.link_shortener_configs ENABLE ROW LEVEL SECURITY;

CREATE POLICY portal_restrictive ON app.campaigns AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY portal_restrictive ON app.evergreen_items AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY portal_restrictive ON app.evergreen_pools AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY portal_restrictive ON app.hashtag_groups AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY portal_restrictive ON app.idea_posts AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY portal_restrictive ON app.ideas AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY portal_restrictive ON app.import_jobs AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY portal_restrictive ON app.import_media AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY portal_restrictive ON app.import_rows AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY portal_restrictive ON app.labels AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY portal_restrictive ON app.link_shortener_configs AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY portal_restrictive ON app.post_labels AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY portal_restrictive ON app.post_media AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY portal_restrictive ON app.post_variants AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY portal_restrictive ON app.post_versions AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY portal_restrictive ON app.posts AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY portal_restrictive ON app.queue_channels AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY portal_restrictive ON app.queue_slot_claims AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY portal_restrictive ON app.queue_slots AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY portal_restrictive ON app.queues AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY portal_restrictive ON app.recurrence_rules AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY portal_restrictive ON app.rss_feed_channels AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY portal_restrictive ON app.rss_feeds AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY portal_restrictive ON app.rss_items AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY portal_restrictive ON app.short_links AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY portal_restrictive ON app.snippets AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY portal_restrictive ON app.templates AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY portal_restrictive ON app.utm_presets AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

ALTER TABLE app.post_labels ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.post_media ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.post_variants ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.post_versions ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.posts ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.queue_channels ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.queue_slot_claims ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.post_undo ENABLE ROW LEVEL SECURITY;

CREATE POLICY portal_restrictive ON app.post_undo AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY w_select ON app.post_undo FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

CREATE POLICY w_insert ON app.post_undo FOR INSERT TO shoutory_app, shoutory_worker WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_update ON app.post_undo FOR UPDATE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])))) WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_delete ON app.post_undo FOR DELETE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

ALTER TABLE app.queue_slots ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.queues ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.recurrence_rules ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.rss_feed_channels ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.rss_feeds ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.rss_items ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.short_links ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.snippets ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.templates ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.utm_presets ENABLE ROW LEVEL SECURITY;

CREATE POLICY w_delete ON app.campaigns FOR DELETE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_delete ON app.evergreen_items FOR DELETE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_delete ON app.evergreen_pools FOR DELETE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_delete ON app.hashtag_groups FOR DELETE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_delete ON app.idea_posts FOR DELETE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_delete ON app.ideas FOR DELETE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_delete ON app.import_jobs FOR DELETE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_delete ON app.import_media FOR DELETE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_delete ON app.import_rows FOR DELETE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_delete ON app.labels FOR DELETE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_delete ON app.link_shortener_configs FOR DELETE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_delete ON app.post_labels FOR DELETE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_delete ON app.post_media FOR DELETE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_delete ON app.post_variants FOR DELETE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_delete ON app.posts FOR DELETE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_delete ON app.queue_channels FOR DELETE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_delete ON app.queue_slot_claims FOR DELETE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_delete ON app.queue_slots FOR DELETE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_delete ON app.queues FOR DELETE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_delete ON app.recurrence_rules FOR DELETE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_delete ON app.rss_feed_channels FOR DELETE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_delete ON app.rss_feeds FOR DELETE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_delete ON app.rss_items FOR DELETE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_delete ON app.short_links FOR DELETE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_delete ON app.snippets FOR DELETE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_delete ON app.templates FOR DELETE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_delete ON app.utm_presets FOR DELETE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_insert ON app.campaigns FOR INSERT TO shoutory_app, shoutory_worker WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_insert ON app.evergreen_items FOR INSERT TO shoutory_app, shoutory_worker WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_insert ON app.evergreen_pools FOR INSERT TO shoutory_app, shoutory_worker WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_insert ON app.hashtag_groups FOR INSERT TO shoutory_app, shoutory_worker WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_insert ON app.idea_posts FOR INSERT TO shoutory_app, shoutory_worker WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_insert ON app.ideas FOR INSERT TO shoutory_app, shoutory_worker WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_insert ON app.import_jobs FOR INSERT TO shoutory_app, shoutory_worker WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_insert ON app.import_media FOR INSERT TO shoutory_app, shoutory_worker WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_insert ON app.import_rows FOR INSERT TO shoutory_app, shoutory_worker WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_insert ON app.labels FOR INSERT TO shoutory_app, shoutory_worker WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_insert ON app.link_shortener_configs FOR INSERT TO shoutory_app, shoutory_worker WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_insert ON app.post_labels FOR INSERT TO shoutory_app, shoutory_worker WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_insert ON app.post_media FOR INSERT TO shoutory_app, shoutory_worker WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_insert ON app.post_variants FOR INSERT TO shoutory_app, shoutory_worker WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_insert ON app.posts FOR INSERT TO shoutory_app, shoutory_worker WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_insert ON app.queue_channels FOR INSERT TO shoutory_app, shoutory_worker WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_insert ON app.queue_slot_claims FOR INSERT TO shoutory_app, shoutory_worker WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_insert ON app.queue_slots FOR INSERT TO shoutory_app, shoutory_worker WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_insert ON app.queues FOR INSERT TO shoutory_app, shoutory_worker WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_insert ON app.recurrence_rules FOR INSERT TO shoutory_app, shoutory_worker WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_insert ON app.rss_feed_channels FOR INSERT TO shoutory_app, shoutory_worker WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_insert ON app.rss_feeds FOR INSERT TO shoutory_app, shoutory_worker WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_insert ON app.rss_items FOR INSERT TO shoutory_app, shoutory_worker WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_insert ON app.short_links FOR INSERT TO shoutory_app, shoutory_worker WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_insert ON app.snippets FOR INSERT TO shoutory_app, shoutory_worker WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_insert ON app.templates FOR INSERT TO shoutory_app, shoutory_worker WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_insert ON app.utm_presets FOR INSERT TO shoutory_app, shoutory_worker WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_select ON app.campaigns FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

CREATE POLICY w_select ON app.evergreen_items FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

CREATE POLICY w_select ON app.evergreen_pools FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

CREATE POLICY w_select ON app.hashtag_groups FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

CREATE POLICY w_select ON app.idea_posts FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

CREATE POLICY w_select ON app.ideas FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

CREATE POLICY w_select ON app.import_jobs FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

CREATE POLICY w_select ON app.import_media FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

CREATE POLICY w_select ON app.import_rows FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

CREATE POLICY w_select ON app.labels FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

CREATE POLICY w_select ON app.link_shortener_configs FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

CREATE POLICY w_select ON app.post_labels FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

CREATE POLICY w_select ON app.post_media FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

CREATE POLICY w_select ON app.post_variants FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

CREATE POLICY w_select ON app.post_versions FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

CREATE POLICY w_select ON app.posts FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

CREATE POLICY w_select ON app.queue_channels FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

CREATE POLICY w_select ON app.queue_slot_claims FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

CREATE POLICY w_select ON app.queue_slots FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

CREATE POLICY w_select ON app.queues FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

CREATE POLICY w_select ON app.recurrence_rules FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

CREATE POLICY w_select ON app.rss_feed_channels FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

CREATE POLICY w_select ON app.rss_feeds FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

CREATE POLICY w_select ON app.rss_items FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

CREATE POLICY w_select ON app.short_links FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

CREATE POLICY w_select ON app.snippets FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

CREATE POLICY w_select ON app.templates FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

CREATE POLICY w_select ON app.utm_presets FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

CREATE POLICY w_update ON app.campaigns FOR UPDATE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])))) WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_update ON app.evergreen_items FOR UPDATE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])))) WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_update ON app.evergreen_pools FOR UPDATE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])))) WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_update ON app.hashtag_groups FOR UPDATE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])))) WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_update ON app.idea_posts FOR UPDATE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])))) WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_update ON app.ideas FOR UPDATE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])))) WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_update ON app.import_jobs FOR UPDATE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])))) WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_update ON app.import_media FOR UPDATE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])))) WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_update ON app.import_rows FOR UPDATE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])))) WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_update ON app.labels FOR UPDATE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])))) WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_update ON app.link_shortener_configs FOR UPDATE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])))) WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_update ON app.post_labels FOR UPDATE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])))) WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_update ON app.post_media FOR UPDATE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])))) WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_update ON app.post_variants FOR UPDATE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])))) WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_update ON app.posts FOR UPDATE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])))) WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_update ON app.queue_channels FOR UPDATE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])))) WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_update ON app.queue_slot_claims FOR UPDATE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])))) WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_update ON app.queue_slots FOR UPDATE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])))) WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_update ON app.queues FOR UPDATE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])))) WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_update ON app.recurrence_rules FOR UPDATE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])))) WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_update ON app.rss_feed_channels FOR UPDATE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])))) WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_update ON app.rss_feeds FOR UPDATE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])))) WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_update ON app.rss_items FOR UPDATE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])))) WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_update ON app.short_links FOR UPDATE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])))) WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_update ON app.snippets FOR UPDATE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])))) WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_update ON app.templates FOR UPDATE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])))) WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_update ON app.utm_presets FOR UPDATE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])))) WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

ALTER TABLE app.zone_rule_state ENABLE ROW LEVEL SECURITY;

SET ROLE shoutory_definer;
REVOKE ALL ON FUNCTION app.allocate_queue_slot(workspace_id uuid, queue_id uuid, post_id uuid, mode text, candidates timestamp with time zone[], lead_seconds integer, expected_version uuid, variant_ids uuid[], local_due timestamp without time zone, due_tz text, due_disambiguation text, ask boolean) FROM PUBLIC;
GRANT ALL ON FUNCTION app.allocate_queue_slot(workspace_id uuid, queue_id uuid, post_id uuid, mode text, candidates timestamp with time zone[], lead_seconds integer, expected_version uuid, variant_ids uuid[], local_due timestamp without time zone, due_tz text, due_disambiguation text, ask boolean) TO shoutory_app;

REVOKE ALL ON FUNCTION app.calendar_events_after(workspace_id uuid, after_xid xid8, after_id uuid, lim integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.calendar_events_after(workspace_id uuid, after_xid xid8, after_id uuid, lim integer) TO shoutory_app;

REVOKE ALL ON FUNCTION app.calendar_events_since(after_xid xid8, after_id uuid, lim integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.calendar_events_since(after_xid xid8, after_id uuid, lim integer) TO shoutory_app;

REVOKE ALL ON FUNCTION app.calendar_state(p_ws uuid, p_variant uuid, p_schedule_state text) FROM PUBLIC;
GRANT ALL ON FUNCTION app.calendar_state(p_ws uuid, p_variant uuid, p_schedule_state text) TO shoutory_app;
GRANT ALL ON FUNCTION app.calendar_state(p_ws uuid, p_variant uuid, p_schedule_state text) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.campaign_archive(workspace_id uuid, campaign_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.campaign_archive(workspace_id uuid, campaign_id uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.campaign_save(workspace_id uuid, target_campaign uuid, name text, colour text, expected_version integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.campaign_save(workspace_id uuid, target_campaign uuid, name text, colour text, expected_version integer) TO shoutory_app;

REVOKE ALL ON FUNCTION app.commit_import(workspace_id uuid, job_id uuid, rows jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION app.commit_import(workspace_id uuid, job_id uuid, rows jsonb) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.evergreen_fill_apply(p_workspace uuid, p_pool uuid, p_version integer, p_picks jsonb, p_status text) FROM PUBLIC;
GRANT ALL ON FUNCTION app.evergreen_fill_apply(p_workspace uuid, p_pool uuid, p_version integer, p_picks jsonb, p_status text) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.evergreen_item_add(workspace_id uuid, pool_id uuid, post_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.evergreen_item_add(workspace_id uuid, pool_id uuid, post_id uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.evergreen_item_remove(workspace_id uuid, item_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.evergreen_item_remove(workspace_id uuid, item_id uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.evergreen_pool_delete(workspace_id uuid, pool_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.evergreen_pool_delete(workspace_id uuid, pool_id uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.evergreen_pool_facts(p_workspace uuid, p_pool uuid, p_limit integer, p_held_seconds integer) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.evergreen_pool_preview(p_workspace uuid, p_pool uuid, p_held_seconds integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.evergreen_pool_preview(p_workspace uuid, p_pool uuid, p_held_seconds integer) TO shoutory_app;

REVOKE ALL ON FUNCTION app.evergreen_pool_save(workspace_id uuid, target_pool uuid, queue_id uuid, min_gap_days integer, expected_version integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.evergreen_pool_save(workspace_id uuid, target_pool uuid, queue_id uuid, min_gap_days integer, expected_version integer) TO shoutory_app;

REVOKE ALL ON FUNCTION app.evergreen_pools_page(p_limit integer, p_held_seconds integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.evergreen_pools_page(p_limit integer, p_held_seconds integer) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.hashtag_group_delete(workspace_id uuid, group_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.hashtag_group_delete(workspace_id uuid, group_id uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.hashtag_group_save(workspace_id uuid, target_group uuid, name text, tags text[], expected_version integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.hashtag_group_save(workspace_id uuid, target_group uuid, name text, tags text[], expected_version integer) TO shoutory_app;

REVOKE ALL ON FUNCTION app.idea_delete(workspace_id uuid, idea_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.idea_delete(workspace_id uuid, idea_id uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.idea_link(workspace_id uuid, idea_id uuid, post_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.idea_link(workspace_id uuid, idea_id uuid, post_id uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.idea_save(workspace_id uuid, target_idea uuid, title text, body text, expected_version integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.idea_save(workspace_id uuid, target_idea uuid, title text, body text, expected_version integer) TO shoutory_app;

REVOKE ALL ON FUNCTION app.import_cancel(workspace_id uuid, job_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.import_cancel(workspace_id uuid, job_id uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.import_commit_request(workspace_id uuid, job_id uuid, mode text) FROM PUBLIC;
GRANT ALL ON FUNCTION app.import_commit_request(workspace_id uuid, job_id uuid, mode text) TO shoutory_app;

REVOKE ALL ON FUNCTION app.import_fetch_attach(workspace_id uuid, job_id uuid, row_no integer, url_digest bytea, live_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.import_fetch_attach(workspace_id uuid, job_id uuid, row_no integer, url_digest bytea, live_id uuid) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.import_fetch_begin(workspace_id uuid, job_id uuid, row_no integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.import_fetch_begin(workspace_id uuid, job_id uuid, row_no integer) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.import_fetch_finish(workspace_id uuid, job_id uuid, row_no integer, reason text) FROM PUBLIC;
GRANT ALL ON FUNCTION app.import_fetch_finish(workspace_id uuid, job_id uuid, row_no integer, reason text) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.import_job_caller(workspace_id uuid, purpose text) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.import_job_read(workspace_id uuid, job_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.import_job_read(workspace_id uuid, job_id uuid) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.import_media_mark(workspace_id uuid, job_id uuid, asset_id uuid, digest bytea, byte_size bigint, mime text) FROM PUBLIC;
GRANT ALL ON FUNCTION app.import_media_mark(workspace_id uuid, job_id uuid, asset_id uuid, digest bytea, byte_size bigint, mime text) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.import_media_register(workspace_id uuid, job_id uuid, row_no integer, url_digest bytea, file_name text, mime text, declared_size bigint, workspace_max_bytes bigint) FROM PUBLIC;
GRANT ALL ON FUNCTION app.import_media_register(workspace_id uuid, job_id uuid, row_no integer, url_digest bytea, file_name text, mime text, declared_size bigint, workspace_max_bytes bigint) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.import_row_edit(workspace_id uuid, job_id uuid, row_no integer, expected_version integer, patch jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION app.import_row_edit(workspace_id uuid, job_id uuid, row_no integer, expected_version integer, patch jsonb) TO shoutory_app;

REVOKE ALL ON FUNCTION app.import_rows_read(workspace_id uuid, job_id uuid, after_row integer, lim integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.import_rows_read(workspace_id uuid, job_id uuid, after_row integer, lim integer) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.import_rows_set(workspace_id uuid, job_id uuid, results jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION app.import_rows_set(workspace_id uuid, job_id uuid, results jsonb) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.import_stage(workspace_id uuid, file_name text, file_sha256 bytea, raw_rows jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION app.import_stage(workspace_id uuid, file_name text, file_sha256 bytea, raw_rows jsonb) TO shoutory_app;

REVOKE ALL ON FUNCTION app.import_sweep() FROM PUBLIC;
GRANT ALL ON FUNCTION app.import_sweep() TO shoutory_worker;

REVOKE ALL ON FUNCTION app.import_validate_request(workspace_id uuid, job_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.import_validate_request(workspace_id uuid, job_id uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.label_delete(workspace_id uuid, label_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.label_delete(workspace_id uuid, label_id uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.label_save(workspace_id uuid, target_label uuid, name text, colour text, expected_version integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.label_save(workspace_id uuid, target_label uuid, name text, colour text, expected_version integer) TO shoutory_app;

REVOKE ALL ON FUNCTION app.link_shortener_config_delete(workspace_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.link_shortener_config_delete(workspace_id uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.link_shortener_config_put(workspace_id uuid, config_id uuid, endpoint text, url_field text, auth_header text, response_path text, generation integer, key_format_version integer, key_key_id text, key_iv bytea, key_ciphertext bytea, key_auth_tag bytea, key_wrap_iv bytea, key_wrap_tag bytea, key_wrapped_dek bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.link_shortener_config_put(workspace_id uuid, config_id uuid, endpoint text, url_field text, auth_header text, response_path text, generation integer, key_format_version integer, key_key_id text, key_iv bytea, key_ciphertext bytea, key_auth_tag bytea, key_wrap_iv bytea, key_wrap_tag bytea, key_wrapped_dek bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.link_shortener_configs_reseal_batch(lim integer, active_key_id text, after_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.link_shortener_configs_reseal_batch(lim integer, active_key_id text, after_id uuid) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.link_shortener_configs_reseal_write(p_id uuid, p_generation integer, p_ciphertext bytea, p_iv bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_key_id text, p_format_version integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.link_shortener_configs_reseal_write(p_id uuid, p_generation integer, p_ciphertext bytea, p_iv bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_key_id text, p_format_version integer) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.link_shortener_key_open(workspace_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.link_shortener_key_open(workspace_id uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.pause_queue(workspace_id uuid, queue_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.pause_queue(workspace_id uuid, queue_id uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.post_apply_draft(workspace_id uuid, post_id uuid, draft jsonb) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.post_autosave(workspace_id uuid, post_id uuid, expected_version uuid, snapshot jsonb, snapshot_hash bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.post_autosave(workspace_id uuid, post_id uuid, expected_version uuid, snapshot jsonb, snapshot_hash bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.post_campaign_set(workspace_id uuid, post_id uuid, campaign_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.post_campaign_set(workspace_id uuid, post_id uuid, campaign_id uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.post_create(workspace_id uuid, snapshot jsonb, snapshot_hash bytea, origin_hint text) FROM PUBLIC;
GRANT ALL ON FUNCTION app.post_create(workspace_id uuid, snapshot jsonb, snapshot_hash bytea, origin_hint text) TO shoutory_app;

REVOKE ALL ON FUNCTION app.post_delete(workspace_id uuid, post_id uuid, expected_version uuid, variant_ids uuid[], providers jsonb, request_id text, ip_hmac bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.post_delete(workspace_id uuid, post_id uuid, expected_version uuid, variant_ids uuid[], providers jsonb, request_id text, ip_hmac bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.post_discard(workspace_id uuid, post_id uuid, expected_version uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.post_discard(workspace_id uuid, post_id uuid, expected_version uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.post_changed_targets(workspace_id uuid, post_id uuid, expected_version uuid, snapshot jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION app.post_changed_targets(workspace_id uuid, post_id uuid, expected_version uuid, snapshot jsonb) TO shoutory_app;

REVOKE ALL ON FUNCTION app.post_edit(workspace_id uuid, post_id uuid, expected_version uuid, snapshot jsonb, snapshot_hash bytea, providers jsonb, request_id text, ip_hmac bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.post_edit(workspace_id uuid, post_id uuid, expected_version uuid, snapshot jsonb, snapshot_hash bytea, providers jsonb, request_id text, ip_hmac bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.post_edit_apply_variant(p_ws uuid, p_variant uuid, p_element jsonb) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.post_edit_unsent(p_ws uuid, p_variant uuid, p_element jsonb, p_takes jsonb) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.post_guard_variant(workspace_id uuid, variant_id uuid, dropped boolean) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.post_labels_set(workspace_id uuid, post_id uuid, label_ids uuid[], keep boolean) FROM PUBLIC;
GRANT ALL ON FUNCTION app.post_labels_set(workspace_id uuid, post_id uuid, label_ids uuid[], keep boolean) TO shoutory_app;

REVOKE ALL ON FUNCTION app.post_events() FROM PUBLIC;

REVOKE ALL ON FUNCTION app.post_media_guard() FROM PUBLIC;

REVOKE ALL ON FUNCTION app.queue_media_fits() FROM PUBLIC;

REVOKE ALL ON FUNCTION app.media_fits_queue(p_ws uuid, p_snapshot jsonb) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.post_publish_now(workspace_id uuid, post_id uuid, chosen_variants uuid[], expected_version uuid, ask boolean) FROM PUBLIC;
GRANT ALL ON FUNCTION app.post_publish_now(workspace_id uuid, post_id uuid, chosen_variants uuid[], expected_version uuid, ask boolean) TO shoutory_app;

REVOKE ALL ON FUNCTION app.queue_arrange(p_ws uuid, p_queue uuid, p_version integer, p_moves jsonb, p_confirm boolean) FROM PUBLIC;
GRANT ALL ON FUNCTION app.queue_arrange(p_ws uuid, p_queue uuid, p_version integer, p_moves jsonb, p_confirm boolean) TO shoutory_app;

REVOKE ALL ON FUNCTION app.post_shift(p_ws uuid, p_post uuid, p_first timestamp with time zone, p_targets jsonb, p_confirm boolean) FROM PUBLIC;
GRANT ALL ON FUNCTION app.post_shift(p_ws uuid, p_post uuid, p_first timestamp with time zone, p_targets jsonb, p_confirm boolean) TO shoutory_app;

REVOKE ALL ON FUNCTION app.post_bulk_discard(p_ws uuid, p_post uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.post_bulk_discard(p_ws uuid, p_post uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.post_require_cancel(p_ws uuid, p_post uuid, p_variants uuid[]) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.post_cancel_sends(p_ws uuid, p_variants uuid[]) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.post_move_holds(p_ws uuid, p_post uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.approval_ask_for_move(p_ws uuid, p_post uuid, p_moved uuid[]) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.post_undiscard(p_ws uuid, p_post uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.post_undiscard(p_ws uuid, p_post uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.post_reschedule(p_ws uuid, p_variant uuid, p_args jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION app.post_reschedule(p_ws uuid, p_variant uuid, p_args jsonb) TO shoutory_app;

REVOKE ALL ON FUNCTION app.post_restore(workspace_id uuid, post_id uuid, expected_version uuid, source_version uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.post_restore(workspace_id uuid, post_id uuid, expected_version uuid, source_version uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.post_save(workspace_id uuid, post_id uuid, expected_version uuid, snapshot jsonb, snapshot_hash bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.post_save(workspace_id uuid, post_id uuid, expected_version uuid, snapshot jsonb, snapshot_hash bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.post_schedule(workspace_id uuid, post_id uuid, chosen_variants uuid[], local_due timestamp without time zone, due_tz text, due_at timestamp with time zone, publish_now boolean, expected_version uuid, due_disambiguation text, ask boolean, confirm_hold_release boolean) FROM PUBLIC;
GRANT ALL ON FUNCTION app.post_schedule(workspace_id uuid, post_id uuid, chosen_variants uuid[], local_due timestamp without time zone, due_tz text, due_at timestamp with time zone, publish_now boolean, expected_version uuid, due_disambiguation text, ask boolean, confirm_hold_release boolean) TO shoutory_app;

REVOKE ALL ON FUNCTION app.post_schedule_apply(workspace_id uuid, post_id uuid, chosen_variants uuid[], local_due timestamp without time zone, due_tz text, due_at timestamp with time zone, publish_now boolean, expected_version uuid, due_disambiguation text, confirm_hold_release boolean) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.post_release(workspace_id uuid, post_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.post_release(workspace_id uuid, post_id uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.post_unschedule(workspace_id uuid, post_id uuid, variant_ids uuid[]) FROM PUBLIC;
GRANT ALL ON FUNCTION app.post_unschedule(workspace_id uuid, post_id uuid, variant_ids uuid[]) TO shoutory_app;

REVOKE ALL ON FUNCTION app.post_variant_body(element jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION app.post_variant_body(element jsonb) TO shoutory_app;

REVOKE ALL ON FUNCTION app.sent_media(element jsonb) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.post_variant_revoke_grants() FROM PUBLIC;

REVOKE ALL ON FUNCTION app.post_variant_changed(p_ws uuid, p_channel uuid, p_locale text, p_frozen uuid, p_current uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.post_variant_stored(workspace_id uuid, variant_id uuid) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.post_write_version(workspace_id uuid, post_id uuid, expected_version uuid, snapshot jsonb, snapshot_hash bytea, kind text) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.post_version_named(p_ws uuid, p_post uuid, p_version uuid) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.queue_delete(workspace_id uuid, queue_id uuid, expected_version integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.queue_delete(workspace_id uuid, queue_id uuid, expected_version integer) TO shoutory_app;

REVOKE ALL ON FUNCTION app.queue_save(workspace_id uuid, target_queue uuid, name text, tz text, expected_version integer, slots jsonb, channel_ids uuid[]) FROM PUBLIC;
GRANT ALL ON FUNCTION app.queue_save(workspace_id uuid, target_queue uuid, name text, tz text, expected_version integer, slots jsonb, channel_ids uuid[]) TO shoutory_app;

REVOKE ALL ON FUNCTION app.record_feed_items(workspace_id uuid, feed_id uuid, claim_token uuid, result jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION app.record_feed_items(workspace_id uuid, feed_id uuid, claim_token uuid, result jsonb) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.recurrence_clear(workspace_id uuid, rule_id uuid, margin_seconds integer) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.recurrence_delete(workspace_id uuid, rule_id uuid, expected_version integer, margin_seconds integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.recurrence_delete(workspace_id uuid, rule_id uuid, expected_version integer, margin_seconds integer) TO shoutory_app;

REVOKE ALL ON FUNCTION app.recurrence_expand_apply(p_workspace uuid, p_rule uuid, p_version integer, p_cursor timestamp without time zone, p_next_cursor timestamp without time zone, p_margin_seconds integer, p_occurrences jsonb, p_rule_invalid boolean, p_next_due timestamp with time zone) FROM PUBLIC;
GRANT ALL ON FUNCTION app.recurrence_expand_apply(p_workspace uuid, p_rule uuid, p_version integer, p_cursor timestamp without time zone, p_next_cursor timestamp without time zone, p_margin_seconds integer, p_occurrences jsonb, p_rule_invalid boolean, p_next_due timestamp with time zone) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.recurrence_pause(workspace_id uuid, rule_id uuid, margin_seconds integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.recurrence_pause(workspace_id uuid, rule_id uuid, margin_seconds integer) TO shoutory_app;

REVOKE ALL ON FUNCTION app.recurrence_plain(workspace_id uuid, post_id uuid, cutoff timestamp with time zone) FROM PUBLIC;
GRANT ALL ON FUNCTION app.recurrence_plain(workspace_id uuid, post_id uuid, cutoff timestamp with time zone) TO shoutory_app;

REVOKE ALL ON FUNCTION app.recurrence_resume(workspace_id uuid, rule_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.recurrence_resume(workspace_id uuid, rule_id uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.recurrence_rules_page(p_after uuid, p_limit integer, p_now timestamp with time zone) FROM PUBLIC;
GRANT ALL ON FUNCTION app.recurrence_rules_page(p_after uuid, p_limit integer, p_now timestamp with time zone) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.recurrence_save(workspace_id uuid, target_rule uuid, template_post uuid, name text, rule text, local_time text, tz text, starts_on date, expected_version integer, margin_seconds integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.recurrence_save(workspace_id uuid, target_rule uuid, template_post uuid, name text, rule text, local_time text, tz text, starts_on date, expected_version integer, margin_seconds integer) TO shoutory_app;

REVOKE ALL ON FUNCTION app.recurrence_template_problem(workspace_id uuid, post_id uuid) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.release_queue_slot(workspace_id uuid, post_id uuid, picked uuid[], keep_queue boolean) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.reschedule_target(p_ws uuid, p_variant uuid, p_args jsonb, p_absence_ok boolean) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.resume_queue(workspace_id uuid, queue_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.resume_queue(workspace_id uuid, queue_id uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.rss_feed_delete(workspace_id uuid, feed_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.rss_feed_delete(workspace_id uuid, feed_id uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.rss_feed_failed(workspace_id uuid, feed_id uuid, claim_token uuid, reason text, next_fetch_at timestamp with time zone) FROM PUBLIC;
GRANT ALL ON FUNCTION app.rss_feed_failed(workspace_id uuid, feed_id uuid, claim_token uuid, reason text, next_fetch_at timestamp with time zone) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.rss_feed_pause(workspace_id uuid, feed_id uuid, expected_version integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.rss_feed_pause(workspace_id uuid, feed_id uuid, expected_version integer) TO shoutory_app;

REVOKE ALL ON FUNCTION app.rss_feed_resume(workspace_id uuid, feed_id uuid, expected_version integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.rss_feed_resume(workspace_id uuid, feed_id uuid, expected_version integer) TO shoutory_app;

REVOKE ALL ON FUNCTION app.rss_feed_save(workspace_id uuid, url text, interval_minutes integer, channel_ids uuid[], add_signature boolean) FROM PUBLIC;
GRANT ALL ON FUNCTION app.rss_feed_save(workspace_id uuid, url text, interval_minutes integer, channel_ids uuid[], add_signature boolean) TO shoutory_app;

REVOKE ALL ON FUNCTION app.queue_slot_take(p_ws uuid, p_queue uuid, p_post uuid, p_candidates timestamp with time zone[], p_after timestamp with time zone) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.rss_item_schedule(p_ws uuid, p_post uuid, p_version uuid, p_queue uuid, p_zone text, p_slot timestamp with time zone, p_creator uuid) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.rss_feed_queue_set(workspace_id uuid, feed_id uuid, expected_version integer, queue_id uuid, daily_cap integer, add_signature boolean) FROM PUBLIC;
GRANT ALL ON FUNCTION app.rss_feed_queue_set(workspace_id uuid, feed_id uuid, expected_version integer, queue_id uuid, daily_cap integer, add_signature boolean) TO shoutory_app;

REVOKE ALL ON FUNCTION app.rss_feeds_claim(p_limit integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.rss_feeds_claim(p_limit integer) TO shoutory_worker;

RESET ROLE;
REVOKE ALL ON FUNCTION app.search_fold(text) FROM PUBLIC;
GRANT ALL ON FUNCTION app.search_fold(text) TO shoutory_app;
GRANT ALL ON FUNCTION app.search_fold(text) TO shoutory_worker;
GRANT ALL ON FUNCTION app.search_fold(text) TO shoutory_definer;

SET ROLE shoutory_definer;
REVOKE ALL ON FUNCTION app.short_link_record(workspace_id uuid, post_id uuid, variant_id uuid, links jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION app.short_link_record(workspace_id uuid, post_id uuid, variant_id uuid, links jsonb) TO shoutory_app;

REVOKE ALL ON FUNCTION app.snippet_delete(workspace_id uuid, snippet_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.snippet_delete(workspace_id uuid, snippet_id uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.snippet_save(workspace_id uuid, target_snippet uuid, kind text, name text, body text, expected_version integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.snippet_save(workspace_id uuid, target_snippet uuid, kind text, name text, body text, expected_version integer) TO shoutory_app;

REVOKE ALL ON FUNCTION app.template_delete(workspace_id uuid, template_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.template_delete(workspace_id uuid, template_id uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.template_save(workspace_id uuid, target_template uuid, name text, snapshot jsonb, expected_version integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.template_save(workspace_id uuid, target_template uuid, name text, snapshot jsonb, expected_version integer) TO shoutory_app;

REVOKE ALL ON FUNCTION app.channel_defaults_set(workspace_id uuid, channel_id uuid, signature_id uuid, utm_preset_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.channel_defaults_set(workspace_id uuid, channel_id uuid, signature_id uuid, utm_preset_id uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.utm_preset_delete(workspace_id uuid, preset_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.utm_preset_delete(workspace_id uuid, preset_id uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.utm_preset_save(workspace_id uuid, target_preset uuid, name text, source text, medium text, campaign text, content text, term text) FROM PUBLIC;
GRANT ALL ON FUNCTION app.utm_preset_save(workspace_id uuid, target_preset uuid, name text, source text, medium text, campaign text, content text, term text) TO shoutory_app;

RESET ROLE;
REVOKE ALL ON FUNCTION app.variant_search_text(body text, parts jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION app.variant_search_text(body text, parts jsonb) TO shoutory_app;
GRANT ALL ON FUNCTION app.variant_search_text(body text, parts jsonb) TO shoutory_worker;
GRANT ALL ON FUNCTION app.variant_search_text(body text, parts jsonb) TO shoutory_definer;

SET ROLE shoutory_definer;
REVOKE ALL ON FUNCTION app.zone_recompute_apply(p_workspace uuid, p_variant uuid, p_expected_due_at timestamp with time zone, p_new_due_at timestamp with time zone) FROM PUBLIC;
GRANT ALL ON FUNCTION app.zone_recompute_apply(p_workspace uuid, p_variant uuid, p_expected_due_at timestamp with time zone, p_new_due_at timestamp with time zone) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.zone_recompute_candidates(p_after uuid, p_limit integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.zone_recompute_candidates(p_after uuid, p_limit integer) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.zone_rule_state_read() FROM PUBLIC;
GRANT ALL ON FUNCTION app.zone_rule_state_read() TO shoutory_worker;

REVOKE ALL ON FUNCTION app.zone_rule_state_write(p_rule text) FROM PUBLIC;
GRANT ALL ON FUNCTION app.zone_rule_state_write(p_rule text) TO shoutory_worker;

RESET ROLE;
GRANT SELECT ON TABLE app.labels TO shoutory_app;
GRANT SELECT ON TABLE app.labels TO shoutory_worker;
GRANT SELECT,INSERT,DELETE ON TABLE app.labels TO shoutory_definer;

GRANT SELECT(id) ON TABLE app.labels TO shoutory_worker;

GRANT SELECT(workspace_id) ON TABLE app.labels TO shoutory_worker;

GRANT UPDATE(name) ON TABLE app.labels TO shoutory_definer;
GRANT SELECT(name) ON TABLE app.labels TO shoutory_worker;

GRANT UPDATE(colour) ON TABLE app.labels TO shoutory_definer;

GRANT UPDATE(version) ON TABLE app.labels TO shoutory_definer;

GRANT UPDATE(updated_at) ON TABLE app.labels TO shoutory_definer;

GRANT SELECT ON TABLE app.post_labels TO shoutory_app;
GRANT SELECT ON TABLE app.post_labels TO shoutory_worker;
GRANT SELECT,INSERT,DELETE ON TABLE app.post_labels TO shoutory_definer;

GRANT SELECT ON TABLE app.post_variants TO shoutory_app;
GRANT SELECT ON TABLE app.post_variants TO shoutory_worker;
GRANT SELECT,INSERT,DELETE,TRIGGER ON TABLE app.post_variants TO shoutory_definer;

GRANT UPDATE(post_type) ON TABLE app.post_variants TO shoutory_definer;

GRANT UPDATE(text) ON TABLE app.post_variants TO shoutory_definer;

GRANT UPDATE(parts) ON TABLE app.post_variants TO shoutory_definer;

GRANT UPDATE(settings) ON TABLE app.post_variants TO shoutory_definer;

GRANT UPDATE(card) ON TABLE app.post_variants TO shoutory_definer;

GRANT UPDATE(schedule_state) ON TABLE app.post_variants TO shoutory_definer;

GRANT UPDATE(local_due) ON TABLE app.post_variants TO shoutory_definer;

GRANT UPDATE(due_tz) ON TABLE app.post_variants TO shoutory_definer;

GRANT UPDATE(resume_count) ON TABLE app.post_variants TO shoutory_definer;

GRANT UPDATE(due_at) ON TABLE app.post_variants TO shoutory_definer;

GRANT UPDATE(frozen_version_id) ON TABLE app.post_variants TO shoutory_definer;

GRANT UPDATE(presence) ON TABLE app.post_variants TO shoutory_definer;

GRANT UPDATE(external_id) ON TABLE app.post_variants TO shoutory_definer;

GRANT UPDATE(permalink) ON TABLE app.post_variants TO shoutory_definer;

GRANT UPDATE(published_at) ON TABLE app.post_variants TO shoutory_definer;

GRANT UPDATE(updated_at) ON TABLE app.post_variants TO shoutory_definer;

GRANT UPDATE(admit_skip_until) ON TABLE app.post_variants TO shoutory_definer;

GRANT UPDATE(publish_now) ON TABLE app.post_variants TO shoutory_definer;

GRANT UPDATE(due_disambiguation) ON TABLE app.post_variants TO shoutory_definer;

GRANT UPDATE(held_at) ON TABLE app.post_variants TO shoutory_definer;

GRANT UPDATE(held_by_contact) ON TABLE app.post_variants TO shoutory_definer;
GRANT UPDATE(restore_held_at) ON TABLE app.post_variants TO shoutory_definer;
GRANT UPDATE(notice_next_at) ON TABLE app.post_variants TO shoutory_definer;
GRANT UPDATE(sent_by_agent) ON TABLE app.post_variants TO shoutory_definer;

GRANT SELECT ON TABLE app.post_versions TO shoutory_app;
GRANT SELECT ON TABLE app.post_versions TO shoutory_worker;
GRANT SELECT,INSERT,DELETE ON TABLE app.post_versions TO shoutory_definer;

GRANT UPDATE(kind) ON TABLE app.post_versions TO shoutory_definer;

GRANT SELECT ON TABLE app.posts TO shoutory_app;
GRANT SELECT ON TABLE app.posts TO shoutory_worker;
GRANT SELECT,INSERT,DELETE ON TABLE app.posts TO shoutory_definer;

GRANT UPDATE(origin) ON TABLE app.posts TO shoutory_definer;

GRANT UPDATE(status) ON TABLE app.posts TO shoutory_definer;

GRANT UPDATE(targets_total) ON TABLE app.posts TO shoutory_definer;

GRANT UPDATE(targets_published) ON TABLE app.posts TO shoutory_definer;

GRANT UPDATE(targets_published_not_live) ON TABLE app.posts TO shoutory_definer;

GRANT UPDATE(current_version_id) ON TABLE app.posts TO shoutory_definer;

GRANT UPDATE(published_at) ON TABLE app.posts TO shoutory_definer;

GRANT UPDATE(updated_at) ON TABLE app.posts TO shoutory_definer;

GRANT UPDATE(queue_id) ON TABLE app.posts TO shoutory_definer;

GRANT UPDATE(queue_slot_at) ON TABLE app.posts TO shoutory_definer;

GRANT UPDATE(recurrence_rule_id) ON TABLE app.posts TO shoutory_definer;

GRANT UPDATE(campaign_id) ON TABLE app.posts TO shoutory_definer;

GRANT UPDATE(deleted_at) ON TABLE app.posts TO shoutory_definer;



--
-- Name: COLUMN posts.approval_asked_by; Type: ACL; Schema: app; Owner: shoutory_owner
--

GRANT UPDATE(approval_asked_by) ON TABLE app.posts TO shoutory_definer;

GRANT SELECT ON TABLE app.queues TO shoutory_app;
GRANT SELECT ON TABLE app.queues TO shoutory_worker;
GRANT SELECT,INSERT,DELETE ON TABLE app.queues TO shoutory_definer;

GRANT SELECT(id) ON TABLE app.queues TO shoutory_worker;

GRANT SELECT(workspace_id) ON TABLE app.queues TO shoutory_worker;

GRANT UPDATE(name) ON TABLE app.queues TO shoutory_definer;
GRANT SELECT(name) ON TABLE app.queues TO shoutory_worker;

GRANT UPDATE(tz) ON TABLE app.queues TO shoutory_definer;
GRANT SELECT(tz) ON TABLE app.queues TO shoutory_worker;

GRANT UPDATE(paused_at) ON TABLE app.queues TO shoutory_definer;
GRANT SELECT(paused_at) ON TABLE app.queues TO shoutory_worker;

GRANT UPDATE(version) ON TABLE app.queues TO shoutory_definer;
GRANT SELECT(version) ON TABLE app.queues TO shoutory_worker;

GRANT SELECT(created_at) ON TABLE app.queues TO shoutory_worker;

GRANT UPDATE(updated_at) ON TABLE app.queues TO shoutory_definer;

GRANT SELECT ON TABLE app.campaigns TO shoutory_app;
GRANT SELECT ON TABLE app.campaigns TO shoutory_worker;
GRANT SELECT,INSERT,DELETE ON TABLE app.campaigns TO shoutory_definer;

GRANT SELECT(id) ON TABLE app.campaigns TO shoutory_worker;

GRANT SELECT(workspace_id) ON TABLE app.campaigns TO shoutory_worker;

GRANT UPDATE(name) ON TABLE app.campaigns TO shoutory_definer;
GRANT SELECT(name) ON TABLE app.campaigns TO shoutory_worker;

GRANT UPDATE(colour) ON TABLE app.campaigns TO shoutory_definer;

GRANT UPDATE(archived_at) ON TABLE app.campaigns TO shoutory_definer;
GRANT SELECT(archived_at) ON TABLE app.campaigns TO shoutory_worker;

GRANT UPDATE(version) ON TABLE app.campaigns TO shoutory_definer;

GRANT UPDATE(updated_at) ON TABLE app.campaigns TO shoutory_definer;

GRANT SELECT ON TABLE app.evergreen_items TO shoutory_app;
GRANT SELECT,INSERT,DELETE ON TABLE app.evergreen_items TO shoutory_definer;

GRANT UPDATE(source_version_id) ON TABLE app.evergreen_items TO shoutory_definer;

GRANT UPDATE(last_used_at) ON TABLE app.evergreen_items TO shoutory_definer;

GRANT UPDATE(uses) ON TABLE app.evergreen_items TO shoutory_definer;

GRANT SELECT ON TABLE app.evergreen_pools TO shoutory_app;
GRANT SELECT,INSERT,DELETE ON TABLE app.evergreen_pools TO shoutory_definer;

GRANT UPDATE(min_gap_days) ON TABLE app.evergreen_pools TO shoutory_definer;

GRANT UPDATE(created_by) ON TABLE app.evergreen_pools TO shoutory_definer;

GRANT UPDATE(version) ON TABLE app.evergreen_pools TO shoutory_definer;

GRANT UPDATE(last_fill_at) ON TABLE app.evergreen_pools TO shoutory_definer;

GRANT UPDATE(last_fill_status) ON TABLE app.evergreen_pools TO shoutory_definer;

GRANT UPDATE(updated_at) ON TABLE app.evergreen_pools TO shoutory_definer;

GRANT SELECT ON TABLE app.hashtag_groups TO shoutory_app;
GRANT SELECT,INSERT,DELETE ON TABLE app.hashtag_groups TO shoutory_definer;

GRANT UPDATE(name) ON TABLE app.hashtag_groups TO shoutory_definer;

GRANT UPDATE(tags) ON TABLE app.hashtag_groups TO shoutory_definer;

GRANT UPDATE(version) ON TABLE app.hashtag_groups TO shoutory_definer;

GRANT UPDATE(updated_at) ON TABLE app.hashtag_groups TO shoutory_definer;

GRANT SELECT ON TABLE app.idea_posts TO shoutory_app;
GRANT SELECT,INSERT,DELETE ON TABLE app.idea_posts TO shoutory_definer;

GRANT SELECT ON TABLE app.ideas TO shoutory_app;
GRANT SELECT,INSERT,DELETE ON TABLE app.ideas TO shoutory_definer;

GRANT UPDATE(title) ON TABLE app.ideas TO shoutory_definer;

GRANT UPDATE(body) ON TABLE app.ideas TO shoutory_definer;

GRANT UPDATE(status) ON TABLE app.ideas TO shoutory_definer;

GRANT UPDATE(version) ON TABLE app.ideas TO shoutory_definer;

GRANT UPDATE(updated_at) ON TABLE app.ideas TO shoutory_definer;

GRANT SELECT ON TABLE app.import_jobs TO shoutory_app;
GRANT SELECT,INSERT,DELETE ON TABLE app.import_jobs TO shoutory_definer;

GRANT UPDATE(state) ON TABLE app.import_jobs TO shoutory_definer;

GRANT UPDATE(total_rows) ON TABLE app.import_jobs TO shoutory_definer;

GRANT UPDATE(valid_rows) ON TABLE app.import_jobs TO shoutory_definer;

GRANT UPDATE(invalid_rows) ON TABLE app.import_jobs TO shoutory_definer;

GRANT UPDATE(imported_rows) ON TABLE app.import_jobs TO shoutory_definer;

GRANT UPDATE(failed_rows) ON TABLE app.import_jobs TO shoutory_definer;

GRANT UPDATE(updated_at) ON TABLE app.import_jobs TO shoutory_definer;

GRANT UPDATE(mode) ON TABLE app.import_jobs TO shoutory_definer;

GRANT UPDATE(fetch_until) ON TABLE app.import_jobs TO shoutory_definer;

GRANT UPDATE(validate_queued) ON TABLE app.import_jobs TO shoutory_definer;

GRANT SELECT ON TABLE app.import_media TO shoutory_app;
GRANT SELECT,INSERT,DELETE ON TABLE app.import_media TO shoutory_definer;

GRANT UPDATE(live_id) ON TABLE app.import_media TO shoutory_definer;

GRANT SELECT ON TABLE app.import_rows TO shoutory_app;
GRANT SELECT,INSERT,DELETE ON TABLE app.import_rows TO shoutory_definer;

GRANT UPDATE(raw) ON TABLE app.import_rows TO shoutory_definer;

GRANT UPDATE(errors) ON TABLE app.import_rows TO shoutory_definer;

GRANT UPDATE(post_id) ON TABLE app.import_rows TO shoutory_definer;

GRANT UPDATE(commit_error) ON TABLE app.import_rows TO shoutory_definer;

GRANT UPDATE(version) ON TABLE app.import_rows TO shoutory_definer;

GRANT UPDATE(media) ON TABLE app.import_rows TO shoutory_definer;

GRANT UPDATE(fetched) ON TABLE app.import_rows TO shoutory_definer;

GRANT UPDATE(slot_queue) ON TABLE app.import_rows TO shoutory_definer;

GRANT UPDATE(slot_at) ON TABLE app.import_rows TO shoutory_definer;

GRANT UPDATE(slot_reason) ON TABLE app.import_rows TO shoutory_definer;

GRANT SELECT,INSERT,DELETE ON TABLE app.link_shortener_configs TO shoutory_definer;

GRANT SELECT(id) ON TABLE app.link_shortener_configs TO shoutory_app;

GRANT SELECT(workspace_id) ON TABLE app.link_shortener_configs TO shoutory_app;

GRANT SELECT(kind) ON TABLE app.link_shortener_configs TO shoutory_app;

GRANT SELECT(endpoint) ON TABLE app.link_shortener_configs TO shoutory_app;
GRANT UPDATE(endpoint) ON TABLE app.link_shortener_configs TO shoutory_definer;

GRANT SELECT(url_field) ON TABLE app.link_shortener_configs TO shoutory_app;
GRANT UPDATE(url_field) ON TABLE app.link_shortener_configs TO shoutory_definer;

GRANT SELECT(auth_header) ON TABLE app.link_shortener_configs TO shoutory_app;
GRANT UPDATE(auth_header) ON TABLE app.link_shortener_configs TO shoutory_definer;

GRANT SELECT(response_path) ON TABLE app.link_shortener_configs TO shoutory_app;
GRANT UPDATE(response_path) ON TABLE app.link_shortener_configs TO shoutory_definer;

GRANT SELECT(generation) ON TABLE app.link_shortener_configs TO shoutory_app;
GRANT UPDATE(generation) ON TABLE app.link_shortener_configs TO shoutory_definer;

GRANT UPDATE(key_format_version) ON TABLE app.link_shortener_configs TO shoutory_definer;

GRANT UPDATE(key_key_id) ON TABLE app.link_shortener_configs TO shoutory_definer;

GRANT UPDATE(key_iv) ON TABLE app.link_shortener_configs TO shoutory_definer;

GRANT UPDATE(key_ciphertext) ON TABLE app.link_shortener_configs TO shoutory_definer;

GRANT UPDATE(key_auth_tag) ON TABLE app.link_shortener_configs TO shoutory_definer;

GRANT UPDATE(key_wrap_iv) ON TABLE app.link_shortener_configs TO shoutory_definer;

GRANT UPDATE(key_wrap_tag) ON TABLE app.link_shortener_configs TO shoutory_definer;

GRANT UPDATE(key_wrapped_dek) ON TABLE app.link_shortener_configs TO shoutory_definer;

GRANT SELECT(created_by) ON TABLE app.link_shortener_configs TO shoutory_app;

GRANT SELECT(created_at) ON TABLE app.link_shortener_configs TO shoutory_app;

GRANT SELECT(updated_at) ON TABLE app.link_shortener_configs TO shoutory_app;
GRANT UPDATE(updated_at) ON TABLE app.link_shortener_configs TO shoutory_definer;

GRANT SELECT ON TABLE app.post_media TO shoutory_app;
GRANT SELECT ON TABLE app.post_media TO shoutory_worker;
GRANT SELECT,INSERT,DELETE ON TABLE app.post_media TO shoutory_definer;

GRANT SELECT ON TABLE app.queue_channels TO shoutory_app;
GRANT SELECT ON TABLE app.queue_channels TO shoutory_worker;
GRANT SELECT,INSERT,DELETE ON TABLE app.queue_channels TO shoutory_definer;

GRANT SELECT(workspace_id) ON TABLE app.queue_channels TO shoutory_worker;

GRANT SELECT(queue_id) ON TABLE app.queue_channels TO shoutory_worker;

GRANT SELECT(channel_id) ON TABLE app.queue_channels TO shoutory_worker;

GRANT SELECT ON TABLE app.post_undo TO shoutory_app;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE app.post_undo TO shoutory_definer;

GRANT SELECT ON TABLE app.queue_slot_claims TO shoutory_app;
GRANT SELECT ON TABLE app.queue_slot_claims TO shoutory_worker;
GRANT SELECT,INSERT,DELETE ON TABLE app.queue_slot_claims TO shoutory_definer;
GRANT UPDATE(post_id) ON TABLE app.queue_slot_claims TO shoutory_definer;

GRANT SELECT(workspace_id) ON TABLE app.queue_slot_claims TO shoutory_worker;

GRANT SELECT(queue_id) ON TABLE app.queue_slot_claims TO shoutory_worker;

GRANT SELECT(slot_at) ON TABLE app.queue_slot_claims TO shoutory_worker;

GRANT SELECT ON TABLE app.queue_slots TO shoutory_app;
GRANT SELECT ON TABLE app.queue_slots TO shoutory_worker;
GRANT SELECT,INSERT,DELETE ON TABLE app.queue_slots TO shoutory_definer;

GRANT SELECT(workspace_id) ON TABLE app.queue_slots TO shoutory_worker;

GRANT SELECT(queue_id) ON TABLE app.queue_slots TO shoutory_worker;

GRANT SELECT(weekday) ON TABLE app.queue_slots TO shoutory_worker;

GRANT SELECT(local_time) ON TABLE app.queue_slots TO shoutory_worker;

GRANT SELECT ON TABLE app.recurrence_rules TO shoutory_app;
GRANT SELECT ON TABLE app.recurrence_rules TO shoutory_worker;
GRANT SELECT,INSERT,DELETE ON TABLE app.recurrence_rules TO shoutory_definer;

GRANT UPDATE(template_post_id) ON TABLE app.recurrence_rules TO shoutory_definer;

GRANT UPDATE(name) ON TABLE app.recurrence_rules TO shoutory_definer;

GRANT UPDATE(rule) ON TABLE app.recurrence_rules TO shoutory_definer;

GRANT UPDATE(local_time) ON TABLE app.recurrence_rules TO shoutory_definer;

GRANT UPDATE(tz) ON TABLE app.recurrence_rules TO shoutory_definer;

GRANT UPDATE(starts_on) ON TABLE app.recurrence_rules TO shoutory_definer;

GRANT UPDATE(active) ON TABLE app.recurrence_rules TO shoutory_definer;

GRANT UPDATE(pause_reason) ON TABLE app.recurrence_rules TO shoutory_definer;

GRANT UPDATE(created_by) ON TABLE app.recurrence_rules TO shoutory_definer;

GRANT UPDATE(last_expanded_local) ON TABLE app.recurrence_rules TO shoutory_definer;

GRANT UPDATE(version) ON TABLE app.recurrence_rules TO shoutory_definer;

GRANT UPDATE(updated_at) ON TABLE app.recurrence_rules TO shoutory_definer;

GRANT UPDATE(next_due) ON TABLE app.recurrence_rules TO shoutory_definer;

GRANT SELECT ON TABLE app.rss_feed_channels TO shoutory_app;
GRANT SELECT ON TABLE app.rss_feed_channels TO shoutory_worker;
GRANT SELECT,INSERT,DELETE ON TABLE app.rss_feed_channels TO shoutory_definer;

GRANT SELECT ON TABLE app.rss_feeds TO shoutory_worker;
GRANT SELECT,INSERT,DELETE ON TABLE app.rss_feeds TO shoutory_definer;

GRANT SELECT(id) ON TABLE app.rss_feeds TO shoutory_app;

GRANT SELECT(workspace_id) ON TABLE app.rss_feeds TO shoutory_app;

GRANT SELECT(url) ON TABLE app.rss_feeds TO shoutory_app;

GRANT SELECT(mode) ON TABLE app.rss_feeds TO shoutory_app;

GRANT SELECT(interval_minutes) ON TABLE app.rss_feeds TO shoutory_app;

GRANT UPDATE(etag) ON TABLE app.rss_feeds TO shoutory_definer;
GRANT SELECT(etag) ON TABLE app.rss_feeds TO shoutory_app;

GRANT UPDATE(last_modified) ON TABLE app.rss_feeds TO shoutory_definer;
GRANT SELECT(last_modified) ON TABLE app.rss_feeds TO shoutory_app;

GRANT UPDATE(failures) ON TABLE app.rss_feeds TO shoutory_definer;
GRANT SELECT(failures) ON TABLE app.rss_feeds TO shoutory_app;

GRANT UPDATE(next_fetch_at) ON TABLE app.rss_feeds TO shoutory_definer;
GRANT SELECT(next_fetch_at) ON TABLE app.rss_feeds TO shoutory_app;

GRANT UPDATE(claimed_until) ON TABLE app.rss_feeds TO shoutory_definer;
GRANT SELECT(claimed_until) ON TABLE app.rss_feeds TO shoutory_app;

GRANT UPDATE(claim_token) ON TABLE app.rss_feeds TO shoutory_definer;

GRANT UPDATE(last_fetched_at) ON TABLE app.rss_feeds TO shoutory_definer;
GRANT SELECT(last_fetched_at) ON TABLE app.rss_feeds TO shoutory_app;

GRANT UPDATE(last_status) ON TABLE app.rss_feeds TO shoutory_definer;
GRANT SELECT(last_status) ON TABLE app.rss_feeds TO shoutory_app;

GRANT UPDATE(last_counts) ON TABLE app.rss_feeds TO shoutory_definer;
GRANT SELECT(last_counts) ON TABLE app.rss_feeds TO shoutory_app;

GRANT UPDATE(active) ON TABLE app.rss_feeds TO shoutory_definer;
GRANT SELECT(active) ON TABLE app.rss_feeds TO shoutory_app;

GRANT UPDATE(pause_reason) ON TABLE app.rss_feeds TO shoutory_definer;
GRANT SELECT(pause_reason) ON TABLE app.rss_feeds TO shoutory_app;

GRANT UPDATE(notice_streak) ON TABLE app.rss_feeds TO shoutory_definer;
GRANT SELECT(notice_streak) ON TABLE app.rss_feeds TO shoutory_app;

GRANT SELECT(created_by) ON TABLE app.rss_feeds TO shoutory_app;
GRANT UPDATE(created_by) ON TABLE app.rss_feeds TO shoutory_definer;

GRANT UPDATE(version) ON TABLE app.rss_feeds TO shoutory_definer;
GRANT SELECT(version) ON TABLE app.rss_feeds TO shoutory_app;

GRANT SELECT(created_at) ON TABLE app.rss_feeds TO shoutory_app;

GRANT UPDATE(updated_at) ON TABLE app.rss_feeds TO shoutory_definer;
GRANT SELECT(updated_at) ON TABLE app.rss_feeds TO shoutory_app;

GRANT UPDATE(queue_id) ON TABLE app.rss_feeds TO shoutory_definer;
GRANT SELECT(queue_id) ON TABLE app.rss_feeds TO shoutory_app;

GRANT UPDATE(daily_cap) ON TABLE app.rss_feeds TO shoutory_definer;
GRANT SELECT(daily_cap) ON TABLE app.rss_feeds TO shoutory_app;
GRANT UPDATE(add_signature) ON TABLE app.rss_feeds TO shoutory_definer;
GRANT SELECT(add_signature) ON TABLE app.rss_feeds TO shoutory_app;

GRANT SELECT ON TABLE app.rss_items TO shoutory_app;
GRANT SELECT ON TABLE app.rss_items TO shoutory_worker;
GRANT SELECT,INSERT,DELETE ON TABLE app.rss_items TO shoutory_definer;

GRANT UPDATE(last_seen_at) ON TABLE app.rss_items TO shoutory_definer;

GRANT SELECT ON TABLE app.short_links TO shoutory_app;
GRANT SELECT,INSERT,DELETE ON TABLE app.short_links TO shoutory_definer;

GRANT SELECT ON TABLE app.snippets TO shoutory_app;
GRANT SELECT,INSERT,DELETE ON TABLE app.snippets TO shoutory_definer;

GRANT UPDATE(name) ON TABLE app.snippets TO shoutory_definer;

GRANT UPDATE(body) ON TABLE app.snippets TO shoutory_definer;

GRANT UPDATE(version) ON TABLE app.snippets TO shoutory_definer;

GRANT UPDATE(updated_at) ON TABLE app.snippets TO shoutory_definer;

GRANT SELECT ON TABLE app.templates TO shoutory_app;
GRANT SELECT,INSERT,DELETE ON TABLE app.templates TO shoutory_definer;

GRANT UPDATE(name) ON TABLE app.templates TO shoutory_definer;

GRANT UPDATE(snapshot) ON TABLE app.templates TO shoutory_definer;

GRANT UPDATE(version) ON TABLE app.templates TO shoutory_definer;

GRANT UPDATE(updated_at) ON TABLE app.templates TO shoutory_definer;

GRANT SELECT ON TABLE app.utm_presets TO shoutory_app;
GRANT SELECT,INSERT,DELETE ON TABLE app.utm_presets TO shoutory_definer;

GRANT UPDATE(name) ON TABLE app.utm_presets TO shoutory_definer;

GRANT UPDATE(source) ON TABLE app.utm_presets TO shoutory_definer;

GRANT UPDATE(medium) ON TABLE app.utm_presets TO shoutory_definer;

GRANT UPDATE(campaign) ON TABLE app.utm_presets TO shoutory_definer;

GRANT UPDATE(content) ON TABLE app.utm_presets TO shoutory_definer;

GRANT UPDATE(term) ON TABLE app.utm_presets TO shoutory_definer;

GRANT UPDATE(updated_at) ON TABLE app.utm_presets TO shoutory_definer;

GRANT SELECT,INSERT,UPDATE ON TABLE app.zone_rule_state TO shoutory_definer;
