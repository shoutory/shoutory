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
  -- A webhook sends post events outside, so an agent with no policy, or one that may do nothing, changes none.
  PERFORM app.agent_gate(p_ws, 'any');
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
  -- An attempt already being sent keeps its row, so its result is still recorded, but it leaves the schedule: nothing
  -- of an event from before follows it, also when the endpoint is on again by then.
  IF disabling THEN
    UPDATE app.webhook_deliveries AS d SET status = CASE WHEN d.claim IS NULL THEN 'cancelled' ELSE d.status END,
        next_attempt_at = CASE WHEN d.claim IS NOT NULL THEN d.next_attempt_at END, automatic_step = NULL
      WHERE d.workspace_id = p_ws AND d.endpoint_id = p_id AND d.status = 'pending';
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
    RAISE EXCEPTION 'webhook_endpoint: webhook_wrong_state' USING ERRCODE = 'SH409';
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

-- The table below belongs to the definer role, which needs this to point its foreign key at the endpoints.
GRANT REFERENCES ON TABLE app.webhook_endpoints TO shoutory_definer;

SET ROLE shoutory_definer;

-- One row per attempt, planned or made. Partitioned by the event's date, so a late retry goes with its event.
CREATE TABLE app.webhook_deliveries (
    id uuid DEFAULT uuidv7() NOT NULL,
    event_created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    workspace_id uuid NOT NULL,
    endpoint_id uuid NOT NULL,
    event_id uuid NOT NULL,
    event_type text NOT NULL,
    version integer NOT NULL,
    sequence bigint NOT NULL,
    data jsonb NOT NULL,
    attempt integer DEFAULT 1 NOT NULL,
    -- The place of an automatic attempt in the retry schedule; null for one a person asked for.
    automatic_step integer,
    claim uuid,
    claim_expires_at timestamp with time zone,
    status text DEFAULT 'pending' NOT NULL,
    class text,
    response_code integer,
    response_excerpt text DEFAULT '' NOT NULL,
    attempted_at timestamp with time zone,
    duration_ms integer,
    next_attempt_at timestamp with time zone,
    CONSTRAINT webhook_deliveries_pkey PRIMARY KEY (workspace_id, id, event_created_at),
    CONSTRAINT webhook_deliveries_attempt_key UNIQUE (workspace_id, endpoint_id, event_id, attempt, event_created_at),
    CONSTRAINT webhook_deliveries_endpoint_fkey FOREIGN KEY (workspace_id, endpoint_id)
      REFERENCES app.webhook_endpoints(workspace_id, id) ON DELETE CASCADE,
    CONSTRAINT webhook_deliveries_sequence_check CHECK ((sequence >= 1)),
    CONSTRAINT webhook_deliveries_attempt_check CHECK ((attempt >= 1)),
    CONSTRAINT webhook_deliveries_automatic_step_check CHECK (((automatic_step IS NULL) OR ((automatic_step >= 1) AND (automatic_step <= 7)))),
    CONSTRAINT webhook_deliveries_claim_check CHECK (((claim IS NULL) = (claim_expires_at IS NULL))),
    CONSTRAINT webhook_deliveries_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'delivered'::text, 'failed'::text, 'cancelled'::text]))),
    CONSTRAINT webhook_deliveries_class_check CHECK (((class IS NULL) OR (class = ANY (ARRAY['delivered'::text, 'redirect'::text, 'client_error'::text, 'server_error'::text, 'timeout'::text, 'tls'::text, 'dns'::text, 'refused'::text, 'blocked'::text, 'too_large'::text, 'unreachable'::text, 'no_result'::text, 'key_unusable'::text])))),
    CONSTRAINT webhook_deliveries_response_code_check CHECK (((response_code IS NULL) OR ((response_code >= 100) AND (response_code <= 599)))),
    CONSTRAINT webhook_deliveries_response_excerpt_check CHECK ((octet_length(response_excerpt) <= 2048)),
    CONSTRAINT webhook_deliveries_duration_check CHECK (((duration_ms IS NULL) OR (duration_ms >= 0))),
    CONSTRAINT webhook_deliveries_waiting_check CHECK (((status = 'pending'::text) = (next_attempt_at IS NOT NULL)))
)
PARTITION BY RANGE (event_created_at);

