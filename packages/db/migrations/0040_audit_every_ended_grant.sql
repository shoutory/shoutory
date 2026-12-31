-- A mailbox hand-over, its replay, a replayed removal from a workspace or an organization, and an erasure ended a
-- person's app grants and wrote no audit line for them. Each grant now has one, written as the road ends.

SET LOCAL check_function_bodies = false;

SET ROLE shoutory_definer;

-- One line for each grant that revoke_member_oauth_grants answered. Read under its purpose, which may read the
-- workspaces. Called last, since the audit chain locks after what the road changes.
CREATE FUNCTION app.audit_ended_grants(p_ended jsonb, p_actor_kind text, p_actor_ref text, p_request_id text, p_ip_hmac bytea) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'revoke_member_oauth_grants', true);
  PERFORM app.audit_append(w.id, w.organization_id, p_actor_kind, p_actor_ref, 'oauth.grant_revoked', 'oauth_grant',
      e.grant_id::text, p_request_id, p_ip_hmac, jsonb_build_object('client_id', e.client_id))
    FROM jsonb_to_recordset(p_ended) AS e (grant_id uuid, client_id text, workspace_id uuid)
    JOIN app.workspaces AS w ON w.id = e.workspace_id
    ORDER BY w.id, e.grant_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

REVOKE ALL ON FUNCTION app.audit_ended_grants(p_ended jsonb, p_actor_kind text, p_actor_ref text, p_request_id text, p_ip_hmac bytea) FROM PUBLIC;

CREATE OR REPLACE FUNCTION app.account_handover(p_user uuid, p_password_hash text, p_method text, p_request_id text, p_ip_hmac bytea) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  address text;
  grants_ended jsonb;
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
  grants_ended := (SELECT coalesce(jsonb_agg(to_jsonb(r)), '[]'::jsonb)
    FROM app.revoke_member_oauth_grants(p_user, NULL, NULL) AS r);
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
  PERFORM app.audit_ended_grants(grants_ended, 'user', p_user::text, p_request_id, p_ip_hmac);
  PERFORM app.audit_insert_instance('auth.account_handover', 'user', p_user::text, p_request_id, p_ip_hmac,
    jsonb_build_object('method', p_method));
  RETURN true;
END
$$;

-- The replayed roads end grants inside its branches, and a later branch locks what ranks before the audit chain, so the
-- lines are written here, after the last of them: the person's grants that were live before and are not now.
CREATE OR REPLACE FUNCTION app.restore_access(p_entry uuid, p_action text, p_org uuid, p_ws uuid, p_kind text, p_target text, p_user uuid, p_data jsonb) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  note text;
  live uuid[];
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR app.job_purpose() IS DISTINCT FROM 'restore' THEN
    RAISE EXCEPTION 'restore: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'restore_access', true);
  -- A workspace or organization made after the backup, or erased again: nothing is written about it.
  IF (p_ws IS NOT NULL AND NOT EXISTS (SELECT 1 FROM app.workspaces AS w WHERE w.id = p_ws))
     OR (p_org IS NOT NULL AND NOT EXISTS (SELECT 1 FROM app.organizations AS o WHERE o.id = p_org)) THEN
    PERFORM set_config('app.job_purpose', 'restore', true);
    RETURN '';
  END IF;
  -- What the act names is locked first, in rank order (a person, then an organization before its workspaces), so that
  -- no branch below waits for a row of an earlier rank.
  PERFORM 1 FROM auth."user" AS u WHERE u.id = p_user FOR NO KEY UPDATE;
  PERFORM 1 FROM app.organizations AS o WHERE o.id = p_org FOR NO KEY UPDATE;
  PERFORM 1 FROM app.workspaces AS w WHERE w.id = p_ws FOR NO KEY UPDATE;
  PERFORM 1 FROM app.api_keys AS a WHERE a.id::text = p_target OR a.created_by_actor_ref = p_user
    ORDER BY a.id FOR NO KEY UPDATE;
  PERFORM 1 FROM app.oauth_workspace_grants AS x
    WHERE x.id::text = p_target OR x.client_id = p_target OR x.user_id = p_user ORDER BY x.id FOR NO KEY UPDATE;
  PERFORM 1 FROM app.agent_policies AS x WHERE x.id::text = p_target FOR NO KEY UPDATE;
  -- Done already: what a person set since stays.
  IF app.restore_access_done(p_entry, p_kind, coalesce(p_target, p_user::text)) THEN
    PERFORM set_config('app.job_purpose', 'restore', true);
    RETURN '';
  END IF;
  -- A replayed act on a grant itself has its line from the record below.
  live := ARRAY(SELECT x.id FROM app.oauth_workspace_grants AS x
    WHERE x.user_id = p_user AND x.revoked_at IS NULL AND p_action NOT LIKE 'oauth.%');
  note := CASE
    WHEN p_action IN ('organization.member_removed', 'sso.break_glass_set', 'sso.enforcement_changed',
        'organization.deletion_requested', 'organization.deletion_restored')
      THEN app.restore_access_organization(p_action, p_org, p_target, p_user, p_data)
    WHEN p_action IN ('member.left', 'member.removed', 'member.role_changed', 'member.approval_requirement_changed',
        'workspace.owner_transferred', 'role.updated')
      THEN app.restore_access_member(p_action, p_ws, p_target, p_user, p_data)
    WHEN p_action LIKE 'api\_key.%' OR p_action LIKE 'oauth.%' OR p_action = 'agent_policy.saved'
      THEN app.restore_access_key(p_action, p_ws, p_target, p_user, p_data)
    WHEN p_action = 'auth.account_handover'
      THEN app.restore_access_handover(p_user)
    WHEN p_action LIKE 'auth.%' OR p_action LIKE 'user.%'
      THEN app.restore_access_account(p_action, p_user, p_data)
    ELSE app.restore_access_resource(p_action, p_ws, p_target, p_data)
  END;
  PERFORM app.restore_access_record(p_entry, p_action, p_org, p_ws, p_kind, coalesce(p_target, p_user::text));
  PERFORM app.audit_ended_grants(
    (SELECT coalesce(jsonb_agg(jsonb_build_object('grant_id', x.id, 'client_id', x.client_id,
          'workspace_id', x.workspace_id)), '[]'::jsonb)
      FROM app.oauth_workspace_grants AS x WHERE x.id = ANY (live) AND x.revoked_at IS NOT NULL),
    'job', 'restore', NULL, NULL);
  PERFORM set_config('app.job_purpose', 'restore', true);
  RETURN note;
