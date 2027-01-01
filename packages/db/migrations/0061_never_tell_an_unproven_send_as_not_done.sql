-- A send whose answer was lost could still end as missed, failed or cancelled, be planned again, and so be told as not
-- done or be sent twice. One function says whether such a send is unproven, every way out asks it, and the guard of the
-- ledger refuses an ending that forgot to. A delete is never ended by time. The window of a publish is no longer
-- lengthened by the time its channel was away.

SET LOCAL check_function_bodies = false;

SET ROLE shoutory_definer;

-- A commit call that may have reached the network, with no proof of absence and no person's word after it.
CREATE FUNCTION app.ledger_unproven(p_ws uuid, p_op uuid) RETURNS boolean
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  unproven boolean;
BEGIN
  PERFORM set_config('app.job_purpose', 'ledger_guard', true);
  unproven := EXISTS (SELECT 1 FROM app.operation_attempts AS a
    WHERE a.workspace_id = p_ws AND a.operation_id = p_op AND a.step = 'commit' AND a.effect = 'possible'
      AND NOT EXISTS (SELECT 1 FROM app.operation_evidence AS e
        WHERE e.workspace_id = p_ws AND e.operation_id = p_op AND (e.kind = 'absent' OR e.level = 'human')
          AND e.observed_at > a.started_at));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN unproven;
END
$$;

REVOKE ALL ON FUNCTION app.ledger_unproven(p_ws uuid, p_op uuid) FROM PUBLIC;

CREATE OR REPLACE FUNCTION app.ledger_guard() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  resend text := current_setting('app.idempotent_resend', true);
  taken boolean;
  bumps boolean;
  resets integer[];
  last_try record;
  found_try boolean;
  absent boolean;
  attested boolean;
  proven boolean;
BEGIN
  IF TG_OP = 'INSERT' AND (NEW.fencing_token <> 0
     OR (NEW.effect <> 'none' AND NOT (NEW.state = 'published' AND NEW.effect = 'confirmed'))) THEN
    RAISE EXCEPTION 'ledger_guard: an operation starts with no effect and token 0' USING ERRCODE = 'SH409';
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.state = OLD.state THEN
    IF (OLD.effect <> 'none' AND NEW.effect = 'none') OR NEW.fencing_token < OLD.fencing_token THEN
      RAISE EXCEPTION 'ledger_guard: an effect or a token cannot go back without a move' USING ERRCODE = 'SH409';
    END IF;
    IF NEW.fencing_token <> OLD.fencing_token
       AND NOT (NEW.fencing_token = OLD.fencing_token + 1
                AND coalesce(prior, '') IN ('claim_polls', 'sweep_expired_leases')) THEN
      RAISE EXCEPTION 'ledger_guard: the token rises by one, in a poll claim or a lease sweep only' USING ERRCODE = 'SH409';
    END IF;
    RETURN NEW;
  END IF;
  PERFORM set_config('app.job_purpose', 'ledger_guard', true);
  SELECT count(*) > 0, coalesce(bool_or(t.bumps_fence), false),
      coalesce(array_agg(t.row_no) FILTER (WHERE t.row_no IN (19, 20, 21, 24, 36, 42, 44)), ARRAY[]::integer[])
    INTO taken, bumps, resets
    FROM app.ledger_transitions AS t
    WHERE t.from_state = CASE WHEN TG_OP = 'INSERT' THEN 'none' ELSE OLD.state END
      AND t.to_state = NEW.state AND t.actor = NEW.last_actor;
  IF NOT taken THEN
    RAISE EXCEPTION 'ledger_guard: this move is not in the transition table' USING ERRCODE = 'SH409';
  END IF;
  -- The two endings that say the post is out, or that nothing of the workspace is left, claim nothing about the send.
  IF TG_OP = 'UPDATE' AND NEW.state IN ('failed', 'cancelled', 'missed')
     AND coalesce(NEW.reason_code, '') NOT IN ('already_published', 'workspace_deleted')
     AND app.ledger_unproven(NEW.workspace_id, NEW.id) THEN
    RAISE EXCEPTION 'ledger_guard: an unproven send does not end as not done'
      USING ERRCODE = 'SH409', DETAIL = NEW.state;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.effect <> 'none' AND NEW.effect = 'none' THEN
    IF cardinality(resets) = 0 THEN
      RAISE EXCEPTION 'ledger_guard: an effect that may have happened is not reset by this move' USING ERRCODE = 'SH409';
    END IF;
    SELECT a.effect, a.finished_at, a.started_at INTO last_try FROM app.operation_attempts AS a
      WHERE a.workspace_id = OLD.workspace_id AND a.operation_id = OLD.id ORDER BY a.attempt_no DESC LIMIT 1;
    found_try := FOUND;
    absent := EXISTS (SELECT 1 FROM app.operation_evidence AS e
      WHERE e.workspace_id = OLD.workspace_id AND e.operation_id = OLD.id AND e.kind = 'absent'
        AND (NOT found_try OR e.observed_at > last_try.started_at));
    attested := EXISTS (SELECT 1 FROM app.operation_evidence AS e
      WHERE e.workspace_id = OLD.workspace_id AND e.operation_id = OLD.id AND e.level = 'human'
        AND e.kind = 'human_confirmed' AND (NOT found_try OR e.observed_at > last_try.started_at));
    proven := CASE
      WHEN resets && ARRAY[19, 20, 21] THEN found_try AND last_try.effect = 'none' AND last_try.finished_at IS NOT NULL
      WHEN 24 = ANY (resets) THEN absent
      WHEN 36 = ANY (resets) THEN absent OR resend = 'true'
      ELSE absent OR attested END;
    IF NOT coalesce(proven, false) THEN
      RAISE EXCEPTION 'ledger_guard: an effect is not reset without proof that nothing was sent' USING ERRCODE = 'SH409';
    END IF;
  ELSIF TG_OP = 'UPDATE' AND OLD.effect <> 'none' AND NEW.state IN ('retry_wait', 'failed', 'paused', 'cancelled') THEN
    RAISE EXCEPTION 'ledger_guard: a move into % leaves no effect, so the proof must reset it', NEW.state
      USING ERRCODE = 'SH409';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    NEW.fencing_token := OLD.fencing_token + CASE WHEN bumps THEN 1 ELSE 0 END;
    IF OLD.state = 'processing' AND NEW.state = 'retry_wait' THEN
      NEW.attempt_count := OLD.attempt_count + 1;
    END IF;
  END IF;
  IF NEW.state IN ('published', 'provider_accepted') THEN
    NEW.effect := 'confirmed';
  END IF;
  IF NEW.state IN ('published', 'failed', 'cancelled', 'missed', 'superseded_after_unknown_outcome') THEN
    NEW.settled_at := clock_timestamp();
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.state IN ('needs_human', 'unverified') THEN
    NEW.next_escalation_at := clock_timestamp();
  END IF;
  NEW.updated_at := clock_timestamp();
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN NEW;
END
$$;

