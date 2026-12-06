-- A definer checks the code its route declares, not a rank: the channel and secret definers check channels.manage, the
-- audit export checks audit.read, and the credential helper takes the code its caller needs (the link shortener and the
-- chat targets sit behind settings.manage, the channel secrets behind channels.manage). A job still passes on the
-- workspaces of its context. The bodies are the live ones with only the check changed.
SET ROLE shoutory_definer;

DROP FUNCTION app.credential_caller(uuid);
CREATE FUNCTION app.credential_caller(workspace_id uuid, need text DEFAULT 'channels.manage')
RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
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
REVOKE ALL ON FUNCTION app.credential_caller(uuid, text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION app.channel_disable(workspace_id uuid, channel_id uuid, request_id text, ip_hmac bytea)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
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

CREATE OR REPLACE FUNCTION app.channel_enable(workspace_id uuid, channel_id uuid, request_id text, ip_hmac bytea)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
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

CREATE OR REPLACE FUNCTION app.channel_disconnect(workspace_id uuid, channel_id uuid, request_id text, ip_hmac bytea)
RETURNS uuid[]
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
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

CREATE OR REPLACE FUNCTION app.confirm_linked_channel(p_ws uuid, p_channel uuid, p_request_id text, p_ip bytea)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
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

CREATE OR REPLACE FUNCTION app.audit_export_request(
  p_workspace uuid, p_from date, p_to date, p_now timestamptz, p_cap integer, p_lease_seconds integer,
  p_request_id text, p_ip_hmac bytea)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  new_id constant uuid := uuidv7();
  org uuid;
  counted integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'audit_export_request', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'audit_export_request: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM app.permission_enter('audit_export_request', p_workspace, caller, 'audit.read');
  IF p_from IS NULL OR p_to IS NULL OR p_to < p_from OR p_to - p_from > 365
     OR p_from < app.audit_retention_cutoff(p_workspace, p_now) THEN
    RAISE EXCEPTION 'audit_export_request: out_of_bounds' USING ERRCODE = '22023';
  END IF;
  UPDATE app.audit_exports AS e SET state = 'failed', reason = 'lease_expired'
    WHERE e.workspace_id = p_workspace AND e.state IN ('queued', 'generating') AND e.lease_expires_at < p_now;
  IF EXISTS (SELECT 1 FROM app.audit_exports AS e
             WHERE e.workspace_id = p_workspace AND e.state IN ('queued', 'generating')) THEN
    RAISE EXCEPTION 'audit_export_request: in_progress' USING ERRCODE = 'SH409';
  END IF;
  SELECT count(*) INTO counted FROM (
    SELECT 1 FROM app.audit_logs AS l
    WHERE l.workspace_id = p_workspace AND l.at >= (p_from::timestamp AT TIME ZONE 'UTC')
      AND l.at < ((p_to + 1)::timestamp AT TIME ZONE 'UTC')
    LIMIT p_cap + 1) AS s;
  IF counted > p_cap THEN
    RAISE EXCEPTION 'audit_export_request: too_many_rows' USING ERRCODE = '54000';
  END IF;
  BEGIN
    INSERT INTO app.audit_exports (id, workspace_id, requested_by, from_day, to_day, state, lease_expires_at, created_at)
      VALUES (new_id, p_workspace, caller, p_from, p_to, 'queued', p_now + make_interval(secs => p_lease_seconds),
        p_now);
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'audit_export_request: in_progress' USING ERRCODE = 'SH409';
  END;
  INSERT INTO app.outbox (workspace_id, type, payload)
    VALUES (p_workspace, 'audit.export_requested', jsonb_build_object('export_id', new_id));
  SELECT w.organization_id INTO org FROM app.workspaces AS w WHERE w.id = p_workspace;
  PERFORM app.audit_append(p_workspace, org, 'user', caller::text, 'audit.export_requested', 'audit_export',
    new_id::text, p_request_id, p_ip_hmac, jsonb_build_object('from', p_from, 'to', p_to));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN new_id;
END
$$;

CREATE OR REPLACE FUNCTION app.link_shortener_config_put(
  workspace_id uuid, config_id uuid, endpoint text, url_field text, auth_header text, response_path text,
  generation integer, key_format_version integer, key_key_id text, key_iv bytea, key_ciphertext bytea,
  key_auth_tag bytea, key_wrap_iv bytea, key_wrap_tag bytea, key_wrapped_dek bytea)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  held record;
BEGIN
  PERFORM set_config('app.job_purpose', 'link_shortener_config_put', true);
  PERFORM app.credential_caller(link_shortener_config_put.workspace_id, 'settings.manage');
  SELECT c.id, c.generation INTO held FROM app.link_shortener_configs AS c
    WHERE c.workspace_id = link_shortener_config_put.workspace_id FOR UPDATE;
  BEGIN
    IF NOT FOUND THEN
      IF link_shortener_config_put.generation <> 1 THEN
        RAISE EXCEPTION 'link_shortener: version_changed' USING ERRCODE = 'SH409';
      END IF;
      INSERT INTO app.link_shortener_configs (id, workspace_id, endpoint, url_field, auth_header, response_path,
          generation, key_format_version, key_key_id, key_iv, key_ciphertext, key_auth_tag, key_wrap_iv,
          key_wrap_tag, key_wrapped_dek, created_by)
        VALUES (link_shortener_config_put.config_id, link_shortener_config_put.workspace_id,
          link_shortener_config_put.endpoint, link_shortener_config_put.url_field,
          link_shortener_config_put.auth_header, link_shortener_config_put.response_path,
          link_shortener_config_put.generation, link_shortener_config_put.key_format_version,
          link_shortener_config_put.key_key_id, link_shortener_config_put.key_iv,
          link_shortener_config_put.key_ciphertext, link_shortener_config_put.key_auth_tag,
          link_shortener_config_put.key_wrap_iv, link_shortener_config_put.key_wrap_tag,
          link_shortener_config_put.key_wrapped_dek, app.principal_id());
    ELSE
      IF held.id <> link_shortener_config_put.config_id
          OR held.generation + 1 <> link_shortener_config_put.generation THEN
        RAISE EXCEPTION 'link_shortener: version_changed' USING ERRCODE = 'SH409';
      END IF;
      UPDATE app.link_shortener_configs AS c SET endpoint = link_shortener_config_put.endpoint,
          url_field = link_shortener_config_put.url_field, auth_header = link_shortener_config_put.auth_header,
          response_path = link_shortener_config_put.response_path, generation = link_shortener_config_put.generation,
          key_format_version = link_shortener_config_put.key_format_version,
          key_key_id = link_shortener_config_put.key_key_id, key_iv = link_shortener_config_put.key_iv,
          key_ciphertext = link_shortener_config_put.key_ciphertext,
          key_auth_tag = link_shortener_config_put.key_auth_tag, key_wrap_iv = link_shortener_config_put.key_wrap_iv,
          key_wrap_tag = link_shortener_config_put.key_wrap_tag,
          key_wrapped_dek = link_shortener_config_put.key_wrapped_dek, updated_at = clock_timestamp()
        WHERE c.id = held.id;
    END IF;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'link_shortener: version_changed' USING ERRCODE = 'SH409';
  END;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN link_shortener_config_put.generation;
END
$$;

CREATE OR REPLACE FUNCTION app.link_shortener_config_delete(workspace_id uuid)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  removed integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'link_shortener_config_delete', true);
  PERFORM app.credential_caller(link_shortener_config_delete.workspace_id, 'settings.manage');
  PERFORM 1 FROM app.link_shortener_configs AS c
    WHERE c.workspace_id = link_shortener_config_delete.workspace_id FOR UPDATE;
  DELETE FROM app.link_shortener_configs AS c WHERE c.workspace_id = link_shortener_config_delete.workspace_id;
  GET DIAGNOSTICS removed = ROW_COUNT;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN removed > 0;
