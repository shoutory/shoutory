-- The operator's way back for a person whose second factor no longer opens, such as after a changed secret.
SET LOCAL check_function_bodies = false;

SET ROLE shoutory_definer;

-- It acts about a person, not as them, so it writes its own audit row and the trigger leaves the change to it.
CREATE FUNCTION app.second_factor_end(p_email text, p_request_id text) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  person uuid;
  held boolean;
BEGIN
  SELECT u.id, u.two_factor_enabled INTO person, held FROM auth."user" AS u
    WHERE u.email = p_email FOR NO KEY UPDATE;
  IF person IS NULL THEN RETURN 'unknown'; END IF;
  IF held IS NOT TRUE THEN RETURN 'none'; END IF;
  DELETE FROM auth.two_factor AS f WHERE f.user_id = person;
  -- The trigger runs here, not at commit, so that it sees whose change this is.
  PERFORM set_config('app.job_purpose', 'second_factor_end', true);
  SET CONSTRAINTS auth.user_factor_audited IMMEDIATE;
  UPDATE auth."user" AS u SET two_factor_enabled = false, updated_at = now() WHERE u.id = person;
  SET CONSTRAINTS auth.user_factor_audited DEFERRED;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  DELETE FROM auth.session AS s WHERE s.user_id = person;
  -- A sign-in waiting for its code, and a browser trusted to skip it, both name the person here.
  DELETE FROM auth.verification AS v WHERE v.value = person::text;
  PERFORM app.audit_append(NULL, NULL, 'system', 'cli', 'auth.factor_change', 'user', person::text,
    p_request_id, NULL, '{}'::jsonb);
  RETURN 'ok';
END
$$;

REVOKE ALL ON FUNCTION app.second_factor_end(p_email text, p_request_id text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.second_factor_end(p_email text, p_request_id text) TO shoutory_auth;

CREATE OR REPLACE FUNCTION app.auth_way_changed() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  -- A restore takes ways in away itself, and its own row says so.
  IF app.principal_kind() IS NOT DISTINCT FROM 'job' AND app.job_purpose() IS NOT DISTINCT FROM 'restore' THEN
    RETURN NULL;
  END IF;
  -- So does the operator's command.
  IF TG_ARGV[0] = 'factor' AND app.job_purpose() IS NOT DISTINCT FROM 'second_factor_end' THEN
    RETURN NULL;
  END IF;
  -- A password link still unused would set the password once more.
  IF TG_ARGV[0] = 'password' THEN
    PERFORM set_config('app.job_purpose', 'password_written', true);
    DELETE FROM app.admin_links AS l WHERE l.user_id = (to_jsonb(NEW) ->> 'user_id')::uuid AND l.kind = 'password';
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  END IF;
  PERFORM app.audit_insert_instance(
    CASE TG_ARGV[0]
      WHEN 'password' THEN 'auth.password_change'
      WHEN 'factor' THEN 'auth.factor_change'
      ELSE 'auth.recovery_codes_change'
    END,
    'user', coalesce(to_jsonb(NEW) ->> 'user_id', to_jsonb(NEW) ->> 'id'), NULL, NULL, '{}'::jsonb);
  RETURN NULL;
END
$$;

RESET ROLE;
