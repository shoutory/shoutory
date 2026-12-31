-- A replacement that was still to go was stopped by proof of an earlier send, and a person heard of it only when the
-- proof itself arrived, not when the stop came later, from a worker's move or a person's resolution.

SET LOCAL check_function_bodies = false;

SET ROLE shoutory_definer;

CREATE OR REPLACE FUNCTION app.ledger_apply_part_proof(p_ws uuid, p_op uuid, p_publish boolean DEFAULT true) RETURNS TABLE(stopped integer, published_id uuid)
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    SET plan_cache_mode TO force_custom_plan
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  part record;
  holders uuid[];
  chosen record;
  proof record;
BEGIN
  -- Held by every caller already; the moves below write the post and the variant after the operations.
  PERFORM app.ledger_prelock(p_ws, p_op);
  PERFORM set_config('app.job_purpose', 'record_evidence', true);
  stopped := 0;
  SELECT o.variant_id, o.part_index INTO part FROM app.operations AS o
    WHERE o.workspace_id = p_ws AND o.id = p_op AND o.kind = 'publish';
  holders := ARRAY(SELECT DISTINCT o.id FROM app.operations AS o
    JOIN app.operation_evidence AS e ON e.workspace_id = o.workspace_id AND e.operation_id = o.id
      AND e.kind IN ('accepted', 'verified', 'observed') AND e.outcome_kind IN ('post', 'draft_delivered')
    WHERE o.workspace_id = p_ws AND o.variant_id = part.variant_id AND o.part_index = part.part_index
      AND o.kind = 'publish');
  IF cardinality(holders) > 0 THEN
    WITH waiting AS (
      SELECT o.id, o.state FROM app.operations AS o
        WHERE o.workspace_id = p_ws AND o.variant_id = part.variant_id AND o.kind = 'publish'
          AND o.part_index = part.part_index AND o.effect = 'none' AND o.id <> ALL (holders)
          AND o.state IN ('pending', 'claimed', 'processing', 'retry_wait', 'paused', 'blocked_reconnect', 'needs_human')
        ORDER BY o.id FOR NO KEY UPDATE),
    ended AS (
      UPDATE app.operations AS o SET state = 'cancelled', last_actor = 'E', reason_code = 'already_published',
          blocked_since = NULL, lease_owner = NULL, lease_expires_at = NULL, heartbeat_at = NULL,
          processing_deadline = NULL, poll_deadline = NULL
        FROM waiting AS w WHERE o.workspace_id = p_ws AND o.id = w.id
        RETURNING o.id, w.state AS was)
    INSERT INTO app.outbox (workspace_id, type, payload)
      SELECT p_ws, 'operation.cancelled', jsonb_build_object('operation_id', e.id, 'from', e.was, 'to', 'cancelled')
        FROM ended AS e;
    GET DIAGNOSTICS stopped = ROW_COUNT;
    -- Another send of the part that is published, or may still end that way by itself, keeps the one place a published
    -- part has. One that was given up on does not, or the post proven here could be sent again.
    SELECT o.id, o.state INTO chosen FROM app.operations AS o
      WHERE o.workspace_id = p_ws AND o.id = ANY (holders)
        AND o.state IN ('superseded_after_unknown_outcome', 'cancelled', 'failed', 'missed')
        AND EXISTS (SELECT 1 FROM app.operation_attempts AS a
          WHERE a.workspace_id = p_ws AND a.operation_id = o.id AND a.step = 'commit')
        AND NOT EXISTS (SELECT 1 FROM app.operations AS n
          WHERE n.workspace_id = p_ws AND n.variant_id = part.variant_id AND n.kind = 'publish'
            AND n.part_index = part.part_index AND (n.state = 'published' OR (n.effect <> 'none'
              AND n.state NOT IN ('failed', 'cancelled', 'missed', 'superseded_after_unknown_outcome'))))
      ORDER BY o.created_at, o.id LIMIT 1;
    IF FOUND AND p_publish THEN
      SELECT e.id, e.external_id INTO proof FROM app.operation_evidence AS e
        WHERE e.workspace_id = p_ws AND e.operation_id = chosen.id AND e.kind IN ('accepted', 'verified', 'observed')
          AND e.outcome_kind IN ('post', 'draft_delivered')
        ORDER BY e.observed_at DESC, e.id DESC LIMIT 1;
      UPDATE app.operations AS o SET state = 'published', last_actor = 'E', reason_code = NULL, blocked_since = NULL,
          lease_owner = NULL, lease_expires_at = NULL, heartbeat_at = NULL, processing_deadline = NULL,
          poll_deadline = NULL, external_id = coalesce(proof.external_id, o.external_id)
        WHERE o.workspace_id = p_ws AND o.id = chosen.id;
      INSERT INTO app.outbox (workspace_id, type, payload)
        VALUES (p_ws, 'operation.published', jsonb_build_object('operation_id', chosen.id, 'evidence_id', proof.id,
          'from', chosen.state, 'to', 'published'));
      published_id := chosen.id;
    END IF;
  END IF;
  -- The caller that asks for the stop alone tells of it itself.
  IF p_publish AND stopped > 0 THEN
    INSERT INTO app.outbox (workspace_id, type, payload)
      SELECT p_ws, 'operation.late_evidence',
          jsonb_build_object('operation_id', o.id, 'to', o.state, 'replacement_stopped', true)
        FROM app.operations AS o WHERE o.workspace_id = p_ws AND o.id = p_op;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN NEXT;
END
$$;

RESET ROLE;
