-- An edit after an approval makes a newer request for the same post, and the approved request stays approved. That old
-- request can no longer be decided: the undo refuses it as replaced, and both views show it without an undo (the
-- portal view also marks it replaced, so the page says the review was reset).
SET ROLE shoutory_definer;

CREATE OR REPLACE FUNCTION app.approval_undo(p_ws uuid, p_request uuid, p_kind text, p_decider uuid, p_grant uuid)
RETURNS TABLE (undone_step integer, undone_post uuid, undone_identity uuid)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  req record;
  mine record;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  PERFORM 1 FROM app.approval_policies AS x WHERE x.workspace_id = p_ws AND x.active FOR SHARE;
  SELECT x.* INTO req FROM app.approval_requests AS x WHERE x.workspace_id = p_ws AND x.id = p_request FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'approval: refused' USING ERRCODE = '42501';
  END IF;
  SELECT d.step_no, d.created_at, d.claimed_identity_id INTO mine FROM app.approval_decisions AS d
    WHERE d.workspace_id = p_ws AND d.request_id = p_request AND d.cycle = req.cycle AND d.decider_kind = p_kind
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
  IF EXISTS (SELECT 1 FROM app.approval_requests AS n WHERE n.workspace_id = p_ws AND n.post_id = req.post_id
      AND n.kind = req.kind AND (n.created_at, n.id) > (req.created_at, req.id)) THEN
    RAISE EXCEPTION 'approval: request_replaced' USING ERRCODE = 'SH409';
  END IF;
  PERFORM 1 FROM app.post_variants AS v WHERE v.workspace_id = p_ws
    AND v.id IN (SELECT k::uuid FROM jsonb_object_keys(req.variant_fingerprints) AS k) ORDER BY v.id FOR NO KEY UPDATE;
  PERFORM 1 FROM app.approval_grants AS g WHERE g.workspace_id = p_ws AND g.request_id = p_request ORDER BY g.id
    FOR UPDATE;
  IF EXISTS (SELECT 1 FROM app.approval_grants AS g WHERE g.workspace_id = p_ws AND g.request_id = p_request
      AND g.consumed_at IS NOT NULL) THEN
    RAISE EXCEPTION 'approval: grant_consumed' USING ERRCODE = 'SH409';
  END IF;
  INSERT INTO app.approval_decisions (workspace_id, request_id, step_no, decider_kind, decider_id, decision, cycle,
      claimed_identity_id, portal_grant_id)
    VALUES (p_ws, p_request, mine.step_no, p_kind, p_decider, 'undone', req.cycle, mine.claimed_identity_id, p_grant);
  UPDATE app.approval_grants AS g SET revoked_at = clock_timestamp(), revoke_reason = 'decision_undone'
    WHERE g.workspace_id = p_ws AND g.request_id = p_request AND g.consumed_at IS NULL AND g.revoked_at IS NULL;
  IF req.kind = 'publish' THEN
    UPDATE app.post_variants AS v SET schedule_state = 'needs_approval', updated_at = clock_timestamp()
      WHERE v.workspace_id = p_ws AND v.schedule_state = 'scheduled'
        AND v.id IN (SELECT k::uuid FROM jsonb_object_keys(req.variant_fingerprints) AS k);
    UPDATE app.posts AS p SET status = 'in_review', updated_at = clock_timestamp()
      WHERE p.workspace_id = p_ws AND p.id = req.post_id AND p.status = 'scheduled';
  END IF;
  UPDATE app.approval_requests AS x SET state = 'open', current_step = 1, cycle = req.cycle + 1,
      updated_at = clock_timestamp() WHERE x.workspace_id = p_ws AND x.id = p_request;
  PERFORM app.approval_scope_rows(p_ws, req.post_id, req.version_id,
    (SELECT e FROM jsonb_array_elements(req.step_plan) AS e WHERE (e ->> 'step_no')::integer = 1));
  INSERT INTO app.outbox (workspace_id, type, payload)
    VALUES (p_ws, 'approval.undone', jsonb_build_object('request_id', p_request, 'post_id', req.post_id,
      'step_no', mine.step_no));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN QUERY SELECT mine.step_no, req.post_id, mine.claimed_identity_id;
END
$$;

CREATE OR REPLACE FUNCTION app.portal_review_view(p_ws uuid, p_request uuid)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  mine constant uuid := app.portal_grant_id();
  contact uuid;
  req record;
  step jsonb;
  is_stale boolean;
  in_step boolean;
  decided boolean;
  followed boolean;
  reason text;
  approved_at timestamptz;
  undo timestamptz;
  vno integer;
  snap jsonb;
  targets jsonb;
  channel_facts jsonb;
  mine_decisions jsonb;
  due timestamptz;
