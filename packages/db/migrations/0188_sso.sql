-- Company sign-in: an organization names one OpenID provider, proves the domains it owns by a DNS record, maps provider
-- groups to organization roles, may require the provider on a domain, and keeps up to two break-glass Owners who can
-- still use a password. Every write is an Owner of the organization acting through a definer; the sign-in steps that
-- happen before a session exists run on the auth role and never take an organization from the caller.

-- The cap of an SSO session, in hours, and the two member flags. Constraints are added NOT VALID and validated in 0189.
ALTER TABLE app.organizations ADD COLUMN sso_session_max_hours integer NOT NULL DEFAULT 12;
ALTER TABLE app.organizations ADD CONSTRAINT organizations_sso_session_max_hours_check
  CHECK (sso_session_max_hours BETWEEN 1 AND 24) NOT VALID;
ALTER TABLE app.organization_members ADD COLUMN org_role_manual boolean NOT NULL DEFAULT false;
ALTER TABLE app.organization_members ADD COLUMN break_glass boolean NOT NULL DEFAULT false;
ALTER TABLE app.organization_members ADD CONSTRAINT organization_members_break_glass_owner_check
  CHECK (NOT break_glass OR org_role = 'owner') NOT VALID;

-- The two scopes of the company sign-in's public steps join the closed list of throttle scopes.
-- shoutory:accepted-lock the throttle table is small and its rows expire; the lock is held for this migration only
ALTER TABLE app.rate_buckets DROP CONSTRAINT rate_buckets_scope_check;
-- shoutory:accepted-lock same small table, same transaction
ALTER TABLE app.rate_buckets ADD CONSTRAINT rate_buckets_scope_check CHECK (scope IN (
  'login_account', 'login_ip', 'verification_resend', 'invite', 'invite_accept', 'unsubscribe',
  'two_factor', 'password_reset', 'totp_code', 'link_confirm', 'tenant_create', 'connect_start', 'connect_callback',
  'post_autosave', 'account', 'chat', 'webhook', 'instance', 'app', 'api_principal', 'mention_lookup',
  'shortener_test', 'magic_link_send_email', 'magic_link_send_ip', 'magic_link_guess_ip',
  'portal_ip', 'portal_link', 'portal_new_link', 'portal_lock_notice', 'portal_mail',
  'portal_read', 'portal_decide', 'portal_comment', 'share_ip', 'share_link', 'share_comment',
  'connect_link_ip', 'connect_link', 'connect_link_callback', 'target_test_message',
  'sso_discover_ip', 'sso_start_ip')) NOT VALID;

CREATE TABLE app.organization_key_salts (
  organization_id uuid PRIMARY KEY REFERENCES app.organizations (id) ON DELETE CASCADE,
  salt bytea NOT NULL CHECK (octet_length(salt) = 32),
  created_at timestamptz NOT NULL DEFAULT now()
);
SELECT app.apply_rls_template('app.organization_key_salts'::regclass, 'D');

CREATE TABLE app.sso_providers (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  organization_id uuid NOT NULL REFERENCES app.organizations (id) ON DELETE CASCADE,
  issuer text NOT NULL CHECK (char_length(issuer) BETWEEN 9 AND 512 AND issuer ~ '^https://'),
  client_id text NOT NULL CHECK (char_length(client_id) BETWEEN 1 AND 256),
  groups_claim text NOT NULL DEFAULT 'groups' CHECK (groups_claim ~ '^[A-Za-z0-9_.:/-]{1,64}$'),
  admin_mapping_enabled boolean NOT NULL DEFAULT false,
  secret_generation integer NOT NULL DEFAULT 0 CHECK (secret_generation >= 0),
  secret_format_version integer NOT NULL,
  secret_key_id text NOT NULL,
  secret_iv bytea NOT NULL CHECK (octet_length(secret_iv) = 12),
  secret_ciphertext bytea NOT NULL,
  secret_auth_tag bytea NOT NULL CHECK (octet_length(secret_auth_tag) = 16),
  secret_wrap_iv bytea NOT NULL CHECK (octet_length(secret_wrap_iv) = 12),
  secret_wrap_tag bytea NOT NULL CHECK (octet_length(secret_wrap_tag) = 16),
  secret_wrapped_dek bytea NOT NULL CHECK (octet_length(secret_wrapped_dek) = 32),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT sso_providers_organization_key UNIQUE (organization_id)
);
SELECT app.apply_rls_template('app.sso_providers'::regclass, 'O', 'organization_id');