CREATE OR REPLACE FUNCTION app.ledger_due_move(p_ws uuid, p_id uuid) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  was text;
  late boolean;
  lost boolean;
  entered text;
BEGIN
  PERFORM app.ledger_prelock(p_ws, p_id);
  SELECT o.state, o.effect = 'none' AND o.kind <> 'delete'
      AND clock_timestamp() > o.lateness_deadline
        + CASE WHEN o.kind = 'publish' THEN interval '0' ELSE o.blocked_total END
    INTO was, late
    FROM app.operations AS o WHERE o.workspace_id = p_ws AND o.id = p_id;
  lost := late AND app.ledger_unproven(p_ws, p_id);
  entered := CASE WHEN lost THEN 'needs_human' WHEN late THEN 'missed' ELSE 'pending' END;
  UPDATE app.operations AS o SET
      state = entered, last_actor = 'S', effect = CASE WHEN lost THEN 'possible' ELSE o.effect END,
      reason_code = CASE WHEN entered = 'missed' AND o.kind = 'publish'
          AND (SELECT r.last_refused FROM app.ledger_refusals(p_ws, p_id) AS r) THEN 'provider_not_accepting' END,
      queue = CASE WHEN o.state = 'retry_wait' THEN 'publish.' || o.provider_id ELSE o.queue END
    WHERE o.workspace_id = p_ws AND o.id = p_id;
  INSERT INTO app.outbox (workspace_id, type, payload)
    VALUES (p_ws, 'operation.' || entered, jsonb_build_object('operation_id', p_id, 'from', was, 'to', entered));
END
$$;

CREATE OR REPLACE FUNCTION app.sweep_due_moves(p_live_providers jsonb DEFAULT '{}'::jsonb) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  r record;
  moved integer := 0;
  refused jsonb := '[]'::jsonb;
  entered text;
  said text;