ALTER TABLE ONLY app.webhook_deliveries FORCE ROW LEVEL SECURITY;

ALTER TABLE app.webhook_deliveries ENABLE ROW LEVEL SECURITY;

-- An endpoint's waiting rows in the order they are sent, and the few of them that are leased.
CREATE INDEX webhook_deliveries_waiting_idx ON app.webhook_deliveries (endpoint_id, next_attempt_at, sequence, id) WHERE (status = 'pending'::text);

CREATE INDEX webhook_deliveries_leased_idx ON app.webhook_deliveries (endpoint_id, claim_expires_at) WHERE (status = 'pending'::text AND claim IS NOT NULL);

CREATE INDEX webhook_deliveries_endpoint_idx ON app.webhook_deliveries (endpoint_id, event_created_at, id);

CREATE INDEX webhook_deliveries_failed_idx ON app.webhook_deliveries (attempted_at) WHERE (status = 'failed'::text);

-- An endpoint's last answer.
CREATE INDEX webhook_deliveries_answered_idx ON app.webhook_deliveries (endpoint_id, attempted_at, id) WHERE (class IS NOT NULL);

CREATE POLICY portal_restrictive ON app.webhook_deliveries AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY w_select ON app.webhook_deliveries FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

GRANT SELECT(id, event_created_at, workspace_id, endpoint_id, event_id, event_type, version, sequence, attempt, automatic_step, status, class, response_code, response_excerpt, attempted_at, duration_ms, next_attempt_at) ON TABLE app.webhook_deliveries TO shoutory_app;

-- One first attempt per subscribed endpoint of the event's workspace. A replay finds the row and takes no sequence.
CREATE FUNCTION app.webhook_fanout(p_ws uuid, p_event uuid, p_type text, p_data jsonb, p_event_at timestamp with time zone, p_now timestamp with time zone) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  type_version integer;
  stored jsonb := p_data;
  about jsonb;
  endpoint uuid;
  seq bigint;
  made integer := 0;
BEGIN
  PERFORM app.ledger_caller();
  PERFORM set_config('app.job_purpose', 'webhook_fanout', true);
  SELECT t.version INTO type_version FROM app.webhook_event_types AS t WHERE t.code = p_type;
  IF type_version IS NULL OR NOT EXISTS (SELECT 1 FROM app.workspaces AS w
      JOIN app.organizations AS o ON o.id = w.organization_id
      WHERE w.id = p_ws AND w.deletion_requested_at IS NULL AND o.deletion_requested_at IS NULL) THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN 0;
  END IF;
  -- An operation's own event names only the operation, so what a receiver can act on is read from it here.
  IF p_data ? 'operation_id' THEN
    SELECT jsonb_strip_nulls(jsonb_build_object('post_id', v.post_id, 'variant_id', op.variant_id,
        'channel_id', op.channel_id, 'reason', op.reason_code)) INTO about
      FROM app.operations AS op
      LEFT JOIN app.post_variants AS v ON v.workspace_id = op.workspace_id AND v.id = op.variant_id
      WHERE op.workspace_id = p_ws AND op.id = (p_data ->> 'operation_id')::uuid;
    stored := coalesce(about, '{}'::jsonb) || p_data;
  END IF;
  FOR endpoint IN SELECT e.id FROM app.webhook_endpoints AS e
      WHERE e.workspace_id = p_ws AND e.status = 'active' AND p_type = ANY (e.event_types)
      ORDER BY e.id FOR KEY SHARE LOOP
    SELECT s.next_seq INTO seq FROM app.webhook_endpoint_sequences AS s
      WHERE s.workspace_id = p_ws AND s.endpoint_id = endpoint FOR UPDATE;
    CONTINUE WHEN EXISTS (SELECT 1 FROM app.webhook_deliveries AS d WHERE d.workspace_id = p_ws
      AND d.endpoint_id = endpoint AND d.event_id = p_event AND d.attempt = 1 AND d.event_created_at = p_event_at);
    UPDATE app.webhook_endpoint_sequences AS s SET next_seq = seq + 1
      WHERE s.workspace_id = p_ws AND s.endpoint_id = endpoint;
    INSERT INTO app.webhook_deliveries (event_created_at, workspace_id, endpoint_id, event_id, event_type, version,
        sequence, data, automatic_step, next_attempt_at)
      VALUES (p_event_at, p_ws, endpoint, p_event, p_type, type_version, seq, stored, 1, p_now);
    made := made + 1;
  END LOOP;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN made;
