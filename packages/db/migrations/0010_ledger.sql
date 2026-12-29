-- shoutory:baseline
-- operations, attempts, evidence, resolutions, quotas, admission, claims and the rollup

SET LOCAL check_function_bodies = false;

SET ROLE shoutory_definer;
CREATE FUNCTION app.activation_metrics() RETURNS TABLE(organizations bigint, with_first_post bigint, median_seconds double precision)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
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

ALTER FUNCTION app.activation_metrics() OWNER TO shoutory_definer;

CREATE FUNCTION app.admit_due_targets(p_limit integer, p_providers jsonb) RETURNS TABLE(operation_id uuid, workspace_id uuid, queue text, state text, variant_id uuid, reason text, wake_at timestamp with time zone)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $_$
#variable_conflict use_column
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
  gate record;
  fallback boolean := false;
  now_ts timestamp with time zone;
  -- No target is due later than this whatever its provider: a constant the index of due times can be bounded by.
  latest_due timestamp with time zone;
  vset uuid[];
  done_ids uuid[];
  late_ids uuid[];
  locked_ids uuid[];
  work uuid[];
  open_ids uuid[];
  need_ids uuid[];
  bad_ids uuid[];
  new_ops uuid[];
  refused_ids uuid[];
  back_ids uuid[] := '{}';
  grant_vars uuid[] := '{}';
  grant_ids uuid[] := '{}';
  mitems jsonb;
  buf jsonb := '[]';
  written integer;
  expected integer;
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
  now_ts := clock_timestamp();
  SELECT now_ts + make_interval(secs => max((e.facts ->> 'margin_seconds')::float8)) INTO latest_due
    FROM jsonb_each(p_providers) AS e (provider, facts);
  -- One block for the whole set: the refusals the per-target path answers (a refused move, a taken marker, media that
  -- cannot be pinned) undo the block and the per-target path below answers them one target at a time.
  BEGIN
    -- The targets are read in their order of due time and the rest is fenced, so that no statistics, or none, make a
    -- plan of this or of the statements below read a workspace's targets for the few of the batch.
    SET LOCAL enable_sort TO off;
    SELECT coalesce(array_agg(s.id ORDER BY s.due_at, s.id), '{}') INTO vset FROM (
      SELECT v.id, v.due_at
        FROM app.post_variants AS v
        CROSS JOIN LATERAL (SELECT w.lateness_tolerance FROM app.workspaces AS w
          WHERE w.id = v.workspace_id AND w.archived_at IS NULL AND w.restore_hold_at IS NULL OFFSET 0) AS w
        CROSS JOIN LATERAL (SELECT p.queue_id, p.queue_slot_at FROM app.posts AS p WHERE p.workspace_id = v.workspace_id
          AND p.id = v.post_id AND p.deleted_at IS NULL AND p.status <> 'archived' OFFSET 0) AS p
        CROSS JOIN LATERAL (SELECT c.provider_id FROM app.channels AS c
          WHERE c.workspace_id = v.workspace_id AND c.id = v.channel_id OFFSET 0) AS c
        WHERE v.schedule_state = 'scheduled' AND v.due_at IS NOT NULL
          -- A paused queue holds what waits for its slot, not what another time or "now" was chosen for.
          AND NOT EXISTS (SELECT 1 FROM app.queues AS q WHERE q.workspace_id = v.workspace_id AND q.id = p.queue_id
            AND q.paused_at IS NOT NULL AND p.queue_slot_at = v.due_at)
          AND v.held_at IS NULL AND v.restore_held_at IS NULL
          AND (v.admit_skip_until IS NULL OR v.admit_skip_until <= now_ts)
          AND jsonb_exists(p_providers, c.provider_id)
          AND v.due_at <= latest_due
          AND v.due_at <= now_ts + make_interval(secs => (p_providers -> c.provider_id ->> 'margin_seconds')::float8)
          AND (now_ts > app.ledger_window_start(v.workspace_id, v.id, v.due_at, v.publish_now) + w.lateness_tolerance
            OR NOT app.variant_held(v.workspace_id, v.id, v.frozen_version_id))
        ORDER BY v.due_at, v.id LIMIT p_limit FOR UPDATE OF v SKIP LOCKED) AS s;
    SET LOCAL enable_sort TO DEFAULT;
    IF cardinality(vset) > 0 THEN
      SELECT coalesce(array_agg(x.id) FILTER (WHERE x.is_done), '{}'),
          coalesce(array_agg(x.id) FILTER (WHERE x.is_late AND NOT x.is_done), '{}') INTO done_ids, late_ids
        FROM (SELECT v.id,
            -- The late window is for a copy still being made; one that failed will not come.
            now_ts > app.ledger_window_start(v.workspace_id, v.id, v.due_at, v.publish_now) + w.lateness_tolerance
              OR (v.due_at <= now_ts AND app.copy_failed(v.workspace_id, v.id, v.frozen_version_id)) AS is_late,
            EXISTS (SELECT 1 FROM app.operations AS o WHERE o.workspace_id = v.workspace_id AND o.variant_id = v.id
              AND o.kind = 'publish' AND o.part_index = 0 AND o.state = 'published') AS is_done
          FROM (SELECT v.id, v.workspace_id, v.due_at, v.publish_now, v.frozen_version_id FROM app.post_variants AS v
              WHERE v.id = ANY (vset) OFFSET 0) AS v
            JOIN app.workspaces AS w ON w.id = v.workspace_id) AS x;
      -- Every admitted post is locked first: a channel read later may make its send held, which changes the post.
      SELECT coalesce(array_agg(l.id), '{}') INTO locked_ids FROM (
        SELECT v.id FROM (SELECT v.id, v.workspace_id, v.post_id FROM app.post_variants AS v
              WHERE v.id = ANY (vset) OFFSET 0) AS v
          JOIN app.posts AS p ON p.workspace_id = v.workspace_id AND p.id = v.post_id
          ORDER BY v.id FOR NO KEY UPDATE OF p SKIP LOCKED) AS l;
      FOR r IN
        SELECT v.id AS vid, v.workspace_id AS ws FROM app.post_variants AS v
          WHERE v.id = ANY (done_ids) AND v.id = ANY (locked_ids) ORDER BY v.id
      LOOP
        UPDATE app.post_variants AS v SET schedule_state = 'settled', updated_at = now_ts
          WHERE v.workspace_id = r.ws AND v.id = r.vid;
        PERFORM app.ledger_rollup(r.ws, r.vid, NULL);
      END LOOP;
      SELECT coalesce(array_agg(t.id ORDER BY t.ord), '{}') INTO work FROM unnest(vset) WITH ORDINALITY AS t (id, ord)
        WHERE t.id <> ALL (done_ids) AND t.id = ANY (locked_ids);
      SELECT coalesce(array_agg(t.id ORDER BY t.ord) FILTER (WHERE t.busy), '{}'),
          coalesce(array_agg(t.id ORDER BY t.ord) FILTER (WHERE NOT t.busy), '{}') INTO open_ids, work
        FROM (SELECT u.id, u.ord, EXISTS (SELECT 1 FROM app.operations AS o WHERE o.workspace_id = v.workspace_id
              AND o.target_kind = 'variant' AND coalesce(o.variant_id, o.reply_target_id, o.moderation_target_id) = v.id
              AND o.state <> ALL (ARRAY['published', 'failed', 'cancelled', 'missed', 'superseded_after_unknown_outcome'])) AS busy
          FROM unnest(work) WITH ORDINALITY AS u (id, ord) JOIN app.post_variants AS v ON v.id = u.id) AS t;
      -- Asked once for the batch and kept in its order, which is the order the grants below are taken in.
      SELECT coalesce(array_agg(u.id ORDER BY u.ord), '{}') INTO need_ids
        FROM unnest(work) WITH ORDINALITY AS u (id, ord)
        WHERE u.id = ANY (ARRAY(SELECT app.approval_needing_grant(work)));
      FOR r IN
        SELECT v.id AS vid, v.workspace_id AS ws, v.frozen_version_id FROM unnest(need_ids) WITH ORDINALITY AS u (id, ord)
          JOIN app.post_variants AS v ON v.id = u.id ORDER BY u.ord
      LOOP
        SELECT c.blocked, c.grant_id INTO gate FROM app.approval_admission_check(r.ws, r.vid, 'publish') AS c;
        IF gate.blocked THEN
          -- Named in the answer: a call that only sends posts back has still taken them off the line.
          back_ids := back_ids || r.vid;
          SELECT coalesce(array_agg(t.id ORDER BY t.ord), '{}') INTO work FROM unnest(work) WITH ORDINALITY AS t (id, ord)
            WHERE t.id <> r.vid;
        ELSE
          PERFORM app.approval_take_grant(r.ws, r.vid, 'publish', r.frozen_version_id, 0, gate.grant_id);
          grant_vars := grant_vars || r.vid;
          grant_ids := grant_ids || gate.grant_id;
        END IF;
      END LOOP;
      PERFORM c.id FROM app.channels AS c
        WHERE c.id = ANY (ARRAY(SELECT v.channel_id FROM app.post_variants AS v WHERE v.id = ANY (work)))
        ORDER BY c.id FOR SHARE;
      SELECT coalesce(jsonb_agg(jsonb_build_object('vid', v.id, 'ws', v.workspace_id, 'pos', m.ord - 1,
          'mid', CASE WHEN m.item ->> 'media_id' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
            THEN m.item ->> 'media_id' END,
          'profile', app.sent_profile(pv.snapshot, v.channel_id, v.locale, m.item ->> 'media_id'))), '[]') INTO mitems
        FROM (SELECT v.id, v.workspace_id, v.channel_id, v.locale, v.frozen_version_id FROM app.post_variants AS v
              WHERE v.id = ANY (work) AND v.id <> ALL (late_ids) OFFSET 0) AS v
          JOIN app.post_versions AS pv ON pv.workspace_id = v.workspace_id AND pv.id = v.frozen_version_id
          CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(pv.snapshot -> 'draft' -> 'variants') = 'array'
            THEN pv.snapshot -> 'draft' -> 'variants' ELSE '[]'::jsonb END) AS dv (item)
          CROSS JOIN LATERAL jsonb_array_elements(app.sent_media(dv.item)) WITH ORDINALITY AS m (item, ord)
        WHERE lower(dv.item ->> 'channel_id') = v.channel_id::text AND dv.item ->> 'locale' IS NOT DISTINCT FROM v.locale;
      PERFORM a.id FROM app.media_assets AS a
        WHERE (a.workspace_id, a.id) IN (SELECT x.ws, x.mid
          FROM jsonb_to_recordset(mitems) AS x (vid uuid, ws uuid, pos integer, mid uuid) WHERE x.mid IS NOT NULL)
        ORDER BY a.id FOR SHARE OF a;
      SELECT coalesce(array_agg(DISTINCT x.vid), '{}') INTO bad_ids
        FROM jsonb_to_recordset(mitems) AS x (vid uuid, ws uuid, pos integer, mid uuid, profile text)
        WHERE x.mid IS NULL OR NOT EXISTS (SELECT 1 FROM app.media_assets AS a
          JOIN app.media_derivatives AS d ON d.workspace_id = a.workspace_id AND d.media_id = a.id
            AND d.profile = x.profile AND d.state = 'ready'
          WHERE a.workspace_id = x.ws AND a.id = x.mid AND a.state = 'ready');
      SELECT coalesce(array_agg(t.id ORDER BY t.ord), '{}') INTO work FROM unnest(work) WITH ORDINALITY AS t (id, ord)
        WHERE t.id <> ALL (bad_ids);
      -- The batch's targets are read by their own ids first, so that no plan finds them through their workspace.
      WITH batch AS MATERIALIZED (
        SELECT u.ord, v.id, v.workspace_id, v.post_id, v.channel_id, v.frozen_version_id, v.due_at, v.publish_now
          FROM unnest(work) WITH ORDINALITY AS u (id, ord)
          JOIN app.post_variants AS v ON v.id = u.id),
      ins AS (
        INSERT INTO app.operations (id, workspace_id, variant_id, channel_id, provider_id, queue, kind, part_index, state,
            reason_code, due_at, lateness_deadline, next_attempt_at, blocked_since, idempotency_marker, requested_by,
            lease_seconds, priority, approval_grant_id, frozen_version_id, frozen_snapshot_hash, last_actor)
          SELECT uuidv7(), v.workspace_id, v.id, v.channel_id, c.provider_id, 'publish.' || c.provider_id, 'publish', 0,
              s.st, s.reason, v.due_at,
              app.ledger_window_start(v.workspace_id, v.id, v.due_at, v.publish_now) + w.lateness_tolerance, v.due_at,
              CASE WHEN s.st = 'blocked_reconnect' THEN now_ts END, 'admit-' || uuidv7()::text, p.author_id,
              (p_providers -> c.provider_id -> 'lease_seconds' ->> 'publish')::integer, coalesce(v.publish_now, false),
              gm.gid, pv.id, pv.snapshot_hash, 'S'
            FROM batch AS v
              -- Fenced, or the planner carries the workspace over and reads all of its posts for these few.
              CROSS JOIN LATERAL (SELECT p.author_id FROM app.posts AS p
                WHERE p.workspace_id = v.workspace_id AND p.id = v.post_id OFFSET 0) AS p
              CROSS JOIN LATERAL (SELECT c.provider_id, c.connection_state FROM app.channels AS c
                WHERE c.workspace_id = v.workspace_id AND c.id = v.channel_id OFFSET 0) AS c
              JOIN app.workspaces AS w ON w.id = v.workspace_id
              LEFT JOIN app.post_versions AS pv ON pv.workspace_id = v.workspace_id AND pv.id = v.frozen_version_id
              LEFT JOIN unnest(grant_vars, grant_ids) AS gm (vid, gid) ON gm.vid = v.id
              CROSS JOIN LATERAL (SELECT CASE WHEN v.id = ANY (late_ids) THEN 'missed'
                  WHEN c.connection_state = 'connected' THEN 'pending' WHEN c.connection_state = 'disabled' THEN 'paused'
                  ELSE 'blocked_reconnect' END AS st,
                CASE WHEN v.id = ANY (late_ids) THEN
                    CASE WHEN app.copy_failed(v.workspace_id, v.id, v.frozen_version_id) THEN 'media_copy_failed' END
                  WHEN c.connection_state = 'connected' THEN NULL
                  WHEN c.connection_state = 'disabled' THEN 'channel_disabled' ELSE 'pending' END AS reason) AS s
            ORDER BY v.ord
          ON CONFLICT (workspace_id, target_kind, COALESCE(variant_id, reply_target_id, moderation_target_id))
            WHERE state <> ALL (ARRAY['published', 'failed', 'cancelled', 'missed', 'superseded_after_unknown_outcome'])
            DO NOTHING
          RETURNING id)
      SELECT coalesce(array_agg(i.id), '{}') INTO new_ops FROM ins AS i;
      IF EXISTS (SELECT 1 FROM app.approval_needing_grant(ARRAY(SELECT o.variant_id FROM app.operations AS o
            WHERE o.id = ANY (new_ops) AND o.approval_grant_id IS NULL))) THEN
        RAISE EXCEPTION 'approval: grant_required' USING ERRCODE = 'SH409';
      END IF;
      FOR r IN
        SELECT o.id AS oid, o.workspace_id AS ws, o.approval_grant_id AS gid FROM app.operations AS o
          WHERE o.id = ANY (new_ops) AND o.approval_grant_id IS NOT NULL ORDER BY o.id
      LOOP
        PERFORM app.approval_consume_grant(r.ws, r.gid, r.oid);
      END LOOP;
      SELECT count(*) INTO expected FROM jsonb_to_recordset(mitems) AS x (vid uuid, ws uuid, pos integer, mid uuid)
        JOIN app.operations AS o ON o.workspace_id = x.ws AND o.variant_id = x.vid AND o.id = ANY (new_ops);
      INSERT INTO app.operation_media (workspace_id, operation_id, position, media_id, derivative_id, derivative_sha256)
        SELECT x.ws, o.id, x.pos, x.mid, d.id, d.sha256
          FROM jsonb_to_recordset(mitems) AS x (vid uuid, ws uuid, pos integer, mid uuid, profile text)
            JOIN app.operations AS o ON o.workspace_id = x.ws AND o.variant_id = x.vid AND o.id = ANY (new_ops)
            JOIN app.media_assets AS a ON a.workspace_id = x.ws AND a.id = x.mid AND a.state = 'ready'
            JOIN app.media_derivatives AS d ON d.workspace_id = a.workspace_id AND d.media_id = a.id
              AND d.profile = x.profile AND d.state = 'ready';
      GET DIAGNOSTICS written = ROW_COUNT;
      IF written <> expected THEN
        RAISE EXCEPTION 'resolve_operation: media_unavailable' USING ERRCODE = 'SH422';
      END IF;
      INSERT INTO app.usage_reservations (workspace_id, organization_id, operation_id, key, amount)
        SELECT o.workspace_id, w.organization_id, o.id, 'posts_per_month', 1 FROM app.operations AS o
          JOIN app.workspaces AS w ON w.id = o.workspace_id WHERE o.id = ANY (new_ops) AND o.state <> 'missed';
      INSERT INTO app.outbox (workspace_id, type, payload)
        SELECT o.workspace_id, CASE WHEN o.state = 'missed' THEN 'operation.missed' ELSE 'operation.admitted' END,
            jsonb_build_object('operation_id', o.id, 'state', o.state)
          FROM app.operations AS o WHERE o.id = ANY (new_ops);
      UPDATE app.post_variants AS v SET publish_now = false,
          schedule_state = CASE WHEN o.state = 'missed' THEN v.schedule_state
            WHEN o.state IN ('blocked_reconnect', 'paused') THEN 'held' ELSE 'in_progress' END
        FROM app.operations AS o
        -- By id alone: a condition on the workspace would give the plan a way through all of its targets.
        WHERE o.id = ANY (new_ops) AND v.id = ANY (work) AND v.id = o.variant_id AND (o.state <> 'missed' OR v.publish_now);
      SELECT coalesce(array_agg(t.id), '{}') INTO refused_ids FROM unnest(work) AS t (id)
        WHERE t.id <> ALL (SELECT o.variant_id FROM app.operations AS o WHERE o.id = ANY (new_ops));
      refused_ids := open_ids || refused_ids;
      UPDATE app.post_variants AS v SET admit_skip_until = now_ts + interval '5 minutes' WHERE v.id = ANY (refused_ids);
      SELECT coalesce(jsonb_agg(to_jsonb(q) ORDER BY q.ord), '[]') INTO buf FROM (
        SELECT o.id AS operation_id, o.workspace_id, 'publish.' || o.provider_id AS queue, o.state, o.variant_id,
            NULL::text AS reason,
            CASE WHEN o.state = 'pending' AND o.next_attempt_at > clock_timestamp() THEN o.next_attempt_at END AS wake_at,
            array_position(vset, o.variant_id) AS ord
          FROM app.operations AS o WHERE o.id = ANY (new_ops)
        UNION ALL
        SELECT NULL::uuid, v.workspace_id, NULL::text, 'refused', v.id, 'target_in_flight', NULL::timestamp with time zone,
            array_position(vset, v.id)
          FROM app.post_variants AS v WHERE v.id = ANY (refused_ids)
        UNION ALL
        SELECT NULL::uuid, v.workspace_id, NULL::text, 'needs_approval', v.id, NULL::text, NULL::timestamp with time zone,
            array_position(vset, v.id)
          FROM app.post_variants AS v WHERE v.id = ANY (back_ids)) AS q;
    END IF;
  EXCEPTION
    WHEN unique_violation OR SQLSTATE 'SH409' OR SQLSTATE 'SH422' THEN
      fallback := true;
  END;
  IF NOT fallback THEN
    RETURN QUERY SELECT j.operation_id, j.workspace_id, j.queue, j.state, j.variant_id, j.reason, j.wake_at
      FROM jsonb_to_recordset(buf) AS j (operation_id uuid, workspace_id uuid, queue text, state text, variant_id uuid,
        reason text, wake_at timestamp with time zone);
  END IF;
  IF fallback THEN
  SET LOCAL enable_sort TO off;
  FOR r IN
    SELECT v.id AS vid, v.workspace_id AS ws, v.channel_id, v.due_at, v.publish_now, v.frozen_version_id, c.provider_id,
        p.author_id, v.post_id
      FROM app.post_variants AS v
      CROSS JOIN LATERAL (SELECT w.lateness_tolerance FROM app.workspaces AS w
        WHERE w.id = v.workspace_id AND w.archived_at IS NULL AND w.restore_hold_at IS NULL OFFSET 0) AS w
      CROSS JOIN LATERAL (SELECT p.queue_id, p.queue_slot_at, p.author_id FROM app.posts AS p
        WHERE p.workspace_id = v.workspace_id AND p.id = v.post_id AND p.deleted_at IS NULL AND p.status <> 'archived'
        OFFSET 0) AS p
      CROSS JOIN LATERAL (SELECT c.provider_id FROM app.channels AS c
        WHERE c.workspace_id = v.workspace_id AND c.id = v.channel_id OFFSET 0) AS c
      WHERE v.schedule_state = 'scheduled' AND v.due_at IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM app.queues AS q WHERE q.workspace_id = v.workspace_id AND q.id = p.queue_id
          AND q.paused_at IS NOT NULL AND p.queue_slot_at = v.due_at)
        AND v.held_at IS NULL AND v.restore_held_at IS NULL
        AND (v.admit_skip_until IS NULL OR v.admit_skip_until <= clock_timestamp())
        AND jsonb_exists(p_providers, c.provider_id)
        AND v.due_at <= latest_due
        AND v.due_at <= clock_timestamp() + make_interval(secs => (p_providers -> c.provider_id ->> 'margin_seconds')::float8)
        AND (clock_timestamp() > app.ledger_window_start(v.workspace_id, v.id, v.due_at, v.publish_now) + w.lateness_tolerance
          OR NOT app.variant_held(v.workspace_id, v.id, v.frozen_version_id))
      ORDER BY v.due_at, v.id LIMIT p_limit FOR UPDATE OF v SKIP LOCKED
  LOOP
    SET LOCAL enable_sort TO DEFAULT;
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
      PERFORM 1 FROM app.posts AS p WHERE p.workspace_id = r.ws AND p.id = r.post_id FOR NO KEY UPDATE SKIP LOCKED;
      IF NOT FOUND THEN
        CONTINUE;
      END IF;
      SELECT w.lateness_tolerance INTO tolerance FROM app.workspaces AS w WHERE w.id = r.ws;
      late := clock_timestamp() > app.ledger_window_start(r.ws, r.vid, r.due_at, r.publish_now) + tolerance
        OR (r.due_at <= clock_timestamp() AND app.copy_failed(r.ws, r.vid, r.frozen_version_id));
      SELECT c.blocked, c.grant_id INTO gate FROM app.approval_admission_check(r.ws, r.vid, 'publish') AS c;
      IF gate.blocked THEN
        operation_id := NULL; workspace_id := r.ws; queue := NULL; state := 'needs_approval'; variant_id := r.vid;
        reason := NULL; wake_at := NULL;
        RETURN NEXT;
        CONTINUE;
      END IF;
      secs := (p_providers -> r.provider_id -> 'lease_seconds' ->> 'publish')::integer;
      SELECT f.new_operation, f.new_state INTO new_op, st FROM app.ledger_admit_target(r.ws, r.vid, r.channel_id,
        r.provider_id, 'publish', 0, NULL, r.due_at, late, r.author_id, secs, r.frozen_version_id,
        'admit-' || uuidv7()::text, true, true, NULL, NULL, NULL, gate.grant_id) AS f;
      IF st <> 'missed' THEN
        UPDATE app.post_variants AS v
          SET schedule_state = CASE WHEN st IN ('blocked_reconnect', 'paused') THEN 'held' ELSE 'in_progress' END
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
  SET LOCAL enable_sort TO DEFAULT;
  END IF;
  FOR r IN
    SELECT v.id AS vid, v.workspace_id AS ws, v.channel_id, c.provider_id, prev.id AS prev_id,
        prev.part_index AS prev_part, prev.requested_by AS req, root.id AS root_id,
        root.frozen_version_id AS version_id, root.frozen_snapshot_hash AS hash, prev.lease_seconds AS lease,
        jsonb_exists(p_providers, c.provider_id) AS known
      FROM app.post_variants AS v
      CROSS JOIN LATERAL (SELECT w.id FROM app.workspaces AS w
        WHERE w.id = v.workspace_id AND w.archived_at IS NULL AND w.restore_hold_at IS NULL OFFSET 0) AS w
      -- The post is joined by its id alone and stays unfenced: a lock taken inside a fence would come out of order.
      JOIN app.posts AS p ON p.id = v.post_id
      CROSS JOIN LATERAL (SELECT c.provider_id FROM app.channels AS c
        WHERE c.workspace_id = v.workspace_id AND c.id = v.channel_id OFFSET 0) AS c
      JOIN LATERAL (SELECT o.id, o.part_index, o.requested_by, o.lease_seconds FROM app.operations AS o
          WHERE o.workspace_id = v.workspace_id AND o.variant_id = v.id AND o.kind = 'publish' AND o.state = 'published'
          ORDER BY o.part_index DESC LIMIT 1) AS prev ON true
      JOIN LATERAL (SELECT o.id, o.frozen_version_id, o.frozen_snapshot_hash FROM app.operations AS o
          WHERE o.workspace_id = v.workspace_id AND o.variant_id = v.id AND o.kind = 'publish' AND o.part_index = 0
            AND o.state = 'published' OFFSET 0) AS root ON true
      -- The targets being sent are named first: their number does not grow with what was sent before.
      WHERE v.id = ANY (ARRAY(SELECT g.id FROM app.post_variants AS g WHERE g.schedule_state = 'in_progress'))
        AND v.schedule_state = 'in_progress' AND v.restore_held_at IS NULL
        AND p.deleted_at IS NULL AND p.status <> 'archived'
        AND (v.admit_skip_until IS NULL OR v.admit_skip_until <= clock_timestamp())
        AND prev.part_index < jsonb_array_length(
          app.ledger_thread_parts(v.workspace_id, root.frozen_version_id, v.channel_id, v.locale))
        AND NOT EXISTS (SELECT 1 FROM app.operations AS n WHERE n.workspace_id = v.workspace_id AND n.variant_id = v.id
          AND n.kind = 'publish' AND n.part_index = prev.part_index + 1)
      ORDER BY v.id LIMIT p_limit FOR NO KEY UPDATE OF p SKIP LOCKED FOR UPDATE OF v SKIP LOCKED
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
  FOR r IN SELECT * FROM app.ledger_removals_to_continue(p_limit, p_providers)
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
$_$;

ALTER FUNCTION app.admit_due_targets(p_limit integer, p_providers jsonb) OWNER TO shoutory_definer;

-- Planned at each call: a plan made while the tables were small reads every operation at every admission.
CREATE FUNCTION app.ledger_removals_to_continue(p_limit integer, p_providers jsonb) RETURNS TABLE(did uuid, ws uuid, vid uuid, channel_id uuid, provider_id text, dqueue text, req uuid, version_id uuid, hash bytea, dlease integer, next_part integer, known boolean)
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    SET plan_cache_mode TO force_custom_plan
    AS $$
BEGIN
  RETURN QUERY
    SELECT d.id, d.workspace_id, d.variant_id, d.channel_id, d.provider_id, d.queue, d.requested_by,
        d.frozen_version_id, d.frozen_snapshot_hash, d.lease_seconds, nxt.part_index,
        jsonb_exists(p_providers, d.provider_id)
      FROM app.operations AS d
      JOIN app.post_variants AS v ON v.id = d.variant_id
      JOIN app.posts AS p ON p.id = v.post_id
      CROSS JOIN LATERAL (SELECT w.id FROM app.workspaces AS w
        WHERE w.id = d.workspace_id AND w.archived_at IS NULL AND w.restore_hold_at IS NULL OFFSET 0) AS w
      JOIN LATERAL (SELECT max(o.part_index) AS part_index FROM app.operations AS o
          WHERE o.workspace_id = d.workspace_id AND o.variant_id = d.variant_id AND o.kind = 'publish'
            AND o.state = 'published' AND o.part_index < d.part_index) AS nxt ON nxt.part_index IS NOT NULL
      WHERE d.kind = 'delete' AND d.state = 'published' AND d.part_index > 0 AND v.presence = 'removal_pending'
        AND v.restore_held_at IS NULL AND (v.admit_skip_until IS NULL OR v.admit_skip_until <= clock_timestamp())
        AND NOT EXISTS (SELECT 1 FROM app.operations AS n WHERE n.workspace_id = d.workspace_id
          AND n.depends_on_operation_id = d.id)
      ORDER BY d.id LIMIT p_limit FOR NO KEY UPDATE OF p SKIP LOCKED FOR UPDATE OF v SKIP LOCKED;
END
$$;

ALTER FUNCTION app.ledger_removals_to_continue(p_limit integer, p_providers jsonb) OWNER TO shoutory_definer;

CREATE FUNCTION app.claim_operations(p_queue text, p_limit integer, p_owner text) RETURNS TABLE(id uuid, workspace_id uuid, fencing_token bigint, lease_expires_at timestamp with time zone, kind text, state text)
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
        AND clock_timestamp() <= o.lateness_deadline + o.blocked_total AND c.connection_state = 'connected'
        -- An archived workspace, one marked for deletion included, sends nothing it has not started.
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

ALTER FUNCTION app.claim_operations(p_queue text, p_limit integer, p_owner text) OWNER TO shoutory_definer;

