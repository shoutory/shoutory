-- A mailbox hand-over, its replay, and a replayed removal from an organization ended a person's keys and left what
-- their agents had asked for open. Each now closes it, as the other roads that end keys do.

SET LOCAL check_function_bodies = false;

SET ROLE shoutory_definer;

-- The approval policies that agent_close_open_requests will hold for this person, taken early by a road that locks
-- something ranked after a policy before it closes.
CREATE FUNCTION app.agent_lock_policies(p_user uuid) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  PERFORM 1 FROM app.approval_policies AS x WHERE x.active AND x.workspace_id IN (
      SELECT a.workspace_id FROM app.agent_policies AS a
      WHERE EXISTS (SELECT 1 FROM app.api_keys AS k WHERE k.id = a.api_key_id AND k.revoked_at IS NOT NULL
          AND k.created_by_actor_ref = p_user)
        OR EXISTS (SELECT 1 FROM app.oauth_workspace_grants AS g WHERE g.id = a.oauth_grant_id
          AND g.revoked_at IS NOT NULL AND g.user_id = p_user))
    ORDER BY x.workspace_id FOR SHARE OF x;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

REVOKE ALL ON FUNCTION app.agent_lock_policies(p_user uuid) FROM PUBLIC;

CREATE OR REPLACE FUNCTION app.account_handover(p_user uuid, p_password_hash text, p_method text, p_request_id text, p_ip_hmac bytea) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  address text;
BEGIN
  -- The person before anything of theirs. Their state is read by a second statement, so it is the one left by whoever
  -- held the row.
  PERFORM 1 FROM auth."user" AS u WHERE u.id = p_user FOR NO KEY UPDATE;
  PERFORM set_config('app.job_purpose', 'account_handover', true);
  SELECT u.email INTO address FROM auth."user" AS u
    WHERE u.id = p_user AND NOT u.email_verified AND u.suspended_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM app.erasure_requests AS e WHERE e.subject_kind = 'user'
        AND e.subject_id = p_user AND e.state IN ('queued', 'applied', 'grace'));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  IF address IS NULL THEN
    RETURN false;
  END IF;
  PERFORM app.api_keys_revoke_all(p_user, NULL);
  PERFORM app.revoke_member_oauth_grants(p_user, NULL, NULL);
  DELETE FROM auth.two_factor AS f WHERE f.user_id = p_user;
  DELETE FROM auth.account AS a WHERE a.user_id = p_user;
  DELETE FROM auth.session AS s WHERE s.user_id = p_user;
  DELETE FROM auth.device_code AS d WHERE d.user_id = p_user;
  PERFORM app.agent_lock_policies(p_user);
  PERFORM set_config('app.job_purpose', 'account_handover', true);
  DELETE FROM app.admin_links AS l WHERE l.user_id = p_user AND l.kind = 'password';
  -- The review links the person copied are ways in that they still hold: locked and ended as the switch ends them.
  PERFORM 1 FROM app.portal_contacts AS c
    WHERE c.id IN (SELECT g.portal_contact_id FROM app.portal_grants AS g
        WHERE g.created_by = p_user AND g.handed AND g.revoked_at IS NULL)
    ORDER BY c.id FOR UPDATE;
  PERFORM 1 FROM app.portal_grants AS g
    WHERE g.created_by = p_user AND g.handed AND g.revoked_at IS NULL ORDER BY g.id FOR UPDATE;
  UPDATE app.client_review_items AS i SET revoked_at = now()
    WHERE i.revoked_at IS NULL AND EXISTS (SELECT 1 FROM app.portal_grants AS g
      WHERE g.id = i.grant_id AND g.created_by = p_user AND g.handed AND g.revoked_at IS NULL);
  UPDATE app.portal_grants AS g SET revoked_at = now()
    WHERE g.created_by = p_user AND g.handed AND g.revoked_at IS NULL;
  -- A connect link stands by its maker's right too.
  PERFORM 1 FROM app.share_links AS l
    WHERE l.created_by = p_user AND l.kind = 'connect' AND l.revoked_at IS NULL ORDER BY l.id FOR UPDATE;
  UPDATE app.share_links AS l SET revoked_at = now()
    WHERE l.created_by = p_user AND l.kind = 'connect' AND l.revoked_at IS NULL;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  -- After the keys and the contacts, which lock before requests.
  PERFORM app.agent_close_open_requests(NULL, p_user);
  -- A reset row names the account. A sign-in link row names the address, and is told by how its value begins: the
  -- table is shared, and reading another row's text as JSON can fail.
  DELETE FROM auth.verification AS v WHERE v.value = p_user::text
    OR v.identifier IN ('email-change:' || p_user::text, 'choose-password:' || p_user::text)
    OR starts_with(v.value, '{"type":"magic-link","email":' || to_json(address)::text);
  UPDATE auth."user" AS u SET email_verified = true, two_factor_enabled = false, updated_at = now() WHERE u.id = p_user;
  IF p_password_hash IS NULL THEN
    UPDATE auth."user" AS u SET known_browser_epoch = u.known_browser_epoch + 1 WHERE u.id = p_user;
  ELSE
    -- A written password forgets the known browsers by itself.
    INSERT INTO auth.account (account_id, provider_id, user_id, password)
      VALUES (p_user::text, 'credential', p_user, p_password_hash);
  END IF;
  PERFORM app.audit_insert_instance('auth.account_handover', 'user', p_user::text, p_request_id, p_ip_hmac,
    jsonb_build_object('method', p_method));
  RETURN true;
