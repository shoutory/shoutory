-- shoutory:baseline
-- webhook endpoints, their sealed secrets, the closed event list and the per-endpoint sequence

SET LOCAL check_function_bodies = false;

CREATE TABLE app.webhook_event_types (
    code text NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    description text NOT NULL,
    CONSTRAINT webhook_event_types_pkey PRIMARY KEY (code),
    CONSTRAINT webhook_event_types_code_check CHECK ((code ~ '^[a-z_]+(\.[a-z_]+)+$'::text)),
    CONSTRAINT webhook_event_types_version_check CHECK ((version >= 1)),
    CONSTRAINT webhook_event_types_description_check CHECK ((char_length(description) BETWEEN 1 AND 200))
);

ALTER TABLE app.webhook_event_types OWNER TO shoutory_owner;

INSERT INTO app.webhook_event_types (code, version, description) VALUES
  ('operation.published', 1, 'A post part was published and confirmed'),
  ('operation.failed', 1, 'A post part failed to publish'),
  ('operation.cancelled', 1, 'A post part was cancelled before it went out'),
  ('operation.missed', 1, 'A post part missed its time and was not published'),
  ('operation.superseded_after_unknown_outcome', 1, 'A post part with an unknown outcome was replaced by a new one'),
  ('operation.needs_human', 1, 'A post part needs a person to decide'),
  ('operation.unknown_external_state', 1, 'The network did not confirm whether a post part went out'),
  ('operation.unverified', 1, 'A post part was accepted but could not be read back'),
  ('approval.requested', 1, 'An approval was requested'),
  ('approval.decided', 1, 'An approval was decided'),
  ('post.created', 1, 'A post was created'),
  ('post.scheduled', 1, 'A post was scheduled'),
  ('post.partially_published', 1, 'Some parts of a post were published and others were not'),
  ('post.edit_published', 1, 'An edit of a published post reached the network'),
  ('post.edit_failed', 1, 'An edit of a published post failed'),
  ('post.deleted', 1, 'A published post was deleted on the network'),
  ('post.delete_failed', 1, 'Deleting a published post failed'),
  ('channel.connected', 1, 'A channel was connected'),
  ('channel.updated', 1, 'A channel was changed'),
  ('channel.disconnected', 1, 'A channel was disconnected'),
  ('channel.needs_reconnect', 1, 'A channel needs to be connected again');

ALTER TABLE ONLY app.webhook_event_types FORCE ROW LEVEL SECURITY;

ALTER TABLE app.webhook_event_types ENABLE ROW LEVEL SECURITY;

CREATE TABLE app.webhook_endpoints (
    id uuid DEFAULT uuidv7() NOT NULL,
    workspace_id uuid NOT NULL,
    url text NOT NULL,
    event_types text[] NOT NULL,
    status text DEFAULT 'active' NOT NULL,
    consecutive_failures integer DEFAULT 0 NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    generation integer DEFAULT 1 NOT NULL,
    secret_format_version integer NOT NULL,
    secret_key_id text NOT NULL,
    secret_iv bytea NOT NULL,
    secret_ciphertext bytea NOT NULL,
    secret_auth_tag bytea NOT NULL,
    secret_wrap_iv bytea NOT NULL,
    secret_wrap_tag bytea NOT NULL,
    secret_wrapped_dek bytea NOT NULL,
    previous_generation integer,
    previous_secret_format_version integer,
    previous_secret_key_id text,
    previous_secret_iv bytea,
    previous_secret_ciphertext bytea,
    previous_secret_auth_tag bytea,
    previous_secret_wrap_iv bytea,
    previous_secret_wrap_tag bytea,
    previous_secret_wrapped_dek bytea,
    overlap_until timestamp with time zone,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    -- The address as an export holds it: a receiver's token may sit in the query or the fragment.
    address text GENERATED ALWAYS AS (regexp_replace(url, '[?#].*$', '')) STORED,
    CONSTRAINT webhook_endpoints_pkey PRIMARY KEY (id),
    CONSTRAINT webhook_endpoints_workspace_id_key UNIQUE (workspace_id, id),
    CONSTRAINT webhook_endpoints_url_check CHECK ((char_length(url) BETWEEN 1 AND 2048)),
    CONSTRAINT webhook_endpoints_event_types_check CHECK (((cardinality(event_types) BETWEEN 1 AND 64) AND NOT ('*' = ANY (event_types)))),
    CONSTRAINT webhook_endpoints_status_check CHECK ((status = ANY (ARRAY['active'::text, 'disabled_failures'::text, 'disabled_by_user'::text]))),
    CONSTRAINT webhook_endpoints_consecutive_failures_check CHECK ((consecutive_failures >= 0)),
    CONSTRAINT webhook_endpoints_version_check CHECK ((version >= 1)),
    CONSTRAINT webhook_endpoints_generation_check CHECK ((generation >= 1)),
    CONSTRAINT webhook_endpoints_secret_key_id_check CHECK ((secret_key_id ~ '^[a-z0-9-]{1,32}$'::text)),
    CONSTRAINT webhook_endpoints_previous_check CHECK ((((previous_generation IS NULL) = (previous_secret_ciphertext IS NULL)) AND ((previous_generation IS NULL) = (overlap_until IS NULL)) AND ((previous_generation IS NULL) = (previous_secret_key_id IS NULL))))
);

