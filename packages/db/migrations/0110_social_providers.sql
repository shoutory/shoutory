-- The operator's Google and GitHub sign-in credentials live in the instance settings: the client ids as text, the
-- client secrets as sealed envelopes.
-- shoutory:accepted-lock the settings table holds a handful of rows; the lock is held for this migration only
ALTER TABLE app.instance_settings DROP CONSTRAINT instance_settings_key_check;
-- shoutory:accepted-lock same small table, same transaction
ALTER TABLE app.instance_settings ADD CONSTRAINT instance_settings_key_check CHECK (
  key = 'signup_enabled'
  OR (key IN ('social_google_client_id', 'social_github_client_id')
    AND jsonb_typeof(value) = 'string' AND char_length(value #>> '{}') BETWEEN 1 AND 512)
  OR (key IN ('social_google_client_secret', 'social_github_client_secret')
    AND jsonb_typeof(value) = 'object'
    AND value ?& ARRAY['formatVersion', 'keyId', 'iv', 'ciphertext', 'tag', 'wrapIv', 'wrapTag', 'wrappedDek',
      'generation']
    AND jsonb_typeof(value -> 'generation') = 'number'
    AND jsonb_typeof(value -> 'keyId') = 'string')) NOT VALID;
-- shoutory:accepted-lock VALIDATE scans the same small table, in the same transaction
ALTER TABLE app.instance_settings VALIDATE CONSTRAINT instance_settings_key_check;

GRANT DELETE ON app.instance_settings TO shoutory_definer;
CALL app.grant_purposes('instance_settings', 'SELECT', ARRAY['social_provider_set', 'social_providers_runtime',
  'sealed_key_ids', 'instance_settings_reseal_batch', 'instance_settings_reseal_write']);
CALL app.grant_purposes('instance_settings', 'INSERT', ARRAY['social_provider_set']);
CALL app.grant_purposes('instance_settings', 'SELECT', ARRAY['social_secret_generation']);
CALL app.grant_purposes('instance_settings', 'UPDATE', ARRAY['social_provider_set', 'social_secret_generation',
  'instance_settings_reseal_write']);
CALL app.grant_purposes('instance_settings', 'DELETE', ARRAY['social_provider_set']);
CALL app.grant_purposes('instance_admins', 'SELECT', ARRAY['social_provider_set', 'social_secret_generation']);

SET ROLE shoutory_definer;

-- A caller who is not an instance admin is refused (42501). An empty pair removes the provider; a pair saves it.
-- Only the key and whether it is configured reach the audit log, never a value.
CREATE FUNCTION app.social_provider_set(
  p_provider text, p_client_id text, p_secret jsonb, request_id text, ip_hmac bytea)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  id_key constant text := 'social_' || p_provider || '_client_id';
  secret_key constant text := 'social_' || p_provider || '_client_secret';
  saving constant boolean := p_client_id IS NOT NULL;
BEGIN
  PERFORM set_config('app.job_purpose', 'social_provider_set', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user'
     OR NOT EXISTS (SELECT 1 FROM app.instance_admins AS a WHERE a.user_id = caller) THEN
    RAISE EXCEPTION 'social_provider_set refuses this caller' USING ERRCODE = '42501';
  END IF;
  IF p_provider IS NULL OR p_provider NOT IN ('google', 'github') OR (p_client_id IS NULL) <> (p_secret IS NULL) THEN
    RAISE EXCEPTION 'social_provider_set refuses this provider or pair' USING ERRCODE = '22023';
  END IF;
  IF saving THEN
    INSERT INTO app.instance_settings (key, value, updated_by) VALUES
        (id_key, to_jsonb(p_client_id), caller), (secret_key, p_secret, caller)
      ON CONFLICT ON CONSTRAINT instance_settings_pkey
      DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = clock_timestamp();
  ELSE
    DELETE FROM app.instance_settings AS s WHERE s.key IN (id_key, secret_key);
  END IF;
  PERFORM app.audit_append(NULL, NULL, 'user', caller::text, 'instance.social_provider_set', 'instance_setting',
    k, social_provider_set.request_id, social_provider_set.ip_hmac,
    jsonb_build_object('key', k, 'configured', saving))
    FROM unnest(ARRAY[id_key, secret_key]) AS k;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN saving;
END
$$;

-- The generation a new sealed secret must carry, read under a row lock held until the save commits. A reseal that read
-- the old row then finds the generation moved and leaves the new secret alone.
CREATE FUNCTION app.social_secret_generation(p_provider text)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  found integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'social_secret_generation', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user'
     OR NOT EXISTS (SELECT 1 FROM app.instance_admins AS a WHERE a.user_id = caller) THEN
    RAISE EXCEPTION 'social_secret_generation refuses this caller' USING ERRCODE = '42501';
  END IF;
  IF p_provider IS NULL OR p_provider NOT IN ('google', 'github') THEN
    RAISE EXCEPTION 'social_secret_generation refuses this provider' USING ERRCODE = '22023';
  END IF;
  SELECT (s.value ->> 'generation')::integer INTO found FROM app.instance_settings AS s
    WHERE s.key = 'social_' || p_provider || '_client_secret' FOR UPDATE;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN coalesce(found, 0) + 1;
END
$$;

-- The one runtime reader: only a provider with both its id and its secret is returned.
CREATE FUNCTION app.social_providers_runtime()
RETURNS TABLE (provider text, client_id text, secret jsonb)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'social_providers_runtime', true);
  RETURN QUERY
    SELECT p.name, i.value #>> '{}', s.value
      FROM unnest(ARRAY['google', 'github']) AS p (name)
      JOIN app.instance_settings AS i ON i.key = 'social_' || p.name || '_client_id'
      JOIN app.instance_settings AS s ON s.key = 'social_' || p.name || '_client_secret'
      ORDER BY p.name;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- The sealed rows never leave through the admin read.
CREATE OR REPLACE FUNCTION app.instance_settings_read()
RETURNS TABLE (key text, value jsonb)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
BEGIN
  PERFORM set_config('app.job_purpose', 'instance_settings_read', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user'
     OR NOT EXISTS (SELECT 1 FROM app.instance_admins AS a WHERE a.user_id = caller) THEN
    RAISE EXCEPTION 'instance_settings_read refuses a caller who is not an instance admin' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY SELECT s.key, s.value FROM app.instance_settings AS s WHERE s.key !~ '_client_secret$' ORDER BY s.key;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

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
    SELECT t.value ->> 'keyId' FROM app.instance_settings AS t WHERE t.key ~ '_client_secret$';
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- The envelope's byte fields are base64 in the stored value; the reseal reads and writes them as bytes, as it does
-- for the other sealed tables, and the row id is the settings key.
CREATE FUNCTION app.instance_settings_reseal_batch(lim integer, active_key_id text, after_id text)
RETURNS TABLE (
  id text, generation integer, format_version integer, key_id text, iv bytea, ciphertext bytea, auth_tag bytea,
  wrap_iv bytea, wrap_tag bytea, wrapped_dek bytea)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF lim IS NULL OR lim NOT BETWEEN 1 AND 500 OR instance_settings_reseal_batch.active_key_id IS NULL THEN
    RAISE EXCEPTION 'instance_settings_reseal_batch refuses this limit or key id' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'instance_settings_reseal_batch', true);
  RETURN QUERY
    SELECT s.key, (s.value ->> 'generation')::integer, (s.value ->> 'formatVersion')::integer,
        s.value ->> 'keyId', decode(s.value ->> 'iv', 'base64'), decode(s.value ->> 'ciphertext', 'base64'),
        decode(s.value ->> 'tag', 'base64'), decode(s.value ->> 'wrapIv', 'base64'),
        decode(s.value ->> 'wrapTag', 'base64'), decode(s.value ->> 'wrappedDek', 'base64')
      FROM app.instance_settings AS s
      WHERE s.key ~ '_client_secret$' AND s.value ->> 'keyId' <> instance_settings_reseal_batch.active_key_id
        AND (after_id IS NULL OR s.key > after_id)
      ORDER BY s.key LIMIT lim;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- Compare-and-set on the generation: false means another writer replaced or resealed the secret first.
CREATE FUNCTION app.instance_settings_reseal_write(
  p_id text, p_generation integer, p_ciphertext bytea, p_iv bytea, p_auth_tag bytea, p_wrap_iv bytea,
  p_wrap_tag bytea, p_wrapped_dek bytea, p_key_id text, p_format_version integer)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  written integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'instance_settings_reseal_write', true);
  UPDATE app.instance_settings AS s SET value = jsonb_build_object(
      'formatVersion', p_format_version, 'keyId', p_key_id, 'iv', encode(p_iv, 'base64'),
      'ciphertext', encode(p_ciphertext, 'base64'), 'tag', encode(p_auth_tag, 'base64'),
      'wrapIv', encode(p_wrap_iv, 'base64'), 'wrapTag', encode(p_wrap_tag, 'base64'),
      'wrappedDek', encode(p_wrapped_dek, 'base64'), 'generation', p_generation + 1),
      updated_at = clock_timestamp()
    WHERE s.key = p_id AND s.key ~ '_client_secret$' AND (s.value ->> 'generation')::integer = p_generation;
  GET DIAGNOSTICS written = ROW_COUNT;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN written = 1;
END
$$;

REVOKE ALL ON FUNCTION app.social_provider_set(text, text, jsonb, text, bytea), app.social_providers_runtime(),
  app.social_secret_generation(text),
  app.instance_settings_reseal_batch(integer, text, text),
  app.instance_settings_reseal_write(text, integer, bytea, bytea, bytea, bytea, bytea, bytea, text, integer)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.social_provider_set(text, text, jsonb, text, bytea),
  app.social_secret_generation(text) TO shoutory_app;
GRANT EXECUTE ON FUNCTION app.social_providers_runtime() TO shoutory_auth;
GRANT EXECUTE ON FUNCTION app.instance_settings_reseal_batch(integer, text, text),
  app.instance_settings_reseal_write(text, integer, bytea, bytea, bytea, bytea, bytea, bytea, text, integer)
  TO shoutory_worker;
RESET ROLE;
