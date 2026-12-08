-- Fixes from the close of the approval milestone: the people count of a domain stays inside the organization, a
-- version holds at most 200 comments, the portal reads a version's comments in pages, and an override is marked on
-- its decision.

-- Creating a comment locks its version row first, so the cap counts under the lock. Locking a row FOR NO KEY UPDATE
-- needs its update policy as well.
CALL app.grant_purposes('post_versions', 'SELECT', ARRAY['comment_create']);
CALL app.grant_purposes('post_versions', 'UPDATE', ARRAY['comment_create', 'portal_session']);

-- A decision the Owner made past the approvers says so, so the request page can say it in words.
ALTER TABLE app.approval_decisions ADD COLUMN override boolean NOT NULL DEFAULT false;

SET ROLE shoutory_definer;

-- What the panel shows: an Owner or an Admin of the organization reads it, and no secret, salt or digest is in it. The
-- people on a domain are counted only for a verified domain and only among the members of this organization, so another
-- organization's accounts at the same domain are never counted or hinted at.
CREATE OR REPLACE FUNCTION app.sso_config(organization_id uuid)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  mine text;
  shown jsonb;
BEGIN
  PERFORM set_config('app.job_purpose', 'sso_config', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'sso_config: refused' USING ERRCODE = '42501';
  END IF;
  SELECT m.org_role INTO mine FROM app.organization_members AS m
    WHERE m.organization_id = sso_config.organization_id AND m.user_id = caller;
  IF mine IS NULL OR mine NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION 'sso_config: refused' USING ERRCODE = '42501';
  END IF;
  SELECT jsonb_build_object(
    'can_manage', mine = 'owner',
    'session_max_hours', (SELECT o.sso_session_max_hours FROM app.organizations AS o WHERE o.id = sso_config.organization_id),
    'provider', (SELECT jsonb_build_object('id', p.id, 'issuer', p.issuer, 'client_id', p.client_id,
        'groups_claim', p.groups_claim, 'admin_mapping_enabled', p.admin_mapping_enabled,
        'secret_generation', p.secret_generation)
      FROM app.sso_providers AS p WHERE p.organization_id = sso_config.organization_id),
    'domains', coalesce((SELECT jsonb_agg(jsonb_build_object('id', d.id, 'domain', d.domain,
        'verified_at', d.verified_at, 'last_reverified_at', d.last_reverified_at, 'enforced', d.enforced,
        'people', CASE WHEN d.verified_at IS NULL THEN NULL ELSE
          (SELECT count(*) FROM (SELECT 1 FROM app.organization_members AS pm
                     JOIN auth."user" AS u ON u.id = pm.user_id
                     WHERE pm.organization_id = sso_config.organization_id
                       AND right(lower(u.email), char_length(d.domain) + 1) = '@' || d.domain LIMIT 1000) AS capped) END)
        ORDER BY d.domain)
      FROM app.organization_sso_domains AS d WHERE d.organization_id = sso_config.organization_id), '[]'::jsonb),
    'mappings', coalesce((SELECT jsonb_agg(jsonb_build_object('idp_group', g.idp_group, 'role_key', g.role_key)
        ORDER BY g.idp_group)
      FROM app.sso_group_mappings AS g WHERE g.organization_id = sso_config.organization_id), '[]'::jsonb),
    'break_glass', coalesce((SELECT jsonb_agg(jsonb_build_object('user_id', m.user_id, 'name', u.name)
        ORDER BY u.name)
      FROM app.organization_members AS m JOIN auth."user" AS u ON u.id = m.user_id
      WHERE m.organization_id = sso_config.organization_id AND m.break_glass), '[]'::jsonb),
    'owners', coalesce((SELECT jsonb_agg(jsonb_build_object('user_id', m.user_id, 'name', u.name, 'break_glass', m.break_glass)
        ORDER BY u.name)
      FROM app.organization_members AS m JOIN auth."user" AS u ON u.id = m.user_id
      WHERE m.organization_id = sso_config.organization_id AND m.org_role = 'owner'), '[]'::jsonb)) INTO shown;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN shown;
END
$$;

-- The comments a client sees on a covered version, in pages by (created_at, id): their own, and the replies the team
-- marked for the client. Never an author id, another contact's comment or a team note. The cursor is the id of the last
-- comment of the page before; a limit above 50 is 50.
DROP FUNCTION app.portal_comments(uuid, uuid, uuid);
CREATE FUNCTION app.portal_comments(p_ws uuid, p_post uuid, p_version uuid, p_after uuid, p_limit integer)
RETURNS TABLE (id uuid, body text, anchor jsonb, resolved boolean, created_at timestamptz, mine boolean,
  from_team boolean)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  mine constant uuid := app.portal_grant_id();
  contact uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'portal_session', true);
  contact := app.portal_lock_grant(p_ws);
  IF p_post IS NULL OR p_version IS NULL OR p_limit IS NULL OR p_limit <= 0 THEN
    RAISE EXCEPTION 'portal: invalid comments' USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM app.client_review_items AS i
      WHERE i.workspace_id = p_ws AND i.grant_id = mine AND i.post_id = p_post AND i.version_id = p_version
        AND i.revoked_at IS NULL AND i.expires_at > clock_timestamp()) THEN
    RAISE EXCEPTION 'portal: refused' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT k.id, k.body, k.anchor, k.resolved_at IS NOT NULL, k.created_at,
        k.author_kind = 'portal', k.author_kind = 'member'
      FROM app.content_comments AS k
      WHERE k.workspace_id = p_ws AND k.post_id = p_post AND k.version_id = p_version AND k.visibility = 'client'
        AND (k.author_kind = 'member' OR (k.author_kind = 'portal' AND k.author_id = contact))
        AND (p_after IS NULL OR (k.created_at, k.id) > (SELECT c.created_at, c.id FROM app.content_comments AS c
          WHERE c.workspace_id = p_ws AND c.post_id = p_post AND c.version_id = p_version AND c.id = p_after))
      ORDER BY k.created_at, k.id
      LIMIT least(p_limit, 50);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- Whether the client still has an open comment on a covered version, over the same comments portal_comments shows, so
