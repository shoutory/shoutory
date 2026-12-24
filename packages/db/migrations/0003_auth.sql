-- shoutory:baseline
-- sign-in, sessions, second factor and user profiles

SET LOCAL check_function_bodies = false;

SET ROLE shoutory_definer;
CREATE FUNCTION app.password_recheck_set(user_id uuid, due timestamp with time zone) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'password_recheck_set', true);
  INSERT INTO app.user_profiles (user_id, password_recheck_at)
    VALUES (password_recheck_set.user_id, password_recheck_set.due)
    ON CONFLICT ON CONSTRAINT user_profiles_pkey DO UPDATE SET password_recheck_at = EXCLUDED.password_recheck_at;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.password_recheck_set(user_id uuid, due timestamp with time zone) OWNER TO shoutory_definer;

CREATE FUNCTION app.signup_gate(email text) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  open_now boolean;
BEGIN
  PERFORM set_config('app.job_purpose', 'signup_gate', true);
  open_now := EXISTS (SELECT 1 FROM app.instance_admins AS a)
    AND (EXISTS (SELECT 1 FROM app.instance_settings AS s WHERE s.key = 'signup_enabled' AND s.value = 'true'::jsonb)
      OR EXISTS (SELECT 1 FROM app.invitations AS i WHERE i.email = lower(signup_gate.email)
        AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > clock_timestamp()
        AND NOT app.user_suspended(i.invited_by))
      OR EXISTS (SELECT 1 FROM app.organization_invitations AS i WHERE i.email = lower(signup_gate.email)
        AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > clock_timestamp()
        AND NOT app.user_suspended(i.invited_by)));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN open_now;
END
$$;

ALTER FUNCTION app.signup_gate(email text) OWNER TO shoutory_definer;

CREATE FUNCTION app.signup_open() RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  open_now boolean;
BEGIN
  PERFORM set_config('app.job_purpose', 'signup_open', true);
  open_now := EXISTS (SELECT 1 FROM app.instance_admins AS a)
    AND EXISTS (SELECT 1 FROM app.instance_settings AS s WHERE s.key = 'signup_enabled' AND s.value = 'true'::jsonb);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN open_now;
END
$$;

ALTER FUNCTION app.signup_open() OWNER TO shoutory_definer;

