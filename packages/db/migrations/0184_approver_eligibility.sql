-- Who may decide a step is a question of codes: a member whose role holds approval.decide or posts.edit, whatever the
-- role is called, and never a viewer. One function says it for the candidates, the decision, the policy save and the
-- reads, so a custom role is a candidate exactly when a built-in one with the same codes would be (the four built-in
-- keys the policy steps were limited to are gone). A step may name a custom role of the workspace that is eligible.
ALTER TABLE app.approval_policy_steps DROP CONSTRAINT approval_policy_steps_role_key_check;

SET ROLE shoutory_definer;

CREATE FUNCTION app.approval_eligible(perms text[])
RETURNS boolean
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT 'approval.decide' = ANY (perms) OR 'posts.edit' = ANY (perms)
$$;
REVOKE ALL ON FUNCTION app.approval_eligible(text[]) FROM PUBLIC;

-- Whether the workspace's active policy has a step for this role, or an open request's plan has: such a role cannot
-- be archived, and cannot lose the codes that make it eligible.
CREATE FUNCTION app.role_named_in_approvals(ws uuid, role_key text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  named boolean;
BEGIN
  PERFORM set_config('app.job_purpose', 'role_named_in_approvals', true);
  named := EXISTS (SELECT 1 FROM app.approval_policy_steps AS s
        JOIN app.approval_policies AS p ON p.workspace_id = s.workspace_id AND p.id = s.policy_id
        WHERE s.workspace_id = ws AND p.active AND s.kind = 'role' AND s.role_key = role_named_in_approvals.role_key)
    OR EXISTS (SELECT 1 FROM app.approval_requests AS x
        CROSS JOIN LATERAL jsonb_array_elements(x.step_plan) AS e
        WHERE x.workspace_id = ws AND x.state = 'open' AND e ->> 'kind' = 'role'
          AND e ->> 'role_key' = role_named_in_approvals.role_key);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN named;
END
$$;
REVOKE ALL ON FUNCTION app.role_named_in_approvals(uuid, text) FROM PUBLIC;

RESET ROLE;
CALL app.grant_purposes('approval_policy_steps', 'SELECT', ARRAY['role_named_in_approvals']);
CALL app.grant_purposes('approval_policies', 'SELECT', ARRAY['role_named_in_approvals']);
CALL app.grant_purposes('approval_requests', 'SELECT', ARRAY['role_named_in_approvals']);
SET ROLE shoutory_definer;

CREATE OR REPLACE FUNCTION app.approval_step_candidates(p_ws uuid, p_step jsonb)
 RETURNS uuid[]
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'app', 'pg_temp'
AS $function$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  found uuid[];
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  IF p_step ->> 'kind' = 'portal' THEN
    SELECT coalesce(array_agg(c.id ORDER BY c.id), '{}') INTO found
      FROM app.portal_contacts AS c
      WHERE c.workspace_id = p_ws AND c.status = 'active'
        AND c.id::text IN (SELECT jsonb_array_elements_text(p_step -> 'contacts'));
  ELSE
    SELECT coalesce(array_agg(m.user_id ORDER BY m.user_id), '{}') INTO found
      FROM app.workspace_members AS m JOIN app.roles AS r ON r.id = m.role_id
      WHERE m.workspace_id = p_ws AND m.status = 'active' AND app.approval_eligible(r.permissions)
        AND CASE p_step ->> 'kind'
          WHEN 'members' THEN m.user_id::text IN (SELECT jsonb_array_elements_text(p_step -> 'approvers'))
          ELSE r.id = (SELECT w.id FROM app.role_by_key(p_ws, p_step ->> 'role_key') AS w) END;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN found;
END
$function$;

CREATE OR REPLACE FUNCTION app.approval_decide(p_ws uuid, p_request uuid, p_kind text, p_decider uuid, p_grant uuid, p_claimed_name text, p_claimed_email text, p_decision text, p_note text, p_providers jsonb)
 RETURNS TABLE(outcome text, request_state text, decided_step integer, decided_post uuid, decided_id uuid)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'app', 'pg_temp'
AS $function$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  made constant uuid := uuidv7();
  req record;
  step jsonb;
  in_step boolean;
  identity uuid;
  result text;
  closing text;
  ended text;
  upcoming integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  PERFORM 1 FROM app.approval_policies AS x WHERE x.workspace_id = p_ws AND x.active FOR SHARE;
  SELECT x.* INTO req FROM app.approval_requests AS x WHERE x.workspace_id = p_ws AND x.id = p_request FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'approval: refused' USING ERRCODE = '42501';
  END IF;
  IF req.state IN ('approved', 'changes_requested') THEN
    RAISE EXCEPTION 'approval: already_decided' USING ERRCODE = 'SH409';
  ELSIF req.state <> 'open' THEN
    RAISE EXCEPTION 'approval: request_not_open' USING ERRCODE = 'SH409';
  END IF;
  IF p_kind = 'member' AND (p_decider IS NOT DISTINCT FROM (SELECT p.author_id FROM app.posts AS p
       WHERE p.workspace_id = p_ws AND p.id = req.post_id)
     OR p_decider IS NOT DISTINCT FROM (SELECT f.created_by FROM app.post_versions AS f
       WHERE f.workspace_id = p_ws AND f.id = req.version_id)) THEN
    RAISE EXCEPTION 'approval: self_approval_forbidden' USING ERRCODE = 'SH403';
  END IF;
  SELECT e INTO step FROM jsonb_array_elements(req.step_plan) AS e WHERE (e ->> 'step_no')::integer = req.current_step;
  in_step := CASE
    WHEN p_kind = 'portal' THEN step ->> 'kind' = 'portal' AND step -> 'contacts' @> to_jsonb(p_decider::text)
    WHEN step ->> 'kind' = 'members' THEN step -> 'approvers' @> to_jsonb(p_decider::text)
    WHEN step ->> 'kind' = 'role' THEN EXISTS (SELECT 1 FROM app.workspace_members AS m
      JOIN app.roles AS ro ON ro.id = m.role_id
      WHERE m.workspace_id = p_ws AND m.user_id = p_decider AND m.status = 'active' AND ro.id = (SELECT w.id FROM app.role_by_key(p_ws, step ->> 'role_key') AS w))
    ELSE false END;
  IF NOT in_step THEN
    RAISE EXCEPTION 'approval: not_in_step' USING ERRCODE = 'SH403';
  ELSIF NOT (p_decider = ANY (app.approval_step_candidates(p_ws, step))) THEN
    RAISE EXCEPTION 'approval: role_lost' USING ERRCODE = 'SH403';
  END IF;
  IF EXISTS (SELECT 1 FROM app.approval_decisions AS d WHERE d.workspace_id = p_ws AND d.request_id = p_request
      AND d.step_no = req.current_step AND d.cycle = req.cycle AND d.decider_kind = p_kind AND d.decider_id = p_decider
      AND d.decision IN ('approve', 'request_changes', 'reject')) THEN
    RAISE EXCEPTION 'approval: already_decided' USING ERRCODE = 'SH409';
  END IF;
  PERFORM 1 FROM app.posts AS p WHERE p.workspace_id = p_ws AND p.id = req.post_id FOR NO KEY UPDATE;
  PERFORM 1 FROM app.post_variants AS v WHERE v.workspace_id = p_ws
    AND v.id IN (SELECT k::uuid FROM jsonb_object_keys(req.variant_fingerprints) AS k) ORDER BY v.id FOR NO KEY UPDATE;
  IF EXISTS (SELECT 1 FROM jsonb_each_text(req.variant_fingerprints) AS f
      LEFT JOIN app.post_variants AS v ON v.workspace_id = p_ws AND v.id = f.key::uuid
      WHERE v.id IS NULL OR (req.kind = 'publish' AND v.schedule_state <> 'needs_approval')
        OR app.approval_fingerprint_for(p_ws, f.key::uuid, req.kind,
          CASE WHEN req.kind = 'edit' THEN req.version_id END) IS DISTINCT FROM f.value) THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN QUERY SELECT 'stale_version'::text, req.state, req.current_step, req.post_id, NULL::uuid;
    RETURN;
  END IF;
  IF p_kind = 'portal' THEN
    identity := uuidv7();
    INSERT INTO app.portal_contact_identities (id, workspace_id, portal_contact_id, claimed_name, claimed_email)
      VALUES (identity, p_ws, p_decider, p_claimed_name, p_claimed_email);
  END IF;
  INSERT INTO app.approval_decisions (id, workspace_id, request_id, step_no, decider_kind, decider_id, decision, cycle,
      comment, claimed_identity_id, portal_grant_id)
    VALUES (made, p_ws, p_request, req.current_step, p_kind, p_decider, p_decision, req.cycle, p_note, identity,
      p_grant);
  IF p_decision <> 'approve' THEN
    closing := CASE p_decision WHEN 'reject' THEN 'rejected' ELSE 'changes_requested' END;
    UPDATE app.approval_requests AS x SET state = 'changes_requested', closed_reason = closing,
        updated_at = clock_timestamp() WHERE x.workspace_id = p_ws AND x.id = p_request;
    UPDATE app.posts AS p SET status = 'changes_requested', updated_at = clock_timestamp()
      WHERE p.workspace_id = p_ws AND p.id = req.post_id AND p.status = 'in_review';
    result := closing;
  ELSIF (SELECT count(*) FROM app.approval_decisions AS d WHERE d.workspace_id = p_ws AND d.request_id = p_request
      AND d.step_no = req.current_step AND d.cycle = req.cycle AND d.decision = 'approve')
      < (step ->> 'min_approvals')::integer THEN
    result := 'recorded';
  ELSIF EXISTS (SELECT 1 FROM jsonb_array_elements(req.step_plan) AS e WHERE (e ->> 'step_no')::integer > req.current_step) THEN
    SELECT min((e ->> 'step_no')::integer) INTO upcoming FROM jsonb_array_elements(req.step_plan) AS e
      WHERE (e ->> 'step_no')::integer > req.current_step;
    UPDATE app.approval_requests AS x SET current_step = upcoming, updated_at = clock_timestamp()
      WHERE x.workspace_id = p_ws AND x.id = p_request;
    PERFORM app.approval_scope_rows(p_ws, req.post_id, req.version_id,
      (SELECT e FROM jsonb_array_elements(req.step_plan) AS e WHERE (e ->> 'step_no')::integer = upcoming));
    result := 'recorded';
  ELSE
    PERFORM app.approval_finalize(p_ws, p_request, p_providers);
    result := 'approved';
  END IF;
  INSERT INTO app.outbox (workspace_id, type, payload)
    VALUES (p_ws, 'approval.decided', jsonb_build_object('request_id', p_request, 'post_id', req.post_id,
      'decision', p_decision, 'step_no', req.current_step, 'outcome', result));
  SELECT x.state INTO ended FROM app.approval_requests AS x WHERE x.workspace_id = p_ws AND x.id = p_request;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN QUERY SELECT result, ended, req.current_step, req.post_id, made;
END
$function$;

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
  IF req.state IN ('open', 'approved') AND mine IS NOT NULL AND clock_timestamp() <= app.approval_undo_until(mine)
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

CREATE OR REPLACE FUNCTION app.approval_reviewers(p_ws uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'app', 'pg_temp'
AS $function$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  listed jsonb;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  IF app.principal_kind() IS DISTINCT FROM 'user' OR app.principal_id() IS NULL OR NOT (p_ws = ANY (app.ws_ids())) THEN
    RAISE EXCEPTION 'approval: refused' USING ERRCODE = '42501';
  END IF;
  SELECT jsonb_agg(jsonb_build_object('step_no', s.step_no, 'kind', s.kind, 'min_approvals', s.min_approvals,
      'role_label', (SELECT ro.name FROM app.roles AS ro
        WHERE ro.id = (SELECT w.id FROM app.role_by_key(p_ws, s.role_key) AS w)),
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
$function$;

CREATE OR REPLACE FUNCTION app.save_approval_policy(workspace_id uuid, expected_version integer, allow_owner_override boolean, deletes_need_approval boolean, covered_origins text[], steps jsonb)
 RETURNS TABLE(policy_id uuid, version integer, override_changed boolean)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'app', 'pg_temp'
AS $function$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  origins text[];
  held record;
  saved uuid;
  newer integer;
  changed boolean;
  step record;
  step_row uuid;
  kind text;
  role_key text;
  listed uuid[];
  contacts uuid[];
  added uuid[];
  already uuid[];
  min_needed integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_policy_save', true);
  PERFORM app.tenancy_enter('approval_policy', save_approval_policy.workspace_id, app.principal_id(), 4);
  IF save_approval_policy.allow_owner_override IS NULL OR save_approval_policy.deletes_need_approval IS NULL THEN
    RAISE EXCEPTION 'approval_policy: the switches are required' USING ERRCODE = '22023';
  END IF;
  IF save_approval_policy.covered_origins IS NOT NULL THEN
    origins := ARRAY(SELECT DISTINCT o FROM unnest(save_approval_policy.covered_origins) AS o ORDER BY o);
    IF cardinality(origins) = 0 OR NOT origins <@ ARRAY['ui', 'csv', 'rss', 'recurrence', 'evergreen']::text[] THEN
      RAISE EXCEPTION 'approval_policy: the covered origins are out of bounds' USING ERRCODE = '22023';
    END IF;
  END IF;
  IF jsonb_typeof(save_approval_policy.steps) IS DISTINCT FROM 'array'
     OR jsonb_array_length(save_approval_policy.steps) = 0 THEN
    RAISE EXCEPTION 'approval_policy: a policy has at least one step' USING ERRCODE = '22023';
  END IF;
  IF jsonb_array_length(save_approval_policy.steps) > 5 THEN
    RAISE EXCEPTION 'approval_policy: step_cap' USING ERRCODE = 'SH429';
  END IF;

  IF save_approval_policy.expected_version IS NULL THEN
    PERFORM 1 FROM app.approval_policies AS x WHERE x.workspace_id = save_approval_policy.workspace_id AND x.active;
    IF FOUND THEN
      RAISE EXCEPTION 'approval_policy: policy_exists' USING ERRCODE = 'SH409';
    END IF;
    BEGIN
      -- A policy made after an earlier one was turned off continues the workspace's version numbers, so a version
      -- read from the old policy never matches the new one.
      INSERT INTO app.approval_policies AS x (workspace_id, allow_owner_override, deletes_need_approval, covered_origins, version)
        VALUES (save_approval_policy.workspace_id, save_approval_policy.allow_owner_override,
          save_approval_policy.deletes_need_approval, origins,
          coalesce((SELECT max(o.version) FROM app.approval_policies AS o
            WHERE o.workspace_id = save_approval_policy.workspace_id), 0) + 1)
        RETURNING x.id, x.version INTO saved, newer;
    EXCEPTION WHEN unique_violation THEN
      RAISE EXCEPTION 'approval_policy: policy_exists' USING ERRCODE = 'SH409';
    END;
    changed := save_approval_policy.allow_owner_override;
  ELSE
    SELECT x.id, x.version, x.allow_owner_override INTO held FROM app.approval_policies AS x
      WHERE x.workspace_id = save_approval_policy.workspace_id AND x.active FOR UPDATE;
    IF NOT FOUND OR held.version IS DISTINCT FROM save_approval_policy.expected_version THEN
      RAISE EXCEPTION 'approval_policy: version_changed' USING ERRCODE = 'SH409';
    END IF;
    changed := held.allow_owner_override IS DISTINCT FROM save_approval_policy.allow_owner_override;
    UPDATE app.approval_policies AS x SET allow_owner_override = save_approval_policy.allow_owner_override,
        deletes_need_approval = save_approval_policy.deletes_need_approval, covered_origins = origins,
        version = x.version + 1, updated_at = clock_timestamp()
      WHERE x.workspace_id = save_approval_policy.workspace_id AND x.id = held.id
      RETURNING x.id, x.version INTO saved, newer;
  END IF;

  already := ARRAY(SELECT a.user_id FROM app.approval_step_approvers AS a
    JOIN app.approval_policy_steps AS t ON t.workspace_id = a.workspace_id AND t.id = a.step_id
    WHERE t.workspace_id = save_approval_policy.workspace_id AND t.policy_id = saved);

  FOR step IN SELECT s.ord::integer AS no, s.e AS body
      FROM jsonb_array_elements(save_approval_policy.steps) WITH ORDINALITY AS s (e, ord) LOOP
    kind := step.body ->> 'kind';
    role_key := step.body ->> 'role_key';
    IF kind IS DISTINCT FROM 'members' AND kind IS DISTINCT FROM 'role' AND kind IS DISTINCT FROM 'portal' THEN
      RAISE EXCEPTION 'approval_policy: unknown step kind' USING ERRCODE = '22023';
    END IF;
    IF step.body ->> 'min_approvals' IS NULL OR step.body ->> 'min_approvals' !~ '^[0-9]{1,2}$'
       OR (step.body ->> 'min_approvals')::integer NOT BETWEEN 1 AND 25 THEN
      RAISE EXCEPTION 'approval_policy: min_approvals is from 1 to 25' USING ERRCODE = '22023';
    END IF;
    min_needed := (step.body ->> 'min_approvals')::integer;
    listed := ARRAY[]::uuid[];
    contacts := ARRAY[]::uuid[];
    IF kind = 'role' THEN
      IF role_key IS NULL OR NOT EXISTS (SELECT 1 FROM app.role_by_key(save_approval_policy.workspace_id, role_key) AS w
          WHERE app.approval_eligible(w.permissions)) THEN
        RAISE EXCEPTION 'approval_policy: unknown role key' USING ERRCODE = '22023';
      END IF;
    ELSIF kind = 'portal' THEN
      role_key := NULL;
      IF jsonb_typeof(step.body -> 'contacts') IS DISTINCT FROM 'array' THEN
        RAISE EXCEPTION 'approval_policy: a portal step lists its contacts' USING ERRCODE = '22023';
      END IF;
      IF jsonb_array_length(step.body -> 'contacts') > 25 THEN
        RAISE EXCEPTION 'approval_policy: contact_cap' USING ERRCODE = 'SH429';
      END IF;
      contacts := ARRAY(SELECT DISTINCT (a.v)::uuid FROM jsonb_array_elements_text(step.body -> 'contacts') AS a (v));
      IF cardinality(contacts) = 0 OR min_needed > cardinality(contacts) THEN
        RAISE EXCEPTION 'approval_policy: min_approvals exceeds the listed contacts' USING ERRCODE = '22023';
      END IF;
      IF (SELECT count(*) FROM app.portal_contacts AS c
          WHERE c.workspace_id = save_approval_policy.workspace_id AND c.id = ANY (contacts)
            AND c.status = 'active') <> cardinality(contacts) THEN
        RAISE EXCEPTION 'approval_policy: a contact is not active in this workspace' USING ERRCODE = '22023';
      END IF;
    ELSE
      role_key := NULL;
      IF jsonb_typeof(step.body -> 'approvers') IS DISTINCT FROM 'array' THEN
        RAISE EXCEPTION 'approval_policy: a members step lists its members' USING ERRCODE = '22023';
      END IF;
      IF jsonb_array_length(step.body -> 'approvers') > 25 THEN
        RAISE EXCEPTION 'approval_policy: approver_cap' USING ERRCODE = 'SH429';
      END IF;
      listed := ARRAY(SELECT DISTINCT (a.v)::uuid FROM jsonb_array_elements_text(step.body -> 'approvers') AS a (v));
      IF cardinality(listed) = 0 OR min_needed > cardinality(listed) THEN
        RAISE EXCEPTION 'approval_policy: min_approvals exceeds the listed members' USING ERRCODE = '22023';
      END IF;
      -- Only a member this save adds must be able to approve now; one already listed keeps their place.
      added := ARRAY(SELECT u FROM unnest(listed) AS u WHERE u <> ALL (already));
      IF (SELECT count(*) FROM app.workspace_members AS m JOIN app.roles AS r ON r.id = m.role_id
          WHERE m.workspace_id = save_approval_policy.workspace_id AND m.user_id = ANY (added) AND m.status = 'active'
            AND app.approval_eligible(r.permissions)) <> cardinality(added) THEN
        RAISE EXCEPTION 'approval_policy: an approver is not an active member who can approve' USING ERRCODE = '22023';
      END IF;
    END IF;
    INSERT INTO app.approval_policy_steps AS t (workspace_id, policy_id, step_no, kind, role_key, min_approvals)
      VALUES (save_approval_policy.workspace_id, saved, step.no, kind, role_key, min_needed)
      ON CONFLICT ON CONSTRAINT approval_policy_steps_no_key
      DO UPDATE SET kind = EXCLUDED.kind, role_key = EXCLUDED.role_key, min_approvals = EXCLUDED.min_approvals
      RETURNING t.id INTO step_row;
    DELETE FROM app.approval_step_approvers AS a
      WHERE a.workspace_id = save_approval_policy.workspace_id AND a.step_id = step_row AND a.user_id <> ALL (listed);
    INSERT INTO app.approval_step_approvers (workspace_id, step_id, user_id)
      SELECT save_approval_policy.workspace_id, step_row, u FROM unnest(listed) AS u
      ON CONFLICT DO NOTHING;
    DELETE FROM app.approval_step_portal_contacts AS c
      WHERE c.workspace_id = save_approval_policy.workspace_id AND c.step_id = step_row
        AND c.portal_contact_id <> ALL (contacts);
    INSERT INTO app.approval_step_portal_contacts (workspace_id, step_id, portal_contact_id)
      SELECT save_approval_policy.workspace_id, step_row, u FROM unnest(contacts) AS u
      ON CONFLICT DO NOTHING;
  END LOOP;
  DELETE FROM app.approval_policy_steps AS t
    WHERE t.workspace_id = save_approval_policy.workspace_id AND t.policy_id = saved
      AND t.step_no > jsonb_array_length(save_approval_policy.steps);

  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN QUERY SELECT saved, newer, changed;
END
$function$;

-- The notice for a step with nobody left to decide it goes to those who manage settings (channels for a channel
-- notice), and the candidates of a step are the members the eligibility function names.
CREATE OR REPLACE FUNCTION app.notification_fan_out(p_type text, p_outbox_id uuid, p_ws uuid, p_payload jsonb)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'app', 'pg_temp'
AS $function$
#variable_conflict use_column
DECLARE
  prior text := current_setting('app.job_purpose', true);
  shape constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  code constant text := '^[a-z_]{1,64}$';
  request_id uuid := CASE WHEN p_payload ->> 'request_id' ~ shape THEN (p_payload ->> 'request_id')::uuid END;
  operation_id uuid := CASE WHEN p_payload ->> 'operation_id' ~ shape THEN (p_payload ->> 'operation_id')::uuid END;
  variant_id uuid := CASE WHEN p_payload ->> 'variant_id' ~ shape THEN (p_payload ->> 'variant_id')::uuid END;
  actor_id uuid := CASE WHEN p_payload ->> 'actor_id' ~ shape THEN (p_payload ->> 'actor_id')::uuid END;
  reason text := CASE WHEN p_payload ->> 'reason' ~ code THEN p_payload ->> 'reason' END;
  req record;
  op record;
  post uuid;
  author uuid;
  creator uuid;
  step jsonb;
  channel_name text;
  to_author boolean := true;
  to_admins boolean := false;
  to_candidates boolean := false;
  subject uuid;
  made_kind text;
  made_level text;
  made_vars jsonb := '{}';
  recipients uuid[] := '{}';
  fresh uuid[] := '{}';
  grouped record;
  written integer := 0;
BEGIN
  PERFORM app.ledger_caller();
  PERFORM set_config('app.job_purpose', 'notification_fan_out', true);
  IF p_type IS NULL OR p_outbox_id IS NULL OR p_ws IS NULL OR jsonb_typeof(p_payload) IS DISTINCT FROM 'object'
     OR p_type NOT IN ('approval.requested', 'approval.decided', 'approval.undone', 'approval.admission_blocked',
       'approval.grant_revoked', 'approval.invalidated', 'approval.manifest_changed', 'approval.withdrawn',
       'approval.no_eligible_approver', 'operation.failed', 'operation.late_evidence', 'operation.missed') THEN
    RAISE EXCEPTION 'notification_fan_out: the type, the row or the payload is not valid' USING ERRCODE = '22023';
  END IF;
  IF p_type LIKE 'operation.%' THEN
    SELECT o.id, o.variant_id, v.post_id, left(o.reason_code, 64) AS reason_code, c.display_name INTO op
      FROM app.operations AS o
      JOIN app.post_variants AS v ON v.workspace_id = o.workspace_id AND v.id = o.variant_id
      LEFT JOIN app.channels AS c ON c.workspace_id = o.workspace_id AND c.id = o.channel_id
      WHERE o.workspace_id = p_ws AND o.id = operation_id;
    IF FOUND THEN
      subject := op.id;
      post := op.post_id;
      made_kind := 'operation_' || substr(p_type, 11);
      made_level := substr(p_type, 11);
      channel_name := left(op.display_name, 128);
      made_vars := jsonb_strip_nulls(jsonb_build_object('post_id', post, 'variant_id', op.variant_id,
        'name', channel_name, 'reason', CASE WHEN op.reason_code ~ code THEN op.reason_code END));
    END IF;
  ELSIF p_type IN ('approval.admission_blocked', 'approval.grant_revoked') THEN
    SELECT v.post_id INTO post FROM app.post_variants AS v WHERE v.workspace_id = p_ws AND v.id = variant_id;
    IF FOUND THEN
      subject := post;
      made_kind := CASE p_type WHEN 'approval.admission_blocked' THEN 'approval_blocked' ELSE 'approval_grant_revoked' END;
      made_level := CASE WHEN p_type = 'approval.grant_revoked' THEN left(coalesce(reason, 'revoked'), 16) ELSE 'blocked' END;
      made_vars := jsonb_build_object('post_id', post, 'variant_id', variant_id);
    END IF;
  ELSE
    SELECT x.id, x.post_id, x.version_id, x.state, x.current_step, x.cycle, x.step_plan INTO req
      FROM app.approval_requests AS x WHERE x.workspace_id = p_ws AND x.id = request_id;
    IF FOUND THEN
      subject := req.id;
      post := req.post_id;
      made_vars := jsonb_build_object('post_id', post, 'request_id', req.id);
      SELECT f.created_by INTO creator FROM app.post_versions AS f WHERE f.workspace_id = p_ws AND f.id = req.version_id;
      IF p_type = 'approval.requested'
         OR (p_type = 'approval.decided' AND p_payload ->> 'outcome' = 'recorded') THEN
        to_author := false;
        to_candidates := req.state = 'open';
        made_kind := CASE p_type WHEN 'approval.requested' THEN 'approval_requested' ELSE 'approval_progress' END;
        made_level := CASE p_type WHEN 'approval.requested' THEN 'requested' ELSE 'recorded' END;
      ELSIF p_type = 'approval.decided' AND p_payload ->> 'outcome' IN ('approved', 'rejected', 'changes_requested') THEN
        made_kind := 'approval_' || (p_payload ->> 'outcome');
        made_level := CASE WHEN p_payload ->> 'outcome' = 'changes_requested' THEN 'changes' ELSE p_payload ->> 'outcome' END;
        made_vars := made_vars || jsonb_build_object('outcome', p_payload ->> 'outcome');
      ELSIF p_type = 'approval.no_eligible_approver' THEN
        to_author := false;
        to_admins := true;
        made_kind := 'approval_no_approver';
        made_level := 'none';
      ELSIF p_type = 'approval.withdrawn' THEN
        made_kind := 'approval_withdrawn';
        made_level := 'withdrawn';
        made_vars := made_vars || jsonb_strip_nulls(jsonb_build_object('reason', reason));
      ELSIF p_type IN ('approval.undone', 'approval.invalidated', 'approval.manifest_changed') THEN
        made_kind := 'approval_' || substr(p_type, 10);
        made_level := left(coalesce(reason, substr(p_type, 10)), 16);
        IF p_type = 'approval.undone' AND p_payload ->> 'step_no' ~ '^[0-9]{1,4}$' THEN
          made_vars := made_vars || jsonb_build_object('step_no', (p_payload ->> 'step_no')::integer);
        END IF;
      END IF;
    END IF;
  END IF;
  IF subject IS NULL OR made_kind IS NULL THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN 0;
  END IF;
  SELECT g.event_group, g.default_in_app, g.default_email INTO grouped FROM app.notification_kind_groups AS g
    WHERE g.kind = made_kind;
  INSERT INTO app.notification_deliveries (workspace_id, target_id, source_outbox_id, kind, subject_id, level)
    SELECT p_ws, t.id, p_outbox_id, made_kind, subject, made_level FROM app.notification_targets AS t
      WHERE t.workspace_id = p_ws AND grouped.event_group = ANY (t.event_groups)
    ON CONFLICT (workspace_id, target_id, source_outbox_id) WHERE source_outbox_id IS NOT NULL DO NOTHING;
  SELECT p.author_id INTO author FROM app.posts AS p
    WHERE p.workspace_id = p_ws AND p.id = post AND p.author_kind = 'user';
  IF to_author AND author IS NOT NULL AND (p_type <> 'approval.withdrawn' OR actor_id IS DISTINCT FROM author) THEN
    recipients := ARRAY[author];
  ELSIF to_admins THEN
    recipients := ARRAY(SELECT m.user_id FROM app.workspace_members AS m JOIN app.roles AS r ON r.id = m.role_id
      WHERE m.workspace_id = p_ws AND m.status = 'active'
        AND (CASE WHEN grouped.event_group = 'channel_access' THEN 'channels.manage' ELSE 'settings.manage' END)
          = ANY (r.permissions));
  ELSIF to_candidates THEN
    SELECT e INTO step FROM jsonb_array_elements(req.step_plan) AS e WHERE (e ->> 'step_no')::integer = req.current_step;
    recipients := ARRAY(SELECT c FROM unnest(CASE WHEN step IS NULL THEN '{}'::uuid[]
        ELSE app.approval_step_candidates(p_ws, step) END) AS c
      WHERE c IS DISTINCT FROM author AND c IS DISTINCT FROM creator
        AND NOT EXISTS (SELECT 1 FROM app.approval_decisions AS d WHERE d.workspace_id = p_ws
          AND d.request_id = req.id AND d.step_no = req.current_step AND d.cycle = req.cycle
          AND d.decider_kind = 'member' AND d.decider_id = c
          AND d.decision IN ('approve', 'request_changes', 'reject')));
  END IF;
  WITH made AS (
    INSERT INTO app.notifications (workspace_id, user_id, kind, subject_id, level, vars, source_outbox_id, xid, in_app)
      SELECT p_ws, w.user_id, made_kind, subject, made_level, made_vars, p_outbox_id, pg_current_xact_id(),
          coalesce((SELECT q.enabled FROM app.notification_preferences AS q WHERE q.workspace_id = p_ws
            AND q.member_id = w.id AND q.event_type = grouped.event_group AND q.channel = 'in_app'),
            grouped.default_in_app)
        FROM app.workspace_members AS w
        WHERE w.workspace_id = p_ws AND w.user_id = ANY (recipients) AND w.status = 'active'
      ON CONFLICT (workspace_id, user_id, source_outbox_id) WHERE source_outbox_id IS NOT NULL DO NOTHING
      RETURNING user_id)
  SELECT coalesce(array_agg(made.user_id), '{}') INTO fresh FROM made;
  written := coalesce(array_length(fresh, 1), 0);
  INSERT INTO app.email_outbox (id, workspace_id, recipient, template, locale, vars)
    SELECT uuidv7(), p_ws, u.email, made_kind, coalesce(p.locale, 'en'),
        jsonb_strip_nulls(jsonb_build_object('level', made_level, 'name', channel_name))
      FROM unnest(fresh) AS f
      JOIN auth."user" AS u ON u.id = f
      JOIN app.workspace_members AS w ON w.workspace_id = p_ws AND w.user_id = f
      LEFT JOIN app.user_profiles AS p ON p.user_id = u.id
      WHERE coalesce((SELECT q.enabled FROM app.notification_preferences AS q WHERE q.workspace_id = p_ws
        AND q.member_id = w.id AND q.event_type = grouped.event_group AND q.channel = 'email'), grouped.default_email);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN written;
END
$function$;

RESET ROLE;
