-- A reschedule gives the root publish a new time; for an edit, a delete or a later part it would make admission send the
-- root post again. A delete is confirmed removed or dismissed, never attested as a post, and admission never creates a
-- publish for a variant whose first part is already published.
SET ROLE shoutory_definer;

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
       WHERE k <> ALL (ARRAY['ack_text', 'note', 'permalink', 'absence_evidence_id', 'local_due', 'due_tz', 'due_at']))
     OR (p_kind IN ('attest_not_executed', 'supersede') AND ack IS NULL)
     OR (jsonb_exists(p_args, 'permalink')
       AND NOT coalesce((p_args ->> 'permalink') ~ '^https?://' AND char_length(p_args ->> 'permalink') <= 2048, false))
     OR (p_kind = 'reschedule'
       AND NOT (jsonb_typeof(p_args -> 'local_due') = 'string' AND jsonb_typeof(p_args -> 'due_tz') = 'string'
         AND jsonb_typeof(p_args -> 'due_at') = 'string'))
     OR (p_kind <> 'reschedule'
       AND (jsonb_exists(p_args, 'local_due') OR jsonb_exists(p_args, 'due_tz') OR jsonb_exists(p_args, 'due_at'))) THEN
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
  IF p_kind = 'reschedule' AND (p_args ->> 'due_at')::timestamptz <= clock_timestamp() THEN
    RAISE EXCEPTION 'resolve_operation: in_the_past' USING ERRCODE = 'SH422';
  END IF;
  IF sends THEN
    SELECT c.connection_state INTO ch FROM app.channels AS c WHERE c.workspace_id = p_ws AND c.id = seen.channel_id FOR SHARE;
    IF ch IS DISTINCT FROM 'connected' THEN
      RAISE EXCEPTION 'resolve_operation: the channel is not connected, reconnect it first' USING ERRCODE = 'SH409';
    END IF;
  END IF;
  SELECT o.state, o.effect INTO st, eff FROM app.operations AS o
    WHERE o.workspace_id = p_ws AND o.id = p_op FOR NO KEY UPDATE;
  IF p_kind = 'reschedule' AND st = 'missed' AND EXISTS (SELECT 1 FROM app.operations AS n
      WHERE n.workspace_id = p_ws AND n.variant_id = seen.variant_id AND n.part_index = seen.part_index
        AND n.id <> p_op AND n.created_at > seen.created_at) THEN
    RAISE EXCEPTION 'resolve_operation: a newer operation exists for this target' USING ERRCODE = 'SH409';
  END IF;
  absent_ok := jsonb_exists(p_args, 'absence_evidence_id') AND EXISTS (SELECT 1 FROM app.operation_evidence AS e
    WHERE e.workspace_id = p_ws AND e.operation_id = p_op AND e.id = (p_args ->> 'absence_evidence_id')::uuid
      AND e.kind = 'absent' AND e.observed_at > coalesce((SELECT a.started_at FROM app.operation_attempts AS a
        WHERE a.workspace_id = p_ws AND a.operation_id = p_op ORDER BY a.attempt_no DESC LIMIT 1), '-infinity'));
  into_state := CASE p_kind
    WHEN 'attest_published' THEN CASE WHEN st IN ('needs_human', 'unverified') THEN 'published' END
    WHEN 'attest_not_executed' THEN CASE WHEN st = 'needs_human' THEN 'retry_wait' END
    WHEN 'publish_late' THEN CASE WHEN eff = 'none' AND st = 'needs_human' THEN 'retry_wait'
      WHEN eff = 'none' AND st = 'missed' THEN 'missed' END
    WHEN 'reschedule' THEN CASE WHEN (eff = 'none' OR absent_ok) AND st = 'needs_human' THEN 'cancelled'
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
        effect = CASE WHEN p_kind IN ('attest_not_executed', 'drop', 'reschedule') THEN 'none' ELSE o.effect END,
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
  ELSIF p_kind = 'reschedule' THEN
    UPDATE app.post_variants AS v SET schedule_state = 'scheduled', local_due = (p_args ->> 'local_due')::timestamp,
        due_tz = p_args ->> 'due_tz', due_at = (p_args ->> 'due_at')::timestamptz, admit_skip_until = NULL,
        updated_at = clock_timestamp()
      WHERE v.workspace_id = p_ws AND v.id = seen.variant_id;
    UPDATE app.posts AS p SET status = 'scheduled', updated_at = clock_timestamp()
      WHERE p.workspace_id = p_ws AND p.id = seen.post_id AND p.status <> 'archived';
  ELSIF p_kind = 'confirm_removed' AND seen.part_index = 0 THEN
    UPDATE app.post_variants AS v SET presence = 'removal_reported', updated_at = clock_timestamp()
      WHERE v.workspace_id = p_ws AND v.id = seen.variant_id;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  new_operation_id := made;
  RETURN NEXT;
