-- A post that had been taken for sending and was not yet sent could not be saved over or planned again, so a typo seen
-- three minutes before went out, and a late post went out in the words it was first planned with. A send no worker has
-- taken no longer holds its words: they may be saved, the post may be planned again, and what a person sends late is what
-- was saved last, with the approval that version needs.

SET LOCAL check_function_bodies = false;

SET ROLE shoutory_definer;

-- Whether every open send of a channel's post is in one of the named states and has reached no network.
CREATE FUNCTION app.post_send_waiting(p_ws uuid, p_variant uuid, p_states text[]) RETURNS boolean
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  RETURN coalesce((SELECT bool_and(o.state = ANY (p_states) AND o.effect = 'none' AND NOT app.ledger_unproven(p_ws, o.id))
    FROM app.operations AS o WHERE o.workspace_id = p_ws AND o.variant_id = p_variant
      AND o.state NOT IN ('published', 'failed', 'cancelled', 'missed', 'superseded_after_unknown_outcome')), false);
END
$$;

REVOKE ALL ON FUNCTION app.post_send_waiting(p_ws uuid, p_variant uuid, p_states text[]) FROM PUBLIC;

-- Puts the version saved last under a channel's send, and keeps it from being pruned.
CREATE FUNCTION app.post_freeze_latest(p_ws uuid, p_variant uuid) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  latest uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'post_schedule', true);
  SELECT p.current_version_id INTO latest FROM app.post_variants AS v
    JOIN app.posts AS p ON p.workspace_id = v.workspace_id AND p.id = v.post_id
    WHERE v.workspace_id = p_ws AND v.id = p_variant;
  UPDATE app.post_versions AS f SET kind = 'scheduled'
    WHERE f.workspace_id = p_ws AND f.id = latest AND f.kind IN ('autosave', 'save');
  UPDATE app.post_variants AS v SET frozen_version_id = latest WHERE v.workspace_id = p_ws AND v.id = p_variant;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

REVOKE ALL ON FUNCTION app.post_freeze_latest(p_ws uuid, p_variant uuid) FROM PUBLIC;

-- A superseded send has ended: it is left as it ended.
CREATE OR REPLACE FUNCTION app.post_cancel_sends(p_ws uuid, p_variants uuid[]) RETURNS uuid[]
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  cancelled uuid[] := '{}';
  one record;
BEGIN
  PERFORM set_config('app.job_purpose', 'post_bulk_discard', true);

  PERFORM 1 FROM app.posts AS p WHERE p.workspace_id = p_ws AND p.id IN (SELECT v.post_id FROM app.post_variants AS v
    WHERE v.workspace_id = p_ws AND v.id = ANY (p_variants)) ORDER BY p.id FOR NO KEY UPDATE;
  PERFORM 1 FROM app.post_variants AS v WHERE v.workspace_id = p_ws AND v.id = ANY (p_variants)
    ORDER BY v.id FOR NO KEY UPDATE;
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  PERFORM 1 FROM app.approval_grants AS g WHERE g.workspace_id = p_ws AND g.variant_id = ANY (p_variants)
    AND g.consumed_at IS NULL AND g.revoked_at IS NULL ORDER BY g.id FOR NO KEY UPDATE;
  PERFORM set_config('app.job_purpose', 'post_bulk_discard', true);
  FOR one IN SELECT o.id, o.variant_id, o.state, o.effect FROM app.operations AS o
    WHERE o.workspace_id = p_ws AND o.variant_id = ANY (p_variants)
      AND o.state NOT IN ('failed', 'cancelled', 'missed', 'superseded_after_unknown_outcome')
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

