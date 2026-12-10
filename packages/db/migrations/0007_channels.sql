-- shoutory:baseline
-- channels, credentials, connect flows, bot claims and provider apps

SET LOCAL check_function_bodies = false;

SET ROLE shoutory_definer;
CREATE FUNCTION app.bot_claim(p_bot_digest bytea, p_workspace_id uuid) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  held uuid;
  mine boolean;
BEGIN
  PERFORM set_config('app.job_purpose', 'bot_claim', true);
  -- A release may delete the row between the insert and the read, so a missing row is a reason to try again.
  LOOP
    INSERT INTO app.bot_claims (bot_digest, workspace_id) VALUES (p_bot_digest, p_workspace_id)
      ON CONFLICT (bot_digest) DO NOTHING;
    SELECT b.workspace_id INTO held FROM app.bot_claims AS b WHERE b.bot_digest = p_bot_digest FOR UPDATE;
    EXIT WHEN FOUND;
  END LOOP;
  IF held = p_workspace_id THEN
    mine := true;
  ELSIF NOT app.bot_claim_live(p_bot_digest) THEN
    UPDATE app.bot_claims AS b SET workspace_id = p_workspace_id, update_offset = 0
      WHERE b.bot_digest = p_bot_digest;
    mine := true;
  ELSE
    mine := false;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN mine;
END
$$;

