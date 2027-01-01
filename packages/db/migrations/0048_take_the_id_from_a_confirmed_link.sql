-- A person who says a post went out can give its link, and the link was kept as evidence alone: the post had no id,
-- so it could never be edited or deleted. The id the network's own code reads out of the link is now taken with it,
-- written to the operation and its evidence; the variant follows from the operation as for any published send.

SET LOCAL check_function_bodies = false;

SET ROLE shoutory_definer;

CREATE OR REPLACE FUNCTION app.resolve_operation_core(p_ws uuid, p_op uuid, p_kind text, p_args jsonb DEFAULT '{}'::jsonb, p_again boolean DEFAULT false) RETURNS TABLE(new_operation_id uuid)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    SET plan_cache_mode TO force_custom_plan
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
  due timestamptz;
  absent_ok boolean;
  ack text := nullif(btrim(p_args ->> 'ack_text'), '');
  stepped constant boolean := p_kind IN ('attest_published', 'attest_not_executed', 'supersede', 'confirm_removed');
  sends constant boolean := p_kind IN ('attest_not_executed', 'publish_late', 'supersede');
  part_held boolean;
  proven boolean;
  -- Replacing a send of a proven part only gives it up: nothing is made or sent, so nothing that sending needs is asked.
  only_given_up boolean;
  -- The person's word that nothing was sent, taken for a send that a restore handed over.
  word boolean;