BEGIN
  PERFORM app.ledger_caller();
  PERFORM set_config('app.job_purpose', 'sweep_due_moves', true);
  IF jsonb_typeof(p_live_providers) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'sweep_due_moves: the live providers are an object' USING ERRCODE = '22023';
  END IF;
  FOR r IN
    SELECT o.id AS oid, o.workspace_id AS ows, o.state AS was, o.fencing_token AS tok FROM app.operations AS o
      WHERE o.state = 'retry_wait' AND o.effect = 'none' AND jsonb_exists(p_live_providers, o.provider_id)
        AND o.attempt_count >= (p_live_providers -> o.provider_id ->> 'max_attempts')::integer
        AND (o.kind <> 'publish'
          OR o.attempt_count - (SELECT f.refused FROM app.ledger_refusals(o.workspace_id, o.id) AS f)
            >= (p_live_providers -> o.provider_id ->> 'max_attempts')::integer)
        AND (o.sweep_skip_until IS NULL OR o.sweep_skip_until <= clock_timestamp())
      ORDER BY o.id LIMIT 500
  LOOP
    BEGIN
      IF app.ledger_lock_target(r.ows, r.oid, r.was, r.tok) THEN
        entered := CASE WHEN app.ledger_unproven(r.ows, r.oid) THEN 'needs_human' ELSE 'failed' END;
        UPDATE app.operations AS o SET state = entered, last_actor = 'S',
            effect = CASE WHEN entered = 'needs_human' THEN 'possible' ELSE o.effect END,
            reason_code = CASE WHEN entered = 'failed' AND o.kind = 'publish' THEN 'send_refused' END
          WHERE o.workspace_id = r.ows AND o.id = r.oid;
        INSERT INTO app.outbox (workspace_id, type, payload)
          VALUES (r.ows, 'operation.' || entered, jsonb_build_object('operation_id', r.oid, 'from', r.was, 'to', entered));
        moved := moved + 1;
      END IF;
    EXCEPTION WHEN SQLSTATE 'SH409' THEN
      GET STACKED DIAGNOSTICS said = PG_EXCEPTION_DETAIL;
      IF app.ledger_skip(r.ows, r.oid, r.was, r.tok) THEN
        refused := refused || jsonb_build_array(jsonb_strip_nulls(jsonb_build_object('id', r.oid,
          'reason', 'guard_refused', 'from', CASE WHEN said <> '' THEN r.was END, 'to', nullif(said, ''))));
      END IF;
    END;
  END LOOP;
  FOR r IN
    SELECT o.id AS oid, o.workspace_id AS ows, o.state AS was, o.fencing_token AS tok FROM app.operations AS o
      WHERE o.state IN ('reconciling', 'unknown_external_state') AND o.unverified_until <= clock_timestamp()
        AND jsonb_exists(p_live_providers, o.provider_id)
        AND (o.lease_expires_at IS NULL OR o.lease_expires_at < clock_timestamp())
        AND (o.sweep_skip_until IS NULL OR o.sweep_skip_until <= clock_timestamp())
      ORDER BY o.id LIMIT 500
  LOOP
    BEGIN
      IF app.ledger_lock_target(r.ows, r.oid, r.was, r.tok) THEN
        UPDATE app.operations AS o SET state = 'unverified', last_actor = 'S', lease_owner = NULL, lease_expires_at = NULL,
            heartbeat_at = NULL WHERE o.workspace_id = r.ows AND o.id = r.oid;
        INSERT INTO app.outbox (workspace_id, type, payload)
          VALUES (r.ows, 'operation.unverified', jsonb_build_object('operation_id', r.oid, 'from', r.was, 'to', 'unverified'));
        moved := moved + 1;
      END IF;
    EXCEPTION WHEN SQLSTATE 'SH409' THEN
      IF app.ledger_skip(r.ows, r.oid, r.was, r.tok) THEN
        refused := refused || jsonb_build_array(jsonb_build_object('id', r.oid, 'reason', 'guard_refused'));
      END IF;
    END;
  END LOOP;
  FOR r IN
    SELECT o.id AS oid, o.workspace_id AS ows, o.state AS was, o.fencing_token AS tok FROM app.channels AS c
      JOIN app.operations AS o ON o.workspace_id = c.workspace_id AND o.channel_id = c.id
      WHERE c.connection_state = 'connected' AND o.state = 'paused' AND o.reason_code = 'channel_disabled'
        AND (o.sweep_skip_until IS NULL OR o.sweep_skip_until <= clock_timestamp())
      ORDER BY o.id LIMIT 500
  LOOP
    BEGIN
      IF app.ledger_lock_target(r.ows, r.oid, r.was, r.tok) THEN
        PERFORM app.ledger_due_move(r.ows, r.oid);
        moved := moved + 1;
      END IF;
    EXCEPTION WHEN SQLSTATE 'SH409' THEN
      GET STACKED DIAGNOSTICS said = PG_EXCEPTION_DETAIL;
      IF app.ledger_skip(r.ows, r.oid, r.was, r.tok) THEN
        refused := refused || jsonb_build_array(jsonb_strip_nulls(jsonb_build_object('id', r.oid,
          'reason', 'guard_refused', 'from', CASE WHEN said <> '' THEN r.was END, 'to', nullif(said, ''))));
      END IF;
    END;
  END LOOP;
  FOR r IN
    SELECT o.id AS oid, o.workspace_id AS ows, o.state AS was, o.fencing_token AS tok FROM app.operations AS o
      WHERE o.state IN ('pending', 'retry_wait', 'paused')
        AND ((o.effect = 'none' AND o.kind <> 'delete' AND clock_timestamp() > o.lateness_deadline
            + CASE WHEN o.kind = 'publish' THEN interval '0' ELSE o.blocked_total END)
          OR (o.state = 'retry_wait' AND o.next_attempt_at <= clock_timestamp())
          OR (o.state = 'paused' AND o.reason_code = 'provider_cooldown' AND o.next_attempt_at <= clock_timestamp())
          OR (o.state = 'paused' AND o.reason_code = 'api_sunset' AND jsonb_exists(p_live_providers, o.provider_id)))
        AND (o.sweep_skip_until IS NULL OR o.sweep_skip_until <= clock_timestamp())
      ORDER BY o.id LIMIT 500
  LOOP
    BEGIN
      IF app.ledger_lock_target(r.ows, r.oid, r.was, r.tok) THEN
        PERFORM app.ledger_due_move(r.ows, r.oid);
        moved := moved + 1;
      END IF;
    EXCEPTION WHEN SQLSTATE 'SH409' THEN
      GET STACKED DIAGNOSTICS said = PG_EXCEPTION_DETAIL;
      IF app.ledger_skip(r.ows, r.oid, r.was, r.tok) THEN
        refused := refused || jsonb_build_array(jsonb_strip_nulls(jsonb_build_object('id', r.oid,
          'reason', 'guard_refused', 'from', CASE WHEN said <> '' THEN r.was END, 'to', nullif(said, ''))));
      END IF;
    END;
  END LOOP;
  FOR r IN
    SELECT o.id AS oid, o.workspace_id AS ows, o.state AS was, o.fencing_token AS tok,
        o.attempt_count + 1 - CASE WHEN o.kind = 'publish'
            THEN (SELECT f.refused FROM app.ledger_refusals(o.workspace_id, o.id) AS f) ELSE 0 END
          >= (p_live_providers -> o.provider_id ->> 'max_attempts')::integer AS spent
      FROM app.operations AS o
      WHERE o.state = 'processing' AND o.effect = 'none' AND o.processing_deadline <= clock_timestamp()
        AND jsonb_exists(p_live_providers, o.provider_id)
        AND (o.lease_expires_at IS NULL OR o.lease_expires_at < clock_timestamp())
        AND (o.sweep_skip_until IS NULL OR o.sweep_skip_until <= clock_timestamp())
      ORDER BY o.id LIMIT 500
  LOOP
    BEGIN
      IF app.ledger_lock_target(r.ows, r.oid, r.was, r.tok) THEN
        entered := CASE WHEN NOT r.spent THEN 'retry_wait'
          WHEN app.ledger_unproven(r.ows, r.oid) THEN 'needs_human' ELSE 'failed' END;
        UPDATE app.operations AS o SET state = entered, last_actor = CASE WHEN r.spent THEN 'S' ELSE 'X' END,
            effect = CASE WHEN entered = 'needs_human' THEN 'possible' ELSE o.effect END,
            lease_owner = NULL, lease_expires_at = NULL, heartbeat_at = NULL, processing_deadline = NULL,
            next_attempt_at = CASE WHEN r.spent THEN o.next_attempt_at ELSE clock_timestamp() END,
            reason_code = CASE WHEN entered = 'failed' AND o.kind = 'publish' THEN 'send_refused' END
          WHERE o.workspace_id = r.ows AND o.id = r.oid;
        INSERT INTO app.outbox (workspace_id, type, payload)
          VALUES (r.ows, 'operation.' || entered, jsonb_build_object('operation_id', r.oid, 'from', r.was, 'to', entered));
        moved := moved + 1;
      END IF;
    EXCEPTION WHEN SQLSTATE 'SH409' THEN
      GET STACKED DIAGNOSTICS said = PG_EXCEPTION_DETAIL;
      IF app.ledger_skip(r.ows, r.oid, r.was, r.tok) THEN
        refused := refused || jsonb_build_array(jsonb_strip_nulls(jsonb_build_object('id', r.oid,
          'reason', 'guard_refused', 'from', CASE WHEN said <> '' THEN r.was END, 'to', nullif(said, ''))));
      END IF;
    END;
  END LOOP;
  PERFORM set_config('app.job_purpose', 'ledger', true);
  RETURN jsonb_build_object('moved', moved, 'refused', refused);
END
$$;

-- The reconnect and lease sweeps now name the rows they were refused, so they answer more than a count. The release
-- before this one reads a count, and keeps its two names.
CREATE FUNCTION app.sweep_reconnects() RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  r record;
  ch record;
  entered text;
  lost boolean;
  said text;
  moved integer := 0;
  refused jsonb := '[]'::jsonb;
