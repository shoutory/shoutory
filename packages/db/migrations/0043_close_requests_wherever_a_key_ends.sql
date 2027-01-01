-- A person's removal from one workspace can end a key that covers others too, and what its agents had asked for there
-- stayed open. The closing now reaches every workspace the ended keys and grants cover; it touches nothing that hangs on
-- a live one.

SET LOCAL check_function_bodies = false;

SET ROLE shoutory_definer;

CREATE OR REPLACE FUNCTION app.member_remove(workspace_id uuid, user_id uuid, request_id text, ip_hmac bytea) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  leaving constant boolean := member_remove.user_id = caller;
  held text[];
  target record;
  org uuid;
  grants_ended jsonb;
  marked boolean;
BEGIN
  PERFORM set_config('app.job_purpose', 'member_remove', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'member_remove: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM app.tenancy_enter('member_remove', member_remove.workspace_id, caller, CASE WHEN leaving THEN 1 ELSE 4 END);
  held := app.member_permissions(member_remove.workspace_id, caller);
  SELECT m.id, ro.key INTO target FROM app.workspace_members AS m JOIN app.roles AS ro ON ro.id = m.role_id
    WHERE m.workspace_id = member_remove.workspace_id AND m.user_id = member_remove.user_id;
  IF target.id IS NULL AND leaving THEN
    RAISE EXCEPTION 'member_remove: not_a_member' USING ERRCODE = 'SH403';
  ELSIF target.id IS NULL THEN
    RAISE EXCEPTION 'member_remove: refused' USING ERRCODE = '42501';
  END IF;
  IF target.key = 'owner' AND leaving THEN
    RAISE EXCEPTION 'member_remove: last_owner' USING ERRCODE = 'SH409';
  ELSIF target.key = 'owner' THEN
    RAISE EXCEPTION 'member_remove: owner_not_removable' USING ERRCODE = 'SH403';
  END IF;
  IF NOT leaving AND (NOT (app.member_permissions(member_remove.workspace_id, member_remove.user_id) <@ held)
      OR held <@ app.member_permissions(member_remove.workspace_id, member_remove.user_id)) THEN
    RAISE EXCEPTION 'member_remove: rank_too_low' USING ERRCODE = 'SH403';
  END IF;
  -- Read while the row is there; the closing runs later, after the keys, which lock before requests.
  marked := app.approval_marked(member_remove.workspace_id, member_remove.user_id);
  DELETE FROM app.workspace_members AS m WHERE m.id = target.id;
  PERFORM app.api_keys_revoke_orphaned(member_remove.user_id, member_remove.workspace_id);
  grants_ended := (SELECT coalesce(jsonb_agg(to_jsonb(r)), '[]'::jsonb)
    FROM app.revoke_member_oauth_grants(member_remove.user_id, member_remove.workspace_id, NULL) AS r);
  IF marked THEN
    PERFORM app.marked_stop_sources(ARRAY[member_remove.workspace_id], member_remove.user_id);
  END IF;
  -- Policies rank after the sources and before the requests either closing holds.
  PERFORM app.agent_lock_policies(member_remove.user_id);
  IF marked THEN
    PERFORM app.marked_close_open_requests(ARRAY[member_remove.workspace_id], member_remove.user_id);
  END IF;
  PERFORM app.agent_close_open_requests(NULL, member_remove.user_id);
  PERFORM app.approval_recheck_deciders(member_remove.workspace_id);
  SELECT w.organization_id INTO org FROM app.workspaces AS w WHERE w.id = member_remove.workspace_id;
  PERFORM app.audit_append(member_remove.workspace_id, org, 'user', caller::text, 'oauth.grant_revoked', 'oauth_grant',
      e.grant_id::text, member_remove.request_id, member_remove.ip_hmac, jsonb_build_object('client_id', e.client_id))
    FROM jsonb_to_recordset(grants_ended) AS e (grant_id uuid, client_id text);
  PERFORM app.audit_append(member_remove.workspace_id, org, 'user', caller::text,
    CASE WHEN leaving THEN 'member.left' ELSE 'member.removed' END, 'member', member_remove.user_id::text,
    member_remove.request_id, member_remove.ip_hmac, jsonb_build_object('role', target.key));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- What leaving a workspace does, for a replay: the row, the keys, the app grants and what only this person could end.
CREATE OR REPLACE FUNCTION app.restore_access_leave(p_ws uuid, p_user uuid) RETURNS void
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
  END IF;
  PERFORM app.agent_lock_policies(p_user);
  IF marked THEN
    PERFORM app.marked_close_open_requests(ARRAY[p_ws], p_user);
  END IF;
  PERFORM app.agent_close_open_requests(NULL, p_user);
  PERFORM app.approval_recheck_deciders(p_ws);
END
$$;

RESET ROLE;