END
$$;

CREATE OR REPLACE FUNCTION app.erase_subject(p_request uuid, p_now timestamp with time zone, p_replayed_ledger uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  r app.erasure_requests;
  ledger_id uuid;
  org uuid;
  grants_ended jsonb := '[]'::jsonb;
BEGIN
  PERFORM set_config('app.job_purpose', 'erasure_apply', true);
  SELECT x.* INTO r FROM app.erasure_requests AS x WHERE x.id = p_request FOR UPDATE;
  IF NOT FOUND OR r.state <> 'queued' OR r.subject_kind NOT IN ('user', 'portal_contact') THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN;
  END IF;
  IF r.subject_kind = 'user' THEN
    -- The person before anything of theirs, as every writer of their row does.
    PERFORM 1 FROM auth."user" AS u WHERE u.id = r.subject_id FOR NO KEY UPDATE;
    PERFORM app.api_keys_revoke_all(r.subject_id, NULL);
    grants_ended := (SELECT coalesce(jsonb_agg(to_jsonb(g)), '[]'::jsonb)
      FROM app.revoke_member_oauth_grants(r.subject_id, NULL, NULL) AS g);
    -- Rules and pools lock before the requests and posts the closing below takes.
    PERFORM app.marked_stop_sources(ARRAY(SELECT m.workspace_id FROM app.workspace_members AS m
      WHERE m.user_id = r.subject_id AND app.approval_marked(m.workspace_id, m.user_id)), r.subject_id);
  ELSE
    DELETE FROM app.portal_decision_ips AS p WHERE p.workspace_id = r.workspace_id AND p.decision_id IN (
      SELECT d.id FROM app.approval_decisions AS d WHERE d.workspace_id = r.workspace_id AND d.decider_kind = 'portal'
        AND (d.decider_id = r.subject_id OR d.claimed_identity_id IN (
          SELECT i.id FROM app.portal_contact_identities AS i
          WHERE i.workspace_id = r.workspace_id AND i.portal_contact_id = r.subject_id)));
    PERFORM app.approval_lock_policy(r.workspace_id);
    DELETE FROM app.portal_contacts AS c WHERE c.workspace_id = r.workspace_id AND c.id = r.subject_id;
    SELECT w.organization_id INTO org FROM app.workspaces AS w WHERE w.id = r.workspace_id;
  END IF;
  IF r.subject_kind = 'user' THEN
    PERFORM app.marked_close_open_requests(ARRAY(SELECT m.workspace_id FROM app.workspace_members AS m
      WHERE m.user_id = r.subject_id AND app.approval_marked(m.workspace_id, m.user_id)), r.subject_id);
    PERFORM app.agent_close_open_requests(NULL, r.subject_id);
    DELETE FROM app.workspace_members AS m WHERE m.user_id = r.subject_id;
    DELETE FROM app.organization_members AS m WHERE m.user_id = r.subject_id;
    DELETE FROM app.invitations AS i WHERE i.invited_by = r.subject_id OR i.accepted_by = r.subject_id;
    DELETE FROM app.organization_invitations AS i WHERE i.invited_by = r.subject_id OR i.accepted_by = r.subject_id;
    -- A change of the sign-in address still waiting holds the address, and no foreign key takes it.
    DELETE FROM auth.verification AS v WHERE v.identifier = 'email-change:' || r.subject_id::text;
    DELETE FROM auth."user" AS u WHERE u.id = r.subject_id;
  END IF;
  IF p_replayed_ledger IS NULL THEN
    INSERT INTO app.erasure_ledger (kind, subject_hmac, pepper_version)
      VALUES ('person', r.subject_hmac, r.pepper_version) RETURNING id INTO ledger_id;
    INSERT INTO app.outbox (type, payload) VALUES ('erasure.ledger_written', jsonb_build_object('ledger_id', ledger_id));
  ELSE
    INSERT INTO app.erasure_ledger (id, kind, subject_hmac, written_at)
      VALUES (p_replayed_ledger, 'person', r.subject_hmac, clock_timestamp()) ON CONFLICT (id) DO NOTHING;
  END IF;
  UPDATE app.erasure_requests AS x SET state = 'applied', ended_at = p_now WHERE x.id = r.id;
  PERFORM app.audit_ended_grants(grants_ended, 'job', 'erasure', 'erasure-' || r.id::text, NULL);
  PERFORM app.audit_append(r.workspace_id, org, 'job', 'erasure', 'erasure.applied', 'erasure_request', r.id::text,
    'erasure-' || r.id::text, NULL, '{}'::jsonb);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

RESET ROLE;