-- a bulk approval never depends on how far a list was read.
CREATE FUNCTION app.portal_has_open_comment(p_ws uuid, p_post uuid, p_version uuid)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  mine constant uuid := app.portal_grant_id();
  contact uuid;
  found boolean;
BEGIN
  PERFORM set_config('app.job_purpose', 'portal_session', true);
  contact := app.portal_lock_grant(p_ws);
  IF p_post IS NULL OR p_version IS NULL THEN
    RAISE EXCEPTION 'portal: invalid comments' USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM app.client_review_items AS i
      WHERE i.workspace_id = p_ws AND i.grant_id = mine AND i.post_id = p_post AND i.version_id = p_version
        AND i.revoked_at IS NULL AND i.expires_at > clock_timestamp()) THEN
    RAISE EXCEPTION 'portal: refused' USING ERRCODE = '42501';
  END IF;
  SELECT EXISTS (SELECT 1 FROM app.content_comments AS k
      WHERE k.workspace_id = p_ws AND k.post_id = p_post AND k.version_id = p_version AND k.visibility = 'client'
        AND k.resolved_at IS NULL
        AND (k.author_kind = 'member' OR (k.author_kind = 'portal' AND k.author_id = contact))) INTO found;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN found;
END
$$;

REVOKE ALL ON FUNCTION app.portal_comments(uuid, uuid, uuid, uuid, integer),
  app.portal_has_open_comment(uuid, uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.portal_comments(uuid, uuid, uuid, uuid, integer),
  app.portal_has_open_comment(uuid, uuid, uuid) TO shoutory_app;

-- A client comment on a version the grant names, on a range of its text when the anchor says so; the author is the
-- contact of the grant. The version row is locked before its comments are counted, so two comments at once cannot
-- pass the cap of 200 together; a team note and a resolved comment count too.
CREATE OR REPLACE FUNCTION app.portal_comment(
  p_ws uuid, p_post uuid, p_version uuid, p_anchor jsonb, p_body text, p_request_id text, p_ip bytea)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  made constant uuid := uuidv7();
  note constant text := nullif(btrim(p_body), '');
  mine constant uuid := app.portal_grant_id();
  contact uuid;
  org uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'portal_session', true);
  contact := app.portal_lock_grant(p_ws);
  PERFORM 1 FROM app.client_review_items AS i
    WHERE i.workspace_id = p_ws AND i.grant_id = mine AND i.post_id = p_post AND i.version_id = p_version
      AND i.revoked_at IS NULL AND i.expires_at > clock_timestamp();
  IF NOT FOUND THEN
    RAISE EXCEPTION 'portal: refused' USING ERRCODE = '42501';
  ELSIF note IS NULL OR char_length(note) > 2000 OR octet_length(p_ip) IS DISTINCT FROM 32
     OR (p_anchor IS NOT NULL AND jsonb_typeof(p_anchor) IS DISTINCT FROM 'object') THEN
    RAISE EXCEPTION 'portal: invalid comment' USING ERRCODE = '22023';
  END IF;
  PERFORM 1 FROM app.post_versions AS f WHERE f.workspace_id = p_ws AND f.post_id = p_post AND f.id = p_version
    FOR NO KEY UPDATE;
  IF (SELECT count(*) FROM app.content_comments AS k
        WHERE k.workspace_id = p_ws AND k.post_id = p_post AND k.version_id = p_version) >= 200 THEN
    RAISE EXCEPTION 'portal: comment_cap' USING ERRCODE = '53400';
  END IF;
  INSERT INTO app.content_comments (id, workspace_id, post_id, version_id, anchor, visibility, author_kind, author_id,
      body)
    VALUES (made, p_ws, p_post, p_version, p_anchor, 'client', 'portal', contact, note);
  SELECT w.organization_id INTO org FROM app.workspaces AS w WHERE w.id = p_ws;
  PERFORM app.audit_append(p_ws, org, 'portal', contact::text, 'portal.comment_created', 'comment', made::text,
    p_request_id, p_ip, jsonb_build_object('post_id', p_post, 'version_id', p_version, 'portal_grant_id', mine));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN made;