BEGIN
  PERFORM set_config('app.job_purpose', 'portal_session', true);
  contact := app.portal_lock_grant(p_ws);
  IF p_request IS NULL THEN
    RAISE EXCEPTION 'portal: invalid request' USING ERRCODE = '22023';
  END IF;
  SELECT x.* INTO req FROM app.approval_requests AS x WHERE x.workspace_id = p_ws AND x.id = p_request;
  IF NOT FOUND OR NOT EXISTS (SELECT 1 FROM app.client_review_items AS i
      WHERE i.workspace_id = p_ws AND i.grant_id = mine AND i.post_id = req.post_id
        AND i.version_id = req.version_id AND i.revoked_at IS NULL AND i.expires_at > clock_timestamp()) THEN
    RAISE EXCEPTION 'portal: refused' USING ERRCODE = '42501';
  END IF;
  SELECT f.version_no, f.snapshot INTO vno, snap FROM app.post_versions AS f
    WHERE f.workspace_id = p_ws AND f.id = req.version_id;
  is_stale := req.state = 'open'
    AND app.approval_is_stale(p_ws, req.kind, req.version_id, req.variant_fingerprints);
  followed := EXISTS (SELECT 1 FROM app.approval_requests AS n WHERE n.workspace_id = p_ws AND n.post_id = req.post_id
    AND n.kind = req.kind AND (n.created_at, n.id) > (req.created_at, req.id));
  SELECT e INTO step FROM jsonb_array_elements(req.step_plan) AS e WHERE (e ->> 'step_no')::integer = req.current_step;
  in_step := step ->> 'kind' = 'portal' AND step -> 'contacts' @> to_jsonb(contact::text);
  decided := EXISTS (SELECT 1 FROM app.approval_decisions AS d WHERE d.workspace_id = p_ws AND d.request_id = req.id
    AND d.step_no = req.current_step AND d.cycle = req.cycle AND d.decider_kind = 'portal' AND d.decider_id = contact
    AND d.decision IN ('approve', 'request_changes'));
  reason := CASE
    WHEN req.state IN ('approved', 'changes_requested') THEN 'already_decided'
    WHEN req.state <> 'open' THEN 'request_not_open'
    WHEN NOT in_step THEN 'not_in_step'
    WHEN NOT (contact = ANY (app.approval_step_candidates(p_ws, step))) THEN 'role_lost'
    WHEN decided THEN 'already_decided'
    WHEN is_stale THEN 'stale'
  END;
  SELECT d.created_at INTO approved_at FROM app.approval_decisions AS d WHERE d.workspace_id = p_ws
    AND d.request_id = req.id AND d.cycle = req.cycle AND d.decider_kind = 'portal' AND d.decider_id = contact
    AND d.portal_grant_id = mine AND d.decision = 'approve' ORDER BY d.created_at DESC, d.id DESC LIMIT 1;
  IF req.state IN ('open', 'approved') AND approved_at IS NOT NULL AND NOT followed
     AND clock_timestamp() <= app.approval_undo_until(approved_at)
     AND NOT EXISTS (SELECT 1 FROM app.approval_grants AS g WHERE g.workspace_id = p_ws AND g.request_id = req.id
       AND g.consumed_at IS NOT NULL) THEN
    undo := app.approval_undo_until(approved_at);
  END IF;
  SELECT coalesce(jsonb_agg(jsonb_build_object('decision', d.decision, 'comment', d.comment,
      'decided_at', d.created_at, 'claimed_name', i.claimed_name) ORDER BY d.created_at, d.id), '[]'::jsonb)
    INTO mine_decisions FROM app.approval_decisions AS d
    LEFT JOIN app.portal_contact_identities AS i ON i.workspace_id = d.workspace_id AND i.id = d.claimed_identity_id
    WHERE d.workspace_id = p_ws AND d.request_id = req.id AND d.cycle = req.cycle AND d.portal_grant_id = mine
      AND d.decision IN ('approve', 'request_changes');
  SELECT coalesce(jsonb_agg(jsonb_build_object('variant_id', v.id, 'channel_id', v.channel_id, 'locale', v.locale,
      'post_type', v.post_type, 'local_due', to_char(v.local_due, 'YYYY-MM-DD"T"HH24:MI:SS'), 'due_tz', v.due_tz,
      'due_at', v.due_at) ORDER BY v.id), '[]'::jsonb), min(v.due_at)
    INTO targets, due FROM app.post_variants AS v
    WHERE v.workspace_id = p_ws AND v.id IN (SELECT k::uuid FROM jsonb_object_keys(req.variant_fingerprints) AS k);
  SELECT coalesce(jsonb_object_agg(c.id::text, jsonb_build_object('display_name', c.display_name,
      'handle', c.handle)), '{}'::jsonb) INTO channel_facts FROM app.channels AS c
    WHERE c.workspace_id = p_ws AND c.id IN (SELECT (t ->> 'channel_id')::uuid FROM jsonb_array_elements(targets) AS t);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN jsonb_build_object(
    'request_id', req.id, 'post_id', req.post_id, 'version_id', req.version_id, 'version_no', vno,
    'kind', req.kind, 'state', req.state, 'closed_reason', req.closed_reason, 'current_step', req.current_step,
    'cycle', req.cycle, 'stale', is_stale,
    'replaced', (req.state = 'withdrawn' AND req.closed_reason = 'superseded_by_new_version') OR followed,
    'can_decide', reason IS NULL, 'decide_reason', reason, 'undo_until', undo, 'decisions', mine_decisions,
    'due_at', due, 'targets', targets, 'channels', channel_facts, 'snapshot', snap);
