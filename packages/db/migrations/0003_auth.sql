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
  open_now := NOT EXISTS (SELECT 1 FROM app.instance_admins AS a)
    OR EXISTS (SELECT 1 FROM app.instance_settings AS s WHERE s.key = 'signup_enabled' AND s.value = 'true'::jsonb)
    OR EXISTS (SELECT 1 FROM app.invitations AS i WHERE i.email = lower(signup_gate.email)
      AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > clock_timestamp());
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
  open_now := NOT EXISTS (SELECT 1 FROM app.instance_admins AS a)
    OR EXISTS (SELECT 1 FROM app.instance_settings AS s WHERE s.key = 'signup_enabled' AND s.value = 'true'::jsonb);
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

CREATE POLICY digest_claim_select ON app.user_profiles FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'digest_claim'::text));

CREATE POLICY notice_create_select ON app.user_profiles FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'notice_create'::text));

CREATE POLICY notice_recipients_select ON app.user_profiles FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'notice_recipients'::text));

CREATE POLICY notification_fan_out_select ON app.user_profiles FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'notification_fan_out'::text));

CREATE POLICY password_recheck_set_all ON app.user_profiles TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'password_recheck_set'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'password_recheck_set'::text));

CREATE POLICY purge_expired_delete ON app.session_step_ups FOR DELETE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'purge_expired'::text));

CREATE POLICY purge_expired_select ON app.session_step_ups FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'purge_expired'::text));

ALTER TABLE app.session_step_ups ENABLE ROW LEVEL SECURITY;

CREATE POLICY sso_break_glass_used_select ON app.user_profiles FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'sso_break_glass_used'::text));

CREATE POLICY sso_domain_reverify_fail_select ON app.user_profiles FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'sso_domain_reverify_fail'::text));

CREATE POLICY step_up_read_select ON app.session_step_ups FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'step_up_read'::text));

CREATE POLICY step_up_record_insert ON app.session_step_ups FOR INSERT TO shoutory_definer WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'step_up_record'::text));

CREATE POLICY u_select ON app.session_step_ups FOR SELECT TO shoutory_app, shoutory_worker USING (((user_id = ( SELECT app.principal_id() AS principal_id)) AND (( SELECT app.principal_kind() AS principal_kind) = 'user'::text)));

CREATE POLICY u_select ON app.user_profiles FOR SELECT TO shoutory_app, shoutory_worker USING (((user_id = ( SELECT app.principal_id() AS principal_id)) AND (( SELECT app.principal_kind() AS principal_kind) = 'user'::text)));

CREATE POLICY user_avatar_set_insert ON app.user_profiles FOR INSERT TO shoutory_definer WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'user_avatar_set'::text));

CREATE POLICY user_avatar_set_select ON app.user_profiles FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'user_avatar_set'::text));

CREATE POLICY user_avatar_set_update ON app.user_profiles FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'user_avatar_set'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'user_avatar_set'::text));

CREATE POLICY user_locale_of_select ON app.user_profiles FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'user_locale_of'::text));

CREATE POLICY user_locale_set_insert ON app.user_profiles FOR INSERT TO shoutory_definer WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'user_locale_set'::text));

CREATE POLICY user_locale_set_select ON app.user_profiles FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'user_locale_set'::text));

CREATE POLICY user_locale_set_update ON app.user_profiles FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'user_locale_set'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'user_locale_set'::text));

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
