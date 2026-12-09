-- The public API foundation: a request log kept thirty days, the limits of the API's own buckets, and the idempotency
-- definers over the table of 0018. The runtime role reads its workspace's log rows and writes none: every row comes
-- from api_log_write, which checks the principal against the workspace it names.

-- A request that reached a workspace route. The route is the template, never the path; there is no address and no
-- credential digest. A row outlives nothing: its day's leaf is dropped when the thirty days are over.
CREATE TABLE app.api_request_log (
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  id uuid NOT NULL DEFAULT uuidv7(),
  workspace_id uuid NOT NULL,
  principal_kind text NOT NULL CHECK (principal_kind IN ('user', 'service')),
  principal_id uuid NOT NULL,
  route text NOT NULL CHECK (char_length(route) BETWEEN 1 AND 200),
  method text NOT NULL CHECK (method IN ('GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS')),
  status integer NOT NULL CHECK (status BETWEEN 100 AND 599),
  duration_ms integer NOT NULL CHECK (duration_ms >= 0),
  request_id text NOT NULL CHECK (char_length(request_id) BETWEEN 1 AND 128),
  PRIMARY KEY (at, id)
) PARTITION BY RANGE (at);

-- A request with no workspace: a refused one, one before authentication, a read of the caller's own account. No
-- member reads it; an instance admin does, through api_log_instance_read.
CREATE TABLE app.api_request_log_instance (
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  id uuid NOT NULL DEFAULT uuidv7(),
  principal_kind text CHECK (principal_kind IN ('user', 'service')),
  principal_id uuid,
  route text NOT NULL CHECK (char_length(route) BETWEEN 1 AND 200),
  method text NOT NULL CHECK (method IN ('GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS')),
  status integer NOT NULL CHECK (status BETWEEN 100 AND 599),
  duration_ms integer NOT NULL CHECK (duration_ms >= 0),
  request_id text NOT NULL CHECK (char_length(request_id) BETWEEN 1 AND 128),
  CONSTRAINT api_request_log_instance_principal_check CHECK ((principal_kind IS NULL) = (principal_id IS NULL)),
  PRIMARY KEY (at, id)
) PARTITION BY RANGE (at);

SELECT app.apply_rls_template('app.api_request_log'::regclass, 'A');
SELECT app.apply_rls_template('app.api_request_log_instance'::regclass, 'I');
GRANT SELECT ON app.api_request_log TO shoutory_app;

CALL app.grant_purposes('api_request_log', 'INSERT', ARRAY['api_log_write']);
CALL app.grant_purposes('api_request_log_instance', 'INSERT', ARRAY['api_log_write']);
CALL app.grant_purposes('api_request_log_instance', 'SELECT', ARRAY['api_log_instance_read']);
CALL app.grant_purposes('instance_admins', 'SELECT', ARRAY['api_log_instance_read']);

-- The caller's rank in the workspace is read by api_rank alone, which the log and the idempotency definers call: every
-- row written to these tables evaluates each purpose policy they carry, so one policy each keeps those writes cheap.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['workspaces', 'workspace_members', 'organization_members', 'roles'] LOOP
    CALL app.grant_purposes(t, 'SELECT', ARRAY['api_rank']);
  END LOOP;
END
$$;

GRANT INSERT ON app.idempotency_keys TO shoutory_definer;
GRANT UPDATE (request_hash, state, in_flight_until, response_status, response_body, resource_ids, expires_at)
  ON app.idempotency_keys TO shoutory_definer;
CALL app.grant_purposes('idempotency_keys', 'SELECT', ARRAY['idem_begin', 'idem_finish']);
CALL app.grant_purposes('idempotency_keys', 'INSERT', ARRAY['idem_begin']);
CALL app.grant_purposes('idempotency_keys', 'UPDATE', ARRAY['idem_begin', 'idem_finish']);

CREATE POLICY retention_seed_insert ON app.retention_classes FOR INSERT TO shoutory_owner WITH CHECK (true);
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, partition_unit) VALUES
  ('api_request_log', 'app.api_request_log', 'partition', NULL, interval '30 days', 'day'),
  ('api_request_log_instance', 'app.api_request_log_instance', 'partition', NULL, interval '30 days', 'day');
