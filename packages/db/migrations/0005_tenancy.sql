-- shoutory:baseline
-- organizations, workspaces, members, roles, invitations, permission codes and single sign-on

SET LOCAL check_function_bodies = false;

SET ROLE shoutory_definer;
CREATE FUNCTION app.has_permission(ws uuid, who uuid, code text) RETURNS boolean
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  SELECT has_permission.code = ANY (app.member_permissions(ws, who))
$$;

ALTER FUNCTION app.has_permission(ws uuid, who uuid, code text) OWNER TO shoutory_definer;

-- The accept of one found invitation, for the two doors that find it: they set the purpose and match the address.
CREATE FUNCTION app.invitation_join(p_invitation uuid, unconfirmed_ok boolean, request_id text, ip_hmac bytea) RETURNS uuid
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  caller constant uuid := app.principal_id();
  inv record;
  me record;
  st record;
  reason text;
  consumed integer;
BEGIN
  SELECT i.id, i.workspace_id AS ws, i.invited_by, ro.id AS role_id, ro.key, ro.permissions AS perms,
      ro.archived_at AS role_archived INTO inv
    FROM app.invitations AS i JOIN app.roles AS ro ON ro.id = i.role_id
    WHERE i.id = invitation_join.p_invitation;
  IF inv.id IS NULL OR inv.key = 'owner' OR inv.role_archived IS NOT NULL THEN
    RAISE EXCEPTION 'invitation_accept: refused' USING ERRCODE = '42501';
  END IF;
  SELECT u.email_verified INTO me FROM auth."user" AS u WHERE u.id = caller;
  IF NOT me.email_verified AND unconfirmed_ok IS NOT TRUE THEN
    RAISE EXCEPTION 'invitation_accept: email_unverified' USING ERRCODE = 'SH403';
  END IF;
  PERFORM app.tenancy_lock(inv.ws);
  SELECT i.accepted_at, i.revoked_at, i.expires_at INTO st FROM app.invitations AS i WHERE i.id = inv.id;
  reason := CASE
    WHEN st.accepted_at IS NOT NULL THEN 'used'
    WHEN st.revoked_at IS NOT NULL THEN 'revoked'
    WHEN st.expires_at <= now() THEN 'expired'
    WHEN app.user_suspended(inv.invited_by) OR NOT app.has_permission(inv.ws, inv.invited_by, 'settings.manage')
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
  IF NOT me.email_verified THEN
    INSERT INTO app.user_profiles (user_id, joined_by_link_at) VALUES (caller, now())
      ON CONFLICT ON CONSTRAINT user_profiles_pkey
      DO UPDATE SET joined_by_link_at = coalesce(app.user_profiles.joined_by_link_at, EXCLUDED.joined_by_link_at);
  END IF;
  PERFORM app.approval_recheck_deciders(inv.ws);
  PERFORM app.audit_append(inv.ws, (SELECT w.organization_id FROM app.workspaces AS w WHERE w.id = inv.ws), 'user',
    caller::text, 'invitation.accepted', 'invitation', inv.id::text, invitation_join.request_id,
    invitation_join.ip_hmac, jsonb_build_object('role', inv.key));
  RETURN inv.ws;
END
$$;

ALTER FUNCTION app.invitation_join(p_invitation uuid, unconfirmed_ok boolean, request_id text, ip_hmac bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.invitation_accept(token_digest bytea, request_id text, ip_hmac bytea, unconfirmed_ok boolean DEFAULT false) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  inv record;
  joined uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'invitation_accept', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'invitation_accept: refused' USING ERRCODE = '42501';
  END IF;
  SELECT i.id, i.email, ro.key, ro.archived_at AS role_archived INTO inv
    FROM app.invitations AS i JOIN app.roles AS ro ON ro.id = i.role_id
    WHERE i.token_hash = invitation_accept.token_digest;
  -- A role that cannot be given answers as an unknown token, whoever asks.
  IF inv.id IS NULL OR inv.key = 'owner' OR inv.role_archived IS NOT NULL
     OR (SELECT count(*) FROM app.invitations AS i WHERE i.token_hash = invitation_accept.token_digest) <> 1 THEN
    RAISE EXCEPTION 'invitation_accept: refused' USING ERRCODE = '42501';
  END IF;
  IF (SELECT lower(u.email) FROM auth."user" AS u WHERE u.id = caller) IS DISTINCT FROM inv.email THEN
    RAISE EXCEPTION 'invitation_accept: email_mismatch' USING ERRCODE = 'SH403';
  END IF;
  joined := app.invitation_join(inv.id, invitation_accept.unconfirmed_ok, invitation_accept.request_id,
    invitation_accept.ip_hmac);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN joined;
END
$$;

ALTER FUNCTION app.invitation_accept(token_digest bytea, request_id text, ip_hmac bytea, unconfirmed_ok boolean) OWNER TO shoutory_definer;

-- Another person's invitation answers as an unknown id: an id is no secret.
CREATE FUNCTION app.invitation_accept_by_id(p_invitation uuid, request_id text, ip_hmac bytea) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  joined uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'invitation_accept', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' OR NOT EXISTS (SELECT 1 FROM app.invitations AS i
      JOIN auth."user" AS u ON lower(u.email) = i.email
      WHERE i.id = invitation_accept_by_id.p_invitation AND u.id = caller) THEN
    RAISE EXCEPTION 'invitation_accept: refused' USING ERRCODE = '42501';
  END IF;
  joined := app.invitation_join(invitation_accept_by_id.p_invitation, false, invitation_accept_by_id.request_id,
    invitation_accept_by_id.ip_hmac);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN joined;
END
$$;

ALTER FUNCTION app.invitation_accept_by_id(p_invitation uuid, request_id text, ip_hmac bytea) OWNER TO shoutory_definer;

-- The open invitations to the signed-in person's own confirmed address, which the person could accept now.
CREATE FUNCTION app.my_invitations() RETURNS TABLE(kind text, id uuid, name text, role text, role_name text, inviter text, expires_at timestamp with time zone)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
#variable_conflict use_column
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  mail text;
BEGIN
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' THEN
    RETURN;
  END IF;
  PERFORM set_config('app.job_purpose', 'my_invitations', true);
  SELECT lower(u.email) INTO mail FROM auth."user" AS u WHERE u.id = caller AND u.email_verified;
  RETURN QUERY
    SELECT f.* FROM (
      SELECT 'workspace'::text, i.id, w.name::text, ro.key::text,
          CASE WHEN ro.workspace_id IS NOT NULL THEN ro.name::text END,
          (SELECT u.name::text FROM auth."user" AS u WHERE u.id = i.invited_by), i.expires_at
        FROM app.invitations AS i JOIN app.roles AS ro ON ro.id = i.role_id
          JOIN app.workspaces AS w ON w.id = i.workspace_id
        WHERE i.email = mail AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > now()
          AND w.archived_at IS NULL AND ro.key <> 'owner' AND ro.archived_at IS NULL
          AND NOT app.user_suspended(i.invited_by)
          AND app.has_permission(i.workspace_id, i.invited_by, 'settings.manage')
          AND ro.permissions <@ app.member_permissions(i.workspace_id, i.invited_by)
          AND NOT EXISTS (SELECT 1 FROM app.workspace_members AS m
            WHERE m.workspace_id = i.workspace_id AND m.user_id = caller)
      UNION ALL
      SELECT 'organization'::text, i.id, o.name::text, i.org_role::text, NULL,
          (SELECT u.name::text FROM auth."user" AS u WHERE u.id = i.invited_by), i.expires_at
        FROM app.organization_invitations AS i JOIN app.organizations AS o ON o.id = i.organization_id
        WHERE i.email = mail AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > now()
          AND o.deletion_requested_at IS NULL AND NOT app.user_suspended(i.invited_by)
          AND EXISTS (SELECT 1 FROM app.organization_members AS m WHERE m.organization_id = i.organization_id
            AND m.user_id = i.invited_by AND m.org_role IN ('owner', 'admin'))
          AND NOT EXISTS (SELECT 1 FROM app.organization_members AS m
            WHERE m.organization_id = i.organization_id AND m.user_id = caller)
    ) AS f(kind, id, name, role, role_name, inviter, expires_at)
    ORDER BY f.expires_at, f.id LIMIT 100;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.my_invitations() OWNER TO shoutory_definer;

CREATE FUNCTION app.invitation_create(workspace_id uuid, email text, role_key text, expires_in interval, token_digest bytea, request_id text, ip_hmac bytea, link_shown boolean DEFAULT false) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $_$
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
    RAISE EXCEPTION 'invitation_create: rank_too_low' USING ERRCODE = 'SH403';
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
    RAISE EXCEPTION 'invitation_create: pending_invitation_cap' USING ERRCODE = '53400';
  END IF;
  INSERT INTO app.invitations (id, workspace_id, email, role_id, token_hash, expires_at, invited_by)
    VALUES (new_id, invitation_create.workspace_id, mail, want.id, invitation_create.token_digest, now() + span, caller);
  SELECT w.organization_id INTO org FROM app.workspaces AS w WHERE w.id = invitation_create.workspace_id;
  PERFORM app.audit_append(invitation_create.workspace_id, org, 'user', caller::text, 'invitation.created',
    'invitation', new_id::text, invitation_create.request_id, invitation_create.ip_hmac,
    jsonb_strip_nulls(jsonb_build_object('role', invitation_create.role_key,
      'link_shown', nullif(invitation_create.link_shown, false))));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN new_id;
END
$_$;

ALTER FUNCTION app.invitation_create(workspace_id uuid, email text, role_key text, expires_in interval, token_digest bytea, request_id text, ip_hmac bytea, link_shown boolean) OWNER TO shoutory_definer;

-- What the holder of a link reads before joining. It changes nothing; a link that ended tells only how it ended.
CREATE FUNCTION app.invitation_peek(p_kind text, p_digest bytea) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  inv record;
  company boolean := false;
BEGIN
  PERFORM set_config('app.job_purpose', 'invitation_peek', true);
  WITH found AS (
    SELECT i.email, w.name, ro.key AS role, CASE WHEN ro.workspace_id IS NOT NULL THEN ro.name END AS role_name,
        CASE WHEN i.accepted_at IS NOT NULL THEN 'used'
             WHEN i.revoked_at IS NOT NULL THEN 'revoked'
             WHEN i.expires_at <= now() THEN 'expired'
             -- Nobody joins a workspace that is archived, or one on its way to be deleted.
             WHEN w.archived_at IS NOT NULL OR w.deletion_requested_at IS NOT NULL OR EXISTS (
               SELECT 1 FROM app.organizations AS o
               WHERE o.id = w.organization_id AND o.deletion_requested_at IS NOT NULL) THEN 'revoked'
             WHEN app.user_suspended(i.invited_by)
               OR NOT app.has_permission(i.workspace_id, i.invited_by, 'settings.manage')
               OR NOT (ro.permissions <@ app.member_permissions(i.workspace_id, i.invited_by)) THEN 'revoked'
             ELSE 'live' END AS state
      FROM app.invitations AS i JOIN app.roles AS ro ON ro.id = i.role_id
        JOIN app.workspaces AS w ON w.id = i.workspace_id
      WHERE p_kind = 'workspace' AND i.token_hash = p_digest AND ro.key <> 'owner' AND ro.archived_at IS NULL
    UNION ALL
    SELECT i.email, o.name, i.org_role, NULL,
        CASE WHEN i.accepted_at IS NOT NULL THEN 'used'
             WHEN i.revoked_at IS NOT NULL THEN 'revoked'
             WHEN i.expires_at <= now() THEN 'expired'
             WHEN o.deletion_requested_at IS NOT NULL THEN 'revoked'
             WHEN app.user_suspended(i.invited_by) OR NOT EXISTS (SELECT 1 FROM app.organization_members AS m
                 WHERE m.organization_id = i.organization_id AND m.user_id = i.invited_by
                   AND m.org_role IN ('owner', 'admin')) THEN 'revoked'
             ELSE 'live' END
      FROM app.organization_invitations AS i JOIN app.organizations AS o ON o.id = i.organization_id
      WHERE p_kind = 'organization' AND i.token_hash = p_digest
  )
  SELECT f.*, count(*) OVER () AS matches INTO inv FROM found AS f LIMIT 1;
  IF inv.state = 'live' THEN
    company := EXISTS (SELECT 1 FROM app.organization_sso_domains AS d
      WHERE d.domain = app.sso_email_domain(inv.email) AND d.verified_at IS NOT NULL);
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  IF inv.matches IS DISTINCT FROM 1 THEN RETURN jsonb_build_object('state', 'unknown'); END IF;
  IF inv.state <> 'live' THEN RETURN jsonb_build_object('state', inv.state); END IF;
  RETURN jsonb_strip_nulls(jsonb_build_object('state', 'live', 'email', inv.email, 'name', inv.name,
    'role', inv.role, 'role_name', inv.role_name, 'company_domain', company));
END
$$;