END
$$;

CREATE OR REPLACE FUNCTION app.comment_create(p_ws uuid, p_post uuid, p_version uuid, p_anchor jsonb, p_visibility text, p_body text, p_suggestion jsonb)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'app', 'pg_temp'
AS $function$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  made constant uuid := uuidv7();
BEGIN
  PERFORM set_config('app.job_purpose', 'comment_create', true);
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL OR NOT (p_ws = ANY (app.ws_ids()))
     OR app.tenancy_rank(p_ws, caller) < 1 THEN
    RAISE EXCEPTION 'comment: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM app.posts AS p WHERE p.workspace_id = p_ws AND p.id = p_post AND p.deleted_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'comment: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM app.post_versions AS f WHERE f.workspace_id = p_ws AND f.post_id = p_post AND f.id = p_version
    FOR NO KEY UPDATE;
  IF (SELECT count(*) FROM app.content_comments AS k
        WHERE k.workspace_id = p_ws AND k.post_id = p_post AND k.version_id = p_version) >= 200 THEN
    RAISE EXCEPTION 'comment: comment_cap' USING ERRCODE = '53400';
  END IF;
  INSERT INTO app.content_comments (id, workspace_id, post_id, version_id, anchor, visibility, author_kind, author_id,
    body, suggestion)
    VALUES (made, p_ws, p_post, p_version, p_anchor, p_visibility, 'member', caller, p_body, p_suggestion);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN made;