CREATE OR REPLACE FUNCTION app.post_schedule(workspace_id uuid, post_id uuid, chosen_variants uuid[], local_due timestamp without time zone, due_tz text, due_at timestamp with time zone, publish_now boolean, expected_version uuid, due_disambiguation text, ask boolean DEFAULT false, confirm_hold_release boolean DEFAULT false) RETURNS TABLE(variant_ids uuid[], outcome text, request_id uuid, released uuid[])
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  locked uuid[];
  picked uuid[];
  replaced uuid[];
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
  -- A send no worker has taken is replaced. It is cancelled first, so the plan below finds the channel free; a claim
  -- that got there first refuses the whole change. The function below is also reached for posts just made, by import and
  -- feeds, which have no send to cancel and hold locks a cancel may not follow.
  SELECT coalesce(array_agg(v.id ORDER BY v.id), '{}') INTO replaced FROM app.post_variants AS v
    WHERE v.workspace_id = post_schedule.workspace_id AND v.post_id = post_schedule.post_id
      AND (post_schedule.chosen_variants IS NULL OR v.id = ANY (post_schedule.chosen_variants))
      AND app.post_send_waiting(v.workspace_id, v.id, ARRAY['pending', 'retry_wait', 'paused', 'blocked_reconnect']);
  IF cardinality(replaced) > 0 THEN
    PERFORM app.post_require_cancel(post_schedule.workspace_id, post_schedule.post_id, replaced);
    -- The queue's slot before the cancel, which is the order every other road takes the two in.
    IF EXISTS (SELECT 1 FROM app.posts AS p WHERE p.workspace_id = post_schedule.workspace_id
        AND p.id = post_schedule.post_id AND p.queue_id IS NOT NULL
        AND p.queue_slot_at IS DISTINCT FROM post_schedule.due_at) THEN
      PERFORM app.release_queue_slot(post_schedule.workspace_id, post_schedule.post_id, replaced);
    END IF;
    PERFORM app.post_cancel_sends(post_schedule.workspace_id, replaced);
  END IF;
  picked := app.post_schedule_apply(post_schedule.workspace_id, post_schedule.post_id,
    post_schedule.chosen_variants, post_schedule.local_due, post_schedule.due_tz, post_schedule.due_at,
    post_schedule.publish_now, post_schedule.expected_version, post_schedule.due_disambiguation,
    post_schedule.confirm_hold_release);

  WITH freed AS (
    UPDATE app.post_variants AS v SET held_at = NULL, held_by_contact = NULL
      WHERE v.workspace_id = post_schedule.workspace_id AND v.id = ANY (picked) AND v.held_at IS NOT NULL
      RETURNING v.id)
  SELECT coalesce(array_agg(f.id ORDER BY f.id), '{}') INTO released FROM freed AS f;

  IF NOT post_schedule.ask THEN
    SELECT f.created_by INTO saver FROM app.post_versions AS f
      WHERE f.workspace_id = post_schedule.workspace_id AND f.id = post_schedule.expected_version;
    held := app.approval_coverage(post_schedule.workspace_id, post_schedule.post_id, 'publish',
        app.principal_id()) <> 'none'
      AND app.approval_coverage(post_schedule.workspace_id, post_schedule.post_id, 'publish', saver) = 'none';
  END IF;
  IF post_schedule.ask OR held THEN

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

-- A save also warns about a channel whose send is under way or held, which still has the words it was planned with.
CREATE OR REPLACE FUNCTION app.post_write_version(workspace_id uuid, post_id uuid, expected_version uuid, snapshot jsonb, snapshot_hash bytea, kind text) RETURNS TABLE(outcome text, version_id uuid, pending_changes uuid[])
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
      AND v.schedule_state IN ('needs_approval', 'approved', 'scheduled', 'in_progress', 'held')
      AND app.post_variant_stored(v.workspace_id, v.id) IS DISTINCT FROM (
        SELECT app.post_variant_body(e.value) FROM app.post_versions AS f,
          jsonb_array_elements(f.snapshot -> 'draft' -> 'variants') AS e (value)
        WHERE f.workspace_id = v.workspace_id AND f.id = v.frozen_version_id
          AND (e.value ->> 'channel_id')::uuid = v.channel_id AND e.value ->> 'locale' IS NOT DISTINCT FROM v.locale
        LIMIT 1);

  outcome := CASE WHEN repeated THEN 'repeated' ELSE 'ok' END;
  version_id := new_version;
  RETURN NEXT;
END
$$;

-- A new time given to a late post takes the words saved last. A move on the calendar keeps the ones it was planned with.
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
  late boolean := false;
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
    late := root.state IN ('needs_human', 'missed');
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
  IF late THEN
    PERFORM app.post_freeze_latest(p_ws, p_variant);
  END IF;
  shown := CASE WHEN EXISTS (SELECT 1 FROM app.post_variants AS s
    WHERE s.workspace_id = p_ws AND s.post_id = pid AND s.schedule_state = 'held') THEN 'needs_attention'
    ELSE 'scheduled' END;
  UPDATE app.posts AS p SET status = shown, updated_at = clock_timestamp()
    WHERE p.workspace_id = p_ws AND p.id = pid AND p.status <> 'archived' AND p.status IS DISTINCT FROM shown;
  INSERT INTO app.outbox (workspace_id, type, payload)
    VALUES (p_ws, 'post.rescheduled', jsonb_build_object('variant_id', p_variant));
END
$$;