BEGIN
  PERFORM app.ledger_caller();
  PERFORM set_config('app.job_purpose', 'sweep_blocked_moves', true);
  FOR r IN
    SELECT o.id AS oid, o.workspace_id AS ows, o.state AS was, o.fencing_token AS tok, o.effect, o.reason_code AS held_as,
        o.kind <> 'publish' OR clock_timestamp() <= o.lateness_deadline AS in_time, o.channel_id AS cid
      FROM app.operations AS o
      JOIN app.channels AS c ON c.workspace_id = o.workspace_id AND c.id = o.channel_id
      WHERE ((o.state IN ('pending', 'retry_wait', 'paused')
          AND c.connection_state IN ('needs_reconnect', 'disconnected', 'revoked_by_provider'))
        OR (o.state = 'blocked_reconnect'
          AND (c.connection_state = 'connected' OR c.reconnect_deadline <= clock_timestamp())))
        AND (o.sweep_skip_until IS NULL OR o.sweep_skip_until <= clock_timestamp())
      ORDER BY o.id LIMIT 500
  LOOP
    BEGIN
      PERFORM 1 FROM app.posts AS p
        JOIN app.post_variants AS v ON v.workspace_id = p.workspace_id AND v.post_id = p.id
        JOIN app.operations AS o ON o.workspace_id = v.workspace_id AND o.variant_id = v.id
        WHERE o.workspace_id = r.ows AND o.id = r.oid
        FOR NO KEY UPDATE OF p, v SKIP LOCKED;
      IF NOT FOUND THEN
        CONTINUE;
      END IF;
      SELECT c.connection_state = 'connected' AS back,
          coalesce(c.connection_state IN ('needs_reconnect', 'disconnected', 'revoked_by_provider'), false) AS away,
          coalesce(c.reconnect_deadline <= clock_timestamp(), false) AS expired
        INTO ch FROM app.channels AS c WHERE c.workspace_id = r.ows AND c.id = r.cid FOR SHARE SKIP LOCKED;
      IF NOT FOUND OR (r.was <> 'blocked_reconnect' AND NOT ch.away)
         OR (r.was = 'blocked_reconnect' AND NOT ch.back AND NOT ch.expired) THEN
        CONTINUE;
      END IF;
      PERFORM 1 FROM app.operations AS o
        WHERE o.workspace_id = r.ows AND o.id = r.oid AND o.state = r.was AND o.fencing_token = r.tok
        FOR NO KEY UPDATE SKIP LOCKED;
      IF NOT FOUND THEN
        CONTINUE;
      END IF;
      -- A send with no proof is not dropped at day 30 and is not told as never sent when the channel returns late.
      lost := r.was = 'blocked_reconnect' AND r.effect = 'none' AND (NOT ch.back OR NOT r.in_time)
        AND app.ledger_unproven(r.ows, r.oid);
      entered := CASE
        WHEN r.was <> 'blocked_reconnect' THEN 'blocked_reconnect'
        WHEN lost THEN 'needs_human'
        WHEN NOT ch.back THEN CASE WHEN r.effect = 'none' THEN 'cancelled' ELSE 'needs_human' END
        WHEN r.effect <> 'none' THEN CASE WHEN r.held_as = 'provider_accepted' THEN 'provider_accepted'
          ELSE 'unknown_external_state' END
        WHEN r.in_time THEN 'pending'
        ELSE 'needs_human' END;
      UPDATE app.operations AS o SET state = entered, last_actor = 'S',
          effect = CASE WHEN lost THEN 'possible' ELSE o.effect END,
          reason_code = CASE WHEN entered = 'blocked_reconnect' THEN 'pending'
            WHEN entered = 'needs_human' AND ch.back AND NOT lost THEN 'past_due_after_reconnect' END,
          blocked_since = CASE WHEN entered = 'blocked_reconnect' THEN clock_timestamp() END,
          blocked_total = CASE WHEN r.was = 'blocked_reconnect' AND ch.back
            THEN o.blocked_total + (clock_timestamp() - o.blocked_since) ELSE o.blocked_total END,
          queue = CASE WHEN entered = 'pending' THEN 'publish.' || o.provider_id ELSE o.queue END,
          next_check_at = CASE WHEN entered IN ('unknown_external_state', 'provider_accepted') THEN clock_timestamp()
            ELSE o.next_check_at END,
          poll_deadline = CASE WHEN entered IN ('provider_accepted', 'blocked_reconnect') THEN o.poll_deadline END,
          processing_deadline = CASE WHEN entered = 'blocked_reconnect' THEN o.processing_deadline END
        WHERE o.workspace_id = r.ows AND o.id = r.oid;
      INSERT INTO app.outbox (workspace_id, type, payload)
        VALUES (r.ows, 'operation.' || entered, jsonb_build_object('operation_id', r.oid, 'from', r.was, 'to', entered));
      moved := moved + 1;
    EXCEPTION WHEN SQLSTATE 'SH409' THEN
      GET STACKED DIAGNOSTICS said = PG_EXCEPTION_DETAIL;
      IF app.ledger_skip(r.ows, r.oid, r.was, r.tok) THEN
        refused := refused || jsonb_build_array(jsonb_strip_nulls(jsonb_build_object('id', r.oid,
          'reason', 'guard_refused', 'from', CASE WHEN said <> '' THEN r.was END, 'to', nullif(said, ''))));
      END IF;
    END;
  END LOOP;
  PERFORM set_config('app.job_purpose', 'ledger', true);
  RETURN jsonb_build_object('moved', moved, 'refused', refused);
END
$$;

REVOKE ALL ON FUNCTION app.sweep_reconnects() FROM PUBLIC;
GRANT ALL ON FUNCTION app.sweep_reconnects() TO shoutory_worker;

CREATE OR REPLACE FUNCTION app.sweep_blocked_moves() RETURNS integer
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
  SELECT (app.sweep_reconnects() ->> 'moved')::integer
$$;

CREATE FUNCTION app.sweep_leases(p_providers jsonb DEFAULT '{}'::jsonb) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  r record;
  moved integer := 0;
  refused jsonb := '[]'::jsonb;
  entered text;
  lost boolean;
  said text;
