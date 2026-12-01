-- Moving a scheduled target to a new time. One internal function holds the whole move and two definers call it: the
-- calendar's, for a target that may not have an operation yet, and the resolution of an operation that stopped. What the
-- ledger holds decides what may move: nothing in flight, nothing uncertain, no published post. A move never re-freezes the
-- content and it releases the queue claim of the old time.

-- Frees the claim of a post when none of its other variants is still scheduled at the slot. By default it takes the post
-- out of the queue with the claim; a move keeps the queue, so a post that is moved stays in it. Called with the post
-- already locked, by the schedule, unschedule and move definers only.
SET ROLE shoutory_definer;

DROP FUNCTION app.release_queue_slot(uuid, uuid, uuid[]);
CREATE FUNCTION app.release_queue_slot(workspace_id uuid, post_id uuid, picked uuid[], keep_queue boolean DEFAULT false)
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
  UPDATE app.posts AS p SET queue_id = CASE WHEN release_queue_slot.keep_queue THEN p.queue_id END, queue_slot_at = NULL
    WHERE p.workspace_id = release_queue_slot.workspace_id AND p.id = release_queue_slot.post_id;
END
$$;
REVOKE ALL ON FUNCTION app.release_queue_slot(uuid, uuid, uuid[], boolean) FROM PUBLIC;
RESET ROLE;

CALL app.grant_purposes('queue_slot_claims', 'SELECT', ARRAY['post_reschedule', 'resolve_operation', 'zone_recompute_apply']);
CALL app.grant_purposes('queue_slot_claims', 'DELETE', ARRAY['post_reschedule', 'resolve_operation', 'zone_recompute_apply']);
CALL app.grant_purposes('posts', 'UPDATE', ARRAY['zone_recompute_apply']);

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['workspaces', 'workspace_members', 'organization_members', 'roles'] LOOP
    CALL app.grant_purposes(t, 'SELECT', ARRAY['post_reschedule']);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['posts', 'post_variants', 'operations'] LOOP
    CALL app.grant_purposes(t, 'SELECT', ARRAY['post_reschedule']);
    CALL app.grant_purposes(t, 'UPDATE', ARRAY['post_reschedule']);
  END LOOP;
END
$$;

SET ROLE shoutory_definer;
CREATE POLICY post_reschedule_insert ON app.outbox FOR INSERT TO shoutory_definer
  WITH CHECK ((SELECT app.job_purpose()) = 'post_reschedule');

-- Not an entry point: the two definers below call it with the post and the target visible to them. The arguments are the
-- new local time, its zone and the instant the route worked out; the calendar adds the time the person saw, a resolution
-- adds the operation it was made for. `p_absence_ok` is set only by a resolution whose absence evidence belongs to the
-- operation: it may move a target whose send possibly happened, and resets the effect.
CREATE FUNCTION app.reschedule_target(p_ws uuid, p_variant uuid, p_args jsonb, p_absence_ok boolean)
RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  who constant uuid := app.principal_id();
  pid uuid;
  post_state text;
  by_kind text;
  by_id uuid;
  vstate text;
  vdue timestamptz;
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
  SELECT v.schedule_state, v.due_at INTO vstate, vdue FROM app.post_variants AS v
    WHERE v.workspace_id = p_ws AND v.id = p_variant FOR NO KEY UPDATE;
  IF post_state = 'archived' THEN
    RAISE EXCEPTION 'post: post_archived' USING ERRCODE = 'SH409';
  END IF;
  IF jsonb_exists(p_args, 'expected_due_at')
     AND date_trunc('milliseconds', vdue) IS DISTINCT FROM date_trunc('milliseconds', (p_args ->> 'expected_due_at')::timestamptz) THEN
    RAISE EXCEPTION 'post: version_changed' USING ERRCODE = 'SH409';
  END IF;
  IF vstate <> 'scheduled' THEN
    SELECT o.id, o.state, o.effect INTO root FROM app.operations AS o
      WHERE o.workspace_id = p_ws AND o.variant_id = p_variant AND o.kind = 'publish' AND o.part_index = 0
      ORDER BY o.created_at DESC, o.id DESC LIMIT 1;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'post: post_not_scheduled' USING ERRCODE = 'SH409';
    END IF;
    IF app.tenancy_rank(p_ws, who) < 4 AND NOT (by_kind = 'user' AND by_id = who) THEN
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
  -- The post shows as scheduled, unless another target of it needs attention, which the rollup ranks first. Written
  -- only when it changes: the rollup itself would take this target back to draft, as it has no operation to read.
  shown := CASE WHEN EXISTS (SELECT 1 FROM app.post_variants AS s
    WHERE s.workspace_id = p_ws AND s.post_id = pid AND s.schedule_state = 'held') THEN 'needs_attention'
    ELSE 'scheduled' END;
  UPDATE app.posts AS p SET status = shown, updated_at = clock_timestamp()
    WHERE p.workspace_id = p_ws AND p.id = pid AND p.status <> 'archived' AND p.status IS DISTINCT FROM shown;
  INSERT INTO app.outbox (workspace_id, type, payload)
    VALUES (p_ws, 'post.rescheduled', jsonb_build_object('variant_id', p_variant));
