-- SQL worked out a variant's local time from its instant with the database's zone data. Where the database's data are
-- newer than the app's, a queue's 09:00 slot was written as 10:00. The caller now names its own offsets for the
-- instants a call may write, and they are used. A caller that names none, as the release before does, is answered as
-- before.

SET LOCAL check_function_bodies = false;

SET ROLE shoutory_definer;

-- The caller's offset of a zone at an instant, in seconds, or null when it named none. "now" stands for whatever
-- instant the call makes itself.
CREATE FUNCTION app.named_offset(p_at timestamp with time zone, p_zone text) RETURNS integer
    LANGUAGE sql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  SELECT coalesce((named.zone ->> floor(extract(epoch FROM p_at))::bigint::text)::integer,
      CASE WHEN p_at BETWEEN clock_timestamp() - interval '1 minute' AND clock_timestamp() + interval '1 minute'
        THEN (named.zone ->> 'now')::integer END)
    FROM (SELECT nullif(current_setting('app.named_offsets', true), '')::jsonb -> p_zone AS zone) AS named
$$;

REVOKE ALL ON FUNCTION app.named_offset(p_at timestamp with time zone, p_zone text) FROM PUBLIC;

-- The local time a zone shows at an instant: the only place SQL that writes a due time asks for it.
CREATE FUNCTION app.local_at(p_at timestamp with time zone, p_zone text) RETURNS timestamp without time zone
    LANGUAGE sql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  SELECT coalesce((p_at AT TIME ZONE 'UTC') + make_interval(secs => app.named_offset(p_at, p_zone)),
    p_at AT TIME ZONE p_zone)
$$;

REVOKE ALL ON FUNCTION app.local_at(p_at timestamp with time zone, p_zone text) FROM PUBLIC;

-- Every write of a variant's due time takes the caller's local time where the caller named that instant.
CREATE FUNCTION app.post_variant_local_time() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
BEGIN
  IF app.named_offset(NEW.due_at, NEW.due_tz) IS NOT NULL THEN
    NEW.local_due := app.local_at(NEW.due_at, NEW.due_tz);
  END IF;
  RETURN NEW;
END
$$;

REVOKE ALL ON FUNCTION app.post_variant_local_time() FROM PUBLIC;