BEGIN
  PERFORM app.ledger_caller();
  PERFORM set_config('app.job_purpose', 'sweep_expired_leases', true);
  IF jsonb_typeof(p_providers) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'sweep_expired_leases: the providers are an object' USING ERRCODE = '22023';
  END IF;
  FOR r IN
    SELECT o.id AS oid, o.workspace_id AS ows, o.fencing_token AS tok FROM app.operations AS o
      WHERE o.lease_owner IS NOT NULL AND o.lease_expires_at < clock_timestamp() AND o.state = 'claimed'
        AND (o.sweep_skip_until IS NULL OR o.sweep_skip_until <= clock_timestamp())
      ORDER BY o.lease_expires_at, o.id LIMIT 500
  LOOP
    BEGIN
      IF app.ledger_lock_target(r.ows, r.oid, 'claimed', r.tok) THEN
        lost := app.ledger_unproven(r.ows, r.oid);
        UPDATE app.operations AS o SET state = CASE WHEN o.lost_claims < 2 THEN 'pending'
              WHEN lost THEN 'needs_human' ELSE 'failed' END,
            effect = CASE WHEN o.lost_claims >= 2 AND lost THEN 'possible' ELSE o.effect END,
            lost_claims = o.lost_claims + 1,
            reason_code = CASE WHEN o.lost_claims >= 2 AND NOT lost THEN 'worker_stopped' END,
            next_attempt_at = CASE WHEN o.lost_claims >= 2 THEN o.next_attempt_at
              ELSE clock_timestamp() + make_interval(secs => random() * 60) END,
            last_actor = CASE WHEN o.lost_claims >= 2 AND lost THEN 'S' ELSE 'X' END,
            lease_owner = NULL, lease_expires_at = NULL, heartbeat_at = NULL
          WHERE o.workspace_id = r.ows AND o.id = r.oid AND o.lease_expires_at < clock_timestamp()
          RETURNING o.state INTO entered;
        IF FOUND THEN
          INSERT INTO app.outbox (workspace_id, type, payload)
            VALUES (r.ows, 'operation.' || entered,
              jsonb_build_object('operation_id', r.oid, 'from', 'claimed', 'to', entered));
          moved := moved + 1;
        END IF;
      END IF;
    EXCEPTION WHEN SQLSTATE 'SH409' THEN
      GET STACKED DIAGNOSTICS said = PG_EXCEPTION_DETAIL;
      IF app.ledger_skip(r.ows, r.oid, 'claimed', r.tok) THEN
        refused := refused || jsonb_build_array(jsonb_strip_nulls(jsonb_build_object('id', r.oid,
          'reason', 'guard_refused', 'from', CASE WHEN said <> '' THEN 'claimed' END, 'to', nullif(said, ''))));
      END IF;
    END;
  END LOOP;
  FOR r IN
    SELECT o.id AS oid, o.workspace_id AS ows, o.state AS was, p_providers -> o.provider_id AS facts
      FROM app.operations AS o
      WHERE o.lease_owner IS NOT NULL AND o.lease_expires_at < clock_timestamp()
        AND o.state IN ('dispatching', 'reconciling', 'processing', 'provider_accepted')
      ORDER BY o.lease_expires_at, o.id LIMIT 500 FOR UPDATE SKIP LOCKED
  LOOP
    BEGIN
      IF r.was IN ('processing', 'provider_accepted') THEN
        UPDATE app.operations AS o SET fencing_token = o.fencing_token + 1, last_actor = 'X', lease_owner = NULL,
            lease_expires_at = NULL, heartbeat_at = NULL
          WHERE o.workspace_id = r.ows AND o.id = r.oid;
      ELSE
        UPDATE app.operations AS o SET state = 'unknown_external_state', last_actor = 'X', lease_owner = NULL,
            lease_expires_at = NULL, heartbeat_at = NULL, queue = 'reconcile.' || o.provider_id,
            next_check_at = clock_timestamp()
              + make_interval(secs => coalesce((r.facts ->> 'first_backoff_seconds')::float8, 60)),
            unverified_until = coalesce(o.unverified_until,
              clock_timestamp() + make_interval(days => (r.facts ->> 'unverified_horizon_days')::integer))
          WHERE o.workspace_id = r.ows AND o.id = r.oid;
        INSERT INTO app.outbox (workspace_id, type, payload)
          VALUES (r.ows, 'operation.unknown_external_state',
            jsonb_build_object('operation_id', r.oid, 'from', r.was, 'to', 'unknown_external_state'));
      END IF;
      moved := moved + 1;
    EXCEPTION WHEN SQLSTATE 'SH409' THEN
      NULL;
    END;
  END LOOP;
  PERFORM set_config('app.job_purpose', 'ledger', true);
  RETURN jsonb_build_object('moved', moved, 'refused', refused);
END
$$;