END
$$;

CREATE FUNCTION app.post_reschedule(p_ws uuid, p_variant uuid, p_args jsonb)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'post_reschedule', true);
  PERFORM app.media_caller(p_ws, 3, false);
  IF jsonb_typeof(p_args) = 'object' AND jsonb_exists(p_args, 'operation_id') THEN
    RAISE EXCEPTION 'post: refused' USING ERRCODE = '22023';
  END IF;
  PERFORM app.reschedule_target(p_ws, p_variant, p_args, false);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

REVOKE ALL ON FUNCTION app.reschedule_target(uuid, uuid, jsonb, boolean), app.post_reschedule(uuid, uuid, jsonb)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.post_reschedule(uuid, uuid, jsonb) TO shoutory_app;

-- A reschedule of an operation goes through the same function. The operation is the latest root publish of its target,
-- and the nightly zone recompute releases the claim it leaves at the old instant, locking the post before the target.
CREATE OR REPLACE FUNCTION app.resolve_operation(p_ws uuid, p_op uuid, p_kind text, p_args jsonb DEFAULT '{}'::jsonb)
RETURNS TABLE (new_operation_id uuid)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  who constant uuid := app.principal_id();
  seen record;
  st text;
  eff text;
  ch text;
  into_state text;
  tol interval;
  org uuid;
  made uuid;
  absent_ok boolean;
  ack text := nullif(btrim(p_args ->> 'ack_text'), '');
  stepped constant boolean := p_kind IN ('attest_published', 'attest_not_executed', 'supersede', 'confirm_removed');
  sends constant boolean := p_kind IN ('attest_not_executed', 'publish_late', 'supersede');