DROP POLICY retention_seed_insert ON app.retention_classes;

CREATE POLICY tenant_data_catalog_seed ON app.tenant_data_catalog FOR ALL TO shoutory_owner
  USING (true) WITH CHECK (true);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank)
  VALUES ('api_request_log', 'workspace', false, false, 'kept: thirty-day retention drops its leaves, never a purge',
    NULL, NULL);
DROP POLICY tenant_data_catalog_seed ON app.tenant_data_catalog;

-- The scope list of the throttle buckets: api_principal never had a limit and is dropped; the API's own scopes join.
-- Constraints are added NOT VALID and validated in 0202.
-- shoutory:accepted-lock the throttle table is small and its rows expire; the lock is held for this migration only
ALTER TABLE app.rate_buckets DROP CONSTRAINT rate_buckets_scope_check;
-- shoutory:accepted-lock same small table, same transaction
ALTER TABLE app.rate_buckets ADD CONSTRAINT rate_buckets_scope_check CHECK (scope IN (
  'login_account', 'login_ip', 'verification_resend', 'invite', 'invite_accept', 'unsubscribe',
  'two_factor', 'password_reset', 'totp_code', 'link_confirm', 'tenant_create', 'connect_start', 'connect_callback',
  'post_autosave', 'account', 'chat', 'webhook', 'instance', 'app', 'mention_lookup',
  'shortener_test', 'magic_link_send_email', 'magic_link_send_ip', 'magic_link_guess_ip',
  'portal_ip', 'portal_link', 'portal_new_link', 'portal_lock_notice', 'portal_mail',
  'portal_read', 'portal_decide', 'portal_comment', 'share_ip', 'share_link', 'share_comment',
  'connect_link_ip', 'connect_link', 'connect_link_callback', 'target_test_message',
  'sso_discover_ip', 'sso_start_ip', 'branding_check',
  'api_key', 'api_user', 'ip', 'api_validate', 'cimd_fetch_host', 'cimd_fetch_global', 'webhook_test')) NOT VALID;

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
    ('sso_start_ip', 30, 900),
    ('branding_check', 10, 600),
    ('api_key', 600, 60),
    ('api_user', 1200, 60),
    ('ip', 300, 60),
    ('api_validate', 60, 60),
    ('cimd_fetch_host', 10, 60),
    ('cimd_fetch_global', 100, 60),
    ('webhook_test', 10, 300)
  ) AS l (name, capacity, refill_seconds) WHERE l.name = scope
$$;

RESET ROLE;

-- bucket_take answers no capacity or window, and the limits function is closed to the runtime role: this is the one
-- way the response headers learn the numbers, so TypeScript never repeats them.
CREATE FUNCTION app.bucket_policy(scope text)
RETURNS TABLE (capacity integer, refill_seconds integer)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
BEGIN
  SELECT l.capacity, l.refill_seconds INTO bucket_policy.capacity, bucket_policy.refill_seconds
    FROM app.bucket_limits(bucket_policy.scope) AS l;
  IF bucket_policy.capacity IS NULL THEN
    RAISE EXCEPTION 'bucket_policy refuses this scope' USING ERRCODE = '22023';
  END IF;
  RETURN NEXT;
END
$$;

-- Not an entry point of its own: only the three definers below call it, so no runtime role may execute it.
CREATE FUNCTION app.api_rank(ws uuid, who uuid)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  have integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'api_rank', true);
  have := app.tenancy_rank(api_rank.ws, api_rank.who);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN have;
END
$$;

