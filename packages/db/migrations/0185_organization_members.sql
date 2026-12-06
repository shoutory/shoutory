-- An organization Owner or Admin invites people to the organization and removes them from it. An invitation keeps the
-- rules of a workspace invitation: the address must equal the invited one and be verified, the role comes from the row
-- and is never owner, it is used once, and it is refused once the inviter is no longer an Owner or Admin. Removing a
-- member ends their reach in every workspace of the organization, refuses the last Owner and an Admin removing an
-- Owner, and queues the end of all of that user's sessions for after the commit.

CREATE TABLE app.organization_invitations (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  organization_id uuid NOT NULL REFERENCES app.organizations (id) ON DELETE CASCADE,
  email text NOT NULL CHECK (email = lower(email) AND char_length(email) BETWEEN 3 AND 254),
  org_role text NOT NULL CHECK (org_role IN ('admin', 'member', 'billing')),
  token_hash bytea NOT NULL CHECK (octet_length(token_hash) = 32),
  expires_at timestamptz NOT NULL,
  accepted_at timestamptz,
  accepted_by uuid REFERENCES auth."user" (id),
  revoked_at timestamptz,
  invited_by uuid NOT NULL REFERENCES auth."user" (id),
  CONSTRAINT organization_invitations_organization_token_key UNIQUE (organization_id, token_hash)
);
-- shoutory:accepted-lock new empty table in this file
CREATE UNIQUE INDEX organization_invitations_pending_email_key ON app.organization_invitations (organization_id, email)
  WHERE accepted_at IS NULL AND revoked_at IS NULL;
-- shoutory:accepted-lock new empty table in this file
CREATE INDEX organization_invitations_token_hash_idx ON app.organization_invitations (token_hash);
SELECT app.apply_rls_template('app.organization_invitations'::regclass, 'O', 'organization_id');
-- The runtime role cannot read the token digest and writes nothing: every write is a definer.
GRANT SELECT (id, organization_id, email, org_role, expires_at, accepted_at, accepted_by, revoked_at, invited_by)
  ON app.organization_invitations TO shoutory_app;
GRANT SELECT, INSERT, UPDATE ON app.organization_invitations TO shoutory_definer;
GRANT DELETE ON app.organization_members TO shoutory_definer;
GRANT INSERT ON app.organization_members TO shoutory_definer;

CALL app.grant_purposes('organizations', 'SELECT', ARRAY['organization_invitation_create',
  'organization_invitation_revoke', 'organization_invitation_accept', 'organization_member_remove']);
CALL app.grant_purposes('organizations', 'UPDATE', ARRAY['organization_invitation_create',
  'organization_invitation_revoke', 'organization_invitation_accept', 'organization_member_remove']);
CALL app.grant_purposes('organization_members', 'SELECT', ARRAY['organization_invitation_create',
  'organization_invitation_revoke', 'organization_invitation_accept', 'organization_member_remove']);
CALL app.grant_purposes('organization_members', 'INSERT', ARRAY['organization_invitation_accept']);
CALL app.grant_purposes('organization_members', 'DELETE', ARRAY['organization_member_remove']);
CALL app.grant_purposes('organization_invitations', 'SELECT', ARRAY['organization_invitation_create',
  'organization_invitation_revoke', 'organization_invitation_accept']);
CALL app.grant_purposes('organization_invitations', 'INSERT', ARRAY['organization_invitation_create']);
CALL app.grant_purposes('organization_invitations', 'UPDATE', ARRAY['organization_invitation_create',
  'organization_invitation_revoke', 'organization_invitation_accept']);
CALL app.grant_purposes('workspaces', 'SELECT', ARRAY['organization_member_remove']);
CALL app.grant_purposes('workspaces', 'UPDATE', ARRAY['organization_member_remove']);
CALL app.grant_purposes('workspace_members', 'SELECT', ARRAY['organization_member_remove']);
CALL app.grant_purposes('workspace_members', 'DELETE', ARRAY['organization_member_remove']);
CALL app.grant_purposes('roles', 'SELECT', ARRAY['organization_member_remove']);

SET ROLE shoutory_definer;

-- The outbox belongs to the definer, so its insert policy is created here in the form app.grant_purposes gives them.
CREATE POLICY organization_member_remove_insert ON app.outbox FOR INSERT TO shoutory_definer
  WITH CHECK ((SELECT app.job_purpose()) = 'organization_member_remove');

CREATE FUNCTION app.organization_invitation_create(
  organization_id uuid, email text, org_role text, expires_in interval, token_digest bytea, request_id text,
  ip_hmac bytea)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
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
    RAISE EXCEPTION 'organization_invitation_create: rank too low' USING ERRCODE = 'SH403';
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
    RAISE EXCEPTION 'organization_invitation_create: at most 100 pending invitations' USING ERRCODE = '53400';
  END IF;
  INSERT INTO app.organization_invitations (id, organization_id, email, org_role, token_hash, expires_at, invited_by)
    VALUES (new_id, organization_invitation_create.organization_id, mail, organization_invitation_create.org_role,
      organization_invitation_create.token_digest, now() + span, caller);
  PERFORM app.audit_append(NULL, organization_invitation_create.organization_id, 'user', caller::text,
    'organization.invitation_created', 'organization_invitation', new_id::text,
    organization_invitation_create.request_id, organization_invitation_create.ip_hmac,
    jsonb_build_object('role', organization_invitation_create.org_role));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN new_id;