END
$$;

REVOKE ALL ON FUNCTION app.webhook_fanout(p_ws uuid, p_event uuid, p_type text, p_data jsonb, p_event_at timestamp with time zone, p_now timestamp with time zone) FROM PUBLIC;
GRANT ALL ON FUNCTION app.webhook_fanout(p_ws uuid, p_event uuid, p_type text, p_data jsonb, p_event_at timestamp with time zone, p_now timestamp with time zone) TO shoutory_worker;

-- Which of these events, each a workspace and a type, any active endpoint takes: asked once for a round of the relay,
-- so that the rest are marked without a fan-out each.
CREATE FUNCTION app.webhook_listened(p_ws uuid[], p_types text[]) RETURNS TABLE(workspace_id uuid, event_type text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM app.ledger_caller();
  IF p_ws IS NULL OR p_types IS NULL OR cardinality(p_ws) <> cardinality(p_types) OR cardinality(p_ws) > 500 THEN
    RAISE EXCEPTION 'webhook_listened: two lists of one length, at most 500' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'webhook_listened', true);
  RETURN QUERY
    SELECT q.ws, q.kind FROM (SELECT DISTINCT u.ws, u.kind FROM unnest(p_ws, p_types) AS u (ws, kind)) AS q
      WHERE EXISTS (SELECT 1 FROM app.webhook_endpoints AS e
        WHERE e.workspace_id = q.ws AND e.status = 'active' AND q.kind = ANY (e.event_types));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

REVOKE ALL ON FUNCTION app.webhook_listened(p_ws uuid[], p_types text[]) FROM PUBLIC;
GRANT ALL ON FUNCTION app.webhook_listened(p_ws uuid[], p_types text[]) TO shoutory_worker;

-- Gives the caller the attempts it must now send, and those whose sender's lease lapsed, which it only records. Each
-- gets a new claim, so a sender that comes back late can write nothing. At most four of an endpoint's attempts are
-- leased at once, and eight of a workspace's, the workspace with the fewest served first. The eight are counted from
-- committed leases without a lock across callers, so two claims in one moment may each give a workspace up to eight.
CREATE FUNCTION app.webhook_delivery_claim(p_now timestamp with time zone, p_limit integer)
    RETURNS TABLE(id uuid, workspace_id uuid, endpoint_id uuid, event_id uuid, event_type text, version integer, sequence bigint, data jsonb, claim uuid, event_created_at timestamp with time zone, lapsed boolean)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
#variable_conflict use_column
DECLARE
  prior text := current_setting('app.job_purpose', true);
  locked uuid[];
  closing uuid[];
