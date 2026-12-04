-- What a member reads about approval requests: the inbox, one request with its names and the actions the caller may
-- take, and the reviewers a covered post names. They run under the purpose of the decision helpers, so one set of
-- row-security grants covers them, and they read through the same eligibility and fingerprint helpers the decision
-- uses, so a screen never copies a step rule. No answer holds an address or a user id.

SET ROLE shoutory_definer;

-- A request is stale when a target left the schedule step of a publish request or no longer has the fingerprint its
-- approver saw. The same test as the decision's, so the buttons and the decision agree.
CREATE FUNCTION app.approval_is_stale(p_ws uuid, p_kind text, p_version uuid, p_fingerprints jsonb)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  stale boolean;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  SELECT EXISTS (SELECT 1 FROM jsonb_each_text(p_fingerprints) AS f
      LEFT JOIN app.post_variants AS v ON v.workspace_id = p_ws AND v.id = f.key::uuid
      WHERE v.id IS NULL OR (p_kind = 'publish' AND v.schedule_state <> 'needs_approval')
        OR app.approval_fingerprint_for(p_ws, f.key::uuid, p_kind,
          CASE WHEN p_kind = 'edit' THEN p_version END) IS DISTINCT FROM f.value) INTO stale;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN stale;
END
$$;

-- The open requests whose current step the caller may decide now: not their own post, not decided by them in this
-- cycle. A stale request stays in the list with its flag. Sorted by the earliest due time of its targets, then id;
-- `p_after` is the last row's {due_at, id}.
CREATE FUNCTION app.approval_inbox(p_ws uuid, p_after jsonb, p_limit integer)
RETURNS TABLE (request_id uuid, post_id uuid, kind text, version_id uuid, version_no integer, current_step integer,
  step_count integer, due_at timestamptz, stale boolean, created_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  after_due constant timestamptz := (p_after ->> 'due_at')::timestamptz;
  after_id constant uuid := (p_after ->> 'id')::uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL OR NOT (p_ws = ANY (app.ws_ids())) THEN
    RAISE EXCEPTION 'approval: refused' USING ERRCODE = '42501';
  END IF;
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'approval: refused' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
    SELECT s.id, s.post_id, s.kind, s.version_id, s.version_no, s.current_step, jsonb_array_length(s.step_plan),
        s.due, app.approval_is_stale(p_ws, s.kind, s.version_id, s.variant_fingerprints), s.created_at
      FROM (
        SELECT x.*, own.version_no, (SELECT coalesce(min(v.due_at), 'infinity'::timestamptz) FROM app.post_variants AS v
            WHERE v.workspace_id = p_ws AND v.id IN (SELECT k::uuid FROM jsonb_object_keys(x.variant_fingerprints) AS k)) AS due
          FROM app.approval_requests AS x
          JOIN app.posts AS p ON p.workspace_id = x.workspace_id AND p.id = x.post_id
          JOIN app.post_versions AS own ON own.workspace_id = x.workspace_id AND own.id = x.version_id
          WHERE x.workspace_id = p_ws AND x.state = 'open'
            AND p.author_id IS DISTINCT FROM caller AND own.created_by IS DISTINCT FROM caller
            AND caller = ANY (app.approval_step_candidates(p_ws, (SELECT e FROM jsonb_array_elements(x.step_plan) AS e
              WHERE (e ->> 'step_no')::integer = x.current_step)))
            AND NOT EXISTS (SELECT 1 FROM app.approval_decisions AS d WHERE d.workspace_id = p_ws
              AND d.request_id = x.id AND d.step_no = x.current_step AND d.cycle = x.cycle
              AND d.decider_kind = 'member' AND d.decider_id = caller
              AND d.decision IN ('approve', 'request_changes', 'reject'))
      ) AS s
      WHERE after_id IS NULL OR (s.due, s.id) > (after_due, after_id)
      ORDER BY s.due, s.id
      LIMIT p_limit;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- One request for a screen: the steps with member names (a member who left shows as a former member, with no name),
-- the decisions of the current cycle, the targets, the status of the fingerprints, the successor of a request that a
-- newer one replaced, and what the caller may do. It never returns an address or a user id.
CREATE FUNCTION app.approval_request_view(p_ws uuid, p_request uuid)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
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
    WHERE wm.workspace_id = p_ws AND wm.user_id = caller AND wm.status = 'active' AND ro.workspace_id IS NULL;
  is_stale := req.state = 'open'
    AND app.approval_is_stale(p_ws, req.kind, req.version_id, req.variant_fingerprints);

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
  IF req.state IN ('open', 'approved') AND mine IS NOT NULL AND clock_timestamp() < mine + interval '10 minutes'
     AND NOT EXISTS (SELECT 1 FROM app.approval_grants AS g WHERE g.workspace_id = p_ws AND g.request_id = req.id
       AND g.consumed_at IS NOT NULL) THEN
    undo := mine + interval '10 minutes';
  END IF;

  IF req.state = 'withdrawn' AND req.closed_reason = 'superseded_by_new_version' THEN
    SELECT n.id INTO successor FROM app.approval_requests AS n WHERE n.workspace_id = p_ws AND n.post_id = req.post_id
      AND n.kind = req.kind AND n.state = 'open' AND n.id <> req.id ORDER BY n.created_at DESC, n.id DESC LIMIT 1;
  END IF;

  SELECT coalesce(jsonb_agg(jsonb_build_object(
      'step_no', (e.value ->> 'step_no')::integer, 'kind', e.value ->> 'kind', 'role_key', e.value ->> 'role_key',
      'role_label', (SELECT ro.name FROM app.roles AS ro WHERE ro.workspace_id IS NULL AND ro.key = e.value ->> 'role_key'),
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
      AND (caller IS NOT DISTINCT FROM req.requested_by OR my_role IN ('owner', 'admin')),
    'can_override', may_override);
END
$$;

-- The steps of the workspace's active policy for the composer: a role step names its role, a members step names
-- the active members listed in it. No address and no id.
CREATE FUNCTION app.approval_reviewers(p_ws uuid)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  listed jsonb;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  IF app.principal_kind() IS DISTINCT FROM 'user' OR app.principal_id() IS NULL OR NOT (p_ws = ANY (app.ws_ids())) THEN
    RAISE EXCEPTION 'approval: refused' USING ERRCODE = '42501';
  END IF;
  SELECT jsonb_agg(jsonb_build_object('step_no', s.step_no, 'kind', s.kind, 'min_approvals', s.min_approvals,
      'role_label', (SELECT ro.name FROM app.roles AS ro WHERE ro.workspace_id IS NULL AND ro.key = s.role_key),
      'names', coalesce((SELECT jsonb_agg(u.name ORDER BY u.name, m.user_id) FROM app.approval_step_approvers AS a
        JOIN app.workspace_members AS m ON m.workspace_id = p_ws AND m.user_id = a.user_id AND m.status = 'active'
        JOIN auth."user" AS u ON u.id = m.user_id
        WHERE a.workspace_id = p_ws AND a.step_id = s.id), '[]'::jsonb)) ORDER BY s.step_no) INTO listed
    FROM app.approval_policy_steps AS s JOIN app.approval_policies AS p
      ON p.workspace_id = s.workspace_id AND p.id = s.policy_id AND p.active
    WHERE s.workspace_id = p_ws;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN listed;
END
$$;

REVOKE ALL ON FUNCTION app.approval_is_stale(uuid, text, uuid, jsonb), app.approval_inbox(uuid, jsonb, integer),
  app.approval_request_view(uuid, uuid), app.approval_reviewers(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.approval_inbox(uuid, jsonb, integer), app.approval_request_view(uuid, uuid),
  app.approval_reviewers(uuid) TO shoutory_app;
RESET ROLE;