REVOKE ALL ON FUNCTION app.sweep_leases(p_providers jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION app.sweep_leases(p_providers jsonb) TO shoutory_worker;

CREATE OR REPLACE FUNCTION app.sweep_expired_leases(p_providers jsonb DEFAULT '{}'::jsonb) RETURNS integer
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
  SELECT (app.sweep_leases(p_providers) ->> 'moved')::integer
$$;

CREATE OR REPLACE FUNCTION app.claim_operations(p_queue text, p_limit integer, p_owner text) RETURNS TABLE(id uuid, workspace_id uuid, fencing_token bigint, lease_expires_at timestamp with time zone, kind text, state text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  r record;
BEGIN
  PERFORM app.ledger_caller();
  PERFORM set_config('app.job_purpose', 'claim_operations', true);
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 500 OR p_queue IS NULL OR p_owner IS NULL
     OR char_length(p_owner) NOT BETWEEN 1 AND 128 THEN
    RAISE EXCEPTION 'claim_operations: the limit is 1 to 500, the queue and the owner are named' USING ERRCODE = '22023';
  END IF;
  FOR r IN
    SELECT o.id AS oid, o.workspace_id AS ows, o.lease_seconds AS secs FROM app.operations AS o
      JOIN app.channels AS c ON c.workspace_id = o.workspace_id AND c.id = o.channel_id
      JOIN app.workspaces AS w ON w.id = o.workspace_id
      WHERE o.state = 'pending' AND o.queue = p_queue AND o.next_attempt_at <= clock_timestamp()
        AND (o.kind = 'delete' OR clock_timestamp() <= o.lateness_deadline
          + CASE WHEN o.kind = 'publish' THEN interval '0' ELSE o.blocked_total END)
        AND c.connection_state = 'connected'
        AND w.archived_at IS NULL
      ORDER BY o.priority DESC, o.next_attempt_at, o.due_at, o.id LIMIT p_limit FOR UPDATE OF o SKIP LOCKED
  LOOP
    UPDATE app.operations AS o SET state = 'claimed', last_actor = 'W', lease_owner = p_owner,
        lease_expires_at = clock_timestamp() + make_interval(secs => coalesce(r.secs, 60)), heartbeat_at = clock_timestamp()
      WHERE o.workspace_id = r.ows AND o.id = r.oid
      RETURNING o.id, o.workspace_id, o.fencing_token, o.lease_expires_at, o.kind, o.state
      INTO id, workspace_id, fencing_token, lease_expires_at, kind, state;
    INSERT INTO app.outbox (workspace_id, type, payload)
      VALUES (r.ows, 'operation.claimed', jsonb_build_object('operation_id', r.oid, 'from', 'pending', 'to', 'claimed'));
    RETURN NEXT;
  END LOOP;
  PERFORM set_config('app.job_purpose', 'ledger', true);
END
$$;

CREATE OR REPLACE FUNCTION app.operation_line_place(p_ws uuid, p_op uuid, p_step double precision, p_limit integer) RETURNS TABLE(wake_queue text, wake_at timestamp with time zone)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  head record;
  ids uuid[];
  places timestamptz[];
  free uuid[];
BEGIN
  PERFORM app.ledger_caller();
  IF p_ws IS NULL OR NOT p_ws = ANY (app.ws_ids()) THEN
    RAISE EXCEPTION 'operation_line_place: refused' USING ERRCODE = '42501';
  END IF;
  IF p_step IS NULL OR p_step < 0 OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'operation_line_place: the step is not negative, the limit is 1 to 500' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'operation_line_place', true);
  SELECT o.channel_id, o.next_attempt_at AS place INTO head FROM app.operations AS o
    WHERE o.workspace_id = p_ws AND o.id = p_op AND o.state = 'pending' AND o.kind = 'publish' AND o.part_index = 0;
  IF FOUND THEN
    WITH line AS (
      SELECT o.id, o.due_at, o.state, o.next_attempt_at AS place,
          o.id = p_op OR (NOT o.priority AND (o.state = 'claimed' OR o.next_attempt_at <= o.due_at)) AS counted
        FROM app.operations AS o
        WHERE o.workspace_id = p_ws AND o.channel_id = head.channel_id AND o.kind = 'publish' AND o.part_index = 0
          AND o.state IN ('pending', 'claimed') AND o.due_at <= clock_timestamp()
          AND clock_timestamp() <= o.lateness_deadline
    ), ranked AS (
      SELECT l.id, l.due_at, l.state, l.place, l.counted,
          count(*) FILTER (WHERE l.counted) OVER (ORDER BY l.due_at, l.id) AS turn
        FROM line AS l
    ), laid AS (
      SELECT r.id, r.due_at, r.state, r.counted,
          greatest(head.place + make_interval(secs => p_step * (r.turn - 1)),
            max(r.place - make_interval(secs => p_step * r.turn))
                FILTER (WHERE NOT r.counted AND r.state = 'pending' AND r.place > clock_timestamp())
                OVER (ORDER BY r.due_at, r.id)
              + make_interval(secs => p_step * r.turn)) AS place
        FROM ranked AS r
    ), chosen AS (
      (SELECT l.id, l.place FROM laid AS l WHERE l.counted AND l.state = 'pending' AND l.id <> p_op
        ORDER BY l.due_at, l.id LIMIT p_limit)
      UNION ALL
      SELECT l.id, l.place FROM laid AS l WHERE l.id = p_op
    )
    SELECT array_agg(c.id), array_agg(c.place) INTO ids, places FROM chosen AS c;
    free := ARRAY(SELECT o.id FROM app.operations AS o
      WHERE o.workspace_id = p_ws AND o.id = ANY (ids) AND o.state = 'pending'
        AND (o.id = p_op OR o.next_attempt_at <= o.due_at)
      ORDER BY o.id FOR UPDATE SKIP LOCKED);
    RETURN QUERY
      UPDATE app.operations AS o SET next_attempt_at = n.place
        FROM unnest(ids, places) AS n (id, place)
        WHERE o.workspace_id = p_ws AND o.id = ANY (free) AND o.id = n.id AND n.place > o.next_attempt_at
        RETURNING o.queue, o.next_attempt_at;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

CREATE OR REPLACE FUNCTION app.operation_cancel(workspace_id uuid, operation_id uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  seen record;
  entered text;
BEGIN
  PERFORM set_config('app.job_purpose', 'operation_cancel', true);
  PERFORM app.media_caller(operation_cancel.workspace_id, 3, false);
  PERFORM app.ledger_prelock(operation_cancel.workspace_id, operation_cancel.operation_id);
  SELECT o.state, o.effect, p.author_kind, p.author_id INTO seen FROM app.operations AS o
    JOIN app.post_variants AS v ON v.workspace_id = o.workspace_id AND v.id = o.variant_id
    JOIN app.posts AS p ON p.workspace_id = v.workspace_id AND p.id = v.post_id
    WHERE o.workspace_id = operation_cancel.workspace_id AND o.id = operation_cancel.operation_id;
  IF NOT FOUND OR (NOT app.has_permission(operation_cancel.workspace_id, app.principal_id(), 'publish.resolve')
      AND NOT (seen.author_kind = 'user' AND seen.author_id = app.principal_id())) THEN
    RAISE EXCEPTION 'operation_cancel: refused' USING ERRCODE = '42501';
  END IF;
  IF seen.effect <> 'none' OR seen.state NOT IN ('pending', 'claimed', 'processing', 'retry_wait', 'paused',
      'blocked_reconnect') THEN
    RAISE EXCEPTION 'operation_cancel: not_cancellable' USING ERRCODE = 'SH409';
  END IF;
  -- An unproven send is not called cancelled: nothing more is sent, and a person says what happened.
  entered := CASE WHEN app.ledger_unproven(operation_cancel.workspace_id, operation_cancel.operation_id)
    THEN 'needs_human' ELSE 'cancelled' END;
  UPDATE app.operations AS o SET state = entered, last_actor = 'U', reason_code = NULL, blocked_since = NULL,
      effect = CASE WHEN entered = 'needs_human' THEN 'possible' ELSE o.effect END,
      lease_owner = NULL, lease_expires_at = NULL, heartbeat_at = NULL, processing_deadline = NULL, poll_deadline = NULL
    WHERE o.workspace_id = operation_cancel.workspace_id AND o.id = operation_cancel.operation_id
      AND o.state = seen.state AND o.effect = 'none';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'operation_cancel: version_changed' USING ERRCODE = 'SH409';
  END IF;
  INSERT INTO app.outbox (workspace_id, type, payload)
    VALUES (operation_cancel.workspace_id, 'operation.' || entered,
      jsonb_build_object('operation_id', operation_cancel.operation_id, 'from', seen.state, 'to', entered));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

CREATE OR REPLACE FUNCTION app.operation_transition(workspace_id uuid, operation_id uuid, token bigint, from_state text, to_state text, actor text, changes jsonb) RETURNS TABLE(outcome text, fencing_token bigint)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $_$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  ev jsonb := operation_transition.changes -> 'evidence';
  want text;
  seen record;
  ch text;
  part integer;
  opkind text;
  fits boolean;
  new_token bigint;
  landed boolean;
  part_held boolean;
  entered text := operation_transition.to_state;
  moved_by text := operation_transition.actor;
  moved_from text := operation_transition.from_state;
  held_token bigint := operation_transition.token;
  resets constant boolean := (operation_transition.from_state, operation_transition.to_state, operation_transition.actor)
    IN (('dispatching', 'retry_wait', 'W'), ('dispatching', 'pending', 'W'), ('dispatching', 'failed', 'W'),
      ('dispatching', 'paused', 'W'), ('provider_accepted', 'failed', 'P'), ('reconciling', 'retry_wait', 'R'));
  resend constant boolean := (operation_transition.from_state, operation_transition.to_state, operation_transition.actor)
    = ('reconciling', 'retry_wait', 'R');
BEGIN
  PERFORM set_config('app.job_purpose', 'operation_transition', true);
  PERFORM app.media_caller(operation_transition.workspace_id, 6, true);
  IF operation_transition.actor IS NULL OR operation_transition.actor NOT IN ('W', 'P', 'R') THEN
    RAISE EXCEPTION 'operation_transition: the actor is W, P or R' USING ERRCODE = '22023';
  END IF;
  IF (operation_transition.from_state, operation_transition.to_state, operation_transition.actor) IN (
      ('pending', 'claimed', 'W'), ('unknown_external_state', 'reconciling', 'R'),
      ('unknown_external_state', 'needs_human', 'R'), ('claimed', 'dispatching', 'W'),
      ('processing', 'dispatching', 'P')) THEN
    RAISE EXCEPTION 'operation_transition: this move has its own definer' USING ERRCODE = '42501';
  END IF;
  IF operation_transition.from_state IS NOT DISTINCT FROM operation_transition.to_state
     OR NOT EXISTS (SELECT 1 FROM app.ledger_transitions AS t WHERE t.from_state = operation_transition.from_state
       AND t.to_state = operation_transition.to_state AND t.actor = operation_transition.actor) THEN
    RAISE EXCEPTION 'operation_transition: this move is not in the transition table' USING ERRCODE = 'SH409';
  END IF;
  IF jsonb_typeof(operation_transition.changes) IS DISTINCT FROM 'object'
     OR EXISTS (SELECT 1 FROM jsonb_object_keys(operation_transition.changes) AS k WHERE k <> ALL (ARRAY['reason_code',
       'next_attempt_at', 'next_check_at', 'poll_deadline', 'processing_deadline', 'step_cursor', 'provider_refs',
       'queue', 'external_id', 'evidence', 'idempotent_resend', 'unverified_horizon_days']))
     OR (jsonb_exists(operation_transition.changes, 'reason_code')
       AND operation_transition.to_state NOT IN ('paused', 'needs_human', 'provider_accepted', 'failed'))
     OR (jsonb_exists(operation_transition.changes, 'idempotent_resend')
       AND (NOT resend OR jsonb_typeof(operation_transition.changes -> 'idempotent_resend') IS DISTINCT FROM 'boolean'))
     OR (jsonb_exists(operation_transition.changes, 'unverified_horizon_days')
       AND (operation_transition.to_state <> 'unknown_external_state'
         OR NOT CASE WHEN (operation_transition.changes ->> 'unverified_horizon_days') ~ '^[1-9][0-9]{0,3}$'
           THEN (operation_transition.changes ->> 'unverified_horizon_days')::integer <= 3650 ELSE false END))
     OR (ev IS NOT NULL AND operation_transition.to_state <> 'published') THEN
    RAISE EXCEPTION 'operation_transition: a change that is not allowed for this move' USING ERRCODE = '22023';
  END IF;
  want := CASE operation_transition.from_state WHEN 'dispatching' THEN 'receipt' WHEN 'provider_accepted' THEN 'poll_status'
    WHEN 'reconciling' THEN 'read_back' END;
  IF operation_transition.to_state = 'published' AND want IS NOT NULL
     AND (jsonb_typeof(ev) IS DISTINCT FROM 'object' OR ev ->> 'level' IS DISTINCT FROM want
       OR coalesce(ev ->> 'kind' NOT IN ('accepted', 'verified', 'observed', 'edit_applied', 'removed'), true)) THEN
    RAISE EXCEPTION 'operation_transition: a move into published needs evidence of level %', want USING ERRCODE = '22023';
  END IF;
  PERFORM app.ledger_prelock(operation_transition.workspace_id, operation_transition.operation_id);
  IF operation_transition.to_state = 'blocked_reconnect' THEN
    SELECT o.channel_id, (o.fencing_token = operation_transition.token AND o.state = operation_transition.from_state) AS held
      INTO seen FROM app.operations AS o
      WHERE o.workspace_id = operation_transition.workspace_id AND o.id = operation_transition.operation_id;
    IF FOUND AND seen.held THEN
      SELECT c.connection_state INTO ch FROM app.channels AS c
        WHERE c.workspace_id = operation_transition.workspace_id AND c.id = seen.channel_id FOR SHARE;
      IF ch IS NULL OR ch NOT IN ('needs_reconnect', 'disconnected', 'revoked_by_provider') THEN
        RAISE EXCEPTION 'operation_transition: the channel is not blocked' USING ERRCODE = 'SH409';
      END IF;
    END IF;
  END IF;
  part_held := app.ledger_lock_part(operation_transition.workspace_id, operation_transition.operation_id);

  IF part_held AND resend AND operation_transition.changes ->> 'idempotent_resend' = 'true' THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    outcome := 'already_published';
    fencing_token := NULL;
    RETURN NEXT;
    RETURN;
  END IF;
  -- A send refused for good says nothing about an earlier one with no answer: the row goes to a person instead. A send
  -- in flight first takes the move its refusal proves, back to waiting.
  IF operation_transition.to_state = 'failed'
     AND app.ledger_unproven(operation_transition.workspace_id, operation_transition.operation_id) THEN
    IF operation_transition.from_state = 'dispatching' THEN
      UPDATE app.operations AS o SET state = 'retry_wait', last_actor = 'W', effect = 'none', lease_owner = NULL,
          lease_expires_at = NULL, heartbeat_at = NULL
        WHERE o.workspace_id = operation_transition.workspace_id AND o.id = operation_transition.operation_id
          AND o.fencing_token = operation_transition.token AND o.state = 'dispatching'
        RETURNING o.fencing_token INTO held_token;
      IF NOT FOUND THEN
        PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
        outcome := 'lost_lease';
        fencing_token := NULL;
        RETURN NEXT;
        RETURN;
      END IF;
      moved_from := 'retry_wait';
    END IF;
    entered := 'needs_human';
    moved_by := 'W';
  END IF;
  PERFORM set_config('app.idempotent_resend',
    CASE WHEN resend AND operation_transition.changes ->> 'idempotent_resend' = 'true' THEN 'true' ELSE 'false' END, true);
  UPDATE app.operations AS o SET
      state = entered,
      last_actor = moved_by,
      effect = CASE WHEN entered <> operation_transition.to_state THEN 'possible'
        WHEN resets THEN 'none' ELSE o.effect END,
      reason_code = CASE
        WHEN entered <> operation_transition.to_state THEN NULL
        WHEN operation_transition.to_state = 'blocked_reconnect' THEN CASE operation_transition.from_state
          WHEN 'claimed' THEN 'pending' WHEN 'processing' THEN 'pending' WHEN 'provider_accepted' THEN 'provider_accepted'
          ELSE 'unknown_external_state' END
        WHEN operation_transition.to_state IN ('paused', 'needs_human', 'provider_accepted', 'failed')
          THEN operation_transition.changes ->> 'reason_code' END,
      blocked_since = CASE WHEN operation_transition.to_state = 'blocked_reconnect' THEN clock_timestamp() END,
      lease_owner = NULL, lease_expires_at = NULL, heartbeat_at = NULL,
      processing_deadline = CASE WHEN operation_transition.to_state IN ('processing', 'blocked_reconnect')
        THEN coalesce((operation_transition.changes ->> 'processing_deadline')::timestamptz, o.processing_deadline) END,
      poll_deadline = CASE WHEN operation_transition.to_state IN ('provider_accepted', 'blocked_reconnect')
        THEN coalesce((operation_transition.changes ->> 'poll_deadline')::timestamptz, o.poll_deadline) END,
      next_attempt_at = coalesce((operation_transition.changes ->> 'next_attempt_at')::timestamptz, o.next_attempt_at),
      next_check_at = coalesce((operation_transition.changes ->> 'next_check_at')::timestamptz, o.next_check_at),
      step_cursor = coalesce(operation_transition.changes ->> 'step_cursor', o.step_cursor),
      provider_refs = coalesce(operation_transition.changes -> 'provider_refs', o.provider_refs),
      queue = CASE WHEN resend THEN 'publish.' || o.provider_id
        ELSE coalesce(operation_transition.changes ->> 'queue', o.queue) END,
      external_id = coalesce(operation_transition.changes ->> 'external_id', ev -> 'refs' ->> 'external_id', o.external_id),
      unverified_until = coalesce(o.unverified_until, clock_timestamp()
        + make_interval(days => (operation_transition.changes ->> 'unverified_horizon_days')::integer))
    WHERE o.workspace_id = operation_transition.workspace_id AND o.id = operation_transition.operation_id
      AND o.fencing_token = held_token AND o.state = moved_from
    RETURNING o.fencing_token, o.part_index, o.kind INTO new_token, part, opkind;
  landed := FOUND;
  PERFORM set_config('app.idempotent_resend', 'false', true);
  IF NOT landed THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    outcome := 'lost_lease';
    fencing_token := NULL;
    RETURN NEXT;
    RETURN;
  END IF;
  fits := CASE opkind
    WHEN 'edit' THEN ev ->> 'kind' = 'edit_applied' AND ev ->> 'outcome_kind' IS NULL
    WHEN 'delete' THEN ev ->> 'kind' = 'removed' AND ev ->> 'outcome_kind' IS NULL
    ELSE ev ->> 'kind' IN ('accepted', 'verified', 'observed') AND ev ->> 'outcome_kind' IN ('post', 'draft_delivered')
  END;
  IF operation_transition.to_state = 'published' AND want IS NOT NULL AND NOT coalesce(fits, false) THEN
    RAISE EXCEPTION 'operation_transition: this evidence does not move an operation of kind %', opkind USING ERRCODE = '22023';
  END IF;

  IF (operation_transition.from_state, operation_transition.to_state) = ('dispatching', 'pending') AND opkind <> 'publish' THEN
    RAISE EXCEPTION 'operation_transition: an operation of kind % does not go back to pending', opkind USING ERRCODE = 'SH409';
  END IF;
  IF ev IS NOT NULL THEN
    PERFORM app.ledger_add_evidence(operation_transition.workspace_id, operation_transition.operation_id, part,
      ev ->> 'kind', ev ->> 'level', ev ->> 'outcome_kind', ev -> 'refs');
  END IF;
  INSERT INTO app.outbox (workspace_id, type, payload)
    VALUES (operation_transition.workspace_id, 'operation.' || entered,
      jsonb_build_object('operation_id', operation_transition.operation_id, 'from', operation_transition.from_state,
        'to', entered));
  IF part_held THEN
    PERFORM app.ledger_apply_part_proof(operation_transition.workspace_id, operation_transition.operation_id);
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  outcome := 'moved';
  fencing_token := new_token;
  RETURN NEXT;
END
$_$;

CREATE OR REPLACE FUNCTION app.post_require_cancel(p_ws uuid, p_post uuid, p_variants uuid[]) RETURNS void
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
        OR o.effect <> 'none' OR app.ledger_unproven(p_ws, o.id)), false)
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