ALTER FUNCTION app.bot_claim(p_bot_digest bytea, p_workspace_id uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.bot_claim_live(p_bot_digest bytea) RETURNS boolean
    LANGUAGE sql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  SELECT EXISTS (SELECT 1 FROM app.channel_credentials AS k WHERE k.bot_digest = p_bot_digest)
    OR EXISTS (
      SELECT 1 FROM app.connect_challenges AS c
      WHERE c.bot_digest = p_bot_digest AND c.ciphertext IS NOT NULL
        AND ((c.consumed_at IS NULL AND c.expires_at > clock_timestamp())
          OR c.consumed_at > clock_timestamp() - interval '10 minutes'))
$$;

ALTER FUNCTION app.bot_claim_live(p_bot_digest bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.bot_claim_release() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF OLD.bot_digest IS NOT NULL THEN
    PERFORM set_config('app.job_purpose', 'bot_claim_release', true);
    DELETE FROM app.bot_claims AS b
      WHERE b.bot_digest = OLD.bot_digest AND NOT app.bot_claim_live(OLD.bot_digest);
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  END IF;
  RETURN OLD;
END
$$;

ALTER FUNCTION app.bot_claim_release() OWNER TO shoutory_definer;

CREATE FUNCTION app.channel_check_begin(workspace_id uuid, channel_id uuid) RETURNS TABLE(provider_id text, connection_state text, wait_seconds double precision)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  target record;
  since float8;
BEGIN
  PERFORM set_config('app.job_purpose', 'channel_check_begin', true);
  PERFORM app.credential_caller(channel_check_begin.workspace_id);
  SELECT c.provider_id, c.connection_state, c.health_checked_at INTO target FROM app.channels AS c
    WHERE c.workspace_id = channel_check_begin.workspace_id AND c.id = channel_check_begin.channel_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'channel_check_begin: refused' USING ERRCODE = '42501';
  END IF;
  since := extract(epoch FROM clock_timestamp() - target.health_checked_at)::float8;
  provider_id := target.provider_id;
  connection_state := target.connection_state;
  wait_seconds := NULL;
  IF target.connection_state = 'connected' THEN
    IF since IS NOT NULL AND since < 60 THEN
      wait_seconds := 60 - since;
    ELSE
      UPDATE app.channels AS c SET health_checked_at = clock_timestamp()
        WHERE c.workspace_id = channel_check_begin.workspace_id AND c.id = channel_check_begin.channel_id;
    END IF;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN NEXT;
END
$$;

ALTER FUNCTION app.channel_check_begin(workspace_id uuid, channel_id uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.channel_connect(workspace_id uuid, provider_id text, account_kind text, provider_account_id text, instance_host text, display_name text, handle text, avatar text, reconnect_channel_id uuid, request_id text, ip_hmac bytea, taken_challenge_id uuid DEFAULT NULL::uuid) RETURNS TABLE(channel_id uuid, next_generation integer)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  found_id uuid;
  newest integer;
  org uuid;
  digest bytea;
BEGIN
  PERFORM set_config('app.job_purpose', 'channel_connect', true);
  PERFORM app.credential_caller(channel_connect.workspace_id);
  IF channel_connect.reconnect_channel_id IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM app.channels AS c
       WHERE c.workspace_id = channel_connect.workspace_id AND c.id = channel_connect.reconnect_channel_id
         AND c.provider_id = channel_connect.provider_id
         AND c.provider_account_id = channel_connect.provider_account_id) THEN
    RAISE EXCEPTION 'channel_connect: this account cannot be connected here' USING ERRCODE = 'SH409';
  END IF;
  IF channel_connect.taken_challenge_id IS NOT NULL THEN
    SELECT c.bot_digest INTO digest FROM app.connect_challenges AS c
      WHERE c.id = channel_connect.taken_challenge_id AND c.workspace_id = channel_connect.workspace_id
        AND c.provider_id = channel_connect.provider_id AND c.consumed_at IS NOT NULL AND c.ciphertext IS NOT NULL;
    IF digest IS NULL OR NOT app.bot_claim(digest, channel_connect.workspace_id) THEN
      RAISE EXCEPTION 'channel_connect: this account cannot be connected here' USING ERRCODE = 'SH409';
    END IF;
  END IF;
  INSERT INTO app.channels (workspace_id, provider_id, account_kind, provider_account_id, instance_host, display_name,
      handle, avatar)
    VALUES (channel_connect.workspace_id, channel_connect.provider_id, channel_connect.account_kind,
      channel_connect.provider_account_id, channel_connect.instance_host, channel_connect.display_name,
      channel_connect.handle, channel_connect.avatar)
    ON CONFLICT ON CONSTRAINT channels_identity_key DO NOTHING;
  SELECT c.id INTO found_id FROM app.channels AS c
    WHERE c.workspace_id = channel_connect.workspace_id AND c.provider_id = channel_connect.provider_id
      AND c.provider_account_id = channel_connect.provider_account_id FOR UPDATE;
  UPDATE app.channels AS c SET instance_host = channel_connect.instance_host, display_name = channel_connect.display_name,
      handle = channel_connect.handle, avatar = channel_connect.avatar
    WHERE c.id = found_id;
  SELECT coalesce(max(k.generation), 0) + 1 INTO newest FROM app.channel_credentials AS k
    WHERE k.workspace_id = channel_connect.workspace_id AND k.channel_id = found_id
      AND k.kind IN ('channel_token', 'bot_token', 'webhook_url') AND k.state IN ('active', 'read_only');
  SELECT w.organization_id INTO org FROM app.workspaces AS w WHERE w.id = channel_connect.workspace_id;
  PERFORM app.audit_append(channel_connect.workspace_id, org, coalesce(app.principal_kind(), 'job'),
    coalesce(app.principal_id()::text, 'job'), 'channel.connected', 'channel', found_id::text,
    channel_connect.request_id, channel_connect.ip_hmac,
    jsonb_build_object('provider_id', channel_connect.provider_id));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN QUERY SELECT found_id, newest;
END
$$;

ALTER FUNCTION app.channel_connect(workspace_id uuid, provider_id text, account_kind text, provider_account_id text, instance_host text, display_name text, handle text, avatar text, reconnect_channel_id uuid, request_id text, ip_hmac bytea, taken_challenge_id uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.channel_credentials_reseal_batch(lim integer, active_key_id text, after_id uuid) RETURNS TABLE(id uuid, workspace_id uuid, channel_id uuid, kind text, generation integer, format_version integer, key_id text, iv bytea, ciphertext bytea, auth_tag bytea, wrap_iv bytea, wrap_tag bytea, wrapped_dek bytea, salt bytea)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF lim IS NULL OR lim NOT BETWEEN 1 AND 500 OR channel_credentials_reseal_batch.active_key_id IS NULL THEN
    RAISE EXCEPTION 'channel_credentials_reseal_batch refuses this limit or key id' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'channel_credentials_reseal_batch', true);
  RETURN QUERY
    SELECT k.id, k.workspace_id, k.channel_id, k.kind, k.generation, k.format_version, k.key_id, k.iv, k.ciphertext,
        k.auth_tag, k.wrap_iv, k.wrap_tag, k.wrapped_dek, s.salt
      FROM app.channel_credentials AS k
      LEFT JOIN app.workspace_key_salts AS s ON s.workspace_id = k.workspace_id
      WHERE k.key_id <> channel_credentials_reseal_batch.active_key_id AND k.state <> 'destroyed'
        AND (after_id IS NULL OR k.id > after_id)
      ORDER BY k.id LIMIT lim;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.channel_credentials_reseal_batch(lim integer, active_key_id text, after_id uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.channel_credentials_reseal_write(p_id uuid, p_generation integer, p_ciphertext bytea, p_iv bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_key_id text, p_format_version integer) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  cur record;
BEGIN
  PERFORM set_config('app.job_purpose', 'channel_credentials_reseal_write', true);
  SELECT k.generation, k.refreshing_until, k.refresh_attempt_outcome INTO cur
    FROM app.channel_credentials AS k WHERE k.id = p_id FOR UPDATE;
  IF NOT FOUND OR cur.generation <> p_generation OR cur.refreshing_until > clock_timestamp()
      OR cur.refresh_attempt_outcome IS NOT DISTINCT FROM 'unknown' THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN 'busy';
  END IF;
  UPDATE app.channel_credentials AS k SET ciphertext = p_ciphertext, iv = p_iv, auth_tag = p_auth_tag,
      wrap_iv = p_wrap_iv, wrap_tag = p_wrap_tag, wrapped_dek = p_wrapped_dek, key_id = p_key_id,
      format_version = p_format_version, generation = p_generation + 1
    WHERE k.id = p_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN 'resealed';
END
$$;

ALTER FUNCTION app.channel_credentials_reseal_write(p_id uuid, p_generation integer, p_ciphertext bytea, p_iv bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_key_id text, p_format_version integer) OWNER TO shoutory_definer;

CREATE FUNCTION app.channel_disable(workspace_id uuid, channel_id uuid, request_id text, ip_hmac bytea) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  target record;
  org uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'channel_disable', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'channel_disable: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM app.permission_enter('channel_disable', channel_disable.workspace_id, caller, 'channels.manage');
  SELECT c.connection_state, c.provider_id INTO target FROM app.channels AS c
    WHERE c.workspace_id = channel_disable.workspace_id AND c.id = channel_disable.channel_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'channel_disable: refused' USING ERRCODE = '42501';
  END IF;
  IF target.connection_state IN ('disabled', 'pending_confirmation') THEN
    RAISE EXCEPTION 'channel_disable: already_ended' USING ERRCODE = 'SH409';
  END IF;
  UPDATE app.channels AS c SET connection_state = 'disabled', state_reason = 'admin_disabled',
      disabled_from_state = target.connection_state
    WHERE c.workspace_id = channel_disable.workspace_id AND c.id = channel_disable.channel_id;
  SELECT w.organization_id INTO org FROM app.workspaces AS w WHERE w.id = channel_disable.workspace_id;
  PERFORM app.audit_append(channel_disable.workspace_id, org, 'user', caller::text, 'channel.disabled', 'channel',
    channel_disable.channel_id::text, channel_disable.request_id, channel_disable.ip_hmac,
    jsonb_build_object('provider_id', target.provider_id, 'was', target.connection_state));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.channel_disable(workspace_id uuid, channel_id uuid, request_id text, ip_hmac bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.channel_disconnect(workspace_id uuid, channel_id uuid, request_id text, ip_hmac bytea) RETURNS uuid[]
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  target record;
  org uuid;
  blocking uuid[] := '{}';
  r record;
BEGIN
  PERFORM set_config('app.job_purpose', 'channel_disconnect', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'channel_disconnect: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM app.permission_enter('channel_disconnect', channel_disconnect.workspace_id, caller, 'channels.manage');
  PERFORM 1 FROM app.posts AS p
    JOIN app.post_variants AS v ON v.workspace_id = p.workspace_id AND v.post_id = p.id
    JOIN app.operations AS o ON o.workspace_id = v.workspace_id AND o.variant_id = v.id
    WHERE o.workspace_id = channel_disconnect.workspace_id AND o.channel_id = channel_disconnect.channel_id
      AND o.state IN ('pending', 'retry_wait', 'paused')
    ORDER BY p.id, v.id FOR NO KEY UPDATE OF p, v;
  SELECT c.connection_state, c.provider_id INTO target FROM app.channels AS c
    WHERE c.workspace_id = channel_disconnect.workspace_id AND c.id = channel_disconnect.channel_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'channel_disconnect: refused' USING ERRCODE = '42501';
  END IF;
  IF target.connection_state = 'disconnected' THEN
    RAISE EXCEPTION 'channel_disconnect: already_ended' USING ERRCODE = 'SH409';
  END IF;
  PERFORM 1 FROM app.operations AS o2
    WHERE o2.workspace_id = channel_disconnect.workspace_id AND o2.channel_id = channel_disconnect.channel_id
      AND o2.state NOT IN ('published', 'failed', 'cancelled', 'missed', 'superseded_after_unknown_outcome')
    ORDER BY o2.id FOR NO KEY UPDATE;
  SELECT coalesce(array_agg(b.id ORDER BY b.id), '{}') INTO blocking FROM (
    SELECT o.id FROM app.operations AS o
      WHERE o.workspace_id = channel_disconnect.workspace_id AND o.channel_id = channel_disconnect.channel_id
        AND o.state IN ('claimed', 'processing', 'dispatching', 'provider_accepted', 'unknown_external_state',
          'reconciling', 'needs_human', 'unverified')
      ORDER BY o.id LIMIT 201) AS b;
  IF cardinality(blocking) > 0 THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN blocking;
  END IF;
  PERFORM 1 FROM app.channel_credentials AS k
    WHERE k.workspace_id = channel_disconnect.workspace_id AND k.channel_id = channel_disconnect.channel_id
      AND k.state IN ('active', 'read_only')
    ORDER BY k.id FOR NO KEY UPDATE;
  FOR r IN
    SELECT o.id AS oid, o.state AS was FROM app.operations AS o
      WHERE o.workspace_id = channel_disconnect.workspace_id AND o.channel_id = channel_disconnect.channel_id
        AND o.state IN ('pending', 'retry_wait', 'paused')
      ORDER BY o.id
  LOOP
    UPDATE app.operations AS o SET state = 'blocked_reconnect', last_actor = 'S', reason_code = 'pending',
        blocked_since = clock_timestamp()
      WHERE o.workspace_id = channel_disconnect.workspace_id AND o.id = r.oid;
    INSERT INTO app.outbox (workspace_id, type, payload)
      VALUES (channel_disconnect.workspace_id, 'operation.blocked_reconnect',
        jsonb_build_object('operation_id', r.oid, 'from', r.was, 'to', 'blocked_reconnect'));
  END LOOP;
  UPDATE app.channels AS c SET connection_state = 'disconnected', state_reason = NULL, disabled_from_state = NULL,
      disconnected_at = clock_timestamp(), reconnect_deadline = clock_timestamp() + interval '30 days'
    WHERE c.workspace_id = channel_disconnect.workspace_id AND c.id = channel_disconnect.channel_id;
  UPDATE app.channel_credentials AS k SET state = 'revoking', revoking_since = clock_timestamp()
    WHERE k.workspace_id = channel_disconnect.workspace_id AND k.channel_id = channel_disconnect.channel_id
      AND k.state IN ('active', 'read_only');
  SELECT w.organization_id INTO org FROM app.workspaces AS w WHERE w.id = channel_disconnect.workspace_id;
  PERFORM app.audit_append(channel_disconnect.workspace_id, org, 'user', caller::text, 'channel.disconnected',
    'channel', channel_disconnect.channel_id::text, channel_disconnect.request_id, channel_disconnect.ip_hmac,
    jsonb_build_object('provider_id', target.provider_id, 'was', target.connection_state));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN '{}';
END
$$;

ALTER FUNCTION app.channel_disconnect(workspace_id uuid, channel_id uuid, request_id text, ip_hmac bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.channel_enable(workspace_id uuid, channel_id uuid, request_id text, ip_hmac bytea) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  target record;
  org uuid;
  usable boolean;
BEGIN
  PERFORM set_config('app.job_purpose', 'channel_enable', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'channel_enable: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM app.permission_enter('channel_enable', channel_enable.workspace_id, caller, 'channels.manage');
  SELECT c.connection_state, c.provider_id, c.disabled_from_state INTO target FROM app.channels AS c
    WHERE c.workspace_id = channel_enable.workspace_id AND c.id = channel_enable.channel_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'channel_enable: refused' USING ERRCODE = '42501';
  END IF;
  IF target.connection_state <> 'disabled' THEN
    RAISE EXCEPTION 'channel_enable: not_disabled' USING ERRCODE = 'SH409';
  END IF;
  SELECT coalesce(target.disabled_from_state, 'connected') = 'connected' AND EXISTS (
      SELECT 1 FROM app.channel_credentials AS k
      WHERE k.workspace_id = channel_enable.workspace_id AND k.channel_id = channel_enable.channel_id
        AND k.kind IN ('channel_token', 'bot_token', 'webhook_url') AND k.state = 'active'
        AND (k.refresh_expires_at IS NULL OR k.refresh_expires_at > clock_timestamp())) INTO usable;
  UPDATE app.channels AS c SET state_reason = NULL, disabled_from_state = NULL,
      connection_state = CASE WHEN usable THEN 'connected' ELSE 'needs_reconnect' END,
      reconnect_deadline = CASE WHEN usable THEN NULL
        ELSE coalesce(c.reconnect_deadline, clock_timestamp() + interval '30 days') END
    WHERE c.workspace_id = channel_enable.workspace_id AND c.id = channel_enable.channel_id;
  SELECT w.organization_id INTO org FROM app.workspaces AS w WHERE w.id = channel_enable.workspace_id;
  PERFORM app.audit_append(channel_enable.workspace_id, org, 'user', caller::text, 'channel.enabled', 'channel',
    channel_enable.channel_id::text, channel_enable.request_id, channel_enable.ip_hmac,
    jsonb_build_object('provider_id', target.provider_id));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.channel_enable(workspace_id uuid, channel_id uuid, request_id text, ip_hmac bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.channel_health_record(workspace_id uuid, channel_id uuid, health text, manifest_digest text, api_version text, sunset_at timestamp with time zone, capabilities jsonb, limits jsonb) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  latest record;
  next_epoch integer;
  changed boolean;
BEGIN
  PERFORM set_config('app.job_purpose', 'channel_health_record', true);
  PERFORM app.credential_caller(channel_health_record.workspace_id);
  PERFORM 1 FROM app.channels AS c
    WHERE c.workspace_id = channel_health_record.workspace_id AND c.id = channel_health_record.channel_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'channel_health_record: refused' USING ERRCODE = '42501';
  END IF;
  SELECT s.epoch, s.manifest_digest, s.api_version, s.sunset_at, s.capabilities, s.limits INTO latest
    FROM app.channel_capability_snapshots AS s
    WHERE s.workspace_id = channel_health_record.workspace_id AND s.channel_id = channel_health_record.channel_id
    ORDER BY s.epoch DESC LIMIT 1;
  changed := latest.epoch IS NULL OR (latest.manifest_digest, latest.api_version, latest.sunset_at, latest.capabilities,
      latest.limits) IS DISTINCT FROM (channel_health_record.manifest_digest, channel_health_record.api_version,
      channel_health_record.sunset_at, channel_health_record.capabilities, channel_health_record.limits);
  IF changed THEN
    next_epoch := coalesce(latest.epoch, 0) + 1;
    INSERT INTO app.channel_capability_snapshots (workspace_id, channel_id, epoch, manifest_digest, api_version,
        sunset_at, capabilities, limits)
      VALUES (channel_health_record.workspace_id, channel_health_record.channel_id, next_epoch,
        channel_health_record.manifest_digest, channel_health_record.api_version, channel_health_record.sunset_at,
        channel_health_record.capabilities, channel_health_record.limits);
    DELETE FROM app.channel_capability_snapshots AS s
      WHERE s.workspace_id = channel_health_record.workspace_id AND s.channel_id = channel_health_record.channel_id
        AND s.epoch <= next_epoch - 5;
    UPDATE app.channels AS c SET capability_epoch = next_epoch
      WHERE c.workspace_id = channel_health_record.workspace_id AND c.id = channel_health_record.channel_id;
  END IF;
  IF channel_health_record.health IS NOT NULL THEN
    UPDATE app.channels AS c SET health = channel_health_record.health, health_checked_at = clock_timestamp()
      WHERE c.workspace_id = channel_health_record.workspace_id AND c.id = channel_health_record.channel_id
        AND c.connection_state = 'connected';
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN changed;
END
$$;

ALTER FUNCTION app.channel_health_record(workspace_id uuid, channel_id uuid, health text, manifest_digest text, api_version text, sunset_at timestamp with time zone, capabilities jsonb, limits jsonb) OWNER TO shoutory_definer;

CREATE FUNCTION app.channel_quota_used(p_ws uuid, p_channel uuid, p_quota_key text, p_window_seconds integer) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  target record;
  used integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'channel_quota_used', true);
  IF app.principal_kind() IS DISTINCT FROM 'user' OR app.principal_id() IS NULL OR NOT (p_ws = ANY (app.ws_ids())) THEN
    RAISE EXCEPTION 'channel_quota_used: refused' USING ERRCODE = '42501';
  END IF;
  IF p_window_seconds IS NULL OR p_window_seconds NOT BETWEEN 1 AND 86400 THEN
    RAISE EXCEPTION 'channel_quota_used: the window is 1 to 86400 seconds' USING ERRCODE = '22023';
  END IF;
  SELECT c.provider_id, c.provider_account_id INTO target FROM app.channels AS c
    WHERE c.workspace_id = p_ws AND c.id = p_channel;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'channel_quota_used: refused' USING ERRCODE = '42501';
  END IF;
  SELECT count(*)::integer INTO used FROM app.provider_quota_ledger AS l
    WHERE l.workspace_id = p_ws AND l.provider_id = target.provider_id
      AND l.provider_account_id = target.provider_account_id AND l.quota_key = p_quota_key
      AND l.state <> 'refunded' AND l.at > clock_timestamp() - make_interval(secs => p_window_seconds);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN used;
END
$$;

ALTER FUNCTION app.channel_quota_used(p_ws uuid, p_channel uuid, p_quota_key text, p_window_seconds integer) OWNER TO shoutory_definer;

CREATE FUNCTION app.channel_revoke_confirmed(workspace_id uuid, channel_id uuid) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  org uuid;
  moved boolean;
BEGIN
  PERFORM set_config('app.job_purpose', 'channel_revoke_confirmed', true);
  PERFORM app.credential_caller(channel_revoke_confirmed.workspace_id);
  UPDATE app.channels AS c SET connection_state = 'needs_reconnect', state_reason = 'revoked_confirmed',
      reconnect_deadline = coalesce(c.reconnect_deadline, clock_timestamp() + interval '30 days')
    WHERE c.workspace_id = channel_revoke_confirmed.workspace_id AND c.id = channel_revoke_confirmed.channel_id
      AND c.connection_state = 'connected';
  moved := FOUND;
  IF moved THEN
    SELECT w.organization_id INTO org FROM app.workspaces AS w WHERE w.id = channel_revoke_confirmed.workspace_id;
    PERFORM app.audit_append(channel_revoke_confirmed.workspace_id, org, coalesce(app.principal_kind(), 'job'),
      coalesce(app.principal_id()::text, 'job'), 'channel.reconnect_needed', 'channel',
      channel_revoke_confirmed.channel_id::text, NULL, NULL, jsonb_build_object('reason', 'revoked_confirmed'));
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN moved;
END
$$;

ALTER FUNCTION app.channel_revoke_confirmed(workspace_id uuid, channel_id uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.channels_expire_tokens(lim integer) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  expired record;
  org uuid;
  moved integer := 0;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'credential_refresh' THEN
    RAISE EXCEPTION 'channels_expire_tokens: refused' USING ERRCODE = '42501';
  END IF;
  IF lim IS NULL OR lim NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'channels_expire_tokens: the limit is 1 to 500' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'channels_expire_tokens', true);
  FOR expired IN
    WITH picked AS (
      SELECT c.workspace_id, c.id
        FROM app.channels AS c
        JOIN app.channel_credentials AS k ON k.workspace_id = c.workspace_id AND k.channel_id = c.id
        WHERE c.connection_state = 'connected' AND k.kind = 'channel_token' AND k.state = 'active'
          AND k.refresh_token_digest IS NULL AND k.access_expires_at <= clock_timestamp()
        ORDER BY k.access_expires_at
        LIMIT channels_expire_tokens.lim
        FOR UPDATE OF c SKIP LOCKED
    )
    UPDATE app.channels AS c SET connection_state = 'needs_reconnect', state_reason = 'token_expired',
        reconnect_deadline = coalesce(c.reconnect_deadline, clock_timestamp() + interval '30 days')
      FROM picked WHERE c.workspace_id = picked.workspace_id AND c.id = picked.id
      RETURNING c.workspace_id, c.id
  LOOP
    SELECT w.organization_id INTO org FROM app.workspaces AS w WHERE w.id = expired.workspace_id;
    PERFORM app.audit_append(expired.workspace_id, org, 'job', coalesce(app.principal_id()::text, 'job'),
      'channel.reconnect_needed', 'channel', expired.id::text, NULL, NULL, jsonb_build_object('reason', 'token_expired'));
    moved := moved + 1;
  END LOOP;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN moved;
END
$$;

ALTER FUNCTION app.channels_expire_tokens(lim integer) OWNER TO shoutory_definer;

CREATE FUNCTION app.channels_expiring_unrefreshable() RETURNS TABLE(workspace_id uuid, channel_id uuid, access_expires_at timestamp with time zone)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'channels_expiring_unrefreshable', true);
  IF app.principal_kind() IS DISTINCT FROM 'user' OR app.principal_id() IS NULL THEN
    RAISE EXCEPTION 'channels_expiring_unrefreshable: refused' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT k.workspace_id, k.channel_id, k.access_expires_at
      FROM app.channel_credentials AS k
      JOIN app.channels AS c ON c.workspace_id = k.workspace_id AND c.id = k.channel_id
      WHERE k.workspace_id IN (SELECT a.workspace_id FROM app.resolve_workspace_access() AS a
          WHERE 'channels.view' = ANY (a.permissions))
        AND k.workspace_id = ANY (app.ws_ids()) AND k.kind = 'channel_token' AND k.state = 'active'
        AND k.refresh_token_digest IS NULL AND c.connection_state = 'connected'
        AND k.access_expires_at > clock_timestamp() AND k.access_expires_at <= clock_timestamp() + interval '7 days'
      ORDER BY k.access_expires_at, k.channel_id
      LIMIT 501;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.channels_expiring_unrefreshable() OWNER TO shoutory_definer;

CREATE FUNCTION app.confirm_linked_channel(p_ws uuid, p_channel uuid, p_request_id text, p_ip bytea) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  target record;
  org uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'confirm_linked_channel', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'confirm_linked_channel: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM app.permission_enter('confirm_linked_channel', p_ws, caller, 'channels.manage');
  SELECT c.connection_state, c.provider_id INTO target FROM app.channels AS c
    WHERE c.workspace_id = p_ws AND c.id = p_channel FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'confirm_linked_channel: refused' USING ERRCODE = '42501';
  END IF;
  IF target.connection_state <> 'pending_confirmation' THEN
    RAISE EXCEPTION 'confirm_linked_channel: not_waiting' USING ERRCODE = 'SH409';
  END IF;
  UPDATE app.channels AS c SET connection_state = 'connected', state_reason = NULL, reconnect_deadline = NULL
    WHERE c.workspace_id = p_ws AND c.id = p_channel;
  SELECT w.organization_id INTO org FROM app.workspaces AS w WHERE w.id = p_ws;
  PERFORM app.audit_append(p_ws, org, 'user', caller::text, 'channel.confirmed', 'channel', p_channel::text,
    p_request_id, p_ip, jsonb_build_object('provider_id', target.provider_id));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.confirm_linked_channel(p_ws uuid, p_channel uuid, p_request_id text, p_ip bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.connect_challenge_hold(p_workspace_id uuid, p_provider_id text, p_bot_digest bytea, p_code_hash bytea, p_reason text) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  held uuid;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'connect_challenge_poll' THEN
    RAISE EXCEPTION 'connect_challenge_hold: refused' USING ERRCODE = '42501';
  END IF;
  IF p_reason IS NULL OR p_reason NOT IN ('bot_cannot_post') THEN
    RAISE EXCEPTION 'connect_challenge_hold: the reason is not one of the known ones' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'connect_challenge_hold', true);
  PERFORM 1 FROM app.bot_claims AS b
    WHERE b.bot_digest = p_bot_digest AND b.workspace_id = p_workspace_id FOR UPDATE;
  UPDATE app.connect_challenges AS c SET wait_reason = p_reason
    WHERE c.workspace_id = p_workspace_id AND c.provider_id = p_provider_id AND c.bot_digest = p_bot_digest
      AND c.code_hash = p_code_hash AND c.consumed_at IS NULL AND c.expires_at > clock_timestamp()
      AND c.matched_chat_id IS NULL AND c.ciphertext IS NOT NULL
    RETURNING c.id INTO held;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN held;
END
$$;

ALTER FUNCTION app.connect_challenge_hold(p_workspace_id uuid, p_provider_id text, p_bot_digest bytea, p_code_hash bytea, p_reason text) OWNER TO shoutory_definer;

CREATE FUNCTION app.connect_challenge_match(p_bot_digest bytea, p_code_hash bytea, p_chat_id text, p_chat_title text, p_next_offset bigint) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  matched uuid;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'connect_challenge_poll' THEN
    RAISE EXCEPTION 'connect_challenge_match: refused' USING ERRCODE = '42501';
  END IF;
  IF p_next_offset IS NULL OR p_next_offset < 0 THEN
    RAISE EXCEPTION 'connect_challenge_match: the offset is not negative' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'connect_challenge_match', true);
  UPDATE app.bot_claims AS b SET update_offset = greatest(b.update_offset, p_next_offset)
    WHERE b.bot_digest = p_bot_digest;
  IF p_code_hash IS NOT NULL THEN
    UPDATE app.connect_challenges AS c SET matched_chat_id = p_chat_id, matched_title = p_chat_title
      WHERE c.bot_digest = p_bot_digest AND c.code_hash = p_code_hash AND c.consumed_at IS NULL
        AND c.expires_at > clock_timestamp() AND c.matched_chat_id IS NULL AND c.ciphertext IS NOT NULL
      RETURNING c.id INTO matched;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN matched;
END
$$;

ALTER FUNCTION app.connect_challenge_match(p_bot_digest bytea, p_code_hash bytea, p_chat_id text, p_chat_title text, p_next_offset bigint) OWNER TO shoutory_definer;

CREATE FUNCTION app.connect_challenge_open_due(p_limit integer) RETURNS TABLE(id uuid, workspace_id uuid, provider_id text, bot_digest bytea, update_offset bigint, format_version integer, key_id text, iv bytea, ciphertext bytea, auth_tag bytea, wrap_iv bytea, wrap_tag bytea, wrapped_dek bytea, salt bytea)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'connect_challenge_poll' THEN
    RAISE EXCEPTION 'connect_challenge_open_due: refused' USING ERRCODE = '42501';
  END IF;
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'connect_challenge_open_due: the limit is 1 to 100' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'connect_challenge_open_due', true);
  -- A token nobody finished is not kept: an hour after its challenge ended it is emptied (until then a new word may
  -- still be asked for without pasting it again).
  UPDATE app.connect_challenges AS c SET format_version = NULL, key_id = NULL, iv = NULL, ciphertext = NULL,
      auth_tag = NULL, wrap_iv = NULL, wrap_tag = NULL, wrapped_dek = NULL
    WHERE c.id IN (
      SELECT e.id FROM app.connect_challenges AS e
        WHERE e.ciphertext IS NOT NULL AND e.expires_at < clock_timestamp() - interval '1 hour'
        ORDER BY e.id FOR UPDATE);
  RETURN QUERY
    SELECT c.id, c.workspace_id, c.provider_id, c.bot_digest, b.update_offset, c.format_version, c.key_id, c.iv,
        c.ciphertext, c.auth_tag, c.wrap_iv, c.wrap_tag, c.wrapped_dek, s.salt
      FROM app.connect_challenges AS c
      JOIN app.bot_claims AS b ON b.bot_digest = c.bot_digest AND b.workspace_id = c.workspace_id
      LEFT JOIN app.workspace_key_salts AS s ON s.workspace_id = c.workspace_id
      WHERE c.consumed_at IS NULL AND c.expires_at > clock_timestamp() AND c.matched_chat_id IS NULL
        AND c.ciphertext IS NOT NULL
      ORDER BY c.id LIMIT p_limit;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.connect_challenge_open_due(p_limit integer) OWNER TO shoutory_definer;

CREATE FUNCTION app.connect_challenge_put(challenge_id uuid, workspace_id uuid, provider_id text, code_hash bytea, bot_digest bytea, channel_id uuid, format_version integer, key_id text, iv bytea, ciphertext bytea, auth_tag bytea, wrap_iv bytea, wrap_tag bytea, wrapped_dek bytea) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
BEGIN
  PERFORM set_config('app.job_purpose', 'connect_challenge_put', true);
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL
     OR NOT app.has_permission(connect_challenge_put.workspace_id, caller, 'channels.manage') THEN
    RAISE EXCEPTION 'connect_challenge_put: refused' USING ERRCODE = '42501';
  END IF;
  IF connect_challenge_put.channel_id IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM app.channels AS c
       WHERE c.workspace_id = connect_challenge_put.workspace_id AND c.id = connect_challenge_put.channel_id
         AND c.provider_id = connect_challenge_put.provider_id) THEN
    RAISE EXCEPTION 'connect_challenge_put: refused' USING ERRCODE = '42501';
  END IF;
  IF NOT app.bot_claim(connect_challenge_put.bot_digest, connect_challenge_put.workspace_id) THEN
    RAISE EXCEPTION 'connect_challenge_put: refused' USING ERRCODE = 'SH409';
  END IF;
  -- A replaced challenge ends without a channel, and forgets its chat so it never reads as one that connected.
  UPDATE app.connect_challenges AS c SET consumed_at = clock_timestamp(), matched_chat_id = NULL,
      matched_title = NULL, format_version = NULL, key_id = NULL, iv = NULL, ciphertext = NULL, auth_tag = NULL,
      wrap_iv = NULL, wrap_tag = NULL, wrapped_dek = NULL
    WHERE c.bot_digest = connect_challenge_put.bot_digest AND c.consumed_at IS NULL;
  INSERT INTO app.connect_challenges (id, workspace_id, provider_id, code_hash, channel_id, bot_digest,
      format_version, key_id, iv, ciphertext, auth_tag, wrap_iv, wrap_tag, wrapped_dek, expires_at)
    VALUES (connect_challenge_put.challenge_id, connect_challenge_put.workspace_id, connect_challenge_put.provider_id,
      connect_challenge_put.code_hash, connect_challenge_put.channel_id, connect_challenge_put.bot_digest,
      connect_challenge_put.format_version, connect_challenge_put.key_id, connect_challenge_put.iv,
      connect_challenge_put.ciphertext, connect_challenge_put.auth_tag, connect_challenge_put.wrap_iv,
      connect_challenge_put.wrap_tag, connect_challenge_put.wrapped_dek, clock_timestamp() + interval '10 minutes');
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN connect_challenge_put.challenge_id;
END
$$;

ALTER FUNCTION app.connect_challenge_put(challenge_id uuid, workspace_id uuid, provider_id text, code_hash bytea, bot_digest bytea, channel_id uuid, format_version integer, key_id text, iv bytea, ciphertext bytea, auth_tag bytea, wrap_iv bytea, wrap_tag bytea, wrapped_dek bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.connect_challenge_renew(workspace_id uuid, provider_id text, challenge_id uuid, code_hash bytea) RETURNS timestamp with time zone
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  digest bytea;
  renewed timestamptz;
BEGIN
  PERFORM set_config('app.job_purpose', 'connect_challenge_renew', true);
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL
     OR NOT app.has_permission(connect_challenge_renew.workspace_id, caller, 'channels.manage') THEN
    RAISE EXCEPTION 'connect_challenge_renew: refused' USING ERRCODE = '42501';
  END IF;
  SELECT c.bot_digest INTO digest FROM app.connect_challenges AS c
    WHERE c.id = connect_challenge_renew.challenge_id AND c.workspace_id = connect_challenge_renew.workspace_id
      AND c.provider_id = connect_challenge_renew.provider_id AND c.consumed_at IS NULL
      AND c.matched_chat_id IS NULL AND c.ciphertext IS NOT NULL;
  IF NOT FOUND THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN NULL;
  END IF;
  -- The bot is claimed before the challenge row is locked, as the put and the match do.
  IF NOT app.bot_claim(digest, connect_challenge_renew.workspace_id) THEN
    RAISE EXCEPTION 'connect_challenge_renew: refused' USING ERRCODE = 'SH409';
  END IF;
  UPDATE app.connect_challenges AS c SET code_hash = connect_challenge_renew.code_hash,
      expires_at = clock_timestamp() + interval '10 minutes', wait_reason = NULL
    WHERE c.id = connect_challenge_renew.challenge_id AND c.consumed_at IS NULL AND c.matched_chat_id IS NULL
      AND c.ciphertext IS NOT NULL
    RETURNING c.expires_at INTO renewed;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN renewed;
END
$$;

ALTER FUNCTION app.connect_challenge_renew(workspace_id uuid, provider_id text, challenge_id uuid, code_hash bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.connect_challenge_status(workspace_id uuid, provider_id text, challenge_id uuid) RETURNS TABLE(state text, matched_title text, reason text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
BEGIN
  PERFORM set_config('app.job_purpose', 'connect_challenge_status', true);
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL
     OR NOT app.has_permission(connect_challenge_status.workspace_id, caller, 'channels.manage') THEN
    RAISE EXCEPTION 'connect_challenge_status: refused' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT CASE
        WHEN c.consumed_at IS NOT NULL AND c.matched_chat_id IS NOT NULL THEN 'done'
        WHEN c.consumed_at IS NOT NULL THEN 'ended'
        WHEN c.expires_at <= clock_timestamp() THEN 'expired'
        WHEN c.matched_chat_id IS NOT NULL THEN 'matched'
        ELSE 'waiting' END,
      c.matched_title,
      CASE WHEN c.consumed_at IS NULL AND c.expires_at > clock_timestamp() AND c.matched_chat_id IS NULL
        THEN c.wait_reason END
      FROM app.connect_challenges AS c
      WHERE c.id = connect_challenge_status.challenge_id AND c.workspace_id = connect_challenge_status.workspace_id
        AND c.provider_id = connect_challenge_status.provider_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.connect_challenge_status(workspace_id uuid, provider_id text, challenge_id uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.connect_challenge_take(workspace_id uuid, provider_id text, challenge_id uuid, code_hash bytea) RETURNS TABLE(id uuid, channel_id uuid, bot_digest bytea, matched_chat_id text, matched_title text, format_version integer, key_id text, iv bytea, ciphertext bytea, auth_tag bytea, wrap_iv bytea, wrap_tag bytea, wrapped_dek bytea)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'connect_challenge_take', true);
  PERFORM app.credential_caller(connect_challenge_take.workspace_id);
  RETURN QUERY
    WITH taken AS (
      UPDATE app.connect_challenges AS c SET consumed_at = clock_timestamp()
        WHERE c.id = connect_challenge_take.challenge_id AND c.workspace_id = connect_challenge_take.workspace_id
          AND c.provider_id = connect_challenge_take.provider_id AND c.code_hash = connect_challenge_take.code_hash AND c.consumed_at IS NULL
          AND c.expires_at > clock_timestamp() AND c.matched_chat_id IS NOT NULL AND c.ciphertext IS NOT NULL
        RETURNING c.*)
    SELECT t.id, t.channel_id, t.bot_digest, t.matched_chat_id, t.matched_title, t.format_version,
        t.key_id, t.iv, t.ciphertext, t.auth_tag, t.wrap_iv, t.wrap_tag, t.wrapped_dek
      FROM taken AS t;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.connect_challenge_take(workspace_id uuid, provider_id text, challenge_id uuid, code_hash bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.connect_link_begin(p_ws uuid, p_flow uuid, p_device bytea, p_state bytea, p_format_version integer, p_key_id text, p_iv bytea, p_ciphertext bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_request_uri text) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  mine constant uuid := app.portal_grant_id();
  facts record;
BEGIN
  PERFORM set_config('app.job_purpose', 'connect_link', true);
  PERFORM app.share_lock_link(p_ws, 'connect');
  IF p_flow IS NULL OR p_device IS NULL OR octet_length(p_device) <> 32 OR p_state IS NULL
     OR octet_length(p_state) <> 32 THEN
    RAISE EXCEPTION 'connect_link: invalid flow' USING ERRCODE = '22023';
  END IF;
  SELECT c.provider_id, c.instance_host INTO facts FROM app.share_link_connect AS c
    WHERE c.workspace_id = p_ws AND c.link_id = mine;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'share: refused' USING ERRCODE = '42501';
  END IF;
  BEGIN
    INSERT INTO app.oauth_flows (id, workspace_id, share_link_id, share_device, provider_id, instance_host,
        state_hash, format_version, key_id, iv, ciphertext, auth_tag, wrap_iv, wrap_tag, wrapped_dek, request_uri,
        expires_at)
      VALUES (p_flow, p_ws, mine, p_device, facts.provider_id, facts.instance_host, p_state, p_format_version,
        p_key_id, p_iv, p_ciphertext, p_auth_tag, p_wrap_iv, p_wrap_tag, p_wrapped_dek, p_request_uri,
        clock_timestamp() + interval '10 minutes');
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'connect_link: state reused' USING ERRCODE = 'SH409';
  END;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN p_flow;
END
$$;

ALTER FUNCTION app.connect_link_begin(p_ws uuid, p_flow uuid, p_device bytea, p_state bytea, p_format_version integer, p_key_id text, p_iv bytea, p_ciphertext bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_request_uri text) OWNER TO shoutory_definer;

CREATE FUNCTION app.connect_link_channel(p_ws uuid, p_provider text, p_account_kind text, p_provider_account_id text, p_instance_host text, p_display_name text, p_handle text, p_avatar text, p_request_id text, p_ip bytea) RETURNS TABLE(channel_id uuid, next_generation integer, state text, outcome text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
#variable_conflict use_column
DECLARE
  prior text := current_setting('app.job_purpose', true);
  mine constant uuid := app.portal_grant_id();
  facts record;
  ch record;
  newest integer;
  org uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'connect_link', true);
  PERFORM app.share_lock_link(p_ws, 'connect');
  SELECT c.provider_id, c.instance_host INTO facts FROM app.share_link_connect AS c
    WHERE c.workspace_id = p_ws AND c.link_id = mine;
  IF NOT FOUND OR facts.provider_id <> p_provider OR facts.instance_host IS DISTINCT FROM p_instance_host
     OR p_provider_account_id IS NULL OR p_request_id IS NULL OR p_ip IS NULL OR octet_length(p_ip) <> 32 THEN
    RAISE EXCEPTION 'connect_link: this account cannot be connected here' USING ERRCODE = 'SH409';
  END IF;
  INSERT INTO app.channels (workspace_id, provider_id, account_kind, provider_account_id, instance_host, display_name,
      handle, avatar, connection_state, connected_via_share_link_id)
    VALUES (p_ws, p_provider, p_account_kind, p_provider_account_id, p_instance_host, p_display_name, p_handle,
      p_avatar, 'pending_confirmation', mine)
    ON CONFLICT ON CONSTRAINT channels_identity_key DO NOTHING;
  SELECT c.id, c.connection_state AS st INTO ch FROM app.channels AS c
    WHERE c.workspace_id = p_ws AND c.provider_id = p_provider AND c.provider_account_id = p_provider_account_id
    FOR UPDATE;
  SELECT w.organization_id INTO org FROM app.workspaces AS w WHERE w.id = p_ws;
  IF ch.st IN ('disabled', 'disconnected') THEN
    PERFORM app.audit_append(p_ws, org, 'portal', mine::text, 'channel.connect_refused', 'channel', ch.id::text,
      p_request_id, p_ip, jsonb_build_object('outcome', 'refused', 'provider_id', p_provider));
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN QUERY SELECT ch.id, 0, ch.st, 'refused'::text;
    RETURN;
  END IF;
  UPDATE app.channels AS c SET instance_host = p_instance_host, display_name = p_display_name, handle = p_handle,
      avatar = p_avatar
    WHERE c.id = ch.id;
  SELECT coalesce(max(k.generation), 0) + 1 INTO newest FROM app.channel_credentials AS k
    WHERE k.workspace_id = p_ws AND k.channel_id = ch.id AND k.kind = 'channel_token'
      AND k.state IN ('active', 'read_only');
  PERFORM app.audit_append(p_ws, org, 'portal', mine::text, 'channel.connected', 'channel', ch.id::text,
    p_request_id, p_ip, jsonb_build_object('provider_id', p_provider));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN QUERY SELECT ch.id, newest, ch.st, 'connected'::text;
END
$$;

ALTER FUNCTION app.connect_link_channel(p_ws uuid, p_provider text, p_account_kind text, p_provider_account_id text, p_instance_host text, p_display_name text, p_handle text, p_avatar text, p_request_id text, p_ip bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.connect_link_facts(p_ws uuid) RETURNS TABLE(provider_id text, instance_host text, expected_account text, expires_at timestamp with time zone, created_by uuid)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
#variable_conflict use_column
DECLARE
  prior text := current_setting('app.job_purpose', true);
  mine constant uuid := app.portal_grant_id();
BEGIN
  PERFORM set_config('app.job_purpose', 'connect_link', true);
  PERFORM app.share_lock_link(p_ws, 'connect');
  RETURN QUERY SELECT c.provider_id, c.instance_host, c.expected_account, l.expires_at, l.created_by
    FROM app.share_link_connect AS c JOIN app.share_links AS l ON l.workspace_id = c.workspace_id AND l.id = c.link_id
    WHERE c.workspace_id = p_ws AND c.link_id = mine;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.connect_link_facts(p_ws uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.connect_link_salt(p_ws uuid, p_salt bytea) RETURNS bytea
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  held bytea;
BEGIN
  PERFORM set_config('app.job_purpose', 'connect_link', true);
  PERFORM app.share_lock_link(p_ws, 'connect');
  IF p_salt IS NULL OR octet_length(p_salt) <> 32 THEN
    RAISE EXCEPTION 'connect_link: the salt must be 32 bytes' USING ERRCODE = '22023';
  END IF;
  INSERT INTO app.workspace_key_salts (workspace_id, salt) VALUES (p_ws, p_salt)
    ON CONFLICT ON CONSTRAINT workspace_key_salts_pkey DO NOTHING;
  SELECT s.salt INTO held FROM app.workspace_key_salts AS s WHERE s.workspace_id = p_ws;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN held;
END
$$;

ALTER FUNCTION app.connect_link_salt(p_ws uuid, p_salt bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.connect_link_store(p_ws uuid, p_channel uuid, p_expected_generation integer, p_format_version integer, p_key_id text, p_iv bytea, p_ciphertext bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_access_expires_at timestamp with time zone, p_refresh_expires_at timestamp with time zone, p_refresh_digest text, p_request_id text, p_ip bytea) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  mine constant uuid := app.portal_grant_id();
  facts record;
  target record;
  current_generation integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'connect_link', true);
  PERFORM app.share_lock_link(p_ws, 'connect');
  SELECT c.provider_id INTO facts FROM app.share_link_connect AS c WHERE c.workspace_id = p_ws AND c.link_id = mine;
  SELECT c.connection_state, c.provider_id INTO target FROM app.channels AS c
    WHERE c.workspace_id = p_ws AND c.id = p_channel FOR UPDATE;
  IF facts.provider_id IS NULL OR NOT FOUND OR target.provider_id <> facts.provider_id THEN
    RAISE EXCEPTION 'share: refused' USING ERRCODE = '42501';
  END IF;
  IF target.connection_state IN ('disabled', 'disconnected') THEN
    RAISE EXCEPTION 'connect_link: this account cannot be connected here' USING ERRCODE = 'SH409';
  END IF;
  SELECT k.generation INTO current_generation FROM app.channel_credentials AS k
    WHERE k.workspace_id = p_ws AND k.channel_id = p_channel AND k.kind = 'channel_token'
      AND k.state IN ('active', 'read_only') FOR UPDATE;
  IF coalesce(current_generation, 0) <> p_expected_generation THEN
    RAISE EXCEPTION 'connect_link: not the next generation' USING ERRCODE = 'SH409';
  END IF;
  INSERT INTO app.channel_credentials (workspace_id, channel_id, generation, kind, format_version, key_id, iv,
      ciphertext, auth_tag, wrap_iv, wrap_tag, wrapped_dek, access_expires_at, refresh_expires_at,
      refresh_token_digest)
    VALUES (p_ws, p_channel, p_expected_generation + 1, 'channel_token', p_format_version, p_key_id, p_iv,
      p_ciphertext, p_auth_tag, p_wrap_iv, p_wrap_tag, p_wrapped_dek, p_access_expires_at, p_refresh_expires_at,
      p_refresh_digest)
    ON CONFLICT (workspace_id, channel_id, kind) WHERE state IN ('active', 'read_only') DO UPDATE SET
      generation = EXCLUDED.generation, state = 'active', format_version = EXCLUDED.format_version,
      key_id = EXCLUDED.key_id, iv = EXCLUDED.iv, ciphertext = EXCLUDED.ciphertext, auth_tag = EXCLUDED.auth_tag,
      wrap_iv = EXCLUDED.wrap_iv, wrap_tag = EXCLUDED.wrap_tag, wrapped_dek = EXCLUDED.wrapped_dek,
      access_expires_at = EXCLUDED.access_expires_at, refresh_expires_at = EXCLUDED.refresh_expires_at,
      refresh_token_digest = EXCLUDED.refresh_token_digest, refreshing_until = NULL, refresh_owner = NULL,
      refresh_attempt_digest = NULL, refresh_attempt_outcome = NULL;
  UPDATE app.channels AS c SET token_expires_at = p_access_expires_at,
      connection_state = CASE WHEN c.connection_state = 'pending_confirmation' THEN c.connection_state
        ELSE 'connected' END,
      state_reason = CASE WHEN c.connection_state = 'pending_confirmation' THEN c.state_reason END,
      reconnect_deadline = CASE WHEN c.connection_state = 'pending_confirmation' THEN c.reconnect_deadline END,
      disconnected_at = CASE WHEN c.connection_state = 'pending_confirmation' THEN c.disconnected_at END
    WHERE c.workspace_id = p_ws AND c.id = p_channel;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.connect_link_store(p_ws uuid, p_channel uuid, p_expected_generation integer, p_format_version integer, p_key_id text, p_iv bytea, p_ciphertext bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_access_expires_at timestamp with time zone, p_refresh_expires_at timestamp with time zone, p_refresh_digest text, p_request_id text, p_ip bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.connect_link_take(p_ws uuid, p_device bytea, p_state bytea, p_provider text, p_host text, p_request_id text, p_ip bytea) RETURNS TABLE(outcome text, flow_id uuid, workspace_id uuid, channel_id uuid, instance_host text, request_uri text, format_version integer, key_id text, iv bytea, ciphertext bytea, auth_tag bytea, wrap_iv bytea, wrap_tag bytea, wrapped_dek bytea, expected_account text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
#variable_conflict use_column
DECLARE
  prior text := current_setting('app.job_purpose', true);
  mine constant uuid := app.portal_grant_id();
  hit app.oauth_flows;
  n integer;
  kind text;
  org uuid;
  expected text;
BEGIN
  PERFORM set_config('app.job_purpose', 'connect_link', true);
  PERFORM app.share_lock_link(p_ws, 'connect');
  IF p_device IS NULL OR octet_length(p_device) <> 32 OR p_state IS NULL OR octet_length(p_state) <> 32
     OR p_provider IS NULL OR p_request_id IS NULL OR char_length(p_request_id) NOT BETWEEN 1 AND 128
     OR p_ip IS NULL OR octet_length(p_ip) <> 32 THEN
    RAISE EXCEPTION 'connect_link: invalid take' USING ERRCODE = '22023';
  END IF;
  SELECT count(*)::integer INTO n FROM app.oauth_flows AS f WHERE f.state_hash = p_state;
  IF n = 1 THEN
    SELECT f.* INTO hit FROM app.oauth_flows AS f WHERE f.state_hash = p_state FOR UPDATE;
  END IF;
  kind := CASE
    WHEN n = 0 THEN 'unknown_state'
    WHEN n > 1 THEN 'ambiguous'
    WHEN hit.consumed_at IS NOT NULL THEN 'consumed'
    WHEN hit.share_link_id IS NULL THEN 'member_flow'
    WHEN hit.share_link_id <> mine OR hit.workspace_id <> p_ws THEN 'wrong_link'
    WHEN hit.share_device <> p_device THEN 'wrong_device'
    WHEN hit.expires_at <= clock_timestamp() THEN 'expired'
    WHEN hit.provider_id <> p_provider THEN 'wrong_provider'
    WHEN hit.instance_host IS DISTINCT FROM p_host THEN 'wrong_instance_host'
    ELSE 'ok' END;
  IF kind IN ('ok', 'expired', 'wrong_provider', 'wrong_instance_host') THEN
    UPDATE app.oauth_flows AS f SET consumed_at = clock_timestamp() WHERE f.id = hit.id;
  END IF;
  IF kind NOT IN ('ok', 'member_flow') THEN
    SELECT w.organization_id INTO org FROM app.workspaces AS w WHERE w.id = p_ws;
    PERFORM app.audit_append(p_ws, org, 'portal', mine::text, 'channel.connect_refused', 'oauth_flow',
      coalesce(hit.id::text, 'unknown'), p_request_id, p_ip, jsonb_build_object('outcome', kind));
  END IF;
  IF kind <> 'ok' THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN QUERY SELECT kind, NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::integer,
      NULL::text, NULL::bytea, NULL::bytea, NULL::bytea, NULL::bytea, NULL::bytea, NULL::bytea, NULL::text;
    RETURN;
  END IF;
  SELECT c.expected_account INTO expected FROM app.share_link_connect AS c
    WHERE c.workspace_id = p_ws AND c.link_id = mine;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN QUERY SELECT kind, hit.id, hit.workspace_id, hit.channel_id, hit.instance_host, hit.request_uri,
    hit.format_version, hit.key_id, hit.iv, hit.ciphertext, hit.auth_tag, hit.wrap_iv, hit.wrap_tag,
    hit.wrapped_dek, expected;
END
$$;

ALTER FUNCTION app.connect_link_take(p_ws uuid, p_device bytea, p_state bytea, p_provider text, p_host text, p_request_id text, p_ip bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.credential_caller(workspace_id uuid, need text DEFAULT 'channels.manage'::text) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  kind constant text := app.principal_kind();
  ok boolean;
BEGIN
  IF kind = 'user' THEN
    ok := app.principal_id() IS NOT NULL AND app.has_permission(workspace_id, app.principal_id(), need);
  ELSIF kind = 'job' THEN
    ok := workspace_id = ANY (app.ws_ids());
  END IF;
  IF NOT coalesce(ok, false) THEN
    RAISE EXCEPTION 'credential: refused' USING ERRCODE = '42501';
  END IF;
END
$$;

ALTER FUNCTION app.credential_caller(workspace_id uuid, need text) OWNER TO shoutory_definer;

CREATE FUNCTION app.credential_destroy(workspace_id uuid, channel_id uuid) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  kind constant text := app.principal_kind();
  destroyed integer;
BEGIN
  IF kind = 'job' THEN
    PERFORM app.ledger_caller();
  END IF;
  PERFORM set_config('app.job_purpose', 'credential_destroy', true);
  IF kind IS DISTINCT FROM 'job' AND (kind IS DISTINCT FROM 'user' OR app.principal_id() IS NULL
     OR NOT app.has_permission(credential_destroy.workspace_id, app.principal_id(), 'channels.manage')) THEN
    RAISE EXCEPTION 'credential_destroy: refused' USING ERRCODE = '42501';
  END IF;
  UPDATE app.channel_credentials AS k SET ciphertext = '\x'::bytea, iv = '\x'::bytea, auth_tag = '\x'::bytea,
      wrap_iv = '\x'::bytea, wrap_tag = '\x'::bytea, wrapped_dek = '\x'::bytea, refresh_token_digest = NULL,
      refresh_attempt_digest = NULL, state = 'destroyed'
    WHERE k.workspace_id = credential_destroy.workspace_id AND k.channel_id = credential_destroy.channel_id
      AND k.state = 'revoking';
  GET DIAGNOSTICS destroyed = ROW_COUNT;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN destroyed;
END
$$;

ALTER FUNCTION app.credential_destroy(workspace_id uuid, channel_id uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.credential_open(workspace_id uuid, channel_id uuid) RETURNS TABLE(generation integer, format_version integer, key_id text, iv bytea, ciphertext bytea, auth_tag bytea, wrap_iv bytea, wrap_tag bytea, wrapped_dek bytea, access_expires_at timestamp with time zone, refresh_expires_at timestamp with time zone, refresh_token_digest text, salt bytea, provider_id text, kind text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'credential_open', true);
  PERFORM app.credential_caller(credential_open.workspace_id);
  RETURN QUERY
    SELECT k.generation, k.format_version, k.key_id, k.iv, k.ciphertext, k.auth_tag, k.wrap_iv, k.wrap_tag,
        k.wrapped_dek, k.access_expires_at, k.refresh_expires_at, k.refresh_token_digest, s.salt, c.provider_id, k.kind
      FROM app.channel_credentials AS k
      JOIN app.workspace_key_salts AS s ON s.workspace_id = k.workspace_id
      JOIN app.channels AS c ON c.workspace_id = k.workspace_id AND c.id = k.channel_id
      WHERE k.workspace_id = credential_open.workspace_id AND k.channel_id = credential_open.channel_id
        AND k.kind IN ('channel_token', 'bot_token', 'webhook_url') AND k.state = 'active';
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.credential_open(workspace_id uuid, channel_id uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.credential_open_revoking(workspace_id uuid, channel_id uuid) RETURNS TABLE(generation integer, format_version integer, key_id text, iv bytea, ciphertext bytea, auth_tag bytea, wrap_iv bytea, wrap_tag bytea, wrapped_dek bytea, access_expires_at timestamp with time zone, refresh_expires_at timestamp with time zone, refresh_token_digest text, salt bytea, provider_id text, kind text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'credential_open_revoking', true);
  PERFORM app.credential_caller(credential_open_revoking.workspace_id);
  RETURN QUERY
    SELECT k.generation, k.format_version, k.key_id, k.iv, k.ciphertext, k.auth_tag, k.wrap_iv, k.wrap_tag,
        k.wrapped_dek, k.access_expires_at, k.refresh_expires_at, k.refresh_token_digest, s.salt, c.provider_id, k.kind
      FROM app.channel_credentials AS k
      JOIN app.workspace_key_salts AS s ON s.workspace_id = k.workspace_id
      JOIN app.channels AS c ON c.workspace_id = k.workspace_id AND c.id = k.channel_id
      WHERE k.workspace_id = credential_open_revoking.workspace_id AND k.channel_id = credential_open_revoking.channel_id
        AND k.kind IN ('channel_token', 'bot_token', 'webhook_url') AND k.state = 'revoking'
      ORDER BY k.generation DESC LIMIT 1;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.credential_open_revoking(workspace_id uuid, channel_id uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.credential_put(workspace_id uuid, channel_id uuid, expected_generation integer, format_version integer, key_id text, iv bytea, ciphertext bytea, auth_tag bytea, wrap_iv bytea, wrap_tag bytea, wrapped_dek bytea, access_expires_at timestamp with time zone, refresh_expires_at timestamp with time zone, refresh_token_digest text, manifest_digest text, api_version text, sunset_at timestamp with time zone, capabilities jsonb, limits jsonb, request_id text, ip_hmac bytea, secret_kind text DEFAULT 'channel_token'::text, taken_challenge_id uuid DEFAULT NULL::uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
#variable_conflict use_column
DECLARE
  prior text := current_setting('app.job_purpose', true);
  current_generation integer;
  digest bytea;
BEGIN
  PERFORM set_config('app.job_purpose', 'credential_put', true);
  PERFORM app.credential_caller(credential_put.workspace_id);
  IF credential_put.secret_kind NOT IN ('channel_token', 'bot_token', 'webhook_url')
     OR (credential_put.taken_challenge_id IS NOT NULL) <> (credential_put.secret_kind = 'bot_token') THEN
    RAISE EXCEPTION 'credential_put: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM app.channels AS c
    WHERE c.workspace_id = credential_put.workspace_id AND c.id = credential_put.channel_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'credential_put: refused' USING ERRCODE = '42501';
  END IF;
  IF credential_put.taken_challenge_id IS NOT NULL THEN
    SELECT c.bot_digest INTO digest FROM app.connect_challenges AS c
      WHERE c.id = credential_put.taken_challenge_id AND c.workspace_id = credential_put.workspace_id
        AND c.consumed_at IS NOT NULL AND c.ciphertext IS NOT NULL;
    IF digest IS NULL THEN
      RAISE EXCEPTION 'credential_put: refused' USING ERRCODE = '42501';
    END IF;
  END IF;
  SELECT k.generation INTO current_generation FROM app.channel_credentials AS k
    WHERE k.workspace_id = credential_put.workspace_id AND k.channel_id = credential_put.channel_id
      AND k.kind = credential_put.secret_kind AND k.state IN ('active', 'read_only') FOR UPDATE;
  IF coalesce(current_generation, 0) <> credential_put.expected_generation THEN
    RAISE EXCEPTION 'credential_put: not the next generation' USING ERRCODE = 'SH409';
  END IF;
  INSERT INTO app.channel_credentials (workspace_id, channel_id, generation, kind, format_version, key_id, iv,
      ciphertext, auth_tag, wrap_iv, wrap_tag, wrapped_dek, access_expires_at, refresh_expires_at,
      refresh_token_digest, bot_digest)
    VALUES (credential_put.workspace_id, credential_put.channel_id, credential_put.expected_generation + 1,
      credential_put.secret_kind, credential_put.format_version, credential_put.key_id, credential_put.iv,
      credential_put.ciphertext, credential_put.auth_tag, credential_put.wrap_iv, credential_put.wrap_tag,
      credential_put.wrapped_dek, credential_put.access_expires_at, credential_put.refresh_expires_at,
      credential_put.refresh_token_digest, digest)
    ON CONFLICT (workspace_id, channel_id, kind) WHERE state IN ('active', 'read_only') DO UPDATE SET
      generation = EXCLUDED.generation, state = 'active', format_version = EXCLUDED.format_version,
      key_id = EXCLUDED.key_id, iv = EXCLUDED.iv, ciphertext = EXCLUDED.ciphertext, auth_tag = EXCLUDED.auth_tag,
      wrap_iv = EXCLUDED.wrap_iv, wrap_tag = EXCLUDED.wrap_tag, wrapped_dek = EXCLUDED.wrapped_dek,
      access_expires_at = EXCLUDED.access_expires_at, refresh_expires_at = EXCLUDED.refresh_expires_at,
      refresh_token_digest = EXCLUDED.refresh_token_digest, bot_digest = EXCLUDED.bot_digest, refreshing_until = NULL,
      refresh_owner = NULL, refresh_attempt_digest = NULL, refresh_attempt_outcome = NULL;
  IF credential_put.taken_challenge_id IS NOT NULL THEN
    UPDATE app.connect_challenges AS c SET format_version = NULL, key_id = NULL, iv = NULL, ciphertext = NULL,
        auth_tag = NULL, wrap_iv = NULL, wrap_tag = NULL, wrapped_dek = NULL
      WHERE c.id = credential_put.taken_challenge_id;
  END IF;
  UPDATE app.channels AS c SET token_expires_at = credential_put.access_expires_at
    WHERE c.workspace_id = credential_put.workspace_id AND c.id = credential_put.channel_id;
  -- An administrator's disable outlives a reconnect: only enable lifts it.
  UPDATE app.channels AS c SET connection_state = 'connected', state_reason = NULL, reconnect_deadline = NULL,
      disconnected_at = NULL
    WHERE c.workspace_id = credential_put.workspace_id AND c.id = credential_put.channel_id
      AND c.connection_state <> 'disabled';
  PERFORM app.channel_health_record(credential_put.workspace_id, credential_put.channel_id, NULL,
    credential_put.manifest_digest, credential_put.api_version, credential_put.sunset_at, credential_put.capabilities,
    credential_put.limits);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.credential_put(workspace_id uuid, channel_id uuid, expected_generation integer, format_version integer, key_id text, iv bytea, ciphertext bytea, auth_tag bytea, wrap_iv bytea, wrap_tag bytea, wrapped_dek bytea, access_expires_at timestamp with time zone, refresh_expires_at timestamp with time zone, refresh_token_digest text, manifest_digest text, api_version text, sunset_at timestamp with time zone, capabilities jsonb, limits jsonb, request_id text, ip_hmac bytea, secret_kind text, taken_challenge_id uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.credential_refresh_begin(workspace_id uuid, channel_id uuid, lease_owner text, lease_seconds integer) RETURNS TABLE(won boolean, fencing integer, generation integer, refresh_token_digest text, prior_attempt_digest text, prior_attempt_outcome text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  cur record;
  fence integer;
  leased boolean;
BEGIN
  PERFORM set_config('app.job_purpose', 'credential_refresh_begin', true);
  PERFORM app.credential_caller(credential_refresh_begin.workspace_id);
  IF credential_refresh_begin.lease_seconds IS NULL OR credential_refresh_begin.lease_seconds NOT BETWEEN 5 AND 300
     OR credential_refresh_begin.lease_owner IS NULL
     OR char_length(credential_refresh_begin.lease_owner) NOT BETWEEN 1 AND 64 THEN
    RAISE EXCEPTION 'credential_refresh_begin: the lease must be 5 to 300 seconds and have an owner' USING ERRCODE = '22023';
  END IF;
  SELECT k.generation, k.refresh_token_digest, k.refresh_fencing, k.refreshing_until, k.refresh_attempt_digest,
      k.refresh_attempt_outcome INTO cur
    FROM app.channel_credentials AS k
    WHERE k.workspace_id = credential_refresh_begin.workspace_id AND k.channel_id = credential_refresh_begin.channel_id
      AND k.kind = 'channel_token' AND k.state = 'active' FOR UPDATE;
  IF NOT FOUND THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN;
  END IF;
  leased := cur.refreshing_until IS NOT NULL AND cur.refreshing_until > clock_timestamp();
  fence := cur.refresh_fencing;
  IF NOT leased THEN
    UPDATE app.channel_credentials AS k SET refreshing_until = clock_timestamp()
          + make_interval(secs => credential_refresh_begin.lease_seconds),
        refresh_owner = credential_refresh_begin.lease_owner, refresh_fencing = k.refresh_fencing + 1,
        refresh_attempt_digest = k.refresh_token_digest, refresh_attempt_outcome = 'unknown'
      WHERE k.workspace_id = credential_refresh_begin.workspace_id AND k.channel_id = credential_refresh_begin.channel_id
        AND k.kind = 'channel_token' AND k.state = 'active'
      RETURNING k.refresh_fencing INTO fence;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN QUERY SELECT NOT leased, fence, cur.generation, cur.refresh_token_digest, cur.refresh_attempt_digest,
    cur.refresh_attempt_outcome;
END
$$;

ALTER FUNCTION app.credential_refresh_begin(workspace_id uuid, channel_id uuid, lease_owner text, lease_seconds integer) OWNER TO shoutory_definer;

CREATE FUNCTION app.credential_refresh_commit(workspace_id uuid, channel_id uuid, expected_digest text, expected_generation integer, expected_fencing integer, format_version integer, key_id text, iv bytea, ciphertext bytea, auth_tag bytea, wrap_iv bytea, wrap_tag bytea, wrapped_dek bytea, access_expires_at timestamp with time zone, refresh_expires_at timestamp with time zone, refresh_token_digest text) RETURNS TABLE(landed boolean, generation integer)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  new_generation integer;
  did_land boolean;
BEGIN
  PERFORM set_config('app.job_purpose', 'credential_refresh_commit', true);
  PERFORM app.credential_caller(credential_refresh_commit.workspace_id);
  PERFORM 1 FROM app.channels AS c
    WHERE c.workspace_id = credential_refresh_commit.workspace_id AND c.id = credential_refresh_commit.channel_id
    FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'credential_refresh_commit: refused' USING ERRCODE = '42501';
  END IF;
  UPDATE app.channel_credentials AS k SET generation = k.generation + 1,
      format_version = credential_refresh_commit.format_version, key_id = credential_refresh_commit.key_id,
      iv = credential_refresh_commit.iv, ciphertext = credential_refresh_commit.ciphertext,
      auth_tag = credential_refresh_commit.auth_tag, wrap_iv = credential_refresh_commit.wrap_iv,
      wrap_tag = credential_refresh_commit.wrap_tag, wrapped_dek = credential_refresh_commit.wrapped_dek,
      access_expires_at = credential_refresh_commit.access_expires_at,
      refresh_expires_at = credential_refresh_commit.refresh_expires_at,
      refresh_token_digest = credential_refresh_commit.refresh_token_digest,
      refreshing_until = CASE WHEN k.refresh_fencing = credential_refresh_commit.expected_fencing THEN NULL
        ELSE k.refreshing_until END,
      refresh_owner = CASE WHEN k.refresh_fencing = credential_refresh_commit.expected_fencing THEN NULL
        ELSE k.refresh_owner END,
      refresh_attempt_outcome = CASE WHEN k.refresh_fencing = credential_refresh_commit.expected_fencing THEN 'ok'
        ELSE k.refresh_attempt_outcome END
    WHERE k.workspace_id = credential_refresh_commit.workspace_id AND k.channel_id = credential_refresh_commit.channel_id
      AND k.kind = 'channel_token' AND k.state = 'active'
      AND k.refresh_token_digest = credential_refresh_commit.expected_digest
      AND k.generation = credential_refresh_commit.expected_generation
    RETURNING k.generation INTO new_generation;
  did_land := FOUND;
  IF did_land THEN
    UPDATE app.channels AS c SET token_expires_at = credential_refresh_commit.access_expires_at
      WHERE c.workspace_id = credential_refresh_commit.workspace_id AND c.id = credential_refresh_commit.channel_id;
  ELSE
    SELECT k.generation INTO new_generation FROM app.channel_credentials AS k
      WHERE k.workspace_id = credential_refresh_commit.workspace_id AND k.channel_id = credential_refresh_commit.channel_id
        AND k.kind = 'channel_token' AND k.state = 'active';
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN QUERY SELECT did_land, new_generation;
END
$$;

ALTER FUNCTION app.credential_refresh_commit(workspace_id uuid, channel_id uuid, expected_digest text, expected_generation integer, expected_fencing integer, format_version integer, key_id text, iv bytea, ciphertext bytea, auth_tag bytea, wrap_iv bytea, wrap_tag bytea, wrapped_dek bytea, access_expires_at timestamp with time zone, refresh_expires_at timestamp with time zone, refresh_token_digest text) OWNER TO shoutory_definer;

CREATE FUNCTION app.credential_refresh_fail(workspace_id uuid, channel_id uuid, expected_digest text, expected_fencing integer, outcome text, state_reason text) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  org uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'credential_refresh_fail', true);
  PERFORM app.credential_caller(credential_refresh_fail.workspace_id);
  IF credential_refresh_fail.outcome IS NULL OR credential_refresh_fail.outcome NOT IN ('unknown', 'failed')
     OR credential_refresh_fail.state_reason NOT IN ('revoked_confirmed', 'refresh_token_rotated_unknown') THEN
    RAISE EXCEPTION 'credential_refresh_fail: unknown outcome or state reason' USING ERRCODE = '22023';
  END IF;
  PERFORM 1 FROM app.channels AS c
    WHERE c.workspace_id = credential_refresh_fail.workspace_id AND c.id = credential_refresh_fail.channel_id
    FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'credential_refresh_fail: refused' USING ERRCODE = '42501';
  END IF;
  UPDATE app.channel_credentials AS k SET refresh_attempt_outcome = credential_refresh_fail.outcome,
      refreshing_until = NULL, refresh_owner = NULL
    WHERE k.workspace_id = credential_refresh_fail.workspace_id AND k.channel_id = credential_refresh_fail.channel_id
      AND k.kind = 'channel_token' AND k.state = 'active'
      AND k.refresh_token_digest = credential_refresh_fail.expected_digest
      AND k.refresh_fencing = credential_refresh_fail.expected_fencing;
  IF NOT FOUND THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN 'changed';
  END IF;
  IF credential_refresh_fail.state_reason IS NOT NULL THEN
    UPDATE app.channels AS c SET connection_state = 'needs_reconnect',
        state_reason = credential_refresh_fail.state_reason,
        reconnect_deadline = coalesce(c.reconnect_deadline, clock_timestamp() + interval '30 days')
      WHERE c.workspace_id = credential_refresh_fail.workspace_id AND c.id = credential_refresh_fail.channel_id
        AND c.connection_state = 'connected';
    IF FOUND THEN
      SELECT w.organization_id INTO org FROM app.workspaces AS w WHERE w.id = credential_refresh_fail.workspace_id;
      PERFORM app.audit_append(credential_refresh_fail.workspace_id, org, coalesce(app.principal_kind(), 'job'),
        coalesce(app.principal_id()::text, 'job'), 'channel.reconnect_needed', 'channel',
        credential_refresh_fail.channel_id::text, NULL, NULL,
        jsonb_build_object('reason', credential_refresh_fail.state_reason));
    END IF;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN 'applied';
END
$$;

ALTER FUNCTION app.credential_refresh_fail(workspace_id uuid, channel_id uuid, expected_digest text, expected_fencing integer, outcome text, state_reason text) OWNER TO shoutory_definer;

CREATE FUNCTION app.credentials_revoking_stale(p_age interval) RETURNS TABLE(workspace_id uuid, channel_id uuid, provider_id text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM app.ledger_caller();
  PERFORM set_config('app.job_purpose', 'credentials_revoking_stale', true);
  RETURN QUERY
    SELECT k.workspace_id, k.channel_id, c.provider_id FROM app.channel_credentials AS k
      JOIN app.channels AS c ON c.workspace_id = k.workspace_id AND c.id = k.channel_id
      WHERE k.state = 'revoking' AND k.revoking_since <= clock_timestamp() - p_age
      ORDER BY k.id LIMIT 100;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.credentials_revoking_stale(p_age interval) OWNER TO shoutory_definer;

CREATE FUNCTION app.due_token_refreshes(lim integer, margin_seconds integer) RETURNS TABLE(workspace_id uuid, channel_id uuid)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'credential_refresh' THEN
    RAISE EXCEPTION 'due_token_refreshes: refused' USING ERRCODE = '42501';
  END IF;
  IF lim IS NULL OR lim NOT BETWEEN 1 AND 500 OR margin_seconds IS NULL OR margin_seconds NOT BETWEEN 60 AND 3600 THEN
    RAISE EXCEPTION 'due_token_refreshes: the limit is 1 to 500 and the margin 60 to 3600 seconds' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'due_token_refreshes', true);
  RETURN QUERY
    WITH picked AS (
      SELECT k.id
        FROM app.channel_credentials AS k
        JOIN app.channels AS c ON c.workspace_id = k.workspace_id AND c.id = k.channel_id
        WHERE k.kind = 'channel_token' AND k.state = 'active' AND c.connection_state = 'connected'
          AND k.refresh_token_digest IS NOT NULL
          AND k.access_expires_at <= clock_timestamp() + make_interval(secs => due_token_refreshes.margin_seconds)
          AND (k.refreshing_until IS NULL OR k.refreshing_until <= clock_timestamp())
        ORDER BY k.refresh_swept_at NULLS FIRST, k.access_expires_at
        LIMIT due_token_refreshes.lim
        FOR UPDATE OF k SKIP LOCKED
    )
    UPDATE app.channel_credentials AS k SET refresh_swept_at = clock_timestamp()
      FROM picked WHERE k.id = picked.id
      RETURNING k.workspace_id, k.channel_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.due_token_refreshes(lim integer, margin_seconds integer) OWNER TO shoutory_definer;

CREATE FUNCTION app.instance_app_get(p_ws uuid, p_provider text, p_host text, p_scopes text) RETURNS TABLE(id uuid, client_id text, format_version integer, key_id text, iv bytea, ciphertext bytea, auth_tag bytea, wrap_iv bytea, wrap_tag bytea, wrapped_dek bytea, generation integer)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  allowed boolean;
BEGIN
  PERFORM set_config('app.job_purpose', 'instance_app_get', true);
  allowed := CASE app.principal_kind()
    WHEN 'user' THEN caller IS NOT NULL AND app.has_permission(p_ws, caller, 'channels.manage')
    WHEN 'job' THEN coalesce(p_ws = ANY (app.ws_ids()), false)
    ELSE false END;
  IF NOT allowed THEN
    RAISE EXCEPTION 'instance_app_get: refused' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT a.id, a.client_id, a.secret_format_version, a.secret_key_id, a.secret_iv, a.secret_ciphertext,
        a.secret_auth_tag, a.secret_wrap_iv, a.secret_wrap_tag, a.secret_wrapped_dek, a.secret_generation
      FROM app.provider_instance_apps AS a
      WHERE a.provider_id = p_provider AND a.instance_host = p_host AND a.scopes = p_scopes;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.instance_app_get(p_ws uuid, p_provider text, p_host text, p_scopes text) OWNER TO shoutory_definer;

CREATE FUNCTION app.instance_app_put(p_id uuid, p_ws uuid, p_provider text, p_host text, p_scopes text, p_client_id text, format_version integer, key_id text, iv bytea, ciphertext bytea, auth_tag bytea, wrap_iv bytea, wrap_tag bytea, wrapped_dek bytea, p_replaces text) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  written integer;
  removed integer := 0;
  org uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'instance_app_put', true);
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL
     OR NOT app.has_permission(p_ws, caller, 'channels.manage') THEN
    RAISE EXCEPTION 'instance_app_put: refused' USING ERRCODE = '42501';
  END IF;
  IF p_scopes IS NULL THEN
    RAISE EXCEPTION 'instance_app_put needs a scope set' USING ERRCODE = '22023';
  END IF;
  IF p_replaces IS NOT NULL THEN
    DELETE FROM app.provider_instance_apps AS a
      WHERE a.provider_id = p_provider AND a.instance_host = p_host AND a.scopes = p_scopes
        AND a.client_id = p_replaces;
    GET DIAGNOSTICS removed = ROW_COUNT;
  END IF;
  INSERT INTO app.provider_instance_apps (id, provider_id, instance_host, scopes, client_id, secret_ciphertext,
      secret_iv, secret_auth_tag, secret_wrap_iv, secret_wrap_tag, secret_wrapped_dek, secret_key_id,
      secret_format_version, secret_generation)
    VALUES (p_id, p_provider, p_host, p_scopes, p_client_id, instance_app_put.ciphertext, instance_app_put.iv,
      instance_app_put.auth_tag, instance_app_put.wrap_iv, instance_app_put.wrap_tag, instance_app_put.wrapped_dek,
      instance_app_put.key_id, instance_app_put.format_version, 1)
    ON CONFLICT (provider_id, instance_host, scopes) DO NOTHING;
  GET DIAGNOSTICS written = ROW_COUNT;
  -- Audit is last in lock order. A put that lost changed nothing and appends nothing; the row never carries the client
  -- secret.
  IF written = 1 THEN
    SELECT w.organization_id INTO org FROM app.workspaces AS w WHERE w.id = p_ws;
    PERFORM app.audit_append(p_ws, org, 'user', caller::text,
      CASE WHEN removed = 1 THEN 'instance.app_replaced' ELSE 'instance.app_stored' END, 'instance_app', p_id::text,
      NULL, NULL, jsonb_build_object('provider_id', p_provider, 'instance_host', p_host));
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN written = 1;
END
$$;

ALTER FUNCTION app.instance_app_put(p_id uuid, p_ws uuid, p_provider text, p_host text, p_scopes text, p_client_id text, format_version integer, key_id text, iv bytea, ciphertext bytea, auth_tag bytea, wrap_iv bytea, wrap_tag bytea, wrapped_dek bytea, p_replaces text) OWNER TO shoutory_definer;

CREATE FUNCTION app.instance_apps_reseal_batch(lim integer, active_key_id text, after_id uuid) RETURNS TABLE(id uuid, secret_generation integer, secret_format_version integer, secret_key_id text, secret_iv bytea, secret_ciphertext bytea, secret_auth_tag bytea, secret_wrap_iv bytea, secret_wrap_tag bytea, secret_wrapped_dek bytea)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF lim IS NULL OR lim NOT BETWEEN 1 AND 500 OR instance_apps_reseal_batch.active_key_id IS NULL THEN
    RAISE EXCEPTION 'instance_apps_reseal_batch refuses this limit or key id' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'instance_apps_reseal_batch', true);
  RETURN QUERY
    SELECT a.id, a.secret_generation, a.secret_format_version, a.secret_key_id, a.secret_iv, a.secret_ciphertext,
        a.secret_auth_tag, a.secret_wrap_iv, a.secret_wrap_tag, a.secret_wrapped_dek
      FROM app.provider_instance_apps AS a
      WHERE a.secret_key_id <> instance_apps_reseal_batch.active_key_id AND (after_id IS NULL OR a.id > after_id)
      ORDER BY a.id LIMIT lim;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.instance_apps_reseal_batch(lim integer, active_key_id text, after_id uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.instance_apps_reseal_write(p_id uuid, p_generation integer, p_ciphertext bytea, p_iv bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_key_id text, p_format_version integer) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  written integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'instance_apps_reseal_write', true);
  UPDATE app.provider_instance_apps AS a SET secret_ciphertext = p_ciphertext, secret_iv = p_iv,
      secret_auth_tag = p_auth_tag, secret_wrap_iv = p_wrap_iv, secret_wrap_tag = p_wrap_tag,
      secret_wrapped_dek = p_wrapped_dek, secret_key_id = p_key_id, secret_format_version = p_format_version,
      secret_generation = p_generation + 1
    WHERE a.id = p_id AND a.secret_generation = p_generation;
  GET DIAGNOSTICS written = ROW_COUNT;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN written = 1;
END
$$;

ALTER FUNCTION app.instance_apps_reseal_write(p_id uuid, p_generation integer, p_ciphertext bytea, p_iv bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_key_id text, p_format_version integer) OWNER TO shoutory_definer;

CREATE FUNCTION app.mention_cache_put(workspace_id uuid, channel_id uuid, entries jsonb) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $_$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  state text;
  written integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'mention_cache_put', true);
  PERFORM app.media_caller(mention_cache_put.workspace_id, 3, false);
  IF jsonb_typeof(mention_cache_put.entries) IS DISTINCT FROM 'array'
      OR jsonb_array_length(mention_cache_put.entries) > 10 THEN
    RAISE EXCEPTION 'mention_cache: at most 10 entries' USING ERRCODE = '22023';
  END IF;
  SELECT c.connection_state INTO state FROM app.channels AS c
    WHERE c.workspace_id = mention_cache_put.workspace_id AND c.id = mention_cache_put.channel_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'mention_cache: refused' USING ERRCODE = '42501';
  END IF;
  IF state <> 'connected' THEN
    RAISE EXCEPTION 'mention_cache: channel_not_connected' USING ERRCODE = 'SH409';
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(mention_cache_put.entries) AS e (item)
      WHERE jsonb_typeof(e.item) <> 'object'
        OR jsonb_typeof(e.item -> 'provider_user_id') IS DISTINCT FROM 'string'
        OR jsonb_typeof(e.item -> 'handle') IS DISTINCT FROM 'string'
        OR jsonb_typeof(coalesce(e.item -> 'display_name', '""'::jsonb)) <> 'string'
        OR char_length(e.item ->> 'provider_user_id') NOT BETWEEN 1 AND 128
        OR char_length(e.item ->> 'handle') > 318
        OR (e.item ->> 'handle') !~ '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}(@[A-Za-z0-9.-]{1,253})?$'
        OR char_length(coalesce(e.item ->> 'display_name', '')) > 200) THEN
    RAISE EXCEPTION 'mention_cache: an entry is out of bounds' USING ERRCODE = '22023';
  END IF;
  INSERT INTO app.mention_cache (workspace_id, channel_id, provider_user_id, handle, display_name, fetched_at)
    SELECT mention_cache_put.workspace_id, mention_cache_put.channel_id, d.provider_user_id, d.handle,
        d.display_name, clock_timestamp()
      FROM (SELECT DISTINCT ON (e.item ->> 'provider_user_id') e.item ->> 'provider_user_id' AS provider_user_id,
              e.item ->> 'handle' AS handle, coalesce(e.item ->> 'display_name', '') AS display_name
            FROM jsonb_array_elements(mention_cache_put.entries) WITH ORDINALITY AS e (item, pos)
            ORDER BY e.item ->> 'provider_user_id', e.pos) AS d
      ORDER BY d.provider_user_id
    ON CONFLICT ON CONSTRAINT mention_cache_pkey DO UPDATE
      SET handle = excluded.handle, display_name = excluded.display_name, fetched_at = excluded.fetched_at;
  GET DIAGNOSTICS written = ROW_COUNT;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN written;
END
$_$;

ALTER FUNCTION app.mention_cache_put(workspace_id uuid, channel_id uuid, entries jsonb) OWNER TO shoutory_definer;

CREATE FUNCTION app.oauth_flow_put(flow_id uuid, workspace_id uuid, provider_id text, state_hash bytea, channel_id uuid, instance_host text, format_version integer, key_id text, iv bytea, ciphertext bytea, auth_tag bytea, wrap_iv bytea, wrap_tag bytea, wrapped_dek bytea, request_uri text) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
BEGIN
  PERFORM set_config('app.job_purpose', 'oauth_flow_put', true);
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL
     OR NOT app.has_permission(oauth_flow_put.workspace_id, caller, 'channels.manage') THEN
    RAISE EXCEPTION 'oauth_flow_put: refused' USING ERRCODE = '42501';
  END IF;
  IF oauth_flow_put.flow_id IS NULL THEN
    RAISE EXCEPTION 'oauth_flow_put: the flow id is required' USING ERRCODE = '22023';
  END IF;
  IF oauth_flow_put.channel_id IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM app.channels AS c
       WHERE c.workspace_id = oauth_flow_put.workspace_id AND c.id = oauth_flow_put.channel_id
         AND c.provider_id = oauth_flow_put.provider_id) THEN
    RAISE EXCEPTION 'oauth_flow_put: refused' USING ERRCODE = '42501';
  END IF;
  INSERT INTO app.oauth_flows (id, workspace_id, user_id, channel_id, instance_host, provider_id, state_hash,
      format_version, key_id, iv, ciphertext, auth_tag, wrap_iv, wrap_tag, wrapped_dek, request_uri, expires_at)
    VALUES (oauth_flow_put.flow_id, oauth_flow_put.workspace_id, caller, oauth_flow_put.channel_id,
      oauth_flow_put.instance_host, oauth_flow_put.provider_id, oauth_flow_put.state_hash,
      oauth_flow_put.format_version, oauth_flow_put.key_id, oauth_flow_put.iv, oauth_flow_put.ciphertext,
      oauth_flow_put.auth_tag, oauth_flow_put.wrap_iv, oauth_flow_put.wrap_tag, oauth_flow_put.wrapped_dek,
      oauth_flow_put.request_uri, clock_timestamp() + interval '10 minutes');
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN oauth_flow_put.flow_id;
END
$$;

ALTER FUNCTION app.oauth_flow_put(flow_id uuid, workspace_id uuid, provider_id text, state_hash bytea, channel_id uuid, instance_host text, format_version integer, key_id text, iv bytea, ciphertext bytea, auth_tag bytea, wrap_iv bytea, wrap_tag bytea, wrapped_dek bytea, request_uri text) OWNER TO shoutory_definer;

CREATE FUNCTION app.oauth_flow_take(state_digest bytea, want_provider text, want_host text, request_id text, ip_hmac bytea) RETURNS TABLE(outcome text, flow_id uuid, workspace_id uuid, user_id uuid, channel_id uuid, instance_host text, request_uri text, format_version integer, key_id text, iv bytea, ciphertext bytea, auth_tag bytea, wrap_iv bytea, wrap_tag bytea, wrapped_dek bytea)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  hit record;
  seen record;
  kind text;
  audit_ws uuid;
  audit_flow uuid;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL THEN
    RAISE EXCEPTION 'oauth_flow_take: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'oauth_flow_take', true);
  WITH spent AS (
    UPDATE app.oauth_flows AS f SET consumed_at = clock_timestamp()
      WHERE f.state_hash = oauth_flow_take.state_digest AND f.consumed_at IS NULL AND f.share_link_id IS NULL
      RETURNING f.*),
  counted AS (SELECT count(*)::integer AS n FROM spent)
  SELECT counted.n, s.* INTO hit FROM counted LEFT JOIN spent AS s ON true LIMIT 1;
  IF hit.n = 0 THEN
    SELECT count(*)::integer AS n, count(*) FILTER (WHERE f.share_link_id IS NOT NULL)::integer AS links,
        (array_agg(f.workspace_id))[1] AS ws, (array_agg(f.id))[1] AS flow INTO seen
      FROM app.oauth_flows AS f WHERE f.state_hash = oauth_flow_take.state_digest;
    kind := CASE WHEN seen.n = 0 THEN 'unknown_state' WHEN seen.links = seen.n THEN 'link_flow' ELSE 'consumed' END;
    IF seen.n = 1 THEN audit_ws := seen.ws; audit_flow := seen.flow; END IF;
  ELSIF hit.n > 1 THEN
    kind := 'ambiguous';
  ELSE
    audit_ws := hit.workspace_id;
    audit_flow := hit.id;
    kind := CASE
      WHEN hit.expires_at <= clock_timestamp() THEN 'expired'
      WHEN hit.provider_id <> oauth_flow_take.want_provider THEN 'wrong_provider'
      WHEN hit.instance_host IS DISTINCT FROM oauth_flow_take.want_host THEN 'wrong_instance_host'
      WHEN hit.user_id IS DISTINCT FROM caller THEN 'wrong_user'
      WHEN NOT app.has_permission(hit.workspace_id, caller, 'channels.manage') THEN 'not_admin'
      WHEN EXISTS (SELECT 1 FROM app.workspaces AS w WHERE w.id = hit.workspace_id AND w.archived_at IS NOT NULL)
        THEN 'workspace_archived'
      ELSE 'ok' END;
  END IF;
  IF kind = 'ok' THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN QUERY SELECT kind, hit.id, hit.workspace_id, hit.user_id, hit.channel_id, hit.instance_host,
      hit.request_uri, hit.format_version, hit.key_id, hit.iv, hit.ciphertext, hit.auth_tag, hit.wrap_iv, hit.wrap_tag,
      hit.wrapped_dek;
    RETURN;
  END IF;
  IF kind <> 'link_flow' THEN
    PERFORM app.audit_append(audit_ws, (SELECT w.organization_id FROM app.workspaces AS w WHERE w.id = audit_ws),
      'user', caller::text, 'channel.connect_refused', 'oauth_flow', coalesce(audit_flow::text, 'unknown'),
      oauth_flow_take.request_id, oauth_flow_take.ip_hmac, jsonb_build_object('outcome', kind));
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN QUERY SELECT kind, NULL::uuid, NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::integer,
    NULL::text, NULL::bytea, NULL::bytea, NULL::bytea, NULL::bytea, NULL::bytea, NULL::bytea;
END
$$;

ALTER FUNCTION app.oauth_flow_take(state_digest bytea, want_provider text, want_host text, request_id text, ip_hmac bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.provider_app_ensure(p_workspace_id uuid, p_id uuid, p_provider text, p_client_id text, p_redirect_uri text, p_format_version integer, p_key_id text, p_iv bytea, p_ciphertext bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea) RETURNS TABLE(id uuid, client_id text, redirect_uri text, format_version integer, key_id text, iv bytea, ciphertext bytea, auth_tag bytea, wrap_iv bytea, wrap_tag bytea, wrapped_dek bytea, generation integer)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  kind constant text := app.principal_kind();
BEGIN
  PERFORM set_config('app.job_purpose', 'provider_app_ensure', true);
  -- A job reads and makes the app for the instance; a person does so only with channels.manage in the workspace they name.
  IF kind IS DISTINCT FROM 'job' AND (kind IS DISTINCT FROM 'user' OR app.principal_id() IS NULL
       OR p_workspace_id IS NULL
       OR NOT app.has_permission(p_workspace_id, app.principal_id(), 'channels.manage')) THEN
    RAISE EXCEPTION 'provider_app_ensure: refused' USING ERRCODE = '42501';
  END IF;
  IF p_id IS NOT NULL THEN
    INSERT INTO app.provider_apps (id, provider_id, environment, client_id, redirect_uri, secret_format_version,
        secret_key_id, secret_iv, secret_ciphertext, secret_auth_tag, secret_wrap_iv, secret_wrap_tag,
        secret_wrapped_dek, secret_generation)
      VALUES (p_id, p_provider, 'production', p_client_id, p_redirect_uri, p_format_version, p_key_id, p_iv,
        p_ciphertext, p_auth_tag, p_wrap_iv, p_wrap_tag, p_wrapped_dek, 1)
      ON CONFLICT (provider_id, environment) WHERE active DO NOTHING;
  END IF;
  RETURN QUERY
    SELECT a.id, a.client_id, a.redirect_uri, a.secret_format_version, a.secret_key_id, a.secret_iv,
        a.secret_ciphertext, a.secret_auth_tag, a.secret_wrap_iv, a.secret_wrap_tag, a.secret_wrapped_dek,
        a.secret_generation
      FROM app.provider_apps AS a
      WHERE a.provider_id = p_provider AND a.environment = 'production' AND a.active;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.provider_app_ensure(p_workspace_id uuid, p_id uuid, p_provider text, p_client_id text, p_redirect_uri text, p_format_version integer, p_key_id text, p_iv bytea, p_ciphertext bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.provider_apps_reseal_batch(lim integer, active_key_id text, after_id uuid) RETURNS TABLE(id uuid, secret_generation integer, secret_format_version integer, secret_key_id text, secret_iv bytea, secret_ciphertext bytea, secret_auth_tag bytea, secret_wrap_iv bytea, secret_wrap_tag bytea, secret_wrapped_dek bytea)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF lim IS NULL OR lim NOT BETWEEN 1 AND 500 OR provider_apps_reseal_batch.active_key_id IS NULL THEN
    RAISE EXCEPTION 'provider_apps_reseal_batch refuses this limit or key id' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'provider_apps_reseal_batch', true);
  RETURN QUERY
    SELECT a.id, a.secret_generation, a.secret_format_version, a.secret_key_id, a.secret_iv, a.secret_ciphertext,
        a.secret_auth_tag, a.secret_wrap_iv, a.secret_wrap_tag, a.secret_wrapped_dek
      FROM app.provider_apps AS a
      WHERE a.secret_key_id <> provider_apps_reseal_batch.active_key_id AND (after_id IS NULL OR a.id > after_id)
      ORDER BY a.id LIMIT lim;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.provider_apps_reseal_batch(lim integer, active_key_id text, after_id uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.provider_apps_reseal_write(p_id uuid, p_generation integer, p_ciphertext bytea, p_iv bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_key_id text, p_format_version integer) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  written integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'provider_apps_reseal_write', true);
  UPDATE app.provider_apps AS a SET secret_ciphertext = p_ciphertext, secret_iv = p_iv,
      secret_auth_tag = p_auth_tag, secret_wrap_iv = p_wrap_iv, secret_wrap_tag = p_wrap_tag,
      secret_wrapped_dek = p_wrapped_dek, secret_key_id = p_key_id, secret_format_version = p_format_version,
      secret_generation = p_generation + 1
    WHERE a.id = p_id AND a.secret_generation = p_generation;
  GET DIAGNOSTICS written = ROW_COUNT;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN written = 1;
END
$$;

ALTER FUNCTION app.provider_apps_reseal_write(p_id uuid, p_generation integer, p_ciphertext bytea, p_iv bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_key_id text, p_format_version integer) OWNER TO shoutory_definer;

RESET ROLE;
CREATE TABLE app.bot_claims (
    bot_digest bytea NOT NULL,
    workspace_id uuid NOT NULL,
    update_offset bigint DEFAULT 0 NOT NULL,
    CONSTRAINT bot_claims_bot_digest_check CHECK ((octet_length(bot_digest) = 32)),
    CONSTRAINT bot_claims_update_offset_check CHECK ((update_offset >= 0))
);

ALTER TABLE ONLY app.bot_claims FORCE ROW LEVEL SECURITY;

ALTER TABLE app.bot_claims OWNER TO shoutory_owner;

CREATE TABLE app.channels (
    id uuid DEFAULT uuidv7() NOT NULL,
    workspace_id uuid NOT NULL,
    provider_id text NOT NULL,
    account_kind text NOT NULL,
    provider_account_id text NOT NULL,
    instance_host text,
    display_name text NOT NULL,
    handle text,
    nickname text,
    avatar text,
    connection_state text DEFAULT 'needs_reconnect'::text NOT NULL,
    state_reason text,
    health text,
    health_checked_at timestamp with time zone,
    disconnected_at timestamp with time zone,
    reconnect_deadline timestamp with time zone,
    token_expires_at timestamp with time zone,
    capability_epoch integer DEFAULT 0 NOT NULL,
    disabled_from_state text,
    connected_via_share_link_id uuid,
    CONSTRAINT channels_account_kind_check CHECK (((char_length(account_kind) >= 1) AND (char_length(account_kind) <= 32))),
    CONSTRAINT channels_avatar_check CHECK (((char_length(avatar) >= 1) AND (char_length(avatar) <= 2048))),
    CONSTRAINT channels_capability_epoch_check CHECK ((capability_epoch >= 0)),
    CONSTRAINT channels_connection_state_check CHECK ((connection_state = ANY (ARRAY['connected'::text, 'needs_reconnect'::text, 'disconnected'::text, 'revoked_by_provider'::text, 'disabled'::text, 'pending_confirmation'::text]))),
    CONSTRAINT channels_disabled_from_state_check CHECK ((disabled_from_state = ANY (ARRAY['connected'::text, 'needs_reconnect'::text, 'disconnected'::text, 'revoked_by_provider'::text]))),
    CONSTRAINT channels_display_name_check CHECK (((char_length(display_name) >= 1) AND (char_length(display_name) <= 256))),
    CONSTRAINT channels_handle_check CHECK (((char_length(handle) >= 1) AND (char_length(handle) <= 256))),
    CONSTRAINT channels_health_check CHECK ((health = ANY (ARRAY['ok'::text, 'degraded'::text, 'failing'::text]))),
    CONSTRAINT channels_instance_host_check CHECK (((char_length(instance_host) >= 1) AND (char_length(instance_host) <= 253))),
    CONSTRAINT channels_nickname_check CHECK (((char_length(nickname) >= 1) AND (char_length(nickname) <= 200))),
    CONSTRAINT channels_provider_account_id_check CHECK (((char_length(provider_account_id) >= 1) AND (char_length(provider_account_id) <= 256))),
    CONSTRAINT channels_provider_id_check CHECK (((char_length(provider_id) >= 1) AND (char_length(provider_id) <= 64))),
    CONSTRAINT channels_state_reason_check CHECK ((state_reason = ANY (ARRAY['admin_disabled'::text, 'entitlement'::text, 'refresh_token_rotated_unknown'::text, 'revoked_confirmed'::text, 'deauthorized'::text, 'provider_app_changed'::text, 'token_expired'::text])))
);

ALTER TABLE ONLY app.channels FORCE ROW LEVEL SECURITY;

ALTER TABLE app.channels OWNER TO shoutory_owner;

CREATE TABLE app.channel_capability_snapshots (
    workspace_id uuid NOT NULL,
    channel_id uuid NOT NULL,
    epoch integer NOT NULL,
    manifest_digest text NOT NULL,
    api_version text NOT NULL,
    sunset_at timestamp with time zone,
    capabilities jsonb NOT NULL,
    limits jsonb NOT NULL,
    observed_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT channel_capability_snapshots_api_version_check CHECK (((char_length(api_version) >= 1) AND (char_length(api_version) <= 64))),
    CONSTRAINT channel_capability_snapshots_capabilities_check CHECK ((octet_length((capabilities)::text) <= 65536)),
    CONSTRAINT channel_capability_snapshots_epoch_check CHECK ((epoch >= 0)),
    CONSTRAINT channel_capability_snapshots_limits_check CHECK ((octet_length((limits)::text) <= 65536)),
    CONSTRAINT channel_capability_snapshots_manifest_digest_check CHECK (((char_length(manifest_digest) >= 1) AND (char_length(manifest_digest) <= 128)))
);

ALTER TABLE ONLY app.channel_capability_snapshots FORCE ROW LEVEL SECURITY;

ALTER TABLE app.channel_capability_snapshots OWNER TO shoutory_owner;

CREATE TABLE app.channel_credentials (
    id uuid DEFAULT uuidv7() NOT NULL,
    workspace_id uuid NOT NULL,
    channel_id uuid NOT NULL,
    generation integer NOT NULL,
    kind text NOT NULL,
    format_version integer NOT NULL,
    key_id text NOT NULL,
    iv bytea NOT NULL,
    ciphertext bytea NOT NULL,
    auth_tag bytea NOT NULL,
    wrap_iv bytea NOT NULL,
    wrap_tag bytea NOT NULL,
    wrapped_dek bytea NOT NULL,
    access_expires_at timestamp with time zone,
    refresh_expires_at timestamp with time zone,
    refresh_token_digest text,
    state text DEFAULT 'active'::text NOT NULL,
    refreshing_until timestamp with time zone,
    refresh_owner text,
    refresh_fencing integer DEFAULT 0 NOT NULL,
    refresh_attempt_digest text,
    refresh_attempt_outcome text,
    refresh_swept_at timestamp with time zone,
    bot_digest bytea,
    revoking_since timestamp with time zone,
    CONSTRAINT channel_credentials_bot_digest_check CHECK ((octet_length(bot_digest) = 32)),
    CONSTRAINT channel_credentials_generation_check CHECK ((generation >= 1)),
    CONSTRAINT channel_credentials_key_id_check CHECK ((key_id ~ '^[a-z0-9-]{1,32}$'::text)),
    CONSTRAINT channel_credentials_kind_check CHECK ((kind = ANY (ARRAY['channel_token'::text, 'bot_token'::text, 'webhook_url'::text]))),
    CONSTRAINT channel_credentials_refresh_attempt_digest_check CHECK (((char_length(refresh_attempt_digest) >= 1) AND (char_length(refresh_attempt_digest) <= 128))),
    CONSTRAINT channel_credentials_refresh_attempt_outcome_check CHECK ((refresh_attempt_outcome = ANY (ARRAY['ok'::text, 'failed'::text, 'unknown'::text]))),
    CONSTRAINT channel_credentials_refresh_fencing_check CHECK ((refresh_fencing >= 0)),
    CONSTRAINT channel_credentials_refresh_owner_check CHECK (((char_length(refresh_owner) >= 1) AND (char_length(refresh_owner) <= 64))),
    CONSTRAINT channel_credentials_refresh_token_digest_check CHECK (((char_length(refresh_token_digest) >= 1) AND (char_length(refresh_token_digest) <= 128))),
    CONSTRAINT channel_credentials_state_check CHECK ((state = ANY (ARRAY['active'::text, 'read_only'::text, 'superseded'::text, 'revoking'::text, 'destroyed'::text])))
);

ALTER TABLE ONLY app.channel_credentials FORCE ROW LEVEL SECURITY;

ALTER TABLE app.channel_credentials OWNER TO shoutory_owner;

CREATE TABLE app.connect_challenges (
    id uuid DEFAULT uuidv7() NOT NULL,
    workspace_id uuid NOT NULL,
    provider_id text NOT NULL,
    code_hash bytea NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    consumed_at timestamp with time zone,
    channel_id uuid,
    format_version integer,
    key_id text,
    iv bytea,
    ciphertext bytea,
    auth_tag bytea,
    wrap_iv bytea,
    wrap_tag bytea,
    wrapped_dek bytea,
    bot_digest bytea,
    matched_chat_id text,
    matched_title text,
    wait_reason text,
    CONSTRAINT connect_challenges_bot_digest_check CHECK ((octet_length(bot_digest) = 32)),
    CONSTRAINT connect_challenges_code_hash_check CHECK ((octet_length(code_hash) = 32)),
    CONSTRAINT connect_challenges_key_id_check CHECK ((key_id ~ '^[a-z0-9-]{1,32}$'::text)),
    CONSTRAINT connect_challenges_matched_chat_check CHECK (((char_length(matched_chat_id) >= 1) AND (char_length(matched_chat_id) <= 64))),
    CONSTRAINT connect_challenges_matched_title_check CHECK ((char_length(matched_title) <= 256)),
    CONSTRAINT connect_challenges_provider_id_check CHECK (((char_length(provider_id) >= 1) AND (char_length(provider_id) <= 64))),
    CONSTRAINT connect_challenges_wait_reason_check CHECK ((wait_reason = 'bot_cannot_post'::text))
);

ALTER TABLE ONLY app.connect_challenges FORCE ROW LEVEL SECURITY;

ALTER TABLE app.connect_challenges OWNER TO shoutory_owner;

CREATE TABLE app.mention_cache (
    workspace_id uuid NOT NULL,
    channel_id uuid NOT NULL,
    provider_user_id text NOT NULL,
    handle text NOT NULL,
    display_name text DEFAULT ''::text NOT NULL,
    fetched_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT mention_cache_display_name_check CHECK ((char_length(display_name) <= 200)),
    CONSTRAINT mention_cache_handle_check CHECK (((char_length(handle) BETWEEN 1 AND 318) AND (handle ~ '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}(@[A-Za-z0-9.-]{1,253})?$'::text))),
    CONSTRAINT mention_cache_provider_user_id_check CHECK (((char_length(provider_user_id) >= 1) AND (char_length(provider_user_id) <= 128)))
);

ALTER TABLE ONLY app.mention_cache FORCE ROW LEVEL SECURITY;

ALTER TABLE app.mention_cache OWNER TO shoutory_owner;

CREATE TABLE app.oauth_flows (
    id uuid DEFAULT uuidv7() NOT NULL,
    workspace_id uuid NOT NULL,
    user_id uuid,
    channel_id uuid,
    instance_host text,
    provider_id text NOT NULL,
    state_hash bytea NOT NULL,
    format_version integer NOT NULL,
    key_id text NOT NULL,
    iv bytea NOT NULL,
    ciphertext bytea NOT NULL,
    auth_tag bytea NOT NULL,
    wrap_iv bytea NOT NULL,
    wrap_tag bytea NOT NULL,
    wrapped_dek bytea NOT NULL,
    request_uri text,
    expires_at timestamp with time zone NOT NULL,
    consumed_at timestamp with time zone,
    share_link_id uuid,
    share_device bytea,
    CONSTRAINT oauth_flows_instance_host_check CHECK (((char_length(instance_host) >= 1) AND (char_length(instance_host) <= 253))),
    CONSTRAINT oauth_flows_key_id_check CHECK ((key_id ~ '^[a-z0-9-]{1,32}$'::text)),
    CONSTRAINT oauth_flows_owner_check CHECK (((user_id IS NULL) <> (share_link_id IS NULL))),
    CONSTRAINT oauth_flows_provider_id_check CHECK (((char_length(provider_id) >= 1) AND (char_length(provider_id) <= 64))),
    CONSTRAINT oauth_flows_request_uri_check CHECK ((char_length(request_uri) <= 2048)),
    CONSTRAINT oauth_flows_share_device_check CHECK ((((share_link_id IS NULL) = (share_device IS NULL)) AND ((share_device IS NULL) OR (octet_length(share_device) = 32)))),
    CONSTRAINT oauth_flows_state_hash_check CHECK ((octet_length(state_hash) = 32))
);

ALTER TABLE ONLY app.oauth_flows FORCE ROW LEVEL SECURITY;

ALTER TABLE app.oauth_flows OWNER TO shoutory_owner;

CREATE TABLE app.provider_apps (
    id uuid DEFAULT uuidv7() NOT NULL,
    provider_id text NOT NULL,
    environment text NOT NULL,
    client_id text NOT NULL,
    redirect_uri text NOT NULL,
    app_token text,
    active boolean DEFAULT true NOT NULL,
    secret_ciphertext bytea NOT NULL,
    secret_iv bytea NOT NULL,
    secret_auth_tag bytea NOT NULL,
    secret_wrap_iv bytea NOT NULL,
    secret_wrap_tag bytea NOT NULL,
    secret_wrapped_dek bytea NOT NULL,
    secret_key_id text NOT NULL,
    secret_format_version integer NOT NULL,
    secret_generation integer NOT NULL,
    CONSTRAINT provider_apps_app_token_check CHECK (((char_length(app_token) >= 16) AND (char_length(app_token) <= 128))),
    CONSTRAINT provider_apps_client_id_check CHECK (((char_length(client_id) >= 1) AND (char_length(client_id) <= 512))),
    CONSTRAINT provider_apps_environment_check CHECK ((environment = ANY (ARRAY['production'::text, 'sandbox'::text]))),
    CONSTRAINT provider_apps_provider_id_check CHECK (((char_length(provider_id) >= 1) AND (char_length(provider_id) <= 64))),
    CONSTRAINT provider_apps_redirect_uri_check CHECK (((char_length(redirect_uri) >= 1) AND (char_length(redirect_uri) <= 2048))),
    CONSTRAINT provider_apps_secret_key_id_check CHECK ((secret_key_id ~ '^[a-z0-9-]{1,32}$'::text))
);

ALTER TABLE ONLY app.provider_apps FORCE ROW LEVEL SECURITY;

ALTER TABLE app.provider_apps OWNER TO shoutory_owner;

CREATE TABLE app.provider_instance_apps (
    id uuid DEFAULT uuidv7() NOT NULL,
    provider_id text NOT NULL,
    instance_host text NOT NULL,
    client_id text NOT NULL,
    secret_ciphertext bytea NOT NULL,
    secret_iv bytea NOT NULL,
    secret_auth_tag bytea NOT NULL,
    secret_wrap_iv bytea NOT NULL,
    secret_wrap_tag bytea NOT NULL,
    secret_wrapped_dek bytea NOT NULL,
    secret_key_id text NOT NULL,
    secret_format_version integer NOT NULL,
    secret_generation integer NOT NULL,
    scopes text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT provider_instance_apps_client_id_check CHECK (((char_length(client_id) >= 1) AND (char_length(client_id) <= 512))),
    CONSTRAINT provider_instance_apps_instance_host_check CHECK (((char_length(instance_host) >= 1) AND (char_length(instance_host) <= 253))),
    CONSTRAINT provider_instance_apps_provider_id_check CHECK (((char_length(provider_id) >= 1) AND (char_length(provider_id) <= 64))),
    CONSTRAINT provider_instance_apps_scopes_check CHECK (((char_length(scopes) >= 1) AND (char_length(scopes) <= 1024))),
    CONSTRAINT provider_instance_apps_secret_key_id_check CHECK ((secret_key_id ~ '^[a-z0-9-]{1,32}$'::text))
);

ALTER TABLE ONLY app.provider_instance_apps FORCE ROW LEVEL SECURITY;

ALTER TABLE app.provider_instance_apps OWNER TO shoutory_owner;

CREATE TABLE app.sync_cursors (
    workspace_id uuid NOT NULL,
    channel_id uuid NOT NULL,
    stream text NOT NULL,
    cursor text NOT NULL,
    synced_at timestamp with time zone,
    next_sync_at timestamp with time zone,
    error_count integer DEFAULT 0 NOT NULL,
    CONSTRAINT sync_cursors_cursor_check CHECK ((char_length(cursor) <= 2048)),
    CONSTRAINT sync_cursors_error_count_check CHECK ((error_count >= 0)),
    CONSTRAINT sync_cursors_stream_check CHECK ((stream = ANY (ARRAY['telegram_updates'::text, 'comments'::text, 'mentions'::text, 'dms'::text, 'metrics'::text, 'import'::text])))
);

ALTER TABLE ONLY app.sync_cursors FORCE ROW LEVEL SECURITY;

ALTER TABLE app.sync_cursors OWNER TO shoutory_owner;

ALTER TABLE ONLY app.bot_claims
    ADD CONSTRAINT bot_claims_pkey PRIMARY KEY (bot_digest);

ALTER TABLE ONLY app.channel_capability_snapshots
    ADD CONSTRAINT channel_capability_snapshots_pkey PRIMARY KEY (workspace_id, channel_id, epoch);

ALTER TABLE ONLY app.channel_credentials
    ADD CONSTRAINT channel_credentials_pkey PRIMARY KEY (id);

ALTER TABLE ONLY app.channels
    ADD CONSTRAINT channels_identity_key UNIQUE (workspace_id, provider_id, provider_account_id);

ALTER TABLE ONLY app.channels
    ADD CONSTRAINT channels_pkey PRIMARY KEY (id);

ALTER TABLE ONLY app.channels
    ADD CONSTRAINT channels_workspace_id_key UNIQUE (workspace_id, id);

ALTER TABLE ONLY app.connect_challenges
    ADD CONSTRAINT connect_challenges_pkey PRIMARY KEY (id);

ALTER TABLE ONLY app.mention_cache
    ADD CONSTRAINT mention_cache_pkey PRIMARY KEY (workspace_id, channel_id, provider_user_id);

ALTER TABLE ONLY app.oauth_flows
    ADD CONSTRAINT oauth_flows_pkey PRIMARY KEY (id);

ALTER TABLE ONLY app.oauth_flows
    ADD CONSTRAINT oauth_flows_workspace_state_key UNIQUE (workspace_id, state_hash);

ALTER TABLE ONLY app.provider_apps
    ADD CONSTRAINT provider_apps_pkey PRIMARY KEY (id);

ALTER TABLE ONLY app.provider_instance_apps
    ADD CONSTRAINT provider_instance_apps_pkey PRIMARY KEY (id);

ALTER TABLE ONLY app.sync_cursors
    ADD CONSTRAINT sync_cursors_pkey PRIMARY KEY (workspace_id, channel_id, stream);

CREATE UNIQUE INDEX channel_credentials_current_key ON app.channel_credentials USING btree (workspace_id, channel_id, kind) WHERE (state = ANY (ARRAY['active'::text, 'read_only'::text]));

CREATE UNIQUE INDEX connect_challenges_bot_open_key ON app.connect_challenges USING btree (bot_digest) WHERE ((consumed_at IS NULL) AND (bot_digest IS NOT NULL));

CREATE UNIQUE INDEX connect_challenges_unspent_key ON app.connect_challenges USING btree (workspace_id, provider_id, code_hash) WHERE (consumed_at IS NULL);

CREATE UNIQUE INDEX provider_apps_active_key ON app.provider_apps USING btree (provider_id, environment) WHERE active;

CREATE UNIQUE INDEX provider_instance_apps_scope_key ON app.provider_instance_apps USING btree (provider_id, instance_host, scopes);

CREATE TRIGGER bot_claim_release AFTER DELETE ON app.channel_credentials FOR EACH ROW EXECUTE FUNCTION app.bot_claim_release();

ALTER TABLE ONLY app.bot_claims
    ADD CONSTRAINT bot_claims_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES app.workspaces(id) ON DELETE CASCADE;

ALTER TABLE ONLY app.channel_capability_snapshots
    ADD CONSTRAINT channel_capability_snapshots_workspace_id_channel_id_fkey FOREIGN KEY (workspace_id, channel_id) REFERENCES app.channels(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY app.channel_credentials
    ADD CONSTRAINT channel_credentials_workspace_id_channel_id_fkey FOREIGN KEY (workspace_id, channel_id) REFERENCES app.channels(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY app.channels
    ADD CONSTRAINT channels_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES app.workspaces(id);

ALTER TABLE ONLY app.connect_challenges
    ADD CONSTRAINT connect_challenges_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES app.workspaces(id) ON DELETE CASCADE;

ALTER TABLE ONLY app.mention_cache
    ADD CONSTRAINT mention_cache_workspace_id_channel_id_fkey FOREIGN KEY (workspace_id, channel_id) REFERENCES app.channels(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY app.oauth_flows
    ADD CONSTRAINT oauth_flows_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth."user"(id) ON DELETE CASCADE;

ALTER TABLE ONLY app.oauth_flows
    ADD CONSTRAINT oauth_flows_workspace_id_channel_id_fkey FOREIGN KEY (workspace_id, channel_id) REFERENCES app.channels(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY app.oauth_flows
    ADD CONSTRAINT oauth_flows_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES app.workspaces(id) ON DELETE CASCADE;

ALTER TABLE ONLY app.sync_cursors
    ADD CONSTRAINT sync_cursors_workspace_id_channel_id_fkey FOREIGN KEY (workspace_id, channel_id) REFERENCES app.channels(workspace_id, id) ON DELETE CASCADE;

CREATE POLICY admit_due_targets_select ON app.channels FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'admit_due_targets'::text));

CREATE POLICY admit_due_targets_update ON app.channels FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'admit_due_targets'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'admit_due_targets'::text));

CREATE POLICY allocate_queue_slot_select ON app.channels FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'allocate_queue_slot'::text));

CREATE POLICY approval_core_select ON app.channels FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'approval_core'::text));

CREATE POLICY approval_core_update ON app.channels FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'approval_core'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'approval_core'::text));

CREATE POLICY bot_claim_insert ON app.bot_claims FOR INSERT TO shoutory_definer WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'bot_claim'::text));

CREATE POLICY bot_claim_release_delete ON app.bot_claims FOR DELETE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'bot_claim_release'::text));

CREATE POLICY bot_claim_release_select ON app.bot_claims FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'bot_claim_release'::text));

CREATE POLICY bot_claim_release_select ON app.channel_credentials FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'bot_claim_release'::text));

