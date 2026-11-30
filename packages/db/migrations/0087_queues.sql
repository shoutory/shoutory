-- A queue is weekly slots in one zone for a set of channels. A post added to a queue holds one claim row, whose key is the
-- queue and the slot, so no slot is given twice; the unique key on the post keeps a post to one slot per queue. Every
-- queue table is written only through the queue definers: no runtime role holds a write privilege on one.

CREATE TABLE app.queues (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  tz text NOT NULL CHECK (char_length(tz) BETWEEN 1 AND 64),
  paused_at timestamptz,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT queues_workspace_id_key UNIQUE (workspace_id, id)
);
SELECT app.apply_rls_template('app.queues'::regclass, 'W');

CREATE TABLE app.queue_channels (
  workspace_id uuid NOT NULL,
  queue_id uuid NOT NULL,
  channel_id uuid NOT NULL,
  PRIMARY KEY (workspace_id, queue_id, channel_id),
  FOREIGN KEY (workspace_id, queue_id) REFERENCES app.queues (workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, channel_id) REFERENCES app.channels (workspace_id, id) ON DELETE CASCADE
);
-- shoutory:accepted-lock new empty table in this file
CREATE INDEX queue_channels_channel_idx ON app.queue_channels (workspace_id, channel_id);
SELECT app.apply_rls_template('app.queue_channels'::regclass, 'W');

CREATE TABLE app.queue_slots (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  workspace_id uuid NOT NULL,
  queue_id uuid NOT NULL,
  weekday smallint NOT NULL CHECK (weekday BETWEEN 1 AND 7),
  local_time time NOT NULL CHECK (extract(second FROM local_time) = 0),
  CONSTRAINT queue_slots_slot_key UNIQUE (workspace_id, queue_id, weekday, local_time),
  FOREIGN KEY (workspace_id, queue_id) REFERENCES app.queues (workspace_id, id) ON DELETE CASCADE
);
SELECT app.apply_rls_template('app.queue_slots'::regclass, 'W');

CREATE TABLE app.queue_slot_claims (
  workspace_id uuid NOT NULL,
  queue_id uuid NOT NULL,
  slot_at timestamptz NOT NULL,
  post_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (workspace_id, queue_id, slot_at),
  CONSTRAINT queue_slot_claims_post_key UNIQUE (workspace_id, queue_id, post_id),
  FOREIGN KEY (workspace_id, queue_id) REFERENCES app.queues (workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, post_id) REFERENCES app.posts (workspace_id, id) ON DELETE CASCADE
);
-- shoutory:accepted-lock new empty table in this file
CREATE INDEX queue_slot_claims_post_idx ON app.queue_slot_claims (workspace_id, post_id);
SELECT app.apply_rls_template('app.queue_slot_claims'::regclass, 'W');

-- The queue a post is in, and the slot it holds there (none for a post added at a date of its own). Both constraints are
-- added unvalidated; the table is populated.
ALTER TABLE app.posts ADD COLUMN queue_id uuid;
ALTER TABLE app.posts ADD COLUMN queue_slot_at timestamptz;
ALTER TABLE app.posts ADD CONSTRAINT posts_queue_fkey
  FOREIGN KEY (workspace_id, queue_id) REFERENCES app.queues (workspace_id, id) NOT VALID;
ALTER TABLE app.posts ADD CONSTRAINT posts_queue_slot_check
  CHECK (queue_slot_at IS NULL OR queue_id IS NOT NULL) NOT VALID;

GRANT SELECT ON app.queues, app.queue_channels, app.queue_slots, app.queue_slot_claims
  TO shoutory_app, shoutory_worker;
GRANT SELECT, INSERT ON app.queues TO shoutory_definer;
GRANT UPDATE (name, tz, paused_at, version, updated_at) ON app.queues TO shoutory_definer;
GRANT SELECT, INSERT, DELETE ON app.queue_channels, app.queue_slots, app.queue_slot_claims TO shoutory_definer;
GRANT UPDATE (queue_id, queue_slot_at) ON app.posts TO shoutory_definer;