BEGIN
  PERFORM app.ledger_caller();
  IF p_now IS NULL OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'webhook_delivery_claim refuses this time or limit' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'webhook_delivery_claim', true);
  -- A backlog is never read through: the endpoints that have waiting rows are found by stepping from one to the next
  -- in the index, and each is then asked for its oldest row and its oldest due one. A workspace's leases are counted
  -- in the index of the leased rows. A workspace at its eight is left out here, so it cannot fill the list.
  SELECT coalesce(array_agg(x.id), ARRAY[]::uuid[]) INTO locked FROM (
    WITH RECURSIVE waiting (endpoint_id) AS (
      (SELECT d.endpoint_id FROM app.webhook_deliveries AS d WHERE d.status = 'pending'
        ORDER BY d.endpoint_id LIMIT 1)
      UNION ALL
      SELECT (SELECT d.endpoint_id FROM app.webhook_deliveries AS d
          WHERE d.status = 'pending' AND d.endpoint_id > w.endpoint_id ORDER BY d.endpoint_id LIMIT 1)
        FROM waiting AS w WHERE w.endpoint_id IS NOT NULL
    ), busy AS (
      SELECT l.workspace_id, count(*) AS live FROM app.webhook_deliveries AS l
        WHERE l.status = 'pending' AND l.claim IS NOT NULL AND l.claim_expires_at > p_now
        GROUP BY l.workspace_id
    ), ready AS (
      SELECT e.id, oldest.next_attempt_at AS since, coalesce(b.live, 0)
          + row_number() OVER (PARTITION BY e.workspace_id ORDER BY oldest.next_attempt_at, e.id) AS turn
        FROM waiting AS w
        JOIN app.webhook_endpoints AS e ON e.id = w.endpoint_id
        LEFT JOIN busy AS b ON b.workspace_id = e.workspace_id
        CROSS JOIN LATERAL (SELECT d.next_attempt_at FROM app.webhook_deliveries AS d
          WHERE d.endpoint_id = e.id AND d.status = 'pending' ORDER BY d.next_attempt_at LIMIT 1) AS oldest
        WHERE coalesce(b.live, 0) < 8
          AND (SELECT d.id FROM app.webhook_deliveries AS d
            WHERE d.endpoint_id = e.id AND d.status = 'pending' AND d.next_attempt_at <= p_now
              AND (d.claim IS NULL OR d.claim_expires_at <= p_now)
            ORDER BY d.next_attempt_at LIMIT 1) IS NOT NULL
          AND (SELECT count(*) FROM app.webhook_deliveries AS l WHERE l.endpoint_id = e.id AND l.status = 'pending'
            AND l.claim IS NOT NULL AND l.claim_expires_at > p_now) < 4
    )
    SELECT e.id FROM ready AS r
      JOIN app.webhook_endpoints AS e ON e.id = r.id
      ORDER BY r.turn, r.since
      LIMIT p_limit FOR NO KEY UPDATE OF e SKIP LOCKED) AS x;
  -- Nothing is sent for a workspace that is being deleted: a row that comes due meanwhile is cancelled, and one that
  -- is not yet due waits for a restore.
  SELECT coalesce(array_agg(e.id), ARRAY[]::uuid[]) INTO closing
    FROM app.webhook_endpoints AS e
    JOIN app.workspaces AS w ON w.id = e.workspace_id
    JOIN app.organizations AS o ON o.id = w.organization_id
    WHERE e.id = ANY (locked) AND (w.deletion_requested_at IS NOT NULL OR o.deletion_requested_at IS NOT NULL);
  UPDATE app.webhook_deliveries AS d SET status = 'cancelled', next_attempt_at = NULL
    WHERE d.endpoint_id = ANY (closing) AND d.status = 'pending' AND d.next_attempt_at <= p_now AND d.claim IS NULL;
  RETURN QUERY
    WITH busy AS (
      SELECT l.workspace_id, count(*) AS live FROM app.webhook_deliveries AS l
        WHERE l.status = 'pending' AND l.claim IS NOT NULL AND l.claim_expires_at > p_now
        GROUP BY l.workspace_id
    ), eligible AS (
      SELECT due.* FROM app.webhook_endpoints AS e
        CROSS JOIN LATERAL (SELECT count(*)::integer AS live FROM app.webhook_deliveries AS l
          WHERE l.endpoint_id = e.id AND l.status = 'pending' AND l.claim IS NOT NULL
            AND l.claim_expires_at > p_now) AS leases
        CROSS JOIN LATERAL (SELECT d.id, d.workspace_id, d.event_created_at, d.next_attempt_at, d.sequence,
            d.claim IS NOT NULL AS lapsed
          FROM app.webhook_deliveries AS d
          WHERE d.workspace_id = e.workspace_id AND d.endpoint_id = e.id AND d.status = 'pending'
            AND d.next_attempt_at <= p_now
            AND (d.claim_expires_at <= p_now OR (d.claim IS NULL AND e.status = 'active'))
          ORDER BY d.next_attempt_at, d.sequence, d.id
          LIMIT greatest(4 - leases.live, 0)) AS due
        WHERE e.id = ANY (locked)
    ), placed AS (
      -- Each row's place among its workspace's: what is leased already, then what this claim gives before it.
      SELECT q.*, coalesce(b.live, 0)
          + row_number() OVER (PARTITION BY q.workspace_id ORDER BY q.next_attempt_at, q.sequence, q.id) AS place
        FROM eligible AS q LEFT JOIN busy AS b ON b.workspace_id = q.workspace_id
    ), picked AS (
      SELECT * FROM placed WHERE place <= 8 ORDER BY place, next_attempt_at, sequence LIMIT p_limit
    )
    UPDATE app.webhook_deliveries AS d SET claim = gen_random_uuid(), claim_expires_at = p_now + interval '1 minute',
        attempted_at = CASE WHEN picked.lapsed THEN d.attempted_at ELSE p_now END
      FROM picked
      WHERE d.workspace_id = picked.workspace_id AND d.id = picked.id
        AND d.event_created_at = picked.event_created_at
      RETURNING d.id, d.workspace_id, d.endpoint_id, d.event_id, d.event_type, d.version, d.sequence, d.data, d.claim,
        d.event_created_at, picked.lapsed;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