CREATE POLICY bot_claim_release_select ON app.connect_challenges FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'bot_claim_release'::text));

CREATE POLICY bot_claim_select ON app.bot_claims FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'bot_claim'::text));

CREATE POLICY bot_claim_select ON app.channel_credentials FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'bot_claim'::text));

CREATE POLICY bot_claim_select ON app.connect_challenges FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'bot_claim'::text));

CREATE POLICY bot_claim_update ON app.bot_claims FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'bot_claim'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'bot_claim'::text));

ALTER TABLE app.bot_claims ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.channel_capability_snapshots ENABLE ROW LEVEL SECURITY;

CREATE POLICY channel_check_begin_select ON app.channels FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'channel_check_begin'::text));

CREATE POLICY channel_check_begin_update ON app.channels FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'channel_check_begin'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'channel_check_begin'::text));

CREATE POLICY channel_connect_insert ON app.channels FOR INSERT TO shoutory_definer WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'channel_connect'::text));

CREATE POLICY channel_connect_select ON app.channel_credentials FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'channel_connect'::text));

CREATE POLICY channel_connect_select ON app.channels FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'channel_connect'::text));

CREATE POLICY channel_connect_select ON app.connect_challenges FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'channel_connect'::text));

CREATE POLICY channel_connect_update ON app.channels FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'channel_connect'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'channel_connect'::text));

