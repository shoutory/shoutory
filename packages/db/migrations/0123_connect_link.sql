-- Connect links: a link an agency gives a client so the client connects their own account, with no seat. The channel
-- waits for a member to confirm it. A connect link keeps one session per device that opened it, and each connect attempt
-- belongs to the device that started it. The link's session reaches the rows only through the functions below.

-- shoutory:accepted-lock a brief table lock to swap the check; the new one is added NOT VALID and validated by the next migration
ALTER TABLE app.share_links DROP CONSTRAINT share_links_kind_check;
-- shoutory:accepted-lock the check is added NOT VALID and validated by the next migration
ALTER TABLE app.share_links ADD CONSTRAINT share_links_kind_check
  CHECK (kind IN ('calendar', 'preview', 'connect')) NOT VALID;

-- The provider a link connects, the host it fixes for a provider that needs one, and the account the agency expects.
CREATE TABLE app.share_link_connect (
  workspace_id uuid NOT NULL,
  link_id uuid NOT NULL,
  provider_id text NOT NULL CHECK (char_length(provider_id) BETWEEN 1 AND 64),
  instance_host text CHECK (char_length(instance_host) BETWEEN 1 AND 253),
  expected_account text CHECK (char_length(expected_account) BETWEEN 1 AND 256),
  PRIMARY KEY (workspace_id, link_id),
  FOREIGN KEY (workspace_id, link_id) REFERENCES app.share_links (workspace_id, id) ON DELETE CASCADE
);
SELECT app.apply_rls_template('app.share_link_connect'::regclass, 'W');

-- One row per device that opened a connect link; the digest is never read by a runtime role.
CREATE TABLE app.share_link_devices (
  workspace_id uuid NOT NULL,
  link_id uuid NOT NULL,
  device_cookie_hash bytea NOT NULL CHECK (octet_length(device_cookie_hash) = 32),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (workspace_id, link_id, device_cookie_hash),
  FOREIGN KEY (workspace_id, link_id) REFERENCES app.share_links (workspace_id, id) ON DELETE CASCADE
);
-- shoutory:accepted-lock new empty table in this file
CREATE UNIQUE INDEX share_link_devices_device_key ON app.share_link_devices (device_cookie_hash);
SELECT app.apply_rls_template('app.share_link_devices'::regclass, 'W');

GRANT SELECT ON app.share_link_connect TO shoutory_app;
GRANT SELECT, INSERT ON app.share_link_connect TO shoutory_definer;
GRANT SELECT, INSERT, DELETE ON app.share_link_devices TO shoutory_definer;

CALL app.grant_purposes('share_link_connect', 'SELECT', ARRAY['connect_link']);
CALL app.grant_purposes('share_link_connect', 'INSERT', ARRAY['share_admin']);
CALL app.grant_purposes('share_link_devices', 'SELECT', ARRAY['share_open', 'share_context']);
CALL app.grant_purposes('share_link_devices', 'INSERT', ARRAY['share_open']);
CALL app.grant_purposes('share_link_devices', 'DELETE', ARRAY['share_open']);

-- A channel a link connected remembers the link; a purge of an old link leaves the channel and drops only that column.
ALTER TABLE app.channels ADD COLUMN connected_via_share_link_id uuid;
-- shoutory:accepted-lock the foreign key is added NOT VALID
ALTER TABLE app.channels ADD CONSTRAINT channels_connected_via_fkey
  FOREIGN KEY (workspace_id, connected_via_share_link_id) REFERENCES app.share_links (workspace_id, id)
  ON DELETE SET NULL (connected_via_share_link_id) NOT VALID;
-- shoutory:accepted-lock a brief table lock to swap the check; the new one is added NOT VALID and validated by the next migration
ALTER TABLE app.channels DROP CONSTRAINT channels_connection_state_check;
-- shoutory:accepted-lock the check is added NOT VALID and validated by the next migration
ALTER TABLE app.channels ADD CONSTRAINT channels_connection_state_check CHECK (connection_state IN (
  'connected', 'needs_reconnect', 'disconnected', 'revoked_by_provider', 'disabled', 'pending_confirmation')) NOT VALID;

