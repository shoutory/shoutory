-- Deleting a queue and deleting a recurring rule, and the lock order they need. The queue row is locked before any post
-- by everything that places a post in it (a delete holds it FOR UPDATE, a placement FOR SHARE), so a delete and a
-- placement of one queue never wait for each other in a cycle.

GRANT DELETE ON app.queues, app.recurrence_rules TO shoutory_definer;
GRANT UPDATE (recurrence_rule_id) ON app.posts TO shoutory_definer;

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['workspaces', 'workspace_members', 'organization_members', 'roles'] LOOP
    CALL app.grant_purposes(t, 'SELECT', ARRAY['queue_delete', 'recurrence_delete']);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['queues', 'posts', 'evergreen_pools'] LOOP
    CALL app.grant_purposes(t, 'SELECT', ARRAY['queue_delete']);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['queues', 'posts'] LOOP
    CALL app.grant_purposes(t, 'UPDATE', ARRAY['queue_delete']);
  END LOOP;
  CALL app.grant_purposes('queues', 'DELETE', ARRAY['queue_delete']);

  FOREACH t IN ARRAY ARRAY['recurrence_rules', 'posts', 'post_variants', 'post_versions', 'post_media',
      'operations'] LOOP
    CALL app.grant_purposes(t, 'SELECT', ARRAY['recurrence_delete']);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['recurrence_rules', 'posts', 'post_variants'] LOOP
    CALL app.grant_purposes(t, 'UPDATE', ARRAY['recurrence_delete']);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['recurrence_rules', 'posts', 'post_versions', 'post_variants', 'post_media'] LOOP
    CALL app.grant_purposes(t, 'DELETE', ARRAY['recurrence_delete']);
  END LOOP;

  -- A row lock of any strength passes the update policy, so a placement and a pool save that share-lock the queue need it.
  CALL app.grant_purposes('queues', 'UPDATE', ARRAY['allocate_queue_slot', 'evergreen_pool_save']);
END
$$;

SET ROLE shoutory_definer;

-- Deletes a queue. Every post it placed, whatever its state, stays as an ordinary post with its queue columns cleared; the
-- slots, channels and claims go with the queue. A queue that holds an evergreen pool is refused: the pool is deleted
-- first. A lock that cannot be taken within two seconds, or a deadlock, answers busy and leaves nothing half done.
CREATE FUNCTION app.queue_delete(workspace_id uuid, queue_id uuid, expected_version integer)
RETURNS TABLE (name text, unlinked integer)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
SET lock_timeout = '2s'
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

-- Deletes a rule. The occurrences nothing has touched go with it; every other post of the rule stays as an ordinary
-- post with its rule cleared. The occurrences are locked first and waited for, so one that cannot be locked within two
-- seconds answers busy instead of being kept by mistake. The template stays a draft.
CREATE FUNCTION app.recurrence_delete(
  workspace_id uuid, rule_id uuid, expected_version integer, margin_seconds integer)
RETURNS TABLE (name text, removed integer, kept integer)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
SET lock_timeout = '2s'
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
          AND p.status = 'scheduled' AND p.deleted_at IS NULL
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

-- The same function as before with one change: the queue row is share-locked before the post is locked.
CREATE OR REPLACE FUNCTION app.allocate_queue_slot(
  workspace_id uuid, queue_id uuid, post_id uuid, mode text, candidates timestamptz[], lead_seconds integer,
  expected_version uuid, variant_ids uuid[] DEFAULT NULL, local_due timestamp DEFAULT NULL, due_tz text DEFAULT NULL,
  due_disambiguation text DEFAULT NULL)
RETURNS TABLE (slot_at timestamptz, picked uuid[])
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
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
  candidate timestamptz;
  inserted integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'allocate_queue_slot', true);
  PERFORM app.media_caller(allocate_queue_slot.workspace_id, 3, false);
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
          AND NOT (v.schedule_state = 'scheduled' AND v.due_at = held_slot);
      IF cardinality(moving) > 0 THEN
        PERFORM app.post_schedule(allocate_queue_slot.workspace_id, allocate_queue_slot.post_id, moving,
          (held_slot AT TIME ZONE zone)::timestamp, zone, held_slot, false, allocate_queue_slot.expected_version, NULL);
      END IF;
      slot_at := held_slot;
      SELECT coalesce(array_agg(v.id ORDER BY v.id), '{}') INTO picked FROM app.post_variants AS v
        WHERE v.workspace_id = allocate_queue_slot.workspace_id AND v.post_id = allocate_queue_slot.post_id
          AND (allocate_queue_slot.variant_ids IS NULL OR v.id = ANY (allocate_queue_slot.variant_ids));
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
    FOREACH candidate IN ARRAY allocate_queue_slot.candidates LOOP
      CONTINUE WHEN candidate <= moment + make_interval(secs => allocate_queue_slot.lead_seconds);
      INSERT INTO app.queue_slot_claims (workspace_id, queue_id, slot_at, post_id)
        VALUES (allocate_queue_slot.workspace_id, allocate_queue_slot.queue_id, candidate, allocate_queue_slot.post_id)
        ON CONFLICT ON CONSTRAINT queue_slot_claims_pkey DO NOTHING;
      GET DIAGNOSTICS inserted = ROW_COUNT;
      IF inserted = 1 THEN
        chosen := candidate;
        EXIT;
      END IF;
    END LOOP;
    IF chosen IS NULL THEN
      RAISE EXCEPTION 'queue: no_free_slot' USING ERRCODE = 'SH422';
    END IF;
  END IF;
  IF allocate_queue_slot.mode = 'slot' THEN
    UPDATE app.posts AS p SET queue_id = allocate_queue_slot.queue_id, queue_slot_at = chosen
      WHERE p.workspace_id = allocate_queue_slot.workspace_id AND p.id = allocate_queue_slot.post_id;
    picked := app.post_schedule(allocate_queue_slot.workspace_id, allocate_queue_slot.post_id,
      allocate_queue_slot.variant_ids, (chosen AT TIME ZONE zone)::timestamp, zone, chosen, false,
      allocate_queue_slot.expected_version, NULL);
  ELSE
    picked := app.post_schedule(allocate_queue_slot.workspace_id, allocate_queue_slot.post_id,
      allocate_queue_slot.variant_ids, allocate_queue_slot.local_due, allocate_queue_slot.due_tz,
      allocate_queue_slot.candidates[1], false, allocate_queue_slot.expected_version,
      allocate_queue_slot.due_disambiguation);
    UPDATE app.posts AS p SET queue_id = allocate_queue_slot.queue_id, queue_slot_at = NULL
      WHERE p.workspace_id = allocate_queue_slot.workspace_id AND p.id = allocate_queue_slot.post_id;
  END IF;
  slot_at := chosen;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN NEXT;
END
$$;

-- The same function as before with one change: a new pool share-locks its queue, after the workspace row, so the queue
-- cannot be deleted between the check and the insert.
CREATE OR REPLACE FUNCTION app.evergreen_pool_save(
  workspace_id uuid, target_pool uuid, queue_id uuid, min_gap_days integer, expected_version integer)
RETURNS TABLE (pool_id uuid, version integer)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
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

REVOKE ALL ON FUNCTION app.queue_delete(uuid, uuid, integer), app.recurrence_delete(uuid, uuid, integer, integer)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.queue_delete(uuid, uuid, integer), app.recurrence_delete(uuid, uuid, integer, integer)
  TO shoutory_app;
RESET ROLE;