-- A client's hold takes back what has not gone; an unproven send may have.
CREATE OR REPLACE FUNCTION app.portal_send_answer(p_ws uuid, p_variant uuid) RETURNS text
    LANGUAGE sql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  SELECT CASE
      WHEN v.held_at IS NOT NULL THEN 'already_on_hold'
      WHEN live.state = 'needs_human' AND live.effect = 'none' THEN 'not_waiting'
      WHEN live.state IN ('pending', 'retry_wait', 'paused', 'blocked_reconnect') AND live.effect = 'none'
        AND live.part_index = 0 AND NOT app.ledger_unproven(p_ws, live.id) THEN 'held'
      WHEN live.state IS NOT NULL OR v.schedule_state = 'in_progress' THEN 'already_being_sent'
      WHEN v.schedule_state IN ('scheduled', 'needs_approval') THEN 'held'
      ELSE 'not_waiting' END
    FROM app.post_variants AS v
    LEFT JOIN LATERAL (SELECT o.id, o.state, o.effect, o.part_index FROM app.operations AS o
      WHERE o.workspace_id = v.workspace_id AND o.variant_id = v.id AND o.kind = 'publish'
        AND o.state NOT IN ('published', 'failed', 'cancelled', 'missed', 'superseded_after_unknown_outcome')
      ORDER BY o.part_index DESC LIMIT 1) AS live ON true
    WHERE v.workspace_id = p_ws AND v.id = p_variant
$$;

CREATE OR REPLACE FUNCTION app.reschedule_target(p_ws uuid, p_variant uuid, p_args jsonb, p_absence_ok boolean) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  who constant uuid := app.principal_id();
  pid uuid;
  post_state text;
  by_kind text;
  by_id uuid;
  written uuid;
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
  SELECT p.status, p.author_kind, p.author_id, p.current_version_id INTO post_state, by_kind, by_id, written
    FROM app.posts AS p WHERE p.workspace_id = p_ws AND p.id = pid AND p.deleted_at IS NULL FOR NO KEY UPDATE;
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
        OR (root.effect <> 'none' AND NOT (root.state = 'needs_human' AND p_absence_ok))
        OR (NOT p_absence_ok AND app.ledger_unproven(p_ws, root.id)) THEN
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
      frozen_version_id = coalesce(v.frozen_version_id, written), updated_at = clock_timestamp()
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

RESET ROLE;