ALTER FUNCTION app.invitation_peek(p_kind text, p_digest bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.invitation_revoke(workspace_id uuid, invitation_id uuid, request_id text, ip_hmac bytea) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  found_row record;
  org uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'invitation_revoke', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'invitation_revoke: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM app.tenancy_enter('invitation_revoke', invitation_revoke.workspace_id, caller, 4);
  SELECT i.accepted_at, i.revoked_at INTO found_row FROM app.invitations AS i
    WHERE i.id = invitation_revoke.invitation_id AND i.workspace_id = invitation_revoke.workspace_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'invitation_revoke: refused' USING ERRCODE = '42501'; END IF;
  IF found_row.accepted_at IS NOT NULL OR found_row.revoked_at IS NOT NULL THEN
    RAISE EXCEPTION 'invitation_revoke: invitation_already_ended' USING ERRCODE = 'SH409';
  END IF;
  UPDATE app.invitations AS i SET revoked_at = now() WHERE i.id = invitation_revoke.invitation_id;
  SELECT w.organization_id INTO org FROM app.workspaces AS w WHERE w.id = invitation_revoke.workspace_id;
  PERFORM app.audit_append(invitation_revoke.workspace_id, org, 'user', caller::text, 'invitation.revoked',
    'invitation', invitation_revoke.invitation_id::text, invitation_revoke.request_id, invitation_revoke.ip_hmac,
    '{}');
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.invitation_revoke(workspace_id uuid, invitation_id uuid, request_id text, ip_hmac bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.member_directory(workspace_id uuid, lim integer, after uuid) RETURNS TABLE(user_id uuid, name text, image text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  ids uuid[];
BEGIN
  PERFORM set_config('app.job_purpose', 'member_directory', true);
  IF app.principal_id() IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'member_directory refuses this caller' USING ERRCODE = '42501';
  END IF;
  IF member_directory.lim IS NULL OR member_directory.lim NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'member_directory: lim must be from 1 to 100' USING ERRCODE = '22023';
  END IF;
  SELECT array_agg(a.workspace_id) INTO ids FROM app.resolve_workspace_access() AS a;
  IF member_directory.workspace_id = ANY (ids) THEN
    RETURN QUERY
      SELECT m.user_id, u.name, u.image
      FROM app.workspace_members AS m
      JOIN auth."user" AS u ON u.id = m.user_id
      WHERE m.workspace_id = member_directory.workspace_id AND m.status = 'active'
        AND (member_directory.after IS NULL OR m.user_id > member_directory.after)
      ORDER BY m.user_id
      LIMIT member_directory.lim;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.member_directory(workspace_id uuid, lim integer, after uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.member_permissions(ws uuid, who uuid) RETURNS text[]
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  SELECT coalesce(array_agg(DISTINCT u.code ORDER BY u.code), ARRAY[]::text[])
  FROM (
    SELECT unnest(ro.permissions) AS code
      FROM app.workspace_members AS m JOIN app.roles AS ro ON ro.id = m.role_id
      WHERE m.workspace_id = ws AND m.user_id = who AND m.status = 'active'
    UNION
    SELECT unnest(app.admin_codes()) AS code
      WHERE EXISTS (SELECT 1 FROM app.workspaces AS w
        JOIN app.organization_members AS om ON om.organization_id = w.organization_id
        WHERE w.id = ws AND om.user_id = who AND om.org_role IN ('owner', 'admin'))
  ) AS u
$$;

ALTER FUNCTION app.member_permissions(ws uuid, who uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.member_remove(workspace_id uuid, user_id uuid, request_id text, ip_hmac bytea) RETURNS void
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
    PERFORM app.marked_close_open_requests(ARRAY[member_remove.workspace_id], member_remove.user_id);
  END IF;
  PERFORM app.agent_close_open_requests(ARRAY[member_remove.workspace_id], member_remove.user_id);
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

ALTER FUNCTION app.member_remove(workspace_id uuid, user_id uuid, request_id text, ip_hmac bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.member_role_set(workspace_id uuid, user_id uuid, role_key text, request_id text, ip_hmac bytea) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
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
    RAISE EXCEPTION 'member_role_set: owner_role_fixed' USING ERRCODE = 'SH403';
  ELSIF target.status <> 'active' THEN
    RAISE EXCEPTION 'member_role_set: refused' USING ERRCODE = '42501';
  END IF;
  IF member_role_set.role_key = 'owner' THEN
    SELECT ro.key INTO own_key FROM app.workspace_members AS m JOIN app.roles AS ro ON ro.id = m.role_id
      WHERE m.workspace_id = member_role_set.workspace_id AND m.user_id = caller AND m.status = 'active'
        AND ro.workspace_id IS NULL;
    IF own_key IS DISTINCT FROM 'owner' THEN
      RAISE EXCEPTION 'member_role_set: owner_transfer_only' USING ERRCODE = 'SH403';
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
      RAISE EXCEPTION 'member_role_set: rank_too_low' USING ERRCODE = 'SH403';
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

ALTER FUNCTION app.member_role_set(workspace_id uuid, user_id uuid, role_key text, request_id text, ip_hmac bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.member_needs_approval_set(workspace_id uuid, user_id uuid, needs_approval boolean, request_id text, ip_hmac bytea) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  target record;
  org uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'member_needs_approval_set', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user'
     OR member_needs_approval_set.needs_approval IS NULL THEN
    RAISE EXCEPTION 'member_needs_approval_set: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM app.tenancy_enter('member_needs_approval_set', member_needs_approval_set.workspace_id, caller, 4);
  -- Rank alone would let a custom role through.
  IF NOT (app.admin_codes() <@ app.member_permissions(member_needs_approval_set.workspace_id, caller)) THEN
    RAISE EXCEPTION 'member_needs_approval_set: admin_required' USING ERRCODE = 'SH403';
  END IF;
  SELECT m.id, m.needs_approval INTO target FROM app.workspace_members AS m
    WHERE m.workspace_id = member_needs_approval_set.workspace_id AND m.user_id = member_needs_approval_set.user_id;
  IF target.id IS NULL THEN RAISE EXCEPTION 'member_needs_approval_set: refused' USING ERRCODE = '42501'; END IF;
  IF app.admin_codes()
     <@ app.member_permissions(member_needs_approval_set.workspace_id, member_needs_approval_set.user_id) THEN
    RAISE EXCEPTION 'member_needs_approval_set: approval_never_needed' USING ERRCODE = 'SH403';
  END IF;
  IF target.needs_approval IS DISTINCT FROM member_needs_approval_set.needs_approval THEN
    UPDATE app.workspace_members AS m SET needs_approval = member_needs_approval_set.needs_approval
      WHERE m.id = target.id;
    PERFORM app.approval_recheck_deciders(member_needs_approval_set.workspace_id);
    SELECT w.organization_id INTO org FROM app.workspaces AS w WHERE w.id = member_needs_approval_set.workspace_id;
    PERFORM app.audit_append(member_needs_approval_set.workspace_id, org, 'user', caller::text,
      'member.approval_requirement_changed', 'member', member_needs_approval_set.user_id::text,
      member_needs_approval_set.request_id, member_needs_approval_set.ip_hmac,
      jsonb_build_object('from', target.needs_approval, 'to', member_needs_approval_set.needs_approval));
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.member_needs_approval_set(workspace_id uuid, user_id uuid, needs_approval boolean, request_id text, ip_hmac bytea) OWNER TO shoutory_definer;

-- After a restore a workspace or an organization can be left with no Owner. The server's console names one of its own
-- members; no role of the running app may call these two.
CREATE FUNCTION app.workspace_owner_set(p_workspace uuid, p_email text) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  org uuid;
  member record;
  outcome text;
BEGIN
  PERFORM set_config('app.job_purpose', 'workspace_owner_set', true);
  PERFORM app.tenancy_lock(p_workspace);
  SELECT w.organization_id INTO org FROM app.workspaces AS w WHERE w.id = p_workspace;
  SELECT m.id, m.user_id INTO member FROM app.workspace_members AS m
    JOIN auth."user" AS u ON u.id = m.user_id
    WHERE m.workspace_id = p_workspace AND u.email = lower(p_email) AND m.status = 'active';
  outcome := CASE
    WHEN org IS NULL THEN 'unknown'
    WHEN EXISTS (SELECT 1 FROM app.workspace_members AS m
        WHERE m.workspace_id = p_workspace
          AND m.role_id = (SELECT w.id FROM app.role_by_key(p_workspace, 'owner') AS w)) THEN 'has_owner'
    WHEN member.id IS NULL THEN 'not_member'
    ELSE 'ok' END;
  IF outcome = 'ok' THEN
    UPDATE app.workspace_members AS m SET needs_approval = false,
        role_id = (SELECT w.id FROM app.role_by_key(p_workspace, 'owner') AS w)
      WHERE m.id = member.id;
    PERFORM app.approval_recheck_deciders(p_workspace);
    PERFORM app.audit_append(p_workspace, org, 'job', 'console', 'workspace.owner_set', 'member',
      member.user_id::text, NULL, NULL, '{}');
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN outcome;
END
$$;

ALTER FUNCTION app.workspace_owner_set(p_workspace uuid, p_email text) OWNER TO shoutory_definer;

CREATE FUNCTION app.organization_owner_set(p_organization uuid, p_email text) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  found uuid;
  member uuid;
  outcome text;
BEGIN
  PERFORM set_config('app.job_purpose', 'organization_owner_set', true);
  SELECT o.id INTO found FROM app.organizations AS o WHERE o.id = p_organization FOR NO KEY UPDATE;
  SELECT m.user_id INTO member FROM app.organization_members AS m JOIN auth."user" AS u ON u.id = m.user_id
    WHERE m.organization_id = p_organization AND u.email = lower(p_email);
  outcome := CASE
    WHEN found IS NULL THEN 'unknown'
    WHEN EXISTS (SELECT 1 FROM app.organization_members AS m
        WHERE m.organization_id = p_organization AND m.org_role = 'owner') THEN 'has_owner'
    WHEN member IS NULL THEN 'not_member'
    ELSE 'ok' END;
  IF outcome = 'ok' THEN
    UPDATE app.organization_members AS m SET org_role = 'owner', org_role_manual = true
      WHERE m.organization_id = p_organization AND m.user_id = member;
    PERFORM app.audit_append(NULL, p_organization, 'job', 'console', 'organization.owner_set', 'member',
      member::text, NULL, NULL, '{}');
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN outcome;
END
$$;

ALTER FUNCTION app.organization_owner_set(p_organization uuid, p_email text) OWNER TO shoutory_definer;

CREATE FUNCTION app.my_organizations(lim integer, after uuid) RETURNS TABLE(organization_id uuid, name text, slug text, type text, org_role text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
BEGIN
  PERFORM set_config('app.job_purpose', 'my_organizations', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'my_organizations refuses this caller' USING ERRCODE = '42501';
  END IF;
  IF my_organizations.lim IS NULL OR my_organizations.lim NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'my_organizations: lim must be from 1 to 100' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
    SELECT o.id, o.name, o.slug, o.type, m.org_role
    FROM app.organization_members AS m
    JOIN app.organizations AS o ON o.id = m.organization_id
    WHERE m.user_id = caller AND (my_organizations.after IS NULL OR o.id > my_organizations.after)
    ORDER BY o.id
    LIMIT my_organizations.lim;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.my_organizations(lim integer, after uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.my_workspaces(lim integer, after uuid) RETURNS TABLE(workspace_id uuid, organization_id uuid, name text, slug text, role_key text, archived_at timestamp with time zone, avatar uuid, organization_type text, role_name text, permissions text[], needs_approval boolean, restore_hold_at timestamp with time zone)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'my_workspaces', true);
  IF app.principal_id() IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'my_workspaces refuses this caller' USING ERRCODE = '42501';
  END IF;
  IF my_workspaces.lim IS NULL OR my_workspaces.lim NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'my_workspaces: lim must be from 1 to 100' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
    SELECT w.id, w.organization_id, w.name, w.slug, a.role_key, w.archived_at, w.avatar, o.type, a.role_name,
           -- A stored mark on someone who holds the admin codes is ignored, as `approval_marked` ignores it.
           a.permissions, coalesce(m.needs_approval, false) AND NOT (SELECT app.admin_codes()) <@ a.permissions,
           w.restore_hold_at
    FROM app.resolve_workspace_access() AS a
    JOIN app.workspaces AS w ON w.id = a.workspace_id
    JOIN app.organizations AS o ON o.id = w.organization_id
    LEFT JOIN app.workspace_members AS m ON m.workspace_id = w.id AND m.user_id = app.principal_id()
    WHERE my_workspaces.after IS NULL OR w.id > my_workspaces.after
    ORDER BY w.id
    LIMIT my_workspaces.lim;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.my_workspaces(lim integer, after uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.organization_create(name text, type text, request_id text, ip_hmac bytea, bucket_key text, key uuid) RETURNS TABLE(id uuid, replayed boolean)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
#variable_conflict use_column
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  new_id uuid;
  owned integer;
  spent record;
  prev record;
BEGIN
  PERFORM set_config('app.job_purpose', 'organization_create', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'organization_create refuses this caller' USING ERRCODE = '42501';
  END IF;
  -- Without mail a person signs in unconfirmed; only one an invitation brought in may make an organization.
  IF NOT EXISTS (SELECT 1 FROM auth."user" AS u WHERE u.id = caller AND (u.email_verified OR EXISTS (
       SELECT 1 FROM app.user_profiles AS p WHERE p.user_id = u.id AND p.joined_by_link_at IS NOT NULL))) THEN
    RAISE EXCEPTION 'organization_create: email_unverified' USING ERRCODE = 'SH403';
  END IF;
  IF organization_create.key IS NOT NULL AND uuid_extract_version(organization_create.key) IS DISTINCT FROM 7 THEN
    RAISE EXCEPTION 'organization_create: the key is a UUIDv7' USING ERRCODE = '22023';
  END IF;
  new_id := coalesce(organization_create.key, uuidv7());
  LOOP
    SELECT o.name, o.type, EXISTS (SELECT 1 FROM app.organization_members AS m
        WHERE m.organization_id = o.id AND m.user_id = caller AND m.org_role = 'owner') AS mine
      INTO prev FROM app.organizations AS o WHERE o.id = new_id;
    IF FOUND THEN
      IF prev.name IS DISTINCT FROM organization_create.name OR prev.type IS DISTINCT FROM organization_create.type
         OR NOT prev.mine THEN
        RAISE EXCEPTION 'organization_create: idempotency_key_reused' USING ERRCODE = 'SH422';
      END IF;
      PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
      RETURN QUERY SELECT new_id, true;
      RETURN;
    END IF;
    BEGIN
      INSERT INTO app.organizations (id, name, slug, type)
        VALUES (new_id, organization_create.name, 'o-' || replace(new_id::text, '-', ''), organization_create.type);
      EXIT;
    EXCEPTION WHEN unique_violation THEN
      -- A twin with the same key committed first (the insert waited for it); the next pass reads it.
    END;
  END LOOP;
  -- Taken only by the call that inserts, so a twin that replays spends nothing.
  SELECT t.allowed, t.retry_after_seconds INTO spent
    FROM app.bucket_take(organization_create.bucket_key, 'tenant_create', 1) AS t;
  IF NOT spent.allowed THEN
    RAISE EXCEPTION 'organization_create: rate_limited' USING ERRCODE = 'SH429',
      DETAIL = format('retry after %s seconds', spent.retry_after_seconds);
  END IF;
  INSERT INTO app.organization_members (organization_id, user_id, org_role) VALUES (new_id, caller, 'owner');
  PERFORM app.audit_append(NULL, new_id, 'user', caller::text, 'organization.created', 'organization', new_id::text,
    organization_create.request_id, organization_create.ip_hmac, '{}');
  SELECT count(*) INTO owned FROM app.organization_members AS m WHERE m.user_id = caller AND m.org_role = 'owner';
  IF owned > 20 THEN
    RAISE EXCEPTION 'organization_create: owned_organization_cap' USING ERRCODE = '53400';
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN QUERY SELECT new_id, false;
END
$$;

ALTER FUNCTION app.organization_create(name text, type text, request_id text, ip_hmac bytea, bucket_key text, key uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.organization_deletion_state(p_organization uuid) RETURNS timestamp with time zone
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  requested timestamptz;
BEGIN
  PERFORM set_config('app.job_purpose', 'deletion_request', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' OR NOT EXISTS (
       SELECT 1 FROM app.organization_members AS m
       WHERE m.organization_id = p_organization AND m.user_id = caller AND m.org_role = 'owner') THEN
    RAISE EXCEPTION 'organization_deletion_state: refused' USING ERRCODE = '42501';
  END IF;
  SELECT x.deletion_requested_at INTO requested FROM app.organizations AS x WHERE x.id = p_organization;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN requested;
END
$$;

ALTER FUNCTION app.organization_deletion_state(p_organization uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.organization_invitation_join(p_invitation uuid, unconfirmed_ok boolean, request_id text, ip_hmac bytea) RETURNS uuid
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  caller constant uuid := app.principal_id();
  inv record;
  me record;
  st record;
  reason text;
  consumed integer;
BEGIN
  SELECT i.id, i.organization_id AS org, i.invited_by, i.org_role INTO inv
    FROM app.organization_invitations AS i WHERE i.id = organization_invitation_join.p_invitation;
  IF inv.id IS NULL THEN
    RAISE EXCEPTION 'organization_invitation_accept: refused' USING ERRCODE = '42501';
  END IF;
  SELECT u.email_verified INTO me FROM auth."user" AS u WHERE u.id = caller;
  IF NOT me.email_verified AND unconfirmed_ok IS NOT TRUE THEN
    RAISE EXCEPTION 'organization_invitation_accept: email_unverified' USING ERRCODE = 'SH403';
  END IF;
  PERFORM 1 FROM app.organizations AS o WHERE o.id = inv.org FOR NO KEY UPDATE;
  SELECT i.accepted_at, i.revoked_at, i.expires_at INTO st FROM app.organization_invitations AS i
    WHERE i.id = inv.id;
  reason := CASE
    WHEN st.accepted_at IS NOT NULL THEN 'used'
    WHEN st.revoked_at IS NOT NULL THEN 'revoked'
    WHEN st.expires_at <= now() THEN 'expired'
    -- An organization on its way to be deleted takes nobody new.
    WHEN EXISTS (SELECT 1 FROM app.organizations AS o WHERE o.id = inv.org AND o.deletion_requested_at IS NOT NULL)
      THEN 'revoked'
    WHEN app.user_suspended(inv.invited_by) OR NOT EXISTS (SELECT 1 FROM app.organization_members AS m
        WHERE m.organization_id = inv.org AND m.user_id = inv.invited_by AND m.org_role IN ('owner', 'admin'))
      THEN 'revoked' END;
  IF reason IS NOT NULL THEN
    RAISE EXCEPTION 'organization_invitation_accept: %', reason USING ERRCODE = 'SH410';
  END IF;
  IF EXISTS (SELECT 1 FROM app.organization_members AS m WHERE m.organization_id = inv.org AND m.user_id = caller) THEN
    RAISE EXCEPTION 'organization_invitation_accept: already_member' USING ERRCODE = 'SH409';
  END IF;
  UPDATE app.organization_invitations AS i SET accepted_at = now(), accepted_by = caller
    WHERE i.id = inv.id AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > now();
  GET DIAGNOSTICS consumed = ROW_COUNT;
  IF consumed <> 1 THEN RAISE EXCEPTION 'organization_invitation_accept: used' USING ERRCODE = 'SH410'; END IF;
  INSERT INTO app.organization_members (organization_id, user_id, org_role, org_role_manual)
    VALUES (inv.org, caller, inv.org_role, true);
  IF NOT me.email_verified THEN
    INSERT INTO app.user_profiles (user_id, joined_by_link_at) VALUES (caller, now())
      ON CONFLICT ON CONSTRAINT user_profiles_pkey
      DO UPDATE SET joined_by_link_at = coalesce(app.user_profiles.joined_by_link_at, EXCLUDED.joined_by_link_at);
  END IF;
  PERFORM app.audit_append(NULL, inv.org, 'user', caller::text, 'organization.invitation_accepted',
    'organization_invitation', inv.id::text, organization_invitation_join.request_id,
    organization_invitation_join.ip_hmac, jsonb_build_object('role', inv.org_role));
  RETURN inv.org;
END
$$;

ALTER FUNCTION app.organization_invitation_join(p_invitation uuid, unconfirmed_ok boolean, request_id text, ip_hmac bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.organization_invitation_accept(token_digest bytea, request_id text, ip_hmac bytea, unconfirmed_ok boolean DEFAULT false) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  inv record;
  joined uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'organization_invitation_accept', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'organization_invitation_accept: refused' USING ERRCODE = '42501';
  END IF;
  SELECT i.id, i.email INTO inv
    FROM app.organization_invitations AS i WHERE i.token_hash = organization_invitation_accept.token_digest;
  IF inv.id IS NULL
     OR (SELECT count(*) FROM app.organization_invitations AS i
         WHERE i.token_hash = organization_invitation_accept.token_digest) <> 1 THEN
    RAISE EXCEPTION 'organization_invitation_accept: refused' USING ERRCODE = '42501';
  END IF;
  IF (SELECT lower(u.email) FROM auth."user" AS u WHERE u.id = caller) IS DISTINCT FROM inv.email THEN
    RAISE EXCEPTION 'organization_invitation_accept: email_mismatch' USING ERRCODE = 'SH403';
  END IF;
  joined := app.organization_invitation_join(inv.id, organization_invitation_accept.unconfirmed_ok,
    organization_invitation_accept.request_id, organization_invitation_accept.ip_hmac);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN joined;
END
$$;

ALTER FUNCTION app.organization_invitation_accept(token_digest bytea, request_id text, ip_hmac bytea, unconfirmed_ok boolean) OWNER TO shoutory_definer;

CREATE FUNCTION app.organization_invitation_accept_by_id(p_invitation uuid, request_id text, ip_hmac bytea) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  joined uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'organization_invitation_accept', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' OR NOT EXISTS (
      SELECT 1 FROM app.organization_invitations AS i JOIN auth."user" AS u ON lower(u.email) = i.email
      WHERE i.id = organization_invitation_accept_by_id.p_invitation AND u.id = caller) THEN
    RAISE EXCEPTION 'organization_invitation_accept: refused' USING ERRCODE = '42501';
  END IF;
  joined := app.organization_invitation_join(organization_invitation_accept_by_id.p_invitation, false,
    organization_invitation_accept_by_id.request_id, organization_invitation_accept_by_id.ip_hmac);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN joined;
END
$$;

ALTER FUNCTION app.organization_invitation_accept_by_id(p_invitation uuid, request_id text, ip_hmac bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.organization_invitation_create(organization_id uuid, email text, org_role text, expires_in interval, token_digest bytea, request_id text, ip_hmac bytea, link_shown boolean DEFAULT false) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $_$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  mail constant text := lower(organization_invitation_create.email);
  span constant interval := coalesce(organization_invitation_create.expires_in, interval '48 hours');
  new_id constant uuid := uuidv7();
  mine text;
BEGIN
  PERFORM set_config('app.job_purpose', 'organization_invitation_create', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'organization_invitation_create: refused' USING ERRCODE = '42501';
  END IF;
  SELECT m.org_role INTO mine FROM app.organization_members AS m
    WHERE m.organization_id = organization_invitation_create.organization_id AND m.user_id = caller;
  IF mine IS NULL OR mine NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION 'organization_invitation_create: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM app.organizations AS o WHERE o.id = organization_invitation_create.organization_id
    FOR NO KEY UPDATE;
  IF organization_invitation_create.org_role = 'owner' THEN
    RAISE EXCEPTION 'organization_invitation_create: rank_too_low' USING ERRCODE = 'SH403';
  ELSIF organization_invitation_create.org_role IS NULL
        OR organization_invitation_create.org_role NOT IN ('admin', 'member', 'billing')
        OR span NOT BETWEEN interval '1 hour' AND interval '14 days' OR mail !~ '^[^@[:space:]]+@[^@[:space:]]+$'
        OR char_length(mail) > 254 OR octet_length(organization_invitation_create.token_digest) IS DISTINCT FROM 32 THEN
    RAISE EXCEPTION 'organization_invitation_create: the role, expires_in, email or token_digest is out of range'
      USING ERRCODE = '22023';
  END IF;
  UPDATE app.organization_invitations AS i SET revoked_at = now()
    WHERE i.organization_id = organization_invitation_create.organization_id AND i.email = mail
      AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at <= now();
  IF EXISTS (SELECT 1 FROM app.organization_invitations AS i
             WHERE i.organization_id = organization_invitation_create.organization_id AND i.email = mail
               AND i.accepted_at IS NULL AND i.revoked_at IS NULL) THEN
    RAISE EXCEPTION 'organization_invitation_create: pending_duplicate' USING ERRCODE = 'SH409';
  END IF;
  IF (SELECT count(*) FROM app.organization_invitations AS i
      WHERE i.organization_id = organization_invitation_create.organization_id AND i.accepted_at IS NULL
        AND i.revoked_at IS NULL AND i.expires_at > now()) >= 100 THEN
    RAISE EXCEPTION 'organization_invitation_create: pending_invitation_cap' USING ERRCODE = '53400';
  END IF;
  INSERT INTO app.organization_invitations (id, organization_id, email, org_role, token_hash, expires_at, invited_by)
    VALUES (new_id, organization_invitation_create.organization_id, mail, organization_invitation_create.org_role,
      organization_invitation_create.token_digest, now() + span, caller);
  PERFORM app.audit_append(NULL, organization_invitation_create.organization_id, 'user', caller::text,
    'organization.invitation_created', 'organization_invitation', new_id::text,
    organization_invitation_create.request_id, organization_invitation_create.ip_hmac,
    jsonb_strip_nulls(jsonb_build_object('role', organization_invitation_create.org_role,
      'link_shown', nullif(organization_invitation_create.link_shown, false))));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN new_id;
END
$_$;

ALTER FUNCTION app.organization_invitation_create(organization_id uuid, email text, org_role text, expires_in interval, token_digest bytea, request_id text, ip_hmac bytea, link_shown boolean) OWNER TO shoutory_definer;

CREATE FUNCTION app.organization_invitation_list(p_org uuid, p_limit integer, p_after uuid) RETURNS TABLE(id uuid, email text, org_role text, expires_at timestamp with time zone)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
BEGIN
  PERFORM set_config('app.job_purpose', 'organization_invitation_list', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' OR NOT EXISTS (
       SELECT 1 FROM app.organization_members AS m
       WHERE m.organization_id = p_org AND m.user_id = caller AND m.org_role IN ('owner', 'admin')) THEN
    RAISE EXCEPTION 'organization_invitation_list: refused' USING ERRCODE = '42501';
  END IF;
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'organization_invitation_list: the limit is from 1 to 100' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
    SELECT i.id, i.email, i.org_role, i.expires_at FROM app.organization_invitations AS i
      WHERE i.organization_id = p_org AND i.accepted_at IS NULL AND i.revoked_at IS NULL
        AND (p_after IS NULL OR i.id > p_after)
      ORDER BY i.id LIMIT p_limit;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.organization_invitation_list(p_org uuid, p_limit integer, p_after uuid) OWNER TO shoutory_definer;

-- A new link for the same person: the old one ends and one with its role and length takes its place, expired or not.
CREATE FUNCTION app.organization_invitation_reissue(organization_id uuid, invitation_id uuid, token_digest bytea, request_id text, ip_hmac bytea) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  old record;
  new_id uuid;
BEGIN
  -- Refuses anyone but an owner or admin, and an invitation already used or withdrawn.
  PERFORM app.organization_invitation_revoke(organization_invitation_reissue.organization_id,
    organization_invitation_reissue.invitation_id, organization_invitation_reissue.request_id,
    organization_invitation_reissue.ip_hmac);
  PERFORM set_config('app.job_purpose', 'organization_invitation_reissue', true);
  SELECT i.email, i.org_role,
      least(greatest(round(extract(epoch FROM i.expires_at - uuid_extract_timestamp(i.id))), 3600), 1209600) AS seconds
    INTO old FROM app.organization_invitations AS i WHERE i.id = organization_invitation_reissue.invitation_id;
  new_id := app.organization_invitation_create(organization_invitation_reissue.organization_id, old.email,
    old.org_role, make_interval(secs => old.seconds), organization_invitation_reissue.token_digest,
    organization_invitation_reissue.request_id, organization_invitation_reissue.ip_hmac, true);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN jsonb_build_object('id', new_id, 'email', old.email, 'org_role', old.org_role);
END
$$;

ALTER FUNCTION app.organization_invitation_reissue(organization_id uuid, invitation_id uuid, token_digest bytea, request_id text, ip_hmac bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.organization_invitation_revoke(organization_id uuid, invitation_id uuid, request_id text, ip_hmac bytea) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  mine text;
  found_row record;
BEGIN
  PERFORM set_config('app.job_purpose', 'organization_invitation_revoke', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'organization_invitation_revoke: refused' USING ERRCODE = '42501';
  END IF;
  SELECT m.org_role INTO mine FROM app.organization_members AS m
    WHERE m.organization_id = organization_invitation_revoke.organization_id AND m.user_id = caller;
  IF mine IS NULL OR mine NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION 'organization_invitation_revoke: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM app.organizations AS o WHERE o.id = organization_invitation_revoke.organization_id
    FOR NO KEY UPDATE;
  SELECT i.accepted_at, i.revoked_at INTO found_row FROM app.organization_invitations AS i
    WHERE i.id = organization_invitation_revoke.invitation_id
      AND i.organization_id = organization_invitation_revoke.organization_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'organization_invitation_revoke: refused' USING ERRCODE = '42501'; END IF;
  IF found_row.accepted_at IS NOT NULL OR found_row.revoked_at IS NOT NULL THEN
    RAISE EXCEPTION 'organization_invitation_revoke: invitation_already_ended' USING ERRCODE = 'SH409';
  END IF;
  UPDATE app.organization_invitations AS i SET revoked_at = now()
    WHERE i.id = organization_invitation_revoke.invitation_id;
  PERFORM app.audit_append(NULL, organization_invitation_revoke.organization_id, 'user', caller::text,
    'organization.invitation_revoked', 'organization_invitation', organization_invitation_revoke.invitation_id::text,
    organization_invitation_revoke.request_id, organization_invitation_revoke.ip_hmac, '{}');
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.organization_invitation_revoke(organization_id uuid, invitation_id uuid, request_id text, ip_hmac bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.organization_member_list(p_org uuid, p_limit integer, p_after uuid) RETURNS TABLE(user_id uuid, name text, image text, org_role text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
BEGIN
  PERFORM set_config('app.job_purpose', 'organization_member_list', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' OR NOT EXISTS (
       SELECT 1 FROM app.organization_members AS m
       WHERE m.organization_id = p_org AND m.user_id = caller AND m.org_role IN ('owner', 'admin')) THEN
    RAISE EXCEPTION 'organization_member_list: refused' USING ERRCODE = '42501';
  END IF;
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'organization_member_list: the limit is from 1 to 100' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
    SELECT m.user_id, u.name, u.image, m.org_role
      FROM app.organization_members AS m JOIN auth."user" AS u ON u.id = m.user_id
      WHERE m.organization_id = p_org AND (p_after IS NULL OR m.user_id > p_after)
      ORDER BY m.user_id LIMIT p_limit;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.organization_member_list(p_org uuid, p_limit integer, p_after uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.organization_member_remove(organization_id uuid, user_id uuid, request_id text, ip_hmac bytea) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  leaving constant boolean := organization_member_remove.user_id = caller;
  mine text;
  theirs text;
  spaces uuid[];
  space uuid;
  held_key text;
  grants_ended jsonb;
BEGIN
  PERFORM set_config('app.job_purpose', 'organization_member_remove', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'organization_member_remove: refused' USING ERRCODE = '42501';
  END IF;
  SELECT m.org_role INTO mine FROM app.organization_members AS m
    WHERE m.organization_id = organization_member_remove.organization_id AND m.user_id = caller;
  IF mine IS NULL OR (mine NOT IN ('owner', 'admin') AND NOT leaving) THEN
    RAISE EXCEPTION 'organization_member_remove: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM app.organizations AS o WHERE o.id = organization_member_remove.organization_id FOR NO KEY UPDATE;
  SELECT m.org_role INTO theirs FROM app.organization_members AS m
    WHERE m.organization_id = organization_member_remove.organization_id
      AND m.user_id = organization_member_remove.user_id;
  IF theirs IS NULL THEN
    RAISE EXCEPTION 'organization_member_remove: refused' USING ERRCODE = '42501';
  ELSIF theirs = 'owner' AND leaving AND (SELECT count(*) FROM app.organization_members AS m
        WHERE m.organization_id = organization_member_remove.organization_id AND m.org_role = 'owner') = 1 THEN
    RAISE EXCEPTION 'organization_member_remove: last_owner' USING ERRCODE = 'SH409';
  ELSIF theirs = 'owner' AND mine <> 'owner' THEN
    RAISE EXCEPTION 'organization_member_remove: owner_not_removable' USING ERRCODE = 'SH403';
  ELSIF theirs = 'admin' AND mine <> 'owner' AND NOT leaving THEN
    RAISE EXCEPTION 'organization_member_remove: rank_too_low' USING ERRCODE = 'SH403';
  END IF;
  -- With a domain enforced, the one Owner left who can sign in by password and code stays.
  IF theirs = 'owner' AND EXISTS (SELECT 1 FROM app.organization_sso_domains AS d
        WHERE d.organization_id = organization_member_remove.organization_id AND d.enforced)
     AND app.sso_break_glass_ok(organization_member_remove.organization_id, NULL)
     AND NOT app.sso_break_glass_ok(organization_member_remove.organization_id, organization_member_remove.user_id) THEN
    RAISE EXCEPTION 'organization_member_remove: no_break_glass' USING ERRCODE = 'SH409';
  END IF;
  -- workspace_create refuses a hundred-and-first workspace in an organization, so the loops below never meet more.
  spaces := ARRAY(SELECT w.id FROM app.workspaces AS w
    WHERE w.organization_id = organization_member_remove.organization_id ORDER BY w.id LIMIT 101);
  IF cardinality(spaces) > 100 THEN
    RAISE EXCEPTION 'organization_member_remove: workspace_cap' USING ERRCODE = '53400';
  END IF;
  FOREACH space IN ARRAY spaces LOOP
    PERFORM 1 FROM app.workspaces AS w WHERE w.id = space FOR NO KEY UPDATE;
    IF EXISTS (SELECT 1 FROM app.workspace_members AS m
               WHERE m.workspace_id = space AND m.user_id = organization_member_remove.user_id
                 AND m.role_id = (SELECT w.id FROM app.role_by_key(space, 'owner') AS w)) THEN
      RAISE EXCEPTION 'organization_member_remove: workspace_owner' USING ERRCODE = 'SH409';
    END IF;
  END LOOP;
  PERFORM app.api_keys_revoke_all(organization_member_remove.user_id, organization_member_remove.organization_id);
  grants_ended := (SELECT coalesce(jsonb_agg(to_jsonb(r)), '[]'::jsonb)
    FROM app.revoke_member_oauth_grants(organization_member_remove.user_id, NULL, organization_member_remove.organization_id) AS r);
  PERFORM app.marked_stop_sources(
    ARRAY(SELECT s FROM unnest(spaces) AS s WHERE app.approval_marked(s, organization_member_remove.user_id)),
    organization_member_remove.user_id);
  PERFORM app.marked_close_open_requests(
    ARRAY(SELECT s FROM unnest(spaces) AS s WHERE app.approval_marked(s, organization_member_remove.user_id)),
    organization_member_remove.user_id);
  PERFORM app.agent_close_open_requests(spaces, organization_member_remove.user_id);
  -- In each workspace the person leaves exactly as a workspace removal or a leave does: the row goes, the open
  -- requests ask again whether their step still has someone, and the workspace's own log records it.
  FOREACH space IN ARRAY spaces LOOP
    SELECT ro.key INTO held_key FROM app.workspace_members AS m JOIN app.roles AS ro ON ro.id = m.role_id
      WHERE m.workspace_id = space AND m.user_id = organization_member_remove.user_id;
    CONTINUE WHEN NOT FOUND;
    DELETE FROM app.workspace_members AS m
      WHERE m.workspace_id = space AND m.user_id = organization_member_remove.user_id;
    PERFORM app.approval_recheck_deciders(space);
    PERFORM app.audit_append(space, organization_member_remove.organization_id, 'user', caller::text,
      CASE WHEN leaving THEN 'member.left' ELSE 'member.removed' END, 'member',
      organization_member_remove.user_id::text, organization_member_remove.request_id,
      organization_member_remove.ip_hmac, jsonb_build_object('role', held_key));
  END LOOP;
  DELETE FROM app.sso_session_tokens AS k USING auth.session AS s
    WHERE k.organization_id = organization_member_remove.organization_id AND s.id = k.session_id
      AND s.user_id = organization_member_remove.user_id;
  DELETE FROM app.organization_members AS m
    WHERE m.organization_id = organization_member_remove.organization_id
      AND m.user_id = organization_member_remove.user_id;
  PERFORM set_config('app.job_purpose', 'organization_member_remove', true);
  INSERT INTO app.outbox (workspace_id, type, payload)
    VALUES (NULL, 'auth.sessions_revoke', jsonb_build_object('user_id', organization_member_remove.user_id));
  PERFORM app.audit_append(e.workspace_id, organization_member_remove.organization_id, 'user', caller::text,
      'oauth.grant_revoked', 'oauth_grant', e.grant_id::text, organization_member_remove.request_id,
      organization_member_remove.ip_hmac, jsonb_build_object('client_id', e.client_id))
    FROM jsonb_to_recordset(grants_ended) AS e (grant_id uuid, client_id text, workspace_id uuid);
  PERFORM app.audit_append(NULL, organization_member_remove.organization_id, 'user', caller::text,
    'organization.member_removed', 'member', organization_member_remove.user_id::text,
    organization_member_remove.request_id, organization_member_remove.ip_hmac,
    jsonb_build_object('role', theirs));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.organization_member_remove(organization_id uuid, user_id uuid, request_id text, ip_hmac bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.organization_owner_guard() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  orgs constant uuid[] := CASE TG_OP
    WHEN 'DELETE' THEN ARRAY[OLD.organization_id]
    WHEN 'INSERT' THEN ARRAY[NEW.organization_id]
    ELSE ARRAY[OLD.organization_id, NEW.organization_id] END;
  orphan uuid;
BEGIN
  -- A restored copy erases the person again even where that leaves an organization without an owner.
  IF TG_OP = 'DELETE' AND app.principal_kind() = 'job' AND prior = 'erasure_replay' THEN
    RETURN NULL;
  END IF;
  PERFORM set_config('app.job_purpose', 'organization_owner_guard', true);
  SELECT g.id INTO orphan FROM unnest(orgs) AS g (id)
    -- A personal organization being erased with its person goes without an owner until it is purged.
    WHERE EXISTS (SELECT 1 FROM app.organizations AS o
        WHERE o.id = g.id AND NOT (o.type = 'personal' AND o.deletion_requested_at IS NOT NULL))
      AND NOT EXISTS (SELECT 1 FROM app.organization_members AS m WHERE m.organization_id = g.id AND m.org_role = 'owner')
    LIMIT 1;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  IF orphan IS NOT NULL THEN
    RAISE EXCEPTION 'organization % must keep an owner', orphan USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END
$$;

ALTER FUNCTION app.organization_owner_guard() OWNER TO shoutory_definer;

CREATE FUNCTION app.organization_salt_ensure(organization_id uuid, candidate bytea) RETURNS bytea
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  held bytea;
BEGIN
  PERFORM set_config('app.job_purpose', 'organization_salt_ensure', true);
  PERFORM app.sso_owner_guard('organization_salt_ensure', organization_salt_ensure.organization_id);
  IF octet_length(organization_salt_ensure.candidate) IS DISTINCT FROM 32 THEN
    RAISE EXCEPTION 'organization_salt_ensure: the salt must be 32 bytes' USING ERRCODE = '22023';
  END IF;
  INSERT INTO app.organization_key_salts (organization_id, salt)
    VALUES (organization_salt_ensure.organization_id, organization_salt_ensure.candidate)
    ON CONFLICT ON CONSTRAINT organization_key_salts_pkey DO NOTHING;
  SELECT s.salt INTO held FROM app.organization_key_salts AS s
    WHERE s.organization_id = organization_salt_ensure.organization_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN held;
END
$$;

ALTER FUNCTION app.organization_salt_ensure(organization_id uuid, candidate bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.organization_sender_mark(organization_id uuid, address text, verified boolean, request_id text, ip_hmac bytea) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  changed integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'organization_sender_mark', true);
  PERFORM app.branding_org_guard('organization_sender_mark', organization_sender_mark.organization_id);
  UPDATE app.organization_branding AS b
    SET sender_verified_at = CASE WHEN organization_sender_mark.verified THEN clock_timestamp() END
    WHERE b.organization_id = organization_sender_mark.organization_id
      AND b.sender_address = organization_sender_mark.address;
  GET DIAGNOSTICS changed = ROW_COUNT;
  IF changed = 1 THEN
    PERFORM app.audit_append(NULL, organization_sender_mark.organization_id, 'user', caller::text,
      'branding.sender_checked', 'organization', organization_sender_mark.organization_id::text,
      organization_sender_mark.request_id, organization_sender_mark.ip_hmac,
      jsonb_build_object('verified', organization_sender_mark.verified));
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.organization_sender_mark(organization_id uuid, address text, verified boolean, request_id text, ip_hmac bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.organization_sender_open(organization_id uuid) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  held text;
BEGIN
  PERFORM set_config('app.job_purpose', 'organization_sender_open', true);
  PERFORM app.branding_org_guard('organization_sender_open', organization_sender_open.organization_id);
  SELECT b.sender_address INTO held FROM app.organization_branding AS b
    WHERE b.organization_id = organization_sender_open.organization_id;
  IF held IS NULL THEN
    RAISE EXCEPTION 'organization_sender_open: no_sender_address' USING ERRCODE = 'SH422';
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN held;
END
$$;

ALTER FUNCTION app.organization_sender_open(organization_id uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.permission_enter(fname text, ws uuid, caller uuid, need text) RETURNS text[]
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  held text[] := app.member_permissions(ws, caller);
BEGIN
  IF cardinality(held) = 0 THEN RAISE EXCEPTION '%: refused', fname USING ERRCODE = '42501'; END IF;
  PERFORM app.tenancy_lock(ws);
  held := app.member_permissions(ws, caller);
  IF cardinality(held) = 0 THEN RAISE EXCEPTION '%: refused', fname USING ERRCODE = '42501'; END IF;
  IF NOT need = ANY (held) THEN RAISE EXCEPTION '%: rank_too_low', fname USING ERRCODE = 'SH403'; END IF;
  IF fname NOT IN ('workspace_archive', 'workspace_unarchive')
     AND EXISTS (SELECT 1 FROM app.workspaces AS w WHERE w.id = ws AND w.archived_at IS NOT NULL) THEN
    RAISE EXCEPTION '%: workspace_archived', fname USING ERRCODE = 'SH409';
  END IF;
  RETURN held;
END
$$;

ALTER FUNCTION app.permission_enter(fname text, ws uuid, caller uuid, need text) OWNER TO shoutory_definer;

CREATE FUNCTION app.permission_enter_any(fname text, ws uuid, caller uuid, need text) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  held text[] := app.member_permissions(ws, caller);
BEGIN
  IF cardinality(held) = 0 THEN RAISE EXCEPTION '%: refused', fname USING ERRCODE = '42501'; END IF;
  PERFORM app.tenancy_lock(ws);
  held := app.member_permissions(ws, caller);
  IF cardinality(held) = 0 THEN RAISE EXCEPTION '%: refused', fname USING ERRCODE = '42501'; END IF;
  IF NOT need = ANY (held) THEN RAISE EXCEPTION '%: rank_too_low', fname USING ERRCODE = 'SH403'; END IF;
END
$$;

ALTER FUNCTION app.permission_enter_any(fname text, ws uuid, caller uuid, need text) OWNER TO shoutory_definer;

CREATE FUNCTION app.permission_tier(codes text[]) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  found integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'permission_tier', true);
  SELECT coalesce(max(p.tier), 0) INTO found FROM app.permission_codes AS p
    WHERE p.code = ANY (permission_tier.codes) AND NOT p.owner_only;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN found;
END
$$;

ALTER FUNCTION app.permission_tier(codes text[]) OWNER TO shoutory_definer;

CREATE FUNCTION app.permissions_valid(codes text[]) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $_$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  invalid boolean;
BEGIN
  PERFORM set_config('app.job_purpose', 'roles_guard', true);
  invalid := codes IS NULL OR cardinality(codes) = 0
     OR cardinality(codes) <> (SELECT count(DISTINCT u.code) FROM unnest(codes) AS u (code))
     OR EXISTS (SELECT 1 FROM unnest(codes) AS u (code)
                LEFT JOIN app.permission_codes AS p ON p.code = u.code WHERE p.code IS NULL OR p.owner_only)
     OR NOT ('posts.view' = ANY (codes))
     OR EXISTS (SELECT 1 FROM unnest(codes) AS u (code)
                WHERE u.code !~ '\.view$'
                  AND EXISTS (SELECT 1 FROM app.permission_codes AS v WHERE v.code = split_part(u.code, '.', 1) || '.view')
                  AND NOT (split_part(u.code, '.', 1) || '.view' = ANY (codes)));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN NOT invalid;
END
$_$;

ALTER FUNCTION app.permissions_valid(codes text[]) OWNER TO shoutory_definer;

CREATE FUNCTION app.user_access(who uuid, ws uuid DEFAULT NULL) RETURNS TABLE(workspace_id uuid, organization_id uuid, role_key text, role_name text, permissions text[], workspace_state text)
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  WITH src AS (
    SELECT m.workspace_id AS wid, w.organization_id AS org, ro.key AS rkey, ro.name AS rname,
           ro.permissions AS perms, false AS implicit,
           CASE WHEN w.archived_at IS NULL THEN 'active'
                WHEN w.deletion_requested_at IS NOT NULL THEN 'deletion_pending'
                ELSE 'archived' END AS wstate
      FROM app.workspace_members AS m
      JOIN app.workspaces AS w ON w.id = m.workspace_id
      JOIN app.roles AS ro ON ro.id = m.role_id
      WHERE m.user_id = who AND m.status = 'active' AND (ws IS NULL OR m.workspace_id = ws)
    UNION ALL
    SELECT w.id, w.organization_id, 'admin', 'Admin', (SELECT app.admin_codes()), true,
           CASE WHEN w.archived_at IS NULL THEN 'active'
                WHEN w.deletion_requested_at IS NOT NULL THEN 'deletion_pending'
                ELSE 'archived' END
      FROM app.organization_members AS om
      JOIN app.workspaces AS w ON w.organization_id = om.organization_id
      WHERE om.user_id = who AND om.org_role IN ('owner', 'admin') AND (ws IS NULL OR w.id = ws)
  ),
  codes AS (
    SELECT s.wid, array_agg(DISTINCT u.code ORDER BY u.code) AS perms
      FROM src AS s CROSS JOIN LATERAL unnest(s.perms) AS u (code)
      GROUP BY s.wid
  ),
  winner AS (
    SELECT DISTINCT ON (s.wid) s.wid, s.org, s.rkey, s.rname, s.wstate
      FROM src AS s
      ORDER BY s.wid, cardinality(s.perms) DESC, s.implicit
  )
  SELECT x.wid, x.org, x.rkey, x.rname, coalesce(c.perms, ARRAY[]::text[]), x.wstate
    FROM winner AS x LEFT JOIN codes AS c ON c.wid = x.wid
    WHERE NOT app.user_suspended(who)
$$;

ALTER FUNCTION app.user_access(who uuid, ws uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.api_key_access(key uuid, ws uuid DEFAULT NULL) RETURNS TABLE(workspace_id uuid, organization_id uuid, role_key text, role_name text, permissions text[], workspace_state text)
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  SELECT a.workspace_id, a.organization_id, a.role_key, a.role_name, a.permissions, a.workspace_state
    FROM app.api_keys AS k
    JOIN app.api_key_workspaces AS kw ON kw.api_key_id = k.id
    CROSS JOIN LATERAL app.user_access(k.created_by_actor_ref, kw.workspace_id) AS a
    WHERE k.id = key AND (ws IS NULL OR kw.workspace_id = ws)
      AND k.revoked_at IS NULL AND (k.expires_at IS NULL OR k.expires_at > clock_timestamp())
      AND a.workspace_state = 'active'
$$;

ALTER FUNCTION app.api_key_access(key uuid, ws uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.resolve_workspace_access() RETURNS TABLE(workspace_id uuid, organization_id uuid, role_key text, role_name text, permissions text[])
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  by_user constant boolean := app.principal_kind() IS NOT DISTINCT FROM 'user';
  by_key constant boolean := app.principal_kind() IS NOT DISTINCT FROM 'service'
    AND app.service_kind() IS NOT DISTINCT FROM 'api_key';
  by_grant constant boolean := app.principal_kind() IS NOT DISTINCT FROM 'service'
    AND app.service_kind() IS NOT DISTINCT FROM 'oauth_client';
  reached record;
  seen integer := 0;
BEGIN
  PERFORM set_config('app.job_purpose', 'resolve_workspace_access', true);
  IF caller IS NULL OR NOT (by_user OR by_key OR by_grant) THEN
    RAISE EXCEPTION 'resolve_workspace_access refuses this caller' USING ERRCODE = '42501';
  END IF;
  FOR reached IN
    SELECT a.workspace_id AS wid, a.organization_id AS org, a.role_key AS rkey, a.role_name AS rname,
           a.permissions AS perms
      FROM (SELECT u.* FROM app.user_access(caller) AS u WHERE by_user
            UNION ALL
            SELECT k.* FROM app.api_key_access(caller) AS k WHERE by_key
            UNION ALL
            SELECT o.* FROM app.oauth_grant_access(caller) AS o WHERE by_grant) AS a
      ORDER BY a.workspace_id
      LIMIT 501
  LOOP
    seen := seen + 1;
    IF seen > 500 THEN
      RAISE EXCEPTION 'resolve_workspace_access: workspace_cap' USING ERRCODE = '54000';
    END IF;
    workspace_id := reached.wid;
    organization_id := reached.org;
    role_key := reached.rkey;
    role_name := reached.rname;
    permissions := reached.perms;
    RETURN NEXT;
  END LOOP;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.resolve_workspace_access() OWNER TO shoutory_definer;

CREATE FUNCTION app.resolve_workspace_access_one(ws uuid) RETURNS TABLE(workspace_id uuid, organization_id uuid, role_key text, role_name text, permissions text[], workspace_state text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
BEGIN
  IF caller IS NULL OR NOT (app.principal_kind() IS NOT DISTINCT FROM 'user'
      OR (app.principal_kind() IS NOT DISTINCT FROM 'service'
        AND coalesce(app.service_kind(), '') = ANY (ARRAY['api_key', 'oauth_client']))) THEN
    RAISE EXCEPTION 'resolve_workspace_access_one refuses this caller' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'resolve_workspace_access', true);
  IF app.principal_kind() = 'user' THEN
    RETURN QUERY SELECT u.* FROM app.user_access(caller, resolve_workspace_access_one.ws) AS u LIMIT 1;
  ELSIF app.service_kind() = 'oauth_client' THEN
    RETURN QUERY SELECT o.* FROM app.oauth_grant_access(caller, resolve_workspace_access_one.ws) AS o LIMIT 1;
  ELSE
    RETURN QUERY SELECT k.* FROM app.api_key_access(caller, resolve_workspace_access_one.ws) AS k LIMIT 1;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.resolve_workspace_access_one(ws uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.role_archive(workspace_id uuid, role_id uuid, request_id text, ip_hmac bytea) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  held text[];
  target record;
  org uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'role_archive', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'role_archive: refused' USING ERRCODE = '42501';
  END IF;
  held := app.permission_enter('role_archive', role_archive.workspace_id, caller, 'settings.manage');
  SELECT r.id, r.key, r.permissions INTO target FROM app.roles AS r
    WHERE r.workspace_id = role_archive.workspace_id AND r.id = role_archive.role_id AND r.archived_at IS NULL
    FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'role_archive: refused' USING ERRCODE = '42501'; END IF;
  IF NOT (target.permissions <@ held) OR held <@ target.permissions THEN
    RAISE EXCEPTION 'role_archive: rank_too_low' USING ERRCODE = 'SH403';
  ELSIF EXISTS (SELECT 1 FROM app.workspace_members AS m WHERE m.workspace_id = role_archive.workspace_id
                  AND m.role_id = target.id)
     OR EXISTS (SELECT 1 FROM app.invitations AS i WHERE i.workspace_id = role_archive.workspace_id
                  AND i.role_id = target.id AND i.accepted_at IS NULL AND i.revoked_at IS NULL
                  AND i.expires_at > clock_timestamp())
     OR app.role_named_in_approvals(role_archive.workspace_id, target.key) THEN
    RAISE EXCEPTION 'role_archive: role_in_use' USING ERRCODE = 'SH409';
  END IF;
  UPDATE app.roles AS r SET archived_at = clock_timestamp() WHERE r.id = target.id;
  SELECT w.organization_id INTO org FROM app.workspaces AS w WHERE w.id = role_archive.workspace_id;
  PERFORM app.audit_append(role_archive.workspace_id, org, 'user', caller::text, 'role.archived', 'role',
    target.id::text, role_archive.request_id, role_archive.ip_hmac, jsonb_build_object('role_id', target.id));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.role_archive(workspace_id uuid, role_id uuid, request_id text, ip_hmac bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.role_by_key(ws uuid, role_key text) RETURNS TABLE(id uuid, permissions text[])
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  SELECT r.id, r.permissions FROM app.roles AS r
    WHERE r.key = role_by_key.role_key AND (r.workspace_id = ws) IS NOT FALSE AND r.archived_at IS NULL
$$;

ALTER FUNCTION app.role_by_key(ws uuid, role_key text) OWNER TO shoutory_definer;

CREATE FUNCTION app.role_create(workspace_id uuid, name text, permissions text[], request_id text, ip_hmac bytea) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  held text[];
  made uuid;
  org uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'role_create', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'role_create: refused' USING ERRCODE = '42501';
  END IF;
  held := app.permission_enter('role_create', role_create.workspace_id, caller, 'settings.manage');
  IF char_length(btrim(coalesce(role_create.name, ''))) NOT BETWEEN 1 AND 128 THEN
    RAISE EXCEPTION 'role_create: the name is not valid' USING ERRCODE = '22023';
  ELSIF NOT app.permissions_valid(role_create.permissions) THEN
    RAISE EXCEPTION 'roles: the permissions are not valid' USING ERRCODE = '22023';
  ELSIF NOT (role_create.permissions <@ held) THEN
    RAISE EXCEPTION 'role_create: rank_too_low' USING ERRCODE = 'SH403';
  ELSIF (SELECT count(*) FROM app.roles AS r WHERE r.workspace_id = role_create.workspace_id
           AND r.archived_at IS NULL) >= 50 THEN
    RAISE EXCEPTION 'role_create: role_cap' USING ERRCODE = '53400';
  END IF;
  BEGIN
    INSERT INTO app.roles (workspace_id, key, name, permissions)
      VALUES (role_create.workspace_id, 'custom_pending', btrim(role_create.name), role_create.permissions)
      RETURNING roles.id INTO made;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'role_create: name_taken' USING ERRCODE = 'SH409';
  END;
  SELECT w.organization_id INTO org FROM app.workspaces AS w WHERE w.id = role_create.workspace_id;
  PERFORM app.audit_append(role_create.workspace_id, org, 'user', caller::text, 'role.created', 'role', made::text,
    role_create.request_id, role_create.ip_hmac, jsonb_build_object('role_id', made));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN made;
END
$$;

ALTER FUNCTION app.role_create(workspace_id uuid, name text, permissions text[], request_id text, ip_hmac bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.role_named_in_approvals(ws uuid, role_key text) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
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

ALTER FUNCTION app.role_named_in_approvals(ws uuid, role_key text) OWNER TO shoutory_definer;

CREATE FUNCTION app.role_update(workspace_id uuid, role_id uuid, name text, permissions text[], request_id text, ip_hmac bytea) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  held text[];
  target record;
  org uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'role_update', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'role_update: refused' USING ERRCODE = '42501';
  END IF;
  held := app.permission_enter('role_update', role_update.workspace_id, caller, 'settings.manage');
  SELECT r.id, r.key, r.permissions INTO target FROM app.roles AS r
    WHERE r.workspace_id = role_update.workspace_id AND r.id = role_update.role_id AND r.archived_at IS NULL
    FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'role_update: refused' USING ERRCODE = '42501'; END IF;
  IF char_length(btrim(coalesce(role_update.name, ''))) NOT BETWEEN 1 AND 128 THEN
    RAISE EXCEPTION 'role_update: the name is not valid' USING ERRCODE = '22023';
  ELSIF NOT app.permissions_valid(role_update.permissions) THEN
    RAISE EXCEPTION 'roles: the permissions are not valid' USING ERRCODE = '22023';
  ELSIF NOT (target.permissions <@ held) OR held <@ target.permissions
        OR NOT (role_update.permissions <@ held) THEN
    RAISE EXCEPTION 'role_update: rank_too_low' USING ERRCODE = 'SH403';
  ELSIF app.approval_eligible(target.permissions) AND NOT app.approval_eligible(role_update.permissions)
        AND app.role_named_in_approvals(role_update.workspace_id, target.key) THEN
    RAISE EXCEPTION 'role_update: role_in_use' USING ERRCODE = 'SH409';
  END IF;
  BEGIN
    UPDATE app.roles AS r SET name = btrim(role_update.name), permissions = role_update.permissions
      WHERE r.id = target.id;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'role_update: name_taken' USING ERRCODE = 'SH409';
  END;
  PERFORM app.approval_recheck_deciders(role_update.workspace_id);
  SELECT w.organization_id INTO org FROM app.workspaces AS w WHERE w.id = role_update.workspace_id;
  PERFORM app.audit_append(role_update.workspace_id, org, 'user', caller::text, 'role.updated', 'role',
    target.id::text, role_update.request_id, role_update.ip_hmac, jsonb_build_object('role_id', target.id,
      'removed', ARRAY(SELECT unnest(target.permissions) EXCEPT SELECT unnest(role_update.permissions))));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.role_update(workspace_id uuid, role_id uuid, name text, permissions text[], request_id text, ip_hmac bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.role_workspace_guard() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  fits boolean;
BEGIN
  PERFORM set_config('app.job_purpose', 'role_workspace_guard', true);
  -- A built-in role has no workspace, so the comparison is unknown for it and passes; a custom role must match.
  SELECT (r.workspace_id = NEW.workspace_id) IS NOT FALSE AND r.archived_at IS NULL INTO fits
    FROM app.roles AS r WHERE r.id = NEW.role_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  IF fits IS NULL THEN
    RAISE EXCEPTION 'the role is not one this caller reaches' USING ERRCODE = '42501';
  ELSIF NOT fits THEN
    RAISE EXCEPTION 'the role does not belong to this workspace' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;

ALTER FUNCTION app.role_workspace_guard() OWNER TO shoutory_definer;

CREATE FUNCTION app.roles_guard() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
BEGIN
  IF NEW.workspace_id IS NULL OR (TG_OP = 'UPDATE' AND OLD.workspace_id IS NULL) THEN
    RAISE EXCEPTION 'roles: a built-in role is not written' USING ERRCODE = '42501';
  END IF;
  IF TG_OP = 'INSERT' THEN
    NEW.key := 'custom_' || right(replace(NEW.id::text, '-', ''), 25);
  ELSIF NEW.key IS DISTINCT FROM OLD.key OR (OLD.archived_at IS NOT NULL AND NEW.archived_at IS NULL) THEN
    RAISE EXCEPTION 'roles: a role keeps its key and stays archived' USING ERRCODE = '22023';
  END IF;
  IF NOT app.permissions_valid(NEW.permissions) THEN
    RAISE EXCEPTION 'roles: the permissions are not valid' USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END
$$;

ALTER FUNCTION app.roles_guard() OWNER TO shoutory_definer;

CREATE FUNCTION app.sso_break_glass_ok(org uuid, skip uuid) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
  SELECT EXISTS (
    SELECT 1 FROM app.organization_members AS m JOIN auth."user" AS u ON u.id = m.user_id
    WHERE m.organization_id = org AND m.break_glass AND m.org_role = 'owner'
      AND m.user_id IS DISTINCT FROM skip AND u.two_factor_enabled IS TRUE
      AND EXISTS (SELECT 1 FROM auth.account AS a
                  WHERE a.user_id = m.user_id AND a.provider_id = 'credential' AND a.password IS NOT NULL))
$$;

ALTER FUNCTION app.sso_break_glass_ok(org uuid, skip uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.sso_break_glass_set(organization_id uuid, user_id uuid, on_flag boolean, request_id text, ip_hmac bytea) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  theirs text;
BEGIN
  PERFORM set_config('app.job_purpose', 'sso_break_glass_set', true);
  PERFORM app.sso_owner_guard('sso_break_glass_set', sso_break_glass_set.organization_id);
  SELECT m.org_role INTO theirs FROM app.organization_members AS m
    WHERE m.organization_id = sso_break_glass_set.organization_id AND m.user_id = sso_break_glass_set.user_id;
  IF sso_break_glass_set.on_flag IS NULL OR theirs IS DISTINCT FROM 'owner' THEN
    RAISE EXCEPTION 'sso_break_glass_set: break_glass_not_owner' USING ERRCODE = 'SH422';
  END IF;
  IF sso_break_glass_set.on_flag THEN
    IF (SELECT count(*) FROM app.organization_members AS m
        WHERE m.organization_id = sso_break_glass_set.organization_id AND m.break_glass
          AND m.user_id <> sso_break_glass_set.user_id) >= 2 THEN
      RAISE EXCEPTION 'sso_break_glass_set: break_glass_limit' USING ERRCODE = 'SH409';
    END IF;
  ELSIF EXISTS (SELECT 1 FROM app.organization_sso_domains AS d
                WHERE d.organization_id = sso_break_glass_set.organization_id AND d.enforced)
        AND NOT app.sso_break_glass_ok(sso_break_glass_set.organization_id, sso_break_glass_set.user_id) THEN
    RAISE EXCEPTION 'sso_break_glass_set: no_break_glass' USING ERRCODE = 'SH409';
  END IF;
  UPDATE app.organization_members AS m SET break_glass = sso_break_glass_set.on_flag
    WHERE m.organization_id = sso_break_glass_set.organization_id AND m.user_id = sso_break_glass_set.user_id;
  PERFORM app.audit_append(NULL, sso_break_glass_set.organization_id, 'user', caller::text, 'sso.break_glass_set',
    'member', sso_break_glass_set.user_id::text, sso_break_glass_set.request_id, sso_break_glass_set.ip_hmac,
    jsonb_build_object('on', sso_break_glass_set.on_flag));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.sso_break_glass_set(organization_id uuid, user_id uuid, on_flag boolean, request_id text, ip_hmac bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.sso_break_glass_used(email text, request_id text, ip_hmac bytea) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  domain_name constant text := app.sso_email_domain(sso_break_glass_used.email);
  who uuid;
  org record;
BEGIN
  PERFORM set_config('app.job_purpose', 'sso_break_glass_used', true);
  SELECT u.id INTO who FROM auth."user" AS u WHERE u.email = lower(sso_break_glass_used.email);
  FOR org IN
    SELECT m.organization_id FROM app.organization_members AS m
      JOIN app.organization_sso_domains AS d ON d.organization_id = m.organization_id
      WHERE m.user_id = who AND m.break_glass AND d.domain = domain_name AND d.verified_at IS NOT NULL AND d.enforced
  LOOP
    PERFORM app.audit_append(NULL, org.organization_id, 'user', who::text, 'sso.break_glass_used', 'member',
      who::text, sso_break_glass_used.request_id, sso_break_glass_used.ip_hmac, '{}');
    PERFORM set_config('app.job_purpose', 'sso_break_glass_used', true);
    INSERT INTO app.email_outbox (id, workspace_id, recipient, template, locale, vars)
      SELECT uuidv7(), NULL, u.email, 'sso_break_glass_used', coalesce(p.locale, 'en'), '{}'::jsonb
        FROM app.organization_members AS m JOIN auth."user" AS u ON u.id = m.user_id
        LEFT JOIN app.user_profiles AS p ON p.user_id = m.user_id
        WHERE m.organization_id = org.organization_id AND m.org_role = 'owner';
  END LOOP;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.sso_break_glass_used(email text, request_id text, ip_hmac bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.sso_config(organization_id uuid) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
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

ALTER FUNCTION app.sso_config(organization_id uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.sso_discover(domain text) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  offered boolean;
BEGIN
  PERFORM set_config('app.job_purpose', 'sso_discover', true);
  SELECT EXISTS (SELECT 1 FROM app.organization_sso_domains AS d
                 JOIN app.sso_providers AS p ON p.organization_id = d.organization_id
                 WHERE d.domain = sso_discover.domain AND d.verified_at IS NOT NULL) INTO offered;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN offered;
END
$$;

ALTER FUNCTION app.sso_discover(domain text) OWNER TO shoutory_definer;

CREATE FUNCTION app.sso_domain_add(organization_id uuid, domain text, request_id text, ip_hmac bytea) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $_$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  new_id constant uuid := uuidv7();
BEGIN
  PERFORM set_config('app.job_purpose', 'sso_domain_add', true);
  PERFORM app.sso_owner_guard('sso_domain_add', sso_domain_add.organization_id);
  IF sso_domain_add.domain IS NULL OR char_length(sso_domain_add.domain) NOT BETWEEN 3 AND 253
     OR sso_domain_add.domain !~ '^[a-z0-9-]+(\.[a-z0-9-]+)+$' THEN
    RAISE EXCEPTION 'sso_domain_add: the domain must be folded (lower case, punycode, no trailing dot)'
      USING ERRCODE = '22023';
  END IF;
  IF EXISTS (SELECT 1 FROM app.organization_sso_domains AS d
             WHERE d.organization_id = sso_domain_add.organization_id AND d.domain = sso_domain_add.domain) THEN
    RAISE EXCEPTION 'sso_domain_add: exists' USING ERRCODE = 'SH409';
  END IF;
  IF (SELECT count(*) FROM app.organization_sso_domains AS d
      WHERE d.organization_id = sso_domain_add.organization_id) >= 20 THEN
    RAISE EXCEPTION 'sso_domain_add: sso_domain_cap' USING ERRCODE = '53400';
  END IF;
  INSERT INTO app.organization_sso_domains (id, organization_id, domain)
    VALUES (new_id, sso_domain_add.organization_id, sso_domain_add.domain);
  PERFORM app.audit_append(NULL, sso_domain_add.organization_id, 'user', caller::text, 'sso.domain_added',
    'sso_domain', new_id::text, sso_domain_add.request_id, sso_domain_add.ip_hmac, '{}');
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN new_id;
END
$_$;

ALTER FUNCTION app.sso_domain_add(organization_id uuid, domain text, request_id text, ip_hmac bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.sso_domain_mark_verified(organization_id uuid, domain_id uuid, request_id text, ip_hmac bytea, pepper_version text DEFAULT NULL::text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  found_row record;
BEGIN
  PERFORM set_config('app.job_purpose', 'sso_domain_mark_verified', true);
  PERFORM app.sso_owner_guard('sso_domain_mark_verified', sso_domain_mark_verified.organization_id);
  SELECT d.domain, d.verified_at INTO found_row FROM app.organization_sso_domains AS d
    WHERE d.id = sso_domain_mark_verified.domain_id AND d.organization_id = sso_domain_mark_verified.organization_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'sso_domain_mark_verified: refused' USING ERRCODE = '42501'; END IF;
  IF found_row.verified_at IS NULL THEN
    IF EXISTS (SELECT 1 FROM app.organization_sso_domains AS d
               WHERE d.domain = found_row.domain AND d.verified_at IS NOT NULL) THEN
      RAISE EXCEPTION 'sso_domain_mark_verified: domain_taken' USING ERRCODE = 'SH409';
    END IF;
    BEGIN
      UPDATE app.organization_sso_domains AS d SET verified_at = now(), last_reverified_at = now(),
          pepper_version = sso_domain_mark_verified.pepper_version
        WHERE d.id = sso_domain_mark_verified.domain_id;
    EXCEPTION WHEN unique_violation THEN
      RAISE EXCEPTION 'sso_domain_mark_verified: domain_taken' USING ERRCODE = 'SH409';
    END;
    PERFORM app.audit_append(NULL, sso_domain_mark_verified.organization_id, 'user', caller::text,
      'sso.domain_verified', 'sso_domain', sso_domain_mark_verified.domain_id::text,
      sso_domain_mark_verified.request_id, sso_domain_mark_verified.ip_hmac, '{}');
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.sso_domain_mark_verified(organization_id uuid, domain_id uuid, request_id text, ip_hmac bytea, pepper_version text) OWNER TO shoutory_definer;

CREATE FUNCTION app.sso_domain_open(organization_id uuid, domain_id uuid) RETURNS TABLE(domain text, verified boolean)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'sso_domain_open', true);
  PERFORM app.sso_owner_guard('sso_domain_open', sso_domain_open.organization_id);
  RETURN QUERY SELECT d.domain, d.verified_at IS NOT NULL FROM app.organization_sso_domains AS d
    WHERE d.id = sso_domain_open.domain_id AND d.organization_id = sso_domain_open.organization_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'sso_domain_open: refused' USING ERRCODE = '42501'; END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.sso_domain_open(organization_id uuid, domain_id uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.sso_domain_reverify_due(lim integer, older interval) RETURNS TABLE(organization_id uuid, domain text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'sso_domain_reverify' THEN
    RAISE EXCEPTION 'sso_domain_reverify_due: refused' USING ERRCODE = '42501';
  END IF;
  IF lim IS NULL OR lim NOT BETWEEN 1 AND 500 OR older IS NULL THEN
    RAISE EXCEPTION 'sso_domain_reverify_due: the limit is 1 to 500' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'sso_domain_reverify_due', true);
  RETURN QUERY
    SELECT d.organization_id, d.domain FROM app.organization_sso_domains AS d
      WHERE d.verified_at IS NOT NULL AND coalesce(d.last_reverified_at, d.verified_at) <= now() - older
      ORDER BY coalesce(d.last_reverified_at, d.verified_at) LIMIT lim;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.sso_domain_reverify_due(lim integer, older interval) OWNER TO shoutory_definer;

CREATE FUNCTION app.sso_domain_reverify_fail(organization_id uuid, domain text, request_id text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  lapsed uuid;
  was_enforced boolean;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'sso_domain_reverify' THEN
    RAISE EXCEPTION 'sso_domain_reverify_fail: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'sso_domain_reverify_fail', true);
  SELECT d.id, d.enforced INTO lapsed, was_enforced FROM app.organization_sso_domains AS d
    WHERE d.organization_id = sso_domain_reverify_fail.organization_id AND d.domain = sso_domain_reverify_fail.domain
      AND d.verified_at IS NOT NULL FOR UPDATE;
  IF lapsed IS NOT NULL THEN
    UPDATE app.organization_sso_domains AS d SET verified_at = NULL, enforced = false, pepper_version = NULL
      WHERE d.id = lapsed;
    PERFORM app.audit_append(NULL, sso_domain_reverify_fail.organization_id, 'job', 'sso_domain_reverify',
      'sso.domain_lapsed', 'sso_domain', lapsed::text, sso_domain_reverify_fail.request_id, NULL, '{}');
    PERFORM set_config('app.job_purpose', 'sso_domain_reverify_fail', true);
    IF was_enforced THEN
      INSERT INTO app.email_outbox (id, workspace_id, recipient, template, locale, vars)
        SELECT uuidv7(), NULL, u.email, 'sso_enforcement_dropped', coalesce(p.locale, 'en'), '{}'::jsonb
          FROM app.organization_members AS m JOIN auth."user" AS u ON u.id = m.user_id
          LEFT JOIN app.user_profiles AS p ON p.user_id = m.user_id
          WHERE m.organization_id = sso_domain_reverify_fail.organization_id AND m.org_role = 'owner';
    END IF;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.sso_domain_reverify_fail(organization_id uuid, domain text, request_id text) OWNER TO shoutory_definer;

CREATE FUNCTION app.sso_domain_reverify_ok(organization_id uuid, domain text, pepper_version text DEFAULT NULL::text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'sso_domain_reverify' THEN
    RAISE EXCEPTION 'sso_domain_reverify_ok: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'sso_domain_reverify_ok', true);
  UPDATE app.organization_sso_domains AS d SET last_reverified_at = now(),
      pepper_version = sso_domain_reverify_ok.pepper_version
    WHERE d.organization_id = sso_domain_reverify_ok.organization_id AND d.domain = sso_domain_reverify_ok.domain
      AND d.verified_at IS NOT NULL;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.sso_domain_reverify_ok(organization_id uuid, domain text, pepper_version text) OWNER TO shoutory_definer;

CREATE FUNCTION app.sso_email_domain(email text) RETURNS text
    LANGUAGE sql IMMUTABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $_$
  SELECT CASE WHEN char_length(m.mail) <= 254 AND m.mail ~ '^[^@[:space:]"]+@[a-z0-9-]+(\.[a-z0-9-]+)+$'
    THEN split_part(m.mail, '@', 2) END
  FROM (SELECT lower(email) AS mail) AS m
$_$;

ALTER FUNCTION app.sso_email_domain(email text) OWNER TO shoutory_definer;

CREATE FUNCTION app.sso_enforced(email text) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  domain_name constant text := app.sso_email_domain(sso_enforced.email);
  refused boolean;
BEGIN
  IF domain_name IS NULL THEN RETURN false; END IF;
  PERFORM set_config('app.job_purpose', 'sso_enforced', true);
  SELECT EXISTS (
    SELECT 1 FROM app.organization_sso_domains AS d
    WHERE d.domain = domain_name AND d.verified_at IS NOT NULL AND d.enforced
      AND NOT EXISTS (SELECT 1 FROM app.organization_members AS m JOIN auth."user" AS u ON u.id = m.user_id
                      WHERE m.organization_id = d.organization_id AND m.break_glass
                        AND u.email = lower(sso_enforced.email))) INTO refused;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN refused;
END
$$;

ALTER FUNCTION app.sso_enforced(email text) OWNER TO shoutory_definer;

-- Whether the address is on a domain that requires company sign-in, with no exception for a break-glass Owner.
CREATE FUNCTION app.email_change_held(email text) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  domain_name constant text := app.sso_email_domain(email_change_held.email);
  held boolean;
BEGIN
  IF domain_name IS NULL THEN RETURN false; END IF;
  PERFORM set_config('app.job_purpose', 'email_change_held', true);
  SELECT EXISTS (
    SELECT 1 FROM app.organization_sso_domains AS d
    WHERE d.domain = domain_name AND d.verified_at IS NOT NULL AND d.enforced) INTO held;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN held;
END
$$;

ALTER FUNCTION app.email_change_held(email text) OWNER TO shoutory_definer;

-- The confirmed change of a sign-in address and everything it voids. The pending row goes whatever the outcome: a
-- link works once. No row answers when the change is not made.
CREATE FUNCTION app.email_change_confirm(p_user uuid, p_digest text, p_keep_session uuid, p_request_id text, p_ip_hmac bytea) RETURNS TABLE(old_email text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  pending jsonb;
  old_address text;
  changed bigint := 0;
BEGIN
  PERFORM set_config('app.job_purpose', 'email_change_confirm', true);
  -- The account before its pending row, as a new request does. A password write reaches the account only after its own
  -- row, so the two can still deadlock: the caller tries once more when this side loses.
  PERFORM 1 FROM auth."user" AS u WHERE u.id = p_user FOR UPDATE;
  DELETE FROM auth.verification AS v
    WHERE v.identifier = 'email-change:' || p_user::text AND v.value::jsonb ->> 'digest' = p_digest
      AND v.expires_at > clock_timestamp()
    RETURNING v.value::jsonb INTO pending;
  old_address := pending ->> 'from';
  IF old_address IS NOT NULL THEN
    BEGIN
      UPDATE auth."user" AS u SET email = pending ->> 'to', email_verified = true, updated_at = now(),
          known_browser_epoch = u.known_browser_epoch + 1
        WHERE u.id = p_user AND u.email = old_address AND u.suspended_at IS NULL
          AND NOT app.email_change_held(pending -> 'checked' ->> 0)
          AND NOT app.email_change_held(pending -> 'checked' ->> 1)
          AND NOT EXISTS (SELECT 1 FROM app.erasure_requests AS e WHERE e.subject_kind = 'user'
            AND e.subject_id = p_user AND e.state IN ('queued', 'applied', 'grace'));
      GET DIAGNOSTICS changed = ROW_COUNT;
    EXCEPTION WHEN unique_violation THEN
      changed := 0;
    END;
  END IF;
  IF changed = 1 THEN
    -- Reset rows name the account. A sign-in link row names the address, and is told by how its value begins: the
    -- table is shared, and reading another row's text as JSON can fail.
    DELETE FROM auth.verification AS v WHERE v.value = p_user::text
      OR starts_with(v.value, '{"type":"magic-link","email":' || to_json(old_address)::text);
    UPDATE app.invitations AS i SET revoked_at = now()
      WHERE i.email = old_address AND i.accepted_at IS NULL AND i.revoked_at IS NULL;
    UPDATE app.organization_invitations AS i SET revoked_at = now()
      WHERE i.email = old_address AND i.accepted_at IS NULL AND i.revoked_at IS NULL;
    -- A portal's mail to the same address is its contact's, not the account's.
    DELETE FROM app.email_outbox AS o WHERE lower(o.recipient) = old_address AND o.state <> 'sent'
      AND o.template NOT IN ('email_change_asked', 'email_change_done') AND NOT starts_with(o.template, 'portal_');
    DELETE FROM auth.session AS s WHERE s.user_id = p_user AND s.id IS DISTINCT FROM p_keep_session;
    PERFORM app.audit_insert_instance('auth.email_change', 'user', p_user::text, p_request_id, p_ip_hmac, '{}'::jsonb);
    old_email := old_address;
    RETURN NEXT;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.email_change_confirm(p_user uuid, p_digest text, p_keep_session uuid, p_request_id text, p_ip_hmac bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.sso_enforcement_set(organization_id uuid, domain_id uuid, enforced boolean, request_id text, ip_hmac bytea) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  found_row record;
BEGIN
  PERFORM set_config('app.job_purpose', 'sso_enforcement_set', true);
  PERFORM app.sso_owner_guard('sso_enforcement_set', sso_enforcement_set.organization_id);
  IF sso_enforcement_set.enforced IS NULL THEN
    RAISE EXCEPTION 'sso_enforcement_set: enforced is required' USING ERRCODE = '22023';
  END IF;
  SELECT d.verified_at INTO found_row FROM app.organization_sso_domains AS d
    WHERE d.id = sso_enforcement_set.domain_id AND d.organization_id = sso_enforcement_set.organization_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'sso_enforcement_set: refused' USING ERRCODE = '42501'; END IF;
  IF sso_enforcement_set.enforced THEN
    IF found_row.verified_at IS NULL THEN
      RAISE EXCEPTION 'sso_enforcement_set: not_verified' USING ERRCODE = 'SH409';
    ELSIF NOT EXISTS (SELECT 1 FROM app.sso_providers AS p
                      WHERE p.organization_id = sso_enforcement_set.organization_id) THEN
      RAISE EXCEPTION 'sso_enforcement_set: no_provider' USING ERRCODE = 'SH409';
    ELSIF NOT app.sso_break_glass_ok(sso_enforcement_set.organization_id, NULL) THEN
      RAISE EXCEPTION 'sso_enforcement_set: no_break_glass' USING ERRCODE = 'SH409';
    END IF;
  END IF;
  UPDATE app.organization_sso_domains AS d SET enforced = sso_enforcement_set.enforced
    WHERE d.id = sso_enforcement_set.domain_id;
  PERFORM app.audit_append(NULL, sso_enforcement_set.organization_id, 'user', caller::text,
    'sso.enforcement_changed', 'sso_domain', sso_enforcement_set.domain_id::text, sso_enforcement_set.request_id,
    sso_enforcement_set.ip_hmac, jsonb_build_object('enforced', sso_enforcement_set.enforced));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.sso_enforcement_set(organization_id uuid, domain_id uuid, enforced boolean, request_id text, ip_hmac bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.sso_identity_bind(provider_id uuid, user_id uuid, sub text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  provider record;
BEGIN
  PERFORM set_config('app.job_purpose', 'sso_identity_bind', true);
  SELECT p.organization_id, p.issuer INTO provider FROM app.sso_providers AS p
    WHERE p.id = sso_identity_bind.provider_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'sso_identity_bind: refused' USING ERRCODE = 'SH409'; END IF;
  BEGIN
    INSERT INTO app.sso_identity (issuer, sub, user_id, organization_id)
      VALUES (provider.issuer, sso_identity_bind.sub, sso_identity_bind.user_id, provider.organization_id);
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'sso_identity_bind: refused' USING ERRCODE = 'SH409';
  END;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.sso_identity_bind(provider_id uuid, user_id uuid, sub text) OWNER TO shoutory_definer;

CREATE FUNCTION app.sso_identity_decide(provider_id uuid, sub text, email text, request_id text, ip_hmac bytea) RETURNS TABLE(outcome text, user_id uuid)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  provider record;
  domain_name constant text := app.sso_email_domain(sso_identity_decide.email);
  held record;
  account record;
BEGIN
  PERFORM set_config('app.job_purpose', 'sso_identity_decide', true);
  SELECT p.organization_id, p.issuer INTO provider FROM app.sso_providers AS p
    WHERE p.id = sso_identity_decide.provider_id;
  IF NOT FOUND OR char_length(coalesce(sso_identity_decide.sub, '')) NOT BETWEEN 1 AND 255 THEN
    outcome := 'refused'; user_id := NULL;
  ELSE
    SELECT i.user_id, i.organization_id INTO held FROM app.sso_identity AS i
      WHERE i.issuer = provider.issuer AND i.sub = sso_identity_decide.sub;
    IF FOUND THEN
      IF held.organization_id = provider.organization_id THEN
        outcome := 'existing'; user_id := held.user_id;
      ELSE
        outcome := 'refused'; user_id := NULL;
      END IF;
    ELSIF domain_name IS NULL OR NOT EXISTS (
        SELECT 1 FROM app.organization_sso_domains AS d WHERE d.organization_id = provider.organization_id
          AND d.domain = domain_name AND d.verified_at IS NOT NULL) THEN
      outcome := 'refused'; user_id := NULL;
    ELSE
      -- The person before anything of theirs is read, so what follows is what whoever held the row left.
      SELECT u.id, u.email_verified INTO account FROM auth."user" AS u
        WHERE u.email = lower(sso_identity_decide.email) FOR NO KEY UPDATE;
      IF NOT FOUND THEN
        outcome := 'create'; user_id := NULL;
      ELSIF EXISTS (SELECT 1 FROM app.organization_members AS m
                    WHERE m.user_id = account.id AND m.org_role = 'owner')
            OR EXISTS (SELECT 1 FROM app.sso_identity AS i WHERE i.user_id = account.id) THEN
        outcome := 'refused'; user_id := NULL;
      -- An unconfirmed account may be anybody's: the company's proof of the address takes it over, or it is refused.
      ELSIF NOT account.email_verified AND NOT app.account_handover(account.id, NULL, 'sso',
            sso_identity_decide.request_id, sso_identity_decide.ip_hmac) THEN
        outcome := 'refused'; user_id := NULL;
      ELSE
        outcome := 'link'; user_id := account.id;
      END IF;
    END IF;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN NEXT;
END
$$;

ALTER FUNCTION app.sso_identity_decide(provider_id uuid, sub text, email text, request_id text, ip_hmac bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.sso_last_break_glass(user_id uuid) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  last_one boolean;
BEGIN
  PERFORM set_config('app.job_purpose', 'sso_last_break_glass', true);
  -- The lock lasts to the end of the caller's transaction: the change this answer guards runs under it.
  PERFORM 1 FROM app.organizations AS o
    WHERE o.id IN (SELECT m.organization_id FROM app.organization_members AS m
                   WHERE m.user_id = sso_last_break_glass.user_id AND m.break_glass AND m.org_role = 'owner')
    ORDER BY o.id FOR NO KEY UPDATE;
  SELECT EXISTS (
    SELECT 1 FROM app.organization_members AS m
      WHERE m.user_id = sso_last_break_glass.user_id AND m.break_glass AND m.org_role = 'owner'
        AND EXISTS (SELECT 1 FROM app.organization_sso_domains AS d
                    WHERE d.organization_id = m.organization_id AND d.enforced)
        AND app.sso_break_glass_ok(m.organization_id, NULL)
        AND NOT app.sso_break_glass_ok(m.organization_id, sso_last_break_glass.user_id)) INTO last_one;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN last_one;
END
$$;

ALTER FUNCTION app.sso_last_break_glass(user_id uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.sso_mapping_set(organization_id uuid, idp_group text, role_key text, request_id text, ip_hmac bytea) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
BEGIN
  PERFORM set_config('app.job_purpose', 'sso_mapping_set', true);
  PERFORM app.sso_owner_guard('sso_mapping_set', sso_mapping_set.organization_id);
  IF sso_mapping_set.idp_group IS NULL OR char_length(sso_mapping_set.idp_group) NOT BETWEEN 1 AND 256
     OR (sso_mapping_set.role_key IS NOT NULL AND sso_mapping_set.role_key NOT IN ('admin', 'member', 'billing')) THEN
    RAISE EXCEPTION 'sso_mapping_set: the group or the role is out of range' USING ERRCODE = '22023';
  END IF;
  IF sso_mapping_set.role_key = 'admin' AND NOT coalesce((SELECT p.admin_mapping_enabled FROM app.sso_providers AS p
       WHERE p.organization_id = sso_mapping_set.organization_id), false) THEN
    RAISE EXCEPTION 'sso_mapping_set: admin_mapping_off' USING ERRCODE = 'SH409';
  END IF;
  IF sso_mapping_set.role_key IS NULL THEN
    DELETE FROM app.sso_group_mappings AS g
      WHERE g.organization_id = sso_mapping_set.organization_id AND g.idp_group = sso_mapping_set.idp_group;
  ELSE
    IF (SELECT count(*) FROM app.sso_group_mappings AS g
        WHERE g.organization_id = sso_mapping_set.organization_id) >= 200
       AND NOT EXISTS (SELECT 1 FROM app.sso_group_mappings AS g
                       WHERE g.organization_id = sso_mapping_set.organization_id AND g.idp_group = sso_mapping_set.idp_group) THEN
      RAISE EXCEPTION 'sso_mapping_set: sso_mapping_cap' USING ERRCODE = '53400';
    END IF;
    INSERT INTO app.sso_group_mappings (organization_id, idp_group, role_key)
      VALUES (sso_mapping_set.organization_id, sso_mapping_set.idp_group, sso_mapping_set.role_key)
      ON CONFLICT ON CONSTRAINT sso_group_mappings_organization_group_key
      DO UPDATE SET role_key = EXCLUDED.role_key;
  END IF;
  PERFORM app.audit_append(NULL, sso_mapping_set.organization_id, 'user', caller::text, 'sso.mapping_changed',
    'sso_mapping', sso_mapping_set.organization_id::text, sso_mapping_set.request_id, sso_mapping_set.ip_hmac, '{}');
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.sso_mapping_set(organization_id uuid, idp_group text, role_key text, request_id text, ip_hmac bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.sso_membership_apply(provider_id uuid, user_id uuid, groups text[]) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  provider record;
  current_row record;
  mapped text;
  target text;
  space uuid;
  leaving timestamptz;
BEGIN
  PERFORM set_config('app.job_purpose', 'sso_membership_apply', true);
  SELECT p.organization_id, p.admin_mapping_enabled INTO provider FROM app.sso_providers AS p
    WHERE p.id = sso_membership_apply.provider_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'sso_membership_apply: refused' USING ERRCODE = '42501'; END IF;
  IF cardinality(coalesce(sso_membership_apply.groups, ARRAY[]::text[])) > 100
     OR EXISTS (SELECT 1 FROM unnest(coalesce(sso_membership_apply.groups, ARRAY[]::text[])) AS g (name)
                WHERE char_length(g.name) > 256) THEN
    RAISE EXCEPTION 'sso_membership_apply: too many groups, or a group name that is too long' USING ERRCODE = '22023';
  END IF;
  -- The organization before the member, as a removal takes them. One on its way to be deleted takes nobody new, and
  -- still signs its members in, who may cancel the deletion.
  SELECT o.deletion_requested_at INTO leaving FROM app.organizations AS o
    WHERE o.id = provider.organization_id FOR NO KEY UPDATE;
  IF leaving IS NOT NULL AND NOT EXISTS (SELECT 1 FROM app.organization_members AS m
      WHERE m.organization_id = provider.organization_id AND m.user_id = sso_membership_apply.user_id) THEN
    RAISE EXCEPTION 'sso_membership_apply: revoked' USING ERRCODE = 'SH410';
  END IF;
  INSERT INTO app.organization_members (organization_id, user_id, org_role)
    VALUES (provider.organization_id, sso_membership_apply.user_id, 'member')
    ON CONFLICT ON CONSTRAINT organization_members_pkey DO NOTHING;
  SELECT g.role_key INTO mapped FROM app.sso_group_mappings AS g
    WHERE g.organization_id = provider.organization_id
      AND g.idp_group = ANY (coalesce(sso_membership_apply.groups, ARRAY[]::text[]))
      AND (g.role_key <> 'admin' OR provider.admin_mapping_enabled)
    ORDER BY CASE g.role_key WHEN 'admin' THEN 3 WHEN 'billing' THEN 2 ELSE 1 END DESC LIMIT 1;
  mapped := coalesce(mapped, 'member');
  SELECT m.org_role, m.org_role_manual INTO current_row FROM app.organization_members AS m
    WHERE m.organization_id = provider.organization_id AND m.user_id = sso_membership_apply.user_id FOR UPDATE;
  target := CASE WHEN current_row.org_role = 'owner' OR current_row.org_role_manual THEN current_row.org_role
    ELSE mapped END;
  IF target IS DISTINCT FROM current_row.org_role THEN
    UPDATE app.organization_members AS m SET org_role = target
      WHERE m.organization_id = provider.organization_id AND m.user_id = sso_membership_apply.user_id;
    IF current_row.org_role = 'admin' THEN
      FOR space IN SELECT w.id FROM app.workspaces AS w
          WHERE w.organization_id = provider.organization_id ORDER BY w.id LOOP
        PERFORM app.approval_recheck_deciders(space);
      END LOOP;
    END IF;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.sso_membership_apply(provider_id uuid, user_id uuid, groups text[]) OWNER TO shoutory_definer;

CREATE FUNCTION app.sso_owner_guard(fname text, org uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  caller constant uuid := app.principal_id();
  mine text;
BEGIN
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION '%: refused', fname USING ERRCODE = '42501';
  END IF;
  SELECT m.org_role INTO mine FROM app.organization_members AS m
    WHERE m.organization_id = org AND m.user_id = caller;
  IF mine IS NULL THEN RAISE EXCEPTION '%: refused', fname USING ERRCODE = '42501'; END IF;
  IF mine <> 'owner' THEN RAISE EXCEPTION '%: rank_too_low', fname USING ERRCODE = 'SH403'; END IF;
  PERFORM 1 FROM app.organizations AS o WHERE o.id = org FOR NO KEY UPDATE;
END
$$;

ALTER FUNCTION app.sso_owner_guard(fname text, org uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.sso_provider_for_domain(domain text) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  found uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'sso_provider_for_domain', true);
  SELECT p.id INTO found FROM app.organization_sso_domains AS d
    JOIN app.sso_providers AS p ON p.organization_id = d.organization_id
    WHERE d.domain = sso_provider_for_domain.domain AND d.verified_at IS NOT NULL;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN found;
END
$$;

ALTER FUNCTION app.sso_provider_for_domain(domain text) OWNER TO shoutory_definer;

CREATE FUNCTION app.sso_provider_open(provider_id uuid) RETURNS TABLE(id uuid, organization_id uuid, issuer text, client_id text, groups_claim text, admin_mapping_enabled boolean, secret_generation integer, secret_format_version integer, secret_key_id text, secret_iv bytea, secret_ciphertext bytea, secret_auth_tag bytea, secret_wrap_iv bytea, secret_wrap_tag bytea, secret_wrapped_dek bytea, salt bytea)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'sso_provider_open', true);
  RETURN QUERY
    SELECT p.id, p.organization_id, p.issuer, p.client_id, p.groups_claim, p.admin_mapping_enabled,
        p.secret_generation, p.secret_format_version, p.secret_key_id, p.secret_iv, p.secret_ciphertext,
        p.secret_auth_tag, p.secret_wrap_iv, p.secret_wrap_tag, p.secret_wrapped_dek, s.salt
      FROM app.sso_providers AS p
      LEFT JOIN app.organization_key_salts AS s ON s.organization_id = p.organization_id
      WHERE p.id = sso_provider_open.provider_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.sso_provider_open(provider_id uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.sso_provider_save(organization_id uuid, issuer text, client_id text, groups_claim text, admin_mapping_enabled boolean, secret_format_version integer, secret_key_id text, secret_iv bytea, secret_ciphertext bytea, secret_auth_tag bytea, secret_wrap_iv bytea, secret_wrap_tag bytea, secret_wrapped_dek bytea, request_id text, ip_hmac bytea, provider_id uuid DEFAULT NULL::uuid, seal_generation integer DEFAULT NULL::integer) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $_$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  old record;
  held uuid;
  next_generation integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'sso_provider_save', true);
  PERFORM app.sso_owner_guard('sso_provider_save', sso_provider_save.organization_id);
  IF sso_provider_save.issuer IS NULL OR sso_provider_save.issuer !~ '^https://' OR char_length(sso_provider_save.issuer) > 512
     OR sso_provider_save.client_id IS NULL OR char_length(sso_provider_save.client_id) NOT BETWEEN 1 AND 256
     OR sso_provider_save.groups_claim IS NULL OR sso_provider_save.groups_claim !~ '^[A-Za-z0-9_.:/-]{1,64}$'
     OR sso_provider_save.admin_mapping_enabled IS NULL THEN
    RAISE EXCEPTION 'sso_provider_save: the issuer, client_id or groups_claim is out of range' USING ERRCODE = '22023';
  END IF;
  SELECT p.id, p.issuer, p.secret_generation INTO old FROM app.sso_providers AS p
    WHERE p.organization_id = sso_provider_save.organization_id FOR UPDATE;
  IF FOUND AND old.issuer <> sso_provider_save.issuer AND EXISTS (
       SELECT 1 FROM app.sso_identity AS i WHERE i.organization_id = sso_provider_save.organization_id) THEN
    RAISE EXCEPTION 'sso_provider_save: issuer_locked' USING ERRCODE = 'SH409';
  END IF;
  -- The secret is sealed under the generation it will be stored with, so a reseal that moved the row on in between
  -- (or a second save) makes this write refuse rather than leave a secret that cannot be opened.
  next_generation := CASE WHEN FOUND THEN old.secret_generation + 1 ELSE 0 END;
  IF sso_provider_save.seal_generation IS NOT NULL AND sso_provider_save.seal_generation <> next_generation THEN
    RAISE EXCEPTION 'sso_provider_save: secret_generation' USING ERRCODE = 'SH409';
  END IF;
  IF FOUND THEN
    UPDATE app.sso_providers AS p SET issuer = sso_provider_save.issuer, client_id = sso_provider_save.client_id,
        groups_claim = sso_provider_save.groups_claim, admin_mapping_enabled = sso_provider_save.admin_mapping_enabled,
        secret_generation = next_generation, secret_format_version = sso_provider_save.secret_format_version,
        secret_key_id = sso_provider_save.secret_key_id, secret_iv = sso_provider_save.secret_iv,
        secret_ciphertext = sso_provider_save.secret_ciphertext, secret_auth_tag = sso_provider_save.secret_auth_tag,
        secret_wrap_iv = sso_provider_save.secret_wrap_iv, secret_wrap_tag = sso_provider_save.secret_wrap_tag,
        secret_wrapped_dek = sso_provider_save.secret_wrapped_dek, updated_at = now()
      WHERE p.id = old.id;
    held := old.id;
  ELSE
    held := coalesce(sso_provider_save.provider_id, uuidv7());
    INSERT INTO app.sso_providers (id, organization_id, issuer, client_id, groups_claim, admin_mapping_enabled,
        secret_format_version, secret_key_id, secret_iv, secret_ciphertext, secret_auth_tag, secret_wrap_iv,
        secret_wrap_tag, secret_wrapped_dek)
      VALUES (held, sso_provider_save.organization_id, sso_provider_save.issuer, sso_provider_save.client_id,
        sso_provider_save.groups_claim, sso_provider_save.admin_mapping_enabled,
        sso_provider_save.secret_format_version, sso_provider_save.secret_key_id, sso_provider_save.secret_iv,
        sso_provider_save.secret_ciphertext, sso_provider_save.secret_auth_tag, sso_provider_save.secret_wrap_iv,
        sso_provider_save.secret_wrap_tag, sso_provider_save.secret_wrapped_dek);
  END IF;
  PERFORM app.audit_append(NULL, sso_provider_save.organization_id, 'user', caller::text, 'sso.provider_saved',
    'sso_provider', held::text, sso_provider_save.request_id, sso_provider_save.ip_hmac, '{}');
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN held;
END
$_$;

ALTER FUNCTION app.sso_provider_save(organization_id uuid, issuer text, client_id text, groups_claim text, admin_mapping_enabled boolean, secret_format_version integer, secret_key_id text, secret_iv bytea, secret_ciphertext bytea, secret_auth_tag bytea, secret_wrap_iv bytea, secret_wrap_tag bytea, secret_wrapped_dek bytea, request_id text, ip_hmac bytea, provider_id uuid, seal_generation integer) OWNER TO shoutory_definer;

CREATE FUNCTION app.sso_providers_reseal_batch(lim integer, active_key_id text, after_id uuid) RETURNS TABLE(id uuid, organization_id uuid, generation integer, secret_format_version integer, secret_key_id text, secret_iv bytea, secret_ciphertext bytea, secret_auth_tag bytea, secret_wrap_iv bytea, secret_wrap_tag bytea, secret_wrapped_dek bytea, salt bytea)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF lim IS NULL OR lim NOT BETWEEN 1 AND 500 OR sso_providers_reseal_batch.active_key_id IS NULL THEN
    RAISE EXCEPTION 'sso_providers_reseal_batch refuses this limit or key id' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'sso_providers_reseal_batch', true);
  RETURN QUERY
    SELECT p.id, p.organization_id, p.secret_generation, p.secret_format_version, p.secret_key_id, p.secret_iv,
        p.secret_ciphertext, p.secret_auth_tag, p.secret_wrap_iv, p.secret_wrap_tag, p.secret_wrapped_dek, s.salt
      FROM app.sso_providers AS p
      LEFT JOIN app.organization_key_salts AS s ON s.organization_id = p.organization_id
      WHERE p.secret_key_id <> sso_providers_reseal_batch.active_key_id AND (after_id IS NULL OR p.id > after_id)
      ORDER BY p.id LIMIT lim;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.sso_providers_reseal_batch(lim integer, active_key_id text, after_id uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.sso_providers_reseal_write(p_id uuid, p_generation integer, p_ciphertext bytea, p_iv bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_key_id text, p_format_version integer) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  stored integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'sso_providers_reseal_write', true);
  SELECT p.secret_generation INTO stored FROM app.sso_providers AS p WHERE p.id = p_id FOR UPDATE;
  IF NOT FOUND OR stored <> p_generation THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN 'busy';
  END IF;
  UPDATE app.sso_providers AS p SET secret_ciphertext = p_ciphertext, secret_iv = p_iv, secret_auth_tag = p_auth_tag,
      secret_wrap_iv = p_wrap_iv, secret_wrap_tag = p_wrap_tag, secret_wrapped_dek = p_wrapped_dek,
      secret_key_id = p_key_id, secret_format_version = p_format_version, secret_generation = p_generation + 1
    WHERE p.id = p_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN 'resealed';
END
$$;

ALTER FUNCTION app.sso_providers_reseal_write(p_id uuid, p_generation integer, p_ciphertext bytea, p_iv bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_key_id text, p_format_version integer) OWNER TO shoutory_definer;

CREATE FUNCTION app.sso_session_cap(session_id uuid) RETURNS timestamp with time zone
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  cap timestamptz;
BEGIN
  PERFORM set_config('app.job_purpose', 'sso_session_cap', true);
  SELECT s.created_at + make_interval(hours => o.sso_session_max_hours) INTO cap
    FROM app.sso_session_tokens AS k
    JOIN auth.session AS s ON s.id = k.session_id
    JOIN app.organizations AS o ON o.id = k.organization_id
    WHERE k.session_id = sso_session_cap.session_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN cap;
END
$$;

ALTER FUNCTION app.sso_session_cap(session_id uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.sso_session_hours_set(organization_id uuid, hours integer, request_id text, ip_hmac bytea) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
BEGIN
  PERFORM set_config('app.job_purpose', 'sso_session_hours_set', true);
  PERFORM app.sso_owner_guard('sso_session_hours_set', sso_session_hours_set.organization_id);
  IF sso_session_hours_set.hours IS NULL OR sso_session_hours_set.hours NOT BETWEEN 1 AND 24 THEN
    RAISE EXCEPTION 'sso_session_hours_set: the lifetime is 1 to 24 hours' USING ERRCODE = '22023';
  END IF;
  UPDATE app.organizations AS o SET sso_session_max_hours = sso_session_hours_set.hours
    WHERE o.id = sso_session_hours_set.organization_id;
  PERFORM app.audit_append(NULL, sso_session_hours_set.organization_id, 'user', caller::text,
    'sso.session_lifetime_changed', 'organization', sso_session_hours_set.organization_id::text,
    sso_session_hours_set.request_id, sso_session_hours_set.ip_hmac,
    jsonb_build_object('hours', sso_session_hours_set.hours));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.sso_session_hours_set(organization_id uuid, hours integer, request_id text, ip_hmac bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.sso_session_register(session_id uuid, provider_id uuid, secret_format_version integer, secret_key_id text, secret_iv bytea, secret_ciphertext bytea, secret_auth_tag bytea, secret_wrap_iv bytea, secret_wrap_tag bytea, secret_wrapped_dek bytea) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  org uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'sso_session_register', true);
  SELECT p.organization_id INTO org FROM app.sso_providers AS p WHERE p.id = sso_session_register.provider_id;
  IF org IS NULL THEN RAISE EXCEPTION 'sso_session_register: refused' USING ERRCODE = '42501'; END IF;
  INSERT INTO app.sso_session_tokens (session_id, organization_id, secret_format_version, secret_key_id, secret_iv,
      secret_ciphertext, secret_auth_tag, secret_wrap_iv, secret_wrap_tag, secret_wrapped_dek)
    VALUES (sso_session_register.session_id, org, sso_session_register.secret_format_version,
      sso_session_register.secret_key_id, sso_session_register.secret_iv, sso_session_register.secret_ciphertext,
      sso_session_register.secret_auth_tag, sso_session_register.secret_wrap_iv,
      sso_session_register.secret_wrap_tag, sso_session_register.secret_wrapped_dek);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.sso_session_register(session_id uuid, provider_id uuid, secret_format_version integer, secret_key_id text, secret_iv bytea, secret_ciphertext bytea, secret_auth_tag bytea, secret_wrap_iv bytea, secret_wrap_tag bytea, secret_wrapped_dek bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.sso_session_tokens_reseal_batch(lim integer, active_key_id text, after_id uuid) RETURNS TABLE(id uuid, organization_id uuid, generation integer, secret_format_version integer, secret_key_id text, secret_iv bytea, secret_ciphertext bytea, secret_auth_tag bytea, secret_wrap_iv bytea, secret_wrap_tag bytea, secret_wrapped_dek bytea, salt bytea)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF lim IS NULL OR lim NOT BETWEEN 1 AND 500 OR sso_session_tokens_reseal_batch.active_key_id IS NULL THEN
    RAISE EXCEPTION 'sso_session_tokens_reseal_batch refuses this limit or key id' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'sso_session_tokens_reseal_batch', true);
  RETURN QUERY
    SELECT k.session_id, k.organization_id, k.secret_generation, k.secret_format_version, k.secret_key_id,
        k.secret_iv, k.secret_ciphertext, k.secret_auth_tag, k.secret_wrap_iv, k.secret_wrap_tag,
        k.secret_wrapped_dek, s.salt
      FROM app.sso_session_tokens AS k
      LEFT JOIN app.organization_key_salts AS s ON s.organization_id = k.organization_id
      WHERE k.secret_ciphertext IS NOT NULL AND k.secret_key_id <> sso_session_tokens_reseal_batch.active_key_id
        AND (after_id IS NULL OR k.session_id > after_id)
      ORDER BY k.session_id LIMIT lim;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.sso_session_tokens_reseal_batch(lim integer, active_key_id text, after_id uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.sso_session_tokens_reseal_write(p_id uuid, p_generation integer, p_ciphertext bytea, p_iv bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_key_id text, p_format_version integer) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  stored integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'sso_session_tokens_reseal_write', true);
  SELECT k.secret_generation INTO stored FROM app.sso_session_tokens AS k WHERE k.session_id = p_id FOR UPDATE;
  IF NOT FOUND OR stored <> p_generation THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN 'busy';
  END IF;
  UPDATE app.sso_session_tokens AS k SET secret_ciphertext = p_ciphertext, secret_iv = p_iv,
      secret_auth_tag = p_auth_tag, secret_wrap_iv = p_wrap_iv, secret_wrap_tag = p_wrap_tag,
      secret_wrapped_dek = p_wrapped_dek, secret_key_id = p_key_id, secret_format_version = p_format_version,
      secret_generation = p_generation + 1, version = k.version + 1
    WHERE k.session_id = p_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN 'resealed';
END
$$;

ALTER FUNCTION app.sso_session_tokens_reseal_write(p_id uuid, p_generation integer, p_ciphertext bytea, p_iv bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_key_id text, p_format_version integer) OWNER TO shoutory_definer;

CREATE FUNCTION app.sso_sweep_claim(lim integer, lease interval) RETURNS TABLE(session_id uuid, organization_id uuid, version bigint, secret_generation integer, secret_format_version integer, secret_key_id text, secret_iv bytea, secret_ciphertext bytea, secret_auth_tag bytea, secret_wrap_iv bytea, secret_wrap_tag bytea, secret_wrapped_dek bytea, provider_id uuid, issuer text, client_id text, provider_generation integer, provider_format_version integer, provider_key_id text, provider_iv bytea, provider_ciphertext bytea, provider_auth_tag bytea, provider_wrap_iv bytea, provider_wrap_tag bytea, provider_wrapped_dek bytea, salt bytea)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'sso_sweep' THEN
    RAISE EXCEPTION 'sso_sweep_claim: refused' USING ERRCODE = '42501';
  END IF;
  IF lim IS NULL OR lim NOT BETWEEN 1 AND 500 OR lease IS NULL OR lease NOT BETWEEN interval '1 minute' AND interval '1 hour' THEN
    RAISE EXCEPTION 'sso_sweep_claim: the limit is 1 to 500 and the lease 1 minute to 1 hour' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'sso_sweep_claim', true);
  RETURN QUERY
    WITH picked AS (
      SELECT k.session_id AS sid FROM app.sso_session_tokens AS k
        WHERE k.secret_ciphertext IS NOT NULL AND k.ended_at IS NULL
          AND (k.lease_until IS NULL OR k.lease_until <= clock_timestamp())
          AND (k.last_checked_at IS NULL OR k.last_checked_at <= clock_timestamp() - interval '10 minutes')
        ORDER BY k.last_checked_at NULLS FIRST, k.created_at
        LIMIT sso_sweep_claim.lim
        FOR UPDATE OF k SKIP LOCKED
    ), claimed AS (
      UPDATE app.sso_session_tokens AS k SET lease_until = clock_timestamp() + sso_sweep_claim.lease,
          version = k.version + 1
        FROM picked WHERE k.session_id = picked.sid
        RETURNING k.*
    )
    SELECT c.session_id, c.organization_id, c.version, c.secret_generation, c.secret_format_version, c.secret_key_id,
        c.secret_iv, c.secret_ciphertext, c.secret_auth_tag, c.secret_wrap_iv, c.secret_wrap_tag,
        c.secret_wrapped_dek, p.id, p.issuer, p.client_id, p.secret_generation, p.secret_format_version,
        p.secret_key_id, p.secret_iv, p.secret_ciphertext, p.secret_auth_tag, p.secret_wrap_iv, p.secret_wrap_tag,
        p.secret_wrapped_dek, s.salt
      FROM claimed AS c
      JOIN app.sso_providers AS p ON p.organization_id = c.organization_id
      LEFT JOIN app.organization_key_salts AS s ON s.organization_id = c.organization_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.sso_sweep_claim(lim integer, lease interval) OWNER TO shoutory_definer;

CREATE FUNCTION app.sso_sweep_ended(lim integer) RETURNS TABLE(session_id uuid)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'sso_sweep' THEN
    RAISE EXCEPTION 'sso_sweep_ended: refused' USING ERRCODE = '42501';
  END IF;
  IF lim IS NULL OR lim NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'sso_sweep_ended: the limit is 1 to 500' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'sso_sweep_ended', true);
  RETURN QUERY
    SELECT k.session_id FROM app.sso_session_tokens AS k WHERE k.ended_at IS NOT NULL
      ORDER BY k.ended_at LIMIT sso_sweep_ended.lim;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.sso_sweep_ended(lim integer) OWNER TO shoutory_definer;

CREATE FUNCTION app.sso_sweep_settle(session_id uuid, expected_version bigint, outcome text, secret_key_id text DEFAULT NULL::text, secret_iv bytea DEFAULT NULL::bytea, secret_ciphertext bytea DEFAULT NULL::bytea, secret_auth_tag bytea DEFAULT NULL::bytea, secret_wrap_iv bytea DEFAULT NULL::bytea, secret_wrap_tag bytea DEFAULT NULL::bytea, secret_wrapped_dek bytea DEFAULT NULL::bytea, secret_format_version integer DEFAULT NULL::integer) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  changed integer;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'sso_sweep' THEN
    RAISE EXCEPTION 'sso_sweep_settle: refused' USING ERRCODE = '42501';
  END IF;
  IF sso_sweep_settle.outcome IS NULL OR sso_sweep_settle.outcome NOT IN ('checked', 'ended', 'rotated')
     OR (sso_sweep_settle.outcome = 'rotated' AND (sso_sweep_settle.secret_ciphertext IS NULL
       OR sso_sweep_settle.secret_format_version IS NULL
       OR octet_length(sso_sweep_settle.secret_iv) IS DISTINCT FROM 12)) THEN
    RAISE EXCEPTION 'sso_sweep_settle: the outcome is checked, ended or rotated (with the sealed token)'
      USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'sso_sweep_settle', true);
  UPDATE app.sso_session_tokens AS k SET lease_until = NULL, last_checked_at = clock_timestamp(),
        ended_at = CASE WHEN sso_sweep_settle.outcome = 'ended' THEN clock_timestamp() ELSE k.ended_at END,
        secret_key_id = CASE WHEN sso_sweep_settle.outcome = 'rotated' THEN sso_sweep_settle.secret_key_id ELSE k.secret_key_id END,
        secret_iv = CASE WHEN sso_sweep_settle.outcome = 'rotated' THEN sso_sweep_settle.secret_iv ELSE k.secret_iv END,
        secret_ciphertext = CASE WHEN sso_sweep_settle.outcome = 'rotated' THEN sso_sweep_settle.secret_ciphertext ELSE k.secret_ciphertext END,
        secret_auth_tag = CASE WHEN sso_sweep_settle.outcome = 'rotated' THEN sso_sweep_settle.secret_auth_tag ELSE k.secret_auth_tag END,
        secret_wrap_iv = CASE WHEN sso_sweep_settle.outcome = 'rotated' THEN sso_sweep_settle.secret_wrap_iv ELSE k.secret_wrap_iv END,
        secret_wrap_tag = CASE WHEN sso_sweep_settle.outcome = 'rotated' THEN sso_sweep_settle.secret_wrap_tag ELSE k.secret_wrap_tag END,
        secret_wrapped_dek = CASE WHEN sso_sweep_settle.outcome = 'rotated' THEN sso_sweep_settle.secret_wrapped_dek ELSE k.secret_wrapped_dek END,
        secret_format_version = CASE WHEN sso_sweep_settle.outcome = 'rotated' THEN sso_sweep_settle.secret_format_version ELSE k.secret_format_version END,
        secret_generation = CASE WHEN sso_sweep_settle.outcome = 'rotated' THEN k.secret_generation + 1 ELSE k.secret_generation END
      WHERE k.session_id = sso_sweep_settle.session_id AND k.version = sso_sweep_settle.expected_version;
  GET DIAGNOSTICS changed = ROW_COUNT;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN changed = 1;
END
$$;

ALTER FUNCTION app.sso_sweep_settle(session_id uuid, expected_version bigint, outcome text, secret_key_id text, secret_iv bytea, secret_ciphertext bytea, secret_auth_tag bytea, secret_wrap_iv bytea, secret_wrap_tag bytea, secret_wrapped_dek bytea, secret_format_version integer) OWNER TO shoutory_definer;

CREATE FUNCTION app.tenancy_enter(fname text, ws uuid, caller uuid, need integer) RETURNS integer
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  have integer := app.tenancy_rank(ws, caller);
BEGIN
  IF have = 0 THEN RAISE EXCEPTION '%: refused', fname USING ERRCODE = '42501'; END IF;
  PERFORM app.tenancy_lock(ws);
  have := app.tenancy_rank(ws, caller);
  IF have = 0 THEN RAISE EXCEPTION '%: refused', fname USING ERRCODE = '42501'; END IF;
  IF have < need THEN RAISE EXCEPTION '%: rank_too_low', fname USING ERRCODE = 'SH403'; END IF;
  IF fname NOT IN ('workspace_archive', 'workspace_unarchive')
     AND EXISTS (SELECT 1 FROM app.workspaces AS w WHERE w.id = ws AND w.archived_at IS NOT NULL) THEN
    RAISE EXCEPTION '%: workspace_archived', fname USING ERRCODE = 'SH409';
  END IF;
  RETURN have;
END
$$;

ALTER FUNCTION app.tenancy_enter(fname text, ws uuid, caller uuid, need integer) OWNER TO shoutory_definer;

CREATE FUNCTION app.tenancy_lock(ws uuid) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  org uuid;
BEGIN
  SELECT w.organization_id INTO org FROM app.workspaces AS w WHERE w.id = ws;
  PERFORM 1 FROM app.organizations AS o WHERE o.id = org FOR NO KEY UPDATE;
  PERFORM 1 FROM app.workspaces AS w WHERE w.id = ws FOR NO KEY UPDATE;
END
$$;

ALTER FUNCTION app.tenancy_lock(ws uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.tenancy_rank(ws uuid, who uuid) RETURNS integer
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  SELECT CASE WHEN app.user_suspended(who) THEN 0 ELSE greatest(
    coalesce((SELECT CASE WHEN ro.workspace_id IS NULL THEN app.role_weight(ro.key)
                          ELSE app.permission_tier(ro.permissions) END
              FROM app.workspace_members AS m JOIN app.roles AS ro ON ro.id = m.role_id
              WHERE m.workspace_id = ws AND m.user_id = who AND m.status = 'active'), 0),
    CASE WHEN EXISTS (SELECT 1 FROM app.workspaces AS w
                      JOIN app.organization_members AS om ON om.organization_id = w.organization_id
                      WHERE w.id = ws AND om.user_id = who AND om.org_role IN ('owner', 'admin')) THEN 4 ELSE 0 END) END
$$;

ALTER FUNCTION app.tenancy_rank(ws uuid, who uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.undo_approval_decision(p_ws uuid, p_request uuid, p_request_id text, p_ip bytea) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  done record;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL OR NOT (p_ws = ANY (app.ws_ids())) THEN
    RAISE EXCEPTION 'approval: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM app.approval_lock_policy(p_ws);
  SELECT u.* INTO done FROM app.approval_undo(p_ws, p_request, 'member', caller, NULL) AS u;
  PERFORM app.audit_insert('approval.undone', 'approval_request', p_request::text, p_request_id, p_ip,
    jsonb_build_object('step_no', done.undone_step, 'post_id', done.undone_post));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.undo_approval_decision(p_ws uuid, p_request uuid, p_request_id text, p_ip bytea) OWNER TO shoutory_definer;

RESET ROLE;
CREATE FUNCTION app.workspace_approval_required(workspace_id uuid) RETURNS boolean
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  SELECT EXISTS (
    SELECT 1 FROM app.approval_policies AS p WHERE p.workspace_id = workspace_approval_required.workspace_id AND p.active)
$$;

ALTER FUNCTION app.workspace_approval_required(workspace_id uuid) OWNER TO shoutory_owner;

SET ROLE shoutory_definer;
CREATE FUNCTION app.workspace_archive(workspace_id uuid, request_id text, ip_hmac bytea) RETURNS timestamp with time zone
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  cur record;
BEGIN
  PERFORM set_config('app.job_purpose', 'workspace_archive', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'workspace_archive: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM app.tenancy_enter('workspace_archive', workspace_archive.workspace_id, caller, 4);
  SELECT w.organization_id, w.archived_at, w.deletion_requested_at INTO cur FROM app.workspaces AS w
    WHERE w.id = workspace_archive.workspace_id;
  IF cur.deletion_requested_at IS NOT NULL THEN
    RAISE EXCEPTION 'workspace_archive: deletion_requested' USING ERRCODE = 'SH409';
  END IF;
  IF cur.archived_at IS NULL THEN
    UPDATE app.workspaces AS w SET archived_at = clock_timestamp() WHERE w.id = workspace_archive.workspace_id
      RETURNING w.archived_at INTO cur.archived_at;
    PERFORM app.audit_append(workspace_archive.workspace_id, cur.organization_id, 'user', caller::text,
      'workspace.archived', 'workspace', workspace_archive.workspace_id::text, workspace_archive.request_id,
      workspace_archive.ip_hmac, '{}');
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN cur.archived_at;
END
$$;

ALTER FUNCTION app.workspace_archive(workspace_id uuid, request_id text, ip_hmac bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.workspace_avatar_set(workspace_id uuid, media_id uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  asset record;
BEGIN
  PERFORM set_config('app.job_purpose', 'workspace_avatar_set', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'workspace_avatar_set: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM app.tenancy_enter('workspace_avatar_set', workspace_avatar_set.workspace_id, caller, 4);
  IF workspace_avatar_set.media_id IS NOT NULL THEN
    SELECT a.mime, a.state INTO asset FROM app.media_assets AS a
      WHERE a.workspace_id = workspace_avatar_set.workspace_id AND a.id = workspace_avatar_set.media_id FOR SHARE;
    IF NOT FOUND OR asset.state = 'deleted' THEN
      RAISE EXCEPTION 'workspace_avatar_set: refused' USING ERRCODE = '42501';
    END IF;
    IF asset.state <> 'ready' OR asset.mime NOT LIKE 'image/%' THEN
      RAISE EXCEPTION 'workspace_avatar_set: media_unavailable' USING ERRCODE = 'SH422';
    END IF;
  END IF;
  UPDATE app.workspaces AS w SET avatar = workspace_avatar_set.media_id WHERE w.id = workspace_avatar_set.workspace_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.workspace_avatar_set(workspace_id uuid, media_id uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.workspace_create(organization_id uuid, name text, requested_slug text, tz text, request_id text, ip_hmac bytea, bucket_key text, key uuid, template uuid, slug_fixed boolean) RETURNS TABLE(id uuid, slug text, colour text, default_tz text, replayed boolean)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
#variable_conflict use_column
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  org constant uuid := workspace_create.organization_id;
  new_id uuid;
  owner_role uuid;
  spent record;
  prev record;
  tpl record;
  org_requested timestamptz;
BEGIN
  PERFORM set_config('app.job_purpose', 'workspace_create', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user'
     OR NOT EXISTS (SELECT 1 FROM app.organization_members AS m
                    WHERE m.organization_id = org AND m.user_id = caller AND m.org_role IN ('owner', 'admin')) THEN
    RAISE EXCEPTION 'workspace_create refuses this caller' USING ERRCODE = '42501';
  END IF;
  IF workspace_create.key IS NOT NULL AND uuid_extract_version(workspace_create.key) IS DISTINCT FROM 7 THEN
    RAISE EXCEPTION 'workspace_create: the key is a UUIDv7' USING ERRCODE = '22023';
  END IF;
  IF workspace_create.tz IS NULL AND workspace_create.template IS NULL THEN
    RAISE EXCEPTION 'workspace_create: a time zone or a template is needed' USING ERRCODE = '22023';
  END IF;
  IF workspace_create.tz IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_timezone_names AS z WHERE z.name = workspace_create.tz) THEN
    RAISE EXCEPTION 'workspace_create: unknown time zone' USING ERRCODE = '22023';
  END IF;
  new_id := coalesce(workspace_create.key, uuidv7());
  SELECT o.deletion_requested_at INTO org_requested FROM app.organizations AS o WHERE o.id = org FOR NO KEY UPDATE;
  IF NOT EXISTS (SELECT 1 FROM app.organization_members AS m
                 WHERE m.organization_id = org AND m.user_id = caller AND m.org_role IN ('owner', 'admin')) THEN
    RAISE EXCEPTION 'workspace_create refuses this caller' USING ERRCODE = '42501';
  END IF;
  SELECT w.organization_id AS org, w.name, w.slug, w.colour, w.default_tz,
      EXISTS (SELECT 1 FROM app.workspace_members AS m JOIN app.roles AS r ON r.id = m.role_id
              WHERE m.workspace_id = w.id AND m.user_id = caller AND m.status = 'active'
                AND r.workspace_id IS NULL AND r.key = 'owner') AS mine
    INTO prev FROM app.workspaces AS w WHERE w.id = new_id;
  IF FOUND THEN
    IF prev.org IS DISTINCT FROM org OR prev.name IS DISTINCT FROM workspace_create.name
       OR (workspace_create.tz IS NOT NULL AND prev.default_tz IS DISTINCT FROM workspace_create.tz)
       OR (workspace_create.slug_fixed AND prev.slug IS DISTINCT FROM workspace_create.requested_slug) OR NOT prev.mine THEN
      RAISE EXCEPTION 'workspace_create: idempotency_key_reused' USING ERRCODE = 'SH422';
    END IF;
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN QUERY SELECT new_id, prev.slug, prev.colour, prev.default_tz, true;
    RETURN;
  END IF;
  -- A workspace made now would carry no deletion date, and the organization could never be purged.
  IF org_requested IS NOT NULL THEN
    RAISE EXCEPTION 'workspace_create: organization_in_deletion' USING ERRCODE = 'SH409';
  END IF;
  IF workspace_create.template IS NOT NULL THEN
    SELECT w.colour, w.default_tz, w.lateness_tolerance INTO tpl FROM app.workspaces AS w
      WHERE w.id = workspace_create.template AND w.organization_id = org;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'workspace_create refuses this caller' USING ERRCODE = '42501';
    END IF;
  END IF;
  IF (SELECT count(*) FROM app.workspaces AS w WHERE w.organization_id = org) >= 100 THEN
    RAISE EXCEPTION 'workspace_create: organization_workspace_cap' USING ERRCODE = '53400';
  END IF;
  SELECT t.allowed, t.retry_after_seconds INTO spent
    FROM app.bucket_take(workspace_create.bucket_key, 'tenant_create', 1) AS t;
  IF NOT spent.allowed THEN
    RAISE EXCEPTION 'workspace_create: rate_limited' USING ERRCODE = 'SH429',
      DETAIL = format('retry after %s seconds', spent.retry_after_seconds);
  END IF;
  SELECT r.id INTO owner_role FROM app.roles AS r WHERE r.workspace_id IS NULL AND r.key = 'owner';
  IF workspace_create.template IS NULL THEN
    INSERT INTO app.workspaces (id, organization_id, name, slug, default_tz)
      VALUES (new_id, org, workspace_create.name, workspace_create.requested_slug, workspace_create.tz);
  ELSE
    INSERT INTO app.workspaces (id, organization_id, name, slug, default_tz, colour, lateness_tolerance)
      VALUES (new_id, org, workspace_create.name, workspace_create.requested_slug,
              coalesce(workspace_create.tz, tpl.default_tz), tpl.colour, tpl.lateness_tolerance);
  END IF;
  INSERT INTO app.workspace_members (workspace_id, user_id, role_id) VALUES (new_id, caller, owner_role);
  PERFORM app.audit_append(new_id, org, 'user', caller::text, 'workspace.created', 'workspace', new_id::text,
    workspace_create.request_id, workspace_create.ip_hmac, '{}');
  RETURN QUERY SELECT w.id, w.slug, w.colour, w.default_tz, false FROM app.workspaces AS w WHERE w.id = new_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.workspace_create(organization_id uuid, name text, requested_slug text, tz text, request_id text, ip_hmac bytea, bucket_key text, key uuid, template uuid, slug_fixed boolean) OWNER TO shoutory_definer;

CREATE FUNCTION app.workspace_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF OLD.archived_at IS NOT NULL AND NEW.archived_at IS NOT NULL
     AND (SELECT app.job_purpose()) IS DISTINCT FROM 'purge_rows'
     -- A restore holds an archived workspace too, so that bringing it back later sends nothing unasked.
     AND NOT (current_user = 'shoutory_definer' AND coalesce((SELECT app.job_purpose()), '') = 'restore_hold') THEN
    RAISE EXCEPTION 'workspace_guard: workspace_archived' USING ERRCODE = 'SH409';
  END IF;
  RETURN NEW;
END
$$;

ALTER FUNCTION app.workspace_guard() OWNER TO shoutory_definer;

CREATE FUNCTION app.workspace_owner_guard() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  spaces constant uuid[] := CASE TG_OP
    WHEN 'DELETE' THEN ARRAY[OLD.workspace_id]
    WHEN 'INSERT' THEN ARRAY[NEW.workspace_id]
    ELSE ARRAY[OLD.workspace_id, NEW.workspace_id] END;
  bad uuid;
BEGIN
  IF TG_OP = 'DELETE' AND app.principal_kind() = 'job' AND prior = 'erasure_replay' THEN
    RETURN NULL;
  END IF;
  PERFORM set_config('app.job_purpose', 'workspace_owner_guard', true);
  SELECT g.id INTO bad FROM unnest(spaces) AS g (id)
    WHERE EXISTS (SELECT 1 FROM app.workspaces AS w WHERE w.id = g.id AND NOT EXISTS (
        SELECT 1 FROM app.organizations AS o
          WHERE o.id = w.organization_id AND o.type = 'personal' AND o.deletion_requested_at IS NOT NULL))
      AND (SELECT count(*) FROM app.workspace_members AS m JOIN app.roles AS r ON r.id = m.role_id
           WHERE m.workspace_id = g.id AND r.workspace_id IS NULL AND r.key = 'owner') <> 1
    LIMIT 1;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'workspace % must have exactly one owner', bad USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END
$$;

ALTER FUNCTION app.workspace_owner_guard() OWNER TO shoutory_definer;

CREATE FUNCTION app.workspace_salt_ensure(workspace_id uuid, salt bytea) RETURNS bytea
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  held bytea;
BEGIN
  PERFORM set_config('app.job_purpose', 'workspace_salt_ensure', true);
  PERFORM app.credential_caller(workspace_salt_ensure.workspace_id);
  IF workspace_salt_ensure.salt IS NULL OR octet_length(workspace_salt_ensure.salt) <> 32 THEN
    RAISE EXCEPTION 'workspace_salt_ensure: the salt must be 32 bytes' USING ERRCODE = '22023';
  END IF;
  INSERT INTO app.workspace_key_salts (workspace_id, salt)
    VALUES (workspace_salt_ensure.workspace_id, workspace_salt_ensure.salt)
    ON CONFLICT ON CONSTRAINT workspace_key_salts_pkey DO NOTHING;
  SELECT s.salt INTO held FROM app.workspace_key_salts AS s WHERE s.workspace_id = workspace_salt_ensure.workspace_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN held;
END
$$;

ALTER FUNCTION app.workspace_salt_ensure(workspace_id uuid, salt bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.workspace_unarchive(workspace_id uuid, request_id text, ip_hmac bytea) RETURNS timestamp with time zone
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  cur record;
BEGIN
  PERFORM set_config('app.job_purpose', 'workspace_unarchive', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'workspace_unarchive: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM app.tenancy_enter('workspace_unarchive', workspace_unarchive.workspace_id, caller, 4);
  SELECT w.organization_id, w.archived_at INTO cur FROM app.workspaces AS w
    WHERE w.id = workspace_unarchive.workspace_id;
  IF cur.archived_at IS NOT NULL THEN
    UPDATE app.workspaces AS w SET archived_at = NULL WHERE w.id = workspace_unarchive.workspace_id;
    PERFORM app.audit_append(workspace_unarchive.workspace_id, cur.organization_id, 'user', caller::text,
      'workspace.restored', 'workspace', workspace_unarchive.workspace_id::text, workspace_unarchive.request_id,
      workspace_unarchive.ip_hmac, '{}');
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN NULL;
END
$$;

ALTER FUNCTION app.workspace_unarchive(workspace_id uuid, request_id text, ip_hmac bytea) OWNER TO shoutory_definer;

RESET ROLE;
CREATE TABLE app.invitations (
    id uuid DEFAULT uuidv7() NOT NULL,
    workspace_id uuid NOT NULL,
    email text NOT NULL,
    role_id uuid NOT NULL,
    token_hash bytea NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    accepted_at timestamp with time zone,
    accepted_by uuid,
    revoked_at timestamp with time zone,
    invited_by uuid NOT NULL,
    CONSTRAINT invitations_email_check CHECK (((email = lower(email)) AND ((char_length(email) >= 3) AND (char_length(email) <= 254)))),
    CONSTRAINT invitations_token_hash_check CHECK ((octet_length(token_hash) = 32))
);

ALTER TABLE ONLY app.invitations FORCE ROW LEVEL SECURITY;

ALTER TABLE app.invitations OWNER TO shoutory_owner;

CREATE TABLE app.organization_invitations (
    id uuid DEFAULT uuidv7() NOT NULL,
    organization_id uuid NOT NULL,
    email text NOT NULL,
    org_role text NOT NULL,
    token_hash bytea NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    accepted_at timestamp with time zone,
    accepted_by uuid,
    revoked_at timestamp with time zone,
    invited_by uuid NOT NULL,
    CONSTRAINT organization_invitations_email_check CHECK (((email = lower(email)) AND ((char_length(email) >= 3) AND (char_length(email) <= 254)))),
    CONSTRAINT organization_invitations_org_role_check CHECK ((org_role = ANY (ARRAY['admin'::text, 'member'::text, 'billing'::text]))),
    CONSTRAINT organization_invitations_token_hash_check CHECK ((octet_length(token_hash) = 32))
);

ALTER TABLE ONLY app.organization_invitations FORCE ROW LEVEL SECURITY;

ALTER TABLE app.organization_invitations OWNER TO shoutory_owner;

CREATE TABLE app.organization_key_salts (
    organization_id uuid NOT NULL,
    salt bytea NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT organization_key_salts_salt_check CHECK ((octet_length(salt) = 32))
);

ALTER TABLE ONLY app.organization_key_salts FORCE ROW LEVEL SECURITY;

ALTER TABLE app.organization_key_salts OWNER TO shoutory_owner;

CREATE TABLE app.organization_members (
    organization_id uuid NOT NULL,
    user_id uuid NOT NULL,
    org_role text NOT NULL,
    org_role_manual boolean DEFAULT false NOT NULL,
    break_glass boolean DEFAULT false NOT NULL,
    CONSTRAINT organization_members_break_glass_owner_check CHECK (((NOT break_glass) OR (org_role = 'owner'::text))),
    CONSTRAINT organization_members_org_role_check CHECK ((org_role = ANY (ARRAY['owner'::text, 'admin'::text, 'member'::text, 'billing'::text])))
);

ALTER TABLE ONLY app.organization_members FORCE ROW LEVEL SECURITY;

ALTER TABLE app.organization_members OWNER TO shoutory_owner;

CREATE TABLE app.organization_sso_domains (
    id uuid DEFAULT uuidv7() NOT NULL,
    organization_id uuid NOT NULL,
    domain text NOT NULL,
    verified_at timestamp with time zone,
    last_reverified_at timestamp with time zone,
    enforced boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    pepper_version text,
    CONSTRAINT organization_sso_domains_domain_check CHECK (((char_length(domain) BETWEEN 3 AND 253) AND (domain ~ '^[a-z0-9-]+(\.[a-z0-9-]+)+$'::text))),
    CONSTRAINT organization_sso_domains_pepper_version_check CHECK (((pepper_version IS NULL) OR ((verified_at IS NOT NULL) AND (pepper_version ~ '^[0-9a-f]{8}$'::text))))
);

ALTER TABLE ONLY app.organization_sso_domains FORCE ROW LEVEL SECURITY;

ALTER TABLE app.organization_sso_domains OWNER TO shoutory_owner;

CREATE TABLE app.organizations (
    id uuid DEFAULT uuidv7() NOT NULL,
    name text NOT NULL,
    slug text NOT NULL,
    type text NOT NULL,
    region text DEFAULT 'default'::text NOT NULL,
    deletion_requested_at timestamp with time zone,
    audit_retention_floor_months integer DEFAULT 12 NOT NULL,
    sso_session_max_hours integer DEFAULT 12 NOT NULL,
    CONSTRAINT organizations_audit_retention_floor_bounds CHECK (((audit_retention_floor_months >= 12) AND (audit_retention_floor_months <= 84))),
    CONSTRAINT organizations_name_check CHECK (((char_length(name) >= 1) AND (char_length(name) <= 128))),
    CONSTRAINT organizations_region_check CHECK (((char_length(region) >= 1) AND (char_length(region) <= 64))),
    CONSTRAINT organizations_slug_check CHECK ((slug ~ '^[a-z0-9][a-z0-9-]{0,62}$'::text)),
    CONSTRAINT organizations_sso_session_max_hours_check CHECK (((sso_session_max_hours >= 1) AND (sso_session_max_hours <= 24))),
    CONSTRAINT organizations_type_check CHECK ((type = ANY (ARRAY['agency'::text, 'team'::text, 'personal'::text])))
);

ALTER TABLE ONLY app.organizations FORCE ROW LEVEL SECURITY;

ALTER TABLE app.organizations OWNER TO shoutory_owner;

CREATE TABLE app.permission_codes (
    code text NOT NULL,
    tier integer NOT NULL,
    owner_only boolean NOT NULL,
    CONSTRAINT permission_codes_code_check CHECK ((code ~ '^[a-z][a-z_]*\.[a-z_]+$'::text)),
    CONSTRAINT permission_codes_owner_tier_check CHECK ((owner_only = (tier = 5))),
    CONSTRAINT permission_codes_tier_check CHECK (((tier >= 1) AND (tier <= 5)))
);

ALTER TABLE ONLY app.permission_codes FORCE ROW LEVEL SECURITY;

ALTER TABLE app.permission_codes OWNER TO shoutory_owner;

CREATE TABLE app.roles (
    id uuid DEFAULT uuidv7() NOT NULL,
    workspace_id uuid,
    key text NOT NULL,
    name text NOT NULL,
    permissions text[] NOT NULL,
    archived_at timestamp with time zone,
    CONSTRAINT roles_key_check CHECK ((key ~ '^[a-z][a-z0-9_-]{0,63}$'::text)),
    CONSTRAINT roles_name_check CHECK (((char_length(name) >= 1) AND (char_length(name) <= 128))),
    CONSTRAINT roles_permissions_check CHECK ((cardinality(permissions) <= 64))
);

ALTER TABLE ONLY app.roles FORCE ROW LEVEL SECURITY;

ALTER TABLE app.roles OWNER TO shoutory_owner;

CREATE TABLE app.sso_group_mappings (
    id uuid DEFAULT uuidv7() NOT NULL,
    organization_id uuid NOT NULL,
    idp_group text NOT NULL,
    role_key text NOT NULL,
    CONSTRAINT sso_group_mappings_idp_group_check CHECK (((char_length(idp_group) >= 1) AND (char_length(idp_group) <= 256))),
    CONSTRAINT sso_group_mappings_role_key_check CHECK ((role_key = ANY (ARRAY['admin'::text, 'member'::text, 'billing'::text])))
);

ALTER TABLE ONLY app.sso_group_mappings FORCE ROW LEVEL SECURITY;

ALTER TABLE app.sso_group_mappings OWNER TO shoutory_owner;

CREATE TABLE app.sso_identity (
    issuer text NOT NULL,
    sub text NOT NULL,
    user_id uuid NOT NULL,
    organization_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT sso_identity_sub_check CHECK (((char_length(sub) >= 1) AND (char_length(sub) <= 255)))
);

ALTER TABLE ONLY app.sso_identity FORCE ROW LEVEL SECURITY;

ALTER TABLE app.sso_identity OWNER TO shoutory_owner;

CREATE TABLE app.sso_providers (
    id uuid DEFAULT uuidv7() NOT NULL,
    organization_id uuid NOT NULL,
    issuer text NOT NULL,
    client_id text NOT NULL,
    groups_claim text DEFAULT 'groups'::text NOT NULL,
    admin_mapping_enabled boolean DEFAULT false NOT NULL,
    secret_generation integer DEFAULT 0 NOT NULL,
    secret_format_version integer NOT NULL,
    secret_key_id text NOT NULL,
    secret_iv bytea NOT NULL,
    secret_ciphertext bytea NOT NULL,
    secret_auth_tag bytea NOT NULL,
    secret_wrap_iv bytea NOT NULL,
    secret_wrap_tag bytea NOT NULL,
    secret_wrapped_dek bytea NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT sso_providers_client_id_check CHECK (((char_length(client_id) >= 1) AND (char_length(client_id) <= 256))),
    CONSTRAINT sso_providers_groups_claim_check CHECK ((groups_claim ~ '^[A-Za-z0-9_.:/-]{1,64}$'::text)),
    CONSTRAINT sso_providers_issuer_check CHECK (((char_length(issuer) BETWEEN 9 AND 512) AND (issuer ~ '^https://'::text))),
    CONSTRAINT sso_providers_secret_auth_tag_check CHECK ((octet_length(secret_auth_tag) = 16)),
    CONSTRAINT sso_providers_secret_generation_check CHECK ((secret_generation >= 0)),
    CONSTRAINT sso_providers_secret_iv_check CHECK ((octet_length(secret_iv) = 12)),
    CONSTRAINT sso_providers_secret_wrap_iv_check CHECK ((octet_length(secret_wrap_iv) = 12)),
    CONSTRAINT sso_providers_secret_wrap_tag_check CHECK ((octet_length(secret_wrap_tag) = 16)),
    CONSTRAINT sso_providers_secret_wrapped_dek_check CHECK ((octet_length(secret_wrapped_dek) = 32))
);

ALTER TABLE ONLY app.sso_providers FORCE ROW LEVEL SECURITY;

ALTER TABLE app.sso_providers OWNER TO shoutory_owner;

CREATE TABLE app.sso_session_tokens (
    session_id uuid NOT NULL,
    organization_id uuid NOT NULL,
    secret_generation integer DEFAULT 0 NOT NULL,
    secret_format_version integer,
    secret_key_id text,
    secret_iv bytea,
    secret_ciphertext bytea,
    secret_auth_tag bytea,
    secret_wrap_iv bytea,
    secret_wrap_tag bytea,
    secret_wrapped_dek bytea,
    version bigint DEFAULT 0 NOT NULL,
    lease_until timestamp with time zone,
    last_checked_at timestamp with time zone,
    ended_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT sso_session_tokens_secret_generation_check CHECK ((secret_generation >= 0)),
    CONSTRAINT sso_session_tokens_secret_whole CHECK ((((secret_format_version IS NULL) = (secret_ciphertext IS NULL)) AND ((secret_key_id IS NULL) = (secret_ciphertext IS NULL)) AND ((secret_iv IS NULL) = (secret_ciphertext IS NULL)) AND ((secret_auth_tag IS NULL) = (secret_ciphertext IS NULL)) AND ((secret_wrap_iv IS NULL) = (secret_ciphertext IS NULL)) AND ((secret_wrap_tag IS NULL) = (secret_ciphertext IS NULL)) AND ((secret_wrapped_dek IS NULL) = (secret_ciphertext IS NULL))))
);

ALTER TABLE ONLY app.sso_session_tokens FORCE ROW LEVEL SECURITY;

ALTER TABLE app.sso_session_tokens OWNER TO shoutory_owner;

CREATE TABLE app.workspace_key_salts (
    workspace_id uuid NOT NULL,
    salt bytea NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT workspace_key_salts_salt_check CHECK ((octet_length(salt) = 32))
);

ALTER TABLE ONLY app.workspace_key_salts FORCE ROW LEVEL SECURITY;

ALTER TABLE app.workspace_key_salts OWNER TO shoutory_owner;

CREATE TABLE app.workspace_members (
    id uuid DEFAULT uuidv7() NOT NULL,
    workspace_id uuid NOT NULL,
    user_id uuid NOT NULL,
    role_id uuid NOT NULL,
    status text DEFAULT 'active'::text NOT NULL,
    needs_approval boolean DEFAULT false NOT NULL,
    CONSTRAINT workspace_members_status_check CHECK ((status = ANY (ARRAY['active'::text, 'suspended'::text])))
);

ALTER TABLE ONLY app.workspace_members FORCE ROW LEVEL SECURITY;

ALTER TABLE app.workspace_members OWNER TO shoutory_owner;

CREATE TABLE app.workspaces (
    id uuid DEFAULT uuidv7() NOT NULL,
    organization_id uuid NOT NULL,
    name text NOT NULL,
    slug text NOT NULL,
    colour text,
    avatar uuid,
    default_tz text DEFAULT 'UTC'::text NOT NULL,
    lateness_tolerance interval DEFAULT '02:00:00'::interval NOT NULL,
    region text DEFAULT 'default'::text NOT NULL,
    deletion_requested_at timestamp with time zone,
    archived_at timestamp with time zone,
    week_start smallint,
    weekend_days smallint[],
    portal_default_locale text DEFAULT 'en'::text NOT NULL,
    audit_retention_months integer DEFAULT 24 NOT NULL,
    archived_before_deletion timestamp with time zone,
    -- Set by a restore: nothing of the workspace is admitted until someone confirms what is coming.
    restore_hold_at timestamp with time zone,
    -- Whether the team may copy a client's review link and send it themselves.
    portal_handed_links boolean DEFAULT false NOT NULL,
    -- Set by the purge once it has added what the workspace published to the operator's kept totals.
    outcomes_counted_at timestamp with time zone,
    CONSTRAINT workspaces_audit_retention_bounds CHECK (((audit_retention_months >= 12) AND (audit_retention_months <= 84))),
    CONSTRAINT workspaces_colour_check CHECK ((colour ~ '^#[0-9a-f]{6}$'::text)),
    CONSTRAINT workspaces_default_tz_check CHECK (((char_length(default_tz) >= 1) AND (char_length(default_tz) <= 64))),
    CONSTRAINT workspaces_lateness_tolerance_check CHECK ((lateness_tolerance >= '00:00:00'::interval)),
    CONSTRAINT workspaces_lateness_tolerance_range CHECK (((lateness_tolerance >= '00:05:00'::interval) AND (lateness_tolerance <= '24:00:00'::interval))),
    CONSTRAINT workspaces_name_check CHECK (((char_length(name) >= 1) AND (char_length(name) <= 128))),
    CONSTRAINT workspaces_portal_default_locale_check CHECK ((portal_default_locale = ANY (ARRAY['en'::text, 'ar'::text]))),
    CONSTRAINT workspaces_region_check CHECK (((char_length(region) >= 1) AND (char_length(region) <= 64))),
    CONSTRAINT workspaces_slug_check CHECK ((slug ~ '^[a-z0-9][a-z0-9-]{0,62}$'::text)),
    CONSTRAINT workspaces_week_start_range CHECK (((week_start >= 1) AND (week_start <= 7))),
    CONSTRAINT workspaces_weekend_days_range CHECK (((weekend_days <@ ARRAY[(1)::smallint, (2)::smallint, (3)::smallint, (4)::smallint, (5)::smallint, (6)::smallint, (7)::smallint]) AND (cardinality(weekend_days) <= 7)))
);

ALTER TABLE ONLY app.workspaces FORCE ROW LEVEL SECURITY;

ALTER TABLE app.workspaces OWNER TO shoutory_owner;

ALTER TABLE ONLY app.invitations
    ADD CONSTRAINT invitations_pkey PRIMARY KEY (id);

ALTER TABLE ONLY app.invitations
    ADD CONSTRAINT invitations_workspace_token_key UNIQUE (workspace_id, token_hash);

ALTER TABLE ONLY app.organization_invitations
    ADD CONSTRAINT organization_invitations_organization_token_key UNIQUE (organization_id, token_hash);

ALTER TABLE ONLY app.organization_invitations
    ADD CONSTRAINT organization_invitations_pkey PRIMARY KEY (id);

ALTER TABLE ONLY app.organization_key_salts
    ADD CONSTRAINT organization_key_salts_pkey PRIMARY KEY (organization_id);

ALTER TABLE ONLY app.organization_members
    ADD CONSTRAINT organization_members_pkey PRIMARY KEY (organization_id, user_id);

ALTER TABLE ONLY app.organization_sso_domains
    ADD CONSTRAINT organization_sso_domains_organization_domain_key UNIQUE (organization_id, domain);

ALTER TABLE ONLY app.organization_sso_domains
    ADD CONSTRAINT organization_sso_domains_pkey PRIMARY KEY (id);

ALTER TABLE ONLY app.organizations
    ADD CONSTRAINT organizations_pkey PRIMARY KEY (id);

ALTER TABLE ONLY app.organizations
    ADD CONSTRAINT organizations_slug_key UNIQUE (slug);

ALTER TABLE ONLY app.permission_codes
    ADD CONSTRAINT permission_codes_pkey PRIMARY KEY (code);

ALTER TABLE ONLY app.roles
    ADD CONSTRAINT roles_pkey PRIMARY KEY (id);

ALTER TABLE ONLY app.roles
    ADD CONSTRAINT roles_workspace_key_key UNIQUE NULLS NOT DISTINCT (workspace_id, key);

ALTER TABLE ONLY app.sso_group_mappings
    ADD CONSTRAINT sso_group_mappings_organization_group_key UNIQUE (organization_id, idp_group);

ALTER TABLE ONLY app.sso_group_mappings
    ADD CONSTRAINT sso_group_mappings_pkey PRIMARY KEY (id);

ALTER TABLE ONLY app.sso_identity
    ADD CONSTRAINT sso_identity_organization_user_key UNIQUE (organization_id, user_id);

ALTER TABLE ONLY app.sso_identity
    ADD CONSTRAINT sso_identity_pkey PRIMARY KEY (issuer, sub);

ALTER TABLE ONLY app.sso_providers
    ADD CONSTRAINT sso_providers_organization_key UNIQUE (organization_id);

ALTER TABLE ONLY app.sso_providers
    ADD CONSTRAINT sso_providers_pkey PRIMARY KEY (id);

ALTER TABLE ONLY app.sso_session_tokens
    ADD CONSTRAINT sso_session_tokens_pkey PRIMARY KEY (session_id);

ALTER TABLE ONLY app.workspace_key_salts
    ADD CONSTRAINT workspace_key_salts_pkey PRIMARY KEY (workspace_id);

ALTER TABLE ONLY app.workspace_members
    ADD CONSTRAINT workspace_members_pkey PRIMARY KEY (id);

ALTER TABLE ONLY app.workspace_members
    ADD CONSTRAINT workspace_members_workspace_id_key UNIQUE (workspace_id, id);

ALTER TABLE ONLY app.workspace_members
    ADD CONSTRAINT workspace_members_workspace_user_key UNIQUE (workspace_id, user_id);

ALTER TABLE ONLY app.workspaces
    ADD CONSTRAINT workspaces_organization_id_id_key UNIQUE (organization_id, id);

ALTER TABLE ONLY app.workspaces
    ADD CONSTRAINT workspaces_organization_slug_key UNIQUE (organization_id, slug);

ALTER TABLE ONLY app.workspaces
    ADD CONSTRAINT workspaces_pkey PRIMARY KEY (id);

CREATE UNIQUE INDEX invitations_pending_email_key ON app.invitations USING btree (workspace_id, email) WHERE ((accepted_at IS NULL) AND (revoked_at IS NULL));

CREATE UNIQUE INDEX organization_invitations_pending_email_key ON app.organization_invitations USING btree (organization_id, email) WHERE ((accepted_at IS NULL) AND (revoked_at IS NULL));

CREATE UNIQUE INDEX organization_sso_domains_verified_key ON app.organization_sso_domains USING btree (domain) WHERE (verified_at IS NOT NULL);

CREATE UNIQUE INDEX roles_live_name_key ON app.roles USING btree (workspace_id, lower(name)) WHERE ((workspace_id IS NOT NULL) AND (archived_at IS NULL));

CREATE CONSTRAINT TRIGGER organization_owner_guard AFTER INSERT OR DELETE OR UPDATE ON app.organization_members DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.organization_owner_guard();

CREATE TRIGGER role_workspace_guard BEFORE INSERT OR UPDATE OF role_id ON app.invitations FOR EACH ROW EXECUTE FUNCTION app.role_workspace_guard();

CREATE TRIGGER role_workspace_guard BEFORE INSERT OR UPDATE OF role_id ON app.workspace_members FOR EACH ROW EXECUTE FUNCTION app.role_workspace_guard();

CREATE TRIGGER roles_guard BEFORE INSERT OR UPDATE ON app.roles FOR EACH ROW EXECUTE FUNCTION app.roles_guard();

CREATE CONSTRAINT TRIGGER workspace_owner_guard AFTER INSERT OR DELETE OR UPDATE OF role_id, workspace_id ON app.workspace_members DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.workspace_owner_guard();

CREATE TRIGGER workspaces_guard BEFORE UPDATE ON app.workspaces FOR EACH ROW EXECUTE FUNCTION app.workspace_guard();

ALTER TABLE ONLY app.email_outbox
    ADD CONSTRAINT email_outbox_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES app.workspaces(id);

ALTER TABLE ONLY app.idempotency_keys
    ADD CONSTRAINT idempotency_keys_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES app.workspaces(id);

ALTER TABLE ONLY app.invitations
    ADD CONSTRAINT invitations_accepted_by_fkey FOREIGN KEY (accepted_by) REFERENCES auth."user"(id);

ALTER TABLE ONLY app.invitations
    ADD CONSTRAINT invitations_invited_by_fkey FOREIGN KEY (invited_by) REFERENCES auth."user"(id);

ALTER TABLE ONLY app.invitations
    ADD CONSTRAINT invitations_role_id_fkey FOREIGN KEY (role_id) REFERENCES app.roles(id);

ALTER TABLE ONLY app.invitations
    ADD CONSTRAINT invitations_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES app.workspaces(id) ON DELETE CASCADE;

ALTER TABLE ONLY app.organization_invitations
    ADD CONSTRAINT organization_invitations_accepted_by_fkey FOREIGN KEY (accepted_by) REFERENCES auth."user"(id);

ALTER TABLE ONLY app.organization_invitations
    ADD CONSTRAINT organization_invitations_invited_by_fkey FOREIGN KEY (invited_by) REFERENCES auth."user"(id);

ALTER TABLE ONLY app.organization_invitations
    ADD CONSTRAINT organization_invitations_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES app.organizations(id) ON DELETE CASCADE;

ALTER TABLE ONLY app.organization_key_salts
    ADD CONSTRAINT organization_key_salts_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES app.organizations(id) ON DELETE CASCADE;

ALTER TABLE ONLY app.organization_members
    ADD CONSTRAINT organization_members_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES app.organizations(id) ON DELETE CASCADE;

ALTER TABLE ONLY app.organization_members
    ADD CONSTRAINT organization_members_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth."user"(id);

ALTER TABLE ONLY app.organization_sso_domains
    ADD CONSTRAINT organization_sso_domains_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES app.organizations(id) ON DELETE CASCADE;

ALTER TABLE ONLY app.roles
    ADD CONSTRAINT roles_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES app.workspaces(id);

ALTER TABLE ONLY app.sso_group_mappings
    ADD CONSTRAINT sso_group_mappings_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES app.organizations(id) ON DELETE CASCADE;

ALTER TABLE ONLY app.sso_identity
    ADD CONSTRAINT sso_identity_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES app.organizations(id) ON DELETE CASCADE;

ALTER TABLE ONLY app.sso_identity
    ADD CONSTRAINT sso_identity_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth."user"(id) ON DELETE CASCADE;

ALTER TABLE ONLY app.sso_providers
    ADD CONSTRAINT sso_providers_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES app.organizations(id) ON DELETE CASCADE;

ALTER TABLE ONLY app.sso_session_tokens
    ADD CONSTRAINT sso_session_tokens_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES app.organizations(id) ON DELETE CASCADE;

ALTER TABLE ONLY app.sso_session_tokens
    ADD CONSTRAINT sso_session_tokens_session_id_fkey FOREIGN KEY (session_id) REFERENCES auth.session(id) ON DELETE CASCADE;

ALTER TABLE ONLY app.user_profiles
    ADD CONSTRAINT user_profiles_last_workspace_id_fkey FOREIGN KEY (last_workspace_id) REFERENCES app.workspaces(id) ON DELETE SET NULL;

ALTER TABLE ONLY app.workspace_key_salts
    ADD CONSTRAINT workspace_key_salts_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES app.workspaces(id);

ALTER TABLE ONLY app.workspace_members
    ADD CONSTRAINT workspace_members_role_id_fkey FOREIGN KEY (role_id) REFERENCES app.roles(id);

ALTER TABLE ONLY app.workspace_members
    ADD CONSTRAINT workspace_members_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth."user"(id);

ALTER TABLE ONLY app.workspace_members
    ADD CONSTRAINT workspace_members_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES app.workspaces(id) ON DELETE CASCADE;

ALTER TABLE ONLY app.workspaces
    ADD CONSTRAINT workspaces_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES app.organizations(id);

ALTER TABLE app.invitations ENABLE ROW LEVEL SECURITY;

CREATE POLICY o_select ON app.organization_invitations FOR SELECT TO shoutory_app, shoutory_worker USING ((organization_id = ( SELECT app.org() AS org)));

CREATE POLICY o_select ON app.organization_members FOR SELECT TO shoutory_app, shoutory_worker USING ((organization_id = ( SELECT app.org() AS org)));

CREATE POLICY o_select ON app.organization_sso_domains FOR SELECT TO shoutory_app, shoutory_worker USING ((organization_id = ( SELECT app.org() AS org)));

CREATE POLICY o_select ON app.organizations FOR SELECT TO shoutory_app, shoutory_worker USING ((id = ( SELECT app.org() AS org)));

CREATE POLICY o_select ON app.sso_group_mappings FOR SELECT TO shoutory_app, shoutory_worker USING ((organization_id = ( SELECT app.org() AS org)));

CREATE POLICY o_select ON app.sso_identity FOR SELECT TO shoutory_app, shoutory_worker USING ((organization_id = ( SELECT app.org() AS org)));

CREATE POLICY o_select ON app.sso_providers FOR SELECT TO shoutory_app, shoutory_worker USING ((organization_id = ( SELECT app.org() AS org)));

ALTER TABLE app.organization_invitations ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.organization_key_salts ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.organization_members ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.organization_sso_domains ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.organizations ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.permission_codes ENABLE ROW LEVEL SECURITY;

CREATE POLICY portal_restrictive ON app.invitations AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY portal_restrictive ON app.organization_invitations AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY portal_restrictive ON app.organization_members AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY portal_restrictive ON app.organization_sso_domains AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY portal_restrictive ON app.organizations AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY portal_restrictive ON app.roles AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY portal_restrictive ON app.sso_group_mappings AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY portal_restrictive ON app.sso_identity AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY portal_restrictive ON app.sso_providers AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY portal_restrictive ON app.workspace_members AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY portal_restrictive ON app.workspaces AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

ALTER TABLE app.roles ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.sso_group_mappings ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.sso_identity ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.sso_providers ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.sso_session_tokens ENABLE ROW LEVEL SECURITY;

CREATE POLICY w_delete ON app.invitations FOR DELETE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_delete ON app.roles FOR DELETE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_delete ON app.workspace_members FOR DELETE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_delete ON app.workspaces FOR DELETE TO shoutory_app, shoutory_worker USING (((id = ( SELECT app.write_ws() AS write_ws)) AND (id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_insert ON app.invitations FOR INSERT TO shoutory_app, shoutory_worker WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_insert ON app.roles FOR INSERT TO shoutory_app, shoutory_worker WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_insert ON app.workspace_members FOR INSERT TO shoutory_app, shoutory_worker WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_insert ON app.workspaces FOR INSERT TO shoutory_app, shoutory_worker WITH CHECK (((id = ( SELECT app.write_ws() AS write_ws)) AND (id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_select ON app.invitations FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

CREATE POLICY w_select ON app.roles FOR SELECT TO shoutory_app, shoutory_worker USING (((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])) OR ((workspace_id IS NULL) AND (cardinality(( SELECT app.ws_ids() AS ws_ids)) > 0))));

CREATE POLICY w_select ON app.workspace_members FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

CREATE POLICY w_select ON app.workspaces FOR SELECT TO shoutory_app, shoutory_worker USING ((id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

CREATE POLICY w_update ON app.invitations FOR UPDATE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])))) WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_update ON app.roles FOR UPDATE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])))) WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_update ON app.workspace_members FOR UPDATE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])))) WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_update ON app.workspaces FOR UPDATE TO shoutory_app, shoutory_worker USING (((id = ( SELECT app.write_ws() AS write_ws)) AND (id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])))) WITH CHECK (((id = ( SELECT app.write_ws() AS write_ws)) AND (id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

ALTER TABLE app.workspace_key_salts ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.workspace_members ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.workspaces ENABLE ROW LEVEL SECURITY;

SET ROLE shoutory_definer;
REVOKE ALL ON FUNCTION app.has_permission(ws uuid, who uuid, code text) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.invitation_accept(token_digest bytea, request_id text, ip_hmac bytea, unconfirmed_ok boolean) FROM PUBLIC;
GRANT ALL ON FUNCTION app.invitation_accept(token_digest bytea, request_id text, ip_hmac bytea, unconfirmed_ok boolean) TO shoutory_app;

REVOKE ALL ON FUNCTION app.invitation_peek(p_kind text, p_digest bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.invitation_peek(p_kind text, p_digest bytea) TO shoutory_auth;

REVOKE ALL ON FUNCTION app.invitation_create(workspace_id uuid, email text, role_key text, expires_in interval, token_digest bytea, request_id text, ip_hmac bytea, link_shown boolean) FROM PUBLIC;
GRANT ALL ON FUNCTION app.invitation_create(workspace_id uuid, email text, role_key text, expires_in interval, token_digest bytea, request_id text, ip_hmac bytea, link_shown boolean) TO shoutory_app;

REVOKE ALL ON FUNCTION app.invitation_revoke(workspace_id uuid, invitation_id uuid, request_id text, ip_hmac bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.invitation_revoke(workspace_id uuid, invitation_id uuid, request_id text, ip_hmac bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.member_directory(workspace_id uuid, lim integer, after uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.member_directory(workspace_id uuid, lim integer, after uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.member_permissions(ws uuid, who uuid) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.user_access(who uuid, ws uuid) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.api_key_access(key uuid, ws uuid) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.member_remove(workspace_id uuid, user_id uuid, request_id text, ip_hmac bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.member_remove(workspace_id uuid, user_id uuid, request_id text, ip_hmac bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.member_role_set(workspace_id uuid, user_id uuid, role_key text, request_id text, ip_hmac bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.member_role_set(workspace_id uuid, user_id uuid, role_key text, request_id text, ip_hmac bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.member_needs_approval_set(workspace_id uuid, user_id uuid, needs_approval boolean, request_id text, ip_hmac bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.member_needs_approval_set(workspace_id uuid, user_id uuid, needs_approval boolean, request_id text, ip_hmac bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.workspace_owner_set(p_workspace uuid, p_email text) FROM PUBLIC;
GRANT ALL ON FUNCTION app.workspace_owner_set(p_workspace uuid, p_email text) TO shoutory_owner;

REVOKE ALL ON FUNCTION app.organization_owner_set(p_organization uuid, p_email text) FROM PUBLIC;
GRANT ALL ON FUNCTION app.organization_owner_set(p_organization uuid, p_email text) TO shoutory_owner;

REVOKE ALL ON FUNCTION app.my_organizations(lim integer, after uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.my_organizations(lim integer, after uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.my_workspaces(lim integer, after uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.my_workspaces(lim integer, after uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.organization_create(name text, type text, request_id text, ip_hmac bytea, bucket_key text, key uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.organization_create(name text, type text, request_id text, ip_hmac bytea, bucket_key text, key uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.organization_deletion_state(p_organization uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.organization_deletion_state(p_organization uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.organization_invitation_accept(token_digest bytea, request_id text, ip_hmac bytea, unconfirmed_ok boolean) FROM PUBLIC;
GRANT ALL ON FUNCTION app.organization_invitation_accept(token_digest bytea, request_id text, ip_hmac bytea, unconfirmed_ok boolean) TO shoutory_app;

REVOKE ALL ON FUNCTION app.invitation_join(p_invitation uuid, unconfirmed_ok boolean, request_id text, ip_hmac bytea) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.organization_invitation_join(p_invitation uuid, unconfirmed_ok boolean, request_id text, ip_hmac bytea) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.invitation_accept_by_id(p_invitation uuid, request_id text, ip_hmac bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.invitation_accept_by_id(p_invitation uuid, request_id text, ip_hmac bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.organization_invitation_accept_by_id(p_invitation uuid, request_id text, ip_hmac bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.organization_invitation_accept_by_id(p_invitation uuid, request_id text, ip_hmac bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.my_invitations() FROM PUBLIC;
GRANT ALL ON FUNCTION app.my_invitations() TO shoutory_app;

REVOKE ALL ON FUNCTION app.organization_invitation_create(organization_id uuid, email text, org_role text, expires_in interval, token_digest bytea, request_id text, ip_hmac bytea, link_shown boolean) FROM PUBLIC;
GRANT ALL ON FUNCTION app.organization_invitation_create(organization_id uuid, email text, org_role text, expires_in interval, token_digest bytea, request_id text, ip_hmac bytea, link_shown boolean) TO shoutory_app;

REVOKE ALL ON FUNCTION app.organization_invitation_reissue(organization_id uuid, invitation_id uuid, token_digest bytea, request_id text, ip_hmac bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.organization_invitation_reissue(organization_id uuid, invitation_id uuid, token_digest bytea, request_id text, ip_hmac bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.organization_invitation_list(p_org uuid, p_limit integer, p_after uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.organization_invitation_list(p_org uuid, p_limit integer, p_after uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.organization_invitation_revoke(organization_id uuid, invitation_id uuid, request_id text, ip_hmac bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.organization_invitation_revoke(organization_id uuid, invitation_id uuid, request_id text, ip_hmac bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.organization_member_list(p_org uuid, p_limit integer, p_after uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.organization_member_list(p_org uuid, p_limit integer, p_after uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.organization_member_remove(organization_id uuid, user_id uuid, request_id text, ip_hmac bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.organization_member_remove(organization_id uuid, user_id uuid, request_id text, ip_hmac bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.organization_owner_guard() FROM PUBLIC;

REVOKE ALL ON FUNCTION app.organization_salt_ensure(organization_id uuid, candidate bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.organization_salt_ensure(organization_id uuid, candidate bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.organization_sender_mark(organization_id uuid, address text, verified boolean, request_id text, ip_hmac bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.organization_sender_mark(organization_id uuid, address text, verified boolean, request_id text, ip_hmac bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.organization_sender_open(organization_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.organization_sender_open(organization_id uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.permission_enter(fname text, ws uuid, caller uuid, need text) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.permission_enter_any(fname text, ws uuid, caller uuid, need text) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.permission_tier(codes text[]) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.permissions_valid(codes text[]) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.resolve_workspace_access() FROM PUBLIC;
GRANT ALL ON FUNCTION app.resolve_workspace_access() TO shoutory_app;

REVOKE ALL ON FUNCTION app.resolve_workspace_access_one(ws uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.resolve_workspace_access_one(ws uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.role_archive(workspace_id uuid, role_id uuid, request_id text, ip_hmac bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.role_archive(workspace_id uuid, role_id uuid, request_id text, ip_hmac bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.role_by_key(ws uuid, role_key text) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.role_create(workspace_id uuid, name text, permissions text[], request_id text, ip_hmac bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.role_create(workspace_id uuid, name text, permissions text[], request_id text, ip_hmac bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.role_named_in_approvals(ws uuid, role_key text) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.role_update(workspace_id uuid, role_id uuid, name text, permissions text[], request_id text, ip_hmac bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.role_update(workspace_id uuid, role_id uuid, name text, permissions text[], request_id text, ip_hmac bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.role_workspace_guard() FROM PUBLIC;

REVOKE ALL ON FUNCTION app.roles_guard() FROM PUBLIC;

REVOKE ALL ON FUNCTION app.sso_break_glass_ok(org uuid, skip uuid) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.sso_break_glass_set(organization_id uuid, user_id uuid, on_flag boolean, request_id text, ip_hmac bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.sso_break_glass_set(organization_id uuid, user_id uuid, on_flag boolean, request_id text, ip_hmac bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.sso_break_glass_used(email text, request_id text, ip_hmac bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.sso_break_glass_used(email text, request_id text, ip_hmac bytea) TO shoutory_auth;

REVOKE ALL ON FUNCTION app.sso_config(organization_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.sso_config(organization_id uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.sso_discover(domain text) FROM PUBLIC;
GRANT ALL ON FUNCTION app.sso_discover(domain text) TO shoutory_auth;

REVOKE ALL ON FUNCTION app.sso_domain_add(organization_id uuid, domain text, request_id text, ip_hmac bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.sso_domain_add(organization_id uuid, domain text, request_id text, ip_hmac bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.sso_domain_mark_verified(organization_id uuid, domain_id uuid, request_id text, ip_hmac bytea, pepper_version text) FROM PUBLIC;
GRANT ALL ON FUNCTION app.sso_domain_mark_verified(organization_id uuid, domain_id uuid, request_id text, ip_hmac bytea, pepper_version text) TO shoutory_app;

REVOKE ALL ON FUNCTION app.sso_domain_open(organization_id uuid, domain_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.sso_domain_open(organization_id uuid, domain_id uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.sso_domain_reverify_due(lim integer, older interval) FROM PUBLIC;
GRANT ALL ON FUNCTION app.sso_domain_reverify_due(lim integer, older interval) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.sso_domain_reverify_fail(organization_id uuid, domain text, request_id text) FROM PUBLIC;
GRANT ALL ON FUNCTION app.sso_domain_reverify_fail(organization_id uuid, domain text, request_id text) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.sso_domain_reverify_ok(organization_id uuid, domain text, pepper_version text) FROM PUBLIC;
GRANT ALL ON FUNCTION app.sso_domain_reverify_ok(organization_id uuid, domain text, pepper_version text) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.sso_email_domain(email text) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.sso_enforced(email text) FROM PUBLIC;
GRANT ALL ON FUNCTION app.sso_enforced(email text) TO shoutory_auth;

REVOKE ALL ON FUNCTION app.email_change_held(email text) FROM PUBLIC;
GRANT ALL ON FUNCTION app.email_change_held(email text) TO shoutory_auth;

REVOKE ALL ON FUNCTION app.email_change_confirm(p_user uuid, p_digest text, p_keep_session uuid, p_request_id text, p_ip_hmac bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.email_change_confirm(p_user uuid, p_digest text, p_keep_session uuid, p_request_id text, p_ip_hmac bytea) TO shoutory_auth;

REVOKE ALL ON FUNCTION app.sso_enforcement_set(organization_id uuid, domain_id uuid, enforced boolean, request_id text, ip_hmac bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.sso_enforcement_set(organization_id uuid, domain_id uuid, enforced boolean, request_id text, ip_hmac bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.sso_identity_bind(provider_id uuid, user_id uuid, sub text) FROM PUBLIC;
GRANT ALL ON FUNCTION app.sso_identity_bind(provider_id uuid, user_id uuid, sub text) TO shoutory_auth;

REVOKE ALL ON FUNCTION app.sso_identity_decide(provider_id uuid, sub text, email text, request_id text, ip_hmac bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.sso_identity_decide(provider_id uuid, sub text, email text, request_id text, ip_hmac bytea) TO shoutory_auth;

REVOKE ALL ON FUNCTION app.sso_last_break_glass(user_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.sso_last_break_glass(user_id uuid) TO shoutory_auth;

REVOKE ALL ON FUNCTION app.sso_mapping_set(organization_id uuid, idp_group text, role_key text, request_id text, ip_hmac bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.sso_mapping_set(organization_id uuid, idp_group text, role_key text, request_id text, ip_hmac bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.sso_membership_apply(provider_id uuid, user_id uuid, groups text[]) FROM PUBLIC;
GRANT ALL ON FUNCTION app.sso_membership_apply(provider_id uuid, user_id uuid, groups text[]) TO shoutory_auth;

REVOKE ALL ON FUNCTION app.sso_owner_guard(fname text, org uuid) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.sso_provider_for_domain(domain text) FROM PUBLIC;
GRANT ALL ON FUNCTION app.sso_provider_for_domain(domain text) TO shoutory_auth;

REVOKE ALL ON FUNCTION app.sso_provider_open(provider_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.sso_provider_open(provider_id uuid) TO shoutory_auth;

REVOKE ALL ON FUNCTION app.sso_provider_save(organization_id uuid, issuer text, client_id text, groups_claim text, admin_mapping_enabled boolean, secret_format_version integer, secret_key_id text, secret_iv bytea, secret_ciphertext bytea, secret_auth_tag bytea, secret_wrap_iv bytea, secret_wrap_tag bytea, secret_wrapped_dek bytea, request_id text, ip_hmac bytea, provider_id uuid, seal_generation integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.sso_provider_save(organization_id uuid, issuer text, client_id text, groups_claim text, admin_mapping_enabled boolean, secret_format_version integer, secret_key_id text, secret_iv bytea, secret_ciphertext bytea, secret_auth_tag bytea, secret_wrap_iv bytea, secret_wrap_tag bytea, secret_wrapped_dek bytea, request_id text, ip_hmac bytea, provider_id uuid, seal_generation integer) TO shoutory_app;

REVOKE ALL ON FUNCTION app.sso_providers_reseal_batch(lim integer, active_key_id text, after_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.sso_providers_reseal_batch(lim integer, active_key_id text, after_id uuid) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.sso_providers_reseal_write(p_id uuid, p_generation integer, p_ciphertext bytea, p_iv bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_key_id text, p_format_version integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.sso_providers_reseal_write(p_id uuid, p_generation integer, p_ciphertext bytea, p_iv bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_key_id text, p_format_version integer) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.sso_session_cap(session_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.sso_session_cap(session_id uuid) TO shoutory_auth;

REVOKE ALL ON FUNCTION app.sso_session_hours_set(organization_id uuid, hours integer, request_id text, ip_hmac bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.sso_session_hours_set(organization_id uuid, hours integer, request_id text, ip_hmac bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.sso_session_register(session_id uuid, provider_id uuid, secret_format_version integer, secret_key_id text, secret_iv bytea, secret_ciphertext bytea, secret_auth_tag bytea, secret_wrap_iv bytea, secret_wrap_tag bytea, secret_wrapped_dek bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.sso_session_register(session_id uuid, provider_id uuid, secret_format_version integer, secret_key_id text, secret_iv bytea, secret_ciphertext bytea, secret_auth_tag bytea, secret_wrap_iv bytea, secret_wrap_tag bytea, secret_wrapped_dek bytea) TO shoutory_auth;

REVOKE ALL ON FUNCTION app.sso_session_tokens_reseal_batch(lim integer, active_key_id text, after_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.sso_session_tokens_reseal_batch(lim integer, active_key_id text, after_id uuid) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.sso_session_tokens_reseal_write(p_id uuid, p_generation integer, p_ciphertext bytea, p_iv bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_key_id text, p_format_version integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.sso_session_tokens_reseal_write(p_id uuid, p_generation integer, p_ciphertext bytea, p_iv bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_key_id text, p_format_version integer) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.sso_sweep_claim(lim integer, lease interval) FROM PUBLIC;
GRANT ALL ON FUNCTION app.sso_sweep_claim(lim integer, lease interval) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.sso_sweep_ended(lim integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.sso_sweep_ended(lim integer) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.sso_sweep_settle(session_id uuid, expected_version bigint, outcome text, secret_key_id text, secret_iv bytea, secret_ciphertext bytea, secret_auth_tag bytea, secret_wrap_iv bytea, secret_wrap_tag bytea, secret_wrapped_dek bytea, secret_format_version integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.sso_sweep_settle(session_id uuid, expected_version bigint, outcome text, secret_key_id text, secret_iv bytea, secret_ciphertext bytea, secret_auth_tag bytea, secret_wrap_iv bytea, secret_wrap_tag bytea, secret_wrapped_dek bytea, secret_format_version integer) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.tenancy_enter(fname text, ws uuid, caller uuid, need integer) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.tenancy_lock(ws uuid) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.tenancy_rank(ws uuid, who uuid) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.undo_approval_decision(p_ws uuid, p_request uuid, p_request_id text, p_ip bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.undo_approval_decision(p_ws uuid, p_request uuid, p_request_id text, p_ip bytea) TO shoutory_app;

RESET ROLE;
REVOKE ALL ON FUNCTION app.workspace_approval_required(workspace_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.workspace_approval_required(workspace_id uuid) TO shoutory_app;

SET ROLE shoutory_definer;
REVOKE ALL ON FUNCTION app.workspace_archive(workspace_id uuid, request_id text, ip_hmac bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.workspace_archive(workspace_id uuid, request_id text, ip_hmac bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.workspace_avatar_set(workspace_id uuid, media_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.workspace_avatar_set(workspace_id uuid, media_id uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.workspace_create(organization_id uuid, name text, requested_slug text, tz text, request_id text, ip_hmac bytea, bucket_key text, key uuid, template uuid, slug_fixed boolean) FROM PUBLIC;
GRANT ALL ON FUNCTION app.workspace_create(organization_id uuid, name text, requested_slug text, tz text, request_id text, ip_hmac bytea, bucket_key text, key uuid, template uuid, slug_fixed boolean) TO shoutory_app;

REVOKE ALL ON FUNCTION app.workspace_guard() FROM PUBLIC;

REVOKE ALL ON FUNCTION app.workspace_owner_guard() FROM PUBLIC;

REVOKE ALL ON FUNCTION app.workspace_salt_ensure(workspace_id uuid, salt bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.workspace_salt_ensure(workspace_id uuid, salt bytea) TO shoutory_app;
GRANT ALL ON FUNCTION app.workspace_salt_ensure(workspace_id uuid, salt bytea) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.workspace_unarchive(workspace_id uuid, request_id text, ip_hmac bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.workspace_unarchive(workspace_id uuid, request_id text, ip_hmac bytea) TO shoutory_app;

RESET ROLE;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE app.invitations TO shoutory_definer;

GRANT SELECT(id) ON TABLE app.invitations TO shoutory_app;

GRANT SELECT(workspace_id) ON TABLE app.invitations TO shoutory_app;

GRANT SELECT(email) ON TABLE app.invitations TO shoutory_app;

GRANT SELECT(role_id) ON TABLE app.invitations TO shoutory_app;

GRANT SELECT(expires_at) ON TABLE app.invitations TO shoutory_app;

GRANT SELECT(accepted_at) ON TABLE app.invitations TO shoutory_app;

GRANT SELECT(accepted_by) ON TABLE app.invitations TO shoutory_app;

GRANT SELECT(revoked_at) ON TABLE app.invitations TO shoutory_app;

GRANT SELECT(invited_by) ON TABLE app.invitations TO shoutory_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE app.organization_invitations TO shoutory_definer;

GRANT SELECT(id) ON TABLE app.organization_invitations TO shoutory_app;

GRANT SELECT(organization_id) ON TABLE app.organization_invitations TO shoutory_app;

GRANT SELECT(email) ON TABLE app.organization_invitations TO shoutory_app;

GRANT SELECT(org_role) ON TABLE app.organization_invitations TO shoutory_app;

GRANT SELECT(expires_at) ON TABLE app.organization_invitations TO shoutory_app;

GRANT SELECT(accepted_at) ON TABLE app.organization_invitations TO shoutory_app;

GRANT SELECT(accepted_by) ON TABLE app.organization_invitations TO shoutory_app;

GRANT SELECT(revoked_at) ON TABLE app.organization_invitations TO shoutory_app;

GRANT SELECT(invited_by) ON TABLE app.organization_invitations TO shoutory_app;

GRANT SELECT,INSERT,DELETE ON TABLE app.organization_key_salts TO shoutory_definer;

GRANT SELECT(organization_id) ON TABLE app.organization_key_salts TO shoutory_app;

GRANT SELECT(created_at) ON TABLE app.organization_key_salts TO shoutory_app;

GRANT SELECT ON TABLE app.organization_members TO shoutory_app;
GRANT SELECT,INSERT,DELETE ON TABLE app.organization_members TO shoutory_definer;

GRANT UPDATE(org_role) ON TABLE app.organization_members TO shoutory_definer;

GRANT UPDATE(org_role_manual) ON TABLE app.organization_members TO shoutory_definer;

GRANT UPDATE(break_glass) ON TABLE app.organization_members TO shoutory_definer;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE app.organization_sso_domains TO shoutory_definer;

GRANT SELECT(id) ON TABLE app.organization_sso_domains TO shoutory_app;

GRANT SELECT(organization_id) ON TABLE app.organization_sso_domains TO shoutory_app;

GRANT SELECT(domain) ON TABLE app.organization_sso_domains TO shoutory_app;

GRANT SELECT(verified_at) ON TABLE app.organization_sso_domains TO shoutory_app;

GRANT SELECT(last_reverified_at) ON TABLE app.organization_sso_domains TO shoutory_app;

GRANT SELECT(enforced) ON TABLE app.organization_sso_domains TO shoutory_app;

GRANT SELECT(created_at) ON TABLE app.organization_sso_domains TO shoutory_app;

GRANT SELECT ON TABLE app.organizations TO shoutory_app;
GRANT SELECT,INSERT,DELETE ON TABLE app.organizations TO shoutory_definer;

GRANT UPDATE(id) ON TABLE app.organizations TO shoutory_definer;

GRANT UPDATE(deletion_requested_at) ON TABLE app.organizations TO shoutory_definer;

GRANT UPDATE(audit_retention_floor_months) ON TABLE app.organizations TO shoutory_definer;

GRANT UPDATE(sso_session_max_hours) ON TABLE app.organizations TO shoutory_definer;

GRANT SELECT ON TABLE app.permission_codes TO shoutory_definer;

GRANT SELECT ON TABLE app.roles TO shoutory_app;
GRANT SELECT,INSERT,DELETE ON TABLE app.roles TO shoutory_definer;

GRANT UPDATE(name) ON TABLE app.roles TO shoutory_definer;

GRANT UPDATE(permissions) ON TABLE app.roles TO shoutory_definer;

GRANT UPDATE(archived_at) ON TABLE app.roles TO shoutory_definer;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE app.sso_group_mappings TO shoutory_definer;

GRANT SELECT,INSERT,DELETE ON TABLE app.sso_identity TO shoutory_definer;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE app.sso_providers TO shoutory_definer;

GRANT SELECT(id) ON TABLE app.sso_providers TO shoutory_app;

GRANT SELECT(organization_id) ON TABLE app.sso_providers TO shoutory_app;

GRANT SELECT(issuer) ON TABLE app.sso_providers TO shoutory_app;

GRANT SELECT(client_id) ON TABLE app.sso_providers TO shoutory_app;

GRANT SELECT(groups_claim) ON TABLE app.sso_providers TO shoutory_app;

GRANT SELECT(admin_mapping_enabled) ON TABLE app.sso_providers TO shoutory_app;

GRANT SELECT(created_at) ON TABLE app.sso_providers TO shoutory_app;

GRANT SELECT(updated_at) ON TABLE app.sso_providers TO shoutory_app;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE app.sso_session_tokens TO shoutory_definer;

GRANT SELECT(session_id) ON TABLE app.sso_session_tokens TO shoutory_app;

GRANT SELECT(organization_id) ON TABLE app.sso_session_tokens TO shoutory_app;

GRANT SELECT(created_at) ON TABLE app.sso_session_tokens TO shoutory_app;

GRANT SELECT,INSERT,DELETE ON TABLE app.workspace_key_salts TO shoutory_definer;

GRANT SELECT ON TABLE app.workspace_members TO shoutory_app;
GRANT SELECT,INSERT,DELETE ON TABLE app.workspace_members TO shoutory_definer;

GRANT UPDATE(role_id) ON TABLE app.workspace_members TO shoutory_definer;

GRANT UPDATE(needs_approval) ON TABLE app.workspace_members TO shoutory_definer;

GRANT SELECT ON TABLE app.workspaces TO shoutory_app;
GRANT SELECT,INSERT,DELETE ON TABLE app.workspaces TO shoutory_definer;

GRANT UPDATE(id) ON TABLE app.workspaces TO shoutory_definer;
GRANT SELECT(id) ON TABLE app.workspaces TO shoutory_worker;

GRANT UPDATE(name) ON TABLE app.workspaces TO shoutory_app;

GRANT UPDATE(slug) ON TABLE app.workspaces TO shoutory_app;

GRANT UPDATE(colour) ON TABLE app.workspaces TO shoutory_app;

GRANT UPDATE(avatar) ON TABLE app.workspaces TO shoutory_definer;

GRANT UPDATE(default_tz) ON TABLE app.workspaces TO shoutory_app;
GRANT SELECT(default_tz) ON TABLE app.workspaces TO shoutory_worker;
-- The mail sender names the workspace in a notice and builds its link for the organization; row security holds it to one.
GRANT SELECT(name, organization_id) ON TABLE app.workspaces TO shoutory_worker;

GRANT UPDATE(lateness_tolerance) ON TABLE app.workspaces TO shoutory_app;

GRANT UPDATE(deletion_requested_at) ON TABLE app.workspaces TO shoutory_definer;

GRANT UPDATE(archived_at) ON TABLE app.workspaces TO shoutory_definer;

GRANT UPDATE(week_start) ON TABLE app.workspaces TO shoutory_app;

GRANT UPDATE(weekend_days) ON TABLE app.workspaces TO shoutory_app;

GRANT UPDATE(portal_default_locale) ON TABLE app.workspaces TO shoutory_app;

GRANT UPDATE(audit_retention_months) ON TABLE app.workspaces TO shoutory_definer;

GRANT UPDATE(archived_before_deletion) ON TABLE app.workspaces TO shoutory_definer;
GRANT UPDATE(restore_hold_at) ON TABLE app.workspaces TO shoutory_definer;
GRANT UPDATE(portal_handed_links) ON TABLE app.workspaces TO shoutory_definer;
GRANT UPDATE(outcomes_counted_at) ON TABLE app.workspaces TO shoutory_definer;
