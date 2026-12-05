SET ROLE shoutory_definer;

-- A copy of approval_lock_open that also locks a request waiting for changes, because taking the post back to draft
-- ends it. The original is not changed: its other callers must keep locking open requests only.
CREATE FUNCTION app.approval_lock_held(p_ws uuid, p_post uuid)
RETURNS uuid[]
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  ids uuid[];
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  PERFORM 1 FROM app.approval_policies AS x WHERE x.workspace_id = p_ws AND x.active FOR SHARE;
  ids := ARRAY(SELECT r.id FROM app.approval_requests AS r
    WHERE r.workspace_id = p_ws AND r.post_id = p_post AND r.state IN ('open', 'changes_requested') ORDER BY r.id);
  PERFORM 1 FROM app.approval_requests AS r WHERE r.workspace_id = p_ws AND r.id = ANY (ids) ORDER BY r.id FOR UPDATE;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN ids;
END
$$;

-- Who may take targets back to draft while the post has a request: the requester of every locked request, an Owner or
-- an Admin, the rule of withdrawing. Every locked request ends with the resubmit that follows, so each is checked,
-- whether or not it holds the targets picked. A request that waits for changes ends as withdrawn here, as an open one
-- does in approval_supersede; it holds no live grant, since a grant is made only when a request is approved.
CREATE FUNCTION app.approval_unschedule_hold(p_ws uuid, p_locked uuid[])
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  may constant boolean := app.tenancy_rank(p_ws, caller) >= app.role_weight('admin');
  r record;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  FOR r IN
    SELECT x.id, x.post_id, x.requested_by, x.state FROM app.approval_requests AS x
      WHERE x.workspace_id = p_ws AND x.id = ANY (p_locked) AND x.state IN ('open', 'changes_requested')
      ORDER BY x.id
  LOOP
    IF NOT may AND caller IS DISTINCT FROM r.requested_by THEN
      RAISE EXCEPTION 'approval: not_requester' USING ERRCODE = 'SH403';
    END IF;
    IF r.state = 'changes_requested' THEN
      UPDATE app.approval_requests AS x SET state = 'withdrawn', closed_reason = 'unscheduled',
          updated_at = clock_timestamp() WHERE x.workspace_id = p_ws AND x.id = r.id;
      INSERT INTO app.outbox (workspace_id, type, payload)
        VALUES (p_ws, 'approval.withdrawn',
          jsonb_build_object('request_id', r.id, 'post_id', r.post_id, 'reason', 'unscheduled', 'actor_id', caller));
    END IF;
  END LOOP;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- The earlier body with the two calls above: the held requests are locked before the post, and the guard runs once the
-- targets are locked and known to be movable.
CREATE OR REPLACE FUNCTION app.post_unschedule(workspace_id uuid, post_id uuid, variant_ids uuid[])
RETURNS uuid[]
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  picked uuid[];
  locked uuid[];
  r record;
BEGIN
  PERFORM set_config('app.job_purpose', 'post_unschedule', true);
  PERFORM app.media_caller(post_unschedule.workspace_id, 3, false);
  locked := app.approval_lock_held(post_unschedule.workspace_id, post_unschedule.post_id);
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
    IF r.schedule_state NOT IN ('scheduled', 'needs_approval') THEN
      RAISE EXCEPTION 'post: post_in_flight' USING ERRCODE = 'SH409';
    END IF;
  END LOOP;
  PERFORM app.approval_unschedule_hold(post_unschedule.workspace_id, locked);
  PERFORM app.release_queue_slot(post_unschedule.workspace_id, post_unschedule.post_id, picked);
  UPDATE app.post_variants AS v SET schedule_state = 'draft', publish_now = false, frozen_version_id = NULL,
      local_due = NULL, due_tz = NULL, due_at = NULL, due_disambiguation = NULL, updated_at = clock_timestamp()
    WHERE v.workspace_id = post_unschedule.workspace_id AND v.id = ANY (picked);
  FOR r IN SELECT x AS id FROM unnest(picked) AS x ORDER BY x LOOP
    PERFORM app.ledger_rollup(post_unschedule.workspace_id, r.id, NULL);
  END LOOP;
  PERFORM app.approval_resubmit(post_unschedule.workspace_id, post_unschedule.post_id, locked, '{}', 'unscheduled');
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN picked;
END
$$;

REVOKE ALL ON FUNCTION app.approval_lock_held(uuid, uuid), app.approval_unschedule_hold(uuid, uuid[]),
  app.post_unschedule(uuid, uuid, uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.post_unschedule(uuid, uuid, uuid[]) TO shoutory_app;

RESET ROLE;