BEGIN
  PERFORM set_config('app.job_purpose', 'resolve_operation', true);
  PERFORM app.media_caller(p_ws, 3, false);
  IF p_kind IS NULL OR p_kind NOT IN ('attest_published', 'attest_not_executed', 'supersede', 'confirm_removed',
        'publish_late', 'reschedule', 'drop', 'dismiss')
     OR jsonb_typeof(p_args) IS DISTINCT FROM 'object'
     OR EXISTS (SELECT 1 FROM jsonb_object_keys(p_args) AS k
       WHERE k <> ALL (ARRAY['ack_text', 'note', 'permalink', 'absence_evidence_id', 'local_due', 'due_tz', 'due_at',
         'due_disambiguation']))
     OR (p_kind IN ('attest_not_executed', 'supersede') AND ack IS NULL)
     OR (jsonb_exists(p_args, 'permalink')
       AND NOT coalesce((p_args ->> 'permalink') ~ '^https?://' AND char_length(p_args ->> 'permalink') <= 2048, false))
     OR (p_kind = 'reschedule'
       AND NOT (jsonb_typeof(p_args -> 'local_due') = 'string' AND jsonb_typeof(p_args -> 'due_tz') = 'string'
         AND jsonb_typeof(p_args -> 'due_at') = 'string'))
     OR (p_kind <> 'reschedule'
       AND (jsonb_exists(p_args, 'local_due') OR jsonb_exists(p_args, 'due_tz') OR jsonb_exists(p_args, 'due_at')
         OR jsonb_exists(p_args, 'due_disambiguation'))) THEN
    RAISE EXCEPTION 'resolve_operation: the kind or its arguments are not valid' USING ERRCODE = '22023';
  END IF;
  PERFORM app.ledger_prelock(p_ws, p_op);
  SELECT o.created_at, o.kind, o.channel_id, o.variant_id, o.provider_id, o.part_index, o.lease_seconds, o.frozen_version_id,
      o.frozen_snapshot_hash, p.id AS post_id, p.author_kind, p.author_id INTO seen
    FROM app.operations AS o
    JOIN app.post_variants AS v ON v.workspace_id = o.workspace_id AND v.id = o.variant_id
    JOIN app.posts AS p ON p.workspace_id = v.workspace_id AND p.id = v.post_id
    WHERE o.workspace_id = p_ws AND o.id = p_op;
  IF NOT FOUND OR (app.tenancy_rank(p_ws, who) < 4 AND NOT (seen.author_kind = 'user' AND seen.author_id = who)) THEN
    RAISE EXCEPTION 'resolve_operation: refused' USING ERRCODE = '42501';
  END IF;
  IF (p_kind = 'reschedule' AND (seen.kind <> 'publish' OR seen.part_index <> 0))
     OR (p_kind IN ('attest_published', 'attest_not_executed', 'supersede') AND seen.kind = 'delete') THEN
    RAISE EXCEPTION 'resolve_operation: % is not allowed for this operation', p_kind USING ERRCODE = 'SH409';
  END IF;
  absent_ok := jsonb_exists(p_args, 'absence_evidence_id') AND EXISTS (SELECT 1 FROM app.operation_evidence AS e
    WHERE e.workspace_id = p_ws AND e.operation_id = p_op AND e.id = (p_args ->> 'absence_evidence_id')::uuid
      AND e.kind = 'absent' AND e.observed_at > coalesce((SELECT a.started_at FROM app.operation_attempts AS a
        WHERE a.workspace_id = p_ws AND a.operation_id = p_op ORDER BY a.attempt_no DESC LIMIT 1), '-infinity'));
  -- The claim rank comes before the operation's, so it is released before the lock of the operation below is read.
  IF p_kind = 'reschedule' THEN
    PERFORM app.release_queue_slot(p_ws, seen.post_id, ARRAY[seen.variant_id], true);
  END IF;
  IF p_kind <> 'reschedule' THEN
    IF sends THEN
      SELECT c.connection_state INTO ch FROM app.channels AS c WHERE c.workspace_id = p_ws AND c.id = seen.channel_id FOR SHARE;
      IF ch IS DISTINCT FROM 'connected' THEN
        RAISE EXCEPTION 'resolve_operation: the channel is not connected, reconnect it first' USING ERRCODE = 'SH409';
      END IF;
    END IF;
    SELECT o.state, o.effect INTO st, eff FROM app.operations AS o
      WHERE o.workspace_id = p_ws AND o.id = p_op FOR NO KEY UPDATE;
    into_state := CASE p_kind
      WHEN 'attest_published' THEN CASE WHEN st IN ('needs_human', 'unverified') THEN 'published' END
      WHEN 'attest_not_executed' THEN CASE WHEN st = 'needs_human' THEN 'retry_wait' END
      WHEN 'publish_late' THEN CASE WHEN eff = 'none' AND st = 'needs_human' THEN 'retry_wait'
        WHEN eff = 'none' AND st = 'missed' THEN 'missed' END
      WHEN 'drop' THEN CASE WHEN (eff = 'none' OR absent_ok) AND st = 'needs_human' THEN 'cancelled' END
      WHEN 'dismiss' THEN CASE WHEN st = 'needs_human' THEN 'unverified' END
      WHEN 'supersede' THEN CASE WHEN st IN ('needs_human', 'unverified') THEN 'superseded_after_unknown_outcome' END
      WHEN 'confirm_removed' THEN CASE WHEN st = 'needs_human' AND seen.kind = 'delete' THEN 'published' END END;
    IF into_state IS NULL THEN
      RAISE EXCEPTION 'resolve_operation: % is not allowed from this state', p_kind USING ERRCODE = 'SH409';
    END IF;
    SELECT w.lateness_tolerance, w.organization_id INTO tol, org FROM app.workspaces AS w WHERE w.id = p_ws;
    IF p_kind = 'supersede' OR (p_kind = 'publish_late' AND st = 'missed') THEN
      PERFORM app.operation_media_lock(p_ws, seen.frozen_version_id, p_op);
    END IF;
    IF p_kind IN ('attest_published', 'attest_not_executed', 'confirm_removed') THEN
      INSERT INTO app.operation_evidence (workspace_id, operation_id, part_index, kind, level, outcome_kind, permalink, source)
        VALUES (p_ws, p_op, seen.part_index, CASE p_kind WHEN 'confirm_removed' THEN 'removed' ELSE 'human_confirmed' END,
          'human', CASE WHEN p_kind = 'attest_published' THEN 'post' END, p_args ->> 'permalink', 'resolver');
    END IF;
    IF into_state <> st THEN
      UPDATE app.operations AS o SET state = into_state, last_actor = 'U', reason_code = NULL, blocked_since = NULL,
          lease_owner = NULL, lease_expires_at = NULL, heartbeat_at = NULL, processing_deadline = NULL, poll_deadline = NULL,
          effect = CASE WHEN p_kind IN ('attest_not_executed', 'drop') THEN 'none' ELSE o.effect END,
          queue = CASE WHEN into_state = 'retry_wait' THEN 'publish.' || o.provider_id ELSE o.queue END,
          next_attempt_at = CASE WHEN into_state = 'retry_wait' THEN clock_timestamp() ELSE o.next_attempt_at END,
          lateness_deadline = CASE WHEN p_kind = 'publish_late' THEN clock_timestamp() + tol ELSE o.lateness_deadline END
        WHERE o.workspace_id = p_ws AND o.id = p_op AND o.state = st;
      INSERT INTO app.outbox (workspace_id, type, payload)
        VALUES (p_ws, 'operation.' || into_state, jsonb_build_object('operation_id', p_op, 'from', st, 'to', into_state));
    END IF;
    INSERT INTO app.operation_resolutions (workspace_id, operation_id, kind, actor, ack_text, step_up_at, absence_evidence_id,
        note)
      VALUES (p_ws, p_op, p_kind, who, ack, CASE WHEN stepped THEN clock_timestamp() END,
        (p_args ->> 'absence_evidence_id')::uuid, p_args ->> 'note');
    IF p_kind = 'supersede' OR (p_kind = 'publish_late' AND st = 'missed') THEN
      made := app.operation_insert(p_ws, jsonb_strip_nulls(jsonb_build_object(
        'variant_id', seen.variant_id, 'channel_id', seen.channel_id, 'provider_id', seen.provider_id,
        'queue', 'publish.' || seen.provider_id, 'kind', seen.kind, 'part_index', seen.part_index, 'state', 'pending',
        'due_at', clock_timestamp(), 'lateness_deadline', clock_timestamp() + tol, 'next_attempt_at', clock_timestamp(),
        'idempotency_marker', 'resolve-' || uuidv7()::text, 'requested_by', who, 'lease_seconds', seen.lease_seconds,
        'supersedes_operation_id', p_op, 'frozen_version_id', seen.frozen_version_id,
        'frozen_snapshot_hash', encode(seen.frozen_snapshot_hash, 'hex'))), 'U');
      PERFORM app.operation_media_pin(p_ws, made, seen.frozen_version_id);
      INSERT INTO app.usage_reservations (workspace_id, organization_id, operation_id, key, amount)
        VALUES (p_ws, org, made, 'posts_per_month', 1);
      IF p_kind = 'supersede' THEN
        UPDATE app.operations AS o SET superseded_by_operation_id = made WHERE o.workspace_id = p_ws AND o.id = p_op;
      END IF;
      INSERT INTO app.outbox (workspace_id, type, payload)
        VALUES (p_ws, 'operation.admitted', jsonb_build_object('operation_id', made, 'state', 'pending'));
      PERFORM app.ledger_rollup(p_ws, seen.variant_id, 'pending');
    ELSIF p_kind = 'confirm_removed' AND seen.part_index = 0 THEN
      UPDATE app.post_variants AS v SET presence = 'removal_reported', updated_at = clock_timestamp()
        WHERE v.workspace_id = p_ws AND v.id = seen.variant_id;
    END IF;
  ELSE
    PERFORM app.reschedule_target(p_ws, seen.variant_id, jsonb_strip_nulls(jsonb_build_object(
      'local_due', p_args -> 'local_due', 'due_tz', p_args -> 'due_tz', 'due_at', p_args -> 'due_at',
      'due_disambiguation', p_args -> 'due_disambiguation', 'operation_id', p_op)), absent_ok);
    INSERT INTO app.operation_resolutions (workspace_id, operation_id, kind, actor, ack_text, step_up_at,
        absence_evidence_id, note)
      VALUES (p_ws, p_op, p_kind, who, ack, NULL, (p_args ->> 'absence_evidence_id')::uuid, p_args ->> 'note');
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  new_operation_id := made;
  RETURN NEXT;