ALTER TABLE app.channel_credentials ENABLE ROW LEVEL SECURITY;

CREATE POLICY channel_credentials_reseal_batch_select ON app.channel_credentials FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'channel_credentials_reseal_batch'::text));

CREATE POLICY channel_credentials_reseal_write_select ON app.channel_credentials FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'channel_credentials_reseal_write'::text));

CREATE POLICY channel_credentials_reseal_write_update ON app.channel_credentials FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'channel_credentials_reseal_write'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'channel_credentials_reseal_write'::text));

CREATE POLICY channel_disable_select ON app.channels FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'channel_disable'::text));

CREATE POLICY channel_disable_update ON app.channels FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'channel_disable'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'channel_disable'::text));

CREATE POLICY channel_disconnect_select ON app.channel_credentials FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'channel_disconnect'::text));

CREATE POLICY channel_disconnect_select ON app.channels FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'channel_disconnect'::text));

CREATE POLICY channel_disconnect_update ON app.channel_credentials FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'channel_disconnect'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'channel_disconnect'::text));

CREATE POLICY channel_disconnect_update ON app.channels FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'channel_disconnect'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'channel_disconnect'::text));

CREATE POLICY channel_enable_select ON app.channel_credentials FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'channel_enable'::text));

CREATE POLICY channel_enable_select ON app.channels FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'channel_enable'::text));

