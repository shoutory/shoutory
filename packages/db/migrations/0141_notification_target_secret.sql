-- The sealed secret of a chat target: the key list of the reseal reads it, the reseal re-wraps it under the active key,
-- and the one definer that hands it out in memory is the open. The open serves the test route (an Admin or Owner) and
-- the delivery job (a job scoped to the workspace), the way the shortener's key is opened; it is never sent on.
SET ROLE shoutory_definer;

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
    SELECT t.value ->> 'keyId' FROM app.instance_settings AS t WHERE t.key ~ '_client_secret$';
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

CREATE FUNCTION app.notification_target_open(workspace_id uuid, target_id uuid)
RETURNS TABLE (
  id uuid, kind text, generation integer, secret_format_version integer, secret_key_id text, secret_iv bytea,
  secret_ciphertext bytea, secret_auth_tag bytea, secret_wrap_iv bytea, secret_wrap_tag bytea,
  secret_wrapped_dek bytea, salt bytea)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'notification_target_open', true);
  PERFORM app.credential_caller(notification_target_open.workspace_id);
  RETURN QUERY
    SELECT t.id, t.kind, t.generation, t.secret_format_version, t.secret_key_id, t.secret_iv, t.secret_ciphertext,
        t.secret_auth_tag, t.secret_wrap_iv, t.secret_wrap_tag, t.secret_wrapped_dek, s.salt
      FROM app.notification_targets AS t
      LEFT JOIN app.workspace_key_salts AS s ON s.workspace_id = t.workspace_id
      WHERE t.workspace_id = notification_target_open.workspace_id AND t.id = notification_target_open.target_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

CREATE FUNCTION app.notification_targets_reseal_batch(lim integer, active_key_id text, after_id uuid)
RETURNS TABLE (
  id uuid, workspace_id uuid, generation integer, secret_format_version integer, secret_key_id text, secret_iv bytea,
  secret_ciphertext bytea, secret_auth_tag bytea, secret_wrap_iv bytea, secret_wrap_tag bytea,
  secret_wrapped_dek bytea, salt bytea)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF lim IS NULL OR lim NOT BETWEEN 1 AND 500 OR notification_targets_reseal_batch.active_key_id IS NULL THEN
    RAISE EXCEPTION 'notification_targets_reseal_batch refuses this limit or key id' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'notification_targets_reseal_batch', true);
  RETURN QUERY
    SELECT t.id, t.workspace_id, t.generation, t.secret_format_version, t.secret_key_id, t.secret_iv,
        t.secret_ciphertext, t.secret_auth_tag, t.secret_wrap_iv, t.secret_wrap_tag, t.secret_wrapped_dek, s.salt
      FROM app.notification_targets AS t
      LEFT JOIN app.workspace_key_salts AS s ON s.workspace_id = t.workspace_id
      WHERE t.secret_key_id <> notification_targets_reseal_batch.active_key_id AND (after_id IS NULL OR t.id > after_id)
      ORDER BY t.id LIMIT lim;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- A row whose generation moved since the batch read it is left alone: a rotation sealed a new secret under the new
-- generation, and the old bytes must not overwrite it.
CREATE FUNCTION app.notification_targets_reseal_write(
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
  PERFORM set_config('app.job_purpose', 'notification_targets_reseal_write', true);
  SELECT t.generation INTO stored FROM app.notification_targets AS t WHERE t.id = p_id FOR UPDATE;
  IF NOT FOUND OR stored <> p_generation THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN 'busy';
  END IF;
  UPDATE app.notification_targets AS t SET secret_ciphertext = p_ciphertext, secret_iv = p_iv,
      secret_auth_tag = p_auth_tag, secret_wrap_iv = p_wrap_iv, secret_wrap_tag = p_wrap_tag,
      secret_wrapped_dek = p_wrapped_dek, secret_key_id = p_key_id, secret_format_version = p_format_version,
      generation = p_generation + 1
    WHERE t.id = p_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN 'resealed';
END
$$;

REVOKE ALL ON FUNCTION app.notification_target_open(uuid, uuid),
  app.notification_targets_reseal_batch(integer, text, uuid),
  app.notification_targets_reseal_write(uuid, integer, bytea, bytea, bytea, bytea, bytea, bytea, text, integer)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.notification_target_open(uuid, uuid) TO shoutory_app, shoutory_worker;
GRANT EXECUTE ON FUNCTION app.notification_targets_reseal_batch(integer, text, uuid),
  app.notification_targets_reseal_write(uuid, integer, bytea, bytea, bytea, bytea, bytea, bytea, text, integer)
  TO shoutory_worker;
RESET ROLE;