END
$$;

CREATE OR REPLACE FUNCTION app.zone_recompute_apply(
  p_workspace uuid, p_variant uuid, p_expected_due_at timestamptz, p_new_due_at timestamptz)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  applied boolean := false;
  pid uuid;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' THEN
    RAISE EXCEPTION 'zone recompute: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'zone_recompute_apply', true);
  SELECT v.post_id INTO pid FROM app.post_variants AS v WHERE v.workspace_id = p_workspace AND v.id = p_variant;
  PERFORM 1 FROM app.posts AS p WHERE p.workspace_id = p_workspace AND p.id = pid FOR NO KEY UPDATE;
  PERFORM 1 FROM app.post_variants AS v
    JOIN app.posts AS p ON p.workspace_id = v.workspace_id AND p.id = v.post_id
    JOIN app.workspaces AS w ON w.id = v.workspace_id
    WHERE v.workspace_id = p_workspace AND v.id = p_variant AND v.schedule_state = 'scheduled' AND NOT v.publish_now
      AND v.due_at > clock_timestamp()
      AND p.deleted_at IS NULL AND p.status <> 'archived' AND w.archived_at IS NULL
      AND date_trunc('milliseconds', v.due_at) = date_trunc('milliseconds', p_expected_due_at)
    FOR UPDATE OF v;
  IF FOUND AND p_new_due_at > clock_timestamp()
      AND NOT EXISTS (SELECT 1 FROM app.operations AS o WHERE o.workspace_id = p_workspace AND o.variant_id = p_variant
        AND o.state NOT IN ('published', 'failed', 'cancelled', 'missed', 'superseded_after_unknown_outcome')) THEN
    UPDATE app.post_variants AS v SET due_at = p_new_due_at, updated_at = clock_timestamp()
      WHERE v.workspace_id = p_workspace AND v.id = p_variant;
    PERFORM app.release_queue_slot(p_workspace, pid, ARRAY[p_variant], true);
    applied := true;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN applied;