-- Gives the posts waiting behind a held one their places in the channel's line. A post's turn is counted over every
-- post that has no place yet, those another worker holds or locks included, so that each finds its own turn free.
CREATE FUNCTION app.operation_line_place(p_ws uuid, p_op uuid, p_step double precision, p_limit integer) RETURNS TABLE(wake_queue text, wake_at timestamp with time zone)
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
          AND clock_timestamp() <= o.lateness_deadline + o.blocked_total
    ), ranked AS (
      SELECT l.id, l.due_at, l.state, l.place, l.counted,
          count(*) FILTER (WHERE l.counted) OVER (ORDER BY l.due_at, l.id) AS turn
        FROM line AS l
    ), laid AS (
      -- A step for each turn after the head's place, and behind every placed post that fell due earlier.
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
    -- A row another transaction holds is left as it is: its turn stays free.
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

ALTER FUNCTION app.operation_line_place(p_ws uuid, p_op uuid, p_step double precision, p_limit integer) OWNER TO shoutory_definer;

CREATE FUNCTION app.claim_polls(p_queue text, p_limit integer, p_owner text, p_lease_seconds integer) RETURNS TABLE(id uuid, workspace_id uuid, fencing_token bigint, lease_expires_at timestamp with time zone, kind text, state text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  r record;
BEGIN
  PERFORM app.ledger_caller();
  PERFORM set_config('app.job_purpose', 'claim_polls', true);
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 500 OR p_queue IS NULL OR p_owner IS NULL
     OR char_length(p_owner) NOT BETWEEN 1 AND 128
     OR p_lease_seconds IS NULL OR p_lease_seconds NOT BETWEEN 1 AND 3600 THEN
    RAISE EXCEPTION 'claim_polls: the limit is 1 to 500, the lease 1 to 3600 seconds' USING ERRCODE = '22023';
  END IF;
  FOR r IN
    SELECT o.id AS oid, o.workspace_id AS ows FROM app.operations AS o
      WHERE o.state IN ('processing', 'provider_accepted') AND o.queue = p_queue AND o.next_check_at <= clock_timestamp()
        AND (o.lease_owner IS NULL OR o.lease_expires_at <= clock_timestamp())
      ORDER BY o.next_check_at, o.id LIMIT p_limit FOR UPDATE SKIP LOCKED
  LOOP
    UPDATE app.operations AS o SET fencing_token = o.fencing_token + 1, last_actor = 'P', lease_owner = p_owner,
        lease_expires_at = clock_timestamp() + make_interval(secs => p_lease_seconds), heartbeat_at = clock_timestamp()
      WHERE o.workspace_id = r.ows AND o.id = r.oid
      RETURNING o.id, o.workspace_id, o.fencing_token, o.lease_expires_at, o.kind, o.state
      INTO id, workspace_id, fencing_token, lease_expires_at, kind, state;
    RETURN NEXT;
  END LOOP;
  PERFORM set_config('app.job_purpose', 'ledger', true);
END
$$;

ALTER FUNCTION app.claim_polls(p_queue text, p_limit integer, p_owner text, p_lease_seconds integer) OWNER TO shoutory_definer;

CREATE FUNCTION app.claim_reconciles(p_queue text, p_limit integer, p_owner text, p_lease_seconds integer, p_class_e_kinds text[]) RETURNS TABLE(id uuid, workspace_id uuid, fencing_token bigint, lease_expires_at timestamp with time zone, kind text, state text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  r record;
BEGIN
  PERFORM app.ledger_caller();
  PERFORM set_config('app.job_purpose', 'claim_reconciles', true);
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 500 OR p_queue IS NULL OR p_owner IS NULL
     OR char_length(p_owner) NOT BETWEEN 1 AND 128
     OR p_lease_seconds IS NULL OR p_lease_seconds NOT BETWEEN 1 AND 3600 THEN
    RAISE EXCEPTION 'claim_reconciles: the limit is 1 to 500, the lease 1 to 3600 seconds' USING ERRCODE = '22023';
  END IF;
  FOR r IN
    SELECT o.id AS oid, o.workspace_id AS ows, o.fencing_token AS tok,
        o.kind = ANY (coalesce(p_class_e_kinds, ARRAY[]::text[])) AS human
      FROM app.operations AS o
      WHERE o.state = 'unknown_external_state' AND o.queue = p_queue AND o.next_check_at <= clock_timestamp()
      ORDER BY o.next_check_at, o.id LIMIT p_limit
  LOOP
    IF NOT app.ledger_lock_target(r.ows, r.oid, 'unknown_external_state', r.tok) THEN
      CONTINUE;
    END IF;
    UPDATE app.operations AS o SET state = CASE WHEN r.human THEN 'needs_human' ELSE 'reconciling' END, last_actor = 'R',
        lease_owner = CASE WHEN r.human THEN NULL ELSE p_owner END,
        lease_expires_at = CASE WHEN r.human THEN NULL ELSE clock_timestamp() + make_interval(secs => p_lease_seconds) END,
        heartbeat_at = CASE WHEN r.human THEN NULL ELSE clock_timestamp() END
      WHERE o.workspace_id = r.ows AND o.id = r.oid
      RETURNING o.id, o.workspace_id, o.fencing_token, o.lease_expires_at, o.kind, o.state
      INTO id, workspace_id, fencing_token, lease_expires_at, kind, state;
    INSERT INTO app.outbox (workspace_id, type, payload)
      VALUES (r.ows, 'operation.' || state,
        jsonb_build_object('operation_id', r.oid, 'from', 'unknown_external_state', 'to', state));
    RETURN NEXT;
  END LOOP;
  PERFORM set_config('app.job_purpose', 'ledger', true);
END
$$;

ALTER FUNCTION app.claim_reconciles(p_queue text, p_limit integer, p_owner text, p_lease_seconds integer, p_class_e_kinds text[]) OWNER TO shoutory_definer;

CREATE FUNCTION app.confirmation_candidate(p_ws uuid, p_op uuid) RETURNS TABLE(channel_id uuid, provider_id text, external_id text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  org uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'confirmation_candidate', true);
  PERFORM app.media_caller(p_ws, 1, true);
  SELECT w.organization_id INTO org FROM app.workspaces AS w WHERE w.id = p_ws;
  RETURN QUERY
    SELECT o.channel_id, o.provider_id, o.external_id FROM app.operations AS o
     WHERE o.workspace_id = p_ws AND o.id = p_op AND o.kind = 'publish' AND o.state = 'published'
       AND o.external_id IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM app.confirmed_publishes(org));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.confirmation_candidate(p_ws uuid, p_op uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.confirmed_publishes(p_org uuid) RETURNS TABLE(operation_id uuid, evidence_id uuid, post_id uuid, workspace_id uuid, confirmed_at timestamp with time zone)
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  SELECT o.id, e.id, v.post_id, o.workspace_id, e.observed_at
    FROM app.workspaces AS w
    JOIN app.operations AS o ON o.workspace_id = w.id
    JOIN app.operation_evidence AS e ON e.workspace_id = o.workspace_id AND e.operation_id = o.id
    JOIN app.post_variants AS v ON v.workspace_id = o.workspace_id AND v.id = o.variant_id
   WHERE w.organization_id = p_org AND o.kind = 'publish' AND o.state = 'published'
     AND e.kind IN ('verified', 'observed') AND e.level = 'read_back' AND e.outcome_kind = 'post'
$$;

ALTER FUNCTION app.confirmed_publishes(p_org uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.confirming_operations(p_ws uuid) RETURNS TABLE(operation_id uuid)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  org uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'confirming_operations', true);
  PERFORM app.media_caller(p_ws, 1, true);
  SELECT w.organization_id INTO org FROM app.workspaces AS w WHERE w.id = p_ws;
  RETURN QUERY
    SELECT o.id FROM app.operations AS o
     WHERE o.workspace_id = p_ws AND o.kind = 'publish' AND o.state = 'published' AND o.external_id IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM app.confirmed_publishes(org))
       AND EXISTS (SELECT 1 FROM app.outbox AS x
                    WHERE x.workspace_id = p_ws AND x.type = 'operation.published'
                      AND x.payload ->> 'operation_id' = o.id::text
                      AND x.dispatched_at IS NULL AND x.dead_at IS NULL);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.confirming_operations(p_ws uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.first_post_confirmed(p_ws uuid) RETURNS TABLE(operation_id uuid, evidence_id uuid, post_id uuid, confirmed_at timestamp with time zone)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  org uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'first_post_confirmed', true);
  PERFORM app.media_caller(p_ws, 1, true);
  SELECT w.organization_id INTO org FROM app.workspaces AS w WHERE w.id = p_ws;
  RETURN QUERY
    SELECT c.operation_id, c.evidence_id, c.post_id, c.confirmed_at FROM app.confirmed_publishes(org) AS c
     ORDER BY c.confirmed_at, c.evidence_id LIMIT 1;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.first_post_confirmed(p_ws uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.ledger_add_evidence(workspace_id uuid, operation_id uuid, part integer, kind text, level text, outcome_kind text, refs jsonb) RETURNS uuid
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  new_id constant uuid := uuidv7();
BEGIN
  IF ledger_add_evidence.level IS NULL OR ledger_add_evidence.level = 'human' THEN
    RAISE EXCEPTION 'ledger: evidence of level human is the resolver''s' USING ERRCODE = '22023';
  END IF;
  IF jsonb_typeof(ledger_add_evidence.refs) IS DISTINCT FROM 'object'
     OR NOT jsonb_exists(ledger_add_evidence.refs, 'source')
     OR EXISTS (SELECT 1 FROM jsonb_object_keys(ledger_add_evidence.refs) AS k
       WHERE k <> ALL (ARRAY['external_id', 'permalink', 'source'])) THEN
    RAISE EXCEPTION 'ledger: the references of evidence are source, external_id and permalink' USING ERRCODE = '22023';
  END IF;
  INSERT INTO app.operation_evidence (id, workspace_id, operation_id, part_index, kind, level, outcome_kind, external_id,
      permalink, source)
    VALUES (new_id, ledger_add_evidence.workspace_id, ledger_add_evidence.operation_id, ledger_add_evidence.part,
      ledger_add_evidence.kind, ledger_add_evidence.level, ledger_add_evidence.outcome_kind,
      ledger_add_evidence.refs ->> 'external_id', ledger_add_evidence.refs ->> 'permalink',
      ledger_add_evidence.refs ->> 'source');
  RETURN new_id;
END
$$;

ALTER FUNCTION app.ledger_add_evidence(workspace_id uuid, operation_id uuid, part integer, kind text, level text, outcome_kind text, refs jsonb) OWNER TO shoutory_definer;

CREATE FUNCTION app.ledger_admit_target(p_ws uuid, p_variant uuid, p_channel uuid, p_provider text, p_kind text, p_part integer, p_parent uuid, p_due timestamp with time zone, p_missed boolean, p_requested_by uuid, p_lease integer, p_version uuid, p_marker text, p_pin boolean, p_reserve boolean, p_audit text, p_request text, p_ip bytea, p_grant uuid) RETURNS TABLE(new_operation uuid, new_state text)
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  tolerance interval;
  org uuid;
  ch text;
  st text;
  op_reason text;
  digest bytea;
  frozen uuid;
  first_now boolean;
  opens timestamptz := p_due;
BEGIN
  IF p_kind = 'publish' AND p_part = 0 THEN
    SELECT app.ledger_window_start(p_ws, p_variant, p_due, v.publish_now) INTO opens FROM app.post_variants AS v
      WHERE v.workspace_id = p_ws AND v.id = p_variant;
    UPDATE app.post_variants AS v SET publish_now = false
      WHERE v.workspace_id = p_ws AND v.id = p_variant AND v.publish_now
      RETURNING true INTO first_now;
  END IF;
  PERFORM app.approval_take_grant(p_ws, p_variant, p_kind, p_version, p_part, p_grant, p_requested_by);
  SELECT w.lateness_tolerance, w.organization_id INTO tolerance, org FROM app.workspaces AS w WHERE w.id = p_ws;
  SELECT c.connection_state INTO ch FROM app.channels AS c WHERE c.workspace_id = p_ws AND c.id = p_channel FOR SHARE;
  IF p_missed THEN
    st := 'missed';
    op_reason := CASE WHEN app.copy_failed(p_ws, p_variant, p_version) THEN 'media_copy_failed' END;
  ELSIF ch = 'connected' THEN
    st := 'pending';
  ELSIF ch = 'disabled' THEN
    st := 'paused'; op_reason := 'channel_disabled';
  ELSE
    st := 'blocked_reconnect'; op_reason := 'pending';
  END IF;
  SELECT pv.snapshot_hash INTO digest FROM app.post_versions AS pv WHERE pv.workspace_id = p_ws AND pv.id = p_version;
  frozen := CASE WHEN digest IS NOT NULL THEN p_version END;
  new_operation := app.operation_insert(p_ws, jsonb_strip_nulls(jsonb_build_object(
    'variant_id', p_variant, 'channel_id', p_channel, 'provider_id', p_provider, 'queue', 'publish.' || p_provider,
    'kind', p_kind, 'part_index', p_part, 'depends_on_operation_id', p_parent, 'state', st, 'reason_code', op_reason,
    'due_at', p_due, 'lateness_deadline', opens + tolerance, 'next_attempt_at', p_due,
    'blocked_since', CASE WHEN st = 'blocked_reconnect' THEN clock_timestamp() END,
    'idempotency_marker', p_marker, 'requested_by', p_requested_by, 'lease_seconds', p_lease,
    'priority', coalesce(first_now, false), 'approval_grant_id', p_grant,
    'frozen_version_id', frozen, 'frozen_snapshot_hash', encode(digest, 'hex'))), 'S');
  IF p_grant IS NOT NULL THEN
    PERFORM app.approval_consume_grant(p_ws, p_grant, new_operation);
  END IF;
  IF st <> 'missed' THEN
    IF p_pin THEN
      PERFORM app.operation_media_lock(p_ws, frozen, new_operation);
      PERFORM app.operation_media_pin(p_ws, new_operation, frozen);
    END IF;
    IF p_reserve THEN
      INSERT INTO app.usage_reservations (workspace_id, organization_id, operation_id, key, amount)
        VALUES (p_ws, org, new_operation, 'posts_per_month', 1);
    END IF;
  END IF;
  INSERT INTO app.outbox (workspace_id, type, payload)
    VALUES (p_ws, CASE WHEN st = 'missed' THEN 'operation.missed' ELSE 'operation.admitted' END,
      jsonb_build_object('operation_id', new_operation, 'state', st));
  IF p_audit IS NOT NULL THEN
    PERFORM app.audit_insert(p_audit, 'operation', new_operation::text, p_request, p_ip,
      jsonb_build_object('kind', p_kind, 'variant_id', p_variant));
  END IF;
  new_state := st;
  RETURN NEXT;
END
$$;

ALTER FUNCTION app.ledger_admit_target(p_ws uuid, p_variant uuid, p_channel uuid, p_provider text, p_kind text, p_part integer, p_parent uuid, p_due timestamp with time zone, p_missed boolean, p_requested_by uuid, p_lease integer, p_version uuid, p_marker text, p_pin boolean, p_reserve boolean, p_audit text, p_request text, p_ip bytea, p_grant uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.ledger_caller() RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR app.job_purpose() IS DISTINCT FROM 'ledger' THEN
    RAISE EXCEPTION 'ledger: refused' USING ERRCODE = '42501';
  END IF;
END
$$;

ALTER FUNCTION app.ledger_caller() OWNER TO shoutory_definer;

CREATE FUNCTION app.ledger_due_move(p_ws uuid, p_id uuid) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  was text;
  entered text;
BEGIN
  PERFORM app.ledger_prelock(p_ws, p_id);
  SELECT o.state, CASE WHEN o.effect = 'none' AND clock_timestamp() > o.lateness_deadline + o.blocked_total
      THEN 'missed' ELSE 'pending' END INTO was, entered
    FROM app.operations AS o WHERE o.workspace_id = p_ws AND o.id = p_id;
  UPDATE app.operations AS o SET
      state = entered, last_actor = 'S',
      reason_code = CASE WHEN entered = 'missed' AND o.kind = 'publish'
          AND (SELECT r.last_refused FROM app.ledger_refusals(p_ws, p_id) AS r) THEN 'provider_not_accepting' END,
      queue = CASE WHEN o.state = 'retry_wait' THEN 'publish.' || o.provider_id ELSE o.queue END
    WHERE o.workspace_id = p_ws AND o.id = p_id;
  INSERT INTO app.outbox (workspace_id, type, payload)
    VALUES (p_ws, 'operation.' || entered, jsonb_build_object('operation_id', p_id, 'from', was, 'to', entered));
END
$$;

ALTER FUNCTION app.ledger_due_move(p_ws uuid, p_id uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.ledger_guard() RETURNS trigger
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
  -- A send a person says went out is written already published.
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

ALTER FUNCTION app.ledger_guard() OWNER TO shoutory_definer;

CREATE FUNCTION app.ledger_insert_follow_up(p_ws uuid, p_variant uuid, p_channel uuid, p_provider text, p_queue text, p_kind text, p_part integer, p_parent uuid, p_marker text, p_requested_by uuid, p_lease integer, p_version uuid, p_hash bytea, p_refused boolean) RETURNS TABLE(new_operation uuid, new_state text)
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  tolerance interval;
  ch text;
  st text;
  op_reason text;
  -- One value for the due time and the first attempt: a later attempt time marks a row that was held back.
  due timestamptz;
BEGIN
  PERFORM 1 FROM app.post_variants AS v WHERE v.workspace_id = p_ws AND v.id = p_variant FOR NO KEY UPDATE;
  SELECT w.lateness_tolerance INTO tolerance FROM app.workspaces AS w WHERE w.id = p_ws;
  SELECT c.connection_state INTO ch FROM app.channels AS c WHERE c.workspace_id = p_ws AND c.id = p_channel FOR SHARE;
  IF p_refused THEN
    st := 'missed';
  ELSIF ch = 'connected' THEN
    st := 'pending';
  ELSIF ch = 'disabled' THEN
    st := 'paused'; op_reason := 'channel_disabled';
  ELSE
    st := 'blocked_reconnect'; op_reason := 'pending';
  END IF;
  due := clock_timestamp();
  new_operation := app.operation_insert(p_ws, jsonb_strip_nulls(jsonb_build_object(
    'variant_id', p_variant, 'channel_id', p_channel, 'provider_id', p_provider, 'queue', p_queue, 'kind', p_kind,
    'part_index', p_part, 'depends_on_operation_id', p_parent, 'state', st, 'reason_code', op_reason,
    'due_at', due, 'lateness_deadline', due + tolerance, 'next_attempt_at', due,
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

ALTER FUNCTION app.ledger_insert_follow_up(p_ws uuid, p_variant uuid, p_channel uuid, p_provider text, p_queue text, p_kind text, p_part integer, p_parent uuid, p_marker text, p_requested_by uuid, p_lease integer, p_version uuid, p_hash bytea, p_refused boolean) OWNER TO shoutory_definer;

CREATE FUNCTION app.ledger_lock_target(p_ws uuid, p_op uuid, p_state text, p_token bigint) RETURNS boolean
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  held boolean;
BEGIN
  PERFORM set_config('app.job_purpose', 'ledger_prelock', true);
  PERFORM 1 FROM app.posts AS p
    JOIN app.post_variants AS v ON v.workspace_id = p.workspace_id AND v.post_id = p.id
    JOIN app.operations AS o ON o.workspace_id = v.workspace_id AND o.variant_id = v.id
    WHERE o.workspace_id = p_ws AND o.id = p_op AND o.state = p_state AND o.fencing_token = p_token
    FOR NO KEY UPDATE OF p, v, o SKIP LOCKED;
  held := FOUND;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN held;
END
$$;

ALTER FUNCTION app.ledger_lock_target(p_ws uuid, p_op uuid, p_state text, p_token bigint) OWNER TO shoutory_definer;

-- The sends and uploads of an operation that the network did not take, for its limit or because the call never left:
-- how many sends, how many uploads, and whether the latest of either was one. A call our own stop cut says nothing of
-- the network, and neither does a preparation that named no error and either never ended or had no file
-- uploaded. Only a send uses up a try, so only the sends are taken from the tries.
CREATE FUNCTION app.ledger_refusals(p_ws uuid, p_op uuid, OUT refused integer, OUT refused_uploads integer,
    OUT last_refused boolean)
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  SELECT (count(*) FILTER (WHERE s.refused AND s.step = 'commit'))::integer,
      (count(*) FILTER (WHERE s.refused AND s.step = 'prepare'))::integer,
      coalesce((array_agg(s.refused ORDER BY s.attempt_no DESC) FILTER (WHERE NOT s.silent))[1], false)
    FROM (SELECT a.attempt_no, a.step,
          coalesce(a.error_class = 'stopped', false)
          OR (a.step = 'prepare' AND a.error_class IS NULL
            AND (a.finished_at IS NULL OR NOT EXISTS (SELECT 1 FROM app.operations AS o
              WHERE o.workspace_id = p_ws AND o.id = p_op
              AND jsonb_array_length(coalesce(o.provider_refs -> 'media', '[]'::jsonb)) > 0))) AS silent,
          a.finished_at IS NOT NULL AND a.effect = 'none'
          AND coalesce(a.error_class IN ('rate_limited', 'retryable_before_send'), false) AS refused
        FROM app.operation_attempts AS a
        WHERE a.workspace_id = p_ws AND a.operation_id = p_op AND a.step IN ('prepare', 'commit')) AS s
$$;

ALTER FUNCTION app.ledger_refusals(p_ws uuid, p_op uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.ledger_prelock(p_ws uuid, p_op uuid) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  pid uuid;
  vid uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'ledger_prelock', true);
  SELECT v.post_id, o.variant_id INTO pid, vid FROM app.operations AS o
    JOIN app.post_variants AS v ON v.workspace_id = o.workspace_id AND v.id = o.variant_id
    WHERE o.workspace_id = p_ws AND o.id = p_op;
  IF FOUND THEN
    PERFORM 1 FROM app.posts AS p WHERE p.workspace_id = p_ws AND p.id = pid FOR NO KEY UPDATE;
    PERFORM 1 FROM app.post_variants AS v WHERE v.workspace_id = p_ws AND v.id = vid FOR NO KEY UPDATE;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.ledger_prelock(p_ws uuid, p_op uuid) OWNER TO shoutory_definer;

-- Proof that a send made its post speaks for the whole part, the variant and part index of a publish operation.
-- Each call is planned for the tables as they are: a plan kept from when they were small reads them whole, and every
-- commit step of every send asks this.
CREATE FUNCTION app.ledger_part_proven(p_ws uuid, p_op uuid) RETURNS boolean
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    SET plan_cache_mode TO force_custom_plan
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  mine record;
  others uuid[];
  held boolean := false;
BEGIN
  PERFORM set_config('app.job_purpose', 'record_evidence', true);
  -- One step at a time, each by key: the operation, the other sends of its part, then the proof of those alone.
  SELECT o.variant_id, o.part_index INTO mine FROM app.operations AS o
    WHERE o.workspace_id = p_ws AND o.id = p_op AND o.kind = 'publish';
  IF FOUND THEN
    others := ARRAY(SELECT o.id FROM app.operations AS o
      WHERE o.workspace_id = p_ws AND o.variant_id = mine.variant_id AND o.part_index = mine.part_index
        AND o.kind = 'publish' AND o.id <> p_op);
    IF cardinality(others) > 0 THEN
      held := EXISTS (SELECT 1 FROM app.operation_evidence AS e
        WHERE e.workspace_id = p_ws AND e.operation_id = ANY (others)
          AND e.kind IN ('accepted', 'verified', 'observed') AND e.outcome_kind IN ('post', 'draft_delivered'));
    END IF;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN held;
END
$$;

ALTER FUNCTION app.ledger_part_proven(p_ws uuid, p_op uuid) OWNER TO shoutory_definer;

-- A writer of one operation of a proven part takes all of them first, by id. The caller holds the post and the variant.
CREATE FUNCTION app.ledger_lock_part(p_ws uuid, p_op uuid) RETURNS boolean
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    SET plan_cache_mode TO force_custom_plan
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF NOT app.ledger_part_proven(p_ws, p_op) THEN
    RETURN false;
  END IF;
  PERFORM set_config('app.job_purpose', 'record_evidence', true);
  PERFORM 1 FROM app.operations AS o
    WHERE o.workspace_id = p_ws AND o.kind = 'publish'
      AND (o.variant_id, o.part_index) = (SELECT m.variant_id, m.part_index FROM app.operations AS m
        WHERE m.workspace_id = p_ws AND m.id = p_op)
    ORDER BY o.id FOR NO KEY UPDATE;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN true;
END
$$;

ALTER FUNCTION app.ledger_lock_part(p_ws uuid, p_op uuid) OWNER TO shoutory_definer;

-- What holds for a part once one of its sends is proven: whatever waits to send it stops, and a proven send that was
-- given up on becomes the published one. A send that is out is left until it ends, when this runs again. The caller
-- holds the post, the variant and the part's operations. Proof that arrives takes the variant out of any approval
-- between the two halves, so it asks for the stop alone first.
CREATE FUNCTION app.ledger_apply_part_proof(p_ws uuid, p_op uuid, p_publish boolean DEFAULT true) RETURNS TABLE(stopped integer, published_id uuid)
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
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN NEXT;
END
$$;

ALTER FUNCTION app.ledger_apply_part_proof(p_ws uuid, p_op uuid, p_publish boolean) OWNER TO shoutory_definer;

CREATE FUNCTION app.ledger_rollup(p_ws uuid, p_variant uuid, p_fired text) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  pid uuid;
  vchannel uuid;
  vlocale text;
  live boolean;
  held boolean;
  sent integer;
  top integer;
  cut boolean;
  more boolean;
  root uuid;
  root_version uuid;
  ext text;
  done_at timestamptz;
  link text;
  vstate text;
  targets integer;
  pub integer;
  away integer;
  broken integer;
  stuck boolean;
  busy boolean;
  pstatus text;
  wrote integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'operation_rollup', true);
  SELECT v.post_id, v.channel_id, v.locale INTO pid, vchannel, vlocale
    FROM app.post_variants AS v WHERE v.workspace_id = p_ws AND v.id = p_variant;
  IF NOT FOUND THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN;
  END IF;
  SELECT coalesce(bool_or(o.state NOT IN ('published', 'failed', 'cancelled', 'missed', 'superseded_after_unknown_outcome')), false),
      coalesce(bool_or(o.state IN ('needs_human', 'unverified', 'blocked_reconnect', 'paused')), false),
      count(*) FILTER (WHERE o.state = 'published'),
      coalesce(max(o.part_index) FILTER (WHERE o.state = 'published'), -1),
      coalesce(bool_or(o.part_index > 0 AND o.state IN ('failed', 'cancelled', 'missed', 'superseded_after_unknown_outcome')
        AND NOT EXISTS (SELECT 1 FROM app.operations AS d WHERE d.workspace_id = p_ws AND d.variant_id = p_variant
          AND d.kind = 'publish' AND d.part_index = o.part_index AND d.state = 'published')), false)
    INTO live, held, sent, top, cut FROM app.operations AS o
    WHERE o.workspace_id = p_ws AND o.variant_id = p_variant AND o.kind = 'publish';
  SELECT o.id, o.external_id, o.settled_at, o.frozen_version_id INTO root, ext, done_at, root_version
    FROM app.operations AS o
    WHERE o.workspace_id = p_ws AND o.variant_id = p_variant AND o.kind = 'publish' AND o.state = 'published'
      AND o.part_index = 0
    ORDER BY o.settled_at DESC LIMIT 1;
  SELECT e.permalink INTO link FROM app.operation_evidence AS e
    WHERE e.workspace_id = p_ws AND e.operation_id = root AND e.permalink IS NOT NULL
    ORDER BY e.observed_at DESC LIMIT 1;
  more := root IS NOT NULL AND NOT cut
    AND top < jsonb_array_length(app.ledger_thread_parts(p_ws, root_version, vchannel, vlocale));
  vstate := CASE WHEN live THEN CASE WHEN held THEN 'held' ELSE 'in_progress' END
    WHEN more THEN 'in_progress'
    WHEN sent > 0 OR p_fired IN ('published', 'failed', 'missed') THEN 'settled' ELSE 'draft' END;
  -- A row is written only when a value changes: a call that finds nothing new keeps the row and its update time.
  UPDATE app.post_variants AS v SET schedule_state = vstate,
      published_at = CASE WHEN sent > 0 THEN coalesce(v.published_at, done_at) ELSE v.published_at END,
      external_id = CASE WHEN sent > 0 THEN coalesce(ext, v.external_id) ELSE v.external_id END,
      permalink = CASE WHEN sent > 0 THEN coalesce(link, v.permalink) ELSE v.permalink END,
      updated_at = clock_timestamp()
    WHERE v.workspace_id = p_ws AND v.id = p_variant
      AND (v.schedule_state, v.published_at, v.external_id, v.permalink) IS DISTINCT FROM (vstate,
        CASE WHEN sent > 0 THEN coalesce(v.published_at, done_at) ELSE v.published_at END,
        CASE WHEN sent > 0 THEN coalesce(ext, v.external_id) ELSE v.external_id END,
        CASE WHEN sent > 0 THEN coalesce(link, v.permalink) ELSE v.permalink END);
  GET DIAGNOSTICS wrote = ROW_COUNT;
  SELECT count(*) FILTER (WHERE v.schedule_state <> 'draft'),
      count(*) FILTER (WHERE v.schedule_state = 'settled' AND v.published_at IS NOT NULL),
      count(*) FILTER (WHERE v.schedule_state = 'settled' AND v.published_at IS NOT NULL AND v.presence <> 'present'),
      coalesce(bool_or(v.schedule_state = 'held'), false),
      coalesce(bool_or(v.schedule_state IN ('scheduled', 'in_progress', 'approved', 'needs_approval')), false),
      count(*) FILTER (WHERE v.schedule_state = 'settled' AND v.published_at IS NOT NULL AND EXISTS (
        SELECT 1 FROM app.operations AS o WHERE o.workspace_id = v.workspace_id AND o.variant_id = v.id
          AND o.kind = 'publish' AND o.part_index > 0
          AND o.state IN ('failed', 'cancelled', 'missed', 'superseded_after_unknown_outcome')
          AND NOT EXISTS (SELECT 1 FROM app.operations AS d WHERE d.workspace_id = v.workspace_id AND d.variant_id = v.id
            AND d.kind = 'publish' AND d.part_index = o.part_index AND d.state = 'published')))
    INTO targets, pub, away, stuck, busy, broken FROM app.post_variants AS v WHERE v.workspace_id = p_ws AND v.post_id = pid;
  pstatus := CASE WHEN stuck THEN 'needs_attention' WHEN busy THEN 'scheduled'
    WHEN pub > 0 AND pub = targets AND broken = 0 THEN 'published' WHEN pub > 0 THEN 'partially_published'
    WHEN p_fired = 'failed' THEN 'failed' WHEN p_fired = 'missed' THEN 'missed' ELSE 'draft' END;
  UPDATE app.posts AS p SET status = CASE WHEN p.status = 'archived' THEN p.status ELSE pstatus END,
      targets_total = targets, targets_published = pub, targets_published_not_live = away,
      published_at = CASE WHEN pstatus IN ('published', 'partially_published')
        THEN coalesce(p.published_at, clock_timestamp()) ELSE p.published_at END,
      updated_at = clock_timestamp()
    WHERE p.workspace_id = p_ws AND p.id = pid
      AND (wrote > 0
        OR EXISTS (SELECT 1 FROM app.post_variants AS s
          WHERE s.workspace_id = p.workspace_id AND s.post_id = p.id AND s.updated_at > p.updated_at)
        OR (p.status, p.targets_total, p.targets_published, p.targets_published_not_live, p.published_at)
        IS DISTINCT FROM (CASE WHEN p.status = 'archived' THEN p.status ELSE pstatus END, targets, pub, away,
          CASE WHEN pstatus IN ('published', 'partially_published')
            THEN coalesce(p.published_at, clock_timestamp()) ELSE p.published_at END));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.ledger_rollup(p_ws uuid, p_variant uuid, p_fired text) OWNER TO shoutory_definer;

CREATE FUNCTION app.ledger_settled_guard() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF NEW.kind <> 'publish' THEN
    RETURN NEW;
  END IF;
  PERFORM set_config('app.job_purpose', 'ledger_guard', true);
  IF EXISTS (SELECT 1 FROM app.operations AS o WHERE o.workspace_id = NEW.workspace_id
      AND o.variant_id = NEW.variant_id AND o.kind = 'publish' AND o.part_index = NEW.part_index
      AND o.state = 'published') THEN
    RAISE EXCEPTION 'ledger_settled_guard: already_published' USING ERRCODE = 'SH409';
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  IF NEW.supersedes_operation_id IS NOT NULL THEN
    RETURN NEW;
  END IF;
  IF prior = 'resume_target_parts' AND NEW.part_index > 0
     AND EXISTS (SELECT 1 FROM app.operations AS o WHERE o.workspace_id = NEW.workspace_id
       AND o.variant_id = NEW.variant_id AND o.kind = 'publish' AND o.part_index = 0 AND o.state = 'published')
     AND NEW.part_index = (SELECT max(o.part_index) + 1 FROM app.operations AS o WHERE o.workspace_id = NEW.workspace_id
       AND o.variant_id = NEW.variant_id AND o.kind = 'publish' AND o.state = 'published') THEN
    RETURN NEW;
  END IF;
  PERFORM set_config('app.job_purpose', 'ledger_guard', true);
  IF EXISTS (SELECT 1 FROM app.post_variants AS v
      WHERE v.workspace_id = NEW.workspace_id AND v.id = NEW.variant_id AND v.schedule_state = 'settled') THEN
    RAISE EXCEPTION 'ledger_settled_guard: the variant is settled' USING ERRCODE = 'SH409';
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN NEW;
END
$$;

ALTER FUNCTION app.ledger_settled_guard() OWNER TO shoutory_definer;

CREATE FUNCTION app.ledger_skip(p_ws uuid, p_op uuid, p_state text, p_token bigint) RETURNS boolean
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF NOT app.ledger_lock_target(p_ws, p_op, p_state, p_token) THEN
    RETURN false;
  END IF;
  UPDATE app.operations AS o SET sweep_skip_until = clock_timestamp() + interval '5 minutes'
    WHERE o.workspace_id = p_ws AND o.id = p_op;
  RETURN true;
END
$$;

ALTER FUNCTION app.ledger_skip(p_ws uuid, p_op uuid, p_state text, p_token bigint) OWNER TO shoutory_definer;

-- Where someone asked for now, the late window opens when it was approved: a grant's id carries that moment.
CREATE FUNCTION app.ledger_window_start(p_ws uuid, p_variant uuid, p_due timestamp with time zone, p_publish_now boolean) RETURNS timestamp with time zone
    LANGUAGE plpgsql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF p_publish_now IS NOT TRUE THEN
    RETURN p_due;
  END IF;
  RETURN greatest(p_due, (SELECT uuid_extract_timestamp(g.id) FROM app.approval_grants AS g
    WHERE g.workspace_id = p_ws AND g.variant_id = p_variant AND g.kind = 'publish' AND g.consumed_at IS NULL
      AND g.revoked_at IS NULL));
END
$$;

ALTER FUNCTION app.ledger_window_start(p_ws uuid, p_variant uuid, p_due timestamp with time zone, p_publish_now boolean) OWNER TO shoutory_definer;

-- Which copy of a file a channel of a version is sent: the one its resolved block names, else the plain one.
CREATE FUNCTION app.sent_profile(snapshot jsonb, channel uuid, locale text, media text) RETURNS text
    LANGUAGE sql IMMUTABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $_$
  SELECT coalesce((SELECT v.item -> 'fit' ->> lower(media)
      FROM jsonb_path_query(snapshot, '$.resolved.variants[*]') AS v (item)
     WHERE lower(v.item ->> 'channel_id') = channel::text AND v.item ->> 'locale' IS NOT DISTINCT FROM sent_profile.locale
     LIMIT 1), 'stripped')
$_$;

ALTER FUNCTION app.sent_profile(snapshot jsonb, channel uuid, locale text, media text) OWNER TO shoutory_definer;

-- Whether a smaller copy the target is sent could not be made, which a missed operation says.
CREATE FUNCTION app.copy_failed(p_ws uuid, p_variant uuid, p_version uuid) RETURNS boolean
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  SELECT EXISTS (SELECT 1 FROM app.post_variants AS v
      JOIN app.post_versions AS pv ON pv.workspace_id = v.workspace_id AND pv.id = p_version
      CROSS JOIN LATERAL jsonb_path_query(pv.snapshot, '$.resolved.variants[*]') AS r (item)
      CROSS JOIN LATERAL jsonb_each_text(coalesce(r.item -> 'fit', '{}')) AS f (media_id, profile)
      JOIN app.media_derivatives AS d ON d.workspace_id = v.workspace_id AND d.media_id = f.media_id::uuid
        AND d.profile = f.profile AND d.state = 'failed'
    WHERE v.workspace_id = p_ws AND v.id = p_variant AND lower(r.item ->> 'channel_id') = v.channel_id::text
      AND r.item ->> 'locale' IS NOT DISTINCT FROM v.locale)
$$;

ALTER FUNCTION app.copy_failed(p_ws uuid, p_variant uuid, p_version uuid) OWNER TO shoutory_definer;

-- A target waits while a file of its post is not ready, or a smaller copy it is sent is still being made. A copy
-- that failed will not come, so it holds nothing back.
CREATE FUNCTION app.variant_held(p_ws uuid, p_variant uuid, p_version uuid) RETURNS boolean
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  SELECT app.media_held(p_ws, p_version) OR (
    SELECT coalesce(bool_or(d.state IS DISTINCT FROM 'ready') AND NOT bool_or(d.state IS NOT DISTINCT FROM 'failed'),
        false)
      FROM app.post_variants AS v
      JOIN app.post_versions AS pv ON pv.workspace_id = v.workspace_id AND pv.id = p_version
      CROSS JOIN LATERAL jsonb_path_query(pv.snapshot, '$.resolved.variants[*]') AS r (item)
      CROSS JOIN LATERAL jsonb_each_text(coalesce(r.item -> 'fit', '{}')) AS f (media_id, profile)
      LEFT JOIN app.media_derivatives AS d ON d.workspace_id = v.workspace_id AND d.media_id = f.media_id::uuid
        AND d.profile = f.profile
    WHERE v.workspace_id = p_ws AND v.id = p_variant AND lower(r.item ->> 'channel_id') = v.channel_id::text
      AND r.item ->> 'locale' IS NOT DISTINCT FROM v.locale)
$$;

ALTER FUNCTION app.variant_held(p_ws uuid, p_variant uuid, p_version uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.ledger_state_counts() RETURNS TABLE(state text, total bigint)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'ledger_state_counts', true);
  -- Open states only: the ended ones are most of the table, and counting them reads all of it.
  RETURN QUERY SELECT s.name, coalesce(c.total, 0) FROM unnest(ARRAY['pending', 'claimed', 'processing',
      'dispatching', 'provider_accepted', 'retry_wait', 'paused', 'blocked_reconnect', 'unknown_external_state',
      'reconciling', 'needs_human', 'unverified']) AS s (name)
    LEFT JOIN (SELECT o.state AS name, count(*) AS total FROM app.operations AS o
      WHERE o.state <> ALL (ARRAY['published', 'failed', 'cancelled', 'missed', 'superseded_after_unknown_outcome'])
      GROUP BY o.state) AS c ON c.name = s.name
    ORDER BY s.name;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.ledger_state_counts() OWNER TO shoutory_definer;

-- The one outcome of each target that has ended, which every count of publishing reads, so that no two of them can
-- disagree. A target counts once however many attempts and operations it took.
-- The targets are read and joined as one set: a lookup for each of them passed the statement timeout at a million.
-- Each call is planned for its own arguments, as one asks for a single workspace and another for all of them.
CREATE FUNCTION app.target_outcomes(p_from timestamptz, p_to timestamptz, p_workspace uuid DEFAULT NULL,
      p_provider text DEFAULT NULL, p_variants uuid[] DEFAULT NULL)
    RETURNS TABLE(workspace_id uuid, provider_id text, origin text, outcome text, ended_at timestamptz,
      commit_started_at timestamptz, variant_id uuid, operation_id uuid)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    SET plan_cache_mode TO force_custom_plan
    AS $$
#variable_conflict use_column
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'target_outcomes', true);
  RETURN QUERY
  -- A target's time is never later than the latest end of its operations, so this leaves none out.
  -- Two branches, so that one workspace and all of them each read their own index.
  -- A third branch: one network's newest endings, for the check of failing networks, which needs only a few.
  -- A fourth: the named variants of one workspace, for a purge that counts them before it removes them.
  WITH recent AS (
    SELECT DISTINCT found.workspace_id, found.variant_id FROM (
      SELECT o.workspace_id, o.variant_id FROM app.operations AS o
        WHERE p_workspace IS NULL AND p_provider IS NULL AND o.kind = 'publish' AND o.settled_at > p_from
      UNION ALL
      SELECT o.workspace_id, o.variant_id FROM app.operations AS o
        WHERE o.workspace_id = p_workspace AND p_variants IS NULL AND o.kind = 'publish' AND o.settled_at > p_from
      UNION ALL
      -- Each named target by its own key, fenced: with no statistics the workspace's index of endings looks as good.
      SELECT o.workspace_id, o.variant_id FROM unnest(p_variants) AS named (variant_id)
        CROSS JOIN LATERAL (SELECT x.workspace_id, x.variant_id, x.settled_at FROM app.operations AS x
          WHERE x.workspace_id = p_workspace AND x.variant_id = named.variant_id AND x.kind = 'publish' OFFSET 0) AS o
        WHERE o.settled_at > p_from
      UNION ALL
      (SELECT o.workspace_id, o.variant_id FROM app.operations AS o
        WHERE o.provider_id = p_provider AND o.kind = 'publish' AND o.settled_at > p_from
          AND (o.state IN ('published', 'failed') OR o.reason_code = 'provider_not_accepting')
        ORDER BY o.settled_at DESC LIMIT 500)) AS found
  ), tries AS (
    -- Every publish operation of those targets: when it asked the network, and whether a person vouched for it.
    SELECT o.workspace_id, o.variant_id, o.id, o.part_index, o.provider_id, o.state, o.settled_at, o.created_at,
        (SELECT max(a.effect_started_at) FROM app.operation_attempts AS a
          WHERE a.workspace_id = o.workspace_id AND a.operation_id = o.id AND o.state = 'published') AS asked_at,
        EXISTS (SELECT 1 FROM app.operation_resolutions AS s
          WHERE s.workspace_id = o.workspace_id AND s.operation_id = o.id AND s.kind = 'attest_published') AS attested
      FROM recent AS r
      -- Fenced: the planner would otherwise carry the one workspace over and read all of its operations.
      CROSS JOIN LATERAL (SELECT x.workspace_id, x.variant_id, x.id, x.part_index, x.provider_id, x.state,
            x.settled_at, x.created_at FROM app.operations AS x
          WHERE x.workspace_id = r.workspace_id AND x.variant_id = r.variant_id AND x.kind = 'publish' OFFSET 0) AS o
      WHERE p_workspace IS NULL OR r.workspace_id = p_workspace
  ), parts AS (
    -- One row of each part counts, the first here: its operation that published, or the newest one.
    SELECT x.*, row_number() OVER (PARTITION BY x.workspace_id, x.variant_id, x.part_index
        ORDER BY (x.state = 'published') DESC, x.created_at DESC, x.id DESC) AS place
      FROM tries AS x
  ), targets AS (
    SELECT c.workspace_id, c.variant_id, max(c.asked_at) AS asked_at, bool_or(c.attested) AS attested,
        min(c.provider_id) FILTER (WHERE c.place = 1) AS provider_id,
        count(*) FILTER (WHERE c.place = 1 AND c.state = 'published') AS sent,
        count(*) FILTER (WHERE c.place = 1 AND c.state IN ('failed', 'missed')) AS bad,
        count(*) FILTER (WHERE c.place = 1 AND c.state <> 'published') AS unsent,
        max(c.settled_at) FILTER (WHERE c.place = 1) AS settled_at,
        (array_agg(c.id ORDER BY (c.state IN ('failed', 'missed')) DESC, c.settled_at DESC)
          FILTER (WHERE c.place = 1))[1] AS operation_id,
        (array_agg(c.state ORDER BY (c.state IN ('failed', 'missed')) DESC, c.settled_at DESC)
          FILTER (WHERE c.place = 1))[1] AS state
      FROM parts AS c GROUP BY c.workspace_id, c.variant_id
  ), ended AS (
    SELECT t.workspace_id, t.variant_id, t.provider_id, t.operation_id, p.origin, t.asked_at AS commit_at,
        CASE WHEN t.sent > 0 AND t.unsent > 0 THEN 'partly_published'
          WHEN t.sent > 0 AND t.attested THEN 'recorded'
          WHEN t.sent > 0 THEN 'published'
          WHEN t.bad > 0 THEN t.state END AS outcome,
        CASE WHEN t.sent > 0 AND t.unsent = 0 THEN coalesce(t.asked_at, t.settled_at) ELSE t.settled_at END AS at
      FROM targets AS t
      JOIN app.post_variants AS v ON v.workspace_id = t.workspace_id AND v.id = t.variant_id
      JOIN app.posts AS p ON p.workspace_id = v.workspace_id AND p.id = v.post_id
      WHERE v.schedule_state = 'settled' AND v.restore_held_at IS NULL
  )
  SELECT e.workspace_id, e.provider_id, e.origin, e.outcome, e.at, e.commit_at, e.variant_id, e.operation_id
    FROM ended AS e WHERE e.outcome IS NOT NULL AND e.at > p_from AND e.at <= p_to;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.target_outcomes(p_from timestamptz, p_to timestamptz, p_workspace uuid, p_provider text,
    p_variants uuid[])
  OWNER TO shoutory_definer;

-- How publishing went over the last day and week, in totals for each network. Sent late means more than five minutes
-- after the latest of its time, its approval and a person's word to send it: a rate limit or a pause makes it late.
CREATE FUNCTION app.publish_figures(p_now timestamptz) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  answer jsonb;
BEGIN
  PERFORM set_config('app.job_purpose', 'publish_figures', true);
  WITH ended AS MATERIALIZED (
    SELECT * FROM app.target_outcomes(p_now - interval '7 days', p_now)
  ), allowed AS (
    -- An act after the last send sent nothing, so it excuses nothing. A resumed thread's next part is due when the
    -- person asked, under a marker of its own.
    SELECT e.workspace_id, e.variant_id,
        greatest(v.due_at, max(uuid_extract_timestamp(o.approval_grant_id)), max(s.created_at),
          max(o.due_at) FILTER (WHERE o.idempotency_marker LIKE 'resume-%' AND o.due_at <= e.commit_started_at)) AS at
      FROM ended AS e
      JOIN app.post_variants AS v ON v.workspace_id = e.workspace_id AND v.id = e.variant_id
      JOIN app.operations AS o ON o.workspace_id = e.workspace_id AND o.variant_id = e.variant_id
        AND o.kind = 'publish'
      LEFT JOIN app.operation_resolutions AS s ON s.workspace_id = o.workspace_id AND s.operation_id = o.id
        AND s.kind IN ('publish_late', 'attest_not_executed', 'supersede') AND s.created_at <= e.commit_started_at
      WHERE e.commit_started_at IS NOT NULL AND e.outcome IN ('published', 'partly_published')
      GROUP BY e.workspace_id, e.variant_id, v.due_at
  ), spans AS (
    SELECT w.span, e.provider_id,
        count(*) FILTER (WHERE e.outcome = 'published') AS published,
        count(*) FILTER (WHERE e.outcome = 'partly_published') AS partly_published,
        count(*) FILTER (WHERE e.outcome = 'failed') AS failed,
        count(*) FILTER (WHERE e.outcome = 'missed') AS missed,
        count(*) FILTER (WHERE e.outcome = 'recorded') AS recorded,
        count(*) FILTER (WHERE e.commit_started_at > a.at + interval '5 minutes') AS late
      FROM (VALUES ('day', interval '24 hours'), ('week', interval '7 days')) AS w (span, width)
      JOIN ended AS e ON e.ended_at > p_now - w.width
      LEFT JOIN allowed AS a ON a.workspace_id = e.workspace_id AND a.variant_id = e.variant_id
      GROUP BY w.span, e.provider_id
  ), reasons AS (
    SELECT e.provider_id, last.error_class AS reason, count(*) AS total
      FROM ended AS e
      CROSS JOIN LATERAL (
        SELECT a.error_class FROM app.operation_attempts AS a
          WHERE a.workspace_id = e.workspace_id AND a.operation_id = e.operation_id
            -- A call our own stop cut is no reason of the network's.
            AND a.error_class IS DISTINCT FROM 'stopped'
          ORDER BY a.attempt_no DESC LIMIT 1
      ) AS last
      WHERE e.outcome IN ('failed', 'partly_published') AND last.error_class IS NOT NULL
      GROUP BY e.provider_id, last.error_class
  ), paused AS (
    SELECT o.provider_id, o.reason_code AS reason, count(*) AS total FROM app.operations AS o
      WHERE o.state = 'paused' GROUP BY o.provider_id, o.reason_code
  )
  SELECT jsonb_build_object(
      'day', (SELECT coalesce(jsonb_agg(to_jsonb(s) - 'span' ORDER BY s.provider_id), '[]')
        FROM spans AS s WHERE s.span = 'day'),
      'week', (SELECT coalesce(jsonb_agg(to_jsonb(s) - 'span' ORDER BY s.provider_id), '[]')
        FROM spans AS s WHERE s.span = 'week'),
      'reasons', (SELECT coalesce(jsonb_agg(to_jsonb(r) ORDER BY r.provider_id, r.total DESC, r.reason), '[]')
        FROM reasons AS r),
      'paused', (SELECT coalesce(jsonb_agg(to_jsonb(p) ORDER BY p.provider_id, p.total DESC, p.reason), '[]')
        FROM paused AS p))
    INTO answer;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN answer;
END
$$;

ALTER FUNCTION app.publish_figures(p_now timestamptz) OWNER TO shoutory_definer;

-- What the platform has done, for whoever runs it: totals and network ids alone. The days are 7 or 30, which read the
-- rows that exist and so say what the health figures say, or null for since the start, which also holds what purges
-- have removed.
CREATE FUNCTION app.platform_figures(p_now timestamptz, p_days integer) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  since constant timestamptz := coalesce(p_now - p_days * interval '1 day', '-infinity');
  first_day date;
  reconnect bigint;
  first_post jsonb;
  answer jsonb;
BEGIN
  PERFORM app.instance_admin_enter('platform_figures');
  IF p_days NOT IN (7, 30) THEN
    RAISE EXCEPTION 'platform_figures: the window is 7 or 30 days, or none' USING ERRCODE = '22023';
  END IF;
  IF p_days IS NOT NULL THEN
    first_day := (since AT TIME ZONE 'UTC')::date;
  END IF;
  -- The count the health page shows, and the first posts the ledger alone can confirm.
  SELECT coalesce(sum((c.value ->> 'total')::bigint), 0) INTO reconnect
    FROM jsonb_array_elements(app.work_figures(p_now) -> 'channels_to_reconnect') AS c;
  SELECT jsonb_build_object('organizations', a.with_first_post, 'median_seconds', a.median_seconds) INTO first_post
    FROM app.activation_metrics() AS a;
  PERFORM set_config('app.job_purpose', 'platform_figures', true);
  WITH ended AS MATERIALIZED (
    SELECT t.workspace_id, t.provider_id, t.origin, t.outcome, t.ended_at
      FROM app.target_outcomes(since, p_now) AS t
  ), counted AS (
    -- Since the start, a purge counts what it removes in the same transaction, so what is left and what was kept
    -- never hold one post twice.
    SELECT e.provider_id, e.origin, e.outcome, count(*) AS total FROM ended AS e
      GROUP BY e.provider_id, e.origin, e.outcome
    UNION ALL
    SELECT r.provider_id, r.origin, r.outcome, r.total FROM app.removed_totals AS r WHERE p_days IS NULL
  ), grouped AS (
    SELECT GROUPING(c.provider_id, c.made) AS level, c.provider_id, c.made AS origin,
        coalesce(sum(c.total) FILTER (WHERE c.outcome = 'published'), 0) AS published,
        coalesce(sum(c.total) FILTER (WHERE c.outcome = 'partly_published'), 0) AS partly_published,
        coalesce(sum(c.total) FILTER (WHERE c.outcome = 'failed'), 0) AS failed,
        coalesce(sum(c.total) FILTER (WHERE c.outcome = 'missed'), 0) AS missed,
        coalesce(sum(c.total) FILTER (WHERE c.outcome = 'recorded'), 0) AS recorded
      FROM (SELECT x.provider_id, x.outcome, x.total, CASE x.origin WHEN 'ui' THEN 'app' WHEN 'api' THEN 'api'
          WHEN 'cli' THEN 'api' WHEN 'mcp' THEN 'agents' WHEN 'csv' THEN 'imports' WHEN 'rss' THEN 'imports'
          ELSE 'automatic' END AS made FROM counted AS x) AS c
      GROUP BY GROUPING SETS ((), (c.provider_id), (c.made))
  ), rated AS (
    -- Nothing published or failed gives no rate, never 0 or 100.
    SELECT g.*, g.published::double precision / nullif(g.published + g.partly_published + g.failed, 0) AS success_rate
      FROM grouped AS g
  ), daily AS (
    SELECT (e.ended_at AT TIME ZONE 'UTC')::date AS day, count(*) FILTER (WHERE e.outcome = 'published') AS published,
        count(*) FILTER (WHERE e.outcome = 'failed') AS failed
      FROM ended AS e WHERE p_days IS NOT NULL GROUP BY 1
  ), active AS (
    SELECT count(DISTINCT w.organization_id) AS total FROM ended AS e
      JOIN app.workspaces AS w ON w.id = e.workspace_id
      WHERE e.outcome IN ('published', 'partly_published', 'recorded')
  )
  SELECT jsonb_build_object(
      'as_of', p_now,
      'posts', (SELECT to_jsonb(r) - 'level' - 'provider_id' - 'origin' FROM rated AS r WHERE r.level = 3),
      -- Whether any post has ever ended here: a new install has nothing to show, which is not a zero.
      'has_endings', EXISTS (SELECT 1 FROM app.removed_totals) OR EXISTS (SELECT 1 FROM app.operations AS o
        WHERE o.kind = 'publish' AND o.state IN ('published', 'failed', 'missed')),
      'by_network', (SELECT coalesce(jsonb_agg(to_jsonb(r) - 'level' - 'origin' ORDER BY r.provider_id), '[]')
        FROM rated AS r WHERE r.level = 1),
      'by_origin', (SELECT coalesce(jsonb_agg(to_jsonb(r) - 'level' - 'provider_id' ORDER BY r.origin), '[]')
        FROM rated AS r WHERE r.level = 2),
      'by_day', CASE WHEN p_days IS NOT NULL THEN (SELECT jsonb_agg(jsonb_build_object('day', first_day + n,
            'published', coalesce(d.published, 0), 'failed', coalesce(d.failed, 0)) ORDER BY n)
        FROM generate_series(0, (p_now AT TIME ZONE 'UTC')::date - first_day) AS n
        LEFT JOIN daily AS d ON d.day = first_day + n) END,
      'organizations', (SELECT jsonb_build_object('active', a.total,
          'idle', (SELECT count(*) FROM app.organizations) - a.total) FROM active AS a),
      'people', (SELECT jsonb_build_object('total', count(*),
          'new', CASE WHEN p_days IS NOT NULL THEN count(*) FILTER (WHERE u.created_at > since) END)
        FROM auth."user" AS u
        WHERE u.email_verified
          OR EXISTS (SELECT 1 FROM app.workspace_members AS m WHERE m.user_id = u.id)
          OR EXISTS (SELECT 1 FROM app.organization_members AS m WHERE m.user_id = u.id)),
      -- A workspace and a channel carry their time of making in their id.
      'workspaces', (SELECT jsonb_build_object('total', count(*),
          'new', CASE WHEN p_days IS NOT NULL THEN count(*) FILTER (WHERE uuid_extract_timestamp(w.id) > since) END)
        FROM app.workspaces AS w),
      'channels', (SELECT jsonb_build_object('total', count(*),
          'new', CASE WHEN p_days IS NOT NULL THEN count(*) FILTER (WHERE uuid_extract_timestamp(c.id) > since) END)
        FROM app.channels AS c WHERE c.connection_state NOT IN ('disconnected', 'pending_confirmation')),
      'channels_to_reconnect', reconnect,
      'scheduled', (SELECT count(*) FROM app.post_variants AS v
        JOIN app.posts AS p ON p.workspace_id = v.workspace_id AND p.id = v.post_id
        WHERE v.schedule_state = 'scheduled' AND v.due_at > p_now AND p.deleted_at IS NULL AND p.status <> 'archived'),
      'files', (SELECT count(*) FROM app.media_assets WHERE state IN ('uploaded', 'scanning', 'processing', 'ready')),
      -- The sum the upload limit holds each workspace to.
      'stored_bytes', (SELECT coalesce(sum(app.stored_bytes(w.id)), 0) FROM app.workspaces AS w),
      'first_post', first_post)
    INTO answer;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN answer;
END
$$;

ALTER FUNCTION app.platform_figures(p_now timestamptz, p_days integer) OWNER TO shoutory_definer;

-- Work that someone should have moved on by now: a claim whose lease ran out two minutes ago, and a check of an
-- unknown outcome that is ten minutes past its time.
CREATE FUNCTION app.stuck_figures(p_now timestamptz)
    RETURNS TABLE(stuck bigint, reconcile_backlog bigint, reconcile_overdue bigint)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'stuck_figures', true);
  RETURN QUERY
  SELECT count(*) FILTER (WHERE o.lease_owner IS NOT NULL AND o.lease_expires_at < p_now - interval '120 seconds'),
      count(*) FILTER (WHERE o.state IN ('unknown_external_state', 'reconciling')),
      -- Only these states wait for a check: an operation keeps its check time where it moves to another.
      count(*) FILTER (WHERE o.state IN ('processing', 'provider_accepted', 'unknown_external_state', 'reconciling')
        AND o.next_check_at < p_now - interval '10 minutes')
    FROM app.operations AS o
    WHERE o.state <> ALL (ARRAY['published', 'failed', 'cancelled', 'missed', 'superseded_after_unknown_outcome']);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.stuck_figures(p_now timestamptz) OWNER TO shoutory_definer;

-- How many seconds the oldest due post or publish has waited with nothing taking it; null when none waits. The
-- conditions on a scheduled post are a copy of admit_due_targets', without the two it applies for itself alone (a
-- target set aside for a while, a network this worker does not serve): such a post waits, so it is counted.
CREATE FUNCTION app.overdue_oldest(p_now timestamptz) RETURNS double precision
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  oldest timestamptz;
BEGIN
  PERFORM set_config('app.job_purpose', 'overdue_oldest', true);
  -- The due variants are read first and on their own: left to order the join itself, the planner starts from
  -- every post to find the few that wait.
  WITH waiting AS MATERIALIZED (
    SELECT v.workspace_id, v.id, v.post_id, v.frozen_version_id, v.due_at,
        app.ledger_window_start(v.workspace_id, v.id, v.due_at, v.publish_now) AS since
      FROM app.post_variants AS v
      WHERE v.schedule_state = 'scheduled' AND v.due_at <= p_now AND v.held_at IS NULL AND v.restore_held_at IS NULL
  )
  SELECT min(due.since) INTO oldest FROM (
    SELECT v.since
      FROM waiting AS v
      JOIN app.workspaces AS w ON w.id = v.workspace_id
      JOIN app.posts AS p ON p.workspace_id = v.workspace_id AND p.id = v.post_id
      WHERE w.archived_at IS NULL AND w.restore_hold_at IS NULL AND p.deleted_at IS NULL AND p.status <> 'archived'
        AND NOT EXISTS (SELECT 1 FROM app.queues AS q WHERE q.workspace_id = p.workspace_id AND q.id = p.queue_id
          AND q.paused_at IS NOT NULL AND p.queue_slot_at = v.due_at)
        AND (p_now > v.since + w.lateness_tolerance
          OR NOT app.variant_held(v.workspace_id, v.id, v.frozen_version_id))
    UNION ALL
    SELECT o.next_attempt_at FROM app.operations AS o
      JOIN app.channels AS c ON c.workspace_id = o.workspace_id AND c.id = o.channel_id
      JOIN app.workspaces AS w ON w.id = o.workspace_id
      WHERE o.state = 'pending' AND o.next_attempt_at <= p_now AND c.connection_state = 'connected'
        AND w.archived_at IS NULL
  ) AS due WHERE due.since <= p_now;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN extract(epoch FROM p_now - oldest);
END
$$;

ALTER FUNCTION app.overdue_oldest(p_now timestamptz) OWNER TO shoutory_definer;

-- The networks whose publishing is failing: more than half of the last ten endings of the past week failed, of at
-- least five, and on two channels or more where the network has two, so that one broken account is not the network.
-- A post missed because the network did not accept it counts as failed.
CREATE FUNCTION app.failing_networks(p_now timestamptz) RETURNS TABLE(provider_id text, failed bigint, total bigint)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
#variable_conflict use_column
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'failing_networks', true);
  RETURN QUERY
  -- Each network's newest endings alone, so that a week of publishing is never read whole.
  WITH newest AS (
    SELECT t.provider_id, t.outcome, v.channel_id,
        row_number() OVER (PARTITION BY t.provider_id ORDER BY t.ended_at DESC, t.variant_id) AS place
      FROM (SELECT DISTINCT h.provider_id FROM app.channels AS h) AS network
      CROSS JOIN LATERAL app.target_outcomes(p_now - interval '7 days', p_now, NULL, network.provider_id) AS t
      JOIN app.post_variants AS v ON v.workspace_id = t.workspace_id AND v.id = t.variant_id
      -- A post missed for any other reason says nothing about the network.
      WHERE t.outcome <> 'missed' OR EXISTS (SELECT 1 FROM app.operations AS o WHERE o.workspace_id = t.workspace_id
        AND o.id = t.operation_id AND o.reason_code = 'provider_not_accepting')
  ), counted AS (
    SELECT n.provider_id, count(*) AS total, count(*) FILTER (WHERE n.outcome IN ('failed', 'missed')) AS failed,
        count(DISTINCT n.channel_id) FILTER (WHERE n.outcome IN ('failed', 'missed')) AS channels
      FROM newest AS n WHERE n.place <= 10 GROUP BY n.provider_id
  )
  SELECT c.provider_id, c.failed, c.total FROM counted AS c
    WHERE c.total >= 5 AND c.failed * 2 > c.total
      AND (c.channels >= 2 OR (SELECT count(*) FROM app.channels AS h WHERE h.provider_id = c.provider_id
        AND h.connection_state NOT IN ('disconnected', 'pending_confirmation')) < 2);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.failing_networks(p_now timestamptz) OWNER TO shoutory_definer;

CREATE FUNCTION app.ledger_thread_parts(p_ws uuid, p_version uuid, p_channel uuid, p_locale text) RETURNS jsonb
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  SELECT coalesce((
    SELECT e.element -> 'parts'
      FROM app.post_versions AS pv
      CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(pv.snapshot -> 'draft' -> 'variants') = 'array'
        THEN pv.snapshot -> 'draft' -> 'variants' ELSE '[]'::jsonb END) AS e (element)
      WHERE pv.workspace_id = p_ws AND pv.id = p_version AND lower(e.element ->> 'channel_id') = p_channel::text
        AND e.element ->> 'locale' IS NOT DISTINCT FROM p_locale AND jsonb_typeof(e.element -> 'parts') = 'array'
      LIMIT 1), '[]'::jsonb)
$$;

ALTER FUNCTION app.ledger_thread_parts(p_ws uuid, p_version uuid, p_channel uuid, p_locale text) OWNER TO shoutory_definer;

CREATE FUNCTION app.operation_attempt_finish(p_ws uuid, p_attempt uuid, p_token bigint, p_result jsonb) RETURNS TABLE(outcome text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
BEGIN
  PERFORM app.ledger_caller();
  IF NOT coalesce(p_ws = ANY (app.ws_ids()), false) THEN
    RAISE EXCEPTION 'ledger: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'operation_attempt_finish', true);
  IF jsonb_typeof(p_result) IS DISTINCT FROM 'object'
     OR EXISTS (SELECT 1 FROM jsonb_object_keys(p_result) AS k WHERE k <> ALL (ARRAY['effect', 'http_status',
       'error_class', 'provider_code', 'retry_after_ms', 'response_excerpt', 'request_fingerprint']))
     OR coalesce(p_result ->> 'effect' NOT IN ('none', 'possible', 'confirmed'), false) THEN
    RAISE EXCEPTION 'operation_attempt_finish: a result that is not allowed' USING ERRCODE = '22023';
  END IF;
  UPDATE app.operation_attempts AS a SET effect = coalesce(p_result ->> 'effect', a.effect), finished_at = clock_timestamp(),
      http_status = (p_result ->> 'http_status')::integer, error_class = p_result ->> 'error_class',
      provider_code = p_result ->> 'provider_code', retry_after_ms = (p_result ->> 'retry_after_ms')::integer,
      response_excerpt = p_result ->> 'response_excerpt', request_fingerprint = p_result ->> 'request_fingerprint'
    FROM app.operations AS o
    WHERE a.workspace_id = p_ws AND a.id = p_attempt AND a.fencing_token = p_token AND a.finished_at IS NULL
      AND o.workspace_id = a.workspace_id AND o.id = a.operation_id AND o.fencing_token = p_token;
  outcome := CASE WHEN FOUND THEN 'finished' ELSE 'lost_lease' END;
  PERFORM set_config('app.job_purpose', 'ledger', true);
  RETURN NEXT;
END
$$;

ALTER FUNCTION app.operation_attempt_finish(p_ws uuid, p_attempt uuid, p_token bigint, p_result jsonb) OWNER TO shoutory_definer;

CREATE FUNCTION app.operation_attempt_start(p_ws uuid, p_op uuid, p_token bigint, p_owner text, p_step text, p_quotas jsonb DEFAULT '{}'::jsonb) RETURNS TABLE(outcome text, attempt_id uuid, attempt_no integer, retry_after_seconds integer)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $_$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  r record;
  acct text;
  k text;
  mutex text;
  used integer;
  capacity integer;
  win integer;
  frees timestamptz;
  wait_s integer := 0;
  denied boolean := false;
  n integer;
  aid constant uuid := uuidv7();
BEGIN
  PERFORM app.ledger_caller();
  IF NOT coalesce(p_ws = ANY (app.ws_ids()), false) THEN
    RAISE EXCEPTION 'ledger: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'operation_attempt_start', true);
  IF p_step IS NULL OR p_step NOT IN ('prepare', 'commit', 'poll', 'read_back') OR p_owner IS NULL
     OR char_length(p_owner) NOT BETWEEN 1 AND 128 OR jsonb_typeof(p_quotas) IS DISTINCT FROM 'object'
     OR (p_step <> 'commit' AND p_quotas <> '{}'::jsonb)
     OR EXISTS (SELECT 1 FROM jsonb_each(p_quotas) AS e (qkey, facts)
       WHERE NOT coalesce(jsonb_typeof(e.facts) = 'object' AND (e.facts ->> 'capacity') ~ '^[1-9][0-9]{0,4}$'
         AND (e.facts ->> 'window_seconds') ~ '^[1-9][0-9]{0,5}$' AND char_length(e.qkey) BETWEEN 1 AND 64
         AND (e.facts ->> 'capacity')::integer <= 10000 AND (e.facts ->> 'window_seconds')::integer <= 86400, false)) THEN
    RAISE EXCEPTION 'operation_attempt_start: the step, the owner or the quotas are not valid' USING ERRCODE = '22023';
  END IF;
  SELECT o.state, o.effect, o.attempt_count, o.provider_id, o.channel_id INTO r FROM app.operations AS o
    WHERE o.workspace_id = p_ws AND o.id = p_op AND o.fencing_token = p_token AND o.lease_owner = p_owner
      AND o.lease_expires_at > clock_timestamp() FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    outcome := 'lost_lease';
    RETURN NEXT;
    RETURN;
  END IF;
  IF (p_step, r.state) NOT IN (('commit', 'claimed'), ('commit', 'processing'), ('prepare', 'claimed'),
      ('prepare', 'processing'), ('poll', 'processing'), ('poll', 'provider_accepted'), ('read_back', 'reconciling')) THEN
    RAISE EXCEPTION 'operation_attempt_start: this step is not allowed in this state' USING ERRCODE = 'SH409';
  END IF;
  -- The last guard before the provider is called. Nothing is written: the caller's next move stops the operation.
  IF p_step = 'commit' AND app.ledger_part_proven(p_ws, p_op) THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    outcome := 'already_published';
    RETURN NEXT;
    RETURN;
  END IF;
  IF p_quotas <> '{}'::jsonb THEN
    SELECT c.provider_account_id INTO acct FROM app.channels AS c WHERE c.workspace_id = p_ws AND c.id = r.channel_id;
    IF acct IS NULL THEN
      RAISE EXCEPTION 'operation_attempt_start: a quota needs a provider account' USING ERRCODE = 'SH409';
    END IF;
    FOR k IN SELECT x FROM jsonb_object_keys(p_quotas) AS x ORDER BY x LOOP
      mutex := encode(sha256(convert_to('quota' || chr(31) || r.provider_id || chr(31) || acct || chr(31) || k, 'UTF8')),
        'hex');
      INSERT INTO app.rate_buckets (scope, key, tokens) VALUES ('account', mutex, 1)
        ON CONFLICT ON CONSTRAINT rate_buckets_pkey DO NOTHING;
      PERFORM 1 FROM app.rate_buckets AS b WHERE b.scope = 'account' AND b.key = mutex FOR UPDATE;
      capacity := (p_quotas -> k ->> 'capacity')::integer;
      win := (p_quotas -> k ->> 'window_seconds')::integer;
      SELECT count(*) INTO used FROM app.provider_quota_ledger AS l
        WHERE l.provider_id = r.provider_id AND l.provider_account_id = acct AND l.quota_key = k AND l.state <> 'refunded'
          AND l.at > clock_timestamp() - make_interval(secs => win);
      IF used >= capacity THEN
        SELECT l.at INTO frees FROM app.provider_quota_ledger AS l
          WHERE l.provider_id = r.provider_id AND l.provider_account_id = acct AND l.quota_key = k AND l.state <> 'refunded'
            AND l.at > clock_timestamp() - make_interval(secs => win)
          ORDER BY l.at OFFSET used - capacity LIMIT 1;
        wait_s := greatest(wait_s, ceil(extract(epoch FROM frees + make_interval(secs => win) - clock_timestamp()))::integer);
        denied := true;
      END IF;
    END LOOP;
    IF denied THEN
      PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
      outcome := 'quota_denied';
      retry_after_seconds := greatest(wait_s, 1);
      RETURN NEXT;
      RETURN;
    END IF;
  END IF;
  SELECT coalesce(max(a.attempt_no), 0) + 1 INTO n FROM app.operation_attempts AS a
    WHERE a.workspace_id = p_ws AND a.operation_id = p_op;
  IF p_step = 'commit' THEN
    UPDATE app.operations AS o SET state = 'dispatching', effect = 'possible', attempt_count = r.attempt_count + 1,
        last_actor = CASE r.state WHEN 'claimed' THEN 'W' ELSE 'P' END, processing_deadline = NULL
      WHERE o.workspace_id = p_ws AND o.id = p_op;
    INSERT INTO app.outbox (workspace_id, type, payload)
      VALUES (p_ws, 'operation.dispatching', jsonb_build_object('operation_id', p_op, 'from', r.state, 'to', 'dispatching'));
  END IF;
  INSERT INTO app.operation_attempts (id, workspace_id, operation_id, attempt_no, step, fencing_token, effect_started_at,
      effect)
    VALUES (aid, p_ws, p_op, n, p_step, p_token, CASE WHEN p_step = 'commit' THEN clock_timestamp() END,
      CASE WHEN p_step = 'commit' THEN 'possible' ELSE r.effect END);
  FOR k IN SELECT x FROM jsonb_object_keys(p_quotas) AS x ORDER BY x LOOP
    INSERT INTO app.provider_quota_ledger (workspace_id, provider_id, provider_account_id, quota_key, operation_id,
        attempt_id)
      VALUES (p_ws, r.provider_id, acct, k, p_op, aid);
  END LOOP;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  outcome := 'started';
  attempt_id := aid;
  attempt_no := n;
  RETURN NEXT;
END
$_$;

ALTER FUNCTION app.operation_attempt_start(p_ws uuid, p_op uuid, p_token bigint, p_owner text, p_step text, p_quotas jsonb) OWNER TO shoutory_definer;

CREATE FUNCTION app.operation_cancel(workspace_id uuid, operation_id uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  seen record;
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
  UPDATE app.operations AS o SET state = 'cancelled', last_actor = 'U', reason_code = NULL, blocked_since = NULL,
      lease_owner = NULL, lease_expires_at = NULL, heartbeat_at = NULL, processing_deadline = NULL, poll_deadline = NULL
    WHERE o.workspace_id = operation_cancel.workspace_id AND o.id = operation_cancel.operation_id
      AND o.state = seen.state AND o.effect = 'none';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'operation_cancel: version_changed' USING ERRCODE = 'SH409';
  END IF;
  INSERT INTO app.outbox (workspace_id, type, payload)
    VALUES (operation_cancel.workspace_id, 'operation.cancelled',
      jsonb_build_object('operation_id', operation_cancel.operation_id, 'from', seen.state, 'to', 'cancelled'));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.operation_cancel(workspace_id uuid, operation_id uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.operation_insert(workspace_id uuid, fields jsonb, actor text) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  new_id constant uuid := uuidv7();
  first_publish boolean;
BEGIN
  PERFORM set_config('app.job_purpose', CASE WHEN prior = 'resume_target_parts' THEN prior ELSE 'operation_insert' END, true);
  IF operation_insert.actor IS NULL OR operation_insert.actor NOT IN ('S', 'U') THEN
    RAISE EXCEPTION 'operation_insert: the actor is S or U' USING ERRCODE = '22023';
  END IF;
  IF jsonb_typeof(operation_insert.fields) IS DISTINCT FROM 'object'
     OR EXISTS (SELECT 1 FROM jsonb_object_keys(operation_insert.fields) AS k WHERE k <> ALL (ARRAY['variant_id',
       'channel_id', 'provider_id', 'queue', 'kind', 'part_index', 'depends_on_operation_id', 'state', 'reason_code',
       'due_at', 'lateness_deadline', 'blocked_since', 'idempotency_marker', 'frozen_version_id',
       'frozen_snapshot_hash', 'approval_grant_id', 'supersedes_operation_id', 'lease_seconds', 'next_attempt_at',
       'requested_by', 'priority'])) THEN
    RAISE EXCEPTION 'operation_insert: an unknown key' USING ERRCODE = '22023';
  END IF;
  SELECT coalesce(v.publish_now, false) INTO first_publish FROM app.post_variants AS v
    WHERE v.workspace_id = operation_insert.workspace_id AND v.id = (operation_insert.fields ->> 'variant_id')::uuid
      AND operation_insert.fields ->> 'kind' = 'publish'
      AND coalesce((operation_insert.fields ->> 'part_index')::integer, 0) = 0;
  INSERT INTO app.operations (id, workspace_id, variant_id, channel_id, provider_id, queue, kind, part_index,
      depends_on_operation_id, state, reason_code, due_at, lateness_deadline, blocked_since, idempotency_marker,
      frozen_version_id, frozen_snapshot_hash, approval_grant_id, supersedes_operation_id, lease_seconds,
      next_attempt_at, requested_by, last_actor, priority)
    VALUES (new_id, operation_insert.workspace_id, (operation_insert.fields ->> 'variant_id')::uuid,
      (operation_insert.fields ->> 'channel_id')::uuid, operation_insert.fields ->> 'provider_id',
      operation_insert.fields ->> 'queue', operation_insert.fields ->> 'kind',
      coalesce((operation_insert.fields ->> 'part_index')::integer, 0),
      (operation_insert.fields ->> 'depends_on_operation_id')::uuid, operation_insert.fields ->> 'state',
      operation_insert.fields ->> 'reason_code', (operation_insert.fields ->> 'due_at')::timestamptz,
      (operation_insert.fields ->> 'lateness_deadline')::timestamptz,
      (operation_insert.fields ->> 'blocked_since')::timestamptz, operation_insert.fields ->> 'idempotency_marker',
      (operation_insert.fields ->> 'frozen_version_id')::uuid,
      decode(operation_insert.fields ->> 'frozen_snapshot_hash', 'hex'),
      (operation_insert.fields ->> 'approval_grant_id')::uuid,
      (operation_insert.fields ->> 'supersedes_operation_id')::uuid,
      (operation_insert.fields ->> 'lease_seconds')::integer, (operation_insert.fields ->> 'next_attempt_at')::timestamptz,
      (operation_insert.fields ->> 'requested_by')::uuid, operation_insert.actor,
      coalesce((operation_insert.fields ->> 'priority')::boolean, false) OR coalesce(first_publish, false));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN new_id;
END
$$;

ALTER FUNCTION app.operation_insert(workspace_id uuid, fields jsonb, actor text) OWNER TO shoutory_definer;

CREATE FUNCTION app.operation_media_lock(p_ws uuid, p_version uuid, p_op uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $_$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  ids uuid[];
  total integer;
  bad integer;
  wanted jsonb;
  unready boolean;
  broken boolean;
BEGIN
  IF p_version IS NULL THEN
    RETURN;
  END IF;
  PERFORM set_config('app.job_purpose', 'operation_media_lock', true);
  -- A key that is no uuid is a medium that cannot be ready.
  SELECT array_agg(DISTINCT (m.item ->> 'media_id')::uuid) FILTER (WHERE valid.ok), count(*),
      count(*) FILTER (WHERE NOT valid.ok),
      coalesce(jsonb_agg(jsonb_build_object('media_id', m.item ->> 'media_id',
        'profile', app.sent_profile(pv.snapshot, o.channel_id, v.locale, m.item ->> 'media_id')))
        FILTER (WHERE valid.ok), '[]') INTO ids, total, bad, wanted
    FROM app.operations AS o
      JOIN app.post_variants AS v ON v.workspace_id = o.workspace_id AND v.id = o.variant_id
      JOIN app.post_versions AS pv ON pv.workspace_id = o.workspace_id AND pv.id = p_version
      CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(pv.snapshot -> 'draft' -> 'variants') = 'array'
        THEN pv.snapshot -> 'draft' -> 'variants' ELSE '[]'::jsonb END) AS dv (item)
      CROSS JOIN LATERAL jsonb_array_elements(app.sent_media(dv.item)) AS m (item)
      CROSS JOIN LATERAL (SELECT coalesce(m.item ->> 'media_id' ~*
        '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$', false) AS ok) AS valid
    WHERE o.workspace_id = p_ws AND o.id = p_op AND lower(dv.item ->> 'channel_id') = o.channel_id::text
      AND dv.item ->> 'locale' IS NOT DISTINCT FROM v.locale;
  IF total > 0 THEN
    PERFORM a.id FROM app.media_assets AS a WHERE a.workspace_id = p_ws AND a.id = ANY (ids) ORDER BY a.id FOR SHARE;
    -- A copy that is still being made is worth another try; anything else that is not ready is not.
    SELECT coalesce(bool_or(d.state IS DISTINCT FROM 'ready'), false),
        coalesce(bool_or(a.state IS DISTINCT FROM 'ready' OR d.state IS NULL OR d.state = 'failed'), false)
        INTO unready, broken
      FROM jsonb_to_recordset(wanted) AS w (media_id uuid, profile text)
        LEFT JOIN app.media_assets AS a ON a.workspace_id = p_ws AND a.id = w.media_id
        LEFT JOIN app.media_derivatives AS d ON d.workspace_id = p_ws AND d.media_id = w.media_id
          AND d.profile = w.profile;
    IF bad > 0 OR broken THEN
      RAISE EXCEPTION 'resolve_operation: media_unavailable' USING ERRCODE = 'SH422';
    ELSIF unready THEN
      RAISE EXCEPTION 'resolve_operation: media_preparing' USING ERRCODE = 'SH422';
    END IF;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$_$;

ALTER FUNCTION app.operation_media_lock(p_ws uuid, p_version uuid, p_op uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.operation_media_pin(p_ws uuid, p_op uuid, p_version uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $_$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  items jsonb;
  written integer;
BEGIN
  IF p_version IS NULL THEN
    RETURN;
  END IF;
  PERFORM set_config('app.job_purpose', 'operation_media_pin', true);
  -- A key that is no uuid is a medium that cannot be ready.
  SELECT coalesce(jsonb_agg(jsonb_build_object('pos', m.ord - 1,
      'media_id', CASE WHEN m.item ->> 'media_id' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        THEN m.item ->> 'media_id' END,
      'profile', app.sent_profile(pv.snapshot, o.channel_id, v.locale, m.item ->> 'media_id'))
      ORDER BY m.ord), '[]'::jsonb) INTO items
    FROM app.operations AS o
      JOIN app.post_variants AS v ON v.workspace_id = o.workspace_id AND v.id = o.variant_id
      JOIN app.post_versions AS pv ON pv.workspace_id = o.workspace_id AND pv.id = p_version
      CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(pv.snapshot -> 'draft' -> 'variants') = 'array'
        THEN pv.snapshot -> 'draft' -> 'variants' ELSE '[]'::jsonb END) AS dv (item)
      CROSS JOIN LATERAL jsonb_array_elements(app.sent_media(dv.item)) WITH ORDINALITY AS m (item, ord)
    WHERE o.workspace_id = p_ws AND o.id = p_op AND lower(dv.item ->> 'channel_id') = o.channel_id::text
      AND dv.item ->> 'locale' IS NOT DISTINCT FROM v.locale;
  INSERT INTO app.operation_media (workspace_id, operation_id, position, media_id, derivative_id, derivative_sha256)
    SELECT p_ws, p_op, i.pos, i.media_id, d.id, d.sha256
    FROM jsonb_to_recordset(items) AS i (pos smallint, media_id uuid, profile text)
      JOIN app.media_assets AS a ON a.workspace_id = p_ws AND a.id = i.media_id AND a.state = 'ready'
      JOIN app.media_derivatives AS d ON d.workspace_id = a.workspace_id AND d.media_id = a.id
        AND d.profile = i.profile AND d.state = 'ready';
  GET DIAGNOSTICS written = ROW_COUNT;
  IF written <> jsonb_array_length(items) THEN
    RAISE EXCEPTION 'resolve_operation: media_unavailable' USING ERRCODE = 'SH422';
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$_$;

ALTER FUNCTION app.operation_media_pin(p_ws uuid, p_op uuid, p_version uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.operation_record_progress(p_ws uuid, p_op uuid, p_token bigint, p_cursor text, p_refs jsonb, p_poll_in integer DEFAULT NULL::integer) RETURNS TABLE(outcome text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $_$
BEGIN
  PERFORM app.ledger_caller();
  IF NOT coalesce(p_ws = ANY (app.ws_ids()), false) THEN
    RAISE EXCEPTION 'ledger: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'operation_record_progress', true);
  IF (p_refs IS NOT NULL AND (jsonb_typeof(p_refs) IS DISTINCT FROM 'object' OR octet_length(p_refs::text) > 65536))
     OR (p_cursor IS NOT NULL AND p_cursor !~ '^(prepare:[0-9]{1,3}|await_processing|commit|done)$')
     OR (p_poll_in IS NOT NULL AND p_poll_in NOT BETWEEN 1 AND 86400) THEN
    RAISE EXCEPTION 'operation_record_progress: the references are an object of at most 64 KiB, the cursor a step and the poll delay 1 to 86400 seconds'
      USING ERRCODE = '22023';
  END IF;
  UPDATE app.operations AS o SET step_cursor = coalesce(p_cursor, o.step_cursor), provider_refs = coalesce(p_refs, o.provider_refs),
      next_check_at = CASE WHEN p_poll_in IS NULL THEN o.next_check_at
        ELSE clock_timestamp() + make_interval(secs => p_poll_in) END,
      lease_owner = CASE WHEN p_poll_in IS NULL THEN o.lease_owner END,
      lease_expires_at = CASE WHEN p_poll_in IS NULL THEN o.lease_expires_at END,
      heartbeat_at = CASE WHEN p_poll_in IS NULL THEN o.heartbeat_at END
    WHERE o.workspace_id = p_ws AND o.id = p_op AND o.fencing_token = p_token
      AND o.state IN ('claimed', 'processing', 'dispatching') AND (p_poll_in IS NULL OR o.state = 'processing')
      AND o.lease_expires_at > clock_timestamp();
  outcome := CASE WHEN FOUND THEN 'recorded' ELSE 'lost_lease' END;
  PERFORM set_config('app.job_purpose', 'ledger', true);
  RETURN NEXT;
END
$_$;

ALTER FUNCTION app.operation_record_progress(p_ws uuid, p_op uuid, p_token bigint, p_cursor text, p_refs jsonb, p_poll_in integer) OWNER TO shoutory_definer;

CREATE FUNCTION app.operation_transition(workspace_id uuid, operation_id uuid, token bigint, from_state text, to_state text, actor text, changes jsonb) RETURNS TABLE(outcome text, fencing_token bigint)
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
  -- A send under the same key is still a send: none goes while another send of the part is proven out.
  IF part_held AND resend AND operation_transition.changes ->> 'idempotent_resend' = 'true' THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    outcome := 'already_published';
    fencing_token := NULL;
    RETURN NEXT;
    RETURN;
  END IF;
  PERFORM set_config('app.idempotent_resend',
    CASE WHEN resend AND operation_transition.changes ->> 'idempotent_resend' = 'true' THEN 'true' ELSE 'false' END, true);
  UPDATE app.operations AS o SET
      state = operation_transition.to_state,
      last_actor = operation_transition.actor,
      effect = CASE WHEN resets THEN 'none' ELSE o.effect END,
      reason_code = CASE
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
      AND o.fencing_token = operation_transition.token AND o.state = operation_transition.from_state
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
  -- Only a publish goes from a send back to its place in the line: an edit and a delete are never in one.
  IF (operation_transition.from_state, operation_transition.to_state) = ('dispatching', 'pending') AND opkind <> 'publish' THEN
    RAISE EXCEPTION 'operation_transition: an operation of kind % does not go back to pending', opkind USING ERRCODE = 'SH409';
  END IF;
  IF ev IS NOT NULL THEN
    PERFORM app.ledger_add_evidence(operation_transition.workspace_id, operation_transition.operation_id, part,
      ev ->> 'kind', ev ->> 'level', ev ->> 'outcome_kind', ev -> 'refs');
  END IF;
  INSERT INTO app.outbox (workspace_id, type, payload)
    VALUES (operation_transition.workspace_id, 'operation.' || operation_transition.to_state,
      jsonb_build_object('operation_id', operation_transition.operation_id, 'from', operation_transition.from_state,
        'to', operation_transition.to_state));
  IF part_held THEN
    PERFORM app.ledger_apply_part_proof(operation_transition.workspace_id, operation_transition.operation_id);
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  outcome := 'moved';
  fencing_token := new_token;
  RETURN NEXT;
END
$_$;

ALTER FUNCTION app.operation_transition(workspace_id uuid, operation_id uuid, token bigint, from_state text, to_state text, actor text, changes jsonb) OWNER TO shoutory_definer;

-- Every ledger writer names a state; the row then says which kind of operation it was, and an edit or a delete that
-- ended is named for what happened to the post.
CREATE FUNCTION app.outbox_operation_event() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  operation_kind text;
BEGIN
  PERFORM set_config('app.job_purpose', 'operation_event', true);
  SELECT o.kind INTO operation_kind FROM app.operations AS o
    WHERE o.workspace_id = NEW.workspace_id AND o.id = (NEW.payload ->> 'operation_id')::uuid;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  IF operation_kind IS NOT NULL THEN
    NEW.payload := NEW.payload || jsonb_build_object('kind', operation_kind);
    NEW.type := CASE operation_kind || ' ' || NEW.type
      WHEN 'edit operation.published' THEN 'post.edit_published'
      WHEN 'edit operation.failed' THEN 'post.edit_failed'
      WHEN 'delete operation.published' THEN 'post.deleted'
      WHEN 'delete operation.failed' THEN 'post.delete_failed'
      ELSE NEW.type END;
  END IF;
  RETURN NEW;
END
$$;

ALTER FUNCTION app.outbox_operation_event() OWNER TO shoutory_definer;

CREATE FUNCTION app.operations_priority() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF NEW.last_actor = 'U' AND NEW.state IN ('retry_wait', 'pending')
     AND (TG_OP = 'INSERT' OR OLD.state IS DISTINCT FROM NEW.state) THEN
    NEW.priority := true;
  END IF;
  RETURN NEW;
END
$$;

ALTER FUNCTION app.operations_priority() OWNER TO shoutory_definer;

CREATE FUNCTION app.operations_rollup() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  shown text;
BEGIN
  IF NEW.variant_id IS NULL THEN
    RETURN NULL;
  END IF;
  IF NEW.kind = 'publish' THEN
    PERFORM app.ledger_rollup(NEW.workspace_id, NEW.variant_id, NEW.state);
  ELSIF NEW.kind = 'delete' THEN
    PERFORM set_config('app.job_purpose', 'operation_rollup', true);
    shown := CASE
      WHEN NEW.state = 'published' THEN CASE WHEN NEW.part_index = 0 THEN 'removed_at_provider' ELSE 'removal_pending' END
      WHEN NEW.state IN ('needs_human', 'unverified') THEN 'removal_unknown'
      WHEN NEW.state IN ('failed', 'cancelled', 'missed') THEN CASE WHEN NEW.effect = 'none' THEN
        CASE WHEN EXISTS (SELECT 1 FROM app.operations AS d WHERE d.workspace_id = NEW.workspace_id
          AND d.variant_id = NEW.variant_id AND d.kind = 'delete' AND d.state = 'published' AND d.id <> NEW.id)
          THEN 'removal_unknown' ELSE 'present' END END
      WHEN NEW.state = 'superseded_after_unknown_outcome' THEN NULL
      WHEN NEW.state IN ('blocked_reconnect', 'paused') AND TG_OP = 'UPDATE' THEN NULL
      ELSE 'removal_pending' END;
    IF shown IS NOT NULL THEN
      UPDATE app.post_variants AS v SET presence = shown, updated_at = clock_timestamp()
        WHERE v.workspace_id = NEW.workspace_id AND v.id = NEW.variant_id
          AND v.presence NOT IN ('removal_reported', shown);
      PERFORM app.ledger_rollup(NEW.workspace_id, NEW.variant_id, NULL);
    END IF;
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  END IF;
  RETURN NULL;
END
$$;

ALTER FUNCTION app.operations_rollup() OWNER TO shoutory_definer;

CREATE FUNCTION app.operations_usage() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'operation_usage', true);
  IF NEW.state IN ('provider_accepted', 'published') THEN
    -- A post proven published after its send was given up on counts again, once: by the rows of the last commit call,
    -- not those of an earlier call that was refused.
    UPDATE app.provider_quota_ledger AS l SET state = 'booked'
      WHERE l.operation_id = NEW.id AND l.state IN ('reserved', 'refunded')
        AND l.attempt_id = (SELECT a.id FROM app.operation_attempts AS a
          WHERE a.workspace_id = NEW.workspace_id AND a.operation_id = NEW.id AND a.step = 'commit'
          ORDER BY a.attempt_no DESC LIMIT 1);
    UPDATE app.usage_reservations AS u SET state = 'booked'
      WHERE u.workspace_id = NEW.workspace_id AND u.operation_id = NEW.id AND u.state IN ('reserved', 'released');
  ELSE
    IF NEW.effect = 'none' THEN
      UPDATE app.provider_quota_ledger AS l SET state = 'refunded'
        WHERE l.operation_id = NEW.id AND l.state IN ('reserved', 'booked');
    END IF;
    IF NEW.state = 'superseded_after_unknown_outcome' OR (NEW.effect = 'none' AND NEW.state IN ('failed', 'cancelled', 'missed')) THEN
      UPDATE app.usage_reservations AS u SET state = 'released'
        WHERE u.workspace_id = NEW.workspace_id AND u.operation_id = NEW.id AND u.state IN ('reserved', 'booked');
    END IF;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN NULL;
END
$$;

ALTER FUNCTION app.operations_usage() OWNER TO shoutory_definer;

CREATE FUNCTION app.operations_budget() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  pid uuid;
BEGIN
  IF NEW.variant_id IS NULL OR NEW.kind <> 'publish' THEN
    RETURN NULL;
  END IF;
  PERFORM set_config('app.job_purpose', 'operation_rollup', true);
  SELECT v.post_id INTO pid FROM app.post_variants AS v WHERE v.workspace_id = NEW.workspace_id AND v.id = NEW.variant_id;
  IF pid IS NOT NULL AND NEW.state = 'published' THEN
    PERFORM app.agent_unit_late(NEW.workspace_id, pid, NEW.variant_id);
  ELSIF pid IS NOT NULL THEN
    -- A send that will not go out gives back units only: nobody is asked from here, so no unit may move.
    PERFORM app.agent_units_sync(NEW.workspace_id, pid, p_return => true);
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN NULL;
END
$$;

ALTER FUNCTION app.operations_budget() OWNER TO shoutory_definer;

CREATE FUNCTION app.record_evidence(workspace_id uuid, operation_id uuid, kind text, level text, outcome_kind text, refs jsonb) RETURNS TABLE(evidence_id uuid, moved boolean)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  seen record;
  post record;
  proof boolean;
  sent boolean;
  given_up boolean;
  stopped integer := 0;
  waiting boolean := false;
BEGIN
  PERFORM set_config('app.job_purpose', 'record_evidence', true);
  PERFORM app.media_caller(record_evidence.workspace_id, 6, true);
  -- Proof that a publish made its post may stop a second send and take it out of an approval, so the approval's locks
  -- come first. Other evidence takes none: it is often written after the operation's, where they would come too late.
  SELECT v.post_id, v.id AS variant_id, o.part_index INTO post FROM app.operations AS o
    JOIN app.post_variants AS v ON v.workspace_id = o.workspace_id AND v.id = o.variant_id
    WHERE o.workspace_id = record_evidence.workspace_id AND o.id = record_evidence.operation_id AND o.kind = 'publish';
  proof := FOUND AND coalesce(record_evidence.kind IN ('accepted', 'verified', 'observed')
    AND record_evidence.outcome_kind IN ('post', 'draft_delivered'), false);
  IF proof THEN
    PERFORM app.approval_lock_open(record_evidence.workspace_id, post.post_id);
  END IF;
  PERFORM app.ledger_prelock(record_evidence.workspace_id, record_evidence.operation_id);
  IF proof THEN
    -- A send that was given up on may have a replacement waiting in a queue slot.
    IF EXISTS (SELECT 1 FROM app.operations AS o
        JOIN app.operation_attempts AS a ON a.workspace_id = o.workspace_id AND a.operation_id = o.id
        WHERE o.workspace_id = record_evidence.workspace_id AND o.id = record_evidence.operation_id
          AND a.step = 'commit' AND o.state IN ('superseded_after_unknown_outcome', 'cancelled', 'failed', 'missed')) THEN
      PERFORM app.approval_release_slot(record_evidence.workspace_id, post.post_id, post.variant_id);
    END IF;
    PERFORM app.approval_lock_grants(record_evidence.workspace_id, post.post_id);
    PERFORM 1 FROM app.operations AS o WHERE o.workspace_id = record_evidence.workspace_id
      AND o.variant_id = post.variant_id AND o.kind = 'publish' AND o.part_index = post.part_index
      ORDER BY o.id FOR NO KEY UPDATE;
  END IF;
  SELECT o.state, o.effect, o.part_index, o.kind INTO seen FROM app.operations AS o
    WHERE o.workspace_id = record_evidence.workspace_id AND o.id = record_evidence.operation_id FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'record_evidence: refused' USING ERRCODE = '42501';
  END IF;
  sent := seen.kind = 'publish' AND EXISTS (SELECT 1 FROM app.operation_attempts AS a
    WHERE a.workspace_id = record_evidence.workspace_id AND a.operation_id = record_evidence.operation_id
      AND a.step = 'commit');
  given_up := sent AND seen.state IN ('superseded_after_unknown_outcome', 'cancelled', 'failed', 'missed');
  evidence_id := app.ledger_add_evidence(record_evidence.workspace_id, record_evidence.operation_id, seen.part_index,
    record_evidence.kind, record_evidence.level, record_evidence.outcome_kind, record_evidence.refs);
  moved := coalesce(CASE seen.kind
      WHEN 'edit' THEN record_evidence.kind = 'edit_applied' AND record_evidence.outcome_kind IS NULL
      WHEN 'delete' THEN record_evidence.kind = 'removed' AND record_evidence.outcome_kind IS NULL
      ELSE record_evidence.kind IN ('accepted', 'verified', 'observed')
        AND record_evidence.outcome_kind IN ('post', 'draft_delivered')
    END, false)
    AND (given_up OR (seen.state NOT IN ('published', 'failed', 'cancelled', 'missed', 'superseded_after_unknown_outcome')
      AND (seen.effect <> 'none' OR seen.state IN ('processing', 'provider_accepted') OR sent)));
  IF proof AND given_up THEN
    -- A replacement may not be an operation yet: it waits for its time or for an approver.
    waiting := EXISTS (SELECT 1 FROM app.post_variants AS v WHERE v.workspace_id = record_evidence.workspace_id
      AND v.id = post.variant_id AND v.schedule_state IN ('scheduled', 'needs_approval'));
    -- The part is out, so whatever still waits to send it stops, in the ledger and in an approval.
    SELECT p.stopped INTO stopped
      FROM app.ledger_apply_part_proof(record_evidence.workspace_id, record_evidence.operation_id, false) AS p;
    PERFORM app.approval_withdraw_variant(record_evidence.workspace_id, post.post_id, post.variant_id);
    SELECT moved AND coalesce(p.published_id = record_evidence.operation_id, false) INTO moved
      FROM app.ledger_apply_part_proof(record_evidence.workspace_id, record_evidence.operation_id) AS p;
  ELSIF moved THEN
    UPDATE app.operations AS o SET state = 'published', last_actor = 'E', reason_code = NULL, blocked_since = NULL,
        lease_owner = NULL, lease_expires_at = NULL, heartbeat_at = NULL, processing_deadline = NULL,
        poll_deadline = NULL, external_id = coalesce(record_evidence.refs ->> 'external_id', o.external_id)
      WHERE o.workspace_id = record_evidence.workspace_id AND o.id = record_evidence.operation_id;
  END IF;
  -- A person is told of late proof that could not publish, and of proof that stopped a second send.
  INSERT INTO app.outbox (workspace_id, type, payload)
    SELECT record_evidence.workspace_id, e.type,
        jsonb_strip_nulls(jsonb_build_object('operation_id', record_evidence.operation_id, 'evidence_id', evidence_id,
          'from', seen.state, 'to', CASE WHEN moved THEN 'published' ELSE seen.state END,
          'replacement_stopped', e.replaced))
      -- A send that was given up on was announced as published where it was moved.
      FROM (VALUES ('operation.published', moved AND NOT given_up, NULL::boolean),
        -- Only a part now known to be out can be promised not to go twice.
        ('operation.late_evidence', CASE WHEN moved THEN stopped > 0 OR waiting
          ELSE given_up OR seen.state = 'superseded_after_unknown_outcome' END,
          CASE WHEN moved AND (stopped > 0 OR waiting) THEN true END)) AS e (type, told, replaced)
      WHERE e.told;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN NEXT;
END
$$;

ALTER FUNCTION app.record_evidence(workspace_id uuid, operation_id uuid, kind text, level text, outcome_kind text, refs jsonb) OWNER TO shoutory_definer;

CREATE FUNCTION app.resolve_operation(p_ws uuid, p_op uuid, p_kind text, p_args jsonb DEFAULT '{}'::jsonb) RETURNS TABLE(new_operation_id uuid)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  pid uuid;
  vid uuid;
  locked uuid[];
  covered boolean := false;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  IF coalesce(p_kind IN ('reschedule', 'publish_late', 'supersede'), false)
     AND jsonb_typeof(p_args) IS NOT DISTINCT FROM 'object'
     AND app.tenancy_rank(p_ws, app.principal_id()) >= 3 THEN
    -- A later part, an edit and a delete go out under the approval the post already has.
    SELECT v.post_id, v.id INTO pid, vid FROM app.operations AS o
      JOIN app.post_variants AS v ON v.workspace_id = o.workspace_id AND v.id = o.variant_id
      WHERE o.workspace_id = p_ws AND o.id = p_op
        AND (p_kind = 'reschedule' OR (o.kind = 'publish' AND o.part_index = 0));
    IF FOUND THEN
      locked := app.approval_lock_open(p_ws, pid);
      -- Replacing a send of a proven part sends nothing, so no approval ends for it.
      covered := app.post_needs_approval(p_ws, pid)
        AND NOT (p_kind = 'supersede' AND app.ledger_part_proven(p_ws, p_op));
      IF covered AND p_args ->> 'confirm_approval_reset' IS DISTINCT FROM 'true' THEN
        RAISE EXCEPTION 'resolve_operation: approval_reset_needs_confirm' USING ERRCODE = 'SH409';
      END IF;
    END IF;
    RETURN QUERY SELECT c.new_operation_id FROM app.resolve_operation_core(p_ws, p_op, p_kind,
      p_args - 'confirm_approval_reset', covered AND p_kind <> 'reschedule') AS c;
    -- Asked again under the post's lock, in case the proof arrived after the question above.
    IF FOUND AND pid IS NOT NULL AND (p_kind = 'reschedule' OR (covered AND NOT app.ledger_part_proven(p_ws, p_op))) THEN
      PERFORM app.approval_resubmit(p_ws, pid, locked, ARRAY[vid], 'rescheduled');
    END IF;
  ELSE
    RETURN QUERY SELECT c.new_operation_id FROM app.resolve_operation_core(p_ws, p_op, p_kind, p_args) AS c;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.resolve_operation(p_ws uuid, p_op uuid, p_kind text, p_args jsonb) OWNER TO shoutory_definer;

CREATE FUNCTION app.resolve_operation_core(p_ws uuid, p_op uuid, p_kind text, p_args jsonb DEFAULT '{}'::jsonb, p_again boolean DEFAULT false) RETURNS TABLE(new_operation_id uuid)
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

ALTER FUNCTION app.resolve_operation_core(p_ws uuid, p_op uuid, p_kind text, p_args jsonb, p_again boolean) OWNER TO shoutory_definer;

CREATE FUNCTION app.restore_workspaces() RETURNS TABLE(workspace_id uuid)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR app.job_purpose() IS DISTINCT FROM 'restore' THEN
    RAISE EXCEPTION 'restore: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'restore_workspaces', true);
  RETURN QUERY SELECT w.id FROM app.workspaces AS w ORDER BY w.id;
  PERFORM set_config('app.job_purpose', 'restore', true);
END
$$;

ALTER FUNCTION app.restore_workspaces() OWNER TO shoutory_definer;

-- After a restore of an older backup: holds what may already have gone out, and hands every unfinished send to a person.
CREATE FUNCTION app.restore_hold(p_ws uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  r record;
  org uuid;
  at_time timestamp with time zone;
  held uuid[] := '{}';
  touched uuid[];
  marked integer := 0;
  moved integer := 0;
  asked constant text[] := ARRAY['pending', 'claimed', 'processing', 'dispatching', 'provider_accepted', 'retry_wait',
    'paused', 'blocked_reconnect', 'unknown_external_state', 'reconciling'];
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR app.job_purpose() IS DISTINCT FROM 'restore' THEN
    RAISE EXCEPTION 'restore: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'restore_hold', true);
  SELECT w.organization_id INTO org FROM app.workspaces AS w WHERE w.id = p_ws FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    PERFORM set_config('app.job_purpose', 'restore', true);
    RETURN;
  END IF;
  at_time := clock_timestamp();
  -- A workspace asked to be deleted is held too: the request can still be cancelled. Every restore moves the time, so
  -- that what was made after an earlier one counts as older than this one.
  UPDATE app.workspaces AS w SET restore_hold_at = at_time WHERE w.id = p_ws;
  -- What would still be sent, now or after an approval, with a time that has come; and every begun thread.
  SELECT coalesce(array_agg(v.id), '{}') INTO held FROM app.post_variants AS v
    JOIN app.posts AS p ON p.workspace_id = v.workspace_id AND p.id = v.post_id
    WHERE v.workspace_id = p_ws AND v.restore_held_at IS NULL AND p.deleted_at IS NULL
      AND v.schedule_state IN ('needs_approval', 'approved', 'scheduled', 'held', 'in_progress')
      AND (v.due_at <= at_time OR (v.publish_now AND v.schedule_state IN ('needs_approval', 'approved'))
        OR EXISTS (SELECT 1 FROM app.operations AS o WHERE o.workspace_id = v.workspace_id AND o.variant_id = v.id
          AND o.kind = 'publish' AND o.state = 'published'));
  SELECT held || coalesce(array_agg(o.variant_id), '{}') INTO touched FROM app.operations AS o
    WHERE o.workspace_id = p_ws AND (o.state = ANY (asked) OR (o.state = 'needs_human' AND o.effect = 'none'));
  PERFORM 1 FROM app.posts AS p WHERE p.workspace_id = p_ws AND p.id IN (SELECT v.post_id FROM app.post_variants AS v
      WHERE v.workspace_id = p_ws AND v.id = ANY (touched))
    ORDER BY p.id FOR NO KEY UPDATE;
  PERFORM 1 FROM app.post_variants AS v WHERE v.workspace_id = p_ws AND v.id = ANY (touched)
    ORDER BY v.id FOR NO KEY UPDATE;
  PERFORM 1 FROM app.channels AS c WHERE c.workspace_id = p_ws AND c.id IN (SELECT v.channel_id
      FROM app.post_variants AS v WHERE v.workspace_id = p_ws AND v.id = ANY (touched))
    ORDER BY c.id FOR SHARE;
  UPDATE app.post_variants AS v SET restore_held_at = at_time, updated_at = at_time
    WHERE v.workspace_id = p_ws AND v.id = ANY (held);
  GET DIAGNOSTICS marked = ROW_COUNT;
  FOR r IN
    SELECT o.id, o.state FROM app.operations AS o
      WHERE o.workspace_id = p_ws AND (o.state = ANY (asked)
        OR (o.state = 'needs_human' AND o.effect = 'none' AND o.reason_code IS DISTINCT FROM 'restored'))
      ORDER BY o.id FOR NO KEY UPDATE
  LOOP
    -- A delete may be asked again, so it keeps its effect; anything else may have reached the network.
    UPDATE app.operations AS o SET state = 'needs_human', last_actor = 'S', reason_code = 'restored',
        effect = CASE WHEN o.effect = 'none' AND o.kind <> 'delete' THEN 'possible' ELSE o.effect END,
        lease_owner = NULL, lease_expires_at = NULL, poll_deadline = NULL, processing_deadline = NULL,
        blocked_since = NULL
      WHERE o.workspace_id = p_ws AND o.id = r.id;
    IF r.state <> 'needs_human' THEN
      INSERT INTO app.outbox (workspace_id, type, payload) VALUES (p_ws, 'operation.needs_human',
        jsonb_build_object('operation_id', r.id, 'from', r.state, 'to', 'needs_human'));
    END IF;
    moved := moved + 1;
  END LOOP;
  PERFORM app.audit_append(p_ws, org, 'job', 'restore', 'restore.held', 'workspace', p_ws::text, NULL, NULL,
    jsonb_build_object('variants', marked, 'operations', moved));
  PERFORM set_config('app.job_purpose', 'restore', true);
END
$$;

ALTER FUNCTION app.restore_hold(p_ws uuid) OWNER TO shoutory_definer;

-- A feed reads again from a fresh start, so an item posted after the backup is not posted a second time.
CREATE FUNCTION app.restore_feeds() RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR app.job_purpose() IS DISTINCT FROM 'restore' THEN
    RAISE EXCEPTION 'restore: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'restore_feeds', true);
  -- The last read is cleared too: without it a first answer of "not modified" would use up the fresh start.
  UPDATE app.rss_feeds AS f SET etag = NULL, last_modified = NULL, last_fetched_at = NULL;
  PERFORM set_config('app.job_purpose', 'restore', true);
END
$$;

ALTER FUNCTION app.restore_feeds() OWNER TO shoutory_definer;

-- What a restored copy still had waiting to go out is stopped: the live instance may have sent it. Events nobody was
-- told of yet are dropped; the caller names the kinds that only tell someone, and work still owed is kept.
CREATE FUNCTION app.restore_drop_unsent(p_types text[]) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR app.job_purpose() IS DISTINCT FROM 'restore' OR p_types IS NULL THEN
    RAISE EXCEPTION 'restore: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'restore_drop_unsent', true);
  -- A mail that will not go loses the link it carried.
  UPDATE app.email_outbox AS e SET state = 'failed', claimed_until = NULL, link_ciphertext = NULL, link_iv = NULL,
      link_auth_tag = NULL, link_wrap_iv = NULL, link_wrap_tag = NULL, link_wrapped_dek = NULL, link_key_id = NULL,
      link_format_version = NULL, link_generation = NULL
    WHERE e.state IN ('pending', 'sending');
  UPDATE app.notification_deliveries AS d SET state = 'failed', claimed_until = NULL
    WHERE d.state IN ('pending', 'sending');
  DELETE FROM app.outbox AS o WHERE o.dispatched_at IS NULL AND o.dead_at IS NULL AND o.type = ANY (p_types);
  UPDATE app.webhook_deliveries AS d SET status = 'cancelled', next_attempt_at = NULL, claim = NULL,
      claim_expires_at = NULL
    WHERE d.status = 'pending';
  PERFORM set_config('app.job_purpose', 'restore', true);
END
$$;

ALTER FUNCTION app.restore_drop_unsent(p_types text[]) OWNER TO shoutory_definer;

-- Everything that waits to be used to get in ends: what was taken back after the backup cannot be told from what was not.
CREATE FUNCTION app.restore_revoke_access() RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR app.job_purpose() IS DISTINCT FROM 'restore' THEN
    RAISE EXCEPTION 'restore: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'restore_revoke', true);
  -- A plain step of one could bring back a cookie that was voided after the backup. People's rows are written first,
  -- as every writer of theirs takes them.
  UPDATE auth."user" AS u SET known_browser_epoch = u.known_browser_epoch + 1000000;
  UPDATE app.invitations AS i SET revoked_at = now() WHERE i.accepted_at IS NULL AND i.revoked_at IS NULL;
  UPDATE app.organization_invitations AS i SET revoked_at = now()
    WHERE i.accepted_at IS NULL AND i.revoked_at IS NULL;
  UPDATE app.portal_grants AS g SET revoked_at = now() WHERE g.revoked_at IS NULL;
  -- Connect links are share links too.
  UPDATE app.share_links AS l SET revoked_at = now() WHERE l.revoked_at IS NULL;
  DELETE FROM app.media_upload_links AS l WHERE l.consumed_at IS NULL;
  DELETE FROM app.admin_links;
  DELETE FROM auth.device_code;
  DELETE FROM auth.verification;
  DELETE FROM auth.session;
  -- No copy runs while a restore does, so each one the dump names has ended without saying so.
  UPDATE app.worker_heartbeats AS w SET stopped_at = now() WHERE w.stopped_at IS NULL;
  PERFORM set_config('app.job_purpose', 'restore', true);
END
$$;

ALTER FUNCTION app.restore_revoke_access() OWNER TO shoutory_definer;

-- The digest of the period under way is written as sent, so what it would have said is not mailed a second time.
CREATE FUNCTION app.restore_digest(p_ws uuid, p_member uuid, p_start timestamp with time zone, p_end timestamp with time zone) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR app.job_purpose() IS DISTINCT FROM 'restore' THEN
    RAISE EXCEPTION 'restore: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'restore_digest', true);
  INSERT INTO app.digest_runs (workspace_id, member_id, period_start, period_end, snapshot, state, sent_at)
    VALUES (p_ws, p_member, p_start, p_end, pg_current_snapshot(), 'sent', clock_timestamp())
    ON CONFLICT ON CONSTRAINT digest_runs_period_key DO NOTHING;
  PERFORM set_config('app.job_purpose', 'restore', true);
END
$$;

ALTER FUNCTION app.restore_digest(p_ws uuid, p_member uuid, p_start timestamp with time zone, p_end timestamp with time zone) OWNER TO shoutory_definer;

-- One audit row's facts, for the worker to write its entry outside the backups.
CREATE FUNCTION app.access_entry_read(p_id uuid) RETURNS TABLE(at timestamp with time zone, action text, organization_id uuid, workspace_id uuid, resource_kind text, resource_id text, metadata jsonb)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR app.job_purpose() IS DISTINCT FROM 'access_ledger' THEN
    RAISE EXCEPTION 'access_entry_read: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'access_ledger_read', true);
  RETURN QUERY SELECT l.at, l.action, l.organization_id, l.workspace_id, l.resource_kind, l.resource_id, l.metadata
    FROM app.audit_logs AS l WHERE l.id = p_id;
  PERFORM set_config('app.job_purpose', 'access_ledger', true);
END
$$;

ALTER FUNCTION app.access_entry_read(p_id uuid) OWNER TO shoutory_definer;

-- The entries whose act the copy's log already holds, as the act or as an earlier replay of it: they are not done again.
CREATE FUNCTION app.restore_access_known(p_ids uuid[], p_since timestamp with time zone) RETURNS TABLE(id uuid)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR app.job_purpose() IS DISTINCT FROM 'restore' THEN
    RAISE EXCEPTION 'restore: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'restore_access', true);
  RETURN QUERY
    SELECT l.id FROM app.audit_logs AS l WHERE l.at >= p_since AND l.id = ANY (p_ids)
    UNION
    SELECT (l.metadata ->> 'replay_of')::uuid FROM app.audit_logs AS l
      WHERE l.at >= p_since AND l.actor_kind = 'job' AND l.actor_ref = 'restore'
        AND l.metadata ->> 'replay_of' = ANY (p_ids::text[]);
  PERFORM set_config('app.job_purpose', 'restore', true);
END
$$;

ALTER FUNCTION app.restore_access_known(p_ids uuid[], p_since timestamp with time zone) OWNER TO shoutory_definer;

-- One act that took access away, done again, with the row that says so in the same transaction. The answer is what an
-- operator still has to look at, or nothing; it is empty when the copy does not hold what the act was done in.
CREATE FUNCTION app.restore_access(p_entry uuid, p_action text, p_org uuid, p_ws uuid, p_kind text, p_target text, p_user uuid, p_data jsonb) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  note text;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR app.job_purpose() IS DISTINCT FROM 'restore' THEN
    RAISE EXCEPTION 'restore: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'restore_access', true);
  -- A workspace or organization made after the backup, or erased again: nothing is written about it.
  IF (p_ws IS NOT NULL AND NOT EXISTS (SELECT 1 FROM app.workspaces AS w WHERE w.id = p_ws))
     OR (p_org IS NOT NULL AND NOT EXISTS (SELECT 1 FROM app.organizations AS o WHERE o.id = p_org)) THEN
    PERFORM set_config('app.job_purpose', 'restore', true);
    RETURN '';
  END IF;
  -- What the act names is locked first, in rank order (a person, then an organization before its workspaces), so that
  -- no branch below waits for a row of an earlier rank.
  PERFORM 1 FROM auth."user" AS u WHERE u.id = p_user FOR NO KEY UPDATE;
  PERFORM 1 FROM app.organizations AS o WHERE o.id = p_org FOR NO KEY UPDATE;
  PERFORM 1 FROM app.workspaces AS w WHERE w.id = p_ws FOR NO KEY UPDATE;
  PERFORM 1 FROM app.api_keys AS a WHERE a.id::text = p_target OR a.created_by_actor_ref = p_user
    ORDER BY a.id FOR NO KEY UPDATE;
  PERFORM 1 FROM app.oauth_workspace_grants AS x
    WHERE x.id::text = p_target OR x.client_id = p_target OR x.user_id = p_user ORDER BY x.id FOR NO KEY UPDATE;
  PERFORM 1 FROM app.agent_policies AS x WHERE x.id::text = p_target FOR NO KEY UPDATE;
  -- Done already: what a person set since stays.
  IF app.restore_access_done(p_entry, p_kind, coalesce(p_target, p_user::text)) THEN
    PERFORM set_config('app.job_purpose', 'restore', true);
    RETURN '';
  END IF;
  note := CASE
    WHEN p_action IN ('organization.member_removed', 'sso.break_glass_set', 'sso.enforcement_changed',
        'organization.deletion_requested', 'organization.deletion_restored')
      THEN app.restore_access_organization(p_action, p_org, p_target, p_user, p_data)
    WHEN p_action IN ('member.left', 'member.removed', 'member.role_changed', 'member.approval_requirement_changed',
        'workspace.owner_transferred', 'role.updated')
      THEN app.restore_access_member(p_action, p_ws, p_target, p_user, p_data)
    WHEN p_action LIKE 'api\_key.%' OR p_action LIKE 'oauth.%' OR p_action = 'agent_policy.saved'
      THEN app.restore_access_key(p_action, p_ws, p_target, p_user, p_data)
    WHEN p_action = 'auth.account_handover'
      THEN app.restore_access_handover(p_user)
    WHEN p_action LIKE 'auth.%' OR p_action LIKE 'user.%'
      THEN app.restore_access_account(p_action, p_user, p_data)
    ELSE app.restore_access_resource(p_action, p_ws, p_target, p_data)
  END;
  PERFORM app.restore_access_record(p_entry, p_action, p_org, p_ws, p_kind, coalesce(p_target, p_user::text));
  PERFORM set_config('app.job_purpose', 'restore', true);
  RETURN note;
END
$$;

ALTER FUNCTION app.restore_access(p_entry uuid, p_action text, p_org uuid, p_ws uuid, p_kind text, p_target text, p_user uuid, p_data jsonb) OWNER TO shoutory_definer;

-- A client contact's access, done again. It stands apart from restore_access because a contact is locked after an
-- approval grant, which the acts on a member reach.
CREATE FUNCTION app.restore_access_contact(p_entry uuid, p_action text, p_ws uuid, p_target text) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  org uuid;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR app.job_purpose() IS DISTINCT FROM 'restore' THEN
    RAISE EXCEPTION 'restore: refused' USING ERRCODE = '42501';
  END IF;
  IF p_action IS DISTINCT FROM 'portal.contact_disabled' AND p_action IS DISTINCT FROM 'portal.contact_enabled' THEN
    RAISE EXCEPTION 'restore_access: no handler for %', p_action USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'restore_access', true);
  SELECT w.organization_id INTO org FROM app.workspaces AS w WHERE w.id = p_ws FOR NO KEY UPDATE;
  IF NOT FOUND OR app.restore_access_done(p_entry, 'portal_contact', p_target) THEN
    PERFORM set_config('app.job_purpose', 'restore', true);
    RETURN '';
  END IF;
  PERFORM app.portal_contact_set(p_ws, p_target::uuid, p_action = 'portal.contact_enabled');
  PERFORM app.restore_access_record(p_entry, p_action, org, p_ws, 'portal_contact', p_target);
  PERFORM set_config('app.job_purpose', 'restore', true);
  RETURN NULL;
END
$$;

ALTER FUNCTION app.restore_access_contact(p_entry uuid, p_action text, p_ws uuid, p_target text) OWNER TO shoutory_definer;

CREATE FUNCTION app.restore_access_done(p_entry uuid, p_kind text, p_resource text) RETURNS boolean
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  RETURN EXISTS (SELECT 1 FROM app.audit_logs AS l WHERE l.resource_kind = p_kind AND l.resource_id = p_resource
    AND l.actor_kind = 'job' AND l.actor_ref = 'restore' AND l.metadata ->> 'replay_of' = p_entry::text);
END
$$;

ALTER FUNCTION app.restore_access_done(p_entry uuid, p_kind text, p_resource text) OWNER TO shoutory_definer;

CREATE FUNCTION app.restore_access_record(p_entry uuid, p_action text, p_org uuid, p_ws uuid, p_kind text, p_resource text) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  PERFORM app.audit_append(p_ws, p_org, 'job', 'restore', p_action, p_kind, p_resource, NULL, NULL,
    jsonb_build_object('replay_of', p_entry));
END
$$;

ALTER FUNCTION app.restore_access_record(p_entry uuid, p_action text, p_org uuid, p_ws uuid, p_kind text, p_resource text) OWNER TO shoutory_definer;

-- What leaving a workspace does, for a replay: the row, the keys, the app grants and what only this person could end.
CREATE FUNCTION app.restore_access_leave(p_ws uuid, p_user uuid) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  marked constant boolean := app.approval_marked(p_ws, p_user);
BEGIN
  DELETE FROM app.workspace_members AS m WHERE m.workspace_id = p_ws AND m.user_id = p_user;
  PERFORM app.api_keys_revoke_orphaned(p_user, p_ws);
  PERFORM app.revoke_member_oauth_grants(p_user, p_ws, NULL);
  IF marked THEN
    PERFORM app.marked_stop_sources(ARRAY[p_ws], p_user);
    PERFORM app.marked_close_open_requests(ARRAY[p_ws], p_user);
  END IF;
  PERFORM app.agent_close_open_requests(ARRAY[p_ws], p_user);
  PERFORM app.approval_recheck_deciders(p_ws);
END
$$;

ALTER FUNCTION app.restore_access_leave(p_ws uuid, p_user uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.restore_access_member(p_action text, p_ws uuid, p_target text, p_user uuid, p_data jsonb) RETURNS text
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  held text;
BEGIN
  PERFORM 1 FROM app.workspaces AS w WHERE w.id = p_ws FOR NO KEY UPDATE;
  SELECT ro.key INTO held FROM app.workspace_members AS m JOIN app.roles AS ro ON ro.id = m.role_id
    WHERE m.workspace_id = p_ws AND m.user_id = p_user;
  IF held IS NULL AND p_action <> 'role.updated' THEN
    RETURN CASE p_action WHEN 'workspace.owner_transferred'
      THEN format('the new Owner is not a member in this copy: set the Owner by hand. Its Owner in this copy can hand '
        'it over; where there is none, run: shoutory workspace set-owner %s --email <their address>', p_ws) END;
  END IF;
  IF p_action = 'workspace.owner_transferred' THEN
    UPDATE app.workspace_members AS m SET role_id = (SELECT w.id FROM app.role_by_key(p_ws, 'owner') AS w)
      WHERE m.workspace_id = p_ws AND m.user_id = p_user;
    UPDATE app.workspace_members AS m SET role_id = (SELECT w.id FROM app.role_by_key(p_ws, 'admin') AS w)
      WHERE m.workspace_id = p_ws AND m.user_id <> p_user
        AND m.role_id = (SELECT w.id FROM app.role_by_key(p_ws, 'owner') AS w);
  ELSIF p_action = 'member.approval_requirement_changed' THEN
    UPDATE app.workspace_members AS m SET needs_approval = (p_data ->> 'to')::boolean
      WHERE m.workspace_id = p_ws AND m.user_id = p_user;
  ELSIF held = 'owner' THEN
    RETURN 'not changed: this person is the Owner of the workspace in this copy';
  ELSIF p_action = 'member.role_changed' THEN
    -- A role the copy does not know becomes the least one.
    UPDATE app.workspace_members AS m SET role_id = coalesce(
        (SELECT w.id FROM app.role_by_key(p_ws, p_data ->> 'to') AS w),
        (SELECT w.id FROM app.role_by_key(p_ws, 'viewer') AS w))
      WHERE m.workspace_id = p_ws AND m.user_id = p_user;
  ELSIF p_action = 'role.updated' THEN
    UPDATE app.roles AS r SET permissions = ARRAY(SELECT c FROM unnest(r.permissions) AS c
        WHERE NOT coalesce(p_data -> 'removed', '[]'::jsonb) ? c)
      WHERE r.workspace_id = p_ws AND r.id = p_target::uuid;
  ELSE
    PERFORM app.restore_access_leave(p_ws, p_user);
  END IF;
  PERFORM app.approval_recheck_deciders(p_ws);
  RETURN NULL;
END
$$;

ALTER FUNCTION app.restore_access_member(p_action text, p_ws uuid, p_target text, p_user uuid, p_data jsonb) OWNER TO shoutory_definer;

-- A person leaves an organization and each of its workspaces; the organization is locked first.
CREATE FUNCTION app.restore_access_org_leave(p_org uuid, p_user uuid) RETURNS text
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  space uuid;
BEGIN
  IF EXISTS (SELECT 1 FROM app.organization_members AS m
      WHERE m.organization_id = p_org AND m.user_id = p_user AND m.org_role = 'owner')
     OR EXISTS (SELECT 1 FROM app.workspaces AS w JOIN app.workspace_members AS m ON m.workspace_id = w.id
      JOIN app.roles AS r ON r.id = m.role_id
      WHERE w.organization_id = p_org AND m.user_id = p_user AND r.key = 'owner') THEN
    RETURN 'not removed: this person is an Owner there in this copy';
  END IF;
  FOR space IN SELECT w.id FROM app.workspaces AS w WHERE w.organization_id = p_org ORDER BY w.id LOOP
    PERFORM 1 FROM app.workspaces AS w WHERE w.id = space FOR NO KEY UPDATE;
    IF EXISTS (SELECT 1 FROM app.workspace_members AS m WHERE m.workspace_id = space AND m.user_id = p_user) THEN
      PERFORM app.restore_access_leave(space, p_user);
    END IF;
  END LOOP;
  PERFORM app.api_keys_revoke_all(p_user, p_org);
  PERFORM app.revoke_member_oauth_grants(p_user, NULL, p_org);
  DELETE FROM app.organization_members AS m WHERE m.organization_id = p_org AND m.user_id = p_user;
  RETURN NULL;
END
$$;

ALTER FUNCTION app.restore_access_org_leave(p_org uuid, p_user uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.restore_access_organization(p_action text, p_org uuid, p_target text, p_user uuid, p_data jsonb) RETURNS text
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  PERFORM 1 FROM app.organizations AS o WHERE o.id = p_org FOR NO KEY UPDATE;
  IF p_action = 'organization.member_removed' THEN
    RETURN app.restore_access_org_leave(p_org, p_user);
  ELSIF p_action = 'sso.break_glass_set' THEN
    UPDATE app.organization_members AS m SET break_glass = (p_data ->> 'on')::boolean
      WHERE m.organization_id = p_org AND m.user_id = p_user;
  ELSIF p_action = 'sso.enforcement_changed' THEN
    -- Turning it on where nothing could sign anyone in would lock the organization out.
    IF (p_data ->> 'enforced')::boolean AND NOT (app.sso_break_glass_ok(p_org, NULL)
        AND EXISTS (SELECT 1 FROM app.sso_providers AS p WHERE p.organization_id = p_org)
        AND EXISTS (SELECT 1 FROM app.organization_sso_domains AS d
          WHERE d.id = p_target::uuid AND d.organization_id = p_org AND d.verified_at IS NOT NULL)) THEN
      RETURN 'single sign-on left not required: no verified domain, provider or other way in';
    END IF;
    UPDATE app.organization_sso_domains AS d SET enforced = (p_data ->> 'enforced')::boolean
      WHERE d.id = p_target::uuid AND d.organization_id = p_org;
  ELSE
    PERFORM app.restore_access_deletion(p_action, p_org, NULL, p_data);
  END IF;
  RETURN NULL;
END
$$;

ALTER FUNCTION app.restore_access_organization(p_action text, p_org uuid, p_target text, p_user uuid, p_data jsonb) OWNER TO shoutory_definer;

-- A deletion asked for is on its way again from its first date; one taken back is taken back. One of the two ids is set.
CREATE FUNCTION app.restore_access_deletion(p_action text, p_org uuid, p_ws uuid, p_data jsonb) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  since constant timestamptz := (p_data ->> 'since')::timestamptz;
  subject constant uuid := coalesce(p_org, p_ws);
  kind constant text := CASE WHEN p_org IS NULL THEN 'workspace' ELSE 'organization' END;
  asked timestamptz;
BEGIN
  asked := coalesce((SELECT o.deletion_requested_at FROM app.organizations AS o WHERE o.id = p_org),
    (SELECT w.deletion_requested_at FROM app.workspaces AS w WHERE w.id = p_ws));
  IF p_action LIKE '%.deletion\_requested' THEN
    IF asked IS NOT NULL THEN RETURN; END IF;
    -- Two steps, because the guard refuses a change from one archived time to another.
    UPDATE app.workspaces AS w SET archived_before_deletion = w.archived_at, archived_at = NULL
      WHERE (w.organization_id = p_org OR w.id = p_ws) AND w.archived_at IS NOT NULL AND w.deletion_requested_at IS NULL;
    UPDATE app.workspaces AS w SET deletion_requested_at = since, archived_at = since
      WHERE (w.organization_id = p_org OR w.id = p_ws) AND w.deletion_requested_at IS NULL;
    UPDATE app.organizations AS o SET deletion_requested_at = since WHERE o.id = p_org;
    INSERT INTO app.erasure_requests (subject_kind, subject_id, workspace_id, requested_by, subject_hmac, state, created_at)
      VALUES (kind, subject, p_ws, subject, decode(p_data ->> 'subject', 'hex'), 'grace', since);
  ELSIF asked IS NOT NULL THEN
    UPDATE app.workspaces AS w SET deletion_requested_at = NULL, archived_at = NULL
      WHERE (w.organization_id = p_org OR w.id = p_ws) AND w.deletion_requested_at = asked;
    UPDATE app.workspaces AS w SET archived_at = w.archived_before_deletion, archived_before_deletion = NULL
      WHERE (w.organization_id = p_org OR w.id = p_ws) AND w.archived_before_deletion IS NOT NULL
        AND w.deletion_requested_at IS NULL;
    UPDATE app.organizations AS o SET deletion_requested_at = NULL WHERE o.id = p_org;
    UPDATE app.erasure_requests AS e SET state = 'cancelled', ended_at = clock_timestamp()
      WHERE e.subject_kind = kind AND e.subject_id = subject AND e.state = 'grace';
  END IF;
END
$$;

ALTER FUNCTION app.restore_access_deletion(p_action text, p_org uuid, p_ws uuid, p_data jsonb) OWNER TO shoutory_definer;

CREATE FUNCTION app.restore_access_key(p_action text, p_ws uuid, p_target text, p_user uuid, p_data jsonb) RETURNS text
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  outside boolean := false;
  -- The workspaces whose open requests end with what was taken away.
  ended uuid[] := '{}';
BEGIN
  IF p_action LIKE 'oauth.%' THEN
    ended := app.restore_access_app(p_action, p_target, p_data);
  ELSIF p_action LIKE 'api\_key.%' THEN
    IF p_action = 'api_key.reassigned' THEN
      outside := EXISTS (SELECT 1 FROM app.api_key_workspaces AS kw
        WHERE kw.api_key_id = p_target::uuid AND app.tenancy_rank(kw.workspace_id, p_user) = 0);
      IF NOT outside THEN
        UPDATE app.api_keys AS a SET created_by_actor_ref = p_user
          WHERE a.id = p_target::uuid AND a.revoked_at IS NULL;
        IF FOUND THEN
          UPDATE app.agent_people AS h SET user_id = p_user WHERE h.agent_id = p_target::uuid;
        END IF;
        RETURN NULL;
      END IF;
    END IF;
    UPDATE app.api_keys AS a SET revoked_at = clock_timestamp() WHERE a.id = p_target::uuid AND a.revoked_at IS NULL;
    IF FOUND THEN
      ended := ARRAY(SELECT kw.workspace_id FROM app.api_key_workspaces AS kw WHERE kw.api_key_id = p_target::uuid);
    END IF;
  ELSE
    -- Whatever was saved, the agent asks before it acts until a person saves it again.
    UPDATE app.agent_policies AS x SET mode = 'supervised', version = x.version + 1, updated_at = clock_timestamp()
      WHERE x.workspace_id = p_ws AND x.id = p_target::uuid AND x.mode <> 'supervised';
  END IF;
  IF cardinality(ended) > 0 THEN
    PERFORM app.agent_close_open_requests(ended, NULL);
  END IF;
  -- Last, so that the requests of its grants are closed while they still name it.
  IF p_action = 'oauth.client_deleted' THEN
    DELETE FROM auth.oauth_client AS c WHERE c.client_id = p_target AND c.registration_kind = 'k08';
  END IF;
  RETURN CASE WHEN outside THEN 'API key revoked: its new owner is not a member in this copy' END;
END
$$;

ALTER FUNCTION app.restore_access_key(p_action text, p_ws uuid, p_target text, p_user uuid, p_data jsonb) OWNER TO shoutory_definer;

-- An app grant ended or narrowed, or a workspace's own app deleted with its grants.
CREATE FUNCTION app.restore_access_app(p_action text, p_target text, p_data jsonb) RETURNS uuid[]
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  given text[];
  ended uuid[] := '{}';
  g record;
BEGIN
  IF p_action = 'oauth.grant_scopes_changed' THEN
    given := ARRAY(SELECT jsonb_array_elements_text(p_data -> 'to'));
    UPDATE app.oauth_workspace_grants AS x SET scopes = given,
        added_scopes = ARRAY(SELECT s FROM unnest(x.added_scopes) AS s WHERE s = ANY (given))
      WHERE x.id = p_target::uuid AND x.revoked_at IS NULL;
  ELSIF p_action = 'oauth.grant_revoked' THEN
    UPDATE app.oauth_workspace_grants AS x SET revoked_at = clock_timestamp()
      WHERE x.id = p_target::uuid AND x.revoked_at IS NULL
      RETURNING x.client_id, x.user_id, x.workspace_id INTO g;
    IF FOUND THEN
      PERFORM app.oauth_tokens_end(g.client_id, g.user_id);
      ended := ARRAY[g.workspace_id];
    END IF;
  ELSE
    WITH gone AS (
      UPDATE app.oauth_workspace_grants AS x SET revoked_at = clock_timestamp()
        WHERE x.client_id = p_target AND x.revoked_at IS NULL RETURNING x.workspace_id)
      SELECT coalesce(array_agg(DISTINCT gone.workspace_id), '{}') INTO ended FROM gone;
  END IF;
  RETURN ended;
END
$$;

ALTER FUNCTION app.restore_access_app(p_action text, p_target text, p_data jsonb) OWNER TO shoutory_definer;

CREATE FUNCTION app.restore_access_account(p_action text, p_user uuid, p_data jsonb) RETURNS text
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF p_action = 'user.suspended' THEN
    PERFORM app.restore_access_suspend(p_user);
  ELSIF p_action = 'user.reinstated' THEN
    -- Suspended here because the copy holds an address that may not be the person's: reactivated, it would stay theirs.
    IF EXISTS (SELECT 1 FROM auth."user" AS u WHERE u.id = p_user AND u.suspended_at IS NOT NULL)
       AND EXISTS (SELECT 1 FROM app.audit_logs AS l WHERE l.resource_id = p_user::text
         AND l.actor_kind = 'job' AND l.actor_ref = 'restore' AND l.action = 'auth.email_change') THEN
      RETURN 'left suspended: the sign-in address changed since the backup; check the address, then reactivate';
    END IF;
    UPDATE auth."user" AS u SET suspended_at = NULL WHERE u.id = p_user AND u.suspended_at IS NOT NULL;
  ELSIF p_action = 'auth.email_change' THEN
    -- The copy still holds the old address, which may no longer be the person's.
    IF EXISTS (SELECT 1 FROM app.instance_admins AS a WHERE a.user_id = p_user)
       AND NOT EXISTS (SELECT 1 FROM app.instance_admins AS a JOIN auth."user" AS u ON u.id = a.user_id
         WHERE a.user_id <> p_user AND u.suspended_at IS NULL) THEN
      RETURN 'the sign-in address changed since the backup; the only instance admin is not suspended: check it';
    END IF;
    PERFORM app.restore_access_suspend(p_user);
    RETURN 'suspended: the sign-in address changed since the backup; check the address, then reactivate';
  ELSIF p_action = 'auth.social_unlink' THEN
    DELETE FROM auth.account AS a
      WHERE a.user_id = p_user AND a.provider_id = p_data ->> 'provider' AND a.provider_id <> 'credential';
  ELSE
    -- A changed password or factor, a used code included: none of the old ones may stay.
    UPDATE auth.account AS a SET password = NULL, updated_at = now()
      WHERE a.user_id = p_user AND a.provider_id = 'credential' AND a.password IS NOT NULL;
    DELETE FROM auth.two_factor AS f WHERE f.user_id = p_user;
    UPDATE auth."user" AS u SET two_factor_enabled = false WHERE u.id = p_user AND u.two_factor_enabled;
    RETURN 'password and second factor removed: the person sets them again';
  END IF;
  RETURN NULL;
END
$$;

ALTER FUNCTION app.restore_access_account(p_action text, p_user uuid, p_data jsonb) OWNER TO shoutory_definer;

-- The copy holds an account nobody had confirmed yet: whatever can sign it in or act as it may be a stranger's.
CREATE FUNCTION app.restore_access_handover(p_user uuid) RETURNS text
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  UPDATE auth."user" AS u SET two_factor_enabled = false WHERE u.id = p_user AND u.two_factor_enabled;
  PERFORM app.api_keys_revoke_all(p_user, NULL);
  PERFORM app.revoke_member_oauth_grants(p_user, NULL, NULL);
  DELETE FROM auth.account AS a WHERE a.user_id = p_user;
  DELETE FROM auth.two_factor AS f WHERE f.user_id = p_user;
  RETURN 'password and second factor removed: the person sets them again';
END
$$;

ALTER FUNCTION app.restore_access_handover(p_user uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.restore_access_suspend(p_user uuid) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  space uuid;
BEGIN
  UPDATE auth."user" AS u SET suspended_at = clock_timestamp() WHERE u.id = p_user AND u.suspended_at IS NULL;
  DELETE FROM auth.session AS s WHERE s.user_id = p_user;
  FOR space IN SELECT w.id FROM app.workspaces AS w
    WHERE EXISTS (SELECT 1 FROM app.workspace_members AS m WHERE m.workspace_id = w.id AND m.user_id = p_user)
    ORDER BY w.id FOR NO KEY UPDATE OF w LOOP
    PERFORM app.approval_recheck_deciders(space);
  END LOOP;
END
$$;

ALTER FUNCTION app.restore_access_suspend(p_user uuid) OWNER TO shoutory_definer;

-- Channels, chat and webhook targets, and a workspace's own state. Nothing is sent to a provider.
CREATE FUNCTION app.restore_access_resource(p_action text, p_ws uuid, p_target text, p_data jsonb) RETURNS text
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  PERFORM 1 FROM app.workspaces AS w WHERE w.id = p_ws FOR NO KEY UPDATE;
  -- The branches are in the order of the rows they lock.
  IF p_action IN ('workspace.deletion_requested', 'workspace.deletion_restored') THEN
    PERFORM app.restore_access_deletion(p_action, NULL, p_ws, p_data);
  ELSIF p_action = 'channel.disconnected' THEN
    PERFORM app.restore_access_channel(p_ws, p_target::uuid);
  ELSIF p_action = 'portal.handed_links_off' THEN
    UPDATE app.workspaces AS w SET portal_handed_links = false WHERE w.id = p_ws;
  ELSIF p_action = 'notification.target_deleted' THEN
    DELETE FROM app.notification_targets AS t WHERE t.workspace_id = p_ws AND t.id = p_target::uuid;
  ELSIF p_action = 'notification.target_rotated' THEN
    UPDATE app.notification_targets AS t SET off_since = coalesce(t.off_since, clock_timestamp())
      WHERE t.workspace_id = p_ws AND t.id = p_target::uuid;
    RETURN CASE WHEN FOUND THEN 'chat target off until someone saves it again' END;
  ELSIF p_action LIKE 'webhook\_endpoint.%' THEN
    RETURN app.restore_access_webhook(p_action, p_ws, p_target::uuid);
  ELSIF p_action = 'workspace.archived' THEN
    UPDATE app.workspaces AS w SET archived_at = clock_timestamp()
      WHERE w.id = p_ws AND w.archived_at IS NULL AND w.deletion_requested_at IS NULL;
  ELSIF p_action = 'workspace.restored' THEN
    UPDATE app.workspaces AS w SET archived_at = NULL
      WHERE w.id = p_ws AND w.archived_at IS NOT NULL AND w.deletion_requested_at IS NULL;
  ELSE
    RAISE EXCEPTION 'restore_access: no handler for %', p_action USING ERRCODE = '22023';
  END IF;
  RETURN NULL;
END
$$;

ALTER FUNCTION app.restore_access_resource(p_action text, p_ws uuid, p_target text, p_data jsonb) OWNER TO shoutory_definer;

CREATE FUNCTION app.restore_access_channel(p_ws uuid, p_channel uuid) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  -- The rows are locked in the order a disconnect takes them.
  PERFORM 1 FROM app.posts AS p
    JOIN app.post_variants AS v ON v.workspace_id = p.workspace_id AND v.post_id = p.id
    JOIN app.operations AS o ON o.workspace_id = v.workspace_id AND o.variant_id = v.id
    WHERE o.workspace_id = p_ws AND o.channel_id = p_channel AND o.state IN ('pending', 'retry_wait', 'paused')
    ORDER BY p.id, v.id FOR NO KEY UPDATE OF p, v;
  PERFORM 1 FROM app.channels AS c WHERE c.workspace_id = p_ws AND c.id = p_channel FOR UPDATE;
  PERFORM 1 FROM app.operations AS o
    WHERE o.workspace_id = p_ws AND o.channel_id = p_channel AND o.state IN ('pending', 'retry_wait', 'paused')
    ORDER BY o.id FOR NO KEY UPDATE;
  -- What waited for this channel waits for it again; the holds that follow see it as still asked.
  UPDATE app.operations AS o SET state = 'blocked_reconnect', last_actor = 'S', reason_code = 'pending',
      blocked_since = clock_timestamp()
    WHERE o.workspace_id = p_ws AND o.channel_id = p_channel AND o.state IN ('pending', 'retry_wait', 'paused');
  UPDATE app.channels AS c SET connection_state = 'disconnected', state_reason = NULL, disabled_from_state = NULL,
      disconnected_at = clock_timestamp(), reconnect_deadline = clock_timestamp() + interval '30 days'
    WHERE c.workspace_id = p_ws AND c.id = p_channel AND c.connection_state <> 'disconnected';
  UPDATE app.channel_credentials AS k SET ciphertext = '\x'::bytea, iv = '\x'::bytea, auth_tag = '\x'::bytea,
      wrap_iv = '\x'::bytea, wrap_tag = '\x'::bytea, wrapped_dek = '\x'::bytea, refresh_token_digest = NULL,
      refresh_attempt_digest = NULL, state = 'destroyed'
    WHERE k.workspace_id = p_ws AND k.channel_id = p_channel AND k.state IN ('active', 'read_only');
END
$$;

ALTER FUNCTION app.restore_access_channel(p_ws uuid, p_channel uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.restore_access_webhook(p_action text, p_ws uuid, p_id uuid) RETURNS text
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF p_action = 'webhook_endpoint.reenabled' THEN
    -- Turned on again after its address or secret changed, it would send with the old ones.
    IF EXISTS (SELECT 1 FROM app.audit_logs AS l WHERE l.workspace_id = p_ws AND l.resource_id = p_id::text
        AND l.actor_kind = 'job' AND l.actor_ref = 'restore'
        AND l.action IN ('webhook_endpoint.changed', 'webhook_endpoint.secret_rotated')) THEN
      RETURN 'webhook endpoint left off: it was changed since the backup; turn it on by hand';
    END IF;
    UPDATE app.webhook_endpoints AS e SET status = 'active', consecutive_failures = 0, version = e.version + 1,
        updated_at = clock_timestamp()
      WHERE e.workspace_id = p_ws AND e.id = p_id AND e.status <> 'active';
    RETURN NULL;
  END IF;
  UPDATE app.webhook_endpoints AS e SET status = 'disabled_by_user', version = e.version + 1,
      updated_at = clock_timestamp()
    WHERE e.workspace_id = p_ws AND e.id = p_id AND e.status = 'active';
  RETURN CASE WHEN p_action <> 'webhook_endpoint.disabled'
    THEN 'webhook endpoint off until someone sets it and turns it on' END;
END
$$;

ALTER FUNCTION app.restore_access_webhook(p_action text, p_ws uuid, p_id uuid) OWNER TO shoutory_definer;

-- A member has looked at the coming list: the workspace may be sent for again. A held post stays held.
CREATE FUNCTION app.restore_confirm(p_ws uuid) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  lifted boolean;
BEGIN
  PERFORM set_config('app.job_purpose', 'restore_confirm', true);
  IF app.principal_kind() IS DISTINCT FROM 'user'
     OR NOT app.has_permission(p_ws, app.principal_id(), 'publish.resolve') THEN
    RAISE EXCEPTION 'restore_confirm: refused' USING ERRCODE = '42501';
  END IF;
  UPDATE app.workspaces AS w SET restore_hold_at = NULL WHERE w.id = p_ws AND w.restore_hold_at IS NOT NULL;
  lifted := FOUND;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN lifted;
END
$$;

ALTER FUNCTION app.restore_confirm(p_ws uuid) OWNER TO shoutory_definer;

-- "It went out": every part of a post that is neither published nor open is written published on the person's word; an
-- earlier send that failed or was missed is history. Nothing is called, pinned or counted. Taken for a held post, and,
-- while the workspace is held, for a waiting one that the restore found there: it may have been sent early after the
-- backup.
CREATE FUNCTION app.restore_went_out(p_ws uuid, p_post uuid, p_variant uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  who constant uuid := app.principal_id();
  seen record;
  digest bytea;
  part integer;
  made uuid;
  held_since timestamp with time zone;
BEGIN
  PERFORM set_config('app.job_purpose', 'restore_went_out', true);
  IF app.principal_kind() IS DISTINCT FROM 'user' OR NOT app.has_permission(p_ws, who, 'publish.resolve') THEN
    RAISE EXCEPTION 'restore_went_out: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM app.approval_lock_open(p_ws, p_post);
  PERFORM 1 FROM app.posts AS p WHERE p.workspace_id = p_ws AND p.id = p_post AND p.deleted_at IS NULL
    FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'restore_went_out: refused' USING ERRCODE = '42501';
  END IF;
  SELECT v.channel_id, v.locale, v.due_at, v.frozen_version_id, v.restore_held_at, v.schedule_state, v.published_at,
      v.created_at, c.provider_id INTO seen
    FROM app.post_variants AS v JOIN app.channels AS c ON c.workspace_id = v.workspace_id AND c.id = v.channel_id
    WHERE v.workspace_id = p_ws AND v.post_id = p_post AND v.id = p_variant FOR NO KEY UPDATE OF v;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'restore_went_out: refused' USING ERRCODE = '42501';
  END IF;
  -- Read after the lock, so that posting started meanwhile is seen.
  SELECT w.restore_hold_at INTO held_since FROM app.workspaces AS w WHERE w.id = p_ws;
  IF seen.restore_held_at IS NULL AND NOT (held_since IS NOT NULL AND seen.created_at < held_since
      AND seen.published_at IS NULL AND seen.schedule_state IN ('needs_approval', 'approved', 'scheduled')) THEN
    RAISE EXCEPTION 'post: restore_not_held' USING ERRCODE = 'SH409';
  END IF;
  -- A slot claim and the grants rank before the operations, and leaving the open request below writes both.
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  PERFORM 1 FROM app.queue_slot_claims AS c WHERE c.workspace_id = p_ws AND c.post_id = p_post FOR UPDATE;
  PERFORM 1 FROM app.approval_grants AS g WHERE g.workspace_id = p_ws AND g.variant_id = p_variant ORDER BY g.id
    FOR UPDATE;
  -- While the target still waits: once it is settled its post no longer counts as holding the slot for it.
  PERFORM app.approval_release_slot(p_ws, p_post, p_variant);
  PERFORM set_config('app.job_purpose', 'restore_went_out', true);
  PERFORM 1 FROM app.operations AS o WHERE o.workspace_id = p_ws AND o.variant_id = p_variant
    ORDER BY o.id FOR NO KEY UPDATE;
  SELECT pv.snapshot_hash INTO digest FROM app.post_versions AS pv
    WHERE pv.workspace_id = p_ws AND pv.id = seen.frozen_version_id;
  FOR part IN 0..jsonb_array_length(app.ledger_thread_parts(p_ws, seen.frozen_version_id, seen.channel_id, seen.locale))
  LOOP
    CONTINUE WHEN EXISTS (SELECT 1 FROM app.operations AS o WHERE o.workspace_id = p_ws AND o.variant_id = p_variant
      AND o.kind = 'publish' AND o.part_index = part
      AND o.state NOT IN ('failed', 'cancelled', 'missed', 'superseded_after_unknown_outcome'));
    INSERT INTO app.operations (workspace_id, variant_id, channel_id, provider_id, queue, kind, part_index,
        depends_on_operation_id, state, due_at, lateness_deadline, idempotency_marker, frozen_version_id,
        frozen_snapshot_hash, requested_by, last_actor)
      VALUES (p_ws, p_variant, seen.channel_id, seen.provider_id, 'publish.' || seen.provider_id, 'publish', part,
        (SELECT o.id FROM app.operations AS o WHERE o.workspace_id = p_ws AND o.variant_id = p_variant
          AND o.kind = 'publish' AND o.part_index = part - 1 AND o.state = 'published'
          ORDER BY o.created_at DESC, o.id DESC LIMIT 1),
        'published', coalesce(seen.due_at, now()), coalesce(seen.due_at, now()), 'went-out-' || uuidv7()::text,
        CASE WHEN digest IS NOT NULL THEN seen.frozen_version_id END, digest, who, 'U')
      RETURNING id INTO made;
    INSERT INTO app.operation_evidence (workspace_id, operation_id, part_index, kind, level, outcome_kind, source)
      VALUES (p_ws, made, part, 'human_confirmed', 'human', 'post', 'resolver');
    INSERT INTO app.operation_resolutions (workspace_id, operation_id, kind, actor, step_up_at)
      VALUES (p_ws, made, 'attest_published', who, clock_timestamp());
    INSERT INTO app.outbox (workspace_id, type, payload) VALUES (p_ws, 'operation.published',
      jsonb_build_object('operation_id', made, 'from', 'none', 'to', 'published'));
  END LOOP;
  -- A client's hold has nothing left to hold here, and would keep the post's other channels from being released.
  UPDATE app.post_variants AS v SET restore_held_at = NULL, held_at = NULL, held_by_contact = NULL,
      admit_skip_until = NULL, updated_at = clock_timestamp()
    WHERE v.workspace_id = p_ws AND v.id = p_variant;
  PERFORM app.ledger_rollup(p_ws, p_variant, 'published');
  PERFORM app.approval_withdraw_variant(p_ws, p_post, p_variant);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.restore_went_out(p_ws uuid, p_post uuid, p_variant uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.resume_target_parts(p_ws uuid, p_post uuid, p_channel uuid, p_variant uuid DEFAULT NULL::uuid) RETURNS TABLE(outcome text, variant_id uuid, locale text, next_part_index integer)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
#variable_conflict use_column
DECLARE
  prior text := current_setting('app.job_purpose', true);
  pstatus text;
  cstate text;
  tolerance interval;
  actor uuid;
  r record;
  root record;
  last record;
  top integer;
  plan jsonb := '[]'::jsonb;
  item jsonb;
  new_op uuid;
  due timestamptz;
  left_held boolean := false;
BEGIN
  PERFORM set_config('app.job_purpose', 'resume_target_parts', true);
  PERFORM app.media_caller(p_ws, 3, false);
  PERFORM app.agent_policy_hold(p_ws);
  SELECT p.status INTO pstatus FROM app.posts AS p
    WHERE p.workspace_id = p_ws AND p.id = p_post AND p.deleted_at IS NULL FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'resume_target_parts: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM app.post_variants AS v
    WHERE v.workspace_id = p_ws AND v.post_id = p_post AND v.channel_id = p_channel
      AND (p_variant IS NULL OR v.id = p_variant) ORDER BY v.id FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'resume_target_parts: refused' USING ERRCODE = '42501';
  END IF;
  IF pstatus = 'archived' THEN
    RAISE EXCEPTION 'resume_target_parts: post_archived' USING ERRCODE = 'SH409';
  END IF;
  FOR r IN SELECT v.id, v.locale, v.resume_count, v.presence, v.restore_held_at FROM app.post_variants AS v
      WHERE v.workspace_id = p_ws AND v.post_id = p_post AND v.channel_id = p_channel
        AND (p_variant IS NULL OR v.id = p_variant) ORDER BY v.id
  LOOP
    -- A held language may have been sent already: only a person who names it has looked.
    IF r.restore_held_at IS NOT NULL AND (p_variant IS NULL OR app.principal_kind() IS DISTINCT FROM 'user') THEN
      left_held := true;
      CONTINUE;
    END IF;
    SELECT o.id, o.frozen_version_id, o.provider_id, o.queue, o.lease_seconds, o.frozen_snapshot_hash INTO root
      FROM app.operations AS o
      WHERE o.workspace_id = p_ws AND o.variant_id = r.id AND o.kind = 'publish' AND o.part_index = 0
        AND o.state = 'published' ORDER BY o.settled_at DESC, o.id DESC LIMIT 1;
    CONTINUE WHEN NOT FOUND;
    SELECT max(o.part_index) INTO top FROM app.operations AS o
      WHERE o.workspace_id = p_ws AND o.variant_id = r.id AND o.kind = 'publish' AND o.state = 'published';
    CONTINUE WHEN top >= jsonb_array_length(app.ledger_thread_parts(p_ws, root.frozen_version_id, p_channel, r.locale));
    IF r.presence <> 'present' THEN
      RAISE EXCEPTION 'resume_target_parts: post_removed' USING ERRCODE = 'SH409';
    END IF;
    SELECT o.state, o.effect INTO last FROM app.operations AS o
      WHERE o.workspace_id = p_ws AND o.variant_id = r.id AND o.kind = 'publish' AND o.part_index = top + 1
      ORDER BY o.created_at DESC, o.id DESC LIMIT 1;
    -- A thread a restore holds has no next part yet: resuming it is what makes one.
    CONTINUE WHEN NOT FOUND AND r.restore_held_at IS NULL;
    IF last.state IN ('pending', 'claimed', 'processing', 'dispatching', 'provider_accepted', 'retry_wait', 'paused',
        'blocked_reconnect') THEN
      RAISE EXCEPTION 'resume_target_parts: operation_in_flight' USING ERRCODE = 'SH409';
    ELSIF NOT (last.state = 'failed' AND last.effect = 'none') THEN
      RAISE EXCEPTION 'resume_target_parts: part_unresolved' USING ERRCODE = 'SH409';
    ELSIF r.resume_count >= 5 THEN
      RAISE EXCEPTION 'resume_target_parts: resume_cap_reached' USING ERRCODE = 'SH409';
    END IF;
    -- The parts left come from the version of the first part, so its approval covers them.
    plan := plan || jsonb_build_object('variant', r.id, 'locale', r.locale, 'part', top + 1,
      'parent', (SELECT o.id FROM app.operations AS o WHERE o.workspace_id = p_ws AND o.variant_id = r.id
        AND o.kind = 'publish' AND o.part_index = top AND o.state = 'published' ORDER BY o.settled_at DESC, o.id DESC LIMIT 1),
      'provider', root.provider_id, 'queue', root.queue, 'lease', root.lease_seconds,
      'version', root.frozen_version_id, 'hash', encode(root.frozen_snapshot_hash, 'hex'));
  END LOOP;
  IF jsonb_array_length(plan) = 0 THEN
    IF left_held THEN
      RAISE EXCEPTION 'resume_target_parts: held_by_restore' USING ERRCODE = 'SH409';
    END IF;
    RAISE EXCEPTION 'resume_target_parts: not_partial' USING ERRCODE = 'SH409';
  END IF;
  SELECT c.connection_state INTO cstate FROM app.channels AS c
    WHERE c.workspace_id = p_ws AND c.id = p_channel FOR SHARE;
  IF cstate IS DISTINCT FROM 'connected' THEN
    RAISE EXCEPTION 'resume_target_parts: channel_not_connected' USING ERRCODE = 'SH409';
  END IF;
  SELECT w.lateness_tolerance INTO tolerance FROM app.workspaces AS w WHERE w.id = p_ws;
  actor := app.acting_user(app.principal_id());
  FOR item IN SELECT s.item FROM jsonb_array_elements(plan) AS s (item) LOOP
    due := clock_timestamp();
    new_op := app.operation_insert(p_ws, jsonb_strip_nulls(jsonb_build_object(
      'variant_id', item ->> 'variant', 'channel_id', p_channel, 'provider_id', item ->> 'provider',
      'queue', item ->> 'queue', 'kind', 'publish', 'part_index', (item ->> 'part')::integer,
      'depends_on_operation_id', item ->> 'parent', 'state', 'pending', 'due_at', due,
      'lateness_deadline', due + tolerance, 'next_attempt_at', due,
      'idempotency_marker', 'resume-' || gen_random_uuid(), 'requested_by', actor,
      'lease_seconds', (item ->> 'lease')::integer, 'frozen_version_id', item ->> 'version',
      'frozen_snapshot_hash', item ->> 'hash')), 'U');
    UPDATE app.post_variants AS v SET resume_count = v.resume_count + 1, restore_held_at = NULL,
        updated_at = clock_timestamp()
      WHERE v.workspace_id = p_ws AND v.id = (item ->> 'variant')::uuid;
    INSERT INTO app.outbox (workspace_id, type, payload)
      VALUES (p_ws, 'operation.admitted', jsonb_build_object('operation_id', new_op, 'state', 'pending'));
    PERFORM app.ledger_rollup(p_ws, (item ->> 'variant')::uuid, NULL);
    PERFORM app.audit_insert('post.resumed', 'post', p_post::text, NULL, NULL,
      jsonb_build_object('channel', p_channel, 'variant_id', item ->> 'variant', 'part', (item ->> 'part')::integer));
  END LOOP;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN QUERY SELECT 'resumed', (s.item ->> 'variant')::uuid, s.item ->> 'locale', (s.item ->> 'part')::integer
    FROM jsonb_array_elements(plan) AS s (item);
END
$$;

ALTER FUNCTION app.resume_target_parts(p_ws uuid, p_post uuid, p_channel uuid, p_variant uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.sweep_blocked_moves() RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  r record;
  ch record;
  entered text;
  moved integer := 0;
BEGIN
  PERFORM app.ledger_caller();
  PERFORM set_config('app.job_purpose', 'sweep_blocked_moves', true);
  FOR r IN
    SELECT o.id AS oid, o.workspace_id AS ows, o.state AS was, o.fencing_token AS tok, o.effect, o.reason_code AS held_as,
        o.blocked_since <= o.lateness_deadline + o.blocked_total AS in_time, o.channel_id AS cid
      FROM app.operations AS o
      JOIN app.channels AS c ON c.workspace_id = o.workspace_id AND c.id = o.channel_id
      WHERE (o.state IN ('pending', 'retry_wait', 'paused')
          AND c.connection_state IN ('needs_reconnect', 'disconnected', 'revoked_by_provider'))
        OR (o.state = 'blocked_reconnect'
          AND (c.connection_state = 'connected' OR c.reconnect_deadline <= clock_timestamp()))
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
      entered := CASE
        WHEN r.was <> 'blocked_reconnect' THEN 'blocked_reconnect'
        WHEN NOT ch.back THEN CASE WHEN r.effect = 'none' THEN 'cancelled' ELSE 'needs_human' END
        WHEN r.effect <> 'none' THEN CASE WHEN r.held_as = 'provider_accepted' THEN 'provider_accepted'
          ELSE 'unknown_external_state' END
        WHEN r.in_time THEN 'pending'
        ELSE 'needs_human' END;
      UPDATE app.operations AS o SET state = entered, last_actor = 'S',
          reason_code = CASE WHEN entered = 'blocked_reconnect' THEN 'pending'
            WHEN entered = 'needs_human' AND ch.back THEN 'past_due_after_reconnect' END,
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
      NULL;
    END;
  END LOOP;
  PERFORM set_config('app.job_purpose', 'ledger', true);
  RETURN moved;
END
$$;

ALTER FUNCTION app.sweep_blocked_moves() OWNER TO shoutory_definer;

CREATE FUNCTION app.sweep_due_moves(p_live_providers jsonb DEFAULT '{}'::jsonb) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  r record;
  moved integer := 0;
  refused jsonb := '[]'::jsonb;
  entered text;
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
        -- A publish the network did not accept waits for it until its window ends.
        AND (o.kind <> 'publish'
          OR o.attempt_count - (SELECT f.refused FROM app.ledger_refusals(o.workspace_id, o.id) AS f)
            >= (p_live_providers -> o.provider_id ->> 'max_attempts')::integer)
        AND (o.sweep_skip_until IS NULL OR o.sweep_skip_until <= clock_timestamp())
      ORDER BY o.id LIMIT 500
  LOOP
    BEGIN
      IF app.ledger_lock_target(r.ows, r.oid, r.was, r.tok) THEN
        UPDATE app.operations AS o SET state = 'failed', last_actor = 'S',
            reason_code = CASE WHEN o.kind = 'publish' THEN 'send_refused' END
          WHERE o.workspace_id = r.ows AND o.id = r.oid;
        INSERT INTO app.outbox (workspace_id, type, payload)
          VALUES (r.ows, 'operation.failed', jsonb_build_object('operation_id', r.oid, 'from', r.was, 'to', 'failed'));
        moved := moved + 1;
      END IF;
    EXCEPTION WHEN SQLSTATE 'SH409' THEN
      IF app.ledger_skip(r.ows, r.oid, r.was, r.tok) THEN
        refused := refused || jsonb_build_array(jsonb_build_object('id', r.oid, 'reason', 'guard_refused'));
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
      IF app.ledger_skip(r.ows, r.oid, r.was, r.tok) THEN
        refused := refused || jsonb_build_array(jsonb_build_object('id', r.oid, 'reason', 'guard_refused'));
      END IF;
    END;
  END LOOP;
  FOR r IN
    SELECT o.id AS oid, o.workspace_id AS ows, o.state AS was, o.fencing_token AS tok FROM app.operations AS o
      WHERE o.state IN ('pending', 'retry_wait', 'paused')
        AND ((o.effect = 'none' AND clock_timestamp() > o.lateness_deadline + o.blocked_total)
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
      IF app.ledger_skip(r.ows, r.oid, r.was, r.tok) THEN
        refused := refused || jsonb_build_array(jsonb_build_object('id', r.oid, 'reason', 'guard_refused'));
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
        entered := CASE WHEN r.spent THEN 'failed' ELSE 'retry_wait' END;
        UPDATE app.operations AS o SET state = entered, last_actor = CASE WHEN r.spent THEN 'S' ELSE 'X' END,
            lease_owner = NULL, lease_expires_at = NULL, heartbeat_at = NULL, processing_deadline = NULL,
            next_attempt_at = CASE WHEN r.spent THEN o.next_attempt_at ELSE clock_timestamp() END,
            reason_code = CASE WHEN r.spent AND o.kind = 'publish' THEN 'send_refused' END
          WHERE o.workspace_id = r.ows AND o.id = r.oid;
        INSERT INTO app.outbox (workspace_id, type, payload)
          VALUES (r.ows, 'operation.' || entered, jsonb_build_object('operation_id', r.oid, 'from', r.was, 'to', entered));
        moved := moved + 1;
      END IF;
    EXCEPTION WHEN SQLSTATE 'SH409' THEN
      IF app.ledger_skip(r.ows, r.oid, r.was, r.tok) THEN
        refused := refused || jsonb_build_array(jsonb_build_object('id', r.oid, 'reason', 'guard_refused'));
      END IF;
    END;
  END LOOP;
  PERFORM set_config('app.job_purpose', 'ledger', true);
  RETURN jsonb_build_object('moved', moved, 'refused', refused);
END
$$;

ALTER FUNCTION app.sweep_due_moves(p_live_providers jsonb) OWNER TO shoutory_definer;

CREATE FUNCTION app.sweep_expired_leases(p_providers jsonb DEFAULT '{}'::jsonb) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  r record;
  moved integer := 0;
  entered text;
BEGIN
  PERFORM app.ledger_caller();
  PERFORM set_config('app.job_purpose', 'sweep_expired_leases', true);
  IF jsonb_typeof(p_providers) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'sweep_expired_leases: the providers are an object' USING ERRCODE = '22023';
  END IF;
  -- A claim whose worker is gone sent nothing. Its post is sent again within a minute, so that one that ends its worker
  -- does not end the next at once, and the third such claim ends it.
  FOR r IN
    SELECT o.id AS oid, o.workspace_id AS ows, o.fencing_token AS tok FROM app.operations AS o
      -- A lease has an owner and an end together; naming the owner lets the index of the held rows serve this.
      WHERE o.lease_owner IS NOT NULL AND o.lease_expires_at < clock_timestamp() AND o.state = 'claimed'
      ORDER BY o.lease_expires_at, o.id LIMIT 500
  LOOP
    BEGIN
      IF app.ledger_lock_target(r.ows, r.oid, 'claimed', r.tok) THEN
        -- A heartbeat since the read moved the lease and not the token.
        UPDATE app.operations AS o SET state = CASE WHEN o.lost_claims >= 2 THEN 'failed' ELSE 'pending' END,
            lost_claims = o.lost_claims + 1, reason_code = CASE WHEN o.lost_claims >= 2 THEN 'worker_stopped' END,
            next_attempt_at = CASE WHEN o.lost_claims >= 2 THEN o.next_attempt_at
              ELSE clock_timestamp() + make_interval(secs => random() * 60) END,
            last_actor = 'X', lease_owner = NULL, lease_expires_at = NULL, heartbeat_at = NULL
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
      NULL;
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
  RETURN moved;
END
$$;

ALTER FUNCTION app.sweep_expired_leases(p_providers jsonb) OWNER TO shoutory_definer;

RESET ROLE;
CREATE TABLE app.operations (
    id uuid DEFAULT uuidv7() NOT NULL,
    workspace_id uuid NOT NULL,
    target_kind text DEFAULT 'variant'::text NOT NULL,
    variant_id uuid,
    reply_target_id uuid,
    moderation_target_id uuid,
    channel_id uuid NOT NULL,
    provider_id text NOT NULL,
    queue text NOT NULL,
    kind text NOT NULL,
    part_index integer DEFAULT 0 NOT NULL,
    depends_on_operation_id uuid,
    state text NOT NULL,
    effect text DEFAULT 'none'::text NOT NULL,
    reason_code text,
    due_at timestamp with time zone NOT NULL,
    lateness_deadline timestamp with time zone NOT NULL,
    blocked_since timestamp with time zone,
    blocked_total interval DEFAULT '00:00:00'::interval NOT NULL,
    idempotency_marker text NOT NULL,
    frozen_version_id uuid,
    frozen_snapshot_hash bytea,
    approval_grant_id uuid,
    fencing_token bigint DEFAULT 0 NOT NULL,
    lease_owner text,
    lease_expires_at timestamp with time zone,
    heartbeat_at timestamp with time zone,
    lease_seconds integer,
    step_cursor text,
    provider_refs jsonb DEFAULT '{}'::jsonb NOT NULL,
    next_attempt_at timestamp with time zone,
    next_check_at timestamp with time zone,
    poll_deadline timestamp with time zone,
    processing_deadline timestamp with time zone,
    unverified_until timestamp with time zone,
    next_escalation_at timestamp with time zone,
    attempt_count integer DEFAULT 0 NOT NULL,
    -- The claims a worker took and never gave back: a sweep found their lease ended.
    lost_claims integer DEFAULT 0 NOT NULL,
    external_id text,
    supersedes_operation_id uuid,
    superseded_by_operation_id uuid,
    requested_by uuid NOT NULL,
    last_actor text NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    settled_at timestamp with time zone,
    sweep_skip_until timestamp with time zone,
    priority boolean DEFAULT false NOT NULL,
    CONSTRAINT operations_attempt_count_check CHECK ((attempt_count >= 0)),
    CONSTRAINT operations_lost_claims_check CHECK ((lost_claims >= 0)),
    CONSTRAINT operations_blocked_check CHECK (((blocked_since IS NOT NULL) = (state = 'blocked_reconnect'::text))),
    CONSTRAINT operations_effect_check CHECK ((effect = ANY (ARRAY['none'::text, 'possible'::text, 'confirmed'::text]))),
    CONSTRAINT operations_external_id_check CHECK ((char_length(external_id) <= 512)),
    CONSTRAINT operations_fencing_token_check CHECK ((fencing_token >= 0)),
    CONSTRAINT operations_frozen_check CHECK (((frozen_version_id IS NULL) = (frozen_snapshot_hash IS NULL))),
    CONSTRAINT operations_frozen_snapshot_hash_check CHECK ((octet_length(frozen_snapshot_hash) = 32)),
    CONSTRAINT operations_idempotency_marker_check CHECK (((char_length(idempotency_marker) >= 1) AND (char_length(idempotency_marker) <= 255))),
    CONSTRAINT operations_kind_check CHECK ((kind = ANY (ARRAY['publish'::text, 'edit'::text, 'delete'::text, 'reply'::text]))),
    CONSTRAINT operations_last_actor_check CHECK ((last_actor = ANY (ARRAY['S'::text, 'W'::text, 'P'::text, 'R'::text, 'E'::text, 'U'::text, 'X'::text]))),
    CONSTRAINT operations_lease_check CHECK (((((lease_owner IS NULL) AND (lease_expires_at IS NULL)) OR (state = ANY (ARRAY['claimed'::text, 'dispatching'::text, 'reconciling'::text, 'processing'::text, 'provider_accepted'::text]))) AND ((lease_owner IS NULL) = (lease_expires_at IS NULL)))),
    CONSTRAINT operations_lease_owner_check CHECK (((char_length(lease_owner) >= 1) AND (char_length(lease_owner) <= 128))),
    CONSTRAINT operations_lease_seconds_check CHECK ((lease_seconds > 0)),
    CONSTRAINT operations_part_index_check CHECK ((part_index >= 0)),
    CONSTRAINT operations_poll_deadline_check CHECK (((poll_deadline IS NULL) OR (state = ANY (ARRAY['provider_accepted'::text, 'blocked_reconnect'::text])))),
    CONSTRAINT operations_processing_deadline_check CHECK (((processing_deadline IS NULL) OR (state = ANY (ARRAY['processing'::text, 'blocked_reconnect'::text])))),
    CONSTRAINT operations_provider_id_check CHECK (((char_length(provider_id) >= 1) AND (char_length(provider_id) <= 64))),
    CONSTRAINT operations_provider_refs_check CHECK (((jsonb_typeof(provider_refs) = 'object'::text) AND (octet_length((provider_refs)::text) <= 65536))),
    CONSTRAINT operations_queue_check CHECK (((char_length(queue) <= 96) AND ((queue ~~ 'publish.%'::text) OR (queue ~~ 'reconcile.%'::text)))),
    CONSTRAINT operations_reason_check CHECK (
CASE state
    WHEN 'paused'::text THEN ((reason_code IS NULL) OR (reason_code = ANY (ARRAY['quota'::text, 'entitlement'::text, 'provider_cooldown'::text, 'capability_withdrawn'::text, 'api_sunset'::text, 'channel_disabled'::text])))
    WHEN 'blocked_reconnect'::text THEN COALESCE((reason_code = ANY (ARRAY['pending'::text, 'provider_accepted'::text, 'unknown_external_state'::text])), false)
    WHEN 'provider_accepted'::text THEN ((reason_code IS NULL) OR (reason_code = 'awaiting_user_action'::text))
    WHEN 'needs_human'::text THEN ((reason_code IS NULL) OR (reason_code = ANY (ARRAY['past_due_after_reconnect'::text, 'awaiting_user_timeout'::text, 'media_unreachable'::text, 'no_remote_id'::text, 'credential_unavailable'::text, 'restored'::text])))
    WHEN 'cancelled'::text THEN ((reason_code IS NULL) OR (reason_code = ANY (ARRAY['policy'::text, 'workspace_deleted'::text, 'already_published'::text])))
    WHEN 'failed'::text THEN ((reason_code IS NULL) OR (reason_code = ANY (ARRAY['media_rejected'::text, 'worker_stopped'::text, 'send_refused'::text])))
    WHEN 'missed'::text THEN ((reason_code IS NULL) OR (reason_code = ANY (ARRAY['media_copy_failed'::text, 'provider_not_accepting'::text])))
    ELSE (reason_code IS NULL)
END),
    CONSTRAINT operations_state_check CHECK ((state = ANY (ARRAY['pending'::text, 'claimed'::text, 'processing'::text, 'dispatching'::text, 'provider_accepted'::text, 'retry_wait'::text, 'paused'::text, 'blocked_reconnect'::text, 'unknown_external_state'::text, 'reconciling'::text, 'needs_human'::text, 'unverified'::text, 'published'::text, 'failed'::text, 'cancelled'::text, 'missed'::text, 'superseded_after_unknown_outcome'::text]))),
    CONSTRAINT operations_step_cursor_check CHECK ((step_cursor ~ '^(prepare:[0-9]{1,3}|await_processing|commit|done)$'::text)),
    CONSTRAINT operations_target_count_check CHECK ((num_nonnulls(variant_id, reply_target_id, moderation_target_id) = 1)),
    CONSTRAINT operations_target_kind_check CHECK ((target_kind = 'variant'::text))
);

ALTER TABLE ONLY app.operations FORCE ROW LEVEL SECURITY;

ALTER TABLE app.operations OWNER TO shoutory_owner;

-- What one channel sends or has sent, only where the post has changed since. A published channel sends what its last
-- confirmed publish or edit carried; any other what it was frozen to. A list asks once for every channel of every
-- changed post, so both versions are read once, and the plan is kept: planning under row security costs more than
-- the read.
CREATE FUNCTION app.variant_sent_body(p_ws uuid, p_variant uuid) RETURNS jsonb
    LANGUAGE plpgsql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    SET plan_cache_mode TO 'force_generic_plan'
    AS $$
BEGIN
  RETURN (
    WITH target AS (
      SELECT v.channel_id, v.locale, p.current_version_id AS now_id, CASE WHEN v.published_at IS NULL
          THEN v.frozen_version_id
          ELSE coalesce((SELECT o.frozen_version_id FROM app.operations AS o
              WHERE o.workspace_id = v.workspace_id AND o.variant_id = v.id AND o.kind IN ('publish', 'edit')
                AND o.state = 'published'
              ORDER BY o.created_at DESC, o.id DESC LIMIT 1), v.frozen_version_id) END AS sent_id
        FROM app.post_variants AS v
        JOIN app.posts AS p ON p.workspace_id = v.workspace_id AND p.id = v.post_id
        WHERE v.workspace_id = p_ws AND v.id = p_variant),
    said AS (
      SELECT f.id = t.sent_id AS sent, app.post_variant_body(e.value) AS body
        FROM target AS t
        JOIN app.post_versions AS f ON f.workspace_id = p_ws AND f.id IN (t.sent_id, t.now_id)
        CROSS JOIN LATERAL jsonb_array_elements(f.snapshot -> 'draft' -> 'variants') AS e (value)
        WHERE t.sent_id IS DISTINCT FROM t.now_id AND lower(e.value ->> 'channel_id') = t.channel_id::text
          AND e.value ->> 'locale' IS NOT DISTINCT FROM t.locale)
    SELECT s.body FROM said AS s
      WHERE s.sent AND s.body IS DISTINCT FROM (SELECT n.body FROM said AS n WHERE NOT n.sent LIMIT 1)
      LIMIT 1);
END
$$;

ALTER FUNCTION app.variant_sent_body(p_ws uuid, p_variant uuid) OWNER TO shoutory_definer;

SET ROLE shoutory_definer;
CREATE VIEW app.calendar_items_v WITH (security_invoker='true') AS
 SELECT s.workspace_id,
    s.id AS variant_id,
    s.post_id,
    s.channel_id,
    c.provider_id,
    s.due_at,
    to_char(s.local_due, 'YYYY-MM-DD"T"HH24:MI'::text) AS local_due,
    s.due_tz,
    app.calendar_state(s.workspace_id, s.id, s.schedule_state) AS state,
    s.schedule_state,
    s.presence,
    s.published_at,
        CASE
            WHEN (s.restore_held_at IS NOT NULL) THEN 'held_restore'::text
            WHEN (s.held_at IS NOT NULL) THEN 'held_client'::text
            -- Asked only of a version that names a file, which spares the call for a post of text. media_held looks at
            -- resolved.media and variant_held also at each fit, so a version naming neither can be held by neither.
            WHEN ((s.schedule_state = 'scheduled'::text) AND ( SELECT jsonb_path_exists(n.snapshot,
                    '$."resolved"?(exists (@."media".keyvalue()) || exists (@."variants"[*]."fit".keyvalue()))'::jsonpath)
                   FROM app.post_versions n
                  WHERE ((n.workspace_id = s.workspace_id) AND (n.id = s.frozen_version_id)))
                AND app.variant_held(s.workspace_id, s.id, s.frozen_version_id)) THEN 'held_media'::text
            WHEN ((s.schedule_state = 'scheduled'::text) AND (NOT (s.due_at IS DISTINCT FROM p.queue_slot_at))
              AND (EXISTS ( SELECT 1
               FROM app.queues q
              WHERE ((q.workspace_id = p.workspace_id) AND (q.id = p.queue_id) AND (q.paused_at IS NOT NULL))))) THEN 'held_queue_paused'::text
            ELSE NULL::text
        END AS hold_reason,
    p.author_kind,
    p.author_id,
    p.campaign_id,
    f.state AS operation_state,
    f.effect AS operation_effect,
    "left"(COALESCE((b.body ->> 'text'::text), ( SELECT (((((v.snapshot -> 'draft'::text) -> 'variants'::text) -> 0) ->> 'text'::text))
           FROM app.post_versions v
          WHERE ((v.workspace_id = p.workspace_id) AND (v.id = p.current_version_id)))), 140) AS excerpt,
    COALESCE(( SELECT jsonb_agg(jsonb_build_object('id', l.id, 'name', l.name, 'colour', l.colour) ORDER BY (lower(l.name)), l.id) AS jsonb_agg
           FROM (app.post_labels j
             JOIN app.labels l ON (((l.workspace_id = j.workspace_id) AND (l.id = j.label_id))))
          WHERE ((j.workspace_id = s.workspace_id) AND (j.post_id = s.post_id))), '[]'::jsonb) AS labels,
    s.locale,
    ((s.published_at IS NULL) AND (b.body IS NOT NULL)) AS unscheduled_change,
    f.kind AS operation_kind,
    f.reason_code AS operation_reason_code,
    f.part_index AS operation_part_index
   FROM ((((app.post_variants s
     JOIN app.posts p ON (((p.workspace_id = s.workspace_id) AND (p.id = s.post_id))))
     JOIN app.channels c ON (((c.workspace_id = s.workspace_id) AND (c.id = s.channel_id))))
     LEFT JOIN LATERAL ( SELECT o.state,
            o.effect,
            o.kind,
            o.reason_code,
            o.part_index
           FROM app.operations o
          WHERE ((o.workspace_id = s.workspace_id) AND (o.variant_id = s.id) AND ((o.state <> ALL (ARRAY['published'::text, 'failed'::text, 'cancelled'::text, 'missed'::text, 'superseded_after_unknown_outcome'::text])) OR ((o.kind = 'publish'::text) AND (o.part_index = 0))) AND ((o.state, o.reason_code) IS DISTINCT FROM ('cancelled'::text, 'already_published'::text)) AND (NOT ((o.kind = 'publish'::text) AND (o.state = ANY (ARRAY['failed'::text, 'missed'::text, 'cancelled'::text, 'superseded_after_unknown_outcome'::text])) AND (EXISTS ( SELECT 1
                   FROM app.operations live
                  WHERE ((live.workspace_id = o.workspace_id) AND (live.variant_id = o.variant_id) AND (live.kind = 'publish'::text) AND (live.part_index = o.part_index) AND (live.state = 'published'::text)))))))
          ORDER BY (o.state <> ALL (ARRAY['published'::text, 'failed'::text, 'cancelled'::text, 'missed'::text, 'superseded_after_unknown_outcome'::text])) DESC, o.created_at DESC, o.id DESC
         LIMIT 1) f ON (true))
     -- Asked only where it can differ from the post's present version: each call costs a read of the saved versions.
     CROSS JOIN LATERAL ( SELECT CASE WHEN CASE WHEN s.published_at IS NULL THEN s.frozen_version_id <> p.current_version_id
          ELSE s.frozen_version_id IS DISTINCT FROM p.current_version_id OR EXISTS (SELECT 1 FROM app.operations AS so
            WHERE so.workspace_id = s.workspace_id AND so.variant_id = s.id AND so.kind IN ('publish', 'edit')
              AND so.state = 'published' AND so.frozen_version_id <> p.current_version_id) END
        THEN app.variant_sent_body(s.workspace_id, s.id) END AS body OFFSET 0) b)
  WHERE ((s.due_at IS NOT NULL) AND (p.deleted_at IS NULL));

ALTER VIEW app.calendar_items_v OWNER TO shoutory_definer;

RESET ROLE;
CREATE TABLE app.ledger_transitions (
    row_no integer NOT NULL,
    from_state text NOT NULL,
    to_state text NOT NULL,
    actor text NOT NULL,
    guard text NOT NULL,
    bumps_fence boolean NOT NULL,
    CONSTRAINT ledger_transitions_actor_check CHECK ((actor = ANY (ARRAY['S'::text, 'W'::text, 'P'::text, 'R'::text, 'E'::text, 'U'::text, 'X'::text]))),
    CONSTRAINT ledger_transitions_from_state_check CHECK ((from_state = ANY (ARRAY['none'::text, 'pending'::text, 'claimed'::text, 'processing'::text, 'dispatching'::text, 'provider_accepted'::text, 'retry_wait'::text, 'paused'::text, 'blocked_reconnect'::text, 'unknown_external_state'::text, 'reconciling'::text, 'needs_human'::text, 'unverified'::text, 'published'::text, 'failed'::text, 'cancelled'::text, 'missed'::text, 'superseded_after_unknown_outcome'::text]))),
    CONSTRAINT ledger_transitions_guard_check CHECK (((char_length(guard) >= 1) AND (char_length(guard) <= 64))),
    CONSTRAINT ledger_transitions_row_no_check CHECK (((row_no >= 1) AND (row_no <= 55))),
    CONSTRAINT ledger_transitions_to_state_check CHECK ((to_state = ANY (ARRAY['pending'::text, 'claimed'::text, 'processing'::text, 'dispatching'::text, 'provider_accepted'::text, 'retry_wait'::text, 'paused'::text, 'blocked_reconnect'::text, 'unknown_external_state'::text, 'reconciling'::text, 'needs_human'::text, 'unverified'::text, 'published'::text, 'failed'::text, 'cancelled'::text, 'missed'::text, 'superseded_after_unknown_outcome'::text])))
);

ALTER TABLE ONLY app.ledger_transitions FORCE ROW LEVEL SECURITY;

ALTER TABLE app.ledger_transitions OWNER TO shoutory_owner;

CREATE TABLE app.operation_attempts (
    id uuid DEFAULT uuidv7() NOT NULL,
    workspace_id uuid NOT NULL,
    operation_id uuid NOT NULL,
    attempt_no integer NOT NULL,
    step text NOT NULL,
    fencing_token bigint NOT NULL,
    started_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    effect_started_at timestamp with time zone,
    finished_at timestamp with time zone,
    request_fingerprint text,
    http_status integer,
    error_class text,
    provider_code text,
    effect text NOT NULL,
    retry_after_ms integer,
    response_excerpt text,
    CONSTRAINT operation_attempts_attempt_no_check CHECK ((attempt_no > 0)),
    CONSTRAINT operation_attempts_effect_check CHECK ((effect = ANY (ARRAY['none'::text, 'possible'::text, 'confirmed'::text]))),
    CONSTRAINT operation_attempts_error_class_check CHECK ((char_length(error_class) <= 64)),
    CONSTRAINT operation_attempts_fencing_token_check CHECK ((fencing_token >= 0)),
    CONSTRAINT operation_attempts_http_status_check CHECK (((http_status >= 100) AND (http_status <= 599))),
    CONSTRAINT operation_attempts_provider_code_check CHECK ((char_length(provider_code) <= 128)),
    CONSTRAINT operation_attempts_request_fingerprint_check CHECK ((char_length(request_fingerprint) <= 128)),
    CONSTRAINT operation_attempts_response_excerpt_check CHECK ((char_length(response_excerpt) <= 2000)),
    CONSTRAINT operation_attempts_retry_after_ms_check CHECK ((retry_after_ms >= 0)),
    CONSTRAINT operation_attempts_step_check CHECK ((step = ANY (ARRAY['prepare'::text, 'commit'::text, 'poll'::text, 'read_back'::text])))
);

ALTER TABLE ONLY app.operation_attempts FORCE ROW LEVEL SECURITY;

ALTER TABLE app.operation_attempts OWNER TO shoutory_owner;

COMMENT ON TABLE app.operation_attempts IS 'The calls the ledger made for an operation: a start row and one finish update.';

CREATE TABLE app.operation_evidence (
    id uuid DEFAULT uuidv7() NOT NULL,
    workspace_id uuid NOT NULL,
    operation_id uuid NOT NULL,
    part_index integer DEFAULT 0 NOT NULL,
    kind text NOT NULL,
    level text NOT NULL,
    outcome_kind text,
    external_id text,
    permalink text,
    observed_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    source text NOT NULL,
    CONSTRAINT operation_evidence_external_id_check CHECK ((char_length(external_id) <= 512)),
    CONSTRAINT operation_evidence_kind_check CHECK ((kind = ANY (ARRAY['accepted'::text, 'verified'::text, 'observed'::text, 'absent'::text, 'human_confirmed'::text, 'edit_applied'::text, 'removed'::text]))),
    CONSTRAINT operation_evidence_level_check CHECK ((level = ANY (ARRAY['human'::text, 'receipt'::text, 'poll_status'::text, 'webhook'::text, 'read_back'::text]))),
    CONSTRAINT operation_evidence_outcome_kind_check CHECK ((outcome_kind = ANY (ARRAY['post'::text, 'draft_delivered'::text, 'scheduled_at_provider'::text]))),
    CONSTRAINT operation_evidence_part_index_check CHECK ((part_index >= 0)),
    CONSTRAINT operation_evidence_permalink_check CHECK ((char_length(permalink) <= 2048)),
    CONSTRAINT operation_evidence_source_check CHECK (((char_length(source) >= 1) AND (char_length(source) <= 64)))
);

ALTER TABLE ONLY app.operation_evidence FORCE ROW LEVEL SECURITY;

ALTER TABLE app.operation_evidence OWNER TO shoutory_owner;

CREATE TABLE app.operation_media (
    workspace_id uuid NOT NULL,
    operation_id uuid NOT NULL,
    "position" smallint NOT NULL,
    media_id uuid NOT NULL,
    derivative_id uuid,
    derivative_sha256 bytea NOT NULL,
    pull_url_expires_at timestamp with time zone,
    CONSTRAINT operation_media_derivative_sha256_check CHECK ((octet_length(derivative_sha256) = 32)),
    CONSTRAINT operation_media_position_check CHECK ((("position" >= 0) AND ("position" <= 31)))
);

ALTER TABLE ONLY app.operation_media FORCE ROW LEVEL SECURITY;

ALTER TABLE app.operation_media OWNER TO shoutory_owner;

CREATE TABLE app.operation_resolutions (
    id uuid DEFAULT uuidv7() NOT NULL,
    workspace_id uuid NOT NULL,
    operation_id uuid NOT NULL,
    kind text NOT NULL,
    actor uuid NOT NULL,
    ack_text text,
    step_up_at timestamp with time zone,
    absence_evidence_id uuid,
    note text,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT operation_resolutions_ack_text_check CHECK ((char_length(ack_text) <= 2000)),
    CONSTRAINT operation_resolutions_kind_check CHECK ((kind = ANY (ARRAY['attest_published'::text, 'attest_not_executed'::text, 'supersede'::text, 'dismiss'::text, 'publish_late'::text, 'reschedule'::text, 'drop'::text, 'confirm_removed'::text]))),
    CONSTRAINT operation_resolutions_note_check CHECK ((char_length(note) <= 2000))
);

ALTER TABLE ONLY app.operation_resolutions FORCE ROW LEVEL SECURITY;

ALTER TABLE app.operation_resolutions OWNER TO shoutory_owner;

CREATE TABLE app.provider_quota_ledger (
    id uuid DEFAULT uuidv7() NOT NULL,
    workspace_id uuid,
    provider_id text NOT NULL,
    provider_account_id text NOT NULL,
    quota_key text NOT NULL,
    operation_id uuid NOT NULL,
    attempt_id uuid NOT NULL,
    state text DEFAULT 'reserved'::text NOT NULL,
    at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT provider_quota_ledger_provider_account_id_check CHECK (((char_length(provider_account_id) >= 1) AND (char_length(provider_account_id) <= 255))),
    CONSTRAINT provider_quota_ledger_provider_id_check CHECK (((char_length(provider_id) >= 1) AND (char_length(provider_id) <= 64))),
    CONSTRAINT provider_quota_ledger_quota_key_check CHECK (((char_length(quota_key) >= 1) AND (char_length(quota_key) <= 64))),
    CONSTRAINT provider_quota_ledger_state_check CHECK ((state = ANY (ARRAY['reserved'::text, 'booked'::text, 'refunded'::text])))
);

ALTER TABLE ONLY app.provider_quota_ledger FORCE ROW LEVEL SECURITY;

ALTER TABLE app.provider_quota_ledger OWNER TO shoutory_owner;

CREATE TABLE app.usage_reservations (
    id uuid DEFAULT uuidv7() NOT NULL,
    workspace_id uuid NOT NULL,
    organization_id uuid NOT NULL,
    operation_id uuid NOT NULL,
    key text NOT NULL,
    amount integer NOT NULL,
    state text DEFAULT 'reserved'::text NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT usage_reservations_amount_check CHECK ((amount > 0)),
    CONSTRAINT usage_reservations_key_check CHECK (((char_length(key) >= 1) AND (char_length(key) <= 64))),
    CONSTRAINT usage_reservations_state_check CHECK ((state = ANY (ARRAY['reserved'::text, 'booked'::text, 'released'::text])))
);

ALTER TABLE ONLY app.usage_reservations FORCE ROW LEVEL SECURITY;

ALTER TABLE app.usage_reservations OWNER TO shoutory_owner;

-- What purges have removed from the totals since the start: a network, an origin and an outcome, and nothing that
-- names a workspace, a person or a channel.
CREATE TABLE app.removed_totals (
    provider_id text NOT NULL,
    origin text NOT NULL,
    outcome text NOT NULL,
    total bigint NOT NULL,
    CONSTRAINT removed_totals_outcome_check CHECK ((outcome = ANY (ARRAY['published'::text, 'partly_published'::text, 'failed'::text, 'missed'::text, 'recorded'::text]))),
    CONSTRAINT removed_totals_total_check CHECK ((total > 0))
);

ALTER TABLE ONLY app.removed_totals FORCE ROW LEVEL SECURITY;

ALTER TABLE app.removed_totals OWNER TO shoutory_owner;

ALTER TABLE ONLY app.ledger_transitions
    ADD CONSTRAINT ledger_transitions_pkey PRIMARY KEY (row_no, from_state, to_state, actor);

ALTER TABLE ONLY app.operation_attempts
    ADD CONSTRAINT operation_attempts_number_key UNIQUE (workspace_id, operation_id, attempt_no);

ALTER TABLE ONLY app.operation_attempts
    ADD CONSTRAINT operation_attempts_pkey PRIMARY KEY (id);

ALTER TABLE ONLY app.operation_evidence
    ADD CONSTRAINT operation_evidence_pkey PRIMARY KEY (id);

ALTER TABLE ONLY app.operation_evidence
    ADD CONSTRAINT operation_evidence_workspace_id_key UNIQUE (workspace_id, id);

ALTER TABLE ONLY app.operation_media
    ADD CONSTRAINT operation_media_pkey PRIMARY KEY (workspace_id, operation_id, "position");

ALTER TABLE ONLY app.operation_resolutions
    ADD CONSTRAINT operation_resolutions_pkey PRIMARY KEY (id);

ALTER TABLE ONLY app.operations
    ADD CONSTRAINT operations_marker_key UNIQUE (workspace_id, idempotency_marker);

ALTER TABLE ONLY app.operations
    ADD CONSTRAINT operations_pkey PRIMARY KEY (id);

ALTER TABLE ONLY app.operations
    ADD CONSTRAINT operations_workspace_id_key UNIQUE (workspace_id, id);

ALTER TABLE ONLY app.removed_totals
    ADD CONSTRAINT removed_totals_pkey PRIMARY KEY (provider_id, origin, outcome);

ALTER TABLE ONLY app.provider_quota_ledger
    ADD CONSTRAINT provider_quota_ledger_attempt_key UNIQUE (attempt_id, quota_key);

ALTER TABLE ONLY app.provider_quota_ledger
    ADD CONSTRAINT provider_quota_ledger_pkey PRIMARY KEY (id);

ALTER TABLE ONLY app.usage_reservations
    ADD CONSTRAINT usage_reservations_key UNIQUE (workspace_id, operation_id, key);

ALTER TABLE ONLY app.usage_reservations
    ADD CONSTRAINT usage_reservations_pkey PRIMARY KEY (id);

CREATE UNIQUE INDEX operations_settled_key ON app.operations USING btree (workspace_id, variant_id, part_index) WHERE ((kind = 'publish'::text) AND (state = 'published'::text));

CREATE UNIQUE INDEX operations_target_key ON app.operations USING btree (workspace_id, target_kind, COALESCE(variant_id, reply_target_id, moderation_target_id)) WHERE (state <> ALL (ARRAY['published'::text, 'failed'::text, 'cancelled'::text, 'missed'::text, 'superseded_after_unknown_outcome'::text]));

-- The outbox belongs to the definer role, so its trigger is created as that role.
SET ROLE shoutory_definer;

CREATE TRIGGER outbox_operation_event BEFORE INSERT ON app.outbox FOR EACH ROW WHEN ((new.type ~~ 'operation.%'::text)) EXECUTE FUNCTION app.outbox_operation_event();

RESET ROLE;

CREATE TRIGGER operations_a_ledger_guard BEFORE INSERT OR UPDATE ON app.operations FOR EACH ROW EXECUTE FUNCTION app.ledger_guard();

CREATE TRIGGER operations_b_settled_guard BEFORE INSERT ON app.operations FOR EACH ROW EXECUTE FUNCTION app.ledger_settled_guard();

CREATE TRIGGER operations_c_priority BEFORE INSERT OR UPDATE ON app.operations FOR EACH ROW EXECUTE FUNCTION app.operations_priority();

CREATE TRIGGER operations_c_rollup_insert AFTER INSERT ON app.operations FOR EACH ROW WHEN (((new.state = 'missed'::text) OR (new.kind = 'delete'::text) OR ((new.kind = 'publish'::text) AND (new.state = ANY (ARRAY['blocked_reconnect'::text, 'paused'::text]))))) EXECUTE FUNCTION app.operations_rollup();

CREATE TRIGGER operations_c_rollup_update AFTER UPDATE ON app.operations FOR EACH ROW WHEN (((old.state IS DISTINCT FROM new.state) AND ((new.state = ANY (ARRAY['published'::text, 'failed'::text, 'cancelled'::text, 'missed'::text, 'superseded_after_unknown_outcome'::text, 'needs_human'::text, 'unverified'::text, 'blocked_reconnect'::text, 'paused'::text])) OR (old.state = ANY (ARRAY['needs_human'::text, 'unverified'::text, 'blocked_reconnect'::text, 'paused'::text]))))) EXECUTE FUNCTION app.operations_rollup();

CREATE TRIGGER operations_d_usage AFTER UPDATE ON app.operations FOR EACH ROW WHEN (((old.state IS DISTINCT FROM new.state) AND ((new.state = ANY (ARRAY['provider_accepted'::text, 'published'::text, 'failed'::text, 'cancelled'::text, 'missed'::text, 'superseded_after_unknown_outcome'::text])) OR ((old.effect <> 'none'::text) AND (new.effect = 'none'::text))))) EXECUTE FUNCTION app.operations_usage();

CREATE TRIGGER operations_e_budget_insert AFTER INSERT ON app.operations FOR EACH ROW WHEN ((new.state = ANY (ARRAY['published'::text, 'missed'::text]))) EXECUTE FUNCTION app.operations_budget();

CREATE TRIGGER operations_e_budget_update AFTER UPDATE ON app.operations FOR EACH ROW WHEN (((old.state IS DISTINCT FROM new.state) AND ((new.state = ANY (ARRAY['published'::text, 'cancelled'::text, 'missed'::text])) OR ((new.state = 'failed'::text) AND (new.effect = 'none'::text))))) EXECUTE FUNCTION app.operations_budget();

ALTER TABLE ONLY app.operation_attempts
    ADD CONSTRAINT operation_attempts_workspace_id_operation_id_fkey FOREIGN KEY (workspace_id, operation_id) REFERENCES app.operations(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY app.operation_evidence
    ADD CONSTRAINT operation_evidence_workspace_id_operation_id_fkey FOREIGN KEY (workspace_id, operation_id) REFERENCES app.operations(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY app.operation_media
    ADD CONSTRAINT operation_media_workspace_id_derivative_id_fkey FOREIGN KEY (workspace_id, derivative_id) REFERENCES app.media_derivatives(workspace_id, id);

ALTER TABLE ONLY app.operation_media
    ADD CONSTRAINT operation_media_workspace_id_media_id_fkey FOREIGN KEY (workspace_id, media_id) REFERENCES app.media_assets(workspace_id, id);

ALTER TABLE ONLY app.operation_media
    ADD CONSTRAINT operation_media_workspace_id_operation_id_fkey FOREIGN KEY (workspace_id, operation_id) REFERENCES app.operations(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY app.operation_resolutions
    ADD CONSTRAINT operation_resolutions_workspace_id_absence_evidence_id_fkey FOREIGN KEY (workspace_id, absence_evidence_id) REFERENCES app.operation_evidence(workspace_id, id);

ALTER TABLE ONLY app.operation_resolutions
    ADD CONSTRAINT operation_resolutions_workspace_id_operation_id_fkey FOREIGN KEY (workspace_id, operation_id) REFERENCES app.operations(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY app.operations
    ADD CONSTRAINT operations_workspace_id_channel_id_fkey FOREIGN KEY (workspace_id, channel_id) REFERENCES app.channels(workspace_id, id);

ALTER TABLE ONLY app.operations
    ADD CONSTRAINT operations_workspace_id_depends_on_operation_id_fkey FOREIGN KEY (workspace_id, depends_on_operation_id) REFERENCES app.operations(workspace_id, id);

ALTER TABLE ONLY app.operations
    ADD CONSTRAINT operations_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES app.workspaces(id);

ALTER TABLE ONLY app.operations
    ADD CONSTRAINT operations_workspace_id_frozen_version_id_fkey FOREIGN KEY (workspace_id, frozen_version_id) REFERENCES app.post_versions(workspace_id, id);

ALTER TABLE ONLY app.operations
    ADD CONSTRAINT operations_workspace_id_superseded_by_operation_id_fkey FOREIGN KEY (workspace_id, superseded_by_operation_id) REFERENCES app.operations(workspace_id, id);

ALTER TABLE ONLY app.operations
    ADD CONSTRAINT operations_workspace_id_supersedes_operation_id_fkey FOREIGN KEY (workspace_id, supersedes_operation_id) REFERENCES app.operations(workspace_id, id);

ALTER TABLE ONLY app.operations
    ADD CONSTRAINT operations_workspace_id_variant_id_fkey FOREIGN KEY (workspace_id, variant_id) REFERENCES app.post_variants(workspace_id, id);

ALTER TABLE ONLY app.provider_quota_ledger
    ADD CONSTRAINT provider_quota_ledger_attempt_id_fkey FOREIGN KEY (attempt_id) REFERENCES app.operation_attempts(id) ON DELETE CASCADE;

ALTER TABLE ONLY app.provider_quota_ledger
    ADD CONSTRAINT provider_quota_ledger_operation_id_fkey FOREIGN KEY (operation_id) REFERENCES app.operations(id) ON DELETE CASCADE;

ALTER TABLE ONLY app.usage_reservations
    ADD CONSTRAINT usage_reservations_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES app.organizations(id);

ALTER TABLE ONLY app.usage_reservations
    ADD CONSTRAINT usage_reservations_workspace_id_operation_id_fkey FOREIGN KEY (workspace_id, operation_id) REFERENCES app.operations(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE app.ledger_transitions ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.operation_attempts ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.operation_evidence ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.operation_media ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.operation_resolutions ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.operations ENABLE ROW LEVEL SECURITY;

CREATE POLICY portal_restrictive ON app.operation_attempts AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY portal_restrictive ON app.operation_evidence AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY portal_restrictive ON app.operation_media AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY portal_restrictive ON app.operation_resolutions AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY portal_restrictive ON app.operations AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

ALTER TABLE app.provider_quota_ledger ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.removed_totals ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.usage_reservations ENABLE ROW LEVEL SECURITY;

CREATE POLICY w_delete ON app.operation_media FOR DELETE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_delete ON app.operations FOR DELETE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_insert ON app.operation_media FOR INSERT TO shoutory_app, shoutory_worker WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_insert ON app.operations FOR INSERT TO shoutory_app, shoutory_worker WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_select ON app.operation_attempts FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

CREATE POLICY w_select ON app.operation_evidence FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

CREATE POLICY w_select ON app.operation_media FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

CREATE POLICY w_select ON app.operation_resolutions FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

CREATE POLICY w_select ON app.operations FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

CREATE POLICY w_update ON app.operation_media FOR UPDATE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])))) WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_update ON app.operations FOR UPDATE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])))) WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

SET ROLE shoutory_definer;
REVOKE ALL ON FUNCTION app.activation_metrics() FROM PUBLIC;
GRANT ALL ON FUNCTION app.activation_metrics() TO shoutory_app;

REVOKE ALL ON FUNCTION app.admit_due_targets(p_limit integer, p_providers jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION app.admit_due_targets(p_limit integer, p_providers jsonb) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.claim_operations(p_queue text, p_limit integer, p_owner text) FROM PUBLIC;
GRANT ALL ON FUNCTION app.claim_operations(p_queue text, p_limit integer, p_owner text) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.operation_line_place(p_ws uuid, p_op uuid, p_step double precision, p_limit integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.operation_line_place(p_ws uuid, p_op uuid, p_step double precision, p_limit integer) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.claim_polls(p_queue text, p_limit integer, p_owner text, p_lease_seconds integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.claim_polls(p_queue text, p_limit integer, p_owner text, p_lease_seconds integer) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.claim_reconciles(p_queue text, p_limit integer, p_owner text, p_lease_seconds integer, p_class_e_kinds text[]) FROM PUBLIC;
GRANT ALL ON FUNCTION app.claim_reconciles(p_queue text, p_limit integer, p_owner text, p_lease_seconds integer, p_class_e_kinds text[]) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.confirmation_candidate(p_ws uuid, p_op uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.confirmation_candidate(p_ws uuid, p_op uuid) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.confirmed_publishes(p_org uuid) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.confirming_operations(p_ws uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.confirming_operations(p_ws uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.first_post_confirmed(p_ws uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.first_post_confirmed(p_ws uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.ledger_add_evidence(workspace_id uuid, operation_id uuid, part integer, kind text, level text, outcome_kind text, refs jsonb) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.ledger_admit_target(p_ws uuid, p_variant uuid, p_channel uuid, p_provider text, p_kind text, p_part integer, p_parent uuid, p_due timestamp with time zone, p_missed boolean, p_requested_by uuid, p_lease integer, p_version uuid, p_marker text, p_pin boolean, p_reserve boolean, p_audit text, p_request text, p_ip bytea, p_grant uuid) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.ledger_caller() FROM PUBLIC;

REVOKE ALL ON FUNCTION app.ledger_due_move(p_ws uuid, p_id uuid) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.ledger_guard() FROM PUBLIC;

REVOKE ALL ON FUNCTION app.ledger_insert_follow_up(p_ws uuid, p_variant uuid, p_channel uuid, p_provider text, p_queue text, p_kind text, p_part integer, p_parent uuid, p_marker text, p_requested_by uuid, p_lease integer, p_version uuid, p_hash bytea, p_refused boolean) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.ledger_lock_target(p_ws uuid, p_op uuid, p_state text, p_token bigint) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.ledger_refusals(p_ws uuid, p_op uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.ledger_refusals(p_ws uuid, p_op uuid) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.ledger_prelock(p_ws uuid, p_op uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.ledger_part_proven(p_ws uuid, p_op uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.ledger_removals_to_continue(p_limit integer, p_providers jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.ledger_lock_part(p_ws uuid, p_op uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.ledger_apply_part_proof(p_ws uuid, p_op uuid, p_publish boolean) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.ledger_rollup(p_ws uuid, p_variant uuid, p_fired text) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.ledger_settled_guard() FROM PUBLIC;

REVOKE ALL ON FUNCTION app.ledger_skip(p_ws uuid, p_op uuid, p_state text, p_token bigint) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.ledger_window_start(p_ws uuid, p_variant uuid, p_due timestamp with time zone, p_publish_now boolean) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.sent_profile(snapshot jsonb, channel uuid, locale text, media text) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.copy_failed(p_ws uuid, p_variant uuid, p_version uuid) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.variant_sent_body(p_ws uuid, p_variant uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.variant_sent_body(p_ws uuid, p_variant uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.variant_held(p_ws uuid, p_variant uuid, p_version uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.variant_held(p_ws uuid, p_variant uuid, p_version uuid) TO shoutory_app;
GRANT ALL ON FUNCTION app.variant_held(p_ws uuid, p_variant uuid, p_version uuid) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.ledger_state_counts() FROM PUBLIC;
GRANT ALL ON FUNCTION app.ledger_state_counts() TO shoutory_app;

REVOKE ALL ON FUNCTION app.target_outcomes(p_from timestamptz, p_to timestamptz, p_workspace uuid, p_provider text,
  p_variants uuid[])
  FROM PUBLIC;

REVOKE ALL ON FUNCTION app.publish_figures(p_now timestamptz) FROM PUBLIC;
GRANT ALL ON FUNCTION app.publish_figures(p_now timestamptz) TO shoutory_app;

REVOKE ALL ON FUNCTION app.platform_figures(p_now timestamptz, p_days integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.platform_figures(p_now timestamptz, p_days integer) TO shoutory_app;

REVOKE ALL ON FUNCTION app.failing_networks(p_now timestamptz) FROM PUBLIC;
GRANT ALL ON FUNCTION app.failing_networks(p_now timestamptz) TO shoutory_app;
GRANT ALL ON FUNCTION app.failing_networks(p_now timestamptz) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.overdue_oldest(p_now timestamptz) FROM PUBLIC;
GRANT ALL ON FUNCTION app.overdue_oldest(p_now timestamptz) TO shoutory_app;
GRANT ALL ON FUNCTION app.overdue_oldest(p_now timestamptz) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.stuck_figures(p_now timestamptz) FROM PUBLIC;
GRANT ALL ON FUNCTION app.stuck_figures(p_now timestamptz) TO shoutory_app;
GRANT ALL ON FUNCTION app.stuck_figures(p_now timestamptz) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.ledger_thread_parts(p_ws uuid, p_version uuid, p_channel uuid, p_locale text) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.operation_attempt_finish(p_ws uuid, p_attempt uuid, p_token bigint, p_result jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION app.operation_attempt_finish(p_ws uuid, p_attempt uuid, p_token bigint, p_result jsonb) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.operation_attempt_start(p_ws uuid, p_op uuid, p_token bigint, p_owner text, p_step text, p_quotas jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION app.operation_attempt_start(p_ws uuid, p_op uuid, p_token bigint, p_owner text, p_step text, p_quotas jsonb) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.operation_cancel(workspace_id uuid, operation_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.operation_cancel(workspace_id uuid, operation_id uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.operation_insert(workspace_id uuid, fields jsonb, actor text) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.operation_media_lock(p_ws uuid, p_version uuid, p_op uuid) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.operation_media_pin(p_ws uuid, p_op uuid, p_version uuid) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.operation_record_progress(p_ws uuid, p_op uuid, p_token bigint, p_cursor text, p_refs jsonb, p_poll_in integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.operation_record_progress(p_ws uuid, p_op uuid, p_token bigint, p_cursor text, p_refs jsonb, p_poll_in integer) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.operation_transition(workspace_id uuid, operation_id uuid, token bigint, from_state text, to_state text, actor text, changes jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION app.operation_transition(workspace_id uuid, operation_id uuid, token bigint, from_state text, to_state text, actor text, changes jsonb) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.outbox_operation_event() FROM PUBLIC;

REVOKE ALL ON FUNCTION app.operations_priority() FROM PUBLIC;

REVOKE ALL ON FUNCTION app.operations_rollup() FROM PUBLIC;

REVOKE ALL ON FUNCTION app.operations_usage() FROM PUBLIC;

REVOKE ALL ON FUNCTION app.operations_budget() FROM PUBLIC;

REVOKE ALL ON FUNCTION app.record_evidence(workspace_id uuid, operation_id uuid, kind text, level text, outcome_kind text, refs jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION app.record_evidence(workspace_id uuid, operation_id uuid, kind text, level text, outcome_kind text, refs jsonb) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.resolve_operation(p_ws uuid, p_op uuid, p_kind text, p_args jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION app.resolve_operation(p_ws uuid, p_op uuid, p_kind text, p_args jsonb) TO shoutory_app;

REVOKE ALL ON FUNCTION app.resolve_operation_core(p_ws uuid, p_op uuid, p_kind text, p_args jsonb, p_again boolean) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.restore_workspaces() FROM PUBLIC;
GRANT ALL ON FUNCTION app.restore_workspaces() TO shoutory_worker;

REVOKE ALL ON FUNCTION app.restore_hold(p_ws uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.restore_hold(p_ws uuid) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.restore_feeds() FROM PUBLIC;
GRANT ALL ON FUNCTION app.restore_feeds() TO shoutory_worker;

REVOKE ALL ON FUNCTION app.restore_drop_unsent(p_types text[]) FROM PUBLIC;
GRANT ALL ON FUNCTION app.restore_drop_unsent(p_types text[]) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.restore_revoke_access() FROM PUBLIC;
GRANT ALL ON FUNCTION app.restore_revoke_access() TO shoutory_worker;

REVOKE ALL ON FUNCTION app.restore_digest(p_ws uuid, p_member uuid, p_start timestamp with time zone, p_end timestamp with time zone) FROM PUBLIC;
GRANT ALL ON FUNCTION app.restore_digest(p_ws uuid, p_member uuid, p_start timestamp with time zone, p_end timestamp with time zone) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.access_entry_read(p_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.access_entry_read(p_id uuid) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.restore_access_known(p_ids uuid[], p_since timestamp with time zone) FROM PUBLIC;
GRANT ALL ON FUNCTION app.restore_access_known(p_ids uuid[], p_since timestamp with time zone) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.restore_access(p_entry uuid, p_action text, p_org uuid, p_ws uuid, p_kind text, p_target text, p_user uuid, p_data jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION app.restore_access(p_entry uuid, p_action text, p_org uuid, p_ws uuid, p_kind text, p_target text, p_user uuid, p_data jsonb) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.restore_access_contact(p_entry uuid, p_action text, p_ws uuid, p_target text) FROM PUBLIC;
GRANT ALL ON FUNCTION app.restore_access_contact(p_entry uuid, p_action text, p_ws uuid, p_target text) TO shoutory_worker;

-- The parts of a replay, for restore_access and restore_access_contact alone.
REVOKE ALL ON FUNCTION app.restore_access_done(p_entry uuid, p_kind text, p_resource text) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.restore_access_record(p_entry uuid, p_action text, p_org uuid, p_ws uuid, p_kind text, p_resource text) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.restore_access_leave(p_ws uuid, p_user uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.restore_access_member(p_action text, p_ws uuid, p_target text, p_user uuid, p_data jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.restore_access_org_leave(p_org uuid, p_user uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.restore_access_organization(p_action text, p_org uuid, p_target text, p_user uuid, p_data jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.restore_access_deletion(p_action text, p_org uuid, p_ws uuid, p_data jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.restore_access_key(p_action text, p_ws uuid, p_target text, p_user uuid, p_data jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.restore_access_app(p_action text, p_target text, p_data jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.restore_access_account(p_action text, p_user uuid, p_data jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.restore_access_handover(p_user uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.restore_access_suspend(p_user uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.restore_access_resource(p_action text, p_ws uuid, p_target text, p_data jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.restore_access_channel(p_ws uuid, p_channel uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.restore_access_webhook(p_action text, p_ws uuid, p_id uuid) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.restore_confirm(p_ws uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.restore_confirm(p_ws uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.restore_went_out(p_ws uuid, p_post uuid, p_variant uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.restore_went_out(p_ws uuid, p_post uuid, p_variant uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.resume_target_parts(p_ws uuid, p_post uuid, p_channel uuid, p_variant uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.resume_target_parts(p_ws uuid, p_post uuid, p_channel uuid, p_variant uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.sweep_blocked_moves() FROM PUBLIC;
GRANT ALL ON FUNCTION app.sweep_blocked_moves() TO shoutory_worker;

REVOKE ALL ON FUNCTION app.sweep_due_moves(p_live_providers jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION app.sweep_due_moves(p_live_providers jsonb) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.sweep_expired_leases(p_providers jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION app.sweep_expired_leases(p_providers jsonb) TO shoutory_worker;

RESET ROLE;
GRANT SELECT ON TABLE app.operations TO shoutory_app;
GRANT SELECT ON TABLE app.operations TO shoutory_worker;
GRANT SELECT,INSERT,DELETE ON TABLE app.operations TO shoutory_definer;

GRANT UPDATE(queue) ON TABLE app.operations TO shoutory_definer;

GRANT UPDATE(state) ON TABLE app.operations TO shoutory_definer;

GRANT UPDATE(effect) ON TABLE app.operations TO shoutory_definer;

GRANT UPDATE(reason_code) ON TABLE app.operations TO shoutory_definer;

GRANT UPDATE(lateness_deadline) ON TABLE app.operations TO shoutory_definer;

GRANT UPDATE(blocked_since) ON TABLE app.operations TO shoutory_definer;

GRANT UPDATE(blocked_total) ON TABLE app.operations TO shoutory_definer;

GRANT UPDATE(fencing_token) ON TABLE app.operations TO shoutory_definer;

GRANT UPDATE(lease_owner) ON TABLE app.operations TO shoutory_definer;

GRANT UPDATE(lease_expires_at) ON TABLE app.operations TO shoutory_definer;

GRANT UPDATE(heartbeat_at) ON TABLE app.operations TO shoutory_definer;

GRANT UPDATE(step_cursor) ON TABLE app.operations TO shoutory_definer;

GRANT UPDATE(provider_refs) ON TABLE app.operations TO shoutory_definer;

GRANT UPDATE(next_attempt_at) ON TABLE app.operations TO shoutory_definer;

GRANT UPDATE(next_check_at) ON TABLE app.operations TO shoutory_definer;

GRANT UPDATE(poll_deadline) ON TABLE app.operations TO shoutory_definer;

GRANT UPDATE(processing_deadline) ON TABLE app.operations TO shoutory_definer;

GRANT UPDATE(unverified_until) ON TABLE app.operations TO shoutory_definer;

GRANT UPDATE(next_escalation_at) ON TABLE app.operations TO shoutory_definer;

GRANT UPDATE(attempt_count) ON TABLE app.operations TO shoutory_definer;
GRANT UPDATE(lost_claims) ON TABLE app.operations TO shoutory_definer;

GRANT UPDATE(external_id) ON TABLE app.operations TO shoutory_definer;

GRANT UPDATE(superseded_by_operation_id) ON TABLE app.operations TO shoutory_definer;

GRANT UPDATE(last_actor) ON TABLE app.operations TO shoutory_definer;

GRANT UPDATE(sweep_skip_until) ON TABLE app.operations TO shoutory_definer;

SET ROLE shoutory_definer;
GRANT SELECT ON TABLE app.calendar_items_v TO shoutory_app;

RESET ROLE;
GRANT SELECT ON TABLE app.ledger_transitions TO shoutory_definer;

GRANT SELECT ON TABLE app.operation_attempts TO shoutory_app;
GRANT SELECT ON TABLE app.operation_attempts TO shoutory_worker;
GRANT SELECT,INSERT,DELETE ON TABLE app.operation_attempts TO shoutory_definer;

GRANT UPDATE(finished_at) ON TABLE app.operation_attempts TO shoutory_definer;

GRANT UPDATE(request_fingerprint) ON TABLE app.operation_attempts TO shoutory_definer;

GRANT UPDATE(http_status) ON TABLE app.operation_attempts TO shoutory_definer;

GRANT UPDATE(error_class) ON TABLE app.operation_attempts TO shoutory_definer;

GRANT UPDATE(provider_code) ON TABLE app.operation_attempts TO shoutory_definer;

GRANT UPDATE(effect) ON TABLE app.operation_attempts TO shoutory_definer;

GRANT UPDATE(retry_after_ms) ON TABLE app.operation_attempts TO shoutory_definer;

GRANT UPDATE(response_excerpt) ON TABLE app.operation_attempts TO shoutory_definer;

GRANT SELECT ON TABLE app.operation_evidence TO shoutory_app;
GRANT SELECT ON TABLE app.operation_evidence TO shoutory_worker;
GRANT SELECT,INSERT,DELETE ON TABLE app.operation_evidence TO shoutory_definer;

GRANT SELECT ON TABLE app.operation_media TO shoutory_app;
GRANT SELECT ON TABLE app.operation_media TO shoutory_worker;
GRANT SELECT,INSERT,DELETE ON TABLE app.operation_media TO shoutory_definer;

GRANT SELECT ON TABLE app.operation_resolutions TO shoutory_app;
GRANT SELECT ON TABLE app.operation_resolutions TO shoutory_worker;
GRANT SELECT,INSERT,DELETE ON TABLE app.operation_resolutions TO shoutory_definer;

GRANT SELECT,INSERT ON TABLE app.removed_totals TO shoutory_definer;

GRANT UPDATE(total) ON TABLE app.removed_totals TO shoutory_definer;

GRANT SELECT,INSERT,DELETE ON TABLE app.provider_quota_ledger TO shoutory_definer;

GRANT UPDATE(state) ON TABLE app.provider_quota_ledger TO shoutory_definer;

GRANT SELECT,INSERT,DELETE ON TABLE app.usage_reservations TO shoutory_definer;

GRANT UPDATE(state) ON TABLE app.usage_reservations TO shoutory_definer;