CREATE FUNCTION app.step_up_read(session_id uuid, user_id uuid) RETURNS TABLE(method text, at timestamp with time zone)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'step_up_read', true);
  RETURN QUERY
    SELECT s.method, s.at FROM app.session_step_ups AS s
    WHERE s.session_id = step_up_read.session_id AND s.user_id = step_up_read.user_id AND s.at > clock_timestamp() - interval '10 minutes'
    ORDER BY s.at DESC LIMIT 1;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.step_up_read(session_id uuid, user_id uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.step_up_record(session_id uuid, user_id uuid, method text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'step_up_record', true);
  INSERT INTO app.session_step_ups (session_id, user_id, method)
    VALUES (step_up_record.session_id, step_up_record.user_id, step_up_record.method);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.step_up_record(session_id uuid, user_id uuid, method text) OWNER TO shoutory_definer;

CREATE FUNCTION app.user_avatar_set(at timestamp with time zone) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
BEGIN
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'user_avatar_set: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'user_avatar_set', true);
  INSERT INTO app.user_profiles (user_id, avatar_at) VALUES (caller, user_avatar_set.at)
    ON CONFLICT ON CONSTRAINT user_profiles_pkey DO UPDATE SET avatar_at = EXCLUDED.avatar_at;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.user_avatar_set(at timestamp with time zone) OWNER TO shoutory_definer;

CREATE FUNCTION app.user_locale_of(p_user_id uuid) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  found text;
BEGIN
  PERFORM set_config('app.job_purpose', 'user_locale_of', true);
  SELECT p.locale INTO found FROM app.user_profiles AS p WHERE p.user_id = p_user_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN coalesce(found, 'en');
END
$$;

ALTER FUNCTION app.user_locale_of(p_user_id uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.user_locale_set(p_user_id uuid, p_locale text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF p_locale IS NULL OR p_locale NOT IN ('en', 'ar') THEN
    RAISE EXCEPTION 'user_locale_set: the language is en or ar' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'user_locale_set', true);
  INSERT INTO app.user_profiles (user_id, locale) VALUES (p_user_id, p_locale)
    ON CONFLICT ON CONSTRAINT user_profiles_pkey DO UPDATE SET locale = EXCLUDED.locale;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.user_locale_set(p_user_id uuid, p_locale text) OWNER TO shoutory_definer;

CREATE FUNCTION app.user_sign_in_note(p_user uuid) RETURNS void
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
  UPDATE auth."user" AS u SET last_sign_in_at = clock_timestamp() WHERE u.id = p_user
$$;

ALTER FUNCTION app.user_sign_in_note(p_user uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.user_suspended(p_user uuid) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
  SELECT coalesce((SELECT u.suspended_at IS NOT NULL FROM auth."user" AS u WHERE u.id = p_user), false)
$$;

ALTER FUNCTION app.user_suspended(p_user uuid) OWNER TO shoutory_definer;

RESET ROLE;
CREATE TABLE app.session_step_ups (
    session_id uuid NOT NULL,
    user_id uuid NOT NULL,
    method text NOT NULL,
    at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT session_step_ups_method_check CHECK ((method = ANY (ARRAY['password'::text, 'totp'::text, 'backup_code'::text])))
);

ALTER TABLE ONLY app.session_step_ups FORCE ROW LEVEL SECURITY;

ALTER TABLE app.session_step_ups OWNER TO shoutory_owner;

CREATE TABLE app.user_profiles (
    user_id uuid NOT NULL,
    last_workspace_id uuid,
    password_recheck_at timestamp with time zone,
    avatar_at timestamp with time zone,
    locale text,
    CONSTRAINT user_profiles_locale_check CHECK ((locale = ANY (ARRAY['en'::text, 'ar'::text])))
);

ALTER TABLE ONLY app.user_profiles FORCE ROW LEVEL SECURITY;

ALTER TABLE app.user_profiles OWNER TO shoutory_owner;

CREATE TABLE auth.account (
    id uuid DEFAULT uuidv7() NOT NULL,
    account_id text NOT NULL,
    provider_id text NOT NULL,
    user_id uuid NOT NULL,
    access_token text,
    refresh_token text,
    id_token text,
    access_token_expires_at timestamp with time zone,
    refresh_token_expires_at timestamp with time zone,
    scope text,
    password text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE auth.account OWNER TO shoutory_owner;

CREATE TABLE auth.session (
    id uuid DEFAULT uuidv7() NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    token text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    ip_hmac text,
    user_agent text,
    user_id uuid NOT NULL
);

ALTER TABLE auth.session OWNER TO shoutory_owner;

CREATE TABLE auth.two_factor (
    id uuid DEFAULT uuidv7() NOT NULL,
    secret text NOT NULL,
    backup_codes text NOT NULL,
    user_id uuid NOT NULL,
    verified boolean,
    failed_verification_count integer DEFAULT 0,
    locked_until timestamp with time zone
);

ALTER TABLE auth.two_factor OWNER TO shoutory_owner;

CREATE TABLE auth."user" (
    id uuid DEFAULT uuidv7() NOT NULL,
    name text NOT NULL,
    email text NOT NULL,
    email_verified boolean DEFAULT false NOT NULL,
    image text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    two_factor_enabled boolean DEFAULT false,
    suspended_at timestamp with time zone,
    last_sign_in_at timestamp with time zone,
    known_browser_epoch integer DEFAULT 0 NOT NULL,
    CONSTRAINT user_email_check CHECK ((email = lower(email)))
);

ALTER TABLE auth."user" OWNER TO shoutory_owner;

CREATE TABLE auth.verification (
    id uuid DEFAULT uuidv7() NOT NULL,
    identifier text NOT NULL,
    value text NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE auth.verification OWNER TO shoutory_owner;

CREATE TABLE auth.oauth_client (
    id uuid DEFAULT uuidv7() NOT NULL,
    client_id text NOT NULL,
    client_secret text,
    client_discovery_id text,
    disabled boolean DEFAULT false,
    skip_consent boolean,
    enable_end_session boolean,
    subject_type text,
    scopes text[],
    client_credentials_scopes text[],
    user_id uuid,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    name text,
    uri text,
    icon text,
    contacts text[],
    tos text,
    policy text,
    software_id text,
    software_version text,
    software_statement text,
    redirect_uris text[] NOT NULL,
    post_logout_redirect_uris text[],
    backchannel_logout_uri text,
    backchannel_logout_session_required boolean,
    token_endpoint_auth_method text,
    application_type text,
    jwks text,
    jwks_uri text,
    grant_types text[],
    response_types text[],
    require_pkce boolean,
    dpop_bound_access_tokens boolean DEFAULT false,
    reference_id text,
    metadata jsonb,
    registration_kind text DEFAULT 'dcr' NOT NULL,
    CONSTRAINT oauth_client_registration_kind_check CHECK (registration_kind IN ('cimd', 'dcr', 'k08', 'manual'))
);

ALTER TABLE auth.oauth_client OWNER TO shoutory_owner;

CREATE TABLE auth.oauth_resource (
    id uuid DEFAULT uuidv7() NOT NULL,
    identifier text NOT NULL,
    name text NOT NULL,
    access_token_ttl integer,
    refresh_token_ttl integer,
    signing_algorithm text,
    signing_key_id text,
    allowed_scopes text[],
    custom_claims jsonb,
    dpop_bound_access_tokens_required boolean DEFAULT false,
    disabled boolean DEFAULT false,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    policy_version integer DEFAULT 1,
    metadata jsonb
);

ALTER TABLE auth.oauth_resource OWNER TO shoutory_owner;

CREATE TABLE auth.oauth_client_resource (
    id uuid DEFAULT uuidv7() NOT NULL,
    client_id text NOT NULL,
    resource_id text NOT NULL,
    metadata jsonb,
    created_at timestamp with time zone DEFAULT now()
);

ALTER TABLE auth.oauth_client_resource OWNER TO shoutory_owner;

CREATE TABLE auth.oauth_refresh_token (
    id uuid DEFAULT uuidv7() NOT NULL,
    token text NOT NULL,
    client_id text NOT NULL,
    session_id uuid,
    user_id uuid NOT NULL,
    reference_id text,
    authorization_code_id text,
    resources text[],
    requested_user_info_claims text[],
    expires_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now(),
    revoked timestamp with time zone,
    rotated_at timestamp with time zone,
    rotation_replay_response text,
    rotation_replay_expires_at timestamp with time zone,
    auth_time timestamp with time zone,
    confirmation jsonb,
    scopes text[] NOT NULL
);

ALTER TABLE auth.oauth_refresh_token OWNER TO shoutory_owner;

CREATE TABLE auth.oauth_access_token (
    id uuid DEFAULT uuidv7() NOT NULL,
    token text,
    client_id text NOT NULL,
    session_id uuid,
    user_id uuid,
    reference_id text,
    authorization_code_id text,
    resources text[],
    requested_user_info_claims text[],
    refresh_id uuid,
    expires_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now(),
    revoked timestamp with time zone,
    confirmation jsonb,
    scopes text[] NOT NULL
);

ALTER TABLE auth.oauth_access_token OWNER TO shoutory_owner;

CREATE TABLE auth.oauth_consent (
    id uuid DEFAULT uuidv7() NOT NULL,
    client_id text NOT NULL,
    user_id uuid,
    reference_id text,
    resources text[],
    requested_user_info_claims text[],
    scopes text[] NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now()
);

ALTER TABLE auth.oauth_consent OWNER TO shoutory_owner;

ALTER TABLE ONLY app.user_profiles
    ADD CONSTRAINT user_profiles_pkey PRIMARY KEY (user_id);

ALTER TABLE ONLY auth.account
    ADD CONSTRAINT account_pkey PRIMARY KEY (id);

ALTER TABLE ONLY auth.session
    ADD CONSTRAINT session_pkey PRIMARY KEY (id);

ALTER TABLE ONLY auth.session
    ADD CONSTRAINT session_token_key UNIQUE (token);

ALTER TABLE ONLY auth.two_factor
    ADD CONSTRAINT two_factor_pkey PRIMARY KEY (id);

ALTER TABLE ONLY auth."user"
    ADD CONSTRAINT user_email_key UNIQUE (email);

ALTER TABLE ONLY auth."user"
    ADD CONSTRAINT user_pkey PRIMARY KEY (id);

ALTER TABLE ONLY auth.verification
    ADD CONSTRAINT verification_pkey PRIMARY KEY (id);

CREATE UNIQUE INDEX account_provider_account_key ON auth.account USING btree (provider_id, account_id);

ALTER TABLE ONLY auth.oauth_client
    ADD CONSTRAINT oauth_client_pkey PRIMARY KEY (id);

ALTER TABLE ONLY auth.oauth_client
    ADD CONSTRAINT oauth_client_client_id_key UNIQUE (client_id);

ALTER TABLE ONLY auth.oauth_resource
    ADD CONSTRAINT oauth_resource_pkey PRIMARY KEY (id);

ALTER TABLE ONLY auth.oauth_resource
    ADD CONSTRAINT oauth_resource_identifier_key UNIQUE (identifier);

ALTER TABLE ONLY auth.oauth_client_resource
    ADD CONSTRAINT oauth_client_resource_pkey PRIMARY KEY (id);

ALTER TABLE ONLY auth.oauth_client_resource
    ADD CONSTRAINT oauth_client_resource_pair_key UNIQUE (client_id, resource_id);

ALTER TABLE ONLY auth.oauth_refresh_token
    ADD CONSTRAINT oauth_refresh_token_pkey PRIMARY KEY (id);

ALTER TABLE ONLY auth.oauth_refresh_token
    ADD CONSTRAINT oauth_refresh_token_token_key UNIQUE (token);

ALTER TABLE ONLY auth.oauth_access_token
    ADD CONSTRAINT oauth_access_token_pkey PRIMARY KEY (id);

ALTER TABLE ONLY auth.oauth_access_token
    ADD CONSTRAINT oauth_access_token_token_key UNIQUE (token);

ALTER TABLE ONLY auth.oauth_consent
    ADD CONSTRAINT oauth_consent_pkey PRIMARY KEY (id);

ALTER TABLE ONLY auth.oauth_consent
    ADD CONSTRAINT oauth_consent_client_user_key UNIQUE NULLS NOT DISTINCT (client_id, user_id, reference_id);

-- A device grant's pending request (RFC 8628). The device code is kept only as its HMAC under the pepper; the
-- requester's address is kept in clear so the person can be shown it, and leaves with the row.
CREATE TABLE auth.device_code (
    id uuid DEFAULT uuidv7() NOT NULL,
    device_code text NOT NULL,
    user_code text NOT NULL,
    user_id uuid,
    expires_at timestamp with time zone NOT NULL,
    status text NOT NULL,
    last_polled_at timestamp with time zone,
    polling_interval integer,
    client_id text,
    scope text,
    oauth_client_id text,
    resources text[],
    request_address text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT device_code_pkey PRIMARY KEY (id),
    CONSTRAINT device_code_device_code_key UNIQUE (device_code),
    CONSTRAINT device_code_user_code_key UNIQUE (user_code),
    CONSTRAINT device_code_user_fkey FOREIGN KEY (user_id) REFERENCES auth."user"(id) ON DELETE CASCADE
);

ALTER TABLE auth.device_code OWNER TO shoutory_owner;

ALTER TABLE ONLY app.session_step_ups
    ADD CONSTRAINT session_step_ups_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth."user"(id) ON DELETE CASCADE;

ALTER TABLE ONLY app.user_profiles
    ADD CONSTRAINT user_profiles_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth."user"(id) ON DELETE CASCADE;

ALTER TABLE ONLY auth.account
    ADD CONSTRAINT account_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth."user"(id) ON DELETE CASCADE;

ALTER TABLE ONLY auth.session
    ADD CONSTRAINT session_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth."user"(id) ON DELETE CASCADE;

ALTER TABLE ONLY auth.two_factor
    ADD CONSTRAINT two_factor_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth."user"(id) ON DELETE CASCADE;

ALTER TABLE ONLY auth.oauth_client
    ADD CONSTRAINT oauth_client_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth."user"(id) ON DELETE SET NULL;

ALTER TABLE ONLY auth.oauth_client_resource
    ADD CONSTRAINT oauth_client_resource_client_fkey FOREIGN KEY (client_id) REFERENCES auth.oauth_client(client_id) ON DELETE CASCADE;

ALTER TABLE ONLY auth.oauth_client_resource
    ADD CONSTRAINT oauth_client_resource_resource_fkey FOREIGN KEY (resource_id) REFERENCES auth.oauth_resource(identifier) ON DELETE CASCADE;

ALTER TABLE ONLY auth.oauth_refresh_token
    ADD CONSTRAINT oauth_refresh_token_client_fkey FOREIGN KEY (client_id) REFERENCES auth.oauth_client(client_id) ON DELETE CASCADE;

ALTER TABLE ONLY auth.oauth_refresh_token
    ADD CONSTRAINT oauth_refresh_token_session_fkey FOREIGN KEY (session_id) REFERENCES auth.session(id) ON DELETE SET NULL;

ALTER TABLE ONLY auth.oauth_refresh_token
    ADD CONSTRAINT oauth_refresh_token_user_fkey FOREIGN KEY (user_id) REFERENCES auth."user"(id) ON DELETE CASCADE;

ALTER TABLE ONLY auth.oauth_access_token
    ADD CONSTRAINT oauth_access_token_client_fkey FOREIGN KEY (client_id) REFERENCES auth.oauth_client(client_id) ON DELETE CASCADE;

ALTER TABLE ONLY auth.oauth_access_token
    ADD CONSTRAINT oauth_access_token_session_fkey FOREIGN KEY (session_id) REFERENCES auth.session(id) ON DELETE SET NULL;

ALTER TABLE ONLY auth.oauth_access_token
    ADD CONSTRAINT oauth_access_token_user_fkey FOREIGN KEY (user_id) REFERENCES auth."user"(id) ON DELETE CASCADE;

ALTER TABLE ONLY auth.oauth_access_token
    ADD CONSTRAINT oauth_access_token_refresh_fkey FOREIGN KEY (refresh_id) REFERENCES auth.oauth_refresh_token(id) ON DELETE CASCADE;

ALTER TABLE ONLY auth.oauth_consent
    ADD CONSTRAINT oauth_consent_client_fkey FOREIGN KEY (client_id) REFERENCES auth.oauth_client(client_id) ON DELETE CASCADE;

ALTER TABLE ONLY auth.oauth_consent
    ADD CONSTRAINT oauth_consent_user_fkey FOREIGN KEY (user_id) REFERENCES auth."user"(id) ON DELETE CASCADE;

ALTER TABLE app.session_step_ups ENABLE ROW LEVEL SECURITY;

CREATE POLICY u_select ON app.session_step_ups FOR SELECT TO shoutory_app, shoutory_worker USING (((user_id = ( SELECT app.principal_id() AS principal_id)) AND (( SELECT app.principal_kind() AS principal_kind) = 'user'::text)));

CREATE POLICY u_select ON app.user_profiles FOR SELECT TO shoutory_app, shoutory_worker USING (((user_id = ( SELECT app.principal_id() AS principal_id)) AND (( SELECT app.principal_kind() AS principal_kind) = 'user'::text)));

ALTER TABLE app.user_profiles ENABLE ROW LEVEL SECURITY;

SET ROLE shoutory_definer;
REVOKE ALL ON FUNCTION app.password_recheck_set(user_id uuid, due timestamp with time zone) FROM PUBLIC;
GRANT ALL ON FUNCTION app.password_recheck_set(user_id uuid, due timestamp with time zone) TO shoutory_auth;

REVOKE ALL ON FUNCTION app.signup_gate(email text) FROM PUBLIC;
GRANT ALL ON FUNCTION app.signup_gate(email text) TO shoutory_auth;

REVOKE ALL ON FUNCTION app.signup_open() FROM PUBLIC;
GRANT ALL ON FUNCTION app.signup_open() TO shoutory_auth;
GRANT ALL ON FUNCTION app.signup_open() TO shoutory_app;

REVOKE ALL ON FUNCTION app.step_up_read(session_id uuid, user_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.step_up_read(session_id uuid, user_id uuid) TO shoutory_auth;
GRANT ALL ON FUNCTION app.step_up_read(session_id uuid, user_id uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.step_up_record(session_id uuid, user_id uuid, method text) FROM PUBLIC;
GRANT ALL ON FUNCTION app.step_up_record(session_id uuid, user_id uuid, method text) TO shoutory_auth;

REVOKE ALL ON FUNCTION app.user_avatar_set(at timestamp with time zone) FROM PUBLIC;
GRANT ALL ON FUNCTION app.user_avatar_set(at timestamp with time zone) TO shoutory_app;

REVOKE ALL ON FUNCTION app.user_locale_of(p_user_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.user_locale_of(p_user_id uuid) TO shoutory_auth;

REVOKE ALL ON FUNCTION app.user_locale_set(p_user_id uuid, p_locale text) FROM PUBLIC;
GRANT ALL ON FUNCTION app.user_locale_set(p_user_id uuid, p_locale text) TO shoutory_auth;

REVOKE ALL ON FUNCTION app.user_sign_in_note(p_user uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.user_sign_in_note(p_user uuid) TO shoutory_auth;

REVOKE ALL ON FUNCTION app.user_suspended(p_user uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.user_suspended(p_user uuid) TO shoutory_auth;

RESET ROLE;
GRANT SELECT,INSERT,DELETE ON TABLE app.session_step_ups TO shoutory_definer;
GRANT SELECT ON TABLE app.session_step_ups TO shoutory_app;
GRANT SELECT ON TABLE app.session_step_ups TO shoutory_worker;

GRANT SELECT,INSERT,UPDATE ON TABLE app.user_profiles TO shoutory_definer;
GRANT SELECT ON TABLE app.user_profiles TO shoutory_app;
GRANT SELECT ON TABLE app.user_profiles TO shoutory_worker;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE auth.account TO shoutory_auth;

GRANT SELECT(provider_id) ON TABLE auth.account TO shoutory_definer;

GRANT SELECT(user_id) ON TABLE auth.account TO shoutory_definer;

GRANT SELECT(password) ON TABLE auth.account TO shoutory_definer;
-- A recovery link writes the password of the account it names, in the transaction that spends it.
GRANT UPDATE(password, updated_at), INSERT(account_id, provider_id, user_id, password) ON TABLE auth.account TO shoutory_definer;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE auth.session TO shoutory_auth;
GRANT DELETE ON TABLE auth.session TO shoutory_definer;

GRANT SELECT(id) ON TABLE auth.session TO shoutory_definer;

GRANT SELECT(expires_at) ON TABLE auth.session TO shoutory_definer;

GRANT SELECT(created_at) ON TABLE auth.session TO shoutory_definer;

GRANT SELECT(user_agent) ON TABLE auth.session TO shoutory_definer;

GRANT SELECT(user_id) ON TABLE auth.session TO shoutory_definer;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE auth.two_factor TO shoutory_auth;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE auth."user" TO shoutory_auth;
GRANT DELETE ON TABLE auth."user" TO shoutory_definer;

GRANT SELECT(id) ON TABLE auth."user" TO shoutory_definer;

GRANT SELECT(name) ON TABLE auth."user" TO shoutory_definer;

GRANT SELECT(email) ON TABLE auth."user" TO shoutory_definer;

GRANT SELECT(email_verified) ON TABLE auth."user" TO shoutory_definer;

GRANT SELECT(image) ON TABLE auth."user" TO shoutory_definer;

GRANT SELECT(created_at) ON TABLE auth."user" TO shoutory_definer;

GRANT SELECT(two_factor_enabled) ON TABLE auth."user" TO shoutory_definer;

GRANT SELECT(suspended_at),UPDATE(suspended_at) ON TABLE auth."user" TO shoutory_definer;

GRANT SELECT(last_sign_in_at),UPDATE(last_sign_in_at) ON TABLE auth."user" TO shoutory_definer;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE auth.verification TO shoutory_auth;
GRANT DELETE ON TABLE auth.verification TO shoutory_definer;

GRANT SELECT(id) ON TABLE auth.verification TO shoutory_definer;

GRANT SELECT(expires_at) ON TABLE auth.verification TO shoutory_definer;

-- The confirmed change of a sign-in address reads its pending row, moves the address and ends the other sessions.
GRANT SELECT(identifier, value) ON TABLE auth.verification TO shoutory_definer;
GRANT UPDATE(email, email_verified, updated_at) ON TABLE auth."user" TO shoutory_definer;
GRANT SELECT(known_browser_epoch), UPDATE(known_browser_epoch) ON TABLE auth."user" TO shoutory_definer;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE auth.oauth_client TO shoutory_auth;
GRANT SELECT(id, client_id, scopes, disabled, name, uri, icon, registration_kind, created_at, reference_id, redirect_uris, application_type) ON TABLE auth.oauth_client TO shoutory_definer;
GRANT UPDATE(name, reference_id, registration_kind, updated_at) ON TABLE auth.oauth_client TO shoutory_definer;
GRANT DELETE ON TABLE auth.oauth_client TO shoutory_definer;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE auth.oauth_resource TO shoutory_auth;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE auth.oauth_client_resource TO shoutory_auth;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE auth.oauth_refresh_token TO shoutory_auth;
GRANT SELECT(id, client_id, user_id, revoked, expires_at),UPDATE(revoked) ON TABLE auth.oauth_refresh_token TO shoutory_definer;
GRANT DELETE ON TABLE auth.oauth_refresh_token TO shoutory_definer;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE auth.oauth_access_token TO shoutory_auth;
GRANT SELECT(id, token, client_id, user_id, resources, scopes, expires_at, revoked),UPDATE(revoked) ON TABLE auth.oauth_access_token TO shoutory_definer;
GRANT DELETE ON TABLE auth.oauth_access_token TO shoutory_definer;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE auth.oauth_consent TO shoutory_auth;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE auth.device_code TO shoutory_auth;
GRANT SELECT(id, expires_at),DELETE ON TABLE auth.device_code TO shoutory_definer;

-- Every write of a password, by whichever path, forgets the browsers known before it and drops a pending change of
-- the sign-in address, in the transaction that wrote it.
CREATE FUNCTION app.account_password_written() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  UPDATE auth."user" AS u SET known_browser_epoch = u.known_browser_epoch + 1 WHERE u.id = NEW.user_id;
  DELETE FROM auth.verification AS v WHERE v.identifier = 'email-change:' || NEW.user_id::text;
  RETURN NULL;
END
$$;

REVOKE ALL ON FUNCTION app.account_password_written() FROM PUBLIC;

CREATE TRIGGER account_password_set AFTER INSERT ON auth.account
    FOR EACH ROW WHEN (NEW.password IS NOT NULL) EXECUTE FUNCTION app.account_password_written();
CREATE TRIGGER account_password_changed AFTER UPDATE OF password ON auth.account
    FOR EACH ROW WHEN (NEW.password IS DISTINCT FROM OLD.password) EXECUTE FUNCTION app.account_password_written();