END
$$;

-- The calendar shows a target as scheduled while it is scheduled, whatever an earlier operation ended as: a moved target
-- keeps its cancelled or missed operation. The facts of an item come from the operation in flight when there is one (an
-- edit or a delete of a published target shows), else from its first publish operation.
CREATE OR REPLACE FUNCTION app.calendar_state(p_ws uuid, p_variant uuid, p_schedule_state text)
RETURNS text
LANGUAGE sql STABLE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT CASE WHEN p_schedule_state = 'scheduled' THEN 'scheduled' ELSE coalesce((SELECT o.state FROM app.operations AS o
      WHERE o.workspace_id = p_ws AND o.variant_id = p_variant AND o.kind = 'publish' AND o.part_index = 0
      ORDER BY o.created_at DESC, o.id DESC LIMIT 1), p_schedule_state) END
$$;

CREATE OR REPLACE VIEW app.calendar_items_v WITH (security_invoker = true) AS
  SELECT s.workspace_id, s.id AS variant_id, s.post_id, s.channel_id, c.provider_id, s.due_at,
    to_char(s.local_due, 'YYYY-MM-DD"T"HH24:MI') AS local_due, s.due_tz,
    app.calendar_state(s.workspace_id, s.id, s.schedule_state) AS state,
    s.schedule_state, s.presence, s.published_at,
    CASE WHEN s.schedule_state = 'scheduled' AND app.media_held(s.workspace_id, s.frozen_version_id) THEN 'held_media'
      WHEN s.schedule_state = 'scheduled' AND EXISTS (SELECT 1 FROM app.queues AS q
        WHERE q.workspace_id = p.workspace_id AND q.id = p.queue_id AND q.paused_at IS NOT NULL)
        THEN 'held_queue_paused' END AS hold_reason,
    p.author_kind, p.author_id, p.campaign_id,
    f.state AS operation_state, f.effect AS operation_effect,
    (SELECT left(v.snapshot -> 'draft' -> 'variants' -> 0 ->> 'text', 140) FROM app.post_versions AS v
      WHERE v.workspace_id = p.workspace_id AND v.id = p.current_version_id) AS excerpt,
    coalesce((SELECT jsonb_agg(jsonb_build_object('id', l.id, 'name', l.name, 'colour', l.colour)
        ORDER BY lower(l.name), l.id)
      FROM app.post_labels AS j JOIN app.labels AS l ON l.workspace_id = j.workspace_id AND l.id = j.label_id
      WHERE j.workspace_id = s.workspace_id AND j.post_id = s.post_id), '[]'::jsonb) AS labels
  FROM app.post_variants AS s
    JOIN app.posts AS p ON p.workspace_id = s.workspace_id AND p.id = s.post_id
    JOIN app.channels AS c ON c.workspace_id = s.workspace_id AND c.id = s.channel_id
    LEFT JOIN LATERAL (SELECT o.state, o.effect FROM app.operations AS o
      WHERE o.workspace_id = s.workspace_id AND o.variant_id = s.id
        AND (o.state NOT IN ('published', 'failed', 'cancelled', 'missed', 'superseded_after_unknown_outcome')
          OR (o.kind = 'publish' AND o.part_index = 0))
      ORDER BY (o.state NOT IN ('published', 'failed', 'cancelled', 'missed', 'superseded_after_unknown_outcome')) DESC,
        o.created_at DESC, o.id DESC LIMIT 1) AS f ON true
  WHERE s.due_at IS NOT NULL AND p.deleted_at IS NULL;