BEGIN
  PERFORM set_config('app.job_purpose', 'resolve_operation', true);
  PERFORM app.media_caller(p_ws, 3, false);
  IF p_kind IS NULL OR p_kind NOT IN ('attest_published', 'attest_not_executed', 'supersede', 'confirm_removed',
        'publish_late', 'reschedule', 'drop', 'dismiss')
     OR jsonb_typeof(p_args) IS DISTINCT FROM 'object'
     OR EXISTS (SELECT 1 FROM jsonb_object_keys(p_args) AS k
       WHERE k <> ALL (ARRAY['ack_text', 'note', 'permalink', 'external_id', 'absence_evidence_id', 'local_due', 'due_tz',
         'due_at', 'due_disambiguation']))
     OR (p_kind IN ('attest_not_executed', 'supersede') AND ack IS NULL)
     OR (jsonb_exists(p_args, 'permalink')
       AND NOT coalesce((p_args ->> 'permalink') ~ '^https?://' AND char_length(p_args ->> 'permalink') <= 2048, false))
     -- An id is read out of a link a person confirms a post with, and comes with that link or not at all.
     OR (jsonb_exists(p_args, 'external_id')
       AND NOT (p_kind = 'attest_published' AND jsonb_exists(p_args, 'permalink')
         AND coalesce(jsonb_typeof(p_args -> 'external_id') = 'string'
           AND char_length(p_args ->> 'external_id') BETWEEN 1 AND 512, false)))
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
  IF NOT FOUND OR (NOT app.has_permission(p_ws, who, 'publish.resolve') AND NOT (seen.author_kind = 'user' AND seen.author_id = who)) THEN
    RAISE EXCEPTION 'resolve_operation: refused' USING ERRCODE = '42501';
  END IF;
  IF (p_kind = 'reschedule' AND (seen.kind <> 'publish' OR seen.part_index <> 0))
     OR (p_kind IN ('attest_published', 'attest_not_executed', 'supersede') AND seen.kind = 'delete') THEN
    RAISE EXCEPTION 'resolve_operation: resolution_not_allowed' USING ERRCODE = 'SH409';
  END IF;
  -- Nothing that would send the part again, at once or at a new time, while another send of it is proven out.
  proven := app.ledger_part_proven(p_ws, p_op);
  IF p_kind IN ('publish_late', 'reschedule') AND proven THEN
    RAISE EXCEPTION 'resolve_operation: already_published' USING ERRCODE = 'SH409';
  END IF;
  only_given_up := p_kind = 'supersede' AND proven;
  p_again := p_again AND NOT only_given_up;
  -- What a restore holds may already have gone out: only a signed-in member says what happened to it.
  IF app.principal_kind() IS DISTINCT FROM 'user' AND EXISTS (SELECT 1 FROM app.post_variants AS v
      WHERE v.workspace_id = p_ws AND v.id = seen.variant_id AND v.restore_held_at IS NOT NULL) THEN
    RAISE EXCEPTION 'resolve_operation: held_by_restore' USING ERRCODE = 'SH409';
  END IF;
  IF sends AND NOT only_given_up AND EXISTS (SELECT 1 FROM app.post_variants AS v
      WHERE v.workspace_id = p_ws AND v.id = seen.variant_id AND v.held_at IS NOT NULL) THEN
    RAISE EXCEPTION 'resolve_operation: held_by_client' USING ERRCODE = 'SH409';
  END IF;
  word := p_kind IN ('drop', 'reschedule') AND ack IS NOT NULL AND EXISTS (SELECT 1 FROM app.operations AS o
    WHERE o.workspace_id = p_ws AND o.id = p_op AND o.state = 'needs_human' AND o.reason_code = 'restored');
  IF word THEN
    INSERT INTO app.operation_evidence (workspace_id, operation_id, part_index, kind, level, source)
      VALUES (p_ws, p_op, seen.part_index, 'human_confirmed', 'human', 'resolver');
  END IF;
  absent_ok := word OR jsonb_exists(p_args, 'absence_evidence_id') AND EXISTS (SELECT 1 FROM app.operation_evidence AS e
    WHERE e.workspace_id = p_ws AND e.operation_id = p_op AND e.id = (p_args ->> 'absence_evidence_id')::uuid
      AND e.kind = 'absent' AND e.observed_at > coalesce((SELECT a.started_at FROM app.operation_attempts AS a
        WHERE a.workspace_id = p_ws AND a.operation_id = p_op ORDER BY a.attempt_no DESC LIMIT 1), '-infinity'));
  IF p_kind = 'reschedule' OR p_again THEN
    -- Publish now and Replace take the post out of its queue, which could be paused; a new time keeps it there.
    PERFORM app.release_queue_slot(p_ws, seen.post_id, ARRAY[seen.variant_id], NOT p_again);
    PERFORM app.approval_lock_grants(p_ws, seen.post_id);
  END IF;
  -- An answer that it was not posted ends a restore's hold on the channel; "it went out" does once no part is left.
  IF p_kind IN ('attest_not_executed', 'publish_late', 'supersede', 'reschedule', 'drop')
     OR (p_kind = 'attest_published' AND EXISTS (SELECT 1 FROM app.post_variants AS v
       WHERE v.workspace_id = p_ws AND v.id = seen.variant_id AND v.restore_held_at IS NOT NULL
         AND (SELECT count(DISTINCT o.part_index) FROM app.operations AS o WHERE o.workspace_id = p_ws
             AND o.variant_id = v.id AND o.kind = 'publish')
           > jsonb_array_length(app.ledger_thread_parts(p_ws, seen.frozen_version_id, v.channel_id, v.locale)))) THEN
    UPDATE app.post_variants AS v SET restore_held_at = NULL
      WHERE v.workspace_id = p_ws AND v.id = seen.variant_id AND v.restore_held_at IS NOT NULL;
  END IF;
  IF p_kind <> 'reschedule' THEN
    IF sends AND NOT only_given_up THEN
      SELECT c.connection_state INTO ch FROM app.channels AS c WHERE c.workspace_id = p_ws AND c.id = seen.channel_id FOR SHARE;
      IF ch IS DISTINCT FROM 'connected' THEN
        RAISE EXCEPTION 'resolve_operation: channel_not_connected' USING ERRCODE = 'SH409';
      END IF;
    END IF;
    part_held := app.ledger_lock_part(p_ws, p_op);
    SELECT o.state, o.effect INTO st, eff FROM app.operations AS o
      WHERE o.workspace_id = p_ws AND o.id = p_op FOR NO KEY UPDATE;
    into_state := CASE p_kind
      WHEN 'attest_published' THEN CASE WHEN st IN ('needs_human', 'unverified') THEN 'published' END
      WHEN 'attest_not_executed' THEN CASE WHEN st = 'needs_human' THEN 'retry_wait' END
      -- Only the newest operation of a part may send it, and a missed one only while nothing else was planned since.
      WHEN 'publish_late' THEN CASE
        WHEN EXISTS (SELECT 1 FROM app.operations AS n, app.operations AS o WHERE n.workspace_id = p_ws
          AND o.workspace_id = p_ws AND o.id = p_op AND n.variant_id = o.variant_id AND n.kind = o.kind
          AND n.part_index = o.part_index AND (n.created_at, n.id) > (o.created_at, o.id)) THEN NULL
        WHEN eff = 'none' AND st = 'needs_human' THEN CASE WHEN p_again THEN 'cancelled' ELSE 'retry_wait' END
        WHEN eff = 'none' AND st = 'missed' AND EXISTS (SELECT 1 FROM app.post_variants AS v
          WHERE v.workspace_id = p_ws AND v.id = seen.variant_id AND v.schedule_state = 'settled') THEN 'missed' END
      WHEN 'drop' THEN CASE WHEN (eff = 'none' OR absent_ok) AND st = 'needs_human' THEN 'cancelled' END
      WHEN 'dismiss' THEN CASE WHEN st = 'needs_human' THEN 'unverified' END
      WHEN 'supersede' THEN CASE WHEN st IN ('needs_human', 'unverified') THEN 'superseded_after_unknown_outcome' END
      WHEN 'confirm_removed' THEN CASE WHEN st = 'needs_human' AND seen.kind = 'delete' THEN 'published' END END;
    IF into_state IS NULL THEN
      RAISE EXCEPTION 'resolve_operation: resolution_not_allowed' USING ERRCODE = 'SH409';
    END IF;
    SELECT w.lateness_tolerance, w.organization_id INTO tol, org FROM app.workspaces AS w WHERE w.id = p_ws;
    IF p_again OR (p_kind = 'supersede' AND NOT only_given_up) OR (p_kind = 'publish_late' AND st = 'missed') THEN
      PERFORM app.operation_media_lock(p_ws, seen.frozen_version_id, p_op);
    END IF;
    IF p_kind IN ('attest_published', 'attest_not_executed', 'confirm_removed') THEN
      INSERT INTO app.operation_evidence (workspace_id, operation_id, part_index, kind, level, outcome_kind, external_id,
          permalink, source)
        VALUES (p_ws, p_op, seen.part_index, CASE p_kind WHEN 'confirm_removed' THEN 'removed' ELSE 'human_confirmed' END,
          'human', CASE WHEN p_kind = 'attest_published' THEN 'post' END, p_args ->> 'external_id',
          p_args ->> 'permalink', 'resolver');
    END IF;
    IF into_state <> st THEN
      UPDATE app.operations AS o SET state = into_state, last_actor = 'U', reason_code = NULL, blocked_since = NULL,
          lease_owner = NULL, lease_expires_at = NULL, heartbeat_at = NULL, processing_deadline = NULL, poll_deadline = NULL,
          effect = CASE WHEN p_kind IN ('attest_not_executed', 'drop') THEN 'none' ELSE o.effect END,
          queue = CASE WHEN into_state = 'retry_wait' THEN 'publish.' || o.provider_id ELSE o.queue END,
          next_attempt_at = CASE WHEN into_state = 'retry_wait' THEN clock_timestamp() ELSE o.next_attempt_at END,
          lateness_deadline = CASE WHEN p_kind = 'publish_late' THEN clock_timestamp() + tol ELSE o.lateness_deadline END,
          external_id = coalesce(p_args ->> 'external_id', o.external_id)
        WHERE o.workspace_id = p_ws AND o.id = p_op AND o.state = st;
      INSERT INTO app.outbox (workspace_id, type, payload)
        VALUES (p_ws, 'operation.' || into_state, jsonb_build_object('operation_id', p_op, 'from', st, 'to', into_state));
    END IF;
    INSERT INTO app.operation_resolutions (workspace_id, operation_id, kind, actor, ack_text, step_up_at, absence_evidence_id,
        note)
      VALUES (p_ws, p_op, p_kind, who, ack, CASE WHEN stepped THEN clock_timestamp() END,
        (p_args ->> 'absence_evidence_id')::uuid, p_args ->> 'note');
    IF p_again THEN
      -- Nothing is made here: the channel is due now again and waits for its approvers, then admission takes it.
      UPDATE app.post_variants AS v SET schedule_state = 'scheduled', due_at = now(),
          local_due = now() AT TIME ZONE coalesce(w.default_tz, 'UTC'), due_tz = coalesce(w.default_tz, 'UTC'),
          due_disambiguation = NULL, publish_now = true, admit_skip_until = NULL, updated_at = clock_timestamp()
        FROM app.workspaces AS w WHERE w.id = p_ws AND v.workspace_id = p_ws AND v.id = seen.variant_id;
      UPDATE app.posts AS p SET status = 'scheduled', updated_at = clock_timestamp()
        WHERE p.workspace_id = p_ws AND p.id = seen.post_id AND p.status <> 'archived';
      INSERT INTO app.outbox (workspace_id, type, payload)
        VALUES (p_ws, 'post.rescheduled', jsonb_build_object('variant_id', seen.variant_id));
    ELSIF (p_kind = 'supersede' AND NOT only_given_up) OR (p_kind = 'publish_late' AND st = 'missed') THEN
      due := clock_timestamp();
      made := app.operation_insert(p_ws, jsonb_strip_nulls(jsonb_build_object(
        'variant_id', seen.variant_id, 'channel_id', seen.channel_id, 'provider_id', seen.provider_id,
        'queue', 'publish.' || seen.provider_id, 'kind', seen.kind, 'part_index', seen.part_index, 'state', 'pending',
        'due_at', due, 'lateness_deadline', due + tol, 'next_attempt_at', due,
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
    IF part_held THEN
      PERFORM app.ledger_apply_part_proof(p_ws, p_op);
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

RESET ROLE;