END
$$;

CREATE OR REPLACE FUNCTION app.admit_due_targets(p_limit integer, p_providers jsonb)
RETURNS TABLE (operation_id uuid, workspace_id uuid, queue text, state text, variant_id uuid, reason text)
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
      RETURN NEXT;
    ELSIF why IS NOT NULL THEN
      UPDATE app.post_variants AS v SET admit_skip_until = clock_timestamp() + interval '5 minutes'
        WHERE v.workspace_id = r.ws AND v.id = r.vid;
      operation_id := NULL; workspace_id := r.ws; queue := NULL; state := 'refused'; variant_id := r.vid; reason := why;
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
      variant_id := r.vid; reason := NULL;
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
      variant_id := r.vid; reason := NULL;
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
      RETURN NEXT;
    END IF;
  END LOOP;
  PERFORM set_config('app.job_purpose', 'ledger', true);
END
$$;

REVOKE ALL ON FUNCTION app.admit_due_targets(integer, jsonb), app.resolve_operation(uuid, uuid, text, jsonb)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.admit_due_targets(integer, jsonb) TO shoutory_worker;
GRANT EXECUTE ON FUNCTION app.resolve_operation(uuid, uuid, text, jsonb) TO shoutory_app;
RESET ROLE;

-- The revoke of a disconnect runs as a job of the workspace, so the app of the instance is also read by a job that names
-- the workspace; writing it stays with an Admin of the workspace.
SET ROLE shoutory_definer;

CREATE OR REPLACE FUNCTION app.instance_app_get(p_ws uuid, p_provider text, p_host text, p_scopes text)
RETURNS TABLE (
  id uuid, client_id text, format_version integer, key_id text, iv bytea, ciphertext bytea, auth_tag bytea,
  wrap_iv bytea, wrap_tag bytea, wrapped_dek bytea, generation integer)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  allowed boolean;
BEGIN
  PERFORM set_config('app.job_purpose', 'instance_app_get', true);
  allowed := CASE app.principal_kind()
    WHEN 'user' THEN caller IS NOT NULL AND app.tenancy_rank(p_ws, caller) >= 4
    WHEN 'job' THEN coalesce(p_ws = ANY (app.ws_ids()), false)
    ELSE false END;
  IF NOT allowed THEN
    RAISE EXCEPTION 'instance_app_get: refused' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT a.id, a.client_id, a.secret_format_version, a.secret_key_id, a.secret_iv, a.secret_ciphertext,
        a.secret_auth_tag, a.secret_wrap_iv, a.secret_wrap_tag, a.secret_wrapped_dek, a.secret_generation
      FROM app.provider_instance_apps AS a
      WHERE a.provider_id = p_provider AND a.instance_host = p_host AND a.scopes = p_scopes;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

REVOKE ALL ON FUNCTION app.instance_app_get(uuid, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.instance_app_get(uuid, text, text, text) TO shoutory_app, shoutory_worker;
RESET ROLE;

-- A destroyed credential holds no sealed bytes, so its key id must not keep an old key from being retired, and the
-- reseal has nothing to move.
SET ROLE shoutory_definer;

CREATE OR REPLACE FUNCTION app.sealed_key_ids()
RETURNS TABLE (key_id text)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'sealed_key_ids', true);
  RETURN QUERY
    SELECT e.link_key_id FROM app.email_outbox AS e WHERE e.link_ciphertext IS NOT NULL
    UNION
    SELECT k.key_id FROM app.channel_credentials AS k WHERE k.state <> 'destroyed'
    UNION
    SELECT f.key_id FROM app.oauth_flows AS f
    UNION
    SELECT c.key_id FROM app.connect_challenges AS c WHERE c.key_id IS NOT NULL
    UNION
    SELECT a.secret_key_id FROM app.provider_instance_apps AS a
    UNION
    SELECT p.secret_key_id FROM app.provider_apps AS p;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