-- The readers also deliver a move of a target's time, which names its target and no operation.
CREATE OR REPLACE FUNCTION app.calendar_events_after(workspace_id uuid, after_xid xid8, after_id uuid, lim integer)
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
          FROM app.post_variants AS v
          JOIN app.posts AS p ON p.workspace_id = v.workspace_id AND p.id = v.post_id AND p.deleted_at IS NULL
          WHERE v.workspace_id = o.workspace_id
            AND v.id = CASE WHEN o.type = 'post.rescheduled'
              THEN CASE WHEN o.payload ->> 'variant_id' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                THEN (o.payload ->> 'variant_id')::uuid END
              ELSE (SELECT op.variant_id FROM app.operations AS op WHERE op.workspace_id = o.workspace_id
                AND op.id = CASE WHEN o.payload ->> 'operation_id' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                  THEN (o.payload ->> 'operation_id')::uuid END) END
          OFFSET 0) AS x
      WHERE o.workspace_id = calendar_events_after.workspace_id AND (o.type LIKE 'operation.%' OR o.type = 'post.rescheduled')
        AND (o.xid, o.id) > (calendar_events_after.after_xid, calendar_events_after.after_id)
        AND o.xid < read_horizon
      ORDER BY o.xid, o.id LIMIT calendar_events_after.lim;
  RETURN QUERY SELECT NULL::text, NULL::uuid, NULL::text, NULL::uuid, NULL::uuid, NULL::text, read_horizon::text;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

CREATE OR REPLACE FUNCTION app.calendar_events_since(after_xid xid8, after_id uuid, lim integer)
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
          FROM app.post_variants AS v
          JOIN app.posts AS p ON p.workspace_id = v.workspace_id AND p.id = v.post_id AND p.deleted_at IS NULL
          WHERE v.workspace_id = o.workspace_id
            AND v.id = CASE WHEN o.type = 'post.rescheduled'
              THEN CASE WHEN o.payload ->> 'variant_id' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                THEN (o.payload ->> 'variant_id')::uuid END
              ELSE (SELECT op.variant_id FROM app.operations AS op WHERE op.workspace_id = o.workspace_id
                AND op.id = CASE WHEN o.payload ->> 'operation_id' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                  THEN (o.payload ->> 'operation_id')::uuid END) END
          OFFSET 0) AS x
      WHERE (o.type LIKE 'operation.%' OR o.type = 'post.rescheduled')
        AND (o.xid, o.id) > (calendar_events_since.after_xid, calendar_events_since.after_id)
        AND o.xid < read_horizon
      ORDER BY o.xid, o.id LIMIT calendar_events_since.lim;
  RETURN QUERY SELECT NULL::text, NULL::uuid, NULL::uuid, NULL::text, NULL::uuid, NULL::uuid, NULL::text,
    NULL::timestamptz, read_horizon::text;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;
RESET ROLE;