END
$$;

CREATE OR REPLACE FUNCTION app.notification_target_open(workspace_id uuid, target_id uuid)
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
  PERFORM app.credential_caller(notification_target_open.workspace_id, 'settings.manage');
  RETURN QUERY
    SELECT t.id, t.kind, t.generation, t.secret_format_version, t.secret_key_id, t.secret_iv, t.secret_ciphertext,
        t.secret_auth_tag, t.secret_wrap_iv, t.secret_wrap_tag, t.secret_wrapped_dek, s.salt
      FROM app.notification_targets AS t
      LEFT JOIN app.workspace_key_salts AS s ON s.workspace_id = t.workspace_id
      WHERE t.workspace_id = notification_target_open.workspace_id AND t.id = notification_target_open.target_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

CREATE OR REPLACE FUNCTION app.notification_target_save(
  p_ws uuid, p_id uuid, p_kind text, p_name text, p_groups text[], p_generation integer,
  p_format_version integer, p_key_id text, p_iv bytea, p_ciphertext bytea, p_auth_tag bytea, p_wrap_iv bytea,
  p_wrap_tag bytea, p_wrapped_dek bytea)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  held record;
BEGIN
  PERFORM set_config('app.job_purpose', 'notification_target_save', true);
  PERFORM app.credential_caller(p_ws, 'settings.manage');
  IF p_id IS NULL OR p_kind IS NULL OR p_kind NOT IN ('slack', 'discord', 'telegram') OR p_name IS NULL
     OR char_length(p_name) NOT BETWEEN 1 AND 60 OR p_groups IS NULL OR p_generation IS NULL THEN
    RAISE EXCEPTION 'notification_target: the kind, the name or the groups are not valid' USING ERRCODE = '22023';
  END IF;
  PERFORM 1 FROM app.workspaces AS w WHERE w.id = p_ws FOR NO KEY UPDATE;
  SELECT t.kind, t.generation INTO held FROM app.notification_targets AS t
    WHERE t.workspace_id = p_ws AND t.id = p_id FOR UPDATE;
  IF NOT FOUND THEN
    IF p_generation <> 1 THEN
      RAISE EXCEPTION 'notification_target: version_changed' USING ERRCODE = 'SH409';
    END IF;
    IF (SELECT count(*) FROM app.notification_targets AS t WHERE t.workspace_id = p_ws) >= 10 THEN
      RAISE EXCEPTION 'notification_target: this workspace holds the most targets it may' USING ERRCODE = '54000';
    END IF;
    INSERT INTO app.notification_targets (id, workspace_id, kind, name, event_groups, generation,
        secret_format_version, secret_key_id, secret_iv, secret_ciphertext, secret_auth_tag, secret_wrap_iv,
        secret_wrap_tag, secret_wrapped_dek)
      VALUES (p_id, p_ws, p_kind, p_name, p_groups, p_generation, p_format_version, p_key_id, p_iv, p_ciphertext,
        p_auth_tag, p_wrap_iv, p_wrap_tag, p_wrapped_dek);
  ELSE
    IF held.kind <> p_kind THEN
      RAISE EXCEPTION 'notification_target: wrong_state' USING ERRCODE = 'SH422';
    END IF;
    IF held.generation + 1 <> p_generation THEN
      RAISE EXCEPTION 'notification_target: version_changed' USING ERRCODE = 'SH409';
    END IF;
    UPDATE app.notification_targets AS t SET name = p_name, event_groups = p_groups, generation = p_generation,
        secret_format_version = p_format_version, secret_key_id = p_key_id, secret_iv = p_iv,
        secret_ciphertext = p_ciphertext, secret_auth_tag = p_auth_tag, secret_wrap_iv = p_wrap_iv,
        secret_wrap_tag = p_wrap_tag, secret_wrapped_dek = p_wrapped_dek, consecutive_failures = 0,
        failing_since = NULL, last_error_code = NULL, updated_at = clock_timestamp()
      WHERE t.workspace_id = p_ws AND t.id = p_id;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN p_generation;