-- A flow is a member's or a link's: the link's carries the link and the device that started it.
-- shoutory:accepted-lock dropping NOT NULL is a catalog-only change
ALTER TABLE app.oauth_flows ALTER COLUMN user_id DROP NOT NULL;
ALTER TABLE app.oauth_flows ADD COLUMN share_link_id uuid, ADD COLUMN share_device bytea;
-- shoutory:accepted-lock the check is added NOT VALID and validated by the next migration
ALTER TABLE app.oauth_flows ADD CONSTRAINT oauth_flows_owner_check
  CHECK ((user_id IS NULL) <> (share_link_id IS NULL)) NOT VALID;
-- shoutory:accepted-lock the check is added NOT VALID and validated by the next migration
ALTER TABLE app.oauth_flows ADD CONSTRAINT oauth_flows_share_device_check
  CHECK ((share_link_id IS NULL) = (share_device IS NULL)
    AND (share_device IS NULL OR octet_length(share_device) = 32)) NOT VALID;
-- shoutory:accepted-lock the foreign key is added NOT VALID
ALTER TABLE app.oauth_flows ADD CONSTRAINT oauth_flows_share_link_fkey
  FOREIGN KEY (workspace_id, share_link_id) REFERENCES app.share_links (workspace_id, id) ON DELETE CASCADE NOT VALID;

-- What the link session's definers read and write, under one purpose; the member confirm has its own.
CALL app.grant_purposes('workspaces', 'SELECT', ARRAY['connect_link', 'confirm_linked_channel']);
CALL app.grant_purposes('share_links', 'SELECT', ARRAY['connect_link']);
CALL app.grant_purposes('share_links', 'UPDATE', ARRAY['connect_link']);
CALL app.grant_purposes('oauth_flows', 'SELECT', ARRAY['connect_link']);
CALL app.grant_purposes('oauth_flows', 'INSERT', ARRAY['connect_link']);
CALL app.grant_purposes('oauth_flows', 'UPDATE', ARRAY['connect_link']);
CALL app.grant_purposes('channels', 'SELECT', ARRAY['connect_link', 'confirm_linked_channel']);
CALL app.grant_purposes('channels', 'INSERT', ARRAY['connect_link']);
CALL app.grant_purposes('channels', 'UPDATE', ARRAY['connect_link', 'confirm_linked_channel']);
CALL app.grant_purposes('channel_credentials', 'SELECT', ARRAY['connect_link']);
CALL app.grant_purposes('channel_credentials', 'INSERT', ARRAY['connect_link']);
CALL app.grant_purposes('channel_credentials', 'UPDATE', ARRAY['connect_link']);
CALL app.grant_purposes('workspace_key_salts', 'SELECT', ARRAY['connect_link']);
CALL app.grant_purposes('workspace_key_salts', 'INSERT', ARRAY['connect_link']);
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['workspace_members', 'organization_members', 'roles'] LOOP
    CALL app.grant_purposes(t, 'SELECT', ARRAY['connect_link', 'confirm_linked_channel']);
  END LOOP;
END
$$;

SET ROLE shoutory_definer;