-- The principal check reads the tenancy tables under the purpose of the definer that calls it.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['workspaces', 'workspace_members', 'organization_members', 'roles'] LOOP
    CALL app.grant_purposes(t, 'SELECT', ARRAY['queue_save']);
  END LOOP;
END
$$;
-- The workspace row lock that serialises the queue count passes the lock policy and refuses every real update.
CALL app.grant_purposes('workspaces', 'UPDATE', ARRAY['queue_save']);
CALL app.grant_purposes('channels', 'SELECT', ARRAY['queue_save']);
CALL app.grant_purposes('queues', 'SELECT', ARRAY['queue_save']);
CALL app.grant_purposes('queues', 'INSERT', ARRAY['queue_save']);
CALL app.grant_purposes('queues', 'UPDATE', ARRAY['queue_save']);
CALL app.grant_purposes('queue_slots', 'SELECT', ARRAY['queue_save']);
CALL app.grant_purposes('queue_slots', 'INSERT', ARRAY['queue_save']);
CALL app.grant_purposes('queue_slots', 'DELETE', ARRAY['queue_save']);
CALL app.grant_purposes('queue_channels', 'SELECT', ARRAY['queue_save']);
CALL app.grant_purposes('queue_channels', 'INSERT', ARRAY['queue_save']);
CALL app.grant_purposes('queue_channels', 'DELETE', ARRAY['queue_save']);

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['workspaces', 'workspace_members', 'organization_members', 'roles'] LOOP
    CALL app.grant_purposes(t, 'SELECT', ARRAY['allocate_queue_slot']);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['posts', 'post_variants', 'channels', 'queues', 'queue_channels'] LOOP
    CALL app.grant_purposes(t, 'SELECT', ARRAY['allocate_queue_slot']);
  END LOOP;
END
$$;
CALL app.grant_purposes('posts', 'UPDATE', ARRAY['allocate_queue_slot']);
CALL app.grant_purposes('queue_slot_claims', 'SELECT', ARRAY['allocate_queue_slot']);
CALL app.grant_purposes('queue_slot_claims', 'INSERT', ARRAY['allocate_queue_slot']);
CALL app.grant_purposes('queue_slot_claims', 'DELETE', ARRAY['allocate_queue_slot']);
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['workspaces', 'workspace_members', 'organization_members', 'roles'] LOOP
    CALL app.grant_purposes(t, 'SELECT', ARRAY['pause_queue', 'resume_queue']);
  END LOOP;
END
$$;
CALL app.grant_purposes('queues', 'SELECT', ARRAY['pause_queue', 'resume_queue', 'admit_due_targets']);
CALL app.grant_purposes('queues', 'UPDATE', ARRAY['pause_queue', 'resume_queue']);
-- The release runs inside the schedule and unschedule definers, under their purposes.
CALL app.grant_purposes('queue_slot_claims', 'SELECT', ARRAY['post_schedule', 'post_unschedule']);
CALL app.grant_purposes('queue_slot_claims', 'DELETE', ARRAY['post_schedule', 'post_unschedule']);

SET ROLE shoutory_definer;

-- Writes a queue with its slots and channels in one replace. A new queue has no id and no expected version; a saved one
-- names the version it was read at, and a stale one is refused.
CREATE FUNCTION app.queue_save(
  workspace_id uuid, target_queue uuid, name text, tz text, expected_version integer, slots jsonb, channel_ids uuid[])
RETURNS TABLE (queue_id uuid, version integer)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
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
    RAISE EXCEPTION 'queue: a slot or a channel is not valid for this workspace' USING ERRCODE = '22023';
  END IF;
  IF queue_save.target_queue IS NULL THEN
    IF queue_save.expected_version IS NOT NULL THEN
      RAISE EXCEPTION 'queue: a new queue has no version' USING ERRCODE = '22023';
    END IF;
    PERFORM 1 FROM app.workspaces AS w WHERE w.id = queue_save.workspace_id FOR NO KEY UPDATE;
    IF (SELECT count(*) FROM app.queues AS q WHERE q.workspace_id = queue_save.workspace_id) >= 50 THEN
      RAISE EXCEPTION 'queue: at most 50 queues per workspace' USING ERRCODE = '53400';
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
$$;

