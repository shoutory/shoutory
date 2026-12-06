-- A member, an invitation or an assignment names a role by its key, and a caller reaches only what their own codes
-- hold: they assign a role only when its codes are a subset of theirs, and change or remove a member only when the
-- member's codes are a strict subset of theirs, so nobody acts on an equal peer, on someone above them, or hands out
-- more than they have. Owner stays above everyone through its own checks. An invitation is checked again when it is
-- accepted: the inviter must still manage settings and still hold every code of the role as it is now. A role of
-- another workspace, an archived one and an unknown key all answer alike. The bodies are the live ones with the rank
-- checks replaced.
SET ROLE shoutory_definer;

-- The one place a role key from the outside becomes a role: a built-in role or a live role of this workspace.
CREATE FUNCTION app.role_by_key(ws uuid, role_key text)
RETURNS TABLE (id uuid, permissions text[])
LANGUAGE sql STABLE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT r.id, r.permissions FROM app.roles AS r
    WHERE r.key = role_by_key.role_key AND (r.workspace_id = ws) IS NOT FALSE AND r.archived_at IS NULL
$$;
REVOKE ALL ON FUNCTION app.role_by_key(uuid, text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION app.invitation_create(
  workspace_id uuid, email text, role_key text, expires_in interval, token_digest bytea, request_id text,
  ip_hmac bytea)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  mail constant text := lower(invitation_create.email);
  span constant interval := coalesce(invitation_create.expires_in, interval '48 hours');
  new_id constant uuid := uuidv7();
  want record;
  org uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'invitation_create', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'invitation_create: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM app.tenancy_enter('invitation_create', invitation_create.workspace_id, caller, 4);
  SELECT w.id, w.permissions INTO want FROM app.role_by_key(invitation_create.workspace_id, invitation_create.role_key) AS w;
  IF want.id IS NULL THEN RAISE EXCEPTION 'invitation_create: refused' USING ERRCODE = '42501'; END IF;
  IF invitation_create.role_key = 'owner'
     OR NOT (want.permissions <@ app.member_permissions(invitation_create.workspace_id, caller)) THEN
    RAISE EXCEPTION 'invitation_create: role above the inviter' USING ERRCODE = 'SH403';
  END IF;
  IF span NOT BETWEEN interval '1 hour' AND interval '14 days' OR mail !~ '^[^@[:space:]]+@[^@[:space:]]+$'
     OR char_length(mail) > 254 OR octet_length(invitation_create.token_digest) IS DISTINCT FROM 32 THEN
    RAISE EXCEPTION 'invitation_create: expires_in, email or token_digest out of range' USING ERRCODE = '22023';
  END IF;
  UPDATE app.invitations AS i SET revoked_at = now()
    WHERE i.workspace_id = invitation_create.workspace_id AND i.email = mail AND i.accepted_at IS NULL
      AND i.revoked_at IS NULL AND i.expires_at <= now();
  IF EXISTS (SELECT 1 FROM app.invitations AS i WHERE i.workspace_id = invitation_create.workspace_id
             AND i.email = mail AND i.accepted_at IS NULL AND i.revoked_at IS NULL) THEN
    RAISE EXCEPTION 'invitation_create: pending_duplicate' USING ERRCODE = 'SH409';
  END IF;
  IF (SELECT count(*) FROM app.invitations AS i WHERE i.workspace_id = invitation_create.workspace_id
      AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > now()) >= 100 THEN
    RAISE EXCEPTION 'invitation_create: at most 100 pending invitations' USING ERRCODE = '53400';
  END IF;
  INSERT INTO app.invitations (id, workspace_id, email, role_id, token_hash, expires_at, invited_by)
    VALUES (new_id, invitation_create.workspace_id, mail, want.id, invitation_create.token_digest, now() + span, caller);
  SELECT w.organization_id INTO org FROM app.workspaces AS w WHERE w.id = invitation_create.workspace_id;
  PERFORM app.audit_append(invitation_create.workspace_id, org, 'user', caller::text, 'invitation.created',
    'invitation', new_id::text, invitation_create.request_id, invitation_create.ip_hmac,
    jsonb_build_object('role', invitation_create.role_key));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN new_id;
END
$$;

CREATE OR REPLACE FUNCTION app.invitation_accept(token_digest bytea, request_id text, ip_hmac bytea)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  inv record;
  me record;
  st record;
  reason text;
  consumed integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'invitation_accept', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'invitation_accept: refused' USING ERRCODE = '42501';
  END IF;
  SELECT i.id, i.workspace_id AS ws, i.email, i.invited_by, ro.id AS role_id, ro.key, ro.permissions AS perms,
      ro.archived_at AS role_archived INTO inv
    FROM app.invitations AS i JOIN app.roles AS ro ON ro.id = i.role_id
    WHERE i.token_hash = invitation_accept.token_digest;
  IF inv.id IS NULL OR inv.key = 'owner' OR inv.role_archived IS NOT NULL
     OR (SELECT count(*) FROM app.invitations AS i WHERE i.token_hash = invitation_accept.token_digest) <> 1 THEN
    RAISE EXCEPTION 'invitation_accept: refused' USING ERRCODE = '42501';
  END IF;
  SELECT u.email, u.email_verified INTO me FROM auth."user" AS u WHERE u.id = caller;
  IF lower(me.email) IS DISTINCT FROM inv.email THEN
    RAISE EXCEPTION 'invitation_accept: email_mismatch' USING ERRCODE = 'SH403';
  ELSIF NOT me.email_verified THEN
    RAISE EXCEPTION 'invitation_accept: email_unverified' USING ERRCODE = 'SH403';
  END IF;
  PERFORM app.tenancy_lock(inv.ws);
  SELECT i.accepted_at, i.revoked_at, i.expires_at INTO st FROM app.invitations AS i WHERE i.id = inv.id;
  reason := CASE
    WHEN st.accepted_at IS NOT NULL THEN 'used'
    WHEN st.revoked_at IS NOT NULL THEN 'revoked'
    WHEN st.expires_at <= now() THEN 'expired'
    WHEN NOT app.has_permission(inv.ws, inv.invited_by, 'settings.manage')
      OR NOT (inv.perms <@ app.member_permissions(inv.ws, inv.invited_by)) THEN 'revoked' END;
  IF reason IS NOT NULL THEN
    RAISE EXCEPTION 'invitation_accept: %', reason USING ERRCODE = 'SH410',
      DETAIL = format('expires %s; invited by %s', st.expires_at,
                      (SELECT u.name FROM auth."user" AS u WHERE u.id = inv.invited_by));
  END IF;
  IF EXISTS (SELECT 1 FROM app.workspaces AS w WHERE w.id = inv.ws AND w.archived_at IS NOT NULL) THEN
    RAISE EXCEPTION 'invitation_accept: workspace_archived' USING ERRCODE = 'SH409';
  END IF;
  IF EXISTS (SELECT 1 FROM app.workspace_members AS m WHERE m.workspace_id = inv.ws AND m.user_id = caller) THEN
    RAISE EXCEPTION 'invitation_accept: already_member' USING ERRCODE = 'SH409';
  END IF;
  UPDATE app.invitations AS i SET accepted_at = now(), accepted_by = caller
    WHERE i.id = inv.id AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > now();
  GET DIAGNOSTICS consumed = ROW_COUNT;
  IF consumed <> 1 THEN RAISE EXCEPTION 'invitation_accept: used' USING ERRCODE = 'SH410'; END IF;
  INSERT INTO app.workspace_members (workspace_id, user_id, role_id) VALUES (inv.ws, caller, inv.role_id);
  PERFORM app.approval_recheck_deciders(inv.ws);
  PERFORM app.audit_append(inv.ws, (SELECT w.organization_id FROM app.workspaces AS w WHERE w.id = inv.ws), 'user',
    caller::text, 'invitation.accepted', 'invitation', inv.id::text, invitation_accept.request_id,
    invitation_accept.ip_hmac, jsonb_build_object('role', inv.key));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN inv.ws;
END
$$;

CREATE OR REPLACE FUNCTION app.member_role_set(
  workspace_id uuid, user_id uuid, role_key text, request_id text, ip_hmac bytea)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  held text[];
  want record;
  target record;
  own_key text;
  org uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'member_role_set', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'member_role_set: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM app.tenancy_enter('member_role_set', member_role_set.workspace_id, caller, 4);
  held := app.member_permissions(member_role_set.workspace_id, caller);
  SELECT w.id, w.permissions INTO want FROM app.role_by_key(member_role_set.workspace_id, member_role_set.role_key) AS w;
  SELECT m.id, ro.key, m.status INTO target FROM app.workspace_members AS m JOIN app.roles AS ro ON ro.id = m.role_id
    WHERE m.workspace_id = member_role_set.workspace_id AND m.user_id = member_role_set.user_id;
  IF want.id IS NULL OR target.id IS NULL THEN RAISE EXCEPTION 'member_role_set: refused' USING ERRCODE = '42501'; END IF;
  SELECT w.organization_id INTO org FROM app.workspaces AS w WHERE w.id = member_role_set.workspace_id;
  IF target.key = 'owner' AND member_role_set.user_id <> caller AND member_role_set.role_key <> 'owner' THEN
    RAISE EXCEPTION 'member_role_set: the Owner is not changed here' USING ERRCODE = 'SH403';
  ELSIF target.status <> 'active' THEN
    RAISE EXCEPTION 'member_role_set: refused' USING ERRCODE = '42501';
  END IF;
  IF member_role_set.role_key = 'owner' THEN
    SELECT ro.key INTO own_key FROM app.workspace_members AS m JOIN app.roles AS ro ON ro.id = m.role_id
      WHERE m.workspace_id = member_role_set.workspace_id AND m.user_id = caller AND m.status = 'active'
        AND ro.workspace_id IS NULL;
    IF own_key IS DISTINCT FROM 'owner' THEN
      RAISE EXCEPTION 'member_role_set: only the Owner transfers ownership' USING ERRCODE = 'SH403';
    END IF;
    IF member_role_set.user_id = caller THEN
      RAISE EXCEPTION 'member_role_set: already_owner' USING ERRCODE = 'SH409';
    END IF;
    UPDATE app.workspace_members AS m SET role_id = want.id WHERE m.id = target.id;
    UPDATE app.workspace_members AS m
      SET role_id = (SELECT w.id FROM app.role_by_key(member_role_set.workspace_id, 'admin') AS w)
      WHERE m.workspace_id = member_role_set.workspace_id AND m.user_id = caller;
  ELSE
    IF target.key = 'owner' AND member_role_set.user_id = caller THEN
      RAISE EXCEPTION 'member_role_set: last_owner' USING ERRCODE = 'SH409';
    END IF;
    IF NOT (app.member_permissions(member_role_set.workspace_id, member_role_set.user_id) <@ held)
       OR held <@ app.member_permissions(member_role_set.workspace_id, member_role_set.user_id)
       OR NOT (want.permissions <@ held) THEN
      RAISE EXCEPTION 'member_role_set: rank too low' USING ERRCODE = 'SH403';
    END IF;
    UPDATE app.workspace_members AS m SET role_id = want.id WHERE m.id = target.id;
  END IF;
  PERFORM app.approval_recheck_deciders(member_role_set.workspace_id);
  PERFORM app.audit_append(member_role_set.workspace_id, org, 'user', caller::text,
    CASE member_role_set.role_key WHEN 'owner' THEN 'workspace.owner_transferred' ELSE 'member.role_changed' END,
    'member', member_role_set.user_id::text, member_role_set.request_id, member_role_set.ip_hmac,
    jsonb_build_object('from', target.key, 'to', member_role_set.role_key));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

CREATE OR REPLACE FUNCTION app.member_remove(workspace_id uuid, user_id uuid, request_id text, ip_hmac bytea)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  leaving constant boolean := member_remove.user_id = caller;
  held text[];
  target record;
  org uuid;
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
    RAISE EXCEPTION 'member_remove: not a stored member' USING ERRCODE = 'SH403';
  ELSIF target.id IS NULL THEN
    RAISE EXCEPTION 'member_remove: refused' USING ERRCODE = '42501';
  END IF;
  IF target.key = 'owner' AND leaving THEN
    RAISE EXCEPTION 'member_remove: last_owner' USING ERRCODE = 'SH409';
  ELSIF target.key = 'owner' THEN
    RAISE EXCEPTION 'member_remove: the Owner is not removed here' USING ERRCODE = 'SH403';
  END IF;
  IF NOT leaving AND (NOT (app.member_permissions(member_remove.workspace_id, member_remove.user_id) <@ held)
      OR held <@ app.member_permissions(member_remove.workspace_id, member_remove.user_id)) THEN
    RAISE EXCEPTION 'member_remove: rank too low' USING ERRCODE = 'SH403';
  END IF;
  DELETE FROM app.workspace_members AS m WHERE m.id = target.id;
  PERFORM app.approval_recheck_deciders(member_remove.workspace_id);
  SELECT w.organization_id INTO org FROM app.workspaces AS w WHERE w.id = member_remove.workspace_id;
  PERFORM app.audit_append(member_remove.workspace_id, org, 'user', caller::text,
    CASE WHEN leaving THEN 'member.left' ELSE 'member.removed' END, 'member', member_remove.user_id::text,
    member_remove.request_id, member_remove.ip_hmac, jsonb_build_object('role', target.key));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

RESET ROLE;