-- A connect link also ends when the member who made it can no longer manage channels: the provider app and the key salt
-- are used with that member's authority, so the link would only fail later. Every refusal still reads the same.
CREATE OR REPLACE FUNCTION app.share_lock_link(p_ws uuid, p_kind text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  mine constant uuid := app.portal_grant_id();
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'portal' OR app.portal_link_kind() IS DISTINCT FROM p_kind
     OR mine IS NULL OR p_ws IS NULL OR NOT (p_ws = ANY (app.ws_ids())) THEN
    RAISE EXCEPTION 'share: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM app.share_links AS l JOIN app.workspaces AS w ON w.id = l.workspace_id AND w.archived_at IS NULL
    WHERE l.workspace_id = p_ws AND l.id = mine AND l.kind = p_kind AND l.revoked_at IS NULL
      AND l.expires_at > clock_timestamp()
      AND (p_kind <> 'connect' OR app.tenancy_rank(p_ws, l.created_by) >= app.role_weight('admin')) FOR SHARE OF l;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'share: refused' USING ERRCODE = '42501';
  END IF;
END
$$;

-- A connect link's session is found by any of the devices that opened it; the other kinds keep their one device.
CREATE OR REPLACE FUNCTION app.share_context(p_device bytea)
RETURNS TABLE (link_id uuid, workspace_id uuid, organization_id uuid, kind text, expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR app.job_purpose() IS DISTINCT FROM 'share_context' THEN
    RAISE EXCEPTION 'share: refused' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY SELECT l.id, l.workspace_id, w.organization_id, l.kind, l.expires_at
    FROM app.share_links AS l
    JOIN app.workspaces AS w ON w.id = l.workspace_id AND w.archived_at IS NULL
    WHERE l.revoked_at IS NULL AND l.expires_at > clock_timestamp()
      AND (l.device_cookie_hash = p_device
        OR (l.kind = 'connect' AND EXISTS (SELECT 1 FROM app.share_link_devices AS d
          WHERE d.workspace_id = l.workspace_id AND d.link_id = l.id AND d.device_cookie_hash = p_device)));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- The open POST for all three kinds. A connect link is never consumed and keeps a session for each of its newest ten
-- devices, so a later device ends none of the earlier ones.
CREATE OR REPLACE FUNCTION app.share_open(
  p_token bytea, p_kind text, p_new_device bytea, p_current bytea, p_request_id text, p_ip bytea, p_drained boolean)
RETURNS TABLE (outcome text, own_device boolean, expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  prior text := current_setting('app.job_purpose', true);
  opened record;
  seen record;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR app.job_purpose() IS DISTINCT FROM 'share_open' THEN
    RAISE EXCEPTION 'share: refused' USING ERRCODE = '42501';
  END IF;
  IF p_token IS NULL OR octet_length(p_token) <> 32 OR p_kind IS NULL
     OR p_kind NOT IN ('calendar', 'preview', 'connect')
     OR p_new_device IS NULL OR octet_length(p_new_device) <> 32
     OR (p_current IS NOT NULL AND octet_length(p_current) <> 32) OR p_request_id IS NULL
     OR char_length(p_request_id) NOT BETWEEN 1 AND 128 OR p_ip IS NULL OR octet_length(p_ip) <> 32
     OR p_drained IS NULL THEN
    RAISE EXCEPTION 'share: invalid open' USING ERRCODE = '22023';
  END IF;
  UPDATE app.share_links AS l
    SET consumed_at = CASE WHEN l.kind = 'preview' THEN clock_timestamp() ELSE l.consumed_at END,
      device_cookie_hash = CASE WHEN l.kind = 'connect' THEN l.device_cookie_hash ELSE p_new_device END,
      last_used_at = clock_timestamp()
    FROM app.workspaces AS w
    WHERE l.token_hash = p_token AND l.kind = p_kind AND l.revoked_at IS NULL AND l.expires_at > clock_timestamp()
      AND (l.kind <> 'preview' OR l.consumed_at IS NULL) AND w.id = l.workspace_id AND w.archived_at IS NULL
    RETURNING l.id, l.workspace_id AS ws, l.kind AS k, l.expires_at AS ex, w.organization_id AS org INTO opened;
  IF FOUND THEN
    IF opened.k = 'connect' THEN
      WITH replaced AS (
        DELETE FROM app.share_link_devices AS d
          WHERE d.workspace_id = opened.ws AND d.link_id = opened.id AND d.device_cookie_hash = p_current
          RETURNING d.device_cookie_hash)
      INSERT INTO app.share_link_devices (workspace_id, link_id, device_cookie_hash)
        SELECT opened.ws, opened.id, p_new_device ON CONFLICT DO NOTHING;
      DELETE FROM app.share_link_devices AS d
        WHERE d.workspace_id = opened.ws AND d.link_id = opened.id AND d.device_cookie_hash IN (
          SELECT x.device_cookie_hash FROM app.share_link_devices AS x
            WHERE x.workspace_id = opened.ws AND x.link_id = opened.id
            ORDER BY x.created_at DESC, x.device_cookie_hash OFFSET 10);
    END IF;
    PERFORM app.audit_append(opened.ws, opened.org, 'share', opened.id::text, 'share.opened', 'share_link',
      opened.id::text, p_request_id, p_ip, '{}');
    IF p_drained THEN
      PERFORM app.audit_append(opened.ws, opened.org, 'share', opened.id::text, 'share.link_locked', 'share_link',
        opened.id::text, p_request_id, p_ip, '{}');
    END IF;
    RETURN QUERY SELECT 'opened', false, opened.ex;
  ELSE
    SELECT l.id, l.workspace_id AS ws, l.kind AS k, l.revoked_at, l.expires_at AS ex, l.consumed_at,
        l.device_cookie_hash AS device, w.archived_at AS archived, w.organization_id AS org INTO seen
      FROM app.share_links AS l JOIN app.workspaces AS w ON w.id = l.workspace_id
      WHERE l.token_hash = p_token;
    IF FOUND AND p_drained THEN
      PERFORM app.audit_append(seen.ws, seen.org, 'share', seen.id::text, 'share.link_locked', 'share_link',
        seen.id::text, p_request_id, p_ip, '{}');
    END IF;
    IF NOT FOUND OR seen.k <> p_kind OR seen.revoked_at IS NOT NULL OR seen.ex <= clock_timestamp() THEN
      RETURN QUERY SELECT 'dead', false, NULL::timestamptz;
    ELSIF seen.archived IS NOT NULL THEN
      RETURN QUERY SELECT 'unavailable', false, NULL::timestamptz;
    ELSIF p_kind = 'preview' AND seen.consumed_at IS NOT NULL THEN
      RETURN QUERY SELECT 'consumed', p_current IS NOT NULL AND p_current = seen.device, seen.ex;
    ELSE
      RETURN QUERY SELECT 'dead', false, NULL::timestamptz;
    END IF;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- A link of any kind; a connect link names its provider, and the host it fixes and the account it expects when the
-- provider has them. The route checks which providers can be linked.
DROP FUNCTION app.create_share_link(uuid, text, uuid, timestamptz, bytea);
CREATE FUNCTION app.create_share_link(
  p_ws uuid, p_kind text, p_post uuid, p_expires timestamptz, p_token_hash bytea, p_provider text DEFAULT NULL,
  p_host text DEFAULT NULL, p_expected text DEFAULT NULL)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  made constant uuid := uuidv7();
  stamp constant timestamptz := clock_timestamp();
  pinned uuid;
  violated text;
BEGIN
  PERFORM set_config('app.job_purpose', 'share_admin', true);
  IF p_ws IS NULL OR p_kind IS NULL OR p_expires IS NULL OR p_token_hash IS NULL
     OR octet_length(p_token_hash) <> 32 OR p_kind NOT IN ('calendar', 'preview', 'connect')
     OR (p_kind = 'preview') <> (p_post IS NOT NULL) OR (p_kind = 'connect') <> (p_provider IS NOT NULL)
     OR (p_kind <> 'connect' AND (p_host IS NOT NULL OR p_expected IS NOT NULL))
     OR p_expires <= stamp OR p_expires > stamp + interval '90 days' THEN
    RAISE EXCEPTION 'share: invalid link' USING ERRCODE = '22023';
  END IF;
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL OR NOT (p_ws = ANY (app.ws_ids()))
     OR app.tenancy_rank(p_ws, caller) < app.role_weight('admin') THEN
    RAISE EXCEPTION 'share: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM app.workspaces AS w WHERE w.id = p_ws AND w.archived_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'share: refused' USING ERRCODE = '42501';
  END IF;
  IF p_kind = 'preview' THEN
    SELECT p.current_version_id INTO pinned
      FROM app.posts AS p WHERE p.workspace_id = p_ws AND p.id = p_post AND p.deleted_at IS NULL;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'share: refused' USING ERRCODE = '42501';
    ELSIF pinned IS NULL THEN
      RAISE EXCEPTION 'share: invalid link' USING ERRCODE = '22023';
    END IF;
  END IF;
  IF (SELECT count(*) FROM app.share_links AS l
      WHERE l.workspace_id = p_ws AND l.revoked_at IS NULL AND l.expires_at > stamp) >= 200 THEN
    RAISE EXCEPTION 'share: too many links' USING ERRCODE = '53400';
  END IF;
  BEGIN
    INSERT INTO app.share_links (id, workspace_id, kind, token_hash, expires_at, created_by)
      VALUES (made, p_ws, p_kind, p_token_hash, p_expires, caller);
  EXCEPTION WHEN unique_violation THEN
    GET STACKED DIAGNOSTICS violated = CONSTRAINT_NAME;
    IF violated IS DISTINCT FROM 'share_links_token_key' THEN
      RAISE;
    END IF;
    RAISE EXCEPTION 'share: token_reused' USING ERRCODE = 'SH409';
  END;
  IF p_kind = 'preview' THEN
    INSERT INTO app.share_link_items (workspace_id, link_id, post_id, version_id) VALUES (p_ws, made, p_post, pinned);
  ELSIF p_kind = 'connect' THEN
    INSERT INTO app.share_link_connect (workspace_id, link_id, provider_id, instance_host, expected_account)
      VALUES (p_ws, made, p_provider, p_host, p_expected);
  END IF;
  PERFORM app.audit_insert('share.created', 'share_link', made::text, NULL, NULL,
    jsonb_build_object('kind', p_kind, 'expires_at', p_expires));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN made;
END
$$;

-- A link flow is the link's and a member's flow is the member's: each take leaves the other kind's row unspent and names
-- the kind, so a person with both sessions in one browser cannot burn the other flow.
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
      WHEN app.tenancy_rank(hit.workspace_id, caller) < 4 THEN 'not_admin'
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

-- A channel still waiting for a member cannot be disabled: it never was connected, and `disabled_from_state` has no
-- value for it. Disconnecting it is allowed.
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
  PERFORM app.tenancy_enter('channel_disable', channel_disable.workspace_id, caller, 4);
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

-- What the page of a connect link shows and the call needs before it starts: the provider, the fixed host, the account
-- the agency expects and the member who made the link, whose authority registers an app on the host.
CREATE FUNCTION app.connect_link_facts(p_ws uuid)
RETURNS TABLE (
  provider_id text, instance_host text, expected_account text, expires_at timestamptz, created_by uuid)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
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

-- The workspace's key salt, made on first use: the sealed flow and the sealed credential are bound to it.
CREATE FUNCTION app.connect_link_salt(p_ws uuid, p_salt bytea)
RETURNS bytea
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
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

-- Starts one flow of the link, bound to the device that asked. The provider and the host are the link's own.
CREATE FUNCTION app.connect_link_begin(
  p_ws uuid, p_flow uuid, p_device bytea, p_state bytea, p_format_version integer, p_key_id text, p_iv bytea,
  p_ciphertext bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_request_uri text)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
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

-- Spends the state of a flow of this link on the device that started it. A state of another link, of a member or of
-- another device is refused and left unspent, so the one it belongs to can still finish; every other refusal spends it.
CREATE FUNCTION app.connect_link_take(
  p_ws uuid, p_device bytea, p_state bytea, p_provider text, p_host text, p_request_id text, p_ip bytea)
RETURNS TABLE (
  outcome text, flow_id uuid, workspace_id uuid, channel_id uuid, instance_host text, request_uri text,
  format_version integer, key_id text, iv bytea, ciphertext bytea, auth_tag bytea, wrap_iv bytea, wrap_tag bytea,
  wrapped_dek bytea, expected_account text)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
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

-- The channel of the account a link connected. A new account makes a channel waiting for a member. The same account
-- again refreshes a channel a member already confirmed or one the provider ended (it is connected again), and leaves a
-- waiting one waiting. A channel a member turned off or disconnected is never brought back by a link: the answer is
-- the outcome refused, with an audit row. Another account never touches an existing channel.
CREATE FUNCTION app.connect_link_channel(
  p_ws uuid, p_provider text, p_account_kind text, p_provider_account_id text, p_instance_host text,
  p_display_name text, p_handle text, p_avatar text, p_request_id text, p_ip bytea)
RETURNS TABLE (channel_id uuid, next_generation integer, state text, outcome text)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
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

-- The sealed credential of the channel the step above returned. A channel a member had confirmed (or one waiting for a
-- reconnect) is connected again; a channel waiting for a member keeps waiting.
CREATE FUNCTION app.connect_link_store(
  p_ws uuid, p_channel uuid, p_expected_generation integer, p_format_version integer, p_key_id text, p_iv bytea,
  p_ciphertext bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea,
  p_access_expires_at timestamptz, p_refresh_expires_at timestamptz, p_refresh_digest text, p_request_id text,
  p_ip bytea)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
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

-- A member of rank Admin or above lets a channel a client connected go live. A channel in any other state is refused.
CREATE FUNCTION app.confirm_linked_channel(p_ws uuid, p_channel uuid, p_request_id text, p_ip bytea)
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
  PERFORM app.tenancy_enter('confirm_linked_channel', p_ws, caller, 4);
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
    ('connect_link_callback', 20, 600)
  ) AS l (name, capacity, refill_seconds) WHERE l.name = scope
$$;

REVOKE ALL ON FUNCTION app.create_share_link(uuid, text, uuid, timestamptz, bytea, text, text, text),
  app.connect_link_facts(uuid), app.connect_link_salt(uuid, bytea),
  app.connect_link_begin(uuid, uuid, bytea, bytea, integer, text, bytea, bytea, bytea, bytea, bytea, bytea, text),
  app.connect_link_take(uuid, bytea, bytea, text, text, text, bytea),
  app.connect_link_channel(uuid, text, text, text, text, text, text, text, text, bytea),
  app.connect_link_store(uuid, uuid, integer, integer, text, bytea, bytea, bytea, bytea, bytea, bytea, timestamptz,
    timestamptz, text, text, bytea),
  app.confirm_linked_channel(uuid, uuid, text, bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.create_share_link(uuid, text, uuid, timestamptz, bytea, text, text, text),
  app.connect_link_facts(uuid), app.connect_link_salt(uuid, bytea),
  app.connect_link_begin(uuid, uuid, bytea, bytea, integer, text, bytea, bytea, bytea, bytea, bytea, bytea, text),
  app.connect_link_take(uuid, bytea, bytea, text, text, text, bytea),
  app.connect_link_channel(uuid, text, text, text, text, text, text, text, text, bytea),
  app.connect_link_store(uuid, uuid, integer, integer, text, bytea, bytea, bytea, bytea, bytea, bytea, timestamptz,
    timestamptz, text, text, bytea),
  app.confirm_linked_channel(uuid, uuid, text, bytea) TO shoutory_app;
RESET ROLE;

-- shoutory:accepted-lock the throttle table is small and its rows expire
ALTER TABLE app.rate_buckets DROP CONSTRAINT rate_buckets_scope_check;
-- shoutory:accepted-lock same small table, same transaction
ALTER TABLE app.rate_buckets ADD CONSTRAINT rate_buckets_scope_check CHECK (scope IN (
  'login_account', 'login_ip', 'verification_resend', 'invite', 'invite_accept', 'unsubscribe',
  'two_factor', 'password_reset', 'totp_code', 'link_confirm', 'tenant_create', 'connect_start', 'connect_callback',
  'post_autosave', 'account', 'chat', 'webhook', 'instance', 'app', 'api_principal', 'mention_lookup',
  'shortener_test', 'magic_link_send_email', 'magic_link_send_ip', 'magic_link_guess_ip',
  'portal_ip', 'portal_link', 'portal_new_link', 'portal_lock_notice', 'portal_mail',
  'portal_read', 'portal_decide', 'portal_comment', 'share_ip', 'share_link', 'share_comment',
  'connect_link_ip', 'connect_link', 'connect_link_callback')) NOT VALID;