ALTER TABLE ONLY app.webhook_endpoints FORCE ROW LEVEL SECURITY;

ALTER TABLE app.webhook_endpoints OWNER TO shoutory_owner;

ALTER TABLE ONLY app.webhook_endpoints
    ADD CONSTRAINT webhook_endpoints_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES app.workspaces(id);

CREATE TABLE app.webhook_endpoint_sequences (
    workspace_id uuid NOT NULL,
    endpoint_id uuid NOT NULL,
    next_seq bigint DEFAULT 1 NOT NULL,
    CONSTRAINT webhook_endpoint_sequences_pkey PRIMARY KEY (workspace_id, endpoint_id),
    CONSTRAINT webhook_endpoint_sequences_next_seq_check CHECK ((next_seq >= 1))
);

ALTER TABLE ONLY app.webhook_endpoint_sequences FORCE ROW LEVEL SECURITY;

ALTER TABLE app.webhook_endpoint_sequences OWNER TO shoutory_owner;

ALTER TABLE ONLY app.webhook_endpoint_sequences
    ADD CONSTRAINT webhook_endpoint_sequences_endpoint_fkey FOREIGN KEY (workspace_id, endpoint_id) REFERENCES app.webhook_endpoints(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE app.webhook_endpoints ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.webhook_endpoint_sequences ENABLE ROW LEVEL SECURITY;

CREATE POLICY portal_restrictive ON app.webhook_endpoints AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY portal_restrictive ON app.webhook_endpoint_sequences AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY w_select ON app.webhook_endpoints FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

CREATE POLICY w_select ON app.webhook_endpoint_sequences FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

SET ROLE shoutory_definer;

-- The caller of every webhook definer: a session user or a key acts with developers.manage of its (creator's) role.
CREATE FUNCTION app.webhook_caller(p_ws uuid) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  kind constant text := app.principal_kind();
  who constant uuid := app.principal_id();
  ok boolean := false;
  actor text;
BEGIN
  PERFORM set_config('app.job_purpose', 'api_rank', true);
  IF p_ws IS NOT NULL AND p_ws = ANY (app.ws_ids()) AND who IS NOT NULL THEN
    IF kind = 'user' THEN
      ok := 'developers.manage' = ANY (app.member_permissions(p_ws, who));
      actor := 'user';
    ELSIF kind = 'service' AND app.service_kind() = 'api_key' THEN
      ok := EXISTS (SELECT 1 FROM app.api_key_access(who, p_ws) AS a WHERE 'developers.manage' = ANY (a.permissions));
      actor := 'api_key';
    END IF;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  IF NOT ok THEN
    RAISE EXCEPTION 'webhook_endpoint: refused' USING ERRCODE = '42501';
  END IF;
  RETURN actor;
END
$$;

ALTER FUNCTION app.webhook_caller(p_ws uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.webhook_endpoints_guard() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  unknown integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'webhook_endpoints_guard', true);
  SELECT count(*) INTO unknown FROM unnest(NEW.event_types) AS e (code)
    WHERE NOT EXISTS (SELECT 1 FROM app.webhook_event_types AS t WHERE t.code = e.code);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  IF unknown > 0 OR (SELECT count(DISTINCT e) FROM unnest(NEW.event_types) AS e) <> cardinality(NEW.event_types) THEN
    RAISE EXCEPTION 'webhook_endpoint: the event list holds a name that is not in the catalogue' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;

ALTER FUNCTION app.webhook_endpoints_guard() OWNER TO shoutory_definer;

-- The key of a workspace's sealed secrets, made on first use; the caller is a manager of webhooks, a key included.
CREATE FUNCTION app.webhook_salt_ensure(p_ws uuid, p_salt bytea) RETURNS bytea
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  held bytea;
BEGIN
  PERFORM app.webhook_caller(p_ws);
  PERFORM set_config('app.job_purpose', 'webhook_salt_ensure', true);
  IF p_salt IS NULL OR octet_length(p_salt) <> 32 THEN
    RAISE EXCEPTION 'webhook_endpoint: the salt must be 32 bytes' USING ERRCODE = '22023';
  END IF;
  INSERT INTO app.workspace_key_salts (workspace_id, salt) VALUES (p_ws, p_salt)
    ON CONFLICT ON CONSTRAINT workspace_key_salts_pkey DO NOTHING;
  SELECT s.salt INTO held FROM app.workspace_key_salts AS s WHERE s.workspace_id = p_ws;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN held;
END
$$;

ALTER FUNCTION app.webhook_salt_ensure(p_ws uuid, p_salt bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.webhook_endpoint_create(p_ws uuid, p_id uuid, p_address text, p_events text[], p_format_version integer, p_key_id text, p_iv bytea, p_ciphertext bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_request_id text, p_ip bytea) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  actor text;
BEGIN
  actor := app.webhook_caller(p_ws);
  PERFORM set_config('app.job_purpose', 'webhook_endpoint_write', true);
  IF p_id IS NULL OR p_address IS NULL OR p_events IS NULL THEN
    RAISE EXCEPTION 'webhook_endpoint: a field is outside its bounds' USING ERRCODE = '22023';
  END IF;
  PERFORM 1 FROM app.workspaces AS w WHERE w.id = p_ws FOR NO KEY UPDATE;
  IF (SELECT count(*) FROM app.webhook_endpoints AS e WHERE e.workspace_id = p_ws) >= 20 THEN
    RAISE EXCEPTION 'webhook_endpoint: endpoint_cap' USING ERRCODE = '53400';
  END IF;
  INSERT INTO app.webhook_endpoints (id, workspace_id, url, event_types, secret_format_version, secret_key_id,
      secret_iv, secret_ciphertext, secret_auth_tag, secret_wrap_iv, secret_wrap_tag, secret_wrapped_dek)
    VALUES (p_id, p_ws, p_address, p_events, p_format_version, p_key_id, p_iv, p_ciphertext, p_auth_tag, p_wrap_iv,
      p_wrap_tag, p_wrapped_dek);
  INSERT INTO app.webhook_endpoint_sequences (workspace_id, endpoint_id) VALUES (p_ws, p_id);
  PERFORM app.audit_append(p_ws, app.org(), actor, app.principal_id()::text, 'webhook_endpoint.created',
    'webhook_endpoint', p_id::text, p_request_id, p_ip, jsonb_build_object('event_types', to_jsonb(p_events)));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN 1;
END
$$;

ALTER FUNCTION app.webhook_endpoint_create(p_ws uuid, p_id uuid, p_address text, p_events text[], p_format_version integer, p_key_id text, p_iv bytea, p_ciphertext bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_request_id text, p_ip bytea) OWNER TO shoutory_definer;

-- A change of the list, of the address (which brings a new secret and ends any overlap) or a disable by the user.
CREATE FUNCTION app.save_webhook_endpoint(p_ws uuid, p_id uuid, p_expected integer, p_address text, p_events text[], p_disable boolean, p_generation integer, p_format_version integer, p_key_id text, p_iv bytea, p_ciphertext bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_request_id text, p_ip bytea) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  actor text;
  held record;
  new_address text;
  new_events text[];
  moved boolean;
  listed boolean;
  disabling boolean;
  new_version integer;
BEGIN
  actor := app.webhook_caller(p_ws);
  PERFORM set_config('app.job_purpose', 'webhook_endpoint_write', true);
  SELECT e.url, e.event_types, e.status, e.version, e.generation INTO held FROM app.webhook_endpoints AS e
    WHERE e.workspace_id = p_ws AND e.id = p_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'webhook_endpoint: refused' USING ERRCODE = '42501';
  END IF;
  IF held.version IS DISTINCT FROM p_expected THEN
    RAISE EXCEPTION 'webhook_endpoint: version_changed' USING ERRCODE = 'SH409';
  END IF;
  new_address := coalesce(p_address, held.url);
  new_events := coalesce(p_events, held.event_types);
  moved := new_address <> held.url;
  listed := (SELECT array_agg(x ORDER BY x) FROM unnest(new_events) AS x)
    IS DISTINCT FROM (SELECT array_agg(x ORDER BY x) FROM unnest(held.event_types) AS x);
  disabling := coalesce(p_disable, false) AND held.status = 'active';
  IF moved AND (p_generation IS DISTINCT FROM held.generation + 1 OR p_ciphertext IS NULL) THEN
    RAISE EXCEPTION 'webhook_endpoint: version_changed' USING ERRCODE = 'SH409';
  END IF;
  IF NOT (moved OR listed OR disabling) THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN held.version;
  END IF;
  IF moved THEN
    UPDATE app.webhook_endpoints AS e SET url = new_address, event_types = new_events, generation = p_generation,
        secret_format_version = p_format_version, secret_key_id = p_key_id, secret_iv = p_iv,
        secret_ciphertext = p_ciphertext, secret_auth_tag = p_auth_tag, secret_wrap_iv = p_wrap_iv,
        secret_wrap_tag = p_wrap_tag, secret_wrapped_dek = p_wrapped_dek, previous_generation = NULL,
        previous_secret_format_version = NULL, previous_secret_key_id = NULL, previous_secret_iv = NULL,
        previous_secret_ciphertext = NULL, previous_secret_auth_tag = NULL, previous_secret_wrap_iv = NULL,
        previous_secret_wrap_tag = NULL, previous_secret_wrapped_dek = NULL, overlap_until = NULL,
        status = CASE WHEN disabling THEN 'disabled_by_user' ELSE e.status END,
        version = e.version + 1, updated_at = clock_timestamp()
      WHERE e.workspace_id = p_ws AND e.id = p_id RETURNING e.version INTO new_version;
  ELSE
    UPDATE app.webhook_endpoints AS e SET event_types = new_events,
        status = CASE WHEN disabling THEN 'disabled_by_user' ELSE e.status END,
        version = e.version + 1, updated_at = clock_timestamp()
      WHERE e.workspace_id = p_ws AND e.id = p_id RETURNING e.version INTO new_version;
  END IF;
  IF moved OR listed THEN
    PERFORM app.audit_append(p_ws, app.org(), actor, app.principal_id()::text, 'webhook_endpoint.changed',
      'webhook_endpoint', p_id::text, p_request_id, p_ip,
      jsonb_build_object('event_types', to_jsonb(new_events), 'url_changed', moved, 'version', new_version));
  END IF;
  IF disabling THEN
    PERFORM app.audit_append(p_ws, app.org(), actor, app.principal_id()::text, 'webhook_endpoint.disabled',
      'webhook_endpoint', p_id::text, p_request_id, p_ip, jsonb_build_object('reason', 'by_user'));
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN new_version;
END
$$;

ALTER FUNCTION app.save_webhook_endpoint(p_ws uuid, p_id uuid, p_expected integer, p_address text, p_events text[], p_disable boolean, p_generation integer, p_format_version integer, p_key_id text, p_iv bytea, p_ciphertext bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_request_id text, p_ip bytea) OWNER TO shoutory_definer;

-- The current secret becomes the previous one for 24 hours; the new one signs from now on.
CREATE FUNCTION app.rotate_webhook_secret(p_ws uuid, p_id uuid, p_generation integer, p_format_version integer, p_key_id text, p_iv bytea, p_ciphertext bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_request_id text, p_ip bytea) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  actor text;
  held record;
  new_version integer;
BEGIN
  actor := app.webhook_caller(p_ws);
  PERFORM set_config('app.job_purpose', 'webhook_endpoint_write', true);
  SELECT e.generation INTO held FROM app.webhook_endpoints AS e
    WHERE e.workspace_id = p_ws AND e.id = p_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'webhook_endpoint: refused' USING ERRCODE = '42501';
  END IF;
  IF p_generation IS DISTINCT FROM held.generation + 1 OR p_ciphertext IS NULL THEN
    RAISE EXCEPTION 'webhook_endpoint: version_changed' USING ERRCODE = 'SH409';
  END IF;
  UPDATE app.webhook_endpoints AS e SET previous_generation = e.generation,
      previous_secret_format_version = e.secret_format_version, previous_secret_key_id = e.secret_key_id,
      previous_secret_iv = e.secret_iv, previous_secret_ciphertext = e.secret_ciphertext,
      previous_secret_auth_tag = e.secret_auth_tag, previous_secret_wrap_iv = e.secret_wrap_iv,
      previous_secret_wrap_tag = e.secret_wrap_tag, previous_secret_wrapped_dek = e.secret_wrapped_dek,
      overlap_until = clock_timestamp() + interval '24 hours', generation = p_generation,
      secret_format_version = p_format_version, secret_key_id = p_key_id, secret_iv = p_iv,
      secret_ciphertext = p_ciphertext, secret_auth_tag = p_auth_tag, secret_wrap_iv = p_wrap_iv,
      secret_wrap_tag = p_wrap_tag, secret_wrapped_dek = p_wrapped_dek, version = e.version + 1,
      updated_at = clock_timestamp()
    WHERE e.workspace_id = p_ws AND e.id = p_id RETURNING e.version INTO new_version;
  PERFORM app.audit_append(p_ws, app.org(), actor, app.principal_id()::text, 'webhook_endpoint.secret_rotated',
    'webhook_endpoint', p_id::text, p_request_id, p_ip, '{}');
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN new_version;
END
$$;

ALTER FUNCTION app.rotate_webhook_secret(p_ws uuid, p_id uuid, p_generation integer, p_format_version integer, p_key_id text, p_iv bytea, p_ciphertext bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_request_id text, p_ip bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.reenable_webhook_endpoint(p_ws uuid, p_id uuid, p_expected integer, p_request_id text, p_ip bytea) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  actor text;
  held record;
  new_version integer;
BEGIN
  actor := app.webhook_caller(p_ws);
  PERFORM set_config('app.job_purpose', 'webhook_endpoint_write', true);
  SELECT e.status, e.version INTO held FROM app.webhook_endpoints AS e
    WHERE e.workspace_id = p_ws AND e.id = p_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'webhook_endpoint: refused' USING ERRCODE = '42501';
  END IF;
  IF held.version IS DISTINCT FROM p_expected THEN
    RAISE EXCEPTION 'webhook_endpoint: version_changed' USING ERRCODE = 'SH409';
  END IF;
  IF held.status = 'active' THEN
    RAISE EXCEPTION 'webhook_endpoint: wrong_state' USING ERRCODE = 'SH409';
  END IF;
  UPDATE app.webhook_endpoints AS e SET status = 'active', consecutive_failures = 0, version = e.version + 1,
      updated_at = clock_timestamp()
    WHERE e.workspace_id = p_ws AND e.id = p_id RETURNING e.version INTO new_version;
  PERFORM app.audit_append(p_ws, app.org(), actor, app.principal_id()::text, 'webhook_endpoint.reenabled',
    'webhook_endpoint', p_id::text, p_request_id, p_ip, '{}');
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN new_version;
END
$$;

ALTER FUNCTION app.reenable_webhook_endpoint(p_ws uuid, p_id uuid, p_expected integer, p_request_id text, p_ip bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.webhook_endpoint_tested(p_ws uuid, p_id uuid, p_class text, p_status integer, p_request_id text, p_ip bytea) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  actor text;
BEGIN
  actor := app.webhook_caller(p_ws);
  PERFORM set_config('app.job_purpose', 'webhook_endpoint_tested', true);
  -- The test was sent, so it is recorded even when the endpoint was deleted meanwhile; its audit rows show it was one
  -- of this workspace's.
  IF NOT EXISTS (SELECT 1 FROM app.webhook_endpoints AS e WHERE e.workspace_id = p_ws AND e.id = p_id)
      AND NOT EXISTS (SELECT 1 FROM app.audit_logs AS a
        WHERE a.workspace_id = p_ws AND a.resource_kind = 'webhook_endpoint' AND a.resource_id = p_id::text) THEN
    RAISE EXCEPTION 'webhook_endpoint: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM app.audit_append(p_ws, app.org(), actor, app.principal_id()::text, 'webhook_endpoint.tested',
    'webhook_endpoint', p_id::text, p_request_id, p_ip,
    jsonb_build_object('outcome_class', p_class, 'status', p_status));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.webhook_endpoint_tested(p_ws uuid, p_id uuid, p_class text, p_status integer, p_request_id text, p_ip bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.webhook_endpoint_delete(p_ws uuid, p_id uuid, p_expected integer, p_request_id text, p_ip bytea) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  actor text;
  held record;
BEGIN
  actor := app.webhook_caller(p_ws);
  PERFORM set_config('app.job_purpose', 'webhook_endpoint_write', true);
  SELECT e.version INTO held FROM app.webhook_endpoints AS e
    WHERE e.workspace_id = p_ws AND e.id = p_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'webhook_endpoint: refused' USING ERRCODE = '42501';
  END IF;
  IF held.version IS DISTINCT FROM p_expected THEN
    RAISE EXCEPTION 'webhook_endpoint: version_changed' USING ERRCODE = 'SH409';
  END IF;
  DELETE FROM app.webhook_endpoints AS e WHERE e.workspace_id = p_ws AND e.id = p_id;
  PERFORM app.audit_append(p_ws, app.org(), actor, app.principal_id()::text, 'webhook_endpoint.disabled',
    'webhook_endpoint', p_id::text, p_request_id, p_ip, jsonb_build_object('reason', 'deleted'));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.webhook_endpoint_delete(p_ws uuid, p_id uuid, p_expected integer, p_request_id text, p_ip bytea) OWNER TO shoutory_definer;

-- The one place a sealed secret leaves the table: a manager of the workspace or the workspace's own job.
CREATE FUNCTION app.webhook_endpoint_open(workspace_id uuid, endpoint_id uuid) RETURNS TABLE(id uuid, url text, generation integer, previous_generation integer, overlap_until timestamp with time zone, salt bytea, secret_format_version integer, secret_key_id text, secret_iv bytea, secret_ciphertext bytea, secret_auth_tag bytea, secret_wrap_iv bytea, secret_wrap_tag bytea, secret_wrapped_dek bytea, previous_secret_format_version integer, previous_secret_key_id text, previous_secret_iv bytea, previous_secret_ciphertext bytea, previous_secret_auth_tag bytea, previous_secret_wrap_iv bytea, previous_secret_wrap_tag bytea, previous_secret_wrapped_dek bytea)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR NOT (webhook_endpoint_open.workspace_id = ANY (app.ws_ids())) THEN
    PERFORM app.webhook_caller(webhook_endpoint_open.workspace_id);
  END IF;
  PERFORM set_config('app.job_purpose', 'webhook_endpoint_open', true);
  RETURN QUERY
    SELECT e.id, e.url, e.generation, e.previous_generation, e.overlap_until, s.salt, e.secret_format_version,
        e.secret_key_id, e.secret_iv, e.secret_ciphertext, e.secret_auth_tag, e.secret_wrap_iv, e.secret_wrap_tag,
        e.secret_wrapped_dek, e.previous_secret_format_version, e.previous_secret_key_id, e.previous_secret_iv,
        e.previous_secret_ciphertext, e.previous_secret_auth_tag, e.previous_secret_wrap_iv,
        e.previous_secret_wrap_tag, e.previous_secret_wrapped_dek
      FROM app.webhook_endpoints AS e
      LEFT JOIN app.workspace_key_salts AS s ON s.workspace_id = e.workspace_id
      WHERE e.workspace_id = webhook_endpoint_open.workspace_id AND e.id = webhook_endpoint_open.endpoint_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.webhook_endpoint_open(workspace_id uuid, endpoint_id uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.webhook_endpoints_reseal_batch(lim integer, active_key_id text, after_id uuid) RETURNS TABLE(id uuid, workspace_id uuid, generation integer, secret_format_version integer, secret_key_id text, secret_iv bytea, secret_ciphertext bytea, secret_auth_tag bytea, secret_wrap_iv bytea, secret_wrap_tag bytea, secret_wrapped_dek bytea, salt bytea)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF lim IS NULL OR lim NOT BETWEEN 1 AND 500 OR webhook_endpoints_reseal_batch.active_key_id IS NULL THEN
    RAISE EXCEPTION 'webhook_endpoints_reseal_batch refuses this limit or key id' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'webhook_endpoints_reseal_batch', true);
  RETURN QUERY
    SELECT e.id, e.workspace_id, e.generation, e.secret_format_version, e.secret_key_id, e.secret_iv,
        e.secret_ciphertext, e.secret_auth_tag, e.secret_wrap_iv, e.secret_wrap_tag, e.secret_wrapped_dek, s.salt
      FROM app.webhook_endpoints AS e
      LEFT JOIN app.workspace_key_salts AS s ON s.workspace_id = e.workspace_id
      WHERE e.secret_key_id <> webhook_endpoints_reseal_batch.active_key_id AND (after_id IS NULL OR e.id > after_id)
      ORDER BY e.id LIMIT lim;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.webhook_endpoints_reseal_batch(lim integer, active_key_id text, after_id uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.webhook_endpoints_reseal_write(p_id uuid, p_generation integer, p_ciphertext bytea, p_iv bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_key_id text, p_format_version integer) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  stored integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'webhook_endpoints_reseal_write', true);
  SELECT e.generation INTO stored FROM app.webhook_endpoints AS e WHERE e.id = p_id FOR UPDATE;
  IF NOT FOUND OR stored IS DISTINCT FROM p_generation THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN 'busy';
  END IF;
  UPDATE app.webhook_endpoints AS e SET secret_ciphertext = p_ciphertext, secret_iv = p_iv,
      secret_auth_tag = p_auth_tag, secret_wrap_iv = p_wrap_iv, secret_wrap_tag = p_wrap_tag,
      secret_wrapped_dek = p_wrapped_dek, secret_key_id = p_key_id, secret_format_version = p_format_version,
      generation = p_generation + 1
    WHERE e.id = p_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN 'resealed';
END
$$;

ALTER FUNCTION app.webhook_endpoints_reseal_write(p_id uuid, p_generation integer, p_ciphertext bytea, p_iv bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_key_id text, p_format_version integer) OWNER TO shoutory_definer;

CREATE FUNCTION app.webhook_previous_secrets_reseal_batch(lim integer, active_key_id text, after_id uuid) RETURNS TABLE(id uuid, workspace_id uuid, generation integer, previous_secret_format_version integer, previous_secret_key_id text, previous_secret_iv bytea, previous_secret_ciphertext bytea, previous_secret_auth_tag bytea, previous_secret_wrap_iv bytea, previous_secret_wrap_tag bytea, previous_secret_wrapped_dek bytea, salt bytea)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF lim IS NULL OR lim NOT BETWEEN 1 AND 500 OR webhook_previous_secrets_reseal_batch.active_key_id IS NULL THEN
    RAISE EXCEPTION 'webhook_previous_secrets_reseal_batch refuses this limit or key id' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'webhook_previous_secrets_reseal_batch', true);
  RETURN QUERY
    SELECT e.id, e.workspace_id, e.previous_generation, e.previous_secret_format_version, e.previous_secret_key_id,
        e.previous_secret_iv, e.previous_secret_ciphertext, e.previous_secret_auth_tag, e.previous_secret_wrap_iv,
        e.previous_secret_wrap_tag, e.previous_secret_wrapped_dek, s.salt
      FROM app.webhook_endpoints AS e
      LEFT JOIN app.workspace_key_salts AS s ON s.workspace_id = e.workspace_id
      WHERE e.previous_secret_key_id IS NOT NULL
        AND e.previous_secret_key_id <> webhook_previous_secrets_reseal_batch.active_key_id
        AND (after_id IS NULL OR e.id > after_id)
      ORDER BY e.id LIMIT lim;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.webhook_previous_secrets_reseal_batch(lim integer, active_key_id text, after_id uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.webhook_previous_secrets_reseal_write(p_id uuid, p_generation integer, p_ciphertext bytea, p_iv bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_key_id text, p_format_version integer) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  stored integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'webhook_previous_secrets_reseal_write', true);
  SELECT e.previous_generation INTO stored FROM app.webhook_endpoints AS e WHERE e.id = p_id FOR UPDATE;
  IF NOT FOUND OR stored IS DISTINCT FROM p_generation THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN 'busy';
  END IF;
  UPDATE app.webhook_endpoints AS e SET previous_secret_ciphertext = p_ciphertext, previous_secret_iv = p_iv,
      previous_secret_auth_tag = p_auth_tag, previous_secret_wrap_iv = p_wrap_iv,
      previous_secret_wrap_tag = p_wrap_tag, previous_secret_wrapped_dek = p_wrapped_dek,
      previous_secret_key_id = p_key_id, previous_secret_format_version = p_format_version,
      previous_generation = p_generation + 1
    WHERE e.id = p_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN 'resealed';
END
$$;

ALTER FUNCTION app.webhook_previous_secrets_reseal_write(p_id uuid, p_generation integer, p_ciphertext bytea, p_iv bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_key_id text, p_format_version integer) OWNER TO shoutory_definer;

RESET ROLE;

CREATE TRIGGER webhook_endpoints_guard BEFORE INSERT OR UPDATE OF event_types ON app.webhook_endpoints FOR EACH ROW EXECUTE FUNCTION app.webhook_endpoints_guard();

SET ROLE shoutory_definer;
REVOKE ALL ON FUNCTION app.webhook_caller(p_ws uuid) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.webhook_endpoints_guard() FROM PUBLIC;

REVOKE ALL ON FUNCTION app.webhook_salt_ensure(p_ws uuid, p_salt bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.webhook_salt_ensure(p_ws uuid, p_salt bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.webhook_endpoint_create(p_ws uuid, p_id uuid, p_address text, p_events text[], p_format_version integer, p_key_id text, p_iv bytea, p_ciphertext bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_request_id text, p_ip bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.webhook_endpoint_create(p_ws uuid, p_id uuid, p_address text, p_events text[], p_format_version integer, p_key_id text, p_iv bytea, p_ciphertext bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_request_id text, p_ip bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.save_webhook_endpoint(p_ws uuid, p_id uuid, p_expected integer, p_address text, p_events text[], p_disable boolean, p_generation integer, p_format_version integer, p_key_id text, p_iv bytea, p_ciphertext bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_request_id text, p_ip bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.save_webhook_endpoint(p_ws uuid, p_id uuid, p_expected integer, p_address text, p_events text[], p_disable boolean, p_generation integer, p_format_version integer, p_key_id text, p_iv bytea, p_ciphertext bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_request_id text, p_ip bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.rotate_webhook_secret(p_ws uuid, p_id uuid, p_generation integer, p_format_version integer, p_key_id text, p_iv bytea, p_ciphertext bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_request_id text, p_ip bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.rotate_webhook_secret(p_ws uuid, p_id uuid, p_generation integer, p_format_version integer, p_key_id text, p_iv bytea, p_ciphertext bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_request_id text, p_ip bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.reenable_webhook_endpoint(p_ws uuid, p_id uuid, p_expected integer, p_request_id text, p_ip bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.reenable_webhook_endpoint(p_ws uuid, p_id uuid, p_expected integer, p_request_id text, p_ip bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.webhook_endpoint_tested(p_ws uuid, p_id uuid, p_class text, p_status integer, p_request_id text, p_ip bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.webhook_endpoint_tested(p_ws uuid, p_id uuid, p_class text, p_status integer, p_request_id text, p_ip bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.webhook_endpoint_delete(p_ws uuid, p_id uuid, p_expected integer, p_request_id text, p_ip bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.webhook_endpoint_delete(p_ws uuid, p_id uuid, p_expected integer, p_request_id text, p_ip bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.webhook_endpoint_open(workspace_id uuid, endpoint_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.webhook_endpoint_open(workspace_id uuid, endpoint_id uuid) TO shoutory_app;
GRANT ALL ON FUNCTION app.webhook_endpoint_open(workspace_id uuid, endpoint_id uuid) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.webhook_endpoints_reseal_batch(lim integer, active_key_id text, after_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.webhook_endpoints_reseal_batch(lim integer, active_key_id text, after_id uuid) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.webhook_endpoints_reseal_write(p_id uuid, p_generation integer, p_ciphertext bytea, p_iv bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_key_id text, p_format_version integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.webhook_endpoints_reseal_write(p_id uuid, p_generation integer, p_ciphertext bytea, p_iv bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_key_id text, p_format_version integer) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.webhook_previous_secrets_reseal_batch(lim integer, active_key_id text, after_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.webhook_previous_secrets_reseal_batch(lim integer, active_key_id text, after_id uuid) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.webhook_previous_secrets_reseal_write(p_id uuid, p_generation integer, p_ciphertext bytea, p_iv bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_key_id text, p_format_version integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.webhook_previous_secrets_reseal_write(p_id uuid, p_generation integer, p_ciphertext bytea, p_iv bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_key_id text, p_format_version integer) TO shoutory_worker;

RESET ROLE;

GRANT SELECT ON TABLE app.webhook_event_types TO shoutory_definer;

GRANT SELECT,INSERT,DELETE ON TABLE app.webhook_endpoints TO shoutory_definer;

GRANT SELECT(id, workspace_id, url, event_types, status, consecutive_failures, version, generation, overlap_until, created_at, updated_at) ON TABLE app.webhook_endpoints TO shoutory_app;

GRANT UPDATE(url, event_types, status, consecutive_failures, version, generation, secret_format_version, secret_key_id, secret_iv, secret_ciphertext, secret_auth_tag, secret_wrap_iv, secret_wrap_tag, secret_wrapped_dek, previous_generation, previous_secret_format_version, previous_secret_key_id, previous_secret_iv, previous_secret_ciphertext, previous_secret_auth_tag, previous_secret_wrap_iv, previous_secret_wrap_tag, previous_secret_wrapped_dek, overlap_until, updated_at) ON TABLE app.webhook_endpoints TO shoutory_definer;

GRANT SELECT ON TABLE app.webhook_endpoint_sequences TO shoutory_app;
GRANT SELECT,INSERT,DELETE ON TABLE app.webhook_endpoint_sequences TO shoutory_definer;
GRANT UPDATE(next_seq) ON TABLE app.webhook_endpoint_sequences TO shoutory_definer;

ALTER TABLE ONLY app.tenant_data_catalog NO FORCE ROW LEVEL SECURITY;

INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('webhook_endpoints', 'workspace', true, true, NULL, '{id,workspace_id,address,event_types,status,consecutive_failures,version,created_at,updated_at}', 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('webhook_endpoint_sequences', 'workspace', false, true, NULL, NULL, 0);

ALTER TABLE ONLY app.tenant_data_catalog FORCE ROW LEVEL SECURITY;

INSERT INTO app.definer_purposes (table_name, command, purpose, check_allowed) VALUES
  ('webhook_event_types', 'select', 'webhook_endpoints_guard', false),
  ('webhook_endpoints', 'select', 'export_run', false),
  ('webhook_endpoints', 'select', 'purge_rows', false),
  ('webhook_endpoints', 'select', 'sealed_key_ids', false),
  ('audit_logs', 'select', 'webhook_endpoint_tested', false),
  ('webhook_endpoints', 'select', 'webhook_endpoint_tested', false),
  ('webhook_endpoints', 'select', 'webhook_endpoint_open', false),
  ('webhook_endpoints', 'select', 'webhook_endpoint_write', false),
  ('webhook_endpoints', 'select', 'webhook_endpoints_reseal_batch', false),
  ('webhook_endpoints', 'select', 'webhook_endpoints_reseal_write', false),
  ('webhook_endpoints', 'select', 'webhook_previous_secrets_reseal_batch', false),
  ('webhook_endpoints', 'select', 'webhook_previous_secrets_reseal_write', false),
  ('webhook_endpoints', 'insert', 'webhook_endpoint_write', false),
  ('webhook_endpoints', 'update', 'webhook_endpoint_write', true),
  ('webhook_endpoints', 'update', 'webhook_endpoints_reseal_write', true),
  ('webhook_endpoints', 'update', 'webhook_previous_secrets_reseal_write', true),
  ('webhook_endpoints', 'delete', 'purge_rows', false),
  ('webhook_endpoints', 'delete', 'webhook_endpoint_write', false),
  ('webhook_endpoint_sequences', 'select', 'purge_rows', false),
  ('webhook_endpoint_sequences', 'select', 'webhook_endpoint_write', false),
  ('webhook_endpoint_sequences', 'insert', 'webhook_endpoint_write', false),
  ('webhook_endpoint_sequences', 'delete', 'purge_rows', false),
  ('webhook_endpoint_sequences', 'delete', 'webhook_endpoint_write', false),
  ('workspace_key_salts', 'select', 'webhook_endpoint_open', false),
  ('workspace_key_salts', 'select', 'webhook_salt_ensure', false),
  ('workspace_key_salts', 'insert', 'webhook_salt_ensure', false),
  ('workspace_key_salts', 'select', 'webhook_endpoints_reseal_batch', false),
  ('workspace_key_salts', 'select', 'webhook_previous_secrets_reseal_batch', false),
  ('workspaces', 'select', 'webhook_endpoint_write', false),
  ('workspaces', 'update', 'webhook_endpoint_write', true);

CALL app.rebuild_definer_policies('audit_logs');
CALL app.rebuild_definer_policies('webhook_event_types');
CALL app.rebuild_definer_policies('webhook_endpoints');
CALL app.rebuild_definer_policies('webhook_endpoint_sequences');
CALL app.rebuild_definer_policies('workspace_key_salts');
CALL app.rebuild_definer_policies('workspaces');