END
$function$;

-- The Owner's way past the approvers, only where the policy allows it and with a reason that stays on record. It
-- approves the request whole, on what the targets are now, and does what the last approval does. The decision is
-- marked as an override; the audit row holds the actor's id and the reason, never a name.
CREATE OR REPLACE FUNCTION app.owner_override_publish(
  p_ws uuid, p_request uuid, p_reason text, p_providers jsonb, p_request_id text, p_ip bytea)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  note constant text := nullif(btrim(p_reason), '');
  req record;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL OR NOT (p_ws = ANY (app.ws_ids())) THEN
    RAISE EXCEPTION 'approval: refused' USING ERRCODE = '42501';
  END IF;
  SELECT x.* INTO req FROM app.approval_requests AS x WHERE x.workspace_id = p_ws AND x.id = p_request FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'approval: refused' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM app.workspace_members AS m JOIN app.roles AS ro ON ro.id = m.role_id
        WHERE m.workspace_id = p_ws AND m.user_id = caller AND m.status = 'active' AND ro.workspace_id IS NULL
          AND ro.key = 'owner')
     OR NOT EXISTS (SELECT 1 FROM app.approval_policies AS x WHERE x.workspace_id = p_ws AND x.active
          AND x.allow_owner_override) THEN
    RAISE EXCEPTION 'approval: override_not_allowed' USING ERRCODE = 'SH403';
  ELSIF note IS NULL OR char_length(note) > 2000 THEN
    RAISE EXCEPTION 'approval: refused' USING ERRCODE = '22023';
  ELSIF req.state <> 'open' THEN
    RAISE EXCEPTION 'approval: request_not_open' USING ERRCODE = 'SH409';
  END IF;
  PERFORM 1 FROM app.posts AS p WHERE p.workspace_id = p_ws AND p.id = req.post_id FOR NO KEY UPDATE;
  PERFORM 1 FROM app.post_variants AS v WHERE v.workspace_id = p_ws
    AND v.id IN (SELECT k::uuid FROM jsonb_object_keys(req.variant_fingerprints) AS k) ORDER BY v.id FOR NO KEY UPDATE;
  UPDATE app.approval_requests AS x SET variant_fingerprints = (
      SELECT jsonb_object_agg(v.id::text, app.approval_fingerprint_for(p_ws, v.id, req.kind,
        CASE WHEN req.kind = 'edit' THEN req.version_id END))
      FROM app.post_variants AS v WHERE v.workspace_id = p_ws
        AND v.id IN (SELECT k::uuid FROM jsonb_object_keys(req.variant_fingerprints) AS k)),
      updated_at = clock_timestamp()
    WHERE x.workspace_id = p_ws AND x.id = p_request;
  BEGIN
    INSERT INTO app.approval_decisions (workspace_id, request_id, step_no, decider_kind, decider_id, decision, cycle,
        comment, override)
      VALUES (p_ws, p_request, req.current_step, 'member', caller, 'approve', req.cycle, note, true);
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'approval: already_decided' USING ERRCODE = 'SH409';
  END;
  PERFORM app.approval_finalize(p_ws, p_request, p_providers);
  INSERT INTO app.outbox (workspace_id, type, payload)
    VALUES (p_ws, 'approval.decided', jsonb_build_object('request_id', p_request, 'post_id', req.post_id,
      'decision', 'approve', 'step_no', req.current_step, 'outcome', 'approved', 'override', true));
  PERFORM app.audit_insert('approval.owner_override_used', 'approval_request', p_request::text, p_request_id, p_ip,
    jsonb_build_object('actor_id', caller, 'reason', note, 'post_id', req.post_id));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN 'approved';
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
      'former_member', m.user_id IS NULL OR m.status <> 'active', 'override', d.override)
      ORDER BY d.created_at, d.id), '[]'::jsonb)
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

RESET ROLE;