REVOKE ALL ON FUNCTION app.webhook_delivery_claim(p_now timestamp with time zone, p_limit integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.webhook_delivery_claim(p_now timestamp with time zone, p_limit integer) TO shoutory_worker;

-- Writes the outcome of a claimed attempt and plans the next one. The times of the automatic attempts are counted from
-- the event's first one, never sooner than 30 seconds after the one before ended.
CREATE FUNCTION app.webhook_delivery_record(p_ws uuid, p_id uuid, p_claim uuid, p_class text, p_status integer, p_excerpt text, p_duration_ms integer, p_now timestamp with time zone) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  offsets constant interval[] := ARRAY['0'::interval, '30 seconds', '2 minutes', '10 minutes', '1 hour', '6 hours', '24 hours'];
  target uuid;
  held record;
  attempt_row app.webhook_deliveries;
  started timestamptz;
  failures integer;
  open boolean;
BEGIN
  PERFORM app.ledger_caller();
  PERFORM set_config('app.job_purpose', 'webhook_delivery_record', true);
  SELECT d.endpoint_id INTO target FROM app.webhook_deliveries AS d WHERE d.workspace_id = p_ws AND d.id = p_id;
  -- The endpoint first: a fan-out, a save or another record of it is waited for.
  SELECT e.status INTO held FROM app.webhook_endpoints AS e WHERE e.workspace_id = p_ws AND e.id = target FOR UPDATE;
  IF NOT FOUND THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN 'gone';
  END IF;
  SELECT d.* INTO attempt_row FROM app.webhook_deliveries AS d
    WHERE d.workspace_id = p_ws AND d.id = p_id AND d.claim = p_claim AND d.status = 'pending' FOR UPDATE;
  IF NOT FOUND THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN 'lost';
  END IF;
  UPDATE app.webhook_deliveries AS d SET status = CASE WHEN p_class = 'delivered' THEN 'delivered' ELSE 'failed' END,
      class = p_class, response_code = p_status, response_excerpt = coalesce(p_excerpt, ''),
      duration_ms = p_duration_ms, next_attempt_at = NULL, claim = NULL, claim_expires_at = NULL
    WHERE d.workspace_id = p_ws AND d.id = p_id AND d.event_created_at = attempt_row.event_created_at;
  IF p_class = 'delivered' THEN
    UPDATE app.webhook_deliveries AS d SET status = 'cancelled', next_attempt_at = NULL
      WHERE d.workspace_id = p_ws AND d.endpoint_id = target AND d.event_id = attempt_row.event_id
        AND d.status = 'pending' AND d.claim IS NULL;
    UPDATE app.webhook_endpoints AS e SET consecutive_failures = 0
      WHERE e.workspace_id = p_ws AND e.id = target AND e.consecutive_failures > 0;
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN 'delivered';
  END IF;
  open := held.status = 'active' AND EXISTS (SELECT 1 FROM app.workspaces AS w
      JOIN app.organizations AS o ON o.id = w.organization_id
      WHERE w.id = p_ws AND w.deletion_requested_at IS NULL AND o.deletion_requested_at IS NULL)
    AND NOT EXISTS (SELECT 1 FROM app.webhook_deliveries AS d WHERE d.workspace_id = p_ws AND d.endpoint_id = target
      AND d.event_id = attempt_row.event_id AND d.status = 'delivered');
  -- An attempt a person asked for changes nothing when it fails.
  IF attempt_row.automatic_step < 7 AND open THEN
    SELECT d.attempted_at INTO started FROM app.webhook_deliveries AS d WHERE d.workspace_id = p_ws
      AND d.endpoint_id = target AND d.event_id = attempt_row.event_id AND d.automatic_step = 1;
    INSERT INTO app.webhook_deliveries (event_created_at, workspace_id, endpoint_id, event_id, event_type, version,
        sequence, data, attempt, automatic_step, next_attempt_at)
      VALUES (attempt_row.event_created_at, p_ws, target, attempt_row.event_id, attempt_row.event_type,
        attempt_row.version, attempt_row.sequence, attempt_row.data,
        (SELECT max(d.attempt) + 1 FROM app.webhook_deliveries AS d WHERE d.workspace_id = p_ws
          AND d.endpoint_id = target AND d.event_id = attempt_row.event_id),
        attempt_row.automatic_step + 1,
        greatest(coalesce(started, p_now) + offsets[attempt_row.automatic_step + 1], p_now + interval '30 seconds'));
  ELSIF attempt_row.automatic_step = 7 AND open AND p_class <> 'key_unusable' THEN
    -- The last attempt of an event failed: the event counts once, and the twentieth in a row switches the endpoint off.
    UPDATE app.webhook_endpoints AS e SET consecutive_failures = e.consecutive_failures + 1
      WHERE e.workspace_id = p_ws AND e.id = target RETURNING e.consecutive_failures INTO failures;
    IF failures >= 20 THEN
      UPDATE app.webhook_endpoints AS e SET status = 'disabled_failures', version = e.version + 1,
          updated_at = clock_timestamp()
        WHERE e.workspace_id = p_ws AND e.id = target;
      UPDATE app.webhook_deliveries AS d SET status = CASE WHEN d.claim IS NULL THEN 'cancelled' ELSE d.status END,
          next_attempt_at = CASE WHEN d.claim IS NOT NULL THEN d.next_attempt_at END, automatic_step = NULL
        WHERE d.workspace_id = p_ws AND d.endpoint_id = target AND d.status = 'pending';
      INSERT INTO app.outbox (workspace_id, type, payload)
        VALUES (p_ws, 'webhook.disabled', jsonb_build_object('endpoint_id', target));
      PERFORM app.audit_append(p_ws, (SELECT w.organization_id FROM app.workspaces AS w WHERE w.id = p_ws), 'job',
        'webhook', 'webhook_endpoint.disabled', 'webhook_endpoint', target::text, 'webhook-' || p_id::text, NULL,
        jsonb_build_object('reason', 'failures'));
    END IF;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN 'failed';
END
$$;

REVOKE ALL ON FUNCTION app.webhook_delivery_record(p_ws uuid, p_id uuid, p_claim uuid, p_class text, p_status integer, p_excerpt text, p_duration_ms integer, p_now timestamp with time zone) FROM PUBLIC;
GRANT ALL ON FUNCTION app.webhook_delivery_record(p_ws uuid, p_id uuid, p_claim uuid, p_class text, p_status integer, p_excerpt text, p_duration_ms integer, p_now timestamp with time zone) TO shoutory_worker;

-- One attempt a person asks for, of an event the endpoint already had: it keeps the event's id and sequence. Only one
-- such attempt of an event waits at a time.
CREATE FUNCTION app.webhook_redeliver(p_ws uuid, p_endpoint uuid, p_delivery uuid, p_request_id text, p_ip bytea, p_now timestamp with time zone) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  actor text;
  held record;
  sent app.webhook_deliveries;
  made uuid;
BEGIN
  actor := app.webhook_caller(p_ws);
  PERFORM set_config('app.job_purpose', 'webhook_redeliver', true);
  -- A record of an attempt takes the endpoint too, so the two number their rows one after the other.
  SELECT e.status INTO held FROM app.webhook_endpoints AS e
    WHERE e.workspace_id = p_ws AND e.id = p_endpoint FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'webhook_endpoint: refused' USING ERRCODE = '42501';
  END IF;
  SELECT d.* INTO sent FROM app.webhook_deliveries AS d
    WHERE d.workspace_id = p_ws AND d.id = p_delivery AND d.endpoint_id = p_endpoint;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'webhook_endpoint: refused' USING ERRCODE = '42501';
  END IF;
  IF held.status <> 'active' THEN
    RAISE EXCEPTION 'webhook_endpoint: webhook_wrong_state' USING ERRCODE = 'SH409';
  END IF;
  IF EXISTS (SELECT 1 FROM app.webhook_deliveries AS d WHERE d.workspace_id = p_ws AND d.endpoint_id = p_endpoint
      AND d.event_id = sent.event_id AND d.status = 'pending' AND d.automatic_step IS NULL) THEN
    RAISE EXCEPTION 'webhook_endpoint: already_waiting' USING ERRCODE = 'SH409';
  END IF;
  INSERT INTO app.webhook_deliveries (event_created_at, workspace_id, endpoint_id, event_id, event_type, version,
      sequence, data, attempt, next_attempt_at)
    VALUES (sent.event_created_at, p_ws, p_endpoint, sent.event_id, sent.event_type, sent.version, sent.sequence,
      sent.data, (SELECT max(d.attempt) + 1 FROM app.webhook_deliveries AS d WHERE d.workspace_id = p_ws
        AND d.endpoint_id = p_endpoint AND d.event_id = sent.event_id), p_now)
    RETURNING id INTO made;
  PERFORM app.audit_append(p_ws, app.org(), actor, app.principal_id()::text, 'webhook_delivery.redelivered',
    'webhook_endpoint', p_endpoint::text, p_request_id, p_ip,
    jsonb_build_object('delivery_id', p_delivery, 'event_type', sent.event_type));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN made;
END
$$;

REVOKE ALL ON FUNCTION app.webhook_redeliver(p_ws uuid, p_endpoint uuid, p_delivery uuid, p_request_id text, p_ip bytea, p_now timestamp with time zone) FROM PUBLIC;
GRANT ALL ON FUNCTION app.webhook_redeliver(p_ws uuid, p_endpoint uuid, p_delivery uuid, p_request_id text, p_ip bytea, p_now timestamp with time zone) TO shoutory_app;

RESET ROLE;

ALTER TABLE ONLY app.retention_classes NO FORCE ROW LEVEL SECURITY;

INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, partition_unit) VALUES ('webhook_deliveries', 'app.webhook_deliveries', 'partition', NULL, '30 days', 'day');