CREATE OR REPLACE FUNCTION app.channel_credentials_reseal_batch(lim integer, active_key_id text, after_id uuid)
RETURNS TABLE (
  id uuid, workspace_id uuid, channel_id uuid, kind text, generation integer, format_version integer, key_id text,
  iv bytea, ciphertext bytea, auth_tag bytea, wrap_iv bytea, wrap_tag bytea, wrapped_dek bytea, salt bytea)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF lim IS NULL OR lim NOT BETWEEN 1 AND 500 OR channel_credentials_reseal_batch.active_key_id IS NULL THEN
    RAISE EXCEPTION 'channel_credentials_reseal_batch refuses this limit or key id' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'channel_credentials_reseal_batch', true);
  RETURN QUERY
    SELECT k.id, k.workspace_id, k.channel_id, k.kind, k.generation, k.format_version, k.key_id, k.iv, k.ciphertext,
        k.auth_tag, k.wrap_iv, k.wrap_tag, k.wrapped_dek, s.salt
      FROM app.channel_credentials AS k
      LEFT JOIN app.workspace_key_salts AS s ON s.workspace_id = k.workspace_id
      WHERE k.key_id <> channel_credentials_reseal_batch.active_key_id AND k.state <> 'destroyed'
        AND (after_id IS NULL OR k.id > after_id)
      ORDER BY k.id LIMIT lim;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

REVOKE ALL ON FUNCTION app.sealed_key_ids(), app.channel_credentials_reseal_batch(integer, text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.sealed_key_ids() TO shoutory_app, shoutory_worker;
GRANT EXECUTE ON FUNCTION app.channel_credentials_reseal_batch(integer, text, uuid) TO shoutory_worker;
RESET ROLE;

-- The activation counts are read across every organization, so the function checks the caller itself; and an edit is
-- refused for a post whose removal was reported, as a delete already is.
SET ROLE shoutory_definer;

CREATE OR REPLACE FUNCTION app.activation_metrics()
RETURNS TABLE (organizations bigint, with_first_post bigint, median_seconds double precision)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'activation_metrics', true);
  IF NOT app.instance_admin_check() THEN
    RAISE EXCEPTION 'activation_metrics: refused' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    WITH earliest AS (
      SELECT g.id AS organization_id, min(e.observed_at) AS confirmed_at
        FROM app.organizations AS g
        JOIN app.workspaces AS w ON w.organization_id = g.id
        JOIN app.operations AS o ON o.workspace_id = w.id
        JOIN app.operation_evidence AS e ON e.workspace_id = o.workspace_id AND e.operation_id = o.id
       WHERE o.kind = 'publish' AND o.state = 'published'
         AND e.kind IN ('verified', 'observed') AND e.level = 'read_back' AND e.outcome_kind = 'post'
       GROUP BY g.id)
    SELECT (SELECT count(*) FROM app.organizations), count(*),
           percentile_cont(0.5) WITHIN GROUP (
             ORDER BY extract(epoch FROM f.confirmed_at - uuid_extract_timestamp(f.organization_id)))
      FROM earliest AS f;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

CREATE OR REPLACE FUNCTION app.post_edit(
  workspace_id uuid, post_id uuid, expected_version uuid, snapshot jsonb, snapshot_hash bytea, providers jsonb,
  request_id text, ip_hmac bytea)