-- Not an entry point of its own: a request log row is written for a principal the workspace knows. A request with no
-- workspace goes to the instance table, with or without a principal.
CREATE FUNCTION app.api_log_write(
  principal_kind text, principal_id uuid, workspace_id uuid, route text, method text, status integer,
  duration_ms integer, request_id text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'api_log_write', true);
  IF api_log_write.workspace_id IS NULL THEN
    INSERT INTO app.api_request_log_instance (principal_kind, principal_id, route, method, status, duration_ms, request_id)
      VALUES (api_log_write.principal_kind, api_log_write.principal_id, api_log_write.route, api_log_write.method,
        api_log_write.status, api_log_write.duration_ms, api_log_write.request_id);
  ELSE
    IF api_log_write.principal_kind IS DISTINCT FROM 'user' OR api_log_write.principal_id IS NULL
       OR app.api_rank(api_log_write.workspace_id, api_log_write.principal_id) = 0 THEN
      RAISE EXCEPTION 'api_log_write: refused' USING ERRCODE = '42501';
    END IF;
    INSERT INTO app.api_request_log (workspace_id, principal_kind, principal_id, route, method, status, duration_ms,
        request_id)
      VALUES (api_log_write.workspace_id, api_log_write.principal_kind, api_log_write.principal_id, api_log_write.route,
        api_log_write.method, api_log_write.status, api_log_write.duration_ms, api_log_write.request_id);
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- The newest rows first, at most 500 of them, and only for a signed-in instance admin.
CREATE FUNCTION app.api_log_instance_read(max_rows integer)
RETURNS TABLE (
  at timestamptz, id uuid, principal_kind text, principal_id uuid, route text, method text, status integer,
  duration_ms integer, request_id text)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'api_log_instance_read', true);
  IF app.principal_kind() IS DISTINCT FROM 'user' OR app.principal_id() IS NULL
     OR NOT EXISTS (SELECT 1 FROM app.instance_admins AS a WHERE a.user_id = app.principal_id()) THEN
    RAISE EXCEPTION 'api_log_instance_read: refused' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY SELECT l.at, l.id, l.principal_kind, l.principal_id, l.route, l.method, l.status, l.duration_ms,
      l.request_id
    FROM app.api_request_log_instance AS l ORDER BY l.at DESC, l.id DESC
    LIMIT least(greatest(api_log_instance_read.max_rows, 1), 500);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- The caller named must be in the workspace, and the key row is locked while it is read. A claim whose request
-- never finished (the in-flight lease ran out) is started again for the same request; while the key has not expired,
-- the same key with another request is a mismatch whatever its state. Only an expired key starts again for any request.
CREATE FUNCTION app.idem_begin(
  workspace_id uuid, principal_kind text, principal_id uuid, key text, request_hash bytea)
RETURNS TABLE (outcome text, response_status integer, response_body jsonb, resource_ids jsonb)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  made integer;
  seen app.idempotency_keys;
  stamp constant timestamptz := clock_timestamp();
BEGIN
  PERFORM set_config('app.job_purpose', 'idem_begin', true);
  IF idem_begin.principal_kind IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'idem_begin refuses this principal kind' USING ERRCODE = '22023';
  END IF;
  IF app.api_rank(idem_begin.workspace_id, idem_begin.principal_id) = 0 THEN
    RAISE EXCEPTION 'idem_begin: refused' USING ERRCODE = '42501';
  END IF;
  INSERT INTO app.idempotency_keys (workspace_id, principal_kind, principal_id, key, request_hash)
    VALUES (idem_begin.workspace_id, idem_begin.principal_kind, idem_begin.principal_id, idem_begin.key,
      idem_begin.request_hash)
    ON CONFLICT ON CONSTRAINT idempotency_keys_pkey DO NOTHING;
  GET DIAGNOSTICS made = ROW_COUNT;
  IF made = 1 THEN
    outcome := 'started';
  ELSE
    SELECT k.* INTO seen FROM app.idempotency_keys AS k
      WHERE k.workspace_id = idem_begin.workspace_id AND k.principal_kind = idem_begin.principal_kind
        AND k.principal_id = idem_begin.principal_id AND k.key = idem_begin.key
      FOR UPDATE;
    IF NOT FOUND THEN
      outcome := 'in_flight';
    ELSIF seen.expires_at > stamp AND seen.request_hash <> idem_begin.request_hash THEN
      outcome := 'mismatch';
    ELSIF seen.expires_at <= stamp OR (seen.state = 'in_flight' AND seen.in_flight_until <= stamp) THEN
      UPDATE app.idempotency_keys AS k SET request_hash = idem_begin.request_hash, state = 'in_flight',
          in_flight_until = stamp + interval '60 seconds', response_status = NULL, response_body = NULL,
          resource_ids = NULL, expires_at = stamp + interval '24 hours'
        WHERE k.workspace_id = idem_begin.workspace_id AND k.principal_kind = idem_begin.principal_kind
          AND k.principal_id = idem_begin.principal_id AND k.key = idem_begin.key;
      outcome := 'started';
    ELSIF seen.state = 'in_flight' THEN
      outcome := 'in_flight';
    ELSE
      outcome := 'replay';
      response_status := seen.response_status;
      response_body := seen.response_body;
      resource_ids := seen.resource_ids;
    END IF;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN NEXT;