CREATE TABLE app.sso_identity (
  issuer text NOT NULL,
  sub text NOT NULL CHECK (char_length(sub) BETWEEN 1 AND 255),
  user_id uuid NOT NULL REFERENCES auth."user" (id) ON DELETE CASCADE,
  organization_id uuid NOT NULL REFERENCES app.organizations (id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (issuer, sub),
  CONSTRAINT sso_identity_organization_user_key UNIQUE (organization_id, user_id)
);
-- shoutory:accepted-lock new empty table in this file
CREATE INDEX sso_identity_user_idx ON app.sso_identity (user_id);
SELECT app.apply_rls_template('app.sso_identity'::regclass, 'O', 'organization_id');

CREATE TABLE app.organization_sso_domains (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  organization_id uuid NOT NULL REFERENCES app.organizations (id) ON DELETE CASCADE,
  domain text NOT NULL CHECK (char_length(domain) BETWEEN 3 AND 253 AND domain ~ '^[a-z0-9-]+(\.[a-z0-9-]+)+$'),
  verified_at timestamptz,
  last_reverified_at timestamptz,
  enforced boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT organization_sso_domains_organization_domain_key UNIQUE (organization_id, domain)
);
-- The first organization to verify a name keeps it; unverified rows may repeat.
-- shoutory:accepted-lock new empty table in this file
CREATE UNIQUE INDEX organization_sso_domains_verified_key ON app.organization_sso_domains (domain)
  WHERE verified_at IS NOT NULL;
SELECT app.apply_rls_template('app.organization_sso_domains'::regclass, 'O', 'organization_id');

CREATE TABLE app.sso_group_mappings (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  organization_id uuid NOT NULL REFERENCES app.organizations (id) ON DELETE CASCADE,
  idp_group text NOT NULL CHECK (char_length(idp_group) BETWEEN 1 AND 256),
  role_key text NOT NULL CHECK (role_key IN ('admin', 'member', 'billing')),
  CONSTRAINT sso_group_mappings_organization_group_key UNIQUE (organization_id, idp_group)
);
SELECT app.apply_rls_template('app.sso_group_mappings'::regclass, 'O', 'organization_id');

-- One row per live session made by a company sign-in; the sealed provider refresh token is present only when the
-- provider issued one. Deleting the session deletes the row.
CREATE TABLE app.sso_session_tokens (
  session_id uuid PRIMARY KEY REFERENCES auth.session (id) ON DELETE CASCADE,
  organization_id uuid NOT NULL REFERENCES app.organizations (id) ON DELETE CASCADE,
  secret_generation integer NOT NULL DEFAULT 0 CHECK (secret_generation >= 0),
  secret_format_version integer,
  secret_key_id text,
  secret_iv bytea,
  secret_ciphertext bytea,
  secret_auth_tag bytea,
  secret_wrap_iv bytea,
  secret_wrap_tag bytea,
  secret_wrapped_dek bytea,
  version bigint NOT NULL DEFAULT 0,
  lease_until timestamptz,
  last_checked_at timestamptz,
  ended_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT sso_session_tokens_secret_whole CHECK (
    (secret_format_version IS NULL) = (secret_ciphertext IS NULL)
    AND (secret_key_id IS NULL) = (secret_ciphertext IS NULL)
    AND (secret_iv IS NULL) = (secret_ciphertext IS NULL)
    AND (secret_auth_tag IS NULL) = (secret_ciphertext IS NULL)
    AND (secret_wrap_iv IS NULL) = (secret_ciphertext IS NULL)
    AND (secret_wrap_tag IS NULL) = (secret_ciphertext IS NULL)
    AND (secret_wrapped_dek IS NULL) = (secret_ciphertext IS NULL))
);
-- shoutory:accepted-lock new empty table in this file
CREATE INDEX sso_session_tokens_organization_idx ON app.sso_session_tokens (organization_id);
-- shoutory:accepted-lock new empty table in this file
CREATE INDEX sso_session_tokens_due_idx ON app.sso_session_tokens (last_checked_at NULLS FIRST)
  WHERE secret_ciphertext IS NOT NULL;
SELECT app.apply_rls_template('app.sso_session_tokens'::regclass, 'D');

-- The app role reads what the screens need and never a secret, a salt or a digest.
GRANT SELECT (id, organization_id, issuer, client_id, groups_claim, admin_mapping_enabled, created_at, updated_at)
  ON app.sso_providers TO shoutory_app;
GRANT SELECT (id, organization_id, domain, verified_at, last_reverified_at, enforced, created_at)
  ON app.organization_sso_domains TO shoutory_app;
GRANT SELECT (organization_id, created_at) ON app.organization_key_salts TO shoutory_app;
GRANT SELECT (session_id, organization_id, created_at) ON app.sso_session_tokens TO shoutory_app;

GRANT SELECT, INSERT, UPDATE, DELETE ON app.sso_providers, app.organization_sso_domains, app.sso_group_mappings,
  app.sso_session_tokens TO shoutory_definer;
GRANT SELECT, INSERT ON app.sso_identity, app.organization_key_salts TO shoutory_definer;
GRANT UPDATE (sso_session_max_hours) ON app.organizations TO shoutory_definer;
GRANT UPDATE (org_role, org_role_manual, break_glass) ON app.organization_members TO shoutory_definer;
GRANT SELECT (user_id, created_at) ON auth.session TO shoutory_definer;
GRANT SELECT (email, two_factor_enabled) ON auth."user" TO shoutory_definer;
GRANT SELECT (user_id, provider_id, password) ON auth.account TO shoutory_definer;

-- Writes of the panel
CALL app.grant_purposes('organizations', 'SELECT', ARRAY['sso_provider_save', 'organization_salt_ensure',
  'sso_domain_add', 'sso_domain_mark_verified', 'sso_enforcement_set', 'sso_break_glass_set', 'sso_mapping_set',
  'sso_session_hours_set', 'sso_session_cap', 'sso_config', 'sso_domain_open', 'sso_last_break_glass']);
-- The row lock the Owner guard takes needs the update policy too; without it the lock would find no row and pass.
CALL app.grant_purposes('organizations', 'UPDATE', ARRAY['sso_provider_save', 'organization_salt_ensure',
  'sso_domain_add', 'sso_domain_mark_verified', 'sso_enforcement_set', 'sso_break_glass_set', 'sso_mapping_set',
  'sso_session_hours_set', 'sso_domain_open', 'sso_last_break_glass']);
CALL app.grant_purposes('organization_members', 'SELECT', ARRAY['sso_provider_save', 'organization_salt_ensure',
  'sso_domain_add', 'sso_domain_mark_verified', 'sso_enforcement_set', 'sso_break_glass_set', 'sso_mapping_set',
  'sso_session_hours_set', 'sso_enforced', 'sso_membership_apply', 'sso_identity_decide', 'sso_break_glass_used',
  'sso_domain_reverify_fail', 'sso_config', 'sso_domain_open', 'sso_last_break_glass']);
CALL app.grant_purposes('organization_members', 'INSERT', ARRAY['sso_membership_apply']);
CALL app.grant_purposes('organization_members', 'UPDATE', ARRAY['sso_break_glass_set', 'sso_membership_apply']);
CALL app.grant_purposes('sso_providers', 'SELECT', ARRAY['sso_provider_save', 'sso_mapping_set', 'sso_provider_open',
  'sso_provider_for_domain', 'sso_identity_decide', 'sso_identity_bind', 'sso_membership_apply',
  'sso_session_register', 'sso_discover', 'sso_sweep_claim', 'sso_config', 'sso_enforcement_set']);
CALL app.grant_purposes('sso_providers', 'INSERT', ARRAY['sso_provider_save']);
CALL app.grant_purposes('sso_providers', 'UPDATE', ARRAY['sso_provider_save']);
CALL app.grant_purposes('sso_identity', 'SELECT', ARRAY['sso_provider_save', 'sso_identity_decide',
  'sso_identity_bind']);
CALL app.grant_purposes('sso_identity', 'INSERT', ARRAY['sso_identity_bind']);
CALL app.grant_purposes('organization_sso_domains', 'SELECT', ARRAY['sso_domain_add', 'sso_domain_mark_verified',
  'sso_enforcement_set', 'sso_enforced', 'sso_discover', 'sso_provider_for_domain', 'sso_identity_decide',
  'sso_break_glass_set', 'sso_break_glass_used', 'sso_domain_reverify_due', 'sso_domain_reverify_fail',
  'sso_domain_reverify_ok', 'sso_config', 'sso_domain_open', 'sso_last_break_glass', 'organization_member_remove']);
CALL app.grant_purposes('organization_sso_domains', 'INSERT', ARRAY['sso_domain_add']);
CALL app.grant_purposes('organization_sso_domains', 'UPDATE', ARRAY['sso_domain_mark_verified',
  'sso_enforcement_set', 'sso_domain_reverify_fail', 'sso_domain_reverify_ok']);
CALL app.grant_purposes('sso_group_mappings', 'SELECT', ARRAY['sso_mapping_set', 'sso_membership_apply',
  'sso_config']);
CALL app.grant_purposes('sso_group_mappings', 'INSERT', ARRAY['sso_mapping_set']);
CALL app.grant_purposes('sso_group_mappings', 'UPDATE', ARRAY['sso_mapping_set']);
CALL app.grant_purposes('sso_group_mappings', 'DELETE', ARRAY['sso_mapping_set']);
CALL app.grant_purposes('organization_key_salts', 'SELECT', ARRAY['organization_salt_ensure', 'sso_provider_open',
  'sso_sweep_claim']);
CALL app.grant_purposes('organization_key_salts', 'INSERT', ARRAY['organization_salt_ensure']);
CALL app.grant_purposes('sso_session_tokens', 'SELECT', ARRAY['sso_sweep_claim', 'sso_sweep_settle',
  'sso_sweep_ended', 'sso_session_cap', 'sso_session_register', 'organization_member_remove']);
CALL app.grant_purposes('sso_session_tokens', 'INSERT', ARRAY['sso_session_register']);
CALL app.grant_purposes('sso_session_tokens', 'UPDATE', ARRAY['sso_sweep_claim', 'sso_sweep_settle']);
CALL app.grant_purposes('sso_session_tokens', 'DELETE', ARRAY['organization_member_remove']);

CALL app.grant_purposes('sso_providers', 'SELECT', ARRAY['sealed_key_ids', 'sso_providers_reseal_batch',
  'sso_providers_reseal_write']);
CALL app.grant_purposes('sso_providers', 'UPDATE', ARRAY['sso_providers_reseal_write']);
CALL app.grant_purposes('sso_session_tokens', 'SELECT', ARRAY['sealed_key_ids', 'sso_session_tokens_reseal_batch',
  'sso_session_tokens_reseal_write']);
CALL app.grant_purposes('sso_session_tokens', 'UPDATE', ARRAY['sso_session_tokens_reseal_write']);
CALL app.grant_purposes('organization_key_salts', 'SELECT', ARRAY['sso_providers_reseal_batch',
  'sso_session_tokens_reseal_batch']);

-- The two Owner mails are rows of the mail queue, written by the definer that ends the enforcement or hears the sign-in.
CALL app.grant_purposes('email_outbox', 'INSERT', ARRAY['sso_domain_reverify_fail', 'sso_break_glass_used']);
CALL app.grant_purposes('user_profiles', 'SELECT', ARRAY['sso_domain_reverify_fail', 'sso_break_glass_used']);

-- The closed code list and the Owner's built-in array. The roles guard refuses a write of a built-in role, so it is
-- switched off for this statement alone.
CREATE POLICY permission_codes_sso_seed ON app.permission_codes FOR INSERT TO shoutory_owner WITH CHECK (true);
INSERT INTO app.permission_codes (code, tier, owner_only) VALUES ('sso.manage', 5, true);
DROP POLICY permission_codes_sso_seed ON app.permission_codes;
CREATE POLICY roles_builtin_permission_backfill ON app.roles FOR ALL TO CURRENT_USER
  USING (workspace_id IS NULL) WITH CHECK (workspace_id IS NULL);
ALTER TABLE app.roles DISABLE TRIGGER roles_guard;
DO $$
DECLARE
  changed integer;
BEGIN
  UPDATE app.roles SET permissions = array_append(permissions, 'sso.manage')
    WHERE workspace_id IS NULL AND key = 'owner' AND NOT ('sso.manage' = ANY (permissions));
  GET DIAGNOSTICS changed = ROW_COUNT;
  IF changed <> 1 THEN
    RAISE EXCEPTION 'expected to grant sso.manage to the built-in Owner, changed %', changed;
  END IF;
END
$$;
ALTER TABLE app.roles ENABLE TRIGGER roles_guard;
DROP POLICY roles_builtin_permission_backfill ON app.roles;

SET ROLE shoutory_definer;

CREATE OR REPLACE FUNCTION app.bucket_limits(scope text)
RETURNS TABLE (capacity integer, refill_seconds integer)
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT l.capacity, l.refill_seconds FROM (VALUES
    ('login_account', 100, 86400),
    ('login_ip', 60, 900),
    ('verification_resend', 5, 3600),
    ('two_factor', 10, 900),
    ('password_reset', 5, 3600),
    ('totp_code', 1, 90),
    ('link_confirm', 20, 900),
    ('invite', 20, 3600),
    ('invite_accept', 10, 900),
    ('unsubscribe', 20, 900),
    ('tenant_create', 10, 86400),
    ('connect_start', 10, 600),
    ('connect_callback', 20, 600),
    ('post_autosave', 120, 60),
    ('mention_lookup', 60, 300),
    ('shortener_test', 10, 300),
    ('magic_link_send_email', 5, 3600),
    ('magic_link_send_ip', 20, 3600),
    ('magic_link_guess_ip', 10, 900),
    ('portal_ip', 10, 900),
    ('portal_link', 5, 3600),
    ('portal_new_link', 3, 3600),
    ('portal_lock_notice', 1, 86400),
    ('portal_mail', 20, 3600),
    ('portal_read', 120, 3600),
    ('portal_decide', 60, 3600),
    ('portal_comment', 30, 3600),
    ('share_ip', 10, 900),
    ('share_link', 5, 3600),
    ('share_comment', 30, 3600),
    ('connect_link_ip', 30, 3600),
    ('connect_link', 10, 3600),
    ('connect_link_callback', 20, 600),
    ('target_test_message', 10, 300),
    ('sso_discover_ip', 60, 900),
    ('sso_start_ip', 30, 900)
  ) AS l (name, capacity, refill_seconds) WHERE l.name = scope
$$;
REVOKE ALL ON FUNCTION app.bucket_limits(text) FROM PUBLIC;

-- Internal helpers: no runtime role calls them; the definers below do.
-- The domain of an address that has exactly one at sign, no quote and no space; the caller folds the domain first.
CREATE FUNCTION app.sso_email_domain(email text)
RETURNS text
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT CASE WHEN char_length(m.mail) <= 254 AND m.mail ~ '^[^@[:space:]"]+@[a-z0-9-]+(\.[a-z0-9-]+)+$'
    THEN split_part(m.mail, '@', 2) END
  FROM (SELECT lower(email) AS mail) AS m
$$;

-- Only an Owner of the organization passes: a stranger is refused (42501), a member who is not an Owner is too low
-- (SH403). The organization row is locked, the first lock every writer of the panel takes.
CREATE FUNCTION app.sso_owner_guard(fname text, org uuid)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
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
  IF mine <> 'owner' THEN RAISE EXCEPTION '%: rank too low', fname USING ERRCODE = 'SH403'; END IF;
  PERFORM 1 FROM app.organizations AS o WHERE o.id = org FOR NO KEY UPDATE;
END
$$;

-- Whether an Owner other than `skip` is named break-glass, has a password and has a second factor.
CREATE FUNCTION app.sso_break_glass_ok(org uuid, skip uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1 FROM app.organization_members AS m JOIN auth."user" AS u ON u.id = m.user_id
    WHERE m.organization_id = org AND m.break_glass AND m.org_role = 'owner'
      AND m.user_id IS DISTINCT FROM skip AND u.two_factor_enabled IS TRUE
      AND EXISTS (SELECT 1 FROM auth.account AS a
                  WHERE a.user_id = m.user_id AND a.provider_id = 'credential' AND a.password IS NOT NULL))
$$;

-- The salt that wraps the organization's sealed secrets; created once and then only read.
CREATE FUNCTION app.organization_salt_ensure(organization_id uuid, candidate bytea)
RETURNS bytea
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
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

CREATE FUNCTION app.sso_provider_save(
  organization_id uuid, issuer text, client_id text, groups_claim text, admin_mapping_enabled boolean,
  secret_format_version integer, secret_key_id text, secret_iv bytea, secret_ciphertext bytea,
  secret_auth_tag bytea, secret_wrap_iv bytea, secret_wrap_tag bytea, secret_wrapped_dek bytea,
  request_id text, ip_hmac bytea, provider_id uuid DEFAULT NULL, seal_generation integer DEFAULT NULL)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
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
$$;

CREATE FUNCTION app.sso_domain_add(organization_id uuid, domain text, request_id text, ip_hmac bytea)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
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
    RAISE EXCEPTION 'sso_domain_add: at most 20 domains' USING ERRCODE = '53400';
  END IF;
  INSERT INTO app.organization_sso_domains (id, organization_id, domain)
    VALUES (new_id, sso_domain_add.organization_id, sso_domain_add.domain);
  PERFORM app.audit_append(NULL, sso_domain_add.organization_id, 'user', caller::text, 'sso.domain_added',
    'sso_domain', new_id::text, sso_domain_add.request_id, sso_domain_add.ip_hmac, '{}');
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN new_id;
END
$$;

-- The caller has checked the DNS record. A name another organization has verified is refused alike for a name
-- verified a moment ago: the answer never says who holds it.
CREATE FUNCTION app.sso_domain_mark_verified(organization_id uuid, domain_id uuid, request_id text, ip_hmac bytea)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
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
      RAISE EXCEPTION 'sso_domain_mark_verified: refused' USING ERRCODE = 'SH409';
    END IF;
    BEGIN
      UPDATE app.organization_sso_domains AS d SET verified_at = now(), last_reverified_at = now()
        WHERE d.id = sso_domain_mark_verified.domain_id;
    EXCEPTION WHEN unique_violation THEN
      RAISE EXCEPTION 'sso_domain_mark_verified: refused' USING ERRCODE = 'SH409';
    END;
    PERFORM app.audit_append(NULL, sso_domain_mark_verified.organization_id, 'user', caller::text,
      'sso.domain_verified', 'sso_domain', sso_domain_mark_verified.domain_id::text,
      sso_domain_mark_verified.request_id, sso_domain_mark_verified.ip_hmac, '{}');
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

CREATE FUNCTION app.sso_enforcement_set(
  organization_id uuid, domain_id uuid, enforced boolean, request_id text, ip_hmac bytea)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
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

CREATE FUNCTION app.sso_break_glass_set(
  organization_id uuid, user_id uuid, on_flag boolean, request_id text, ip_hmac bytea)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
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
    RAISE EXCEPTION 'sso_break_glass_set: only an Owner of the organization is named' USING ERRCODE = '22023';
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

-- A null role removes the row. Admin needs the Owner's switch on the provider.
CREATE FUNCTION app.sso_mapping_set(organization_id uuid, idp_group text, role_key text, request_id text, ip_hmac bytea)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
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
    RAISE EXCEPTION 'sso_mapping_set: rank too low' USING ERRCODE = 'SH403';
  END IF;
  IF sso_mapping_set.role_key IS NULL THEN
    DELETE FROM app.sso_group_mappings AS g
      WHERE g.organization_id = sso_mapping_set.organization_id AND g.idp_group = sso_mapping_set.idp_group;
  ELSE
    IF (SELECT count(*) FROM app.sso_group_mappings AS g
        WHERE g.organization_id = sso_mapping_set.organization_id) >= 200
       AND NOT EXISTS (SELECT 1 FROM app.sso_group_mappings AS g
                       WHERE g.organization_id = sso_mapping_set.organization_id AND g.idp_group = sso_mapping_set.idp_group) THEN
      RAISE EXCEPTION 'sso_mapping_set: at most 200 mappings' USING ERRCODE = '53400';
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

CREATE FUNCTION app.sso_session_hours_set(organization_id uuid, hours integer, request_id text, ip_hmac bytea)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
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

-- Steps before a session exists. Each takes its organization from a provider id the server read from its own state
-- record, from a verified domain, or from a bound identity, never from the caller's word.

-- True when the address is on a verified, enforced domain and the person is not a break-glass Owner of its organization.
CREATE FUNCTION app.sso_enforced(email text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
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

CREATE FUNCTION app.sso_discover(domain text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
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

-- The provider of the organization that verified a domain, or nothing.
CREATE FUNCTION app.sso_provider_for_domain(domain text)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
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

CREATE FUNCTION app.sso_provider_open(provider_id uuid)
RETURNS TABLE (
  id uuid, organization_id uuid, issuer text, client_id text, groups_claim text, admin_mapping_enabled boolean,
  secret_generation integer, secret_format_version integer, secret_key_id text, secret_iv bytea,
  secret_ciphertext bytea, secret_auth_tag bytea, secret_wrap_iv bytea, secret_wrap_tag bytea,
  secret_wrapped_dek bytea, salt bytea)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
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

CREATE FUNCTION app.sso_identity_decide(provider_id uuid, sub text, email text)
RETURNS TABLE (outcome text, user_id uuid)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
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
      SELECT u.id, u.email_verified INTO account FROM auth."user" AS u
        WHERE u.email = lower(sso_identity_decide.email);
      IF NOT FOUND THEN
        outcome := 'create'; user_id := NULL;
      ELSIF NOT account.email_verified
            OR EXISTS (SELECT 1 FROM app.organization_members AS m
                       WHERE m.user_id = account.id AND m.org_role = 'owner')
            OR EXISTS (SELECT 1 FROM app.sso_identity AS i WHERE i.user_id = account.id) THEN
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

CREATE FUNCTION app.sso_identity_bind(provider_id uuid, user_id uuid, sub text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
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

-- Makes the person a member of the provider's organization (role member, no workspace) and applies the group mapping.
-- An Owner and a role set by hand are never changed; Admin is mapped only while the Owner's switch is on.
CREATE FUNCTION app.sso_membership_apply(provider_id uuid, user_id uuid, groups text[])
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  provider record;
  current_row record;
  target text;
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
  INSERT INTO app.organization_members (organization_id, user_id, org_role)
    VALUES (provider.organization_id, sso_membership_apply.user_id, 'member')
    ON CONFLICT ON CONSTRAINT organization_members_pkey DO NOTHING;
  SELECT m.org_role, m.org_role_manual INTO current_row FROM app.organization_members AS m
    WHERE m.organization_id = provider.organization_id AND m.user_id = sso_membership_apply.user_id FOR UPDATE;
  IF current_row.org_role = 'owner' OR current_row.org_role_manual THEN
    target := current_row.org_role;
  ELSE
    SELECT g.role_key INTO target FROM app.sso_group_mappings AS g
      WHERE g.organization_id = provider.organization_id
        AND g.idp_group = ANY (coalesce(sso_membership_apply.groups, ARRAY[]::text[]))
        AND (g.role_key <> 'admin' OR provider.admin_mapping_enabled)
      ORDER BY CASE g.role_key WHEN 'admin' THEN 3 WHEN 'billing' THEN 2 ELSE 1 END DESC LIMIT 1;
    target := coalesce(target, 'member');
    UPDATE app.organization_members AS m SET org_role = target
      WHERE m.organization_id = provider.organization_id AND m.user_id = sso_membership_apply.user_id
        AND m.org_role IS DISTINCT FROM target;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- After the library made the session: remembers which organization made it, with the sealed refresh token when the
-- provider issued one.
CREATE FUNCTION app.sso_session_register(
  session_id uuid, provider_id uuid, secret_format_version integer, secret_key_id text, secret_iv bytea,
  secret_ciphertext bytea, secret_auth_tag bytea, secret_wrap_iv bytea, secret_wrap_tag bytea,
  secret_wrapped_dek bytea)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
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

-- When the session ends because of its organization's lifetime: the creation time plus the hours; null for a session
-- no company sign-in made.
CREATE FUNCTION app.sso_session_cap(session_id uuid)
RETURNS timestamptz
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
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

-- What the panel shows: an Owner or an Admin of the organization reads it, and no secret, salt or digest is in it.
CREATE FUNCTION app.sso_config(organization_id uuid)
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
        'people', (SELECT count(*) FROM (SELECT 1 FROM auth."user" AS u
                     WHERE right(u.email, char_length(d.domain) + 1) = '@' || d.domain LIMIT 1000) AS capped))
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

-- The domain a check runs for: only an Owner may start it, so the DNS is not asked for anyone else.
CREATE FUNCTION app.sso_domain_open(organization_id uuid, domain_id uuid)
RETURNS TABLE (domain text, verified boolean)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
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

-- Whether the person is the one Owner left who can sign in by password and code in an organization that enforces a
-- domain, so that turning off their second factor would lock the organization out.
CREATE FUNCTION app.sso_last_break_glass(user_id uuid)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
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

-- A break-glass sign-in on an enforced domain: audited once for each organization it concerns, and its Owners are mailed.
CREATE FUNCTION app.sso_break_glass_used(email text, request_id text, ip_hmac bytea)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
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

-- Worker jobs
CREATE FUNCTION app.sso_domain_reverify_due(lim integer, older interval)
RETURNS TABLE (organization_id uuid, domain text)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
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

CREATE FUNCTION app.sso_domain_reverify_ok(organization_id uuid, domain text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'sso_domain_reverify' THEN
    RAISE EXCEPTION 'sso_domain_reverify_ok: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'sso_domain_reverify_ok', true);
  UPDATE app.organization_sso_domains AS d SET last_reverified_at = now()
    WHERE d.organization_id = sso_domain_reverify_ok.organization_id AND d.domain = sso_domain_reverify_ok.domain
      AND d.verified_at IS NOT NULL;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- A failed re-verification: the name is no longer verified and no longer enforced; every Owner is mailed when the
-- enforcement was on.
CREATE FUNCTION app.sso_domain_reverify_fail(organization_id uuid, domain text, request_id text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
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
    UPDATE app.organization_sso_domains AS d SET verified_at = NULL, enforced = false WHERE d.id = lapsed;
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

CREATE FUNCTION app.sso_sweep_claim(lim integer, lease interval)
RETURNS TABLE (
  session_id uuid, organization_id uuid, version bigint, secret_generation integer, secret_format_version integer,
  secret_key_id text, secret_iv bytea, secret_ciphertext bytea, secret_auth_tag bytea, secret_wrap_iv bytea,
  secret_wrap_tag bytea, secret_wrapped_dek bytea, provider_id uuid, issuer text, client_id text,
  provider_generation integer, provider_format_version integer, provider_key_id text, provider_iv bytea,
  provider_ciphertext bytea, provider_auth_tag bytea, provider_wrap_iv bytea, provider_wrap_tag bytea,
  provider_wrapped_dek bytea, salt bytea)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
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

-- `ended` only marks the row, because the auth tables are written by the purge and the session routes alone: the
-- worker lists the marked rows with sso_sweep_ended and ends those sessions through the auth role. `checked` only
-- stamps the check; `rotated` replaces the sealed refresh token. A stale version changes nothing and answers false.
CREATE FUNCTION app.sso_sweep_settle(
  session_id uuid, expected_version bigint, outcome text, secret_key_id text DEFAULT NULL,
  secret_iv bytea DEFAULT NULL, secret_ciphertext bytea DEFAULT NULL, secret_auth_tag bytea DEFAULT NULL,
  secret_wrap_iv bytea DEFAULT NULL, secret_wrap_tag bytea DEFAULT NULL, secret_wrapped_dek bytea DEFAULT NULL,
  secret_format_version integer DEFAULT NULL)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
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

-- The sessions the provider ended and settle marked, for the worker to end through the auth role.
CREATE FUNCTION app.sso_sweep_ended(lim integer)
RETURNS TABLE (session_id uuid)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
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

-- Key rotation: the key list and the reseal read and write the two sealed tables like every other sealed table.
CREATE OR REPLACE FUNCTION app.sealed_key_ids()
RETURNS TABLE (key_id text)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'sealed_key_ids', true);
  RETURN QUERY
    SELECT e.link_key_id FROM app.email_outbox AS e WHERE e.link_ciphertext IS NOT NULL
    UNION
    SELECT k.key_id FROM app.channel_credentials AS k WHERE k.state <> 'destroyed'
    UNION
    SELECT f.key_id FROM app.oauth_flows AS f
    UNION
    SELECT c.key_id FROM app.connect_challenges AS c WHERE c.key_id IS NOT NULL
    UNION
    SELECT a.secret_key_id FROM app.provider_instance_apps AS a
    UNION
    SELECT p.secret_key_id FROM app.provider_apps AS p
    UNION
    SELECT l.key_key_id FROM app.link_shortener_configs AS l
    UNION
    SELECT n.secret_key_id FROM app.notification_targets AS n
    UNION
    SELECT sp.secret_key_id FROM app.sso_providers AS sp
    UNION
    SELECT st.secret_key_id FROM app.sso_session_tokens AS st WHERE st.secret_key_id IS NOT NULL
    UNION
    SELECT t.value ->> 'keyId' FROM app.instance_settings AS t WHERE t.key ~ '_client_secret$';
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

CREATE FUNCTION app.sso_providers_reseal_batch(lim integer, active_key_id text, after_id uuid)
RETURNS TABLE (
  id uuid, organization_id uuid, generation integer, secret_format_version integer, secret_key_id text,
  secret_iv bytea, secret_ciphertext bytea, secret_auth_tag bytea, secret_wrap_iv bytea, secret_wrap_tag bytea,
  secret_wrapped_dek bytea, salt bytea)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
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

CREATE FUNCTION app.sso_providers_reseal_write(
  p_id uuid, p_generation integer, p_ciphertext bytea, p_iv bytea, p_auth_tag bytea, p_wrap_iv bytea,
  p_wrap_tag bytea, p_wrapped_dek bytea, p_key_id text, p_format_version integer)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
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

-- The id of a token row is its session.
CREATE FUNCTION app.sso_session_tokens_reseal_batch(lim integer, active_key_id text, after_id uuid)
RETURNS TABLE (
  id uuid, organization_id uuid, generation integer, secret_format_version integer, secret_key_id text,
  secret_iv bytea, secret_ciphertext bytea, secret_auth_tag bytea, secret_wrap_iv bytea, secret_wrap_tag bytea,
  secret_wrapped_dek bytea, salt bytea)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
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

CREATE FUNCTION app.sso_session_tokens_reseal_write(
  p_id uuid, p_generation integer, p_ciphertext bytea, p_iv bytea, p_auth_tag bytea, p_wrap_iv bytea,
  p_wrap_tag bytea, p_wrapped_dek bytea, p_key_id text, p_format_version integer)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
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

REVOKE ALL ON FUNCTION app.sso_providers_reseal_batch(integer, text, uuid),
  app.sso_providers_reseal_write(uuid, integer, bytea, bytea, bytea, bytea, bytea, bytea, text, integer),
  app.sso_session_tokens_reseal_batch(integer, text, uuid),
  app.sso_session_tokens_reseal_write(uuid, integer, bytea, bytea, bytea, bytea, bytea, bytea, text, integer)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.sso_providers_reseal_batch(integer, text, uuid),
  app.sso_providers_reseal_write(uuid, integer, bytea, bytea, bytea, bytea, bytea, bytea, text, integer),
  app.sso_session_tokens_reseal_batch(integer, text, uuid),
  app.sso_session_tokens_reseal_write(uuid, integer, bytea, bytea, bytea, bytea, bytea, bytea, text, integer)
  TO shoutory_worker;

-- Removing a member ends their company sign-in sessions in the organization at once (the auth sessions go after the
-- commit through the outbox).
CREATE OR REPLACE FUNCTION app.organization_member_remove(
  organization_id uuid, user_id uuid, request_id text, ip_hmac bytea)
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
  PERFORM app.audit_append(NULL, organization_member_remove.organization_id, 'user', caller::text,
    'organization.member_removed', 'member', organization_member_remove.user_id::text,
    organization_member_remove.request_id, organization_member_remove.ip_hmac,
    jsonb_build_object('role', theirs));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- A role the Owner chose by invitation is a role set by hand: the group mapping never moves it.
CREATE OR REPLACE FUNCTION app.organization_invitation_accept(token_digest bytea, request_id text, ip_hmac bytea)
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
  INSERT INTO app.organization_members (organization_id, user_id, org_role, org_role_manual)
    VALUES (inv.org, caller, inv.org_role, true);
  PERFORM app.audit_append(NULL, inv.org, 'user', caller::text, 'organization.invitation_accepted',
    'organization_invitation', inv.id::text, organization_invitation_accept.request_id,
    organization_invitation_accept.ip_hmac, jsonb_build_object('role', inv.org_role));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN inv.org;
END
$$;

REVOKE ALL ON FUNCTION app.sso_email_domain(text), app.sso_owner_guard(text, uuid), app.sso_break_glass_ok(uuid, uuid),
  app.organization_salt_ensure(uuid, bytea),
  app.sso_provider_save(uuid, text, text, text, boolean, integer, text, bytea, bytea, bytea, bytea, bytea, bytea, text, bytea, uuid, integer),
  app.sso_domain_add(uuid, text, text, bytea), app.sso_domain_mark_verified(uuid, uuid, text, bytea),
  app.sso_enforcement_set(uuid, uuid, boolean, text, bytea), app.sso_break_glass_set(uuid, uuid, boolean, text, bytea),
  app.sso_mapping_set(uuid, text, text, text, bytea), app.sso_session_hours_set(uuid, integer, text, bytea),
  app.sso_enforced(text), app.sso_discover(text), app.sso_provider_for_domain(text), app.sso_provider_open(uuid),
  app.sso_identity_decide(uuid, text, text), app.sso_identity_bind(uuid, uuid, text),
  app.sso_membership_apply(uuid, uuid, text[]),
  app.sso_session_register(uuid, uuid, integer, text, bytea, bytea, bytea, bytea, bytea, bytea),
  app.sso_session_cap(uuid), app.sso_break_glass_used(text, text, bytea), app.sso_last_break_glass(uuid),
  app.sso_config(uuid), app.sso_domain_open(uuid, uuid),
  app.sso_domain_reverify_due(integer, interval), app.sso_domain_reverify_ok(uuid, text),
  app.sso_domain_reverify_fail(uuid, text, text), app.sso_sweep_claim(integer, interval),
  app.sso_sweep_settle(uuid, bigint, text, text, bytea, bytea, bytea, bytea, bytea, bytea, integer),
  app.sso_sweep_ended(integer),
  app.organization_member_remove(uuid, uuid, text, bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.organization_salt_ensure(uuid, bytea),
  app.sso_provider_save(uuid, text, text, text, boolean, integer, text, bytea, bytea, bytea, bytea, bytea, bytea, text, bytea, uuid, integer),
  app.sso_domain_add(uuid, text, text, bytea), app.sso_domain_mark_verified(uuid, uuid, text, bytea),
  app.sso_enforcement_set(uuid, uuid, boolean, text, bytea), app.sso_break_glass_set(uuid, uuid, boolean, text, bytea),
  app.sso_mapping_set(uuid, text, text, text, bytea), app.sso_session_hours_set(uuid, integer, text, bytea),
  app.sso_config(uuid), app.sso_domain_open(uuid, uuid),
  app.organization_member_remove(uuid, uuid, text, bytea) TO shoutory_app;
GRANT EXECUTE ON FUNCTION app.sso_enforced(text), app.sso_discover(text), app.sso_provider_for_domain(text),
  app.sso_provider_open(uuid), app.sso_identity_decide(uuid, text, text),
  app.sso_identity_bind(uuid, uuid, text), app.sso_membership_apply(uuid, uuid, text[]),
  app.sso_session_register(uuid, uuid, integer, text, bytea, bytea, bytea, bytea, bytea, bytea),
  app.sso_session_cap(uuid), app.sso_break_glass_used(text, text, bytea),
  app.sso_last_break_glass(uuid) TO shoutory_auth;
GRANT EXECUTE ON FUNCTION app.sso_domain_reverify_due(integer, interval), app.sso_domain_reverify_ok(uuid, text),
  app.sso_domain_reverify_fail(uuid, text, text), app.sso_sweep_claim(integer, interval),
  app.sso_sweep_settle(uuid, bigint, text, text, bytea, bytea, bytea, bytea, bytea, bytea, integer),
  app.sso_sweep_ended(integer) TO shoutory_worker;

RESET ROLE;