RETURNS TABLE (outcome text, version_id uuid, operation_ids uuid[])
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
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
BEGIN
  PERFORM set_config('app.job_purpose', 'post_edit', true);
  PERFORM app.media_caller(post_edit.workspace_id, 3, false);
  IF jsonb_typeof(post_edit.providers) IS DISTINCT FROM 'object'
     OR jsonb_typeof(post_edit.snapshot -> 'draft' -> 'variants') IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'post: the edit needs a draft with variants and the provider facts' USING ERRCODE = '22023';
  END IF;
  SELECT p.current_version_id, p.status INTO current_id, post_status FROM app.posts AS p
    WHERE p.workspace_id = post_edit.workspace_id AND p.id = post_edit.post_id AND p.deleted_at IS NULL
    FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'post: refused' USING ERRCODE = '42501';
  END IF;
  IF current_id IS DISTINCT FROM post_edit.expected_version THEN
    outcome := 'stale'; version_id := current_id; operation_ids := '{}';
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN NEXT;
    RETURN;
  END IF;
  IF post_status = 'archived' THEN
    RAISE EXCEPTION 'post: post_archived' USING ERRCODE = 'SH409';
  END IF;
  PERFORM 1 FROM app.post_variants AS v WHERE v.workspace_id = post_edit.workspace_id AND v.post_id = post_edit.post_id
    ORDER BY v.id FOR NO KEY UPDATE;
  INSERT INTO app.post_versions (id, workspace_id, post_id, version_no, kind, snapshot, snapshot_hash, created_by)
    SELECT new_version, post_edit.workspace_id, post_edit.post_id, coalesce(max(v.version_no), 0) + 1, 'save',
      post_edit.snapshot, post_edit.snapshot_hash, who
    FROM app.post_versions AS v WHERE v.workspace_id = post_edit.workspace_id AND v.post_id = post_edit.post_id;
  outcome := 'ok'; version_id := new_version; operation_ids := '{}';
  FOR r IN
    SELECT v.id, v.channel_id, c.provider_id, v.published_at, v.schedule_state, v.presence, e.value AS element,
        EXISTS (SELECT 1 FROM app.operations AS o WHERE o.workspace_id = v.workspace_id AND o.variant_id = v.id
          AND o.state NOT IN ('published', 'failed', 'cancelled', 'missed', 'superseded_after_unknown_outcome')) AS busy,
        app.post_variant_body(e.value) IS DISTINCT FROM app.post_variant_stored(v.workspace_id, v.id) AS changed
      FROM jsonb_array_elements(post_edit.snapshot -> 'draft' -> 'variants') AS e (value)
      JOIN app.post_variants AS v ON v.workspace_id = post_edit.workspace_id AND v.post_id = post_edit.post_id
        AND v.channel_id = (e.value ->> 'channel_id')::uuid AND v.locale IS NOT DISTINCT FROM (e.value ->> 'locale')
      JOIN app.channels AS c ON c.workspace_id = v.workspace_id AND c.id = v.channel_id
      ORDER BY v.id
  LOOP
    matched := matched + 1;
    IF r.busy OR r.schedule_state IN ('held', 'in_progress') THEN
      RAISE EXCEPTION 'post: post_in_flight' USING ERRCODE = 'SH409';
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
    IF NOT r.changed THEN
      CONTINUE;
    END IF;
    UPDATE app.post_variants AS v SET post_type = coalesce(r.element ->> 'post_type', 'text'),
        "text" = coalesce(r.element ->> 'text', ''), parts = coalesce(nullif(r.element -> 'parts', 'null'), '[]'),
        settings = coalesce(nullif(r.element -> 'settings', 'null'), '{}'), updated_at = clock_timestamp()
      WHERE v.workspace_id = post_edit.workspace_id AND v.id = r.id;
    DELETE FROM app.post_media AS m WHERE m.workspace_id = post_edit.workspace_id AND m.variant_id = r.id;
    INSERT INTO app.post_media (workspace_id, variant_id, position, media_id, alt_text, crop)
      SELECT post_edit.workspace_id, r.id, (m.ord - 1)::integer, (m.value ->> 'media_id')::uuid, m.value ->> 'alt_text',
        m.value -> 'crop'
      FROM jsonb_array_elements(coalesce(nullif(r.element -> 'media', 'null'), '[]')) WITH ORDINALITY AS m (value, ord);
    SELECT f.new_operation INTO made FROM app.ledger_admit_target(post_edit.workspace_id, r.id, r.channel_id,
      r.provider_id, 'edit', 0, NULL, clock_timestamp(), false, who, secs, new_version, 'edit-' || uuidv7()::text,
      true, false, 'post.edit_requested', post_edit.request_id, post_edit.ip_hmac) AS f;
    operation_ids := operation_ids || made;
  END LOOP;
  IF matched <> jsonb_array_length(post_edit.snapshot -> 'draft' -> 'variants') THEN
    RAISE EXCEPTION 'post: the draft names a target the post does not have' USING ERRCODE = '22023';
  END IF;
  IF cardinality(operation_ids) = 0 THEN
    RAISE EXCEPTION 'post: the draft changes nothing' USING ERRCODE = '22023';
  END IF;
  UPDATE app.posts AS p SET current_version_id = new_version, updated_at = clock_timestamp()
    WHERE p.workspace_id = post_edit.workspace_id AND p.id = post_edit.post_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN NEXT;
END
$$;

REVOKE ALL ON FUNCTION app.activation_metrics(), app.post_edit(uuid, uuid, uuid, jsonb, bytea, jsonb, text, bytea)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.activation_metrics(), app.post_edit(uuid, uuid, uuid, jsonb, bytea, jsonb, text, bytea)
  TO shoutory_app;
RESET ROLE;
