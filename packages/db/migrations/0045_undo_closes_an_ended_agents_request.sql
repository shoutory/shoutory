-- Taking an approval back opens the request again, also one whose agent's key or app grant had ended meanwhile: the
-- post then waited for approval with no one able to act for that agent. The undo now closes such a request as the
-- ending itself closes an open one. It does so last, over rows the undo already holds.

SET LOCAL check_function_bodies = false;

SET ROLE shoutory_definer;

CREATE OR REPLACE FUNCTION app.approval_undo(p_ws uuid, p_request uuid, p_kind text, p_decider uuid, p_grant uuid) RETURNS TABLE(undone_step integer, undone_post uuid, undone_identity uuid)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  asked uuid;
  req record;
  mine record;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  -- Asking about the budget below takes every open request of the post, so all of them are taken before this one.
  SELECT x.post_id INTO asked FROM app.approval_requests AS x WHERE x.workspace_id = p_ws AND x.id = p_request;
  PERFORM app.approval_lock_open(p_ws, asked);
  SELECT x.* INTO req FROM app.approval_requests AS x WHERE x.workspace_id = p_ws AND x.id = p_request FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'approval: refused' USING ERRCODE = '42501';
  END IF;
  SELECT d.step_no, d.created_at, d.claimed_identity_id INTO mine FROM app.approval_decisions AS d
    WHERE d.workspace_id = p_ws AND d.request_id = p_request AND d.cycle = req.cycle
      -- A solo Owner's decision over a budget is that member's own.
      AND (d.decider_kind = p_kind OR (p_kind = 'member' AND d.decider_kind = 'owner_budget_override'))
      AND d.decider_id = p_decider AND d.decision = 'approve' AND (p_grant IS NULL OR d.portal_grant_id = p_grant)
    ORDER BY d.created_at DESC, d.id DESC LIMIT 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'approval: not_decider' USING ERRCODE = 'SH403';
  ELSIF req.state NOT IN ('open', 'approved') THEN
    RAISE EXCEPTION 'approval: request_not_open' USING ERRCODE = 'SH409';
  ELSIF clock_timestamp() > app.approval_undo_until(mine.created_at) THEN
    RAISE EXCEPTION 'approval: undo_window_closed' USING ERRCODE = 'SH409';
  END IF;
  PERFORM 1 FROM app.posts AS p WHERE p.workspace_id = p_ws AND p.id = req.post_id FOR NO KEY UPDATE;
  -- A new request is inserted only by a caller holding this post lock, so after it the answer cannot change.
  -- A budget approval is also overtaken once the approval policy has asked in its turn, however that ended.
  IF EXISTS (SELECT 1 FROM app.approval_requests AS n WHERE n.workspace_id = p_ws AND n.post_id = req.post_id
      AND (n.kind = req.kind OR (req.kind = 'budget' AND n.kind = 'publish'))
      AND (n.created_at, n.id) > (req.created_at, req.id)) THEN
    RAISE EXCEPTION 'approval: request_replaced' USING ERRCODE = 'SH409';
  END IF;
  PERFORM 1 FROM app.post_variants AS v WHERE v.workspace_id = p_ws
    AND v.id IN (SELECT k::uuid FROM jsonb_object_keys(req.variant_fingerprints) AS k) ORDER BY v.id FOR NO KEY UPDATE;
  -- A slot claim ranks before the counters, and asking about the budget below may release it.
  PERFORM 1 FROM app.queue_slot_claims AS c WHERE c.workspace_id = p_ws AND c.post_id = req.post_id FOR UPDATE;
  PERFORM 1 FROM app.approval_grants AS g WHERE g.workspace_id = p_ws AND g.request_id = p_request ORDER BY g.id
    FOR UPDATE;
  -- A channel can also be published without a grant being used, as when it is said to have gone out after a restore.
  -- A request to edit or delete names published channels by its nature.
  IF EXISTS (SELECT 1 FROM app.approval_grants AS g WHERE g.workspace_id = p_ws AND g.request_id = p_request
      AND g.consumed_at IS NOT NULL)
    OR (req.kind IN ('publish', 'budget') AND EXISTS (SELECT 1 FROM app.post_variants AS v
      WHERE v.workspace_id = p_ws AND v.post_id = req.post_id AND req.variant_fingerprints ? v.id::text
        AND v.published_at IS NOT NULL)) THEN
    RAISE EXCEPTION 'approval: grant_consumed' USING ERRCODE = 'SH409';
  END IF;
  INSERT INTO app.approval_decisions (workspace_id, request_id, step_no, decider_kind, decider_id, decision, cycle,
      claimed_identity_id, portal_grant_id, acted_for)
    VALUES (p_ws, p_request, mine.step_no, p_kind, p_decider, 'undone', req.cycle, mine.claimed_identity_id, p_grant,
      CASE WHEN p_kind = 'agent' THEN app.acting_user(p_decider) END);
  UPDATE app.approval_grants AS g SET revoked_at = clock_timestamp(), revoke_reason = 'decision_undone'
    WHERE g.workspace_id = p_ws AND g.request_id = p_request AND g.consumed_at IS NULL AND g.revoked_at IS NULL;
  -- The units the approval gave go back.
  IF req.kind = 'budget' THEN
    PERFORM app.agent_units_sync(p_ws, req.post_id, '{}', ARRAY(SELECT o.policy_id
      FROM app.agent_channel_owners(p_ws, req.post_id) AS o WHERE req.variant_fingerprints ? o.variant_id::text));
  END IF;
  -- A budget request takes back agents' channels only: one a person holds by now stays as it is.
  IF req.kind IN ('publish', 'budget') THEN
    UPDATE app.post_variants AS v SET schedule_state = 'needs_approval', updated_at = clock_timestamp()
      WHERE v.workspace_id = p_ws AND v.schedule_state = 'scheduled'
        AND v.id IN (SELECT k::uuid FROM jsonb_object_keys(req.variant_fingerprints) AS k)
        AND (req.kind = 'publish' OR v.id IN (SELECT o.variant_id
          FROM app.agent_channel_owners(p_ws, req.post_id) AS o));
    IF FOUND THEN
      UPDATE app.posts AS p SET status = 'in_review', updated_at = clock_timestamp()
        WHERE p.workspace_id = p_ws AND p.id = req.post_id AND p.status = 'scheduled';
    END IF;
  END IF;
  UPDATE app.approval_requests AS x SET state = 'open', current_step = 1, cycle = req.cycle + 1,
      updated_at = clock_timestamp() WHERE x.workspace_id = p_ws AND x.id = p_request;
  PERFORM app.approval_scope_rows(p_ws, req.post_id, req.version_id,
    (SELECT e FROM jsonb_array_elements(req.step_plan) AS e WHERE (e ->> 'step_no')::integer = 1));
  INSERT INTO app.outbox (workspace_id, type, payload)
    VALUES (p_ws, 'approval.undone', jsonb_build_object('request_id', p_request, 'post_id', req.post_id,
      'step_no', mine.step_no));
  -- The reopened request stays only if it still shows what waits; else another takes its place.
  IF req.kind = 'budget' THEN
    PERFORM app.agent_budget_ask(p_ws, req.post_id);
  END IF;
  -- The agent's key or grant may have ended since the approval: no request of an ended agent stays open.
  PERFORM app.agent_close_open_requests(ARRAY[p_ws], NULL);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN QUERY SELECT mine.step_no, req.post_id, mine.claimed_identity_id;
END
$$;

RESET ROLE;