ALTER TABLE ONLY app.retention_classes FORCE ROW LEVEL SECURITY;

-- The seed file made the first partitions before this table existed.
SET ROLE shoutory_definer;
SELECT app.ensure_partitions();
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
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('webhook_deliveries', 'workspace', false, true, NULL, NULL, 0);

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
  ('webhook_deliveries', 'select', 'purge_rows', false),
  ('webhook_deliveries', 'delete', 'purge_rows', false),
  ('webhook_deliveries', 'select', 'webhook_fanout', false),
  ('webhook_deliveries', 'insert', 'webhook_fanout', false),
  ('webhook_deliveries', 'select', 'webhook_delivery_claim', false),
  ('webhook_deliveries', 'update', 'webhook_delivery_claim', true),
  ('webhook_deliveries', 'select', 'webhook_delivery_record', false),
  ('webhook_deliveries', 'insert', 'webhook_delivery_record', false),
  ('webhook_deliveries', 'update', 'webhook_delivery_record', true),
  ('webhook_deliveries', 'select', 'webhook_endpoint_write', false),
  ('webhook_deliveries', 'update', 'webhook_endpoint_write', true),
  ('webhook_deliveries', 'select', 'webhook_redeliver', false),
  ('webhook_deliveries', 'select', 'restore_drop_unsent', false),
  ('webhook_deliveries', 'update', 'restore_drop_unsent', true),
  ('webhook_endpoints', 'select', 'restore_access', false),
  ('webhook_endpoints', 'update', 'restore_access', true),
  ('webhook_deliveries', 'insert', 'webhook_redeliver', false),
  ('webhook_endpoints', 'select', 'webhook_redeliver', false),
  ('webhook_endpoints', 'update', 'webhook_redeliver', false),
  ('outbox', 'insert', 'webhook_delivery_record', false),
  ('webhook_endpoints', 'select', 'notification_fan_out', false),
  ('webhook_endpoints', 'select', 'webhook_delivery_claim', false),
  ('webhook_endpoints', 'update', 'webhook_delivery_claim', false),
  ('webhook_endpoints', 'select', 'webhook_delivery_record', false),
  ('webhook_endpoints', 'update', 'webhook_delivery_record', true),
  ('workspaces', 'select', 'webhook_delivery_claim', false),
  ('workspaces', 'select', 'webhook_delivery_record', false),
  ('organizations', 'select', 'webhook_delivery_claim', false),
  ('organizations', 'select', 'webhook_delivery_record', false),
  ('webhook_event_types', 'select', 'webhook_fanout', false),
  ('webhook_endpoints', 'select', 'webhook_fanout', false),
  ('webhook_endpoints', 'select', 'webhook_listened', false),
  -- Taking a row lock needs the update policy, though the fan-out changes no endpoint.
  ('webhook_endpoints', 'update', 'webhook_fanout', false),
  ('webhook_endpoint_sequences', 'select', 'webhook_fanout', false),
  ('webhook_endpoint_sequences', 'update', 'webhook_fanout', true),
  ('workspaces', 'select', 'webhook_fanout', false),
  ('organizations', 'select', 'webhook_fanout', false),
  ('operations', 'select', 'webhook_fanout', false),
  ('post_variants', 'select', 'webhook_fanout', false),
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
CALL app.rebuild_definer_policies('webhook_deliveries');
CALL app.rebuild_definer_policies('operations');
CALL app.rebuild_definer_policies('outbox');
CALL app.rebuild_definer_policies('organizations');
CALL app.rebuild_definer_policies('post_variants');
CALL app.rebuild_definer_policies('workspace_key_salts');
CALL app.rebuild_definer_policies('workspaces');