CREATE POLICY channel_enable_update ON app.channels FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'channel_enable'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'channel_enable'::text));

CREATE POLICY channel_health_record_delete ON app.channel_capability_snapshots FOR DELETE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'channel_health_record'::text));

CREATE POLICY channel_health_record_insert ON app.channel_capability_snapshots FOR INSERT TO shoutory_definer WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'channel_health_record'::text));

CREATE POLICY channel_health_record_select ON app.channel_capability_snapshots FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'channel_health_record'::text));

CREATE POLICY channel_health_record_select ON app.channels FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'channel_health_record'::text));

CREATE POLICY channel_health_record_update ON app.channels FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'channel_health_record'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'channel_health_record'::text));

CREATE POLICY channel_quota_used_select ON app.channels FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'channel_quota_used'::text));

CREATE POLICY channel_revoke_confirmed_select ON app.channels FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'channel_revoke_confirmed'::text));

CREATE POLICY channel_revoke_confirmed_update ON app.channels FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'channel_revoke_confirmed'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'channel_revoke_confirmed'::text));

ALTER TABLE app.channels ENABLE ROW LEVEL SECURITY;

CREATE POLICY channels_expire_tokens_select ON app.channel_credentials FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'channels_expire_tokens'::text));

CREATE POLICY channels_expire_tokens_select ON app.channels FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'channels_expire_tokens'::text));