END
$$;

CREATE FUNCTION app.organization_invitation_revoke(
  organization_id uuid, invitation_id uuid, request_id text, ip_hmac bytea)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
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
    RAISE EXCEPTION 'organization_invitation_revoke: already_ended' USING ERRCODE = 'SH409';
  END IF;
  UPDATE app.organization_invitations AS i SET revoked_at = now()
    WHERE i.id = organization_invitation_revoke.invitation_id;
  PERFORM app.audit_append(NULL, organization_invitation_revoke.organization_id, 'user', caller::text,
    'organization.invitation_revoked', 'organization_invitation', organization_invitation_revoke.invitation_id::text,
    organization_invitation_revoke.request_id, organization_invitation_revoke.ip_hmac, '{}');
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

CREATE FUNCTION app.organization_invitation_accept(token_digest bytea, request_id text, ip_hmac bytea)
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
  PERFORM set_config('app.job_purpose', 'organization_invitation_accept', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'organization_invitation_accept: refused' USING ERRCODE = '42501';
  END IF;
  SELECT i.id, i.organization_id AS org, i.email, i.invited_by, i.org_role INTO inv
    FROM app.organization_invitations AS i WHERE i.token_hash = organization_invitation_accept.token_digest;
  IF inv.id IS NULL
     OR (SELECT count(*) FROM app.organization_invitations AS i
         WHERE i.token_hash = organization_invitation_accept.token_digest) <> 1 THEN
    RAISE EXCEPTION 'organization_invitation_accept: refused' USING ERRCODE = '42501';
  END IF;
  SELECT u.email, u.email_verified INTO me FROM auth."user" AS u WHERE u.id = caller;
  IF lower(me.email) IS DISTINCT FROM inv.email THEN
    RAISE EXCEPTION 'organization_invitation_accept: email_mismatch' USING ERRCODE = 'SH403';
  ELSIF NOT me.email_verified THEN
    RAISE EXCEPTION 'organization_invitation_accept: email_unverified' USING ERRCODE = 'SH403';
  END IF;
  PERFORM 1 FROM app.organizations AS o WHERE o.id = inv.org FOR NO KEY UPDATE;
  SELECT i.accepted_at, i.revoked_at, i.expires_at INTO st FROM app.organization_invitations AS i
    WHERE i.id = inv.id;
  reason := CASE
    WHEN st.accepted_at IS NOT NULL THEN 'used'
    WHEN st.revoked_at IS NOT NULL THEN 'revoked'
    WHEN st.expires_at <= now() THEN 'expired'
    WHEN NOT EXISTS (SELECT 1 FROM app.organization_members AS m WHERE m.organization_id = inv.org
        AND m.user_id = inv.invited_by AND m.org_role IN ('owner', 'admin')) THEN 'revoked' END;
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
  INSERT INTO app.organization_members (organization_id, user_id, org_role) VALUES (inv.org, caller, inv.org_role);
  PERFORM app.audit_append(NULL, inv.org, 'user', caller::text, 'organization.invitation_accepted',
    'organization_invitation', inv.id::text, organization_invitation_accept.request_id,
    organization_invitation_accept.ip_hmac, jsonb_build_object('role', inv.org_role));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN inv.org;
END
$$;

-- An Owner removes anyone but the last Owner; an Admin removes members and billing contacts, never an Admin or an
-- Owner. The user's rows in the workspaces of the organization go in the same transaction, and a workspace they own is
-- handed over first (the removal is refused while they are its stored Owner).
CREATE FUNCTION app.organization_member_remove(organization_id uuid, user_id uuid, request_id text, ip_hmac bytea)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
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
    RAISE EXCEPTION 'organization_member_remove: the Owner is not removed here' USING ERRCODE = 'SH403';
  ELSIF theirs = 'admin' AND mine <> 'owner' AND NOT leaving THEN
    RAISE EXCEPTION 'organization_member_remove: rank too low' USING ERRCODE = 'SH403';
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
  DELETE FROM app.organization_members AS m
    WHERE m.organization_id = organization_member_remove.organization_id
      AND m.user_id = organization_member_remove.user_id;
  PERFORM set_config('app.job_purpose', 'organization_member_remove', true);
  INSERT INTO app.outbox (workspace_id, type, payload)
    VALUES (NULL, 'auth.sessions_revoke', jsonb_build_object('user_id', organization_member_remove.user_id));
  PERFORM app.audit_append(NULL, organization_member_remove.organization_id, 'user', caller::text,
    'organization.member_removed', 'member', organization_member_remove.user_id::text,
    organization_member_remove.request_id, organization_member_remove.ip_hmac,
    jsonb_build_object('role', theirs));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

REVOKE ALL ON FUNCTION app.organization_invitation_create(uuid, text, text, interval, bytea, text, bytea),
  app.organization_invitation_revoke(uuid, uuid, text, bytea),
  app.organization_invitation_accept(bytea, text, bytea),
  app.organization_member_remove(uuid, uuid, text, bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.organization_invitation_create(uuid, text, text, interval, bytea, text, bytea),
  app.organization_invitation_revoke(uuid, uuid, text, bytea),
  app.organization_invitation_accept(bytea, text, bytea),
  app.organization_member_remove(uuid, uuid, text, bytea) TO shoutory_app;

RESET ROLE;