END
$$;

CREATE OR REPLACE FUNCTION app.approval_request_view(p_ws uuid, p_request uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'app', 'pg_temp'
AS $function$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  req record;
  author uuid;
  editor uuid;
  step jsonb;
  is_stale boolean;
  in_step boolean;
  decided boolean;
  followed boolean;
  reason text;
  my_role text;
  mine timestamptz;
  undo timestamptz;
  successor uuid;
  steps jsonb;
  decisions jsonb;
  targets jsonb;
  vno integer;
  may_override boolean;
  may_resolve boolean;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL OR NOT (p_ws = ANY (app.ws_ids())) THEN
    RAISE EXCEPTION 'approval: refused' USING ERRCODE = '42501';
  END IF;
  SELECT x.* INTO req FROM app.approval_requests AS x WHERE x.workspace_id = p_ws AND x.id = p_request;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'approval: refused' USING ERRCODE = '42501';
  END IF;
  SELECT p.author_id INTO author FROM app.posts AS p WHERE p.workspace_id = p_ws AND p.id = req.post_id;
  SELECT f.created_by, f.version_no INTO editor, vno FROM app.post_versions AS f
    WHERE f.workspace_id = p_ws AND f.id = req.version_id;
  SELECT ro.key INTO my_role FROM app.workspace_members AS wm JOIN app.roles AS ro ON ro.id = wm.role_id
    WHERE wm.workspace_id = p_ws AND wm.user_id = caller AND wm.status = 'active';
  may_resolve := app.has_permission(p_ws, caller, 'publish.resolve');
  is_stale := req.state = 'open'
    AND app.approval_is_stale(p_ws, req.kind, req.version_id, req.variant_fingerprints);
  followed := EXISTS (SELECT 1 FROM app.approval_requests AS n WHERE n.workspace_id = p_ws AND n.post_id = req.post_id
    AND n.kind = req.kind AND (n.created_at, n.id) > (req.created_at, req.id));

  SELECT e INTO step FROM jsonb_array_elements(req.step_plan) AS e WHERE (e ->> 'step_no')::integer = req.current_step;
  in_step := CASE WHEN step ->> 'kind' = 'members' THEN step -> 'approvers' @> to_jsonb(caller::text)
    ELSE my_role IS NOT DISTINCT FROM step ->> 'role_key' END;
  decided := EXISTS (SELECT 1 FROM app.approval_decisions AS d WHERE d.workspace_id = p_ws AND d.request_id = req.id
    AND d.step_no = req.current_step AND d.cycle = req.cycle AND d.decider_kind = 'member' AND d.decider_id = caller
    AND d.decision IN ('approve', 'request_changes', 'reject'));
  reason := CASE
    WHEN req.state IN ('approved', 'changes_requested') THEN 'already_decided'
    WHEN req.state <> 'open' THEN 'request_not_open'
    WHEN caller IS NOT DISTINCT FROM author OR caller IS NOT DISTINCT FROM editor THEN 'own_post'
    WHEN NOT in_step THEN 'not_in_step'
    WHEN NOT (caller = ANY (app.approval_step_candidates(p_ws, step))) THEN 'role_lost'
    WHEN decided THEN 'already_decided'
    WHEN is_stale THEN 'stale'
  END;

  SELECT d.created_at INTO mine FROM app.approval_decisions AS d WHERE d.workspace_id = p_ws AND d.request_id = req.id
    AND d.cycle = req.cycle AND d.decider_kind = 'member' AND d.decider_id = caller AND d.decision = 'approve'
    ORDER BY d.created_at DESC, d.id DESC LIMIT 1;
  IF req.state IN ('open', 'approved') AND mine IS NOT NULL AND NOT followed
     AND clock_timestamp() <= app.approval_undo_until(mine)
     AND NOT EXISTS (SELECT 1 FROM app.approval_grants AS g WHERE g.workspace_id = p_ws AND g.request_id = req.id
       AND g.consumed_at IS NOT NULL) THEN
    undo := app.approval_undo_until(mine);
  END IF;

  IF req.state = 'withdrawn' AND req.closed_reason = 'superseded_by_new_version' THEN
    SELECT n.id INTO successor FROM app.approval_requests AS n WHERE n.workspace_id = p_ws AND n.post_id = req.post_id
      AND n.kind = req.kind AND n.state = 'open' AND n.id <> req.id ORDER BY n.created_at DESC, n.id DESC LIMIT 1;
  END IF;

  SELECT coalesce(jsonb_agg(jsonb_build_object(
      'step_no', (e.value ->> 'step_no')::integer, 'kind', e.value ->> 'kind', 'role_key', e.value ->> 'role_key',
      'role_label', (SELECT ro.name FROM app.roles AS ro
        WHERE ro.id = (SELECT w.id FROM app.role_by_key(p_ws, e.value ->> 'role_key') AS w)),
      'min_approvals', (e.value ->> 'min_approvals')::integer,
      'approvals', (SELECT count(*) FROM app.approval_decisions AS d WHERE d.workspace_id = p_ws AND d.request_id = req.id
        AND d.step_no = (e.value ->> 'step_no')::integer AND d.cycle = req.cycle AND d.decision = 'approve'),
      'approvers', coalesce((SELECT jsonb_agg(jsonb_build_object(
          'name', CASE WHEN m.status = 'active' THEN u.name END,
          'former_member', m.user_id IS NULL OR m.status <> 'active') ORDER BY a.ord)
        FROM jsonb_array_elements_text(e.value -> 'approvers') WITH ORDINALITY AS a (id, ord)
        LEFT JOIN app.workspace_members AS m ON m.workspace_id = p_ws AND m.user_id = a.id::uuid
        LEFT JOIN auth."user" AS u ON u.id = m.user_id), '[]'::jsonb)) ORDER BY (e.value ->> 'step_no')::integer), '[]'::jsonb)
    INTO steps FROM jsonb_array_elements(req.step_plan) AS e;

  SELECT coalesce(jsonb_agg(jsonb_build_object('step_no', d.step_no, 'decision', d.decision, 'comment', d.comment,
      'decided_at', d.created_at, 'name', CASE WHEN m.status = 'active' THEN u.name END,
      'former_member', m.user_id IS NULL OR m.status <> 'active') ORDER BY d.created_at, d.id), '[]'::jsonb)
    INTO decisions FROM app.approval_decisions AS d
    LEFT JOIN app.workspace_members AS m ON m.workspace_id = p_ws AND m.user_id = d.decider_id AND d.decider_kind = 'member'
    LEFT JOIN auth."user" AS u ON u.id = m.user_id
    WHERE d.workspace_id = p_ws AND d.request_id = req.id AND d.cycle = req.cycle AND d.decision <> 'undone';

  SELECT coalesce(jsonb_agg(jsonb_build_object('variant_id', v.id, 'channel_id', v.channel_id, 'locale', v.locale,
      'post_type', v.post_type, 'local_due', to_char(v.local_due, 'YYYY-MM-DD"T"HH24:MI:SS'), 'due_tz', v.due_tz,
      'due_at', v.due_at) ORDER BY v.id), '[]'::jsonb)
    INTO targets FROM app.post_variants AS v
    WHERE v.workspace_id = p_ws AND v.id IN (SELECT k::uuid FROM jsonb_object_keys(req.variant_fingerprints) AS k);

  may_override := req.state = 'open' AND my_role = 'owner' AND EXISTS (SELECT 1 FROM app.approval_policies AS y
    WHERE y.workspace_id = p_ws AND y.active AND y.allow_owner_override);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN jsonb_build_object(
    'request_id', req.id, 'post_id', req.post_id, 'kind', req.kind, 'state', req.state,
    'closed_reason', req.closed_reason, 'version_id', req.version_id, 'version_no', vno,
    'current_step', req.current_step, 'cycle', req.cycle, 'created_at', req.created_at,
    'stale', is_stale, 'successor_request_id', successor, 'steps', steps, 'decisions', decisions, 'targets', targets,
    'can_decide', reason IS NULL, 'decide_reason', reason, 'undo_until', undo,
    'can_withdraw', req.state IN ('open', 'changes_requested')
      AND (caller IS NOT DISTINCT FROM req.requested_by OR may_resolve),
    'can_override', may_override);
END
$function$;

REVOKE ALL ON FUNCTION app.approval_undo(uuid, uuid, text, uuid, uuid), app.portal_review_view(uuid, uuid),
  app.approval_request_view(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.portal_review_view(uuid, uuid), app.approval_request_view(uuid, uuid)
  TO shoutory_app;
RESET ROLE;