END
$$;

-- Stores the answer of the request that began the key. A key that is not in flight for this request is refused like
-- any foreign row.
CREATE FUNCTION app.idem_finish(
  workspace_id uuid, principal_kind text, principal_id uuid, key text, request_hash bytea, response_status integer,
  response_body jsonb, resource_ids jsonb)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'idem_finish', true);
  IF idem_finish.principal_kind IS DISTINCT FROM 'user'
     OR app.api_rank(idem_finish.workspace_id, idem_finish.principal_id) = 0 THEN
    RAISE EXCEPTION 'idem_finish: refused' USING ERRCODE = '42501';
  END IF;
  UPDATE app.idempotency_keys AS k SET state = 'done', response_status = idem_finish.response_status,
      response_body = idem_finish.response_body, resource_ids = idem_finish.resource_ids
    WHERE k.workspace_id = idem_finish.workspace_id AND k.principal_kind = idem_finish.principal_kind
      AND k.principal_id = idem_finish.principal_id AND k.key = idem_finish.key
      AND k.request_hash = idem_finish.request_hash AND k.state = 'in_flight';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'idem_finish: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

REVOKE ALL ON FUNCTION app.bucket_policy(text), app.api_rank(uuid, uuid), app.api_log_write(text, uuid, uuid, text, text, integer, integer, text),
  app.api_log_instance_read(integer), app.idem_begin(uuid, text, uuid, text, bytea),
  app.idem_finish(uuid, text, uuid, text, bytea, integer, jsonb, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.api_log_write(text, uuid, uuid, text, text, integer, integer, text),
  app.api_log_instance_read(integer), app.idem_begin(uuid, text, uuid, text, bytea),
  app.idem_finish(uuid, text, uuid, text, bytea, integer, jsonb, jsonb) TO shoutory_app;
-- The limiter is built with the sign-in service, which holds the auth role's pool, like the throttle it sits beside.
GRANT EXECUTE ON FUNCTION app.bucket_policy(text) TO shoutory_auth;
ALTER FUNCTION app.bucket_policy(text) OWNER TO shoutory_definer;
ALTER FUNCTION app.api_rank(uuid, uuid) OWNER TO shoutory_definer;
ALTER FUNCTION app.api_log_write(text, uuid, uuid, text, text, integer, integer, text) OWNER TO shoutory_definer;
ALTER FUNCTION app.api_log_instance_read(integer) OWNER TO shoutory_definer;
ALTER FUNCTION app.idem_begin(uuid, text, uuid, text, bytea) OWNER TO shoutory_definer;
ALTER FUNCTION app.idem_finish(uuid, text, uuid, text, bytea, integer, jsonb, jsonb) OWNER TO shoutory_definer;

-- Creating a leaf needs the parent's owner, so both parents pass to the definer role; the first leaves are then made
-- as that role, exactly as the daily job will.
ALTER TABLE app.api_request_log OWNER TO shoutory_definer;
ALTER TABLE app.api_request_log_instance OWNER TO shoutory_definer;
SET ROLE shoutory_definer;
SELECT app.ensure_partitions();
RESET ROLE;