END
$$;

CREATE OR REPLACE FUNCTION app.notification_target_delete(p_ws uuid, p_id uuid)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  gone integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'notification_target_delete', true);
  PERFORM app.credential_caller(p_ws, 'settings.manage');
  DELETE FROM app.notification_targets AS t WHERE t.workspace_id = p_ws AND t.id = p_id;
  GET DIAGNOSTICS gone = ROW_COUNT;
  IF gone = 0 THEN
    RAISE EXCEPTION 'notification_target: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN true;
END
$$;

CREATE OR REPLACE FUNCTION app.oauth_flow_put(
  flow_id uuid, workspace_id uuid, provider_id text, state_hash bytea, channel_id uuid, instance_host text,
  format_version integer, key_id text, iv bytea, ciphertext bytea, auth_tag bytea, wrap_iv bytea, wrap_tag bytea,
  wrapped_dek bytea, request_uri text)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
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

CREATE OR REPLACE FUNCTION app.oauth_flow_take(
  state_digest bytea, want_provider text, want_host text, request_id text, ip_hmac bytea)
RETURNS TABLE (
  outcome text, flow_id uuid, workspace_id uuid, user_id uuid, channel_id uuid, instance_host text, request_uri text,
  format_version integer, key_id text, iv bytea, ciphertext bytea, auth_tag bytea, wrap_iv bytea, wrap_tag bytea,
  wrapped_dek bytea)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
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

