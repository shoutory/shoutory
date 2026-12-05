-- The language of a person's mail, read by the auth role for the mail a change of their sign-in factors sends. A person who
-- has none gets English. The auth role already writes the column; this is the one read.
CALL app.grant_purposes('user_profiles', 'SELECT', ARRAY['user_locale_of']);

SET ROLE shoutory_definer;

CREATE FUNCTION app.user_locale_of(p_user_id uuid)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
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

REVOKE ALL ON FUNCTION app.user_locale_of(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.user_locale_of(uuid) TO shoutory_auth;

RESET ROLE;
