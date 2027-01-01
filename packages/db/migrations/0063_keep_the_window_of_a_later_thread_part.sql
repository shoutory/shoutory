-- A later part of a thread took a new window when it was made, so after an archive, a hold or a stopped server it went
-- out days late with nobody asked. Its window now runs from the send of the part before it, and past it the part is
-- missed. A thread's delete whose network is not available waits for it and is not given up as missed.

SET LOCAL check_function_bodies = false;

SET ROLE shoutory_definer;

CREATE OR REPLACE FUNCTION app.ledger_insert_follow_up(p_ws uuid, p_variant uuid, p_channel uuid, p_provider text, p_queue text, p_kind text, p_part integer, p_parent uuid, p_marker text, p_requested_by uuid, p_lease integer, p_version uuid, p_hash bytea, p_refused boolean) RETURNS TABLE(new_operation uuid, new_state text)
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  tolerance interval;
  ch text;
  st text;
  op_reason text;
  due timestamptz;
  opens timestamptz;
BEGIN
  PERFORM 1 FROM app.post_variants AS v WHERE v.workspace_id = p_ws AND v.id = p_variant FOR NO KEY UPDATE;
  IF p_refused AND p_kind = 'delete' THEN
    UPDATE app.post_variants AS v SET admit_skip_until = clock_timestamp() + interval '5 minutes'
      WHERE v.workspace_id = p_ws AND v.id = p_variant;
    RETURN;
  END IF;
  SELECT w.lateness_tolerance INTO tolerance FROM app.workspaces AS w WHERE w.id = p_ws;
  SELECT c.connection_state INTO ch FROM app.channels AS c WHERE c.workspace_id = p_ws AND c.id = p_channel FOR SHARE;
  due := clock_timestamp();
  opens := due;
  IF p_kind = 'publish' THEN
    -- The last call that sent the part before; where only a person's word says it is out, the time of that word.
    PERFORM set_config('app.job_purpose', 'ledger_guard', true);
    SELECT max(a.effect_started_at) INTO opens FROM app.operation_attempts AS a
      WHERE a.workspace_id = p_ws AND a.operation_id = p_parent AND a.step = 'commit';
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    IF opens IS NULL THEN
      SELECT o.settled_at INTO opens FROM app.operations AS o WHERE o.workspace_id = p_ws AND o.id = p_parent;
    END IF;
    opens := coalesce(opens, due);
  END IF;
  IF p_refused OR due > opens + tolerance THEN
    st := 'missed';
  ELSIF ch = 'connected' THEN
    st := 'pending';
  ELSIF ch = 'disabled' THEN
    st := 'paused'; op_reason := 'channel_disabled';
  ELSE
    st := 'blocked_reconnect'; op_reason := 'pending';
  END IF;
  new_operation := app.operation_insert(p_ws, jsonb_strip_nulls(jsonb_build_object(
    'variant_id', p_variant, 'channel_id', p_channel, 'provider_id', p_provider, 'queue', p_queue, 'kind', p_kind,
    'part_index', p_part, 'depends_on_operation_id', p_parent, 'state', st, 'reason_code', op_reason,
    'due_at', due, 'lateness_deadline', opens + tolerance, 'next_attempt_at', due,
    'blocked_since', CASE WHEN st = 'blocked_reconnect' THEN clock_timestamp() END,
    'idempotency_marker', p_marker, 'requested_by', p_requested_by, 'lease_seconds', p_lease,
    'frozen_version_id', p_version, 'frozen_snapshot_hash', encode(p_hash, 'hex'))), 'S');
  IF st = 'blocked_reconnect' AND p_kind = 'publish' THEN
    UPDATE app.post_variants AS v SET schedule_state = 'held' WHERE v.workspace_id = p_ws AND v.id = p_variant;
  END IF;
  INSERT INTO app.outbox (workspace_id, type, payload)
    VALUES (p_ws, CASE WHEN st = 'missed' THEN 'operation.missed' ELSE 'operation.admitted' END,
      jsonb_build_object('operation_id', new_operation, 'state', st));
  new_state := st;
  RETURN NEXT;
END
$$;

RESET ROLE;