CREATE POLICY channels_expire_tokens_update ON app.channels FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'channels_expire_tokens'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'channels_expire_tokens'::text));

CREATE POLICY channels_expiring_unrefreshable_select ON app.channel_credentials FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'channels_expiring_unrefreshable'::text));

CREATE POLICY channels_expiring_unrefreshable_select ON app.channels FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'channels_expiring_unrefreshable'::text));

CREATE POLICY claim_operations_select ON app.channels FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'claim_operations'::text));

CREATE POLICY confirm_linked_channel_select ON app.channels FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'confirm_linked_channel'::text));

CREATE POLICY confirm_linked_channel_update ON app.channels FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'confirm_linked_channel'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'confirm_linked_channel'::text));

CREATE POLICY connect_challenge_hold_select ON app.bot_claims FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'connect_challenge_hold'::text));

CREATE POLICY connect_challenge_hold_select ON app.connect_challenges FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'connect_challenge_hold'::text));

CREATE POLICY connect_challenge_hold_update ON app.bot_claims FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'connect_challenge_hold'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'connect_challenge_hold'::text));

CREATE POLICY connect_challenge_hold_update ON app.connect_challenges FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'connect_challenge_hold'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'connect_challenge_hold'::text));

CREATE POLICY connect_challenge_match_select ON app.bot_claims FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'connect_challenge_match'::text));