END
$$;

CREATE OR REPLACE FUNCTION app.restore_access_handover(p_user uuid) RETURNS text
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  UPDATE auth."user" AS u SET two_factor_enabled = false WHERE u.id = p_user AND u.two_factor_enabled;
  PERFORM app.api_keys_revoke_all(p_user, NULL);
  PERFORM app.revoke_member_oauth_grants(p_user, NULL, NULL);
  PERFORM app.agent_close_open_requests(NULL, p_user);
  DELETE FROM auth.account AS a WHERE a.user_id = p_user;
  DELETE FROM auth.two_factor AS f WHERE f.user_id = p_user;
  RETURN 'password and second factor removed: the person sets them again';
END
$$;

CREATE OR REPLACE FUNCTION app.restore_access_org_leave(p_org uuid, p_user uuid) RETURNS text
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  space uuid;
BEGIN
  IF EXISTS (SELECT 1 FROM app.organization_members AS m
      WHERE m.organization_id = p_org AND m.user_id = p_user AND m.org_role = 'owner')
     OR EXISTS (SELECT 1 FROM app.workspaces AS w JOIN app.workspace_members AS m ON m.workspace_id = w.id
      JOIN app.roles AS r ON r.id = m.role_id
      WHERE w.organization_id = p_org AND m.user_id = p_user AND r.key = 'owner') THEN
    RETURN 'not removed: this person is an Owner there in this copy';
  END IF;
  FOR space IN SELECT w.id FROM app.workspaces AS w WHERE w.organization_id = p_org ORDER BY w.id LOOP
    PERFORM 1 FROM app.workspaces AS w WHERE w.id = space FOR NO KEY UPDATE;
    IF EXISTS (SELECT 1 FROM app.workspace_members AS m WHERE m.workspace_id = space AND m.user_id = p_user) THEN
      PERFORM app.restore_access_leave(space, p_user);
    END IF;
  END LOOP;
  PERFORM app.api_keys_revoke_all(p_user, p_org);
  PERFORM app.revoke_member_oauth_grants(p_user, NULL, p_org);
  -- An admin who belongs to no workspace left none above, and their keys reach every one.
  PERFORM app.agent_close_open_requests(
    ARRAY(SELECT w.id FROM app.workspaces AS w WHERE w.organization_id = p_org), p_user);
  DELETE FROM app.organization_members AS m WHERE m.organization_id = p_org AND m.user_id = p_user;
  RETURN NULL;
END
$$;

RESET ROLE;