-- Adds a post to a queue, in one of two modes. In `slot` mode the post takes the first candidate no other post holds: the
-- claim row is inserted with its key as the only judge, so two callers for one slot get one winner and the other moves on
-- to its next candidate. In `date` mode the post keeps the date the member picked, with the zone and fold choice the
-- caller resolved, and holds no slot. The caller computes the candidates from the queue's slots, and a candidate is not
-- checked against the slots here: a member may schedule any date, so a forged instant gains nothing.
CREATE FUNCTION app.allocate_queue_slot(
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
  PERFORM 1 FROM app.posts AS p
    WHERE p.workspace_id = allocate_queue_slot.workspace_id AND p.id = allocate_queue_slot.post_id AND p.deleted_at IS NULL
    FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'queue: refused' USING ERRCODE = '42501';
  END IF;
  SELECT q.tz INTO zone FROM app.queues AS q
    WHERE q.workspace_id = allocate_queue_slot.workspace_id AND q.id = allocate_queue_slot.queue_id;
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

-- Frees the claim of a post when none of its other variants is still scheduled at the slot, and takes the post out of
-- the queue with it. Called with the post already locked, by the schedule and unschedule definers only.
CREATE FUNCTION app.release_queue_slot(workspace_id uuid, post_id uuid, picked uuid[])
RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  held_queue uuid;
  held_slot timestamptz;
BEGIN
  SELECT p.queue_id, p.queue_slot_at INTO held_queue, held_slot FROM app.posts AS p
    WHERE p.workspace_id = release_queue_slot.workspace_id AND p.id = release_queue_slot.post_id;
  IF held_queue IS NULL OR EXISTS (SELECT 1 FROM app.post_variants AS v
      WHERE v.workspace_id = release_queue_slot.workspace_id AND v.post_id = release_queue_slot.post_id
        AND NOT (v.id = ANY (release_queue_slot.picked)) AND v.schedule_state = 'scheduled'
        AND (held_slot IS NULL OR v.due_at = held_slot)) THEN
    RETURN;
  END IF;
  DELETE FROM app.queue_slot_claims AS c
    WHERE c.workspace_id = release_queue_slot.workspace_id AND c.post_id = release_queue_slot.post_id;
  UPDATE app.posts AS p SET queue_id = NULL, queue_slot_at = NULL
    WHERE p.workspace_id = release_queue_slot.workspace_id AND p.id = release_queue_slot.post_id;
END
$$;

CREATE OR REPLACE FUNCTION app.post_schedule(
  workspace_id uuid, post_id uuid, variant_ids uuid[], local_due timestamp, due_tz text, due_at timestamptz,
  publish_now boolean, expected_version uuid, due_disambiguation text)
RETURNS uuid[]
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  current_version uuid;
  post_status text;
  held_queue uuid;
  held_slot timestamptz;
  picked uuid[];
  r record;
BEGIN
  PERFORM set_config('app.job_purpose', 'post_schedule', true);
  PERFORM app.media_caller(post_schedule.workspace_id, 3, false);
  IF post_schedule.due_disambiguation IS NOT NULL AND post_schedule.due_disambiguation NOT IN ('earlier', 'later') THEN
    RAISE EXCEPTION 'post: refused' USING ERRCODE = '22023';
  END IF;
  SELECT p.current_version_id, p.status, p.queue_id, p.queue_slot_at
    INTO current_version, post_status, held_queue, held_slot FROM app.posts AS p
    WHERE p.workspace_id = post_schedule.workspace_id AND p.id = post_schedule.post_id AND p.deleted_at IS NULL
    FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'post: refused' USING ERRCODE = '42501';
  END IF;
  IF post_status = 'archived' THEN
    RAISE EXCEPTION 'post: post_archived' USING ERRCODE = 'SH409';
  END IF;
  IF current_version IS DISTINCT FROM post_schedule.expected_version THEN
    RAISE EXCEPTION 'post: version_changed' USING ERRCODE = 'SH409';
  END IF;
  IF NOT coalesce(post_schedule.publish_now, false) AND post_schedule.due_at <= clock_timestamp() THEN
    RAISE EXCEPTION 'post: in_the_past' USING ERRCODE = 'SH422';
  END IF;
  SELECT coalesce(array_agg(v.id ORDER BY v.id), '{}') INTO picked FROM app.post_variants AS v
    WHERE v.workspace_id = post_schedule.workspace_id AND v.post_id = post_schedule.post_id
      AND (post_schedule.variant_ids IS NULL OR v.id = ANY (post_schedule.variant_ids));
  IF cardinality(picked) = 0 OR (post_schedule.variant_ids IS NOT NULL
      AND cardinality(picked) <> (SELECT count(DISTINCT x) FROM unnest(post_schedule.variant_ids) AS x)) THEN
    RAISE EXCEPTION 'post: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM app.post_variants AS v WHERE v.workspace_id = post_schedule.workspace_id AND v.id = ANY (picked)
    ORDER BY v.id FOR NO KEY UPDATE;
  FOR r IN
    SELECT v.id, v.schedule_state, v.published_at, c.connection_state,
        EXISTS (SELECT 1 FROM app.operations AS o WHERE o.workspace_id = v.workspace_id AND o.variant_id = v.id
          AND o.state NOT IN ('published', 'failed', 'cancelled', 'missed', 'superseded_after_unknown_outcome')) AS busy
      FROM app.post_variants AS v
      JOIN app.channels AS c ON c.workspace_id = v.workspace_id AND c.id = v.channel_id
      WHERE v.workspace_id = post_schedule.workspace_id AND v.id = ANY (picked) ORDER BY v.id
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
    WHERE f.workspace_id = post_schedule.workspace_id AND f.id = current_version AND f.kind IN ('autosave', 'save');
  UPDATE app.post_variants AS v SET schedule_state = 'scheduled', frozen_version_id = current_version,
      local_due = post_schedule.local_due, due_tz = post_schedule.due_tz, due_at = post_schedule.due_at,
      due_disambiguation = post_schedule.due_disambiguation,
      publish_now = coalesce(post_schedule.publish_now, false), admit_skip_until = NULL, updated_at = clock_timestamp()
    WHERE v.workspace_id = post_schedule.workspace_id AND v.id = ANY (picked);
  IF held_queue IS NOT NULL AND post_schedule.due_at IS DISTINCT FROM held_slot THEN
    PERFORM app.release_queue_slot(post_schedule.workspace_id, post_schedule.post_id, picked);
  END IF;
  UPDATE app.posts AS p SET status = 'scheduled', updated_at = clock_timestamp()
    WHERE p.workspace_id = post_schedule.workspace_id AND p.id = post_schedule.post_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN picked;
END
$$;

CREATE OR REPLACE FUNCTION app.post_unschedule(workspace_id uuid, post_id uuid, variant_ids uuid[])
RETURNS uuid[]
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  picked uuid[];
  r record;
BEGIN
  PERFORM set_config('app.job_purpose', 'post_unschedule', true);
  PERFORM app.media_caller(post_unschedule.workspace_id, 3, false);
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
  FOR r IN
    SELECT v.id, v.schedule_state FROM app.post_variants AS v
      WHERE v.workspace_id = post_unschedule.workspace_id AND v.id = ANY (picked) ORDER BY v.id
  LOOP
    IF r.schedule_state <> 'scheduled' THEN
      RAISE EXCEPTION 'post: post_in_flight' USING ERRCODE = 'SH409';
    END IF;
  END LOOP;
  UPDATE app.post_variants AS v SET schedule_state = 'draft', publish_now = false, frozen_version_id = NULL,
      local_due = NULL, due_tz = NULL, due_at = NULL, due_disambiguation = NULL, updated_at = clock_timestamp()
    WHERE v.workspace_id = post_unschedule.workspace_id AND v.id = ANY (picked);
  PERFORM app.release_queue_slot(post_unschedule.workspace_id, post_unschedule.post_id, picked);
  FOR r IN SELECT x AS id FROM unnest(picked) AS x ORDER BY x LOOP
    PERFORM app.ledger_rollup(post_unschedule.workspace_id, r.id, NULL);
  END LOOP;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN picked;
END
$$;

-- Pause holds the first admission of the posts in the queue and resume lets it through; neither locks a post or a
-- variant. Both answer the version of the queue, which moves only when the state does.
CREATE FUNCTION app.pause_queue(workspace_id uuid, queue_id uuid)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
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

CREATE FUNCTION app.resume_queue(workspace_id uuid, queue_id uuid)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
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

-- Admission as it was, with one more condition on the first loop: a post in a paused queue is not admitted. The loop of
-- follow-up parts is untouched, so a thread that started is never stranded by a pause.
CREATE OR REPLACE FUNCTION app.admit_due_targets(p_limit integer, p_providers jsonb)
RETURNS TABLE (operation_id uuid, workspace_id uuid, queue text, state text, variant_id uuid, reason text,
  wake_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  r record;
  st text;
  tolerance interval;
  secs integer;
  new_op uuid;
  cname text;
  added boolean;
  late boolean;
  first_done boolean;
  why text;
  chain_root uuid;
BEGIN
  PERFORM app.ledger_caller();
  PERFORM set_config('app.job_purpose', 'admit_due_targets', true);
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 500 OR jsonb_typeof(p_providers) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'admit_due_targets: the limit is 1 to 500 and the providers an object' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_each(p_providers) AS e (provider, facts)
      WHERE NOT coalesce(jsonb_typeof(e.facts -> 'lease_seconds' -> 'publish') = 'number'
        AND (e.facts -> 'lease_seconds' ->> 'publish') ~ '^[1-9][0-9]{0,8}$', false)
        OR (jsonb_exists(e.facts -> 'lease_seconds', 'delete')
          AND NOT coalesce(jsonb_typeof(e.facts -> 'lease_seconds' -> 'delete') = 'number'
            AND (e.facts -> 'lease_seconds' ->> 'delete') ~ '^[1-9][0-9]{0,8}$', false))) THEN
    RAISE EXCEPTION 'admit_due_targets: the lease of every provider is a positive whole number of seconds'
      USING ERRCODE = '22023';
  END IF;
  FOR r IN
    SELECT v.id AS vid, v.workspace_id AS ws, v.channel_id, v.due_at, v.frozen_version_id, c.provider_id,
        p.author_id, p.id AS post_id
      FROM app.workspaces AS w
      JOIN app.post_variants AS v ON v.workspace_id = w.id
      JOIN app.posts AS p ON p.workspace_id = v.workspace_id AND p.id = v.post_id
      JOIN app.channels AS c ON c.workspace_id = v.workspace_id AND c.id = v.channel_id
      WHERE w.archived_at IS NULL
        AND v.schedule_state = 'scheduled' AND v.due_at IS NOT NULL AND p.deleted_at IS NULL AND p.status <> 'archived'
        AND NOT EXISTS (SELECT 1 FROM app.queues AS q WHERE q.workspace_id = p.workspace_id AND q.id = p.queue_id
          AND q.paused_at IS NOT NULL)
        AND (v.admit_skip_until IS NULL OR v.admit_skip_until <= clock_timestamp())
        AND jsonb_exists(p_providers, c.provider_id)
        AND v.due_at <= clock_timestamp() + make_interval(secs => (p_providers -> c.provider_id ->> 'margin_seconds')::float8)
        AND (clock_timestamp() > v.due_at + w.lateness_tolerance
          OR NOT app.media_held(v.workspace_id, v.frozen_version_id))
      ORDER BY v.due_at, v.id LIMIT p_limit FOR UPDATE OF v SKIP LOCKED
  LOOP
    added := false;
    why := NULL;
    BEGIN
      first_done := EXISTS (SELECT 1 FROM app.operations AS o WHERE o.workspace_id = r.ws AND o.variant_id = r.vid
          AND o.kind = 'publish' AND o.part_index = 0 AND o.state = 'published');
      IF first_done THEN
        PERFORM 1 FROM app.posts AS p WHERE p.workspace_id = r.ws AND p.id = r.post_id FOR NO KEY UPDATE SKIP LOCKED;
        IF NOT FOUND THEN
          CONTINUE;
        END IF;
        UPDATE app.post_variants AS v SET schedule_state = 'settled', updated_at = clock_timestamp()
          WHERE v.workspace_id = r.ws AND v.id = r.vid;
        PERFORM app.ledger_rollup(r.ws, r.vid, NULL);
        CONTINUE;
      END IF;
      SELECT w.lateness_tolerance INTO tolerance FROM app.workspaces AS w WHERE w.id = r.ws;
      late := clock_timestamp() > r.due_at + tolerance;
      IF late THEN
        PERFORM 1 FROM app.posts AS p WHERE p.workspace_id = r.ws AND p.id = r.post_id FOR NO KEY UPDATE SKIP LOCKED;
        IF NOT FOUND THEN
          CONTINUE;
        END IF;
      END IF;
      secs := (p_providers -> r.provider_id -> 'lease_seconds' ->> 'publish')::integer;
      SELECT f.new_operation, f.new_state INTO new_op, st FROM app.ledger_admit_target(r.ws, r.vid, r.channel_id,
        r.provider_id, 'publish', 0, NULL, r.due_at, late, r.author_id, secs, r.frozen_version_id,
        'admit-' || uuidv7()::text, true, true, NULL, NULL, NULL) AS f;
      IF st <> 'missed' THEN
        UPDATE app.post_variants AS v SET schedule_state = CASE WHEN st = 'blocked_reconnect' THEN 'held' ELSE 'in_progress' END
          WHERE v.workspace_id = r.ws AND v.id = r.vid;
      END IF;
      added := true;
    EXCEPTION
      WHEN unique_violation THEN
        GET STACKED DIAGNOSTICS cname = CONSTRAINT_NAME;
        IF cname IS DISTINCT FROM 'operations_target_key' THEN
          RAISE;
        END IF;
        why := 'target_in_flight';
      WHEN SQLSTATE 'SH409' THEN
        why := 'guard_refused';
      WHEN SQLSTATE 'SH422' THEN
        NULL;
    END;
    IF added THEN
      operation_id := new_op; workspace_id := r.ws; queue := 'publish.' || r.provider_id; state := st;
      variant_id := r.vid; reason := NULL;
      SELECT o.next_attempt_at INTO wake_at FROM app.operations AS o
        WHERE o.workspace_id = r.ws AND o.id = new_op AND o.state = 'pending' AND o.next_attempt_at > clock_timestamp();
      RETURN NEXT;
    ELSIF why IS NOT NULL THEN
      UPDATE app.post_variants AS v SET admit_skip_until = clock_timestamp() + interval '5 minutes'
        WHERE v.workspace_id = r.ws AND v.id = r.vid;
      operation_id := NULL; workspace_id := r.ws; queue := NULL; state := 'refused'; variant_id := r.vid; reason := why;
      wake_at := NULL;
      RETURN NEXT;
    END IF;
  END LOOP;
  FOR r IN
    SELECT v.id AS vid, v.workspace_id AS ws, v.channel_id, c.provider_id, prev.id AS prev_id,
        prev.part_index AS prev_part, prev.requested_by AS req, root.id AS root_id,
        root.frozen_version_id AS version_id, root.frozen_snapshot_hash AS hash, prev.lease_seconds AS lease,
        jsonb_exists(p_providers, c.provider_id) AS known
      FROM app.post_variants AS v
      JOIN app.workspaces AS w ON w.id = v.workspace_id
      JOIN app.posts AS p ON p.workspace_id = v.workspace_id AND p.id = v.post_id
      JOIN app.channels AS c ON c.workspace_id = v.workspace_id AND c.id = v.channel_id
      JOIN LATERAL (SELECT o.id, o.part_index, o.requested_by, o.lease_seconds FROM app.operations AS o
          WHERE o.workspace_id = v.workspace_id AND o.variant_id = v.id AND o.kind = 'publish' AND o.state = 'published'
          ORDER BY o.part_index DESC LIMIT 1) AS prev ON true
      JOIN app.operations AS root ON root.workspace_id = v.workspace_id AND root.variant_id = v.id
        AND root.kind = 'publish' AND root.part_index = 0 AND root.state = 'published'
      WHERE w.archived_at IS NULL AND v.schedule_state = 'in_progress' AND p.deleted_at IS NULL AND p.status <> 'archived'
        AND (v.admit_skip_until IS NULL OR v.admit_skip_until <= clock_timestamp())
        AND prev.part_index < jsonb_array_length(
          app.ledger_thread_parts(v.workspace_id, root.frozen_version_id, v.channel_id, v.locale))
        AND NOT EXISTS (SELECT 1 FROM app.operations AS n WHERE n.workspace_id = v.workspace_id AND n.variant_id = v.id
          AND n.kind = 'publish' AND n.part_index = prev.part_index + 1)
      ORDER BY v.id LIMIT p_limit FOR UPDATE OF v SKIP LOCKED
  LOOP
    added := false;
    why := NULL;
    BEGIN
      IF r.known THEN
        SELECT f.new_operation, f.new_state INTO new_op, st FROM app.ledger_insert_follow_up(r.ws, r.vid, r.channel_id,
          r.provider_id, 'publish.' || r.provider_id, 'publish', r.prev_part + 1, r.prev_id,
          'part-' || r.root_id || '-' || (r.prev_part + 1), r.req,
          (p_providers -> r.provider_id -> 'lease_seconds' ->> 'publish')::integer, r.version_id, r.hash, false) AS f;
        added := true;
      ELSE
        why := 'provider_unavailable';
      END IF;
    EXCEPTION
      WHEN unique_violation THEN
        GET STACKED DIAGNOSTICS cname = CONSTRAINT_NAME;
        IF cname IS NULL OR cname NOT IN ('operations_target_key', 'operations_marker_key') THEN
          RAISE;
        END IF;
      WHEN SQLSTATE 'SH409' THEN
        why := 'guard_refused';
    END;
    IF added THEN
      operation_id := new_op; workspace_id := r.ws; queue := 'publish.' || r.provider_id; state := st;
      variant_id := r.vid; reason := NULL; wake_at := NULL;
      RETURN NEXT;
    ELSIF why IS NOT NULL THEN
      BEGIN
        PERFORM app.ledger_insert_follow_up(r.ws, r.vid, r.channel_id, r.provider_id, 'publish.' || r.provider_id,
          'publish', r.prev_part + 1, r.prev_id, 'part-' || r.root_id || '-' || (r.prev_part + 1), r.req, r.lease,
          r.version_id, r.hash, true);
      EXCEPTION WHEN SQLSTATE 'SH409' THEN
        UPDATE app.post_variants AS v SET admit_skip_until = clock_timestamp() + interval '5 minutes'
          WHERE v.workspace_id = r.ws AND v.id = r.vid;
      END;
      operation_id := NULL; workspace_id := r.ws; queue := NULL; state := 'refused'; variant_id := r.vid; reason := why;
      wake_at := NULL;
      RETURN NEXT;
    END IF;
  END LOOP;
  FOR r IN
    SELECT d.id AS did, d.workspace_id AS ws, d.variant_id AS vid, d.channel_id, d.provider_id, d.queue AS dqueue,
        d.requested_by AS req, d.frozen_version_id AS version_id, d.frozen_snapshot_hash AS hash,
        d.lease_seconds AS dlease, nxt.part_index AS next_part, jsonb_exists(p_providers, d.provider_id) AS known
      FROM app.operations AS d
      JOIN app.post_variants AS v ON v.workspace_id = d.workspace_id AND v.id = d.variant_id
      JOIN app.workspaces AS w ON w.id = d.workspace_id
      JOIN LATERAL (SELECT max(o.part_index) AS part_index FROM app.operations AS o
          WHERE o.workspace_id = d.workspace_id AND o.variant_id = d.variant_id AND o.kind = 'publish'
            AND o.state = 'published' AND o.part_index < d.part_index) AS nxt ON nxt.part_index IS NOT NULL
      WHERE d.kind = 'delete' AND d.state = 'published' AND d.part_index > 0 AND v.presence = 'removal_pending'
        AND w.archived_at IS NULL AND (v.admit_skip_until IS NULL OR v.admit_skip_until <= clock_timestamp())
        AND NOT EXISTS (SELECT 1 FROM app.operations AS n WHERE n.workspace_id = d.workspace_id
          AND n.depends_on_operation_id = d.id)
      ORDER BY d.id LIMIT p_limit FOR UPDATE OF v SKIP LOCKED
  LOOP
    added := false;
    why := NULL;
    BEGIN
      WITH RECURSIVE chain (id, parent, depth) AS (
        SELECT o.id, o.depends_on_operation_id, 0 FROM app.operations AS o WHERE o.workspace_id = r.ws AND o.id = r.did
        UNION ALL
        SELECT o.id, o.depends_on_operation_id, c.depth + 1 FROM chain AS c
          JOIN app.operations AS o ON o.workspace_id = r.ws AND o.id = c.parent AND o.kind = 'delete')
      SELECT c.id INTO chain_root FROM chain AS c ORDER BY c.depth DESC LIMIT 1;
      IF r.known THEN
        SELECT f.new_operation, f.new_state INTO new_op, st FROM app.ledger_insert_follow_up(r.ws, r.vid, r.channel_id,
          r.provider_id, r.dqueue, 'delete', r.next_part, r.did, 'delete-' || chain_root || '-' || r.next_part, r.req,
          coalesce((p_providers -> r.provider_id -> 'lease_seconds' ->> 'delete')::integer, r.dlease), r.version_id,
          r.hash, false) AS f;
        added := true;
      ELSE
        why := 'provider_unavailable';
      END IF;
    EXCEPTION
      WHEN unique_violation THEN
        GET STACKED DIAGNOSTICS cname = CONSTRAINT_NAME;
        IF cname IS NULL OR cname NOT IN ('operations_target_key', 'operations_marker_key') THEN
          RAISE;
        END IF;
      WHEN SQLSTATE 'SH409' THEN
        why := 'guard_refused';
    END;
    IF added THEN
      operation_id := new_op; workspace_id := r.ws; queue := r.dqueue; state := st;
      variant_id := r.vid; reason := NULL; wake_at := NULL;
      RETURN NEXT;
    ELSIF why IS NOT NULL THEN
      BEGIN
        PERFORM app.ledger_insert_follow_up(r.ws, r.vid, r.channel_id, r.provider_id, r.dqueue, 'delete', r.next_part,
          r.did, 'delete-' || chain_root || '-' || r.next_part, r.req, r.dlease, r.version_id, r.hash, true);
      EXCEPTION WHEN SQLSTATE 'SH409' THEN
        UPDATE app.post_variants AS v SET admit_skip_until = clock_timestamp() + interval '5 minutes'
          WHERE v.workspace_id = r.ws AND v.id = r.vid;
      END;
      operation_id := NULL; workspace_id := r.ws; queue := NULL; state := 'refused'; variant_id := r.vid; reason := why;
      wake_at := NULL;
      RETURN NEXT;
    END IF;
  END LOOP;
  PERFORM set_config('app.job_purpose', 'ledger', true);
END
$$;

REVOKE ALL ON FUNCTION app.release_queue_slot(uuid, uuid, uuid[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.admit_due_targets(integer, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.admit_due_targets(integer, jsonb) TO shoutory_worker;
REVOKE ALL ON FUNCTION app.post_schedule(uuid, uuid, uuid[], timestamp, text, timestamptz, boolean, uuid, text),
  app.post_unschedule(uuid, uuid, uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.post_schedule(uuid, uuid, uuid[], timestamp, text, timestamptz, boolean, uuid, text),
  app.post_unschedule(uuid, uuid, uuid[]) TO shoutory_app;

REVOKE ALL ON FUNCTION app.queue_save(uuid, uuid, text, text, integer, jsonb, uuid[]),
  app.allocate_queue_slot(uuid, uuid, uuid, text, timestamptz[], integer, uuid, uuid[], timestamp, text, text),
  app.pause_queue(uuid, uuid), app.resume_queue(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.queue_save(uuid, uuid, text, text, integer, jsonb, uuid[]),
  app.allocate_queue_slot(uuid, uuid, uuid, text, timestamptz[], integer, uuid, uuid[], timestamp, text, text),
  app.pause_queue(uuid, uuid), app.resume_queue(uuid, uuid) TO shoutory_app;
RESET ROLE;