CREATE POLICY connect_challenge_match_select ON app.connect_challenges FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'connect_challenge_match'::text));

CREATE POLICY connect_challenge_match_update ON app.bot_claims FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'connect_challenge_match'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'connect_challenge_match'::text));

CREATE POLICY connect_challenge_match_update ON app.connect_challenges FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'connect_challenge_match'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'connect_challenge_match'::text));

CREATE POLICY connect_challenge_open_due_select ON app.bot_claims FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'connect_challenge_open_due'::text));

CREATE POLICY connect_challenge_open_due_select ON app.connect_challenges FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'connect_challenge_open_due'::text));

CREATE POLICY connect_challenge_open_due_update ON app.connect_challenges FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'connect_challenge_open_due'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'connect_challenge_open_due'::text));

CREATE POLICY connect_challenge_put_insert ON app.connect_challenges FOR INSERT TO shoutory_definer WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'connect_challenge_put'::text));

CREATE POLICY connect_challenge_put_select ON app.channels FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'connect_challenge_put'::text));

CREATE POLICY connect_challenge_put_select ON app.connect_challenges FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'connect_challenge_put'::text));

CREATE POLICY connect_challenge_put_update ON app.connect_challenges FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'connect_challenge_put'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'connect_challenge_put'::text));

CREATE POLICY connect_challenge_renew_select ON app.connect_challenges FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'connect_challenge_renew'::text));

CREATE POLICY connect_challenge_renew_update ON app.connect_challenges FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'connect_challenge_renew'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'connect_challenge_renew'::text));

CREATE POLICY connect_challenge_status_select ON app.connect_challenges FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'connect_challenge_status'::text));

CREATE POLICY connect_challenge_take_select ON app.connect_challenges FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'connect_challenge_take'::text));

CREATE POLICY connect_challenge_take_update ON app.connect_challenges FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'connect_challenge_take'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'connect_challenge_take'::text));

ALTER TABLE app.connect_challenges ENABLE ROW LEVEL SECURITY;

CREATE POLICY connect_link_insert ON app.channel_credentials FOR INSERT TO shoutory_definer WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'connect_link'::text));

CREATE POLICY connect_link_insert ON app.channels FOR INSERT TO shoutory_definer WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'connect_link'::text));

CREATE POLICY connect_link_insert ON app.oauth_flows FOR INSERT TO shoutory_definer WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'connect_link'::text));

CREATE POLICY connect_link_select ON app.channel_credentials FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'connect_link'::text));

CREATE POLICY connect_link_select ON app.channels FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'connect_link'::text));

CREATE POLICY connect_link_select ON app.oauth_flows FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'connect_link'::text));

CREATE POLICY connect_link_update ON app.channel_credentials FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'connect_link'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'connect_link'::text));

CREATE POLICY connect_link_update ON app.channels FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'connect_link'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'connect_link'::text));

CREATE POLICY connect_link_update ON app.oauth_flows FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'connect_link'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'connect_link'::text));

CREATE POLICY credential_destroy_select ON app.channel_credentials FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'credential_destroy'::text));

CREATE POLICY credential_destroy_update ON app.channel_credentials FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'credential_destroy'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'credential_destroy'::text));

CREATE POLICY credential_open_revoking_select ON app.channel_credentials FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'credential_open_revoking'::text));

CREATE POLICY credential_open_revoking_select ON app.channels FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'credential_open_revoking'::text));

CREATE POLICY credential_open_select ON app.channel_credentials FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'credential_open'::text));

CREATE POLICY credential_open_select ON app.channels FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'credential_open'::text));

CREATE POLICY credential_put_insert ON app.channel_credentials FOR INSERT TO shoutory_definer WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'credential_put'::text));

CREATE POLICY credential_put_select ON app.channel_credentials FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'credential_put'::text));

CREATE POLICY credential_put_select ON app.channels FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'credential_put'::text));

CREATE POLICY credential_put_select ON app.connect_challenges FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'credential_put'::text));

CREATE POLICY credential_put_update ON app.channel_credentials FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'credential_put'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'credential_put'::text));

CREATE POLICY credential_put_update ON app.channels FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'credential_put'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'credential_put'::text));

CREATE POLICY credential_put_update ON app.connect_challenges FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'credential_put'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'credential_put'::text));

CREATE POLICY credential_refresh_begin_select ON app.channel_credentials FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'credential_refresh_begin'::text));

CREATE POLICY credential_refresh_begin_update ON app.channel_credentials FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'credential_refresh_begin'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'credential_refresh_begin'::text));

CREATE POLICY credential_refresh_commit_select ON app.channel_credentials FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'credential_refresh_commit'::text));

CREATE POLICY credential_refresh_commit_select ON app.channels FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'credential_refresh_commit'::text));

CREATE POLICY credential_refresh_commit_update ON app.channel_credentials FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'credential_refresh_commit'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'credential_refresh_commit'::text));

CREATE POLICY credential_refresh_commit_update ON app.channels FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'credential_refresh_commit'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'credential_refresh_commit'::text));

CREATE POLICY credential_refresh_fail_select ON app.channel_credentials FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'credential_refresh_fail'::text));

CREATE POLICY credential_refresh_fail_select ON app.channels FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'credential_refresh_fail'::text));

CREATE POLICY credential_refresh_fail_update ON app.channel_credentials FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'credential_refresh_fail'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'credential_refresh_fail'::text));

CREATE POLICY credential_refresh_fail_update ON app.channels FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'credential_refresh_fail'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'credential_refresh_fail'::text));

CREATE POLICY credentials_revoking_stale_select ON app.channel_credentials FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'credentials_revoking_stale'::text));

CREATE POLICY credentials_revoking_stale_select ON app.channels FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'credentials_revoking_stale'::text));

CREATE POLICY due_token_refreshes_select ON app.channel_credentials FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'due_token_refreshes'::text));

CREATE POLICY due_token_refreshes_select ON app.channels FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'due_token_refreshes'::text));

CREATE POLICY due_token_refreshes_update ON app.channel_credentials FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'due_token_refreshes'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'due_token_refreshes'::text));

CREATE POLICY evergreen_fill_apply_select ON app.channels FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'evergreen_fill_apply'::text));

CREATE POLICY evergreen_pool_preview_select ON app.channels FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'evergreen_pool_preview'::text));

CREATE POLICY evergreen_pools_page_select ON app.channels FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'evergreen_pools_page'::text));

CREATE POLICY export_run_select ON app.channels FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'export_run'::text));

CREATE POLICY instance_app_get_select ON app.provider_instance_apps FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'instance_app_get'::text));

CREATE POLICY instance_app_put_delete ON app.provider_instance_apps FOR DELETE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'instance_app_put'::text));

CREATE POLICY instance_app_put_insert ON app.provider_instance_apps FOR INSERT TO shoutory_definer WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'instance_app_put'::text));

CREATE POLICY instance_app_put_select ON app.provider_instance_apps FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'instance_app_put'::text));

CREATE POLICY instance_apps_reseal_batch_select ON app.provider_instance_apps FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'instance_apps_reseal_batch'::text));

CREATE POLICY instance_apps_reseal_write_select ON app.provider_instance_apps FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'instance_apps_reseal_write'::text));

CREATE POLICY instance_apps_reseal_write_update ON app.provider_instance_apps FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'instance_apps_reseal_write'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'instance_apps_reseal_write'::text));

ALTER TABLE app.mention_cache ENABLE ROW LEVEL SECURITY;

CREATE POLICY mention_cache_put_insert ON app.mention_cache FOR INSERT TO shoutory_definer WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'mention_cache_put'::text));

CREATE POLICY mention_cache_put_select ON app.channels FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'mention_cache_put'::text));

CREATE POLICY mention_cache_put_select ON app.mention_cache FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'mention_cache_put'::text));

CREATE POLICY mention_cache_put_update ON app.mention_cache FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'mention_cache_put'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'mention_cache_put'::text));

CREATE POLICY notice_candidates_select ON app.channel_credentials FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'notice_candidates'::text));

CREATE POLICY notice_candidates_select ON app.channels FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'notice_candidates'::text));

CREATE POLICY notice_recipients_select ON app.channel_credentials FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'notice_recipients'::text));

CREATE POLICY notification_fan_out_select ON app.channels FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'notification_fan_out'::text));

CREATE POLICY oauth_flow_put_insert ON app.oauth_flows FOR INSERT TO shoutory_definer WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'oauth_flow_put'::text));

CREATE POLICY oauth_flow_put_select ON app.channels FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'oauth_flow_put'::text));

CREATE POLICY oauth_flow_take_select ON app.oauth_flows FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'oauth_flow_take'::text));

CREATE POLICY oauth_flow_take_update ON app.oauth_flows FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'oauth_flow_take'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'oauth_flow_take'::text));

ALTER TABLE app.oauth_flows ENABLE ROW LEVEL SECURITY;

CREATE POLICY operation_attempt_start_select ON app.channels FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'operation_attempt_start'::text));

CREATE POLICY operation_transition_select ON app.channels FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'operation_transition'::text));

CREATE POLICY operation_transition_update ON app.channels FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'operation_transition'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'operation_transition'::text));

CREATE POLICY portal_restrictive ON app.channel_capability_snapshots AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY portal_restrictive ON app.channels AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY portal_restrictive ON app.mention_cache AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY portal_restrictive ON app.sync_cursors AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY portal_session_select ON app.channels FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'portal_session'::text));

CREATE POLICY post_delete_select ON app.channels FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'post_delete'::text));

CREATE POLICY post_delete_update ON app.channels FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'post_delete'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'post_delete'::text));

CREATE POLICY post_edit_select ON app.channels FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'post_edit'::text));

CREATE POLICY post_edit_update ON app.channels FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'post_edit'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'post_edit'::text));

CREATE POLICY post_schedule_select ON app.channels FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'post_schedule'::text));

CREATE POLICY post_schedule_update ON app.channels FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'post_schedule'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'post_schedule'::text));

CREATE POLICY post_unschedule_select ON app.channels FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'post_unschedule'::text));

CREATE POLICY post_unschedule_update ON app.channels FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'post_unschedule'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'post_unschedule'::text));

CREATE POLICY provider_app_ensure_insert ON app.provider_apps FOR INSERT TO shoutory_definer WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'provider_app_ensure'::text));

CREATE POLICY provider_app_ensure_select ON app.provider_apps FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'provider_app_ensure'::text));

ALTER TABLE app.provider_apps ENABLE ROW LEVEL SECURITY;

CREATE POLICY provider_apps_deny_runtime ON app.provider_apps TO shoutory_app, shoutory_worker USING (false) WITH CHECK (false);

CREATE POLICY provider_apps_reseal_batch_select ON app.provider_apps FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'provider_apps_reseal_batch'::text));

CREATE POLICY provider_apps_reseal_write_select ON app.provider_apps FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'provider_apps_reseal_write'::text));

CREATE POLICY provider_apps_reseal_write_update ON app.provider_apps FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'provider_apps_reseal_write'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'provider_apps_reseal_write'::text));

ALTER TABLE app.provider_instance_apps ENABLE ROW LEVEL SECURITY;

CREATE POLICY provider_instance_apps_deny_runtime ON app.provider_instance_apps TO shoutory_app, shoutory_worker USING (false) WITH CHECK (false);

CREATE POLICY purge_expired_delete ON app.connect_challenges FOR DELETE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'purge_expired'::text));

CREATE POLICY purge_expired_delete ON app.mention_cache FOR DELETE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'purge_expired'::text));

CREATE POLICY purge_expired_delete ON app.oauth_flows FOR DELETE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'purge_expired'::text));

CREATE POLICY purge_expired_delete ON app.provider_instance_apps FOR DELETE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'purge_expired'::text));

CREATE POLICY purge_expired_select ON app.channels FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'purge_expired'::text));

CREATE POLICY purge_expired_select ON app.connect_challenges FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'purge_expired'::text));

CREATE POLICY purge_expired_select ON app.mention_cache FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'purge_expired'::text));

CREATE POLICY purge_expired_select ON app.oauth_flows FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'purge_expired'::text));

CREATE POLICY purge_expired_select ON app.provider_instance_apps FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'purge_expired'::text));

CREATE POLICY purge_revoke_select ON app.channel_credentials FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'purge_revoke'::text));

CREATE POLICY purge_revoke_select ON app.channels FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'purge_revoke'::text));

CREATE POLICY purge_revoke_update ON app.channel_credentials FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'purge_revoke'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'purge_revoke'::text));

CREATE POLICY purge_rows_delete ON app.bot_claims FOR DELETE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'purge_rows'::text));

CREATE POLICY purge_rows_delete ON app.channel_capability_snapshots FOR DELETE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'purge_rows'::text));

CREATE POLICY purge_rows_delete ON app.channel_credentials FOR DELETE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'purge_rows'::text));

CREATE POLICY purge_rows_delete ON app.channels FOR DELETE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'purge_rows'::text));

CREATE POLICY purge_rows_delete ON app.connect_challenges FOR DELETE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'purge_rows'::text));

CREATE POLICY purge_rows_delete ON app.mention_cache FOR DELETE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'purge_rows'::text));

CREATE POLICY purge_rows_delete ON app.oauth_flows FOR DELETE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'purge_rows'::text));

CREATE POLICY purge_rows_delete ON app.sync_cursors FOR DELETE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'purge_rows'::text));

CREATE POLICY purge_rows_select ON app.bot_claims FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'purge_rows'::text));

CREATE POLICY purge_rows_select ON app.channel_capability_snapshots FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'purge_rows'::text));

CREATE POLICY purge_rows_select ON app.channel_credentials FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'purge_rows'::text));

CREATE POLICY purge_rows_select ON app.channels FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'purge_rows'::text));

CREATE POLICY purge_rows_select ON app.connect_challenges FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'purge_rows'::text));

CREATE POLICY purge_rows_select ON app.mention_cache FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'purge_rows'::text));

CREATE POLICY purge_rows_select ON app.oauth_flows FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'purge_rows'::text));

CREATE POLICY purge_rows_select ON app.sync_cursors FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'purge_rows'::text));

CREATE POLICY queue_save_select ON app.channels FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'queue_save'::text));

CREATE POLICY record_feed_items_select ON app.channels FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'record_feed_items'::text));

CREATE POLICY recurrence_expand_apply_select ON app.channels FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'recurrence_expand_apply'::text));

CREATE POLICY recurrence_rules_page_select ON app.channels FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'recurrence_rules_page'::text));

CREATE POLICY resolve_operation_select ON app.channels FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'resolve_operation'::text));

CREATE POLICY resolve_operation_update ON app.channels FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'resolve_operation'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'resolve_operation'::text));

CREATE POLICY rss_feed_save_select ON app.channels FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'rss_feed_save'::text));

CREATE POLICY rss_feeds_claim_select ON app.channels FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'rss_feeds_claim'::text));

CREATE POLICY sealed_key_ids_select ON app.channel_credentials FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'sealed_key_ids'::text));

CREATE POLICY sealed_key_ids_select ON app.connect_challenges FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'sealed_key_ids'::text));

CREATE POLICY sealed_key_ids_select ON app.oauth_flows FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'sealed_key_ids'::text));

CREATE POLICY sealed_key_ids_select ON app.provider_apps FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'sealed_key_ids'::text));

CREATE POLICY sealed_key_ids_select ON app.provider_instance_apps FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'sealed_key_ids'::text));

CREATE POLICY share_session_select ON app.channels FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'share_session'::text));

CREATE POLICY sweep_blocked_moves_select ON app.channels FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'sweep_blocked_moves'::text));

CREATE POLICY sweep_blocked_moves_update ON app.channels FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'sweep_blocked_moves'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'sweep_blocked_moves'::text));

CREATE POLICY sweep_due_moves_select ON app.channels FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'sweep_due_moves'::text));

ALTER TABLE app.sync_cursors ENABLE ROW LEVEL SECURITY;

CREATE POLICY template_save_select ON app.channels FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'template_save'::text));

CREATE POLICY w_delete ON app.channel_capability_snapshots FOR DELETE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_delete ON app.channels FOR DELETE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_delete ON app.mention_cache FOR DELETE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_delete ON app.sync_cursors FOR DELETE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_insert ON app.channel_capability_snapshots FOR INSERT TO shoutory_app, shoutory_worker WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_insert ON app.channels FOR INSERT TO shoutory_app, shoutory_worker WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_insert ON app.mention_cache FOR INSERT TO shoutory_app, shoutory_worker WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_insert ON app.sync_cursors FOR INSERT TO shoutory_app, shoutory_worker WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_select ON app.channel_capability_snapshots FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

CREATE POLICY w_select ON app.channels FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

CREATE POLICY w_select ON app.mention_cache FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

CREATE POLICY w_select ON app.sync_cursors FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

CREATE POLICY w_update ON app.channel_capability_snapshots FOR UPDATE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])))) WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_update ON app.channels FOR UPDATE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])))) WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_update ON app.mention_cache FOR UPDATE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])))) WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_update ON app.sync_cursors FOR UPDATE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])))) WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

SET ROLE shoutory_definer;
REVOKE ALL ON FUNCTION app.bot_claim(p_bot_digest bytea, p_workspace_id uuid) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.bot_claim_live(p_bot_digest bytea) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.bot_claim_release() FROM PUBLIC;

