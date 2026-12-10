-- shoutory:baseline
-- the public API request log and idempotency

SET LOCAL check_function_bodies = false;

SET ROLE shoutory_definer;
CREATE FUNCTION app.api_log_instance_read(max_rows integer) RETURNS TABLE(at timestamp with time zone, id uuid, principal_kind text, principal_id uuid, route text, method text, status integer, duration_ms integer, request_id text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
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

ALTER FUNCTION app.api_log_instance_read(max_rows integer) OWNER TO shoutory_definer;

CREATE FUNCTION app.api_log_write(principal_kind text, principal_id uuid, workspace_id uuid, route text, method text, status integer, duration_ms integer, request_id text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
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

ALTER FUNCTION app.api_log_write(principal_kind text, principal_id uuid, workspace_id uuid, route text, method text, status integer, duration_ms integer, request_id text) OWNER TO shoutory_definer;

CREATE FUNCTION app.api_rank(ws uuid, who uuid) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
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

ALTER FUNCTION app.api_rank(ws uuid, who uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.idem_begin(workspace_id uuid, principal_kind text, principal_id uuid, key text, request_hash bytea) RETURNS TABLE(outcome text, response_status integer, response_body jsonb, resource_ids jsonb)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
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

ALTER FUNCTION app.idem_begin(workspace_id uuid, principal_kind text, principal_id uuid, key text, request_hash bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.idem_finish(workspace_id uuid, principal_kind text, principal_id uuid, key text, request_hash bytea, response_status integer, response_body jsonb, resource_ids jsonb) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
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

ALTER FUNCTION app.idem_finish(workspace_id uuid, principal_kind text, principal_id uuid, key text, request_hash bytea, response_status integer, response_body jsonb, resource_ids jsonb) OWNER TO shoutory_definer;

CREATE TABLE app.api_request_log (
    at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    id uuid DEFAULT uuidv7() NOT NULL,
    workspace_id uuid NOT NULL,
    principal_kind text NOT NULL,
    principal_id uuid NOT NULL,
    route text NOT NULL,
    method text NOT NULL,
    status integer NOT NULL,
    duration_ms integer NOT NULL,
    request_id text NOT NULL,
    CONSTRAINT api_request_log_duration_ms_check CHECK ((duration_ms >= 0)),
    CONSTRAINT api_request_log_method_check CHECK ((method = ANY (ARRAY['GET'::text, 'HEAD'::text, 'POST'::text, 'PUT'::text, 'PATCH'::text, 'DELETE'::text, 'OPTIONS'::text]))),
    CONSTRAINT api_request_log_principal_kind_check CHECK ((principal_kind = ANY (ARRAY['user'::text, 'service'::text]))),
    CONSTRAINT api_request_log_request_id_check CHECK (((char_length(request_id) >= 1) AND (char_length(request_id) <= 128))),
    CONSTRAINT api_request_log_route_check CHECK (((char_length(route) >= 1) AND (char_length(route) <= 200))),
    CONSTRAINT api_request_log_status_check CHECK (((status >= 100) AND (status <= 599)))
)
PARTITION BY RANGE (at);

ALTER TABLE ONLY app.api_request_log FORCE ROW LEVEL SECURITY;

ALTER TABLE app.api_request_log OWNER TO shoutory_definer;

CREATE TABLE app.api_request_log_instance (
    at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    id uuid DEFAULT uuidv7() NOT NULL,
    principal_kind text,
    principal_id uuid,
    route text NOT NULL,
    method text NOT NULL,
    status integer NOT NULL,
    duration_ms integer NOT NULL,
    request_id text NOT NULL,
    CONSTRAINT api_request_log_instance_duration_ms_check CHECK ((duration_ms >= 0)),
    CONSTRAINT api_request_log_instance_method_check CHECK ((method = ANY (ARRAY['GET'::text, 'HEAD'::text, 'POST'::text, 'PUT'::text, 'PATCH'::text, 'DELETE'::text, 'OPTIONS'::text]))),
    CONSTRAINT api_request_log_instance_principal_check CHECK (((principal_kind IS NULL) = (principal_id IS NULL))),
    CONSTRAINT api_request_log_instance_principal_kind_check CHECK ((principal_kind = ANY (ARRAY['user'::text, 'service'::text]))),
    CONSTRAINT api_request_log_instance_request_id_check CHECK (((char_length(request_id) >= 1) AND (char_length(request_id) <= 128))),
    CONSTRAINT api_request_log_instance_route_check CHECK (((char_length(route) >= 1) AND (char_length(route) <= 200))),
    CONSTRAINT api_request_log_instance_status_check CHECK (((status >= 100) AND (status <= 599)))
)
PARTITION BY RANGE (at);

ALTER TABLE ONLY app.api_request_log_instance FORCE ROW LEVEL SECURITY;

ALTER TABLE app.api_request_log_instance OWNER TO shoutory_definer;

ALTER TABLE ONLY app.api_request_log
    ADD CONSTRAINT api_request_log_pkey PRIMARY KEY (at, id);

ALTER TABLE ONLY app.api_request_log_instance
    ADD CONSTRAINT api_request_log_instance_pkey PRIMARY KEY (at, id);

CREATE POLICY api_log_instance_read_select ON app.api_request_log_instance FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'api_log_instance_read'::text));

CREATE POLICY api_log_write_insert ON app.api_request_log FOR INSERT TO shoutory_definer WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'api_log_write'::text));

CREATE POLICY api_log_write_insert ON app.api_request_log_instance FOR INSERT TO shoutory_definer WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'api_log_write'::text));

ALTER TABLE app.api_request_log ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.api_request_log_instance ENABLE ROW LEVEL SECURITY;

CREATE POLICY portal_restrictive ON app.api_request_log AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY w_select ON app.api_request_log FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

REVOKE ALL ON FUNCTION app.api_log_instance_read(max_rows integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.api_log_instance_read(max_rows integer) TO shoutory_app;

REVOKE ALL ON FUNCTION app.api_log_write(principal_kind text, principal_id uuid, workspace_id uuid, route text, method text, status integer, duration_ms integer, request_id text) FROM PUBLIC;
GRANT ALL ON FUNCTION app.api_log_write(principal_kind text, principal_id uuid, workspace_id uuid, route text, method text, status integer, duration_ms integer, request_id text) TO shoutory_app;

REVOKE ALL ON FUNCTION app.api_rank(ws uuid, who uuid) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.idem_begin(workspace_id uuid, principal_kind text, principal_id uuid, key text, request_hash bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.idem_begin(workspace_id uuid, principal_kind text, principal_id uuid, key text, request_hash bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.idem_finish(workspace_id uuid, principal_kind text, principal_id uuid, key text, request_hash bytea, response_status integer, response_body jsonb, resource_ids jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION app.idem_finish(workspace_id uuid, principal_kind text, principal_id uuid, key text, request_hash bytea, response_status integer, response_body jsonb, resource_ids jsonb) TO shoutory_app;

GRANT SELECT ON TABLE app.api_request_log TO shoutory_app;

RESET ROLE;