CREATE OR REPLACE FUNCTION app.queue_arrange(p_ws uuid, p_queue uuid, p_version integer, p_moves jsonb, p_confirm boolean) RETURNS TABLE(post_id uuid, slot_at timestamp with time zone, outcome text, request_id uuid)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  zone text;
  current_version integer;
  posts uuid[];
  targets timestamp with time zone[];
  held timestamp with time zone[];
  moving integer[];
  locked uuid[];
  moved uuid[];
  blocked uuid;
  covered integer;
  made uuid;
  target timestamp with time zone;
  i integer;
  one uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'queue_arrange', true);
  PERFORM app.media_caller(p_ws, 3, false);
  PERFORM app.agent_policy_hold(p_ws);
  IF app.principal_kind() = 'service' THEN
    PERFORM app.agent_decider(p_ws, 'posts:schedule');
  END IF;
  IF jsonb_typeof(p_moves) IS DISTINCT FROM 'array' OR jsonb_array_length(p_moves) NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'queue: refused' USING ERRCODE = '22023';
  END IF;
  SELECT array_agg((m.value ->> 'post_id')::uuid ORDER BY m.n),
      array_agg((m.value ->> 'slot_at')::timestamptz ORDER BY m.n)
    INTO posts, targets FROM jsonb_array_elements(p_moves) WITH ORDINALITY AS m (value, n);
  IF array_position(posts, NULL) IS NOT NULL OR array_position(targets, NULL) IS NOT NULL
      OR (SELECT count(DISTINCT x) FROM unnest(posts) AS x) <> cardinality(posts)
      OR (SELECT count(DISTINCT x) FROM unnest(targets) AS x) <> cardinality(targets) THEN
    RAISE EXCEPTION 'queue: refused' USING ERRCODE = '22023';
  END IF;
  SELECT q.tz, q.version INTO zone, current_version FROM app.queues AS q
    WHERE q.workspace_id = p_ws AND q.id = p_queue FOR NO KEY UPDATE;
  IF NOT FOUND OR (SELECT count(*) FROM app.queue_slot_claims AS c
      WHERE c.workspace_id = p_ws AND c.queue_id = p_queue AND c.post_id = ANY (posts)) <> cardinality(posts) THEN
    RAISE EXCEPTION 'queue: refused' USING ERRCODE = '42501';
  END IF;
  IF current_version IS DISTINCT FROM p_version THEN
    RAISE EXCEPTION 'queue: version_changed' USING ERRCODE = 'SH409';
  END IF;
  locked := app.approval_lock_open_all(p_ws, posts);
  PERFORM 1 FROM app.posts AS p WHERE p.workspace_id = p_ws AND p.id = ANY (posts) AND p.deleted_at IS NULL
    ORDER BY p.id FOR NO KEY UPDATE;
  PERFORM 1 FROM app.post_variants AS v WHERE v.workspace_id = p_ws AND v.post_id = ANY (posts)
    ORDER BY v.id FOR NO KEY UPDATE;

  SELECT array_agg(c.slot_at ORDER BY x.n) INTO held FROM unnest(posts) WITH ORDINALITY AS x (id, n)
    JOIN app.queue_slot_claims AS c ON c.workspace_id = p_ws AND c.queue_id = p_queue AND c.post_id = x.id
    JOIN app.posts AS p ON p.workspace_id = p_ws AND p.id = x.id AND p.deleted_at IS NULL;
  IF coalesce(cardinality(held), 0) <> cardinality(posts) THEN
    RAISE EXCEPTION 'queue: refused' USING ERRCODE = '42501';
  END IF;
  SELECT v.post_id INTO blocked FROM app.post_variants AS v
    WHERE v.workspace_id = p_ws AND v.post_id = ANY (posts) AND v.restore_held_at IS NOT NULL
    ORDER BY array_position(posts, v.post_id) LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'post: held_by_restore' USING ERRCODE = 'SH409', DETAIL = blocked::text;
  END IF;
  SELECT v.post_id INTO blocked FROM app.post_variants AS v
    WHERE v.workspace_id = p_ws AND v.post_id = ANY (posts) AND v.held_at IS NOT NULL
    ORDER BY array_position(posts, v.post_id) LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'post: held_by_client' USING ERRCODE = 'SH409', DETAIL = blocked::text;
  END IF;
  SELECT v.post_id INTO blocked FROM app.post_variants AS v
    WHERE v.workspace_id = p_ws AND v.post_id = ANY (posts)
      AND v.schedule_state NOT IN ('draft', 'scheduled', 'needs_approval')
    ORDER BY array_position(posts, v.post_id) LIMIT 1;
  IF FOUND THEN
    IF EXISTS (SELECT 1 FROM app.operations AS o JOIN app.post_variants AS v
        ON v.workspace_id = o.workspace_id AND v.id = o.variant_id
        WHERE v.workspace_id = p_ws AND v.post_id = blocked
          AND o.state IN ('unknown_external_state', 'unverified', 'superseded_after_unknown_outcome')) THEN
      RAISE EXCEPTION 'post: post_unknown_state' USING ERRCODE = 'SH409', DETAIL = blocked::text;
    END IF;
    RAISE EXCEPTION 'post: post_in_flight' USING ERRCODE = 'SH409', DETAIL = blocked::text;
  END IF;
  SELECT coalesce(array_agg(x.n ORDER BY x.n), '{}') INTO moving
    FROM generate_subscripts(posts, 1) AS x (n) WHERE targets[x.n] <> held[x.n];
  FOREACH i IN ARRAY moving LOOP
    target := targets[i];
    IF target <= clock_timestamp() THEN
      RAISE EXCEPTION 'queue: slot_passed' USING ERRCODE = 'SH422', DETAIL = posts[i]::text;
    END IF;

    IF target <> ALL (held) AND NOT EXISTS (SELECT 1 FROM app.queue_slots AS s,
        LATERAL (SELECT app.local_at(target, zone)::date - back AS day FROM generate_series(0, 1) AS back) AS d
        WHERE s.workspace_id = p_ws AND s.queue_id = p_queue AND extract(isodow FROM d.day) = s.weekday
          AND ((d.day + s.local_time) AT TIME ZONE zone = target
            OR d.day + s.local_time = app.local_at(target, zone))) THEN
      RAISE EXCEPTION 'queue: not_a_slot' USING ERRCODE = 'SH422', DETAIL = posts[i]::text;
    END IF;
    IF EXISTS (SELECT 1 FROM app.queue_slot_claims AS c WHERE c.workspace_id = p_ws AND c.queue_id = p_queue
        AND c.slot_at = target AND c.post_id <> ALL (posts)) THEN
      RAISE EXCEPTION 'queue: slot_taken' USING ERRCODE = 'SH409', DETAIL = posts[i]::text;
    END IF;
  END LOOP;
  SELECT count(*) INTO covered FROM unnest(moving) AS x (n)
    WHERE app.post_needs_approval(p_ws, posts[x.n]) OR app.post_move_holds(p_ws, posts[x.n]);
  DELETE FROM app.queue_slot_claims AS c
    WHERE c.workspace_id = p_ws AND c.post_id IN (SELECT posts[x.n] FROM unnest(moving) AS x (n));
  FOREACH i IN ARRAY moving LOOP
    one := posts[i];
    target := targets[i];
    SELECT coalesce(array_agg(v.id ORDER BY v.id), '{}') INTO moved FROM app.post_variants AS v
      WHERE v.workspace_id = p_ws AND v.post_id = one AND v.due_at = held[i]
        AND v.schedule_state IN ('scheduled', 'needs_approval');
    PERFORM app.reschedule_target(p_ws, x.id, jsonb_build_object('local_due', app.local_at(target, zone),
      'due_tz', zone, 'due_at', target), false) FROM unnest(moved) AS x (id);
    PERFORM app.approval_ask_for_move(p_ws, one, moved);
    made := app.approval_resubmit(p_ws, one, locked, moved, 'rescheduled');
    UPDATE app.posts AS p SET queue_id = p_queue, queue_slot_at = target
      WHERE p.workspace_id = p_ws AND p.id = one;
    INSERT INTO app.queue_slot_claims (workspace_id, queue_id, slot_at, post_id)
      VALUES (p_ws, p_queue, target, one);
    post_id := one;
    slot_at := target;
    outcome := CASE WHEN made IS NULL THEN 'scheduled' ELSE 'needs_approval' END;
    request_id := made;
    RETURN NEXT;
  END LOOP;


  IF covered > 0 AND p_confirm IS NOT TRUE THEN
    RAISE EXCEPTION 'post: approval_reset_needs_confirm' USING ERRCODE = 'SH409', DETAIL = covered::text;
  END IF;
  IF cardinality(moving) > 0 THEN
    UPDATE app.queues AS q SET version = q.version + 1, updated_at = clock_timestamp()
      WHERE q.workspace_id = p_ws AND q.id = p_queue;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

CREATE TRIGGER post_variant_local_time BEFORE INSERT OR UPDATE OF local_due, due_at ON app.post_variants
  FOR EACH ROW EXECUTE FUNCTION app.post_variant_local_time();

RESET ROLE;