CREATE OR REPLACE FUNCTION app.connect_challenge_put(
  challenge_id uuid, workspace_id uuid, provider_id text, code_hash bytea, bot_digest bytea, channel_id uuid,
  format_version integer, key_id text, iv bytea, ciphertext bytea, auth_tag bytea, wrap_iv bytea, wrap_tag bytea,
  wrapped_dek bytea)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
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

CREATE OR REPLACE FUNCTION app.connect_challenge_renew(
  workspace_id uuid, provider_id text, challenge_id uuid, code_hash bytea)
RETURNS timestamptz
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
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

CREATE OR REPLACE FUNCTION app.connect_challenge_status(workspace_id uuid, provider_id text, challenge_id uuid)
RETURNS TABLE (state text, matched_title text, reason text)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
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

CREATE OR REPLACE FUNCTION app.provider_app_ensure(
  p_workspace_id uuid, p_id uuid, p_provider text, p_client_id text, p_redirect_uri text, p_format_version integer,
  p_key_id text,
  p_iv bytea, p_ciphertext bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea)
RETURNS TABLE (
  id uuid, client_id text, redirect_uri text, format_version integer, key_id text, iv bytea, ciphertext bytea,
  auth_tag bytea, wrap_iv bytea, wrap_tag bytea, wrapped_dek bytea, generation integer)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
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

CREATE OR REPLACE FUNCTION app.credential_destroy(workspace_id uuid, channel_id uuid)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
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

CREATE OR REPLACE FUNCTION app.instance_app_put(
  p_id uuid, p_ws uuid, p_provider text, p_host text, p_scopes text, p_client_id text, format_version integer,
  key_id text, iv bytea, ciphertext bytea, auth_tag bytea, wrap_iv bytea, wrap_tag bytea, wrapped_dek bytea,
  p_replaces text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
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

CREATE OR REPLACE FUNCTION app.instance_app_get(p_ws uuid, p_provider text, p_host text, p_scopes text)
RETURNS TABLE (
  id uuid, client_id text, format_version integer, key_id text, iv bytea, ciphertext bytea, auth_tag bytea,
  wrap_iv bytea, wrap_tag bytea, wrapped_dek bytea, generation integer)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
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

RESET ROLE;