-- "Publish now" on a late post whose words were saved since it was planned sends those words, by a new send, and asks
-- for the approval they need.
CREATE OR REPLACE FUNCTION app.resolve_operation(p_ws uuid, p_op uuid, p_kind text, p_args jsonb DEFAULT '{}'::jsonb) RETURNS TABLE(new_operation_id uuid)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  pid uuid;
  vid uuid;
  locked uuid[];
  covered boolean := false;
  mended boolean := false;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  IF coalesce(p_kind IN ('reschedule', 'publish_late', 'supersede'), false)
     AND jsonb_typeof(p_args) IS NOT DISTINCT FROM 'object'
     AND app.tenancy_rank(p_ws, app.principal_id()) >= 3 THEN

    SELECT v.post_id, v.id INTO pid, vid FROM app.operations AS o
      JOIN app.post_variants AS v ON v.workspace_id = o.workspace_id AND v.id = o.variant_id
      WHERE o.workspace_id = p_ws AND o.id = p_op
        AND (p_kind = 'reschedule' OR (o.kind = 'publish' AND o.part_index = 0));
    IF FOUND THEN
      locked := app.approval_lock_open(p_ws, pid);

      covered := app.post_needs_approval(p_ws, pid)
        AND NOT (p_kind = 'supersede' AND app.ledger_part_proven(p_ws, p_op));
      IF covered AND p_args ->> 'confirm_approval_reset' IS DISTINCT FROM 'true' THEN
        RAISE EXCEPTION 'resolve_operation: approval_reset_needs_confirm' USING ERRCODE = 'SH409';
      END IF;
      mended := p_kind = 'publish_late' AND EXISTS (SELECT 1 FROM app.operations AS o
        JOIN app.post_variants AS v ON v.workspace_id = o.workspace_id AND v.id = o.variant_id
        JOIN app.posts AS p ON p.workspace_id = v.workspace_id AND p.id = v.post_id
        JOIN app.post_versions AS was ON was.workspace_id = o.workspace_id AND was.id = o.frozen_version_id
        JOIN app.post_versions AS now_saved ON now_saved.workspace_id = p.workspace_id
          AND now_saved.id = p.current_version_id
        WHERE o.workspace_id = p_ws AND o.id = p_op AND was.id <> now_saved.id
          AND (SELECT app.post_variant_body(e.value) FROM jsonb_array_elements(was.snapshot -> 'draft' -> 'variants') AS e (value)
              WHERE (e.value ->> 'channel_id')::uuid = v.channel_id AND e.value ->> 'locale' IS NOT DISTINCT FROM v.locale LIMIT 1)
            IS DISTINCT FROM (SELECT app.post_variant_body(e.value)
              FROM jsonb_array_elements(now_saved.snapshot -> 'draft' -> 'variants') AS e (value)
              WHERE (e.value ->> 'channel_id')::uuid = v.channel_id AND e.value ->> 'locale' IS NOT DISTINCT FROM v.locale LIMIT 1));
    END IF;
    RETURN QUERY SELECT c.new_operation_id FROM app.resolve_operation_core(p_ws, p_op, p_kind,
      p_args - 'confirm_approval_reset', (covered OR mended) AND p_kind <> 'reschedule') AS c;

    IF FOUND AND pid IS NOT NULL
        AND (p_kind = 'reschedule' OR ((covered OR mended) AND NOT app.ledger_part_proven(p_ws, p_op))) THEN
      IF p_kind = 'publish_late' THEN
        PERFORM app.post_freeze_latest(p_ws, vid);
      END IF;
      PERFORM app.approval_resubmit(p_ws, pid, locked, ARRAY[vid], 'rescheduled');
    END IF;
  ELSE
    RETURN QUERY SELECT c.new_operation_id FROM app.resolve_operation_core(p_ws, p_op, p_kind, p_args) AS c;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

CREATE OR REPLACE FUNCTION app.post_guard_variant(workspace_id uuid, variant_id uuid, dropped boolean) RETURNS boolean
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  state text;
  sent timestamptz;
  client_hold timestamptz;
  restore_hold timestamptz;
  mendable boolean;
BEGIN
  SELECT v.schedule_state, v.published_at, v.held_at, v.restore_held_at
    INTO state, sent, client_hold, restore_hold FROM app.post_variants AS v
    WHERE v.workspace_id = post_guard_variant.workspace_id AND v.id = post_guard_variant.variant_id;

  IF dropped AND restore_hold IS NOT NULL THEN
    RAISE EXCEPTION 'post: held_by_restore' USING ERRCODE = 'SH409';
  END IF;
  IF dropped AND client_hold IS NOT NULL THEN
    RAISE EXCEPTION 'post: held_by_client' USING ERRCODE = 'SH409';
  END IF;
  -- The words under a send that waits, for its time or for a person, may be saved over; the send keeps the ones it has.
  mendable := NOT dropped AND app.post_send_waiting(post_guard_variant.workspace_id, post_guard_variant.variant_id,
    ARRAY['pending', 'retry_wait', 'paused', 'blocked_reconnect', 'needs_human']);
  IF NOT mendable AND (state IN ('held', 'in_progress') OR EXISTS (SELECT 1 FROM app.operations AS o
      WHERE o.workspace_id = post_guard_variant.workspace_id AND o.variant_id = post_guard_variant.variant_id
        AND o.state NOT IN ('published', 'failed', 'cancelled', 'missed', 'superseded_after_unknown_outcome'))) THEN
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

RESET ROLE;