REVOKE ALL ON FUNCTION app.channel_check_begin(workspace_id uuid, channel_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.channel_check_begin(workspace_id uuid, channel_id uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.channel_connect(workspace_id uuid, provider_id text, account_kind text, provider_account_id text, instance_host text, display_name text, handle text, avatar text, reconnect_channel_id uuid, request_id text, ip_hmac bytea, taken_challenge_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.channel_connect(workspace_id uuid, provider_id text, account_kind text, provider_account_id text, instance_host text, display_name text, handle text, avatar text, reconnect_channel_id uuid, request_id text, ip_hmac bytea, taken_challenge_id uuid) TO shoutory_app;
GRANT ALL ON FUNCTION app.channel_connect(workspace_id uuid, provider_id text, account_kind text, provider_account_id text, instance_host text, display_name text, handle text, avatar text, reconnect_channel_id uuid, request_id text, ip_hmac bytea, taken_challenge_id uuid) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.channel_credentials_reseal_batch(lim integer, active_key_id text, after_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.channel_credentials_reseal_batch(lim integer, active_key_id text, after_id uuid) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.channel_credentials_reseal_write(p_id uuid, p_generation integer, p_ciphertext bytea, p_iv bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_key_id text, p_format_version integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.channel_credentials_reseal_write(p_id uuid, p_generation integer, p_ciphertext bytea, p_iv bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_key_id text, p_format_version integer) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.channel_disable(workspace_id uuid, channel_id uuid, request_id text, ip_hmac bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.channel_disable(workspace_id uuid, channel_id uuid, request_id text, ip_hmac bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.channel_disconnect(workspace_id uuid, channel_id uuid, request_id text, ip_hmac bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.channel_disconnect(workspace_id uuid, channel_id uuid, request_id text, ip_hmac bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.channel_enable(workspace_id uuid, channel_id uuid, request_id text, ip_hmac bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.channel_enable(workspace_id uuid, channel_id uuid, request_id text, ip_hmac bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.channel_health_record(workspace_id uuid, channel_id uuid, health text, manifest_digest text, api_version text, sunset_at timestamp with time zone, capabilities jsonb, limits jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION app.channel_health_record(workspace_id uuid, channel_id uuid, health text, manifest_digest text, api_version text, sunset_at timestamp with time zone, capabilities jsonb, limits jsonb) TO shoutory_app;
GRANT ALL ON FUNCTION app.channel_health_record(workspace_id uuid, channel_id uuid, health text, manifest_digest text, api_version text, sunset_at timestamp with time zone, capabilities jsonb, limits jsonb) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.channel_quota_used(p_ws uuid, p_channel uuid, p_quota_key text, p_window_seconds integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.channel_quota_used(p_ws uuid, p_channel uuid, p_quota_key text, p_window_seconds integer) TO shoutory_app;

REVOKE ALL ON FUNCTION app.channel_revoke_confirmed(workspace_id uuid, channel_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.channel_revoke_confirmed(workspace_id uuid, channel_id uuid) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.channels_expire_tokens(lim integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.channels_expire_tokens(lim integer) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.channels_expiring_unrefreshable() FROM PUBLIC;
GRANT ALL ON FUNCTION app.channels_expiring_unrefreshable() TO shoutory_app;

REVOKE ALL ON FUNCTION app.confirm_linked_channel(p_ws uuid, p_channel uuid, p_request_id text, p_ip bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.confirm_linked_channel(p_ws uuid, p_channel uuid, p_request_id text, p_ip bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.connect_challenge_hold(p_workspace_id uuid, p_provider_id text, p_bot_digest bytea, p_code_hash bytea, p_reason text) FROM PUBLIC;
GRANT ALL ON FUNCTION app.connect_challenge_hold(p_workspace_id uuid, p_provider_id text, p_bot_digest bytea, p_code_hash bytea, p_reason text) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.connect_challenge_match(p_bot_digest bytea, p_code_hash bytea, p_chat_id text, p_chat_title text, p_next_offset bigint) FROM PUBLIC;
GRANT ALL ON FUNCTION app.connect_challenge_match(p_bot_digest bytea, p_code_hash bytea, p_chat_id text, p_chat_title text, p_next_offset bigint) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.connect_challenge_open_due(p_limit integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.connect_challenge_open_due(p_limit integer) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.connect_challenge_put(challenge_id uuid, workspace_id uuid, provider_id text, code_hash bytea, bot_digest bytea, channel_id uuid, format_version integer, key_id text, iv bytea, ciphertext bytea, auth_tag bytea, wrap_iv bytea, wrap_tag bytea, wrapped_dek bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.connect_challenge_put(challenge_id uuid, workspace_id uuid, provider_id text, code_hash bytea, bot_digest bytea, channel_id uuid, format_version integer, key_id text, iv bytea, ciphertext bytea, auth_tag bytea, wrap_iv bytea, wrap_tag bytea, wrapped_dek bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.connect_challenge_renew(workspace_id uuid, provider_id text, challenge_id uuid, code_hash bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.connect_challenge_renew(workspace_id uuid, provider_id text, challenge_id uuid, code_hash bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.connect_challenge_status(workspace_id uuid, provider_id text, challenge_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.connect_challenge_status(workspace_id uuid, provider_id text, challenge_id uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.connect_challenge_take(workspace_id uuid, provider_id text, challenge_id uuid, code_hash bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.connect_challenge_take(workspace_id uuid, provider_id text, challenge_id uuid, code_hash bytea) TO shoutory_app;
GRANT ALL ON FUNCTION app.connect_challenge_take(workspace_id uuid, provider_id text, challenge_id uuid, code_hash bytea) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.connect_link_begin(p_ws uuid, p_flow uuid, p_device bytea, p_state bytea, p_format_version integer, p_key_id text, p_iv bytea, p_ciphertext bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_request_uri text) FROM PUBLIC;
GRANT ALL ON FUNCTION app.connect_link_begin(p_ws uuid, p_flow uuid, p_device bytea, p_state bytea, p_format_version integer, p_key_id text, p_iv bytea, p_ciphertext bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_request_uri text) TO shoutory_app;

REVOKE ALL ON FUNCTION app.connect_link_channel(p_ws uuid, p_provider text, p_account_kind text, p_provider_account_id text, p_instance_host text, p_display_name text, p_handle text, p_avatar text, p_request_id text, p_ip bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.connect_link_channel(p_ws uuid, p_provider text, p_account_kind text, p_provider_account_id text, p_instance_host text, p_display_name text, p_handle text, p_avatar text, p_request_id text, p_ip bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.connect_link_facts(p_ws uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.connect_link_facts(p_ws uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.connect_link_salt(p_ws uuid, p_salt bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.connect_link_salt(p_ws uuid, p_salt bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.connect_link_store(p_ws uuid, p_channel uuid, p_expected_generation integer, p_format_version integer, p_key_id text, p_iv bytea, p_ciphertext bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_access_expires_at timestamp with time zone, p_refresh_expires_at timestamp with time zone, p_refresh_digest text, p_request_id text, p_ip bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.connect_link_store(p_ws uuid, p_channel uuid, p_expected_generation integer, p_format_version integer, p_key_id text, p_iv bytea, p_ciphertext bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_access_expires_at timestamp with time zone, p_refresh_expires_at timestamp with time zone, p_refresh_digest text, p_request_id text, p_ip bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.connect_link_take(p_ws uuid, p_device bytea, p_state bytea, p_provider text, p_host text, p_request_id text, p_ip bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.connect_link_take(p_ws uuid, p_device bytea, p_state bytea, p_provider text, p_host text, p_request_id text, p_ip bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.credential_caller(workspace_id uuid, need text) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.credential_destroy(workspace_id uuid, channel_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.credential_destroy(workspace_id uuid, channel_id uuid) TO shoutory_app;
GRANT ALL ON FUNCTION app.credential_destroy(workspace_id uuid, channel_id uuid) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.credential_open(workspace_id uuid, channel_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.credential_open(workspace_id uuid, channel_id uuid) TO shoutory_app;
GRANT ALL ON FUNCTION app.credential_open(workspace_id uuid, channel_id uuid) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.credential_open_revoking(workspace_id uuid, channel_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.credential_open_revoking(workspace_id uuid, channel_id uuid) TO shoutory_app;
GRANT ALL ON FUNCTION app.credential_open_revoking(workspace_id uuid, channel_id uuid) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.credential_put(workspace_id uuid, channel_id uuid, expected_generation integer, format_version integer, key_id text, iv bytea, ciphertext bytea, auth_tag bytea, wrap_iv bytea, wrap_tag bytea, wrapped_dek bytea, access_expires_at timestamp with time zone, refresh_expires_at timestamp with time zone, refresh_token_digest text, manifest_digest text, api_version text, sunset_at timestamp with time zone, capabilities jsonb, limits jsonb, request_id text, ip_hmac bytea, secret_kind text, taken_challenge_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.credential_put(workspace_id uuid, channel_id uuid, expected_generation integer, format_version integer, key_id text, iv bytea, ciphertext bytea, auth_tag bytea, wrap_iv bytea, wrap_tag bytea, wrapped_dek bytea, access_expires_at timestamp with time zone, refresh_expires_at timestamp with time zone, refresh_token_digest text, manifest_digest text, api_version text, sunset_at timestamp with time zone, capabilities jsonb, limits jsonb, request_id text, ip_hmac bytea, secret_kind text, taken_challenge_id uuid) TO shoutory_app;
GRANT ALL ON FUNCTION app.credential_put(workspace_id uuid, channel_id uuid, expected_generation integer, format_version integer, key_id text, iv bytea, ciphertext bytea, auth_tag bytea, wrap_iv bytea, wrap_tag bytea, wrapped_dek bytea, access_expires_at timestamp with time zone, refresh_expires_at timestamp with time zone, refresh_token_digest text, manifest_digest text, api_version text, sunset_at timestamp with time zone, capabilities jsonb, limits jsonb, request_id text, ip_hmac bytea, secret_kind text, taken_challenge_id uuid) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.credential_refresh_begin(workspace_id uuid, channel_id uuid, lease_owner text, lease_seconds integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.credential_refresh_begin(workspace_id uuid, channel_id uuid, lease_owner text, lease_seconds integer) TO shoutory_app;
GRANT ALL ON FUNCTION app.credential_refresh_begin(workspace_id uuid, channel_id uuid, lease_owner text, lease_seconds integer) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.credential_refresh_commit(workspace_id uuid, channel_id uuid, expected_digest text, expected_generation integer, expected_fencing integer, format_version integer, key_id text, iv bytea, ciphertext bytea, auth_tag bytea, wrap_iv bytea, wrap_tag bytea, wrapped_dek bytea, access_expires_at timestamp with time zone, refresh_expires_at timestamp with time zone, refresh_token_digest text) FROM PUBLIC;
GRANT ALL ON FUNCTION app.credential_refresh_commit(workspace_id uuid, channel_id uuid, expected_digest text, expected_generation integer, expected_fencing integer, format_version integer, key_id text, iv bytea, ciphertext bytea, auth_tag bytea, wrap_iv bytea, wrap_tag bytea, wrapped_dek bytea, access_expires_at timestamp with time zone, refresh_expires_at timestamp with time zone, refresh_token_digest text) TO shoutory_app;
GRANT ALL ON FUNCTION app.credential_refresh_commit(workspace_id uuid, channel_id uuid, expected_digest text, expected_generation integer, expected_fencing integer, format_version integer, key_id text, iv bytea, ciphertext bytea, auth_tag bytea, wrap_iv bytea, wrap_tag bytea, wrapped_dek bytea, access_expires_at timestamp with time zone, refresh_expires_at timestamp with time zone, refresh_token_digest text) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.credential_refresh_fail(workspace_id uuid, channel_id uuid, expected_digest text, expected_fencing integer, outcome text, state_reason text) FROM PUBLIC;
GRANT ALL ON FUNCTION app.credential_refresh_fail(workspace_id uuid, channel_id uuid, expected_digest text, expected_fencing integer, outcome text, state_reason text) TO shoutory_app;
GRANT ALL ON FUNCTION app.credential_refresh_fail(workspace_id uuid, channel_id uuid, expected_digest text, expected_fencing integer, outcome text, state_reason text) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.credentials_revoking_stale(p_age interval) FROM PUBLIC;
GRANT ALL ON FUNCTION app.credentials_revoking_stale(p_age interval) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.due_token_refreshes(lim integer, margin_seconds integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.due_token_refreshes(lim integer, margin_seconds integer) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.instance_app_get(p_ws uuid, p_provider text, p_host text, p_scopes text) FROM PUBLIC;
GRANT ALL ON FUNCTION app.instance_app_get(p_ws uuid, p_provider text, p_host text, p_scopes text) TO shoutory_app;
GRANT ALL ON FUNCTION app.instance_app_get(p_ws uuid, p_provider text, p_host text, p_scopes text) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.instance_app_put(p_id uuid, p_ws uuid, p_provider text, p_host text, p_scopes text, p_client_id text, format_version integer, key_id text, iv bytea, ciphertext bytea, auth_tag bytea, wrap_iv bytea, wrap_tag bytea, wrapped_dek bytea, p_replaces text) FROM PUBLIC;
GRANT ALL ON FUNCTION app.instance_app_put(p_id uuid, p_ws uuid, p_provider text, p_host text, p_scopes text, p_client_id text, format_version integer, key_id text, iv bytea, ciphertext bytea, auth_tag bytea, wrap_iv bytea, wrap_tag bytea, wrapped_dek bytea, p_replaces text) TO shoutory_app;

REVOKE ALL ON FUNCTION app.instance_apps_reseal_batch(lim integer, active_key_id text, after_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.instance_apps_reseal_batch(lim integer, active_key_id text, after_id uuid) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.instance_apps_reseal_write(p_id uuid, p_generation integer, p_ciphertext bytea, p_iv bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_key_id text, p_format_version integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.instance_apps_reseal_write(p_id uuid, p_generation integer, p_ciphertext bytea, p_iv bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_key_id text, p_format_version integer) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.mention_cache_put(workspace_id uuid, channel_id uuid, entries jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION app.mention_cache_put(workspace_id uuid, channel_id uuid, entries jsonb) TO shoutory_app;

REVOKE ALL ON FUNCTION app.oauth_flow_put(flow_id uuid, workspace_id uuid, provider_id text, state_hash bytea, channel_id uuid, instance_host text, format_version integer, key_id text, iv bytea, ciphertext bytea, auth_tag bytea, wrap_iv bytea, wrap_tag bytea, wrapped_dek bytea, request_uri text) FROM PUBLIC;
GRANT ALL ON FUNCTION app.oauth_flow_put(flow_id uuid, workspace_id uuid, provider_id text, state_hash bytea, channel_id uuid, instance_host text, format_version integer, key_id text, iv bytea, ciphertext bytea, auth_tag bytea, wrap_iv bytea, wrap_tag bytea, wrapped_dek bytea, request_uri text) TO shoutory_app;

REVOKE ALL ON FUNCTION app.oauth_flow_take(state_digest bytea, want_provider text, want_host text, request_id text, ip_hmac bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.oauth_flow_take(state_digest bytea, want_provider text, want_host text, request_id text, ip_hmac bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.provider_app_ensure(p_workspace_id uuid, p_id uuid, p_provider text, p_client_id text, p_redirect_uri text, p_format_version integer, p_key_id text, p_iv bytea, p_ciphertext bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.provider_app_ensure(p_workspace_id uuid, p_id uuid, p_provider text, p_client_id text, p_redirect_uri text, p_format_version integer, p_key_id text, p_iv bytea, p_ciphertext bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea) TO shoutory_app;
GRANT ALL ON FUNCTION app.provider_app_ensure(p_workspace_id uuid, p_id uuid, p_provider text, p_client_id text, p_redirect_uri text, p_format_version integer, p_key_id text, p_iv bytea, p_ciphertext bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.provider_apps_reseal_batch(lim integer, active_key_id text, after_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.provider_apps_reseal_batch(lim integer, active_key_id text, after_id uuid) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.provider_apps_reseal_write(p_id uuid, p_generation integer, p_ciphertext bytea, p_iv bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_key_id text, p_format_version integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.provider_apps_reseal_write(p_id uuid, p_generation integer, p_ciphertext bytea, p_iv bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_key_id text, p_format_version integer) TO shoutory_worker;

RESET ROLE;
GRANT SELECT,INSERT,DELETE ON TABLE app.bot_claims TO shoutory_definer;

GRANT UPDATE(workspace_id) ON TABLE app.bot_claims TO shoutory_definer;

GRANT UPDATE(update_offset) ON TABLE app.bot_claims TO shoutory_definer;

GRANT SELECT ON TABLE app.channels TO shoutory_app;
GRANT SELECT,INSERT,DELETE ON TABLE app.channels TO shoutory_definer;

GRANT SELECT(id) ON TABLE app.channels TO shoutory_worker;

GRANT SELECT(workspace_id) ON TABLE app.channels TO shoutory_worker;

GRANT SELECT(provider_id) ON TABLE app.channels TO shoutory_worker;

GRANT SELECT(provider_account_id) ON TABLE app.channels TO shoutory_worker;

GRANT UPDATE(instance_host) ON TABLE app.channels TO shoutory_definer;
GRANT SELECT(instance_host) ON TABLE app.channels TO shoutory_worker;

GRANT UPDATE(display_name) ON TABLE app.channels TO shoutory_definer;

GRANT UPDATE(handle) ON TABLE app.channels TO shoutory_definer;

GRANT UPDATE(nickname) ON TABLE app.channels TO shoutory_app;

GRANT UPDATE(avatar) ON TABLE app.channels TO shoutory_definer;

GRANT UPDATE(connection_state) ON TABLE app.channels TO shoutory_definer;
GRANT SELECT(connection_state) ON TABLE app.channels TO shoutory_worker;

GRANT UPDATE(state_reason) ON TABLE app.channels TO shoutory_definer;

GRANT UPDATE(health) ON TABLE app.channels TO shoutory_definer;

GRANT UPDATE(health_checked_at) ON TABLE app.channels TO shoutory_definer;

GRANT UPDATE(disconnected_at) ON TABLE app.channels TO shoutory_definer;

GRANT UPDATE(reconnect_deadline) ON TABLE app.channels TO shoutory_definer;

GRANT UPDATE(token_expires_at) ON TABLE app.channels TO shoutory_definer;

GRANT UPDATE(capability_epoch) ON TABLE app.channels TO shoutory_definer;
GRANT SELECT(capability_epoch) ON TABLE app.channels TO shoutory_worker;

GRANT UPDATE(disabled_from_state) ON TABLE app.channels TO shoutory_definer;

GRANT SELECT ON TABLE app.channel_capability_snapshots TO shoutory_app;
GRANT SELECT,INSERT,DELETE ON TABLE app.channel_capability_snapshots TO shoutory_definer;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE app.channel_credentials TO shoutory_definer;

GRANT UPDATE(state) ON TABLE app.channel_credentials TO shoutory_definer;

GRANT UPDATE(revoking_since) ON TABLE app.channel_credentials TO shoutory_definer;

GRANT SELECT,INSERT,DELETE ON TABLE app.connect_challenges TO shoutory_definer;

GRANT UPDATE(code_hash) ON TABLE app.connect_challenges TO shoutory_definer;

GRANT UPDATE(expires_at) ON TABLE app.connect_challenges TO shoutory_definer;

GRANT UPDATE(consumed_at) ON TABLE app.connect_challenges TO shoutory_definer;

GRANT UPDATE(format_version) ON TABLE app.connect_challenges TO shoutory_definer;

GRANT UPDATE(key_id) ON TABLE app.connect_challenges TO shoutory_definer;

GRANT UPDATE(iv) ON TABLE app.connect_challenges TO shoutory_definer;

GRANT UPDATE(ciphertext) ON TABLE app.connect_challenges TO shoutory_definer;

GRANT UPDATE(auth_tag) ON TABLE app.connect_challenges TO shoutory_definer;

GRANT UPDATE(wrap_iv) ON TABLE app.connect_challenges TO shoutory_definer;

GRANT UPDATE(wrap_tag) ON TABLE app.connect_challenges TO shoutory_definer;

GRANT UPDATE(wrapped_dek) ON TABLE app.connect_challenges TO shoutory_definer;

GRANT UPDATE(matched_chat_id) ON TABLE app.connect_challenges TO shoutory_definer;

GRANT UPDATE(matched_title) ON TABLE app.connect_challenges TO shoutory_definer;

GRANT UPDATE(wait_reason) ON TABLE app.connect_challenges TO shoutory_definer;

GRANT SELECT ON TABLE app.mention_cache TO shoutory_app;
GRANT SELECT,INSERT,DELETE ON TABLE app.mention_cache TO shoutory_definer;

GRANT UPDATE(handle) ON TABLE app.mention_cache TO shoutory_definer;

GRANT UPDATE(display_name) ON TABLE app.mention_cache TO shoutory_definer;

GRANT UPDATE(fetched_at) ON TABLE app.mention_cache TO shoutory_definer;

GRANT SELECT,INSERT,DELETE ON TABLE app.oauth_flows TO shoutory_definer;

GRANT UPDATE(consumed_at) ON TABLE app.oauth_flows TO shoutory_definer;

GRANT SELECT,INSERT ON TABLE app.provider_apps TO shoutory_definer;

GRANT UPDATE(secret_ciphertext) ON TABLE app.provider_apps TO shoutory_definer;

GRANT UPDATE(secret_iv) ON TABLE app.provider_apps TO shoutory_definer;

GRANT UPDATE(secret_auth_tag) ON TABLE app.provider_apps TO shoutory_definer;

GRANT UPDATE(secret_wrap_iv) ON TABLE app.provider_apps TO shoutory_definer;

GRANT UPDATE(secret_wrap_tag) ON TABLE app.provider_apps TO shoutory_definer;

GRANT UPDATE(secret_wrapped_dek) ON TABLE app.provider_apps TO shoutory_definer;

GRANT UPDATE(secret_key_id) ON TABLE app.provider_apps TO shoutory_definer;

GRANT UPDATE(secret_format_version) ON TABLE app.provider_apps TO shoutory_definer;

GRANT UPDATE(secret_generation) ON TABLE app.provider_apps TO shoutory_definer;

GRANT SELECT,INSERT,DELETE ON TABLE app.provider_instance_apps TO shoutory_definer;

GRANT UPDATE(secret_ciphertext) ON TABLE app.provider_instance_apps TO shoutory_definer;

GRANT UPDATE(secret_iv) ON TABLE app.provider_instance_apps TO shoutory_definer;

GRANT UPDATE(secret_auth_tag) ON TABLE app.provider_instance_apps TO shoutory_definer;

GRANT UPDATE(secret_wrap_iv) ON TABLE app.provider_instance_apps TO shoutory_definer;

GRANT UPDATE(secret_wrap_tag) ON TABLE app.provider_instance_apps TO shoutory_definer;

GRANT UPDATE(secret_wrapped_dek) ON TABLE app.provider_instance_apps TO shoutory_definer;

GRANT UPDATE(secret_key_id) ON TABLE app.provider_instance_apps TO shoutory_definer;

GRANT UPDATE(secret_format_version) ON TABLE app.provider_instance_apps TO shoutory_definer;

GRANT UPDATE(secret_generation) ON TABLE app.provider_instance_apps TO shoutory_definer;

GRANT SELECT ON TABLE app.sync_cursors TO shoutory_app;
GRANT SELECT,DELETE ON TABLE app.sync_cursors TO shoutory_definer;
