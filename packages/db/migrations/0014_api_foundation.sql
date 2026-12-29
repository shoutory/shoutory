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

CREATE FUNCTION app.api_log_write(principal_kind text, principal_id uuid, workspace_id uuid, route text, method text, status integer, duration_ms integer, request_id text, idempotency_key_sha256 bytea DEFAULT NULL, tool text DEFAULT NULL) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  live boolean := false;
BEGIN
  PERFORM set_config('app.job_purpose', 'api_log_write', true);
  IF api_log_write.workspace_id IS NOT NULL THEN
    IF api_log_write.principal_kind = 'user' AND api_log_write.principal_id IS NOT NULL THEN
      live := app.api_rank(api_log_write.workspace_id, api_log_write.principal_id) > 0;
    ELSIF api_log_write.principal_kind = 'service' AND api_log_write.principal_id IS NOT NULL THEN
      live := app.api_key_rank(api_log_write.workspace_id, api_log_write.principal_id) > 0
        OR app.oauth_grant_rank(api_log_write.workspace_id, api_log_write.principal_id) > 0;
    END IF;
    -- A key or app may name any workspace, so its call is kept outside the ones it does not reach. A person's row
    -- is written only after their membership was read, so one that does not hold is forged.
    IF NOT live AND api_log_write.principal_kind IS DISTINCT FROM 'service' THEN
      RAISE EXCEPTION 'api_log_write: refused' USING ERRCODE = '42501';
    END IF;
  END IF;
  IF NOT live THEN
    INSERT INTO app.api_request_log_instance (principal_kind, principal_id, route, method, status, duration_ms, request_id, tool)
      VALUES (api_log_write.principal_kind, api_log_write.principal_id, api_log_write.route, api_log_write.method,
        api_log_write.status, api_log_write.duration_ms, api_log_write.request_id, api_log_write.tool);
  ELSE
    INSERT INTO app.api_request_log (workspace_id, principal_kind, principal_id, route, method, status, duration_ms,
        request_id, idempotency_key_sha256, tool)
      VALUES (api_log_write.workspace_id, api_log_write.principal_kind, api_log_write.principal_id, api_log_write.route,
        api_log_write.method, api_log_write.status, api_log_write.duration_ms, api_log_write.request_id,
        api_log_write.idempotency_key_sha256, api_log_write.tool);
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.api_log_write(principal_kind text, principal_id uuid, workspace_id uuid, route text, method text, status integer, duration_ms integer, request_id text, idempotency_key_sha256 bytea, tool text) OWNER TO shoutory_definer;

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

CREATE FUNCTION app.api_key_rank(ws uuid, key uuid) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  have integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'api_rank', true);
  SELECT count(*)::integer INTO have FROM app.api_key_access(api_key_rank.key, api_key_rank.ws);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN have;
END
$$;

ALTER FUNCTION app.api_key_rank(ws uuid, key uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.api_key_tier(ws uuid, key uuid) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  have integer := 0;
BEGIN
  PERFORM set_config('app.job_purpose', 'api_rank', true);
  IF EXISTS (SELECT 1 FROM app.api_key_access(api_key_tier.key, api_key_tier.ws)) THEN
    SELECT app.tenancy_rank(api_key_tier.ws, k.created_by_actor_ref) INTO have
      FROM app.api_keys AS k WHERE k.id = api_key_tier.key;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN coalesce(have, 0);
END
$$;

ALTER FUNCTION app.api_key_tier(ws uuid, key uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.api_key_workspaces_of(key uuid) RETURNS TABLE(workspace_id uuid, workspace_name text, key_name text, scopes text[])
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'api_rank', true);
  RETURN QUERY
    SELECT kw.workspace_id, w.name, k.name, app.live_scopes(k.scopes, kw.workspace_id, k.created_by_actor_ref)
      FROM app.api_key_workspaces AS kw
      JOIN app.workspaces AS w ON w.id = kw.workspace_id
      JOIN app.api_keys AS k ON k.id = kw.api_key_id
      WHERE kw.api_key_id = api_key_workspaces_of.key
        AND EXISTS (SELECT 1 FROM app.api_key_access(api_key_workspaces_of.key, kw.workspace_id))
      ORDER BY kw.workspace_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.api_key_workspaces_of(key uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.idem_begin(workspace_id uuid, key text, request_hash bytea) RETURNS TABLE(outcome text, holder uuid, response_status integer, response_body jsonb, response_headers jsonb)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  kind constant text := app.principal_kind();
  who constant uuid := app.principal_id();
  token constant uuid := gen_random_uuid();
  held integer;
  made integer;
  seen app.idempotency_keys;
  stamp constant timestamptz := clock_timestamp();
BEGIN
  PERFORM set_config('app.job_purpose', 'idem_begin', true);
  held := CASE WHEN who IS NULL THEN 0
    WHEN kind = 'user' THEN app.api_rank(idem_begin.workspace_id, who)
    WHEN kind = 'service' AND app.service_kind() = 'api_key' THEN app.api_key_rank(idem_begin.workspace_id, who)
    WHEN kind = 'service' AND app.service_kind() = 'oauth_client' THEN app.oauth_grant_rank(idem_begin.workspace_id, who)
    ELSE 0 END;
  IF held = 0 THEN
    RAISE EXCEPTION 'idem_begin: refused' USING ERRCODE = '42501';
  END IF;
  INSERT INTO app.idempotency_keys (workspace_id, principal_kind, principal_id, key, request_hash, holder, expires_at)
    VALUES (idem_begin.workspace_id, kind, who, idem_begin.key, idem_begin.request_hash, token,
      stamp + CASE WHEN idem_begin.key LIKE 'fb:%' THEN interval '10 minutes' ELSE interval '24 hours' END)
    ON CONFLICT ON CONSTRAINT idempotency_keys_pkey DO NOTHING;
  GET DIAGNOSTICS made = ROW_COUNT;
  IF made = 1 THEN
    outcome := 'started';
    holder := token;
  ELSE
    SELECT k.* INTO seen FROM app.idempotency_keys AS k
      WHERE k.workspace_id = idem_begin.workspace_id AND k.principal_kind = kind AND k.principal_id = who
        AND k.key = idem_begin.key
      FOR UPDATE;
    IF NOT FOUND THEN
      outcome := 'in_flight';
    ELSIF seen.expires_at > stamp AND seen.request_hash <> idem_begin.request_hash THEN
      outcome := 'mismatch';
    ELSIF seen.expires_at <= stamp OR (seen.state = 'in_flight' AND seen.in_flight_until <= stamp) THEN
      UPDATE app.idempotency_keys AS k SET request_hash = idem_begin.request_hash, state = 'in_flight',
          holder = token, in_flight_until = stamp + interval '120 seconds', response_status = NULL,
          response_body = NULL, response_headers = '{}'::jsonb,
          expires_at = stamp + CASE WHEN idem_begin.key LIKE 'fb:%' THEN interval '10 minutes' ELSE interval '24 hours' END
        WHERE k.workspace_id = idem_begin.workspace_id AND k.principal_kind = kind AND k.principal_id = who
          AND k.key = idem_begin.key;
      outcome := 'started';
      holder := token;
    ELSIF seen.state = 'in_flight' THEN
      outcome := 'in_flight';
    ELSIF seen.response_status IS NULL THEN
      outcome := 'consumed';
    ELSE
      outcome := 'replay';
      response_status := seen.response_status;
      response_body := seen.response_body;
      response_headers := seen.response_headers;
    END IF;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN NEXT;
END
$$;

ALTER FUNCTION app.idem_begin(workspace_id uuid, key text, request_hash bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.idem_finish(workspace_id uuid, key text, request_hash bytea, holder uuid, response_status integer, response_body jsonb, response_headers jsonb DEFAULT '{}'::jsonb) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  kind constant text := app.principal_kind();
  who constant uuid := app.principal_id();
  held integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'idem_finish', true);
  held := CASE WHEN who IS NULL THEN 0
    WHEN kind = 'user' THEN app.api_rank(idem_finish.workspace_id, who)
    WHEN kind = 'service' AND app.service_kind() = 'api_key' THEN app.api_key_rank(idem_finish.workspace_id, who)
    WHEN kind = 'service' AND app.service_kind() = 'oauth_client' THEN app.oauth_grant_rank(idem_finish.workspace_id, who)
    ELSE 0 END;
  IF held = 0 THEN
    RAISE EXCEPTION 'idem_finish: refused' USING ERRCODE = '42501';
  END IF;
  UPDATE app.idempotency_keys AS k SET state = 'done', response_status = idem_finish.response_status,
      response_body = idem_finish.response_body, response_headers = coalesce(idem_finish.response_headers, '{}'::jsonb)
    WHERE k.workspace_id = idem_finish.workspace_id AND k.principal_kind = kind AND k.principal_id = who
      AND k.key = idem_finish.key AND k.request_hash = idem_finish.request_hash AND k.state = 'in_flight'
      AND k.holder = idem_finish.holder;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'idempotency: in_flight' USING ERRCODE = 'SH409';
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.idem_finish(workspace_id uuid, key text, request_hash bytea, holder uuid, response_status integer, response_body jsonb, response_headers jsonb) OWNER TO shoutory_definer;

CREATE FUNCTION app.idem_release(workspace_id uuid, key text, holder uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  kind constant text := app.principal_kind();
  who constant uuid := app.principal_id();
  held integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'idem_release', true);
  held := CASE WHEN who IS NULL THEN 0
    WHEN kind = 'user' THEN app.api_rank(idem_release.workspace_id, who)
    WHEN kind = 'service' AND app.service_kind() = 'api_key' THEN app.api_key_rank(idem_release.workspace_id, who)
    WHEN kind = 'service' AND app.service_kind() = 'oauth_client' THEN app.oauth_grant_rank(idem_release.workspace_id, who)
    ELSE 0 END;
  IF held = 0 THEN
    RAISE EXCEPTION 'idem_release: refused' USING ERRCODE = '42501';
  END IF;
  DELETE FROM app.idempotency_keys AS k
    WHERE k.workspace_id = idem_release.workspace_id AND k.principal_kind = kind AND k.principal_id = who
      AND k.key = idem_release.key AND k.state = 'in_flight' AND k.holder = idem_release.holder;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.idem_release(workspace_id uuid, key text, holder uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.api_key_scope_permissions(scopes text[]) RETURNS text[]
    LANGUAGE sql IMMUTABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  SELECT coalesce(array_agg(DISTINCT m.code ORDER BY m.code), ARRAY[]::text[])
    FROM unnest(api_key_scope_permissions.scopes) AS s (scope)
    JOIN (VALUES
      ('posts:read', 'posts.view'),
      ('posts:create', 'posts.edit'), ('posts:create', 'channels.view'), ('posts:create', 'library.edit'),
      ('posts:schedule', 'posts.edit'), ('posts:schedule', 'channels.view'),
      ('posts:delete', 'posts.edit'),
      ('drafts:create', 'posts.edit'), ('drafts:create', 'library.edit'),
      ('channels:read', 'channels.view'),
      ('media:read', 'library.view'),
      ('channels:manage', 'channels.manage'),
      ('webhooks:manage', 'developers.manage'),
      ('requests:read', 'developers.manage'),
      ('inbox:read', 'inbox.view'),
      ('inbox:read_dm', 'inbox.view'),
      ('analytics:read', 'analytics.view'),
      ('approvals:decide', 'approval.decide')
    ) AS m (scope, code) ON m.scope = s.scope
$$;

ALTER FUNCTION app.api_key_scope_permissions(scopes text[]) OWNER TO shoutory_definer;

-- Deleting posts is an Owner's or an Admin's right, so a credential holds the scope only while its person is one.
CREATE FUNCTION app.live_scopes(scopes text[], ws uuid, who uuid) RETURNS text[]
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  SELECT CASE WHEN app.admin_codes() <@ app.member_permissions(live_scopes.ws, live_scopes.who) THEN live_scopes.scopes
    ELSE array_remove(live_scopes.scopes, 'posts:delete') END
$$;

ALTER FUNCTION app.live_scopes(scopes text[], ws uuid, who uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.create_api_key(organization_id uuid, name text, scopes text[], permissions text[], workspace_ids uuid[], expires_at timestamp with time zone, never_expires_reason text, public_id text, secret_hmac bytea, request_id text, ip_hmac bytea) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  org constant uuid := create_api_key.organization_id;
  new_id constant uuid := uuidv7();
  spaces uuid[];
  ws uuid;
  held text[];
  expiry timestamptz := create_api_key.expires_at;
BEGIN
  PERFORM set_config('app.job_purpose', 'create_api_key', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'create_api_key: refused' USING ERRCODE = '42501';
  END IF;
  IF create_api_key.name IS NULL OR btrim(create_api_key.name) = '' OR char_length(create_api_key.name) > 100
     OR (create_api_key.never_expires_reason IS NOT NULL
         AND (btrim(create_api_key.never_expires_reason) = '' OR char_length(create_api_key.never_expires_reason) > 500))
     OR create_api_key.scopes IS NULL OR cardinality(create_api_key.scopes) NOT BETWEEN 1 AND 14
     OR create_api_key.workspace_ids IS NULL OR cardinality(create_api_key.workspace_ids) NOT BETWEEN 1 AND 50 THEN
    RAISE EXCEPTION 'create_api_key: api_key_field_out_of_range' USING ERRCODE = '54000';
  END IF;
  IF create_api_key.permissions IS NULL OR create_api_key.public_id IS NULL
     OR create_api_key.public_id !~ '^[A-Z0-9]{16}$' OR octet_length(create_api_key.secret_hmac) IS DISTINCT FROM 32
     OR (expiry IS NOT NULL AND create_api_key.never_expires_reason IS NOT NULL) THEN
    RAISE EXCEPTION 'create_api_key: malformed request' USING ERRCODE = '22023';
  END IF;
  IF expiry IS NULL AND create_api_key.never_expires_reason IS NULL THEN
    expiry := clock_timestamp() + interval '90 days';
  ELSIF expiry IS NOT NULL AND (expiry <= clock_timestamp() OR expiry > clock_timestamp() + interval '1 year') THEN
    RAISE EXCEPTION 'create_api_key: api_key_expiry_out_of_range' USING ERRCODE = '54000';
  END IF;
  SELECT array_agg(DISTINCT x ORDER BY x) INTO spaces FROM unnest(create_api_key.workspace_ids) AS x;
  IF (SELECT count(*) FROM app.workspaces AS w WHERE w.id = ANY (spaces) AND w.organization_id = org)
     <> cardinality(spaces) THEN
    RAISE EXCEPTION 'create_api_key: refused' USING ERRCODE = '42501';
  END IF;
  FOREACH ws IN ARRAY spaces LOOP
    PERFORM app.tenancy_enter('create_api_key', ws, caller, 1);
    held := app.member_permissions(ws, caller);
    IF NOT ('developers.manage' = ANY (held)) OR NOT (create_api_key.permissions <@ held) THEN
      RAISE EXCEPTION 'create_api_key: refused' USING ERRCODE = '42501';
    END IF;
    -- Roles are told apart by their codes, never by key: an Owner or an Admin is whoever holds every code of the Admin role.
    IF 'posts:delete' = ANY (create_api_key.scopes) AND NOT (app.admin_codes() <@ held) THEN
      RAISE EXCEPTION 'create_api_key: refused' USING ERRCODE = '42501';
    END IF;
  END LOOP;
  IF (SELECT count(*) FROM app.api_keys AS k WHERE k.organization_id = org AND k.revoked_at IS NULL
        AND (k.expires_at IS NULL OR k.expires_at > clock_timestamp())) >= 50 THEN
    RAISE EXCEPTION 'create_api_key: api_key_cap' USING ERRCODE = '54000';
  END IF;
  BEGIN
    INSERT INTO app.api_keys (id, organization_id, public_id, secret_hmac, name, scopes, expires_at,
        never_expires_reason, created_by_actor_ref)
      VALUES (new_id, org, create_api_key.public_id, create_api_key.secret_hmac, create_api_key.name,
        create_api_key.scopes, expiry, create_api_key.never_expires_reason, caller);
  EXCEPTION WHEN check_violation THEN
    RAISE EXCEPTION 'create_api_key: api_key_field_out_of_range' USING ERRCODE = '54000';
  END;
  IF (SELECT coalesce(array_agg(DISTINCT p ORDER BY p), ARRAY[]::text[]) FROM unnest(create_api_key.permissions) AS p)
     IS DISTINCT FROM app.api_key_scope_permissions(create_api_key.scopes) THEN
    RAISE EXCEPTION 'create_api_key: malformed request' USING ERRCODE = '22023';
  END IF;
  INSERT INTO app.api_key_workspaces (api_key_id, organization_id, workspace_id)
    SELECT new_id, org, x FROM unnest(spaces) AS x;
  INSERT INTO app.agent_people (workspace_id, agent_id, user_id)
    SELECT x, new_id, caller FROM unnest(spaces) AS x;
  FOREACH ws IN ARRAY spaces LOOP
    PERFORM app.create_default_agent_policy(ws, new_id, NULL, 'bounded');
    PERFORM app.audit_append(ws, org, 'user', caller::text, 'api_key.created', 'api_key', new_id::text,
      create_api_key.request_id, create_api_key.ip_hmac,
      jsonb_build_object('scopes', to_jsonb(create_api_key.scopes), 'expires_at', expiry));
  END LOOP;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN new_id;
END
$$;

ALTER FUNCTION app.create_api_key(organization_id uuid, name text, scopes text[], permissions text[], workspace_ids uuid[], expires_at timestamp with time zone, never_expires_reason text, public_id text, secret_hmac bytea, request_id text, ip_hmac bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.agent_gate(p_ws uuid, p_kind text DEFAULT NULL::text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  pol record;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'service' OR app.service_kind() IS NULL
     OR app.service_kind() <> ALL (ARRAY['api_key', 'oauth_client']) THEN
    RETURN;
  END IF;
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  SELECT x.allowed_kinds INTO pol FROM app.agent_policies AS x
    WHERE x.workspace_id = p_ws AND (x.api_key_id = app.principal_id() OR x.oauth_grant_id = app.principal_id());
  IF NOT FOUND THEN
    RAISE EXCEPTION 'agent_gate: agent_policy_required' USING ERRCODE = 'SH403';
  ELSIF p_kind = 'any' AND cardinality(pol.allowed_kinds) = 0 THEN
    RAISE EXCEPTION 'agent_gate: agent_kind_not_allowed' USING ERRCODE = 'SH403';
  ELSIF p_kind IS NOT NULL AND p_kind <> 'any' AND NOT (p_kind = ANY (pol.allowed_kinds)
      OR (p_kind = 'schedule' AND 'publish_now' = ANY (pol.allowed_kinds))) THEN
    RAISE EXCEPTION 'agent_gate: agent_kind_not_allowed' USING ERRCODE = 'SH403';
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.agent_gate(p_ws uuid, p_kind text) OWNER TO shoutory_definer;

-- A change of an agent's policy waits for what the agent is spending under it. Nothing is locked for anyone else.
CREATE FUNCTION app.agent_policy_hold(p_ws uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'service' THEN
    RETURN;
  END IF;
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  PERFORM 1 FROM app.agent_policies AS x
    WHERE x.workspace_id = p_ws AND (x.api_key_id = app.principal_id() OR x.oauth_grant_id = app.principal_id())
    FOR SHARE;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.agent_policy_hold(p_ws uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.agent_decider(p_ws uuid, p_scope text) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  who constant uuid := app.principal_id();
  holder uuid;
  scoped boolean;
  reach integer := 0;
BEGIN
  PERFORM set_config('app.job_purpose', 'acting_user', true);
  IF app.principal_kind() IS DISTINCT FROM 'service' OR who IS NULL OR NOT (p_ws = ANY (app.ws_ids())) THEN
    RAISE EXCEPTION 'approval: refused' USING ERRCODE = '42501';
  END IF;
  IF app.service_kind() = 'api_key' THEN
    SELECT k.created_by_actor_ref, p_scope = ANY (k.scopes) INTO holder, scoped FROM app.api_keys AS k
      WHERE k.id = who AND k.revoked_at IS NULL AND (k.expires_at IS NULL OR k.expires_at > clock_timestamp());
    IF holder IS NOT NULL THEN
      reach := app.api_key_rank(p_ws, who);
    END IF;
  ELSIF app.service_kind() = 'oauth_client' THEN
    SELECT g.user_id, p_scope = ANY (g.scopes) INTO holder, scoped FROM app.oauth_workspace_grants AS g
      WHERE g.id = who AND g.revoked_at IS NULL AND g.workspace_id = p_ws;
    IF holder IS NOT NULL THEN
      reach := app.oauth_grant_rank(p_ws, who);
    END IF;
  END IF;
  IF holder IS NULL OR reach = 0 THEN
    RAISE EXCEPTION 'approval: refused' USING ERRCODE = '42501';
  ELSIF NOT scoped THEN
    RAISE EXCEPTION 'approval: scope_missing' USING ERRCODE = 'SH403';
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN holder;
END
$$;

ALTER FUNCTION app.agent_decider(p_ws uuid, p_scope text) OWNER TO shoutory_definer;

-- Each channel of a post that is an agent's own, with its one owner: the agent that sent it, else the one that wrote
-- the post.
CREATE FUNCTION app.agent_channel_owners(p_ws uuid, p_post uuid) RETURNS TABLE(variant_id uuid, policy_id uuid)
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  SELECT v.id, x.id FROM app.post_variants AS v
    JOIN app.posts AS p ON p.workspace_id = v.workspace_id AND p.id = v.post_id
    JOIN app.agent_policies AS x ON x.workspace_id = v.workspace_id
      AND coalesce(v.sent_by_agent, CASE WHEN p.author_kind = 'service' THEN p.origin_principal END)
        IN (x.api_key_id, x.oauth_grant_id)
    WHERE v.workspace_id = p_ws AND v.post_id = p_post
$$;

ALTER FUNCTION app.agent_channel_owners(p_ws uuid, p_post uuid) OWNER TO shoutory_definer;

-- Brings the units of a post up to date and answers the agents' waiting channels that have none. An agent named in
-- p_over takes its unit whatever its cap; one named in p_drop gives its unit up. p_return only gives units back.
CREATE FUNCTION app.agent_units_sync(p_ws uuid, p_post uuid, p_over uuid[] DEFAULT '{}', p_drop uuid[] DEFAULT '{}', p_return boolean DEFAULT false) RETURNS uuid[]
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  zone text;
  gone boolean;
  changes jsonb;
  c record;
  unpaid uuid[];
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  SELECT p.deleted_at IS NOT NULL INTO gone FROM app.posts AS p
    WHERE p.workspace_id = p_ws AND p.id = p_post FOR NO KEY UPDATE;
  SELECT w.default_tz INTO zone FROM app.workspaces AS w WHERE w.id = p_ws;
  -- The units that are not where the agent's waiting channels put them. A spent one is never touched.
  WITH own AS (
    SELECT o.policy_id, (min(v.due_at) FILTER (WHERE v.schedule_state IN ('scheduled', 'needs_approval', 'approved'))
        AT TIME ZONE zone)::date AS day,
      bool_or(v.published_at IS NOT NULL OR v.schedule_state IN ('in_progress', 'held')) AS begun
      FROM app.agent_channel_owners(p_ws, p_post) AS o
      JOIN app.post_variants AS v ON v.workspace_id = p_ws AND v.id = o.variant_id
      GROUP BY o.policy_id),
  kept AS (SELECT u.policy_id, u.day FROM app.agent_post_units AS u WHERE u.workspace_id = p_ws AND u.post_id = p_post)
  SELECT coalesce(jsonb_agg(to_jsonb(d)), '[]') INTO changes FROM (
    SELECT policy_id AS policy, k.day AS held, CASE WHEN NOT gone AND policy_id <> ALL (p_drop) THEN o.day END AS due
      FROM own AS o FULL JOIN kept AS k USING (policy_id)
      WHERE k.day IS NULL OR NOT coalesce(o.begun, false)) AS d
    WHERE d.held IS DISTINCT FROM d.due AND (NOT p_return OR d.due IS NULL);
  INSERT INTO app.agent_budget_counters (workspace_id, policy_id, day)
    SELECT p_ws, d.policy, d.due FROM jsonb_to_recordset(changes) AS d (policy uuid, due date)
      WHERE d.due IS NOT NULL ORDER BY d.policy
    ON CONFLICT ON CONSTRAINT agent_budget_counters_pkey DO NOTHING;
  -- Two agents may hand posts to each other at once, so every counter is locked in one order.
  PERFORM 1 FROM app.agent_budget_counters AS n
    WHERE n.workspace_id = p_ws AND (n.policy_id, n.day) IN (SELECT d.policy, e.day
      FROM jsonb_to_recordset(changes) AS d (policy uuid, held date, due date), unnest(ARRAY[d.held, d.due]) AS e (day))
    ORDER BY n.policy_id, n.day FOR UPDATE;
  FOR c IN SELECT d.*, x.daily_post_cap AS cap FROM jsonb_to_recordset(changes) AS d (policy uuid, held date, due date)
    JOIN app.agent_policies AS x ON x.workspace_id = p_ws AND x.id = d.policy ORDER BY d.policy
  LOOP
    IF c.held IS NOT NULL THEN
      UPDATE app.agent_budget_counters AS n SET posts_used = n.posts_used - 1
        WHERE n.workspace_id = p_ws AND n.policy_id = c.policy AND n.day = c.held AND n.posts_used > 0;
      DELETE FROM app.agent_post_units AS u
        WHERE u.workspace_id = p_ws AND u.post_id = p_post AND u.policy_id = c.policy;
    END IF;
    UPDATE app.agent_budget_counters AS n SET posts_used = n.posts_used + 1
      WHERE n.workspace_id = p_ws AND n.policy_id = c.policy AND n.day = c.due
        AND (c.policy = ANY (p_over) OR n.posts_used < c.cap);
    IF FOUND THEN
      INSERT INTO app.agent_post_units (workspace_id, post_id, policy_id, day) VALUES (p_ws, p_post, c.policy, c.due);
    END IF;
  END LOOP;
  SELECT coalesce(array_agg(v.id ORDER BY v.id), '{}') INTO unpaid
    FROM app.agent_channel_owners(p_ws, p_post) AS o
    JOIN app.post_variants AS v ON v.workspace_id = p_ws AND v.id = o.variant_id
    WHERE NOT coalesce(gone, true) AND v.schedule_state IN ('scheduled', 'needs_approval') AND v.restore_held_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM app.agent_post_units AS u
        WHERE u.workspace_id = p_ws AND u.post_id = p_post AND u.policy_id = o.policy_id);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN unpaid;
END
$$;

ALTER FUNCTION app.agent_units_sync(p_ws uuid, p_post uuid, p_over uuid[], p_drop uuid[], p_return boolean) OWNER TO shoutory_definer;

-- Keeps the one budget request of a post naming every agent channel that has no unit, on one version, and answers it
-- where it names one of p_sent. p_version is the version a send carries; without it the call is a stop, which is never
-- refused: where nobody can be asked, the channels go back to draft.
CREATE FUNCTION app.agent_budget_ask(p_ws uuid, p_post uuid, p_version uuid DEFAULT NULL, p_sent uuid[] DEFAULT '{}') RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  locked uuid[];
  open record;
  unpaid uuid[];
  waiting uuid[];
  stale uuid[];
  version uuid;
  asker uuid;
  made uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  locked := app.approval_lock_open(p_ws, p_post);
  PERFORM 1 FROM app.posts AS p WHERE p.workspace_id = p_ws AND p.id = p_post FOR NO KEY UPDATE;
  PERFORM 1 FROM app.post_variants AS v WHERE v.workspace_id = p_ws AND v.post_id = p_post ORDER BY v.id
    FOR NO KEY UPDATE;
  -- A slot claim and the grants rank before the counters, and drafting below writes both.
  PERFORM 1 FROM app.queue_slot_claims AS c WHERE c.workspace_id = p_ws AND c.post_id = p_post FOR UPDATE;
  PERFORM 1 FROM app.approval_grants AS g WHERE g.workspace_id = p_ws AND g.variant_id IN (SELECT v.id
    FROM app.post_variants AS v WHERE v.workspace_id = p_ws AND v.post_id = p_post) ORDER BY g.id FOR UPDATE;
  unpaid := app.agent_units_sync(p_ws, p_post);
  SELECT x.id, x.version_id, x.variant_fingerprints AS prints,
      ARRAY(SELECT k::uuid FROM jsonb_object_keys(x.variant_fingerprints) AS k ORDER BY 1) AS named
    INTO open FROM app.approval_requests AS x
    WHERE x.workspace_id = p_ws AND x.post_id = p_post AND x.kind = 'budget' AND x.state = 'open';
  SELECT coalesce(array_agg(v.id ORDER BY v.id), '{}') INTO waiting FROM app.post_variants AS v
    WHERE v.workspace_id = p_ws AND v.post_id = p_post
      AND (v.id = ANY (unpaid) OR (v.id = ANY (open.named) AND v.schedule_state = 'needs_approval'
        AND v.id IN (SELECT o.variant_id FROM app.agent_channel_owners(p_ws, p_post) AS o)));
  -- A request that already names them all, each as it would be asked for now, stays as it is: a channel scheduled
  -- again unchanged goes back to waiting on it.
  IF waiting = coalesce(open.named, '{}') AND NOT EXISTS (SELECT 1 FROM unnest(waiting) AS w (id)
      WHERE app.approval_fingerprint_for(p_ws, w.id, 'publish', NULL) IS DISTINCT FROM open.prints ->> w.id::text) THEN
    UPDATE app.post_variants AS v SET schedule_state = 'needs_approval', updated_at = clock_timestamp()
      WHERE v.workspace_id = p_ws AND v.id = ANY (waiting) AND v.schedule_state = 'scheduled';
    IF FOUND THEN
      UPDATE app.posts AS p SET status = 'in_review', updated_at = clock_timestamp()
        WHERE p.workspace_id = p_ws AND p.id = p_post AND p.status <> 'archived';
    END IF;
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN CASE WHEN waiting && p_sent THEN open.id END;
  END IF;
  SELECT v.frozen_version_id INTO version FROM app.post_variants AS v
    JOIN app.post_versions AS f ON f.workspace_id = v.workspace_id AND f.id = v.frozen_version_id
    WHERE v.workspace_id = p_ws AND v.id = ANY (waiting)
    ORDER BY (f.id IS NOT DISTINCT FROM p_version) DESC, (f.id IS NOT DISTINCT FROM open.version_id) DESC,
      f.created_at DESC, f.id DESC LIMIT 1;
  stale := ARRAY(SELECT v.id FROM app.post_variants AS v
    WHERE v.workspace_id = p_ws AND v.id = ANY (waiting) AND v.frozen_version_id IS DISTINCT FROM version);
  IF p_version IS NULL AND app.approval_no_eligible(p_ws,
      jsonb_build_array(jsonb_build_object('step_no', 1, 'kind', 'owner_or_admin', 'min_approvals', 1)), p_post,
      (SELECT f.created_by FROM app.post_versions AS f WHERE f.workspace_id = p_ws AND f.id = version), NULL)
      IS NOT NULL THEN
    stale := waiting;
  END IF;
  IF cardinality(stale) > 0 THEN
    PERFORM app.approval_draft(p_ws, p_post, stale);
    -- The draft may move or return a unit and leave another channel unpaid, so what waits is read again.
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN app.agent_budget_ask(p_ws, p_post, p_version, p_sent);
  END IF;
  PERFORM app.approval_supersede(p_ws, p_post, locked,
    CASE WHEN p_version IS NULL THEN 'unscheduled' ELSE 'superseded_by_new_version' END, 'budget');
  IF cardinality(waiting) > 0 THEN
    -- Asked in the name of the agent that is sending, else of the one whose channel comes first.
    SELECT coalesce(x.api_key_id, x.oauth_grant_id) INTO asker FROM app.agent_channel_owners(p_ws, p_post) AS o
      JOIN app.agent_policies AS x ON x.workspace_id = p_ws AND x.id = o.policy_id
      WHERE o.variant_id = ANY (waiting)
      ORDER BY coalesce(app.principal_id() IN (x.api_key_id, x.oauth_grant_id), false) DESC, o.variant_id LIMIT 1;
    made := app.approval_submit(p_ws, p_post, version, 'budget', waiting, asker);
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN CASE WHEN waiting && p_sent THEN made END;
END
$$;

ALTER FUNCTION app.agent_budget_ask(p_ws uuid, p_post uuid, p_version uuid, p_sent uuid[]) OWNER TO shoutory_definer;

-- A channel went out that its owner holds no unit for: the owner is charged today, whatever its cap.
CREATE FUNCTION app.agent_unit_late(p_ws uuid, p_post uuid, p_variant uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  PERFORM 1 FROM app.posts AS p WHERE p.workspace_id = p_ws AND p.id = p_post FOR NO KEY UPDATE;
  WITH taken AS (
    INSERT INTO app.agent_post_units (workspace_id, post_id, policy_id, day)
      SELECT p_ws, p_post, o.policy_id, (clock_timestamp() AT TIME ZONE w.default_tz)::date
        FROM app.agent_channel_owners(p_ws, p_post) AS o
        JOIN app.workspaces AS w ON w.id = p_ws WHERE o.variant_id = p_variant
      ON CONFLICT ON CONSTRAINT agent_post_units_pkey DO NOTHING
      RETURNING policy_id, day)
  INSERT INTO app.agent_budget_counters (workspace_id, policy_id, day, posts_used)
    SELECT p_ws, t.policy_id, t.day, 1 FROM taken AS t
    ON CONFLICT ON CONSTRAINT agent_budget_counters_pkey
      DO UPDATE SET posts_used = agent_budget_counters.posts_used + 1;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.agent_unit_late(p_ws uuid, p_post uuid, p_variant uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.post_needs_approval(p_ws uuid, p_post uuid) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  needed boolean;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  -- A post as a whole waits for a budget when any of its targets does.
  needed := app.approval_covers(p_ws, p_post) OR EXISTS (SELECT 1 FROM app.post_variants AS v
    WHERE v.workspace_id = p_ws AND v.post_id = p_post AND app.approval_budget_held(p_ws, v.id));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN needed;
END
$$;

ALTER FUNCTION app.post_needs_approval(p_ws uuid, p_post uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.create_default_agent_policy(p_ws uuid, p_key uuid, p_grant uuid, p_mode text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'agent_policy', true);
  INSERT INTO app.agent_policies (workspace_id, api_key_id, oauth_grant_id, mode, daily_post_cap, allowed_kinds)
    VALUES (p_ws, p_key, p_grant, p_mode, 3, ARRAY['create_draft', 'schedule'])
    ON CONFLICT DO NOTHING;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.create_default_agent_policy(p_ws uuid, p_key uuid, p_grant uuid, p_mode text) OWNER TO shoutory_definer;

CREATE FUNCTION app.save_agent_policy(p_ws uuid, p_policy uuid, p_mode text, p_cap integer, p_kinds text[], p_request_id text, p_ip bytea, p_expected integer) RETURNS TABLE(version integer, changed boolean)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  held record;
  kinds text[];
BEGIN
  PERFORM set_config('app.job_purpose', 'agent_policy', true);
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL OR NOT (p_ws = ANY (app.ws_ids()))
     OR NOT (app.admin_codes() <@ app.member_permissions(p_ws, caller)) THEN
    RAISE EXCEPTION 'agent_policy: refused' USING ERRCODE = '42501';
  END IF;
  IF p_mode IS NULL OR p_mode NOT IN ('supervised', 'bounded') OR p_cap IS NULL OR p_cap NOT BETWEEN 0 AND 1000
     OR p_kinds IS NULL OR NOT (p_kinds <@ ARRAY['create_draft', 'schedule', 'publish_now', 'delete']) THEN
    RAISE EXCEPTION 'agent_policy: a field is outside its bounds' USING ERRCODE = '22023';
  END IF;
  -- A list with nothing in it allows nothing; it is kept as an empty list.
  SELECT coalesce(array_agg(DISTINCT k ORDER BY k), '{}') INTO kinds FROM unnest(p_kinds) AS k;
  SELECT x.* INTO held FROM app.agent_policies AS x WHERE x.workspace_id = p_ws AND x.id = p_policy FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'agent_policy: refused' USING ERRCODE = '42501';
  END IF;
  IF held.version IS DISTINCT FROM p_expected THEN
    RAISE EXCEPTION 'agent_policy: version_changed' USING ERRCODE = 'SH409';
  END IF;
  changed := held.mode IS DISTINCT FROM p_mode OR held.daily_post_cap IS DISTINCT FROM p_cap
    OR (SELECT coalesce(array_agg(k ORDER BY k), '{}') FROM unnest(held.allowed_kinds) AS k) IS DISTINCT FROM kinds;
  version := held.version;
  IF changed THEN
    UPDATE app.agent_policies AS x SET mode = p_mode, daily_post_cap = p_cap, allowed_kinds = kinds,
        version = x.version + 1, updated_at = clock_timestamp()
      WHERE x.workspace_id = p_ws AND x.id = p_policy RETURNING x.version INTO version;
    PERFORM app.audit_insert('agent_policy.saved', 'agent_policy', p_policy::text, p_request_id, p_ip,
      jsonb_build_object('mode', p_mode, 'daily_post_cap', p_cap, 'allowed_kinds', to_jsonb(kinds)));
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN NEXT;
END
$$;

ALTER FUNCTION app.save_agent_policy(p_ws uuid, p_policy uuid, p_mode text, p_cap integer, p_kinds text[], p_request_id text, p_ip bytea, p_expected integer) OWNER TO shoutory_definer;

CREATE FUNCTION app.agent_policy_list(p_ws uuid, p_limit integer, p_after uuid, p_now timestamp with time zone) RETURNS TABLE(id uuid, kind text, name text, mode text, daily_post_cap integer, allowed_kinds text[], version integer, posts_used_today integer, approval_origins text[], public_id text, holder_name text, granted_at timestamp with time zone)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
BEGIN
  PERFORM set_config('app.job_purpose', 'agent_policy', true);
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL OR NOT (p_ws = ANY (app.ws_ids()))
     OR NOT ('developers.manage' = ANY (app.member_permissions(p_ws, caller))) THEN
    RAISE EXCEPTION 'agent_policy: refused' USING ERRCODE = '42501';
  END IF;
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'agent_policy: a field is outside its bounds' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
    SELECT a.id, CASE WHEN a.api_key_id IS NOT NULL THEN 'key' ELSE 'app' END,
        coalesce(k.name, c.name, ''), a.mode, a.daily_post_cap, a.allowed_kinds, a.version,
        coalesce((SELECT u.posts_used FROM app.agent_budget_counters AS u
          WHERE u.workspace_id = a.workspace_id AND u.policy_id = a.id
            AND u.day = (p_now AT TIME ZONE w.default_tz)::date), 0),
        -- Where this agent's posts wait because the person behind it is marked.
        ARRAY(SELECT o.origin FROM unnest(ARRAY['api', 'mcp', 'cli']) WITH ORDINALITY AS o (origin, n)
          WHERE h.marked AND EXISTS (SELECT 1 FROM app.approval_policies AS x WHERE x.workspace_id = a.workspace_id
            AND x.active AND (x.covered_origins IS NULL OR o.origin = ANY (x.covered_origins)))
          ORDER BY o.n),
        -- What tells two agents of one name apart: a key's public part, or who connected an app and when.
        k.public_id, holder.name, g.granted_at
      FROM app.agent_policies AS a
      JOIN app.workspaces AS w ON w.id = a.workspace_id
      LEFT JOIN app.api_keys AS k ON k.id = a.api_key_id
      LEFT JOIN app.oauth_workspace_grants AS g ON g.workspace_id = a.workspace_id AND g.id = a.oauth_grant_id
      LEFT JOIN auth.oauth_client AS c ON c.client_id = g.client_id
      LEFT JOIN auth."user" AS holder ON holder.id = g.user_id
      CROSS JOIN LATERAL (SELECT app.approval_marked(a.workspace_id,
        app.acting_user(coalesce(a.api_key_id, a.oauth_grant_id))) AS marked) AS h
      WHERE a.workspace_id = p_ws AND (p_after IS NULL OR a.id > p_after)
        AND (k.id IS NULL OR k.revoked_at IS NULL) AND (g.id IS NULL OR g.revoked_at IS NULL)
      ORDER BY a.id LIMIT p_limit;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.agent_policy_list(p_ws uuid, p_limit integer, p_after uuid, p_now timestamp with time zone) OWNER TO shoutory_definer;

CREATE FUNCTION app.decide_budget_request(p_ws uuid, p_request uuid, p_decision text, p_request_id text, p_ip bytea) RETURNS TABLE(outcome text, request_state text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  asked record;
  locked uuid[];
  owners uuid[];
  req record;
  solo boolean;
  vids uuid[];
  covered boolean;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL OR NOT (p_ws = ANY (app.ws_ids()))
     OR NOT (app.admin_codes() <@ app.member_permissions(p_ws, caller)) THEN
    RAISE EXCEPTION 'approval: refused' USING ERRCODE = '42501';
  ELSIF p_decision IS NULL OR p_decision NOT IN ('approve', 'reject') THEN
    RAISE EXCEPTION 'approval: refused' USING ERRCODE = '22023';
  END IF;
  SELECT x.post_id, x.variant_fingerprints AS named INTO asked FROM app.approval_requests AS x
    WHERE x.workspace_id = p_ws AND x.id = p_request AND x.kind = 'budget';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'approval: refused' USING ERRCODE = '42501';
  END IF;
  owners := ARRAY(SELECT o.policy_id FROM app.agent_channel_owners(p_ws, asked.post_id) AS o
    WHERE asked.named ? o.variant_id::text);
  PERFORM 1 FROM app.agent_policies AS a WHERE a.workspace_id = p_ws AND a.id = ANY (owners) ORDER BY a.id FOR SHARE;
  locked := app.approval_lock_open(p_ws, asked.post_id);
  SELECT x.* INTO req FROM app.approval_requests AS x WHERE x.workspace_id = p_ws AND x.id = p_request FOR UPDATE;
  IF req.state <> 'open' THEN
    RAISE EXCEPTION 'approval: already_decided' USING ERRCODE = 'SH409';
  END IF;
  PERFORM 1 FROM app.posts AS p WHERE p.workspace_id = p_ws AND p.id = req.post_id FOR NO KEY UPDATE;
  PERFORM 1 FROM app.post_variants AS v WHERE v.workspace_id = p_ws
    AND v.id IN (SELECT k::uuid FROM jsonb_object_keys(req.variant_fingerprints) AS k) ORDER BY v.id FOR NO KEY UPDATE;
  owners := ARRAY(SELECT o.policy_id FROM app.agent_channel_owners(p_ws, req.post_id) AS o
    WHERE req.variant_fingerprints ? o.variant_id::text);
  IF EXISTS (SELECT 1 FROM jsonb_each_text(req.variant_fingerprints) AS f
      LEFT JOIN app.post_variants AS v ON v.workspace_id = p_ws AND v.id = f.key::uuid
      WHERE v.id IS NULL OR v.schedule_state <> 'needs_approval'
        OR app.approval_fingerprint_for(p_ws, f.key::uuid, 'publish', NULL) IS DISTINCT FROM f.value) THEN
    RAISE EXCEPTION 'approval: stale_version' USING ERRCODE = 'SH409';
  END IF;
  solo := p_decision = 'approve' AND app.has_permission(p_ws, caller, 'workspace.danger')
    AND NOT EXISTS (SELECT 1 FROM app.workspace_members AS m JOIN app.roles AS r ON r.id = m.role_id
      WHERE m.workspace_id = p_ws AND m.status = 'active' AND m.user_id <> caller AND app.admin_codes() <@ r.permissions);
  INSERT INTO app.approval_decisions (workspace_id, request_id, step_no, decider_kind, decider_id, decision, cycle)
    VALUES (p_ws, p_request, req.current_step, CASE WHEN solo THEN 'owner_budget_override' ELSE 'member' END, caller,
      p_decision, req.cycle);
  vids := ARRAY(SELECT k::uuid FROM jsonb_object_keys(req.variant_fingerprints) AS k ORDER BY 1);
  IF p_decision = 'reject' THEN
    UPDATE app.approval_requests AS x SET state = 'changes_requested', closed_reason = 'rejected',
        updated_at = clock_timestamp() WHERE x.workspace_id = p_ws AND x.id = p_request;
    PERFORM app.approval_request_to_draft(p_ws, p_request);
  ELSE
    -- A budget approval never replaces the policy.
    covered := cardinality(vids) > 0 AND app.approval_coverage(p_ws, req.post_id, 'publish', (SELECT f.created_by
      FROM app.post_versions AS f WHERE f.workspace_id = p_ws AND f.id = req.version_id)) <> 'none';
    IF covered THEN
      UPDATE app.approval_requests AS x SET state = 'approved', updated_at = clock_timestamp()
        WHERE x.workspace_id = p_ws AND x.id = p_request;
    ELSE
      PERFORM app.approval_finalize_publish(p_ws, p_request);
    END IF;
    PERFORM app.agent_units_sync(p_ws, req.post_id, owners);
    -- Before the policy's request, which leaves out what the budget request names.
    PERFORM app.agent_budget_ask(p_ws, req.post_id);
    IF covered THEN
      -- The policy's request of this post, if one is open, is asked again with these channels in it.
      vids := vids || ARRAY(SELECT v.id FROM app.approval_requests AS x
        JOIN app.post_variants AS v ON v.workspace_id = p_ws AND v.post_id = req.post_id AND x.variant_fingerprints ? v.id::text
        WHERE x.workspace_id = p_ws AND x.post_id = req.post_id AND x.kind = 'publish' AND x.state = 'open'
          AND v.schedule_state = 'needs_approval' ORDER BY v.id);
      PERFORM app.approval_supersede(p_ws, req.post_id, locked, 'superseded_by_new_version', 'publish');
      PERFORM app.approval_submit(p_ws, req.post_id, req.version_id, 'publish', vids, caller);
    END IF;
  END IF;
  INSERT INTO app.outbox (workspace_id, type, payload)
    VALUES (p_ws, 'approval.decided', jsonb_build_object('request_id', p_request, 'post_id', req.post_id,
      'decision', p_decision, 'step_no', req.current_step, 'outcome', CASE WHEN p_decision = 'approve' THEN 'approved' ELSE 'rejected' END));
  PERFORM app.audit_insert('approval.decided', 'approval_request', p_request::text, p_request_id, p_ip,
    jsonb_build_object('decision', p_decision, 'step_no', req.current_step, 'post_id', req.post_id,
      'outcome', CASE WHEN p_decision = 'approve' THEN 'approved' ELSE 'rejected' END));
  RETURN QUERY SELECT CASE WHEN p_decision = 'approve' THEN 'approved' ELSE 'rejected' END, x.state
    FROM app.approval_requests AS x WHERE x.workspace_id = p_ws AND x.id = p_request;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.decide_budget_request(p_ws uuid, p_request uuid, p_decision text, p_request_id text, p_ip bytea) OWNER TO shoutory_definer;

-- A rule or a pool that would go on copying text the person or their agent saved stops, under a policy that covers
-- the copies: once they have left, nothing would hold such a copy. The posts stay.
CREATE FUNCTION app.marked_stop_sources(p_marked uuid[], p_user uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  PERFORM 1 FROM app.recurrence_rules AS u WHERE u.workspace_id = ANY (p_marked) ORDER BY u.id FOR UPDATE;
  PERFORM 1 FROM app.evergreen_pools AS e WHERE e.workspace_id = ANY (p_marked) ORDER BY e.id FOR UPDATE;
  -- Materialized, here and for the pools: no plan asks who stands behind a version that nothing copies from.
  WITH saved AS MATERIALIZED (
    SELECT u.workspace_id AS ws, u.id, f.created_by
      FROM app.recurrence_rules AS u
      JOIN app.posts AS p ON p.workspace_id = u.workspace_id AND p.id = u.template_post_id
      JOIN app.post_versions AS f ON f.workspace_id = p.workspace_id AND f.id = p.current_version_id
      WHERE u.workspace_id = ANY (p_marked) AND u.active
        AND EXISTS (SELECT 1 FROM app.approval_policies AS x WHERE x.workspace_id = u.workspace_id AND x.active
          AND (x.covered_origins IS NULL OR 'recurrence' = ANY (x.covered_origins))))
  UPDATE app.recurrence_rules AS u SET active = false, pause_reason = 'author_unavailable', version = u.version + 1,
      updated_at = clock_timestamp()
    FROM saved AS s
    WHERE u.workspace_id = s.ws AND u.id = s.id AND app.acting_user(s.created_by) = p_user;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.marked_stop_sources(p_marked uuid[], p_user uuid) OWNER TO shoutory_definer;

-- For a person who leaves workspaces where they needed approval: what still waits on that goes back to draft.
CREATE FUNCTION app.marked_close_open_requests(p_marked uuid[], p_user uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  r record;
  theirs uuid[];
  posts uuid[];
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  PERFORM 1 FROM app.approval_policies AS x WHERE x.workspace_id = ANY (p_marked) AND x.active
    ORDER BY x.workspace_id FOR SHARE;
  -- Unsent targets they or their agent wrote that nothing has approved. A scheduled one with no policy goes out.
  SELECT coalesce(array_agg(v.id), '{}'), coalesce(array_agg(DISTINCT v.post_id), '{}') INTO theirs, posts
    FROM app.post_variants AS v
    JOIN app.posts AS p ON p.workspace_id = v.workspace_id AND p.id = v.post_id
    LEFT JOIN app.post_versions AS f ON f.workspace_id = v.workspace_id
      AND f.id = coalesce(v.frozen_version_id, p.current_version_id)
    WHERE v.workspace_id = ANY (p_marked) AND v.schedule_state IN ('scheduled', 'needs_approval')
      AND v.published_at IS NULL
      AND p_user IN (app.acting_user(CASE WHEN p.author_kind = 'service' THEN p.origin_principal ELSE p.author_id END),
        app.acting_user(f.created_by))
      AND (v.schedule_state = 'needs_approval' OR EXISTS (SELECT 1 FROM app.approval_policies AS x
        WHERE x.workspace_id = v.workspace_id AND x.active
          AND (x.covered_origins IS NULL OR p.origin = ANY (x.covered_origins))))
      AND NOT EXISTS (SELECT 1 FROM app.approval_grants AS g WHERE g.workspace_id = v.workspace_id
        AND g.variant_id = v.id AND g.kind = 'publish' AND g.consumed_at IS NULL AND g.revoked_at IS NULL);
  -- Every open request, not only of these posts: the steps that follow in the caller lock others, after the posts.
  PERFORM 1 FROM app.approval_requests AS x WHERE x.workspace_id = ANY (p_marked) AND x.state = 'open'
    ORDER BY x.id FOR UPDATE;
  -- Their saved text leaves the pools here, not earlier: it writes the posts copied from it, which a decision takes
  -- only after their request.
  WITH saved AS MATERIALIZED (
    SELECT i.workspace_id AS ws, i.id, f.created_by
      FROM app.evergreen_items AS i
      JOIN app.post_versions AS f ON f.workspace_id = i.workspace_id AND f.id = i.source_version_id
      WHERE i.workspace_id = ANY (p_marked)
        AND EXISTS (SELECT 1 FROM app.approval_policies AS x WHERE x.workspace_id = i.workspace_id AND x.active
          AND (x.covered_origins IS NULL OR 'evergreen' = ANY (x.covered_origins))))
  DELETE FROM app.evergreen_items AS i USING saved AS s
    WHERE i.workspace_id = s.ws AND i.id = s.id AND app.acting_user(s.created_by) = p_user;
  PERFORM 1 FROM app.posts AS p WHERE p.id = ANY (posts) ORDER BY p.id FOR NO KEY UPDATE;
  PERFORM 1 FROM app.post_variants AS v WHERE v.id = ANY (theirs) ORDER BY v.id FOR NO KEY UPDATE;
  FOR r IN
    SELECT p.workspace_id, p.id FROM app.posts AS p WHERE p.id = ANY (posts) ORDER BY p.id
  LOOP
    WITH ended AS (
      UPDATE app.approval_requests AS x SET state = 'withdrawn', closed_reason = 'member_removed',
          updated_at = clock_timestamp()
        WHERE x.workspace_id = r.workspace_id AND x.post_id = r.id AND x.state = 'open'
          AND x.kind IN ('publish', 'budget') AND x.variant_fingerprints ?| theirs::text[]
        RETURNING x.id)
    INSERT INTO app.outbox (workspace_id, type, payload)
      SELECT r.workspace_id, 'approval.withdrawn',
        jsonb_build_object('request_id', e.id, 'post_id', r.id, 'reason', 'member_removed') FROM ended AS e;
    PERFORM app.approval_variants_to_draft(r.workspace_id, r.id, theirs);
  END LOOP;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.marked_close_open_requests(p_marked uuid[], p_user uuid) OWNER TO shoutory_definer;

-- What a withdrawn request of a revoked agent leaves behind: that agent's channels go to draft and the others are
-- asked for again. A request that names none of its channels drafts all it names.
CREATE FUNCTION app.agent_close_channels(p_ws uuid, p_request uuid, p_revoked uuid[]) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  req record;
  theirs uuid[];
  others uuid[];
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  SELECT x.post_id, x.version_id, x.requested_by, x.variant_fingerprints AS named INTO req
    FROM app.approval_requests AS x WHERE x.workspace_id = p_ws AND x.id = p_request;
  PERFORM app.approval_lock_open(p_ws, req.post_id);
  theirs := ARRAY(SELECT o.variant_id FROM app.agent_channel_owners(p_ws, req.post_id) AS o
    WHERE o.policy_id = ANY (p_revoked) AND req.named ? o.variant_id::text);
  IF cardinality(theirs) = 0 THEN
    PERFORM app.approval_request_to_draft(p_ws, p_request);
  ELSE
    others := ARRAY(SELECT v.id FROM app.post_variants AS v WHERE v.workspace_id = p_ws AND v.post_id = req.post_id
      AND v.schedule_state = 'needs_approval' AND req.named ? v.id::text AND v.id <> ALL (theirs));
    UPDATE app.post_variants AS v SET schedule_state = 'scheduled', updated_at = clock_timestamp()
      WHERE v.workspace_id = p_ws AND v.id = ANY (others);
    PERFORM app.approval_variants_to_draft(p_ws, req.post_id, theirs);
    BEGIN
      IF cardinality(others) > 0 THEN
        PERFORM app.approval_submit(p_ws, req.post_id, req.version_id, 'publish', others, req.requested_by);
      END IF;
    EXCEPTION WHEN SQLSTATE 'SH409' THEN
      -- A revocation is never refused for want of someone to ask.
      PERFORM app.approval_variants_to_draft(p_ws, req.post_id, others);
    END;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.agent_close_channels(p_ws uuid, p_request uuid, p_revoked uuid[]) OWNER TO shoutory_definer;

CREATE FUNCTION app.agent_close_open_requests(p_ws uuid[], p_user uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  revoked uuid[];
  places uuid[];
  due uuid[];
  posts uuid[];
  r record;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  IF p_ws IS NULL AND p_user IS NULL THEN
    RAISE EXCEPTION 'agent_close_open_requests: a workspace or a person is required' USING ERRCODE = '22023';
  END IF;
  SELECT coalesce(array_agg(a.id), '{}'), coalesce(array_agg(DISTINCT a.workspace_id), '{}') INTO revoked, places
    FROM app.agent_policies AS a WHERE (p_ws IS NULL OR a.workspace_id = ANY (p_ws))
    AND (EXISTS (SELECT 1 FROM app.api_keys AS k WHERE k.id = a.api_key_id AND k.revoked_at IS NOT NULL
          AND (p_user IS NULL OR k.created_by_actor_ref = p_user))
      OR EXISTS (SELECT 1 FROM app.oauth_workspace_grants AS g WHERE g.id = a.oauth_grant_id
          AND g.revoked_at IS NOT NULL AND (p_user IS NULL OR g.user_id = p_user)));
  PERFORM 1 FROM app.approval_policies AS x WHERE x.active AND x.workspace_id = ANY (places)
    ORDER BY x.workspace_id FOR SHARE;
  -- A revoked agent's: a request that names a channel it owns, or one it asked for that is not about a budget.
  SELECT coalesce(array_agg(x.id), '{}'), coalesce(array_agg(x.post_id), '{}') INTO due, posts
    FROM app.approval_requests AS x
    WHERE x.state = 'open' AND (p_ws IS NULL OR x.workspace_id = ANY (p_ws))
      AND ((x.kind <> 'budget' AND x.agent_policy_id = ANY (revoked)) OR EXISTS (
        SELECT 1 FROM app.agent_channel_owners(x.workspace_id, x.post_id) AS o
          WHERE o.policy_id = ANY (revoked) AND x.variant_fingerprints ? o.variant_id::text));
  -- Every open request of those posts before any post: a decision holds one and then waits for its post.
  PERFORM 1 FROM app.approval_requests AS x WHERE x.state = 'open' AND x.post_id = ANY (posts)
    ORDER BY x.id FOR UPDATE;
  FOR r IN
    WITH ended AS (
        UPDATE app.approval_requests AS x SET state = 'withdrawn', closed_reason = 'agent_revoked',
            updated_at = clock_timestamp()
          WHERE x.id = ANY (due) AND x.state = 'open'
          RETURNING x.workspace_id, x.id, x.post_id, x.version_id, x.requested_by, x.variant_fingerprints AS named),
      -- Every post is locked before the first is changed, in one order.
      held AS (
        SELECT p.id FROM app.posts AS p
          WHERE (p.workspace_id, p.id) IN (SELECT e.workspace_id, e.post_id FROM ended AS e)
          ORDER BY p.id FOR NO KEY UPDATE)
    SELECT e.* FROM ended AS e JOIN held AS h ON h.id = e.post_id ORDER BY e.post_id, e.id
  LOOP
    PERFORM app.agent_close_channels(r.workspace_id, r.id, revoked);
    UPDATE app.approval_grants AS g SET revoked_at = clock_timestamp(), revoke_reason = 'agent_revoked'
      WHERE g.workspace_id = r.workspace_id AND g.request_id = r.id AND g.consumed_at IS NULL AND g.revoked_at IS NULL;
    INSERT INTO app.outbox (workspace_id, type, payload)
      VALUES (r.workspace_id, 'approval.withdrawn', jsonb_build_object('request_id', r.id, 'post_id', r.post_id,
        'reason', 'agent_revoked', 'actor_id', app.principal_id()));
  END LOOP;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.agent_close_open_requests(p_ws uuid[], p_user uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.agent_budget_status(p_ws uuid, p_now timestamp with time zone) RETURNS TABLE(daily_post_cap integer, posts_used_today integer, resets_at timestamp with time zone)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  who constant uuid := app.principal_id();
  zone text;
  today date;
BEGIN
  PERFORM set_config('app.job_purpose', 'agent_policy', true);
  IF app.principal_kind() IS DISTINCT FROM 'service' OR who IS NULL OR NOT (p_ws = ANY (app.ws_ids())) THEN
    RAISE EXCEPTION 'agent_policy: refused' USING ERRCODE = '42501';
  END IF;
  SELECT w.default_tz INTO zone FROM app.workspaces AS w WHERE w.id = p_ws;
  today := (p_now AT TIME ZONE zone)::date;
  RETURN QUERY
    SELECT a.daily_post_cap,
        coalesce((SELECT u.posts_used FROM app.agent_budget_counters AS u
          WHERE u.workspace_id = a.workspace_id AND u.policy_id = a.id AND u.day = today), 0),
        ((today + 1)::timestamp AT TIME ZONE zone)
      FROM app.agent_policies AS a
      WHERE a.workspace_id = p_ws AND (a.api_key_id = who OR a.oauth_grant_id = who);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.agent_budget_status(p_ws uuid, p_now timestamp with time zone) OWNER TO shoutory_definer;

CREATE FUNCTION app.revoke_api_key(key_id uuid, request_id text, ip_hmac bytea) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  k app.api_keys;
  ws uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'revoke_api_key', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'revoke_api_key: refused' USING ERRCODE = '42501';
  END IF;
  SELECT a.* INTO k FROM app.api_keys AS a WHERE a.id = revoke_api_key.key_id FOR UPDATE;
  IF NOT FOUND OR NOT (k.created_by_actor_ref = caller OR EXISTS (
      SELECT 1 FROM app.api_key_workspaces AS kw
        WHERE kw.api_key_id = k.id AND 'developers.manage' = ANY (app.member_permissions(kw.workspace_id, caller)))) THEN
    RAISE EXCEPTION 'revoke_api_key: refused' USING ERRCODE = '42501';
  END IF;
  IF k.revoked_at IS NULL THEN
    UPDATE app.api_keys AS a SET revoked_at = clock_timestamp() WHERE a.id = k.id;
    PERFORM app.agent_close_open_requests(
      ARRAY(SELECT kw.workspace_id FROM app.api_key_workspaces AS kw WHERE kw.api_key_id = k.id), NULL);
    FOR ws IN SELECT kw.workspace_id FROM app.api_key_workspaces AS kw WHERE kw.api_key_id = k.id
        ORDER BY kw.workspace_id LOOP
      PERFORM app.audit_append(ws, k.organization_id, 'user', caller::text, 'api_key.revoked', 'api_key', k.id::text,
        revoke_api_key.request_id, revoke_api_key.ip_hmac, '{}');
    END LOOP;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.revoke_api_key(key_id uuid, request_id text, ip_hmac bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.reassign_api_key(key_id uuid, new_creator uuid, request_id text, ip_hmac bytea) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  k app.api_keys;
  spaces uuid[];
  ws uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'reassign_api_key', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' OR reassign_api_key.new_creator IS NULL THEN
    RAISE EXCEPTION 'reassign_api_key: refused' USING ERRCODE = '42501';
  END IF;
  SELECT coalesce(array_agg(kw.workspace_id ORDER BY kw.workspace_id), ARRAY[]::uuid[]) INTO spaces
    FROM app.api_key_workspaces AS kw WHERE kw.api_key_id = reassign_api_key.key_id;
  IF cardinality(spaces) = 0 THEN
    RAISE EXCEPTION 'reassign_api_key: refused' USING ERRCODE = '42501';
  END IF;
  FOREACH ws IN ARRAY spaces LOOP
    PERFORM app.tenancy_lock(ws);
  END LOOP;
  FOREACH ws IN ARRAY spaces LOOP
    -- Only an Owner holds a code outside the Admin set; an organization Admin reaching the workspace does not.
    IF app.member_permissions(ws, caller) <@ app.admin_codes() THEN
      RAISE EXCEPTION 'reassign_api_key: refused' USING ERRCODE = '42501';
    END IF;
  END LOOP;
  SELECT a.* INTO k FROM app.api_keys AS a WHERE a.id = reassign_api_key.key_id FOR UPDATE;
  IF NOT FOUND OR k.revoked_at IS NOT NULL OR (k.expires_at IS NOT NULL AND k.expires_at <= clock_timestamp()) THEN
    RAISE EXCEPTION 'reassign_api_key: key_not_active' USING ERRCODE = 'SH409';
  END IF;
  FOREACH ws IN ARRAY spaces LOOP
    IF app.tenancy_rank(ws, reassign_api_key.new_creator) = 0 THEN
      RAISE EXCEPTION 'reassign_api_key: new_owner_not_member' USING ERRCODE = 'SH422';
    END IF;
  END LOOP;
  UPDATE app.api_keys AS a SET created_by_actor_ref = reassign_api_key.new_creator WHERE a.id = k.id;
  UPDATE app.agent_people AS h SET user_id = reassign_api_key.new_creator
    WHERE h.workspace_id = ANY (spaces) AND h.agent_id = k.id;
  FOREACH ws IN ARRAY spaces LOOP
    PERFORM app.audit_append(ws, k.organization_id, 'user', caller::text, 'api_key.reassigned', 'api_key',
      k.id::text, reassign_api_key.request_id, reassign_api_key.ip_hmac,
      jsonb_build_object('from', k.created_by_actor_ref, 'to', reassign_api_key.new_creator));
  END LOOP;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.reassign_api_key(key_id uuid, new_creator uuid, request_id text, ip_hmac bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.api_key_list(workspace_id uuid, lim integer, after uuid) RETURNS TABLE(id uuid, public_id text, name text, scopes text[], workspace_count integer, expires_at timestamp with time zone, never_expires_reason text, last_used_at timestamp with time zone, revoked_at timestamp with time zone, created_at timestamp with time zone, creator_id uuid, creator_name text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
BEGIN
  PERFORM set_config('app.job_purpose', 'api_key_list', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'api_key_list: refused' USING ERRCODE = '42501';
  END IF;
  IF api_key_list.lim IS NULL OR api_key_list.lim NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'api_key_list: lim must be from 1 to 100' USING ERRCODE = '22023';
  END IF;
  IF NOT ('developers.manage' = ANY (app.member_permissions(api_key_list.workspace_id, caller))) THEN
    RAISE EXCEPTION 'api_key_list: refused' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT k.id, k.public_id, k.name, k.scopes,
        (SELECT count(*)::integer FROM app.api_key_workspaces AS reach WHERE reach.api_key_id = k.id),
        k.expires_at, k.never_expires_reason, k.last_used_at, k.revoked_at, k.created_at,
        u.id, u.name
      FROM app.api_keys AS k
      JOIN app.api_key_workspaces AS kw ON kw.api_key_id = k.id AND kw.workspace_id = api_key_list.workspace_id
      LEFT JOIN auth."user" AS u ON u.id = k.created_by_actor_ref
      WHERE api_key_list.after IS NULL OR k.id < api_key_list.after
      ORDER BY k.id DESC
      LIMIT api_key_list.lim;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.api_key_list(workspace_id uuid, lim integer, after uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.lookup_api_key(public_id text, presented_hmac bytea, ws uuid DEFAULT NULL) RETURNS TABLE(key_id uuid, organization_id uuid, creator uuid, scopes text[], status text, confirmed boolean)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  k record;
BEGIN
  PERFORM set_config('app.job_purpose', 'lookup_api_key', true);
  SELECT a.id, a.organization_id AS org, a.created_by_actor_ref AS made_by, a.scopes AS granted, a.secret_hmac,
      a.revoked_at, a.expires_at, a.last_used_at
    INTO k FROM app.api_keys AS a WHERE a.public_id = lookup_api_key.public_id;
  IF NOT FOUND OR sha256(k.secret_hmac) IS DISTINCT FROM sha256(lookup_api_key.presented_hmac) THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN;
  END IF;
  key_id := k.id;
  organization_id := k.org;
  creator := k.made_by;
  SELECT u.email_verified INTO confirmed FROM auth."user" AS u WHERE u.id = k.made_by;
  -- A workspace the creator is not in keeps the list: entering it is refused, and that answer is the one to give.
  scopes := CASE WHEN EXISTS (SELECT 1 FROM app.user_access(k.made_by, lookup_api_key.ws))
    AND lookup_api_key.ws IS NOT NULL THEN app.live_scopes(k.granted, lookup_api_key.ws, k.made_by) ELSE k.granted END;
  IF k.revoked_at IS NOT NULL THEN
    status := 'revoked';
  ELSIF k.expires_at IS NOT NULL AND k.expires_at <= clock_timestamp() THEN
    status := 'expired';
  ELSIF NOT EXISTS (SELECT 1 FROM app.api_key_workspaces AS kw
      CROSS JOIN LATERAL app.user_access(k.made_by, kw.workspace_id) AS ua WHERE kw.api_key_id = k.id) THEN
    -- Unlike a revoked key, it works again once its maker's access is back.
    status := 'inactive';
  ELSE
    status := 'active';
    UPDATE app.api_keys AS a SET last_used_at = clock_timestamp()
      WHERE a.id = k.id AND (a.last_used_at IS NULL OR a.last_used_at < clock_timestamp() - interval '1 minute');
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN NEXT;
END
$$;

ALTER FUNCTION app.lookup_api_key(public_id text, presented_hmac bytea, ws uuid) OWNER TO shoutory_definer;

-- A key that matched under a previous pepper is kept under the current one from then on.
CREATE FUNCTION app.api_key_rehash(p_public_id text, p_old bytea, p_new bytea) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'api_key_rehash', true);
  UPDATE app.api_keys AS a SET secret_hmac = p_new,
      pepper_version = nullif(current_setting('app.pepper_version', true), '')
    WHERE a.public_id = p_public_id AND a.secret_hmac = p_old;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.api_key_rehash(p_public_id text, p_old bytea, p_new bytea) OWNER TO shoutory_definer;

-- Every pepper a stored value that lives long was made with, so that one no longer loaded can be named.
CREATE FUNCTION app.pepper_versions_held() RETURNS TABLE(version text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'pepper_versions', true);
  RETURN QUERY
    SELECT k.pepper_version FROM app.api_keys AS k
      WHERE k.pepper_version IS NOT NULL AND k.revoked_at IS NULL
        AND (k.expires_at IS NULL OR k.expires_at > clock_timestamp())
    UNION SELECT l.pepper_version FROM app.erasure_ledger AS l WHERE l.pepper_version IS NOT NULL
    UNION SELECT s.pepper_version FROM app.email_suppressions AS s WHERE s.pepper_version IS NOT NULL
    UNION SELECT r.pepper_version FROM app.erasure_requests AS r
      WHERE r.state = 'grace' AND r.pepper_version IS NOT NULL
    UNION SELECT d.pepper_version FROM app.organization_sso_domains AS d WHERE d.pepper_version IS NOT NULL
    UNION SELECT b.pepper_version FROM app.bot_claims AS b
      WHERE b.pepper_version IS NOT NULL AND app.bot_claim_live(b.bot_digest);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.pepper_versions_held() OWNER TO shoutory_definer;

CREATE FUNCTION app.api_keys_revoke_orphaned(p_user uuid, p_ws uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'api_keys_revoke_orphaned', true);
  UPDATE app.api_keys AS k SET revoked_at = clock_timestamp()
    WHERE k.created_by_actor_ref = p_user AND k.revoked_at IS NULL
      AND EXISTS (SELECT 1 FROM app.api_key_workspaces AS x WHERE x.api_key_id = k.id AND x.workspace_id = p_ws)
      AND NOT EXISTS (SELECT 1 FROM app.api_key_workspaces AS kw
        CROSS JOIN LATERAL app.user_access(p_user, kw.workspace_id) AS ua WHERE kw.api_key_id = k.id);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.api_keys_revoke_orphaned(p_user uuid, p_ws uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.api_keys_revoke_all(p_user uuid, p_org uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'api_keys_revoke_all', true);
  UPDATE app.api_keys AS k SET revoked_at = clock_timestamp()
    WHERE k.created_by_actor_ref = p_user AND k.revoked_at IS NULL
      AND (p_org IS NULL OR k.organization_id = p_org);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.api_keys_revoke_all(p_user uuid, p_org uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.oauth_grant_access(grant_id uuid, ws uuid DEFAULT NULL) RETURNS TABLE(workspace_id uuid, organization_id uuid, role_key text, role_name text, permissions text[], workspace_state text)
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  SELECT a.workspace_id, a.organization_id, a.role_key, a.role_name, a.permissions, a.workspace_state
    FROM app.oauth_workspace_grants AS g
    CROSS JOIN LATERAL app.user_access(g.user_id, g.workspace_id) AS a
    WHERE g.id = grant_id AND (ws IS NULL OR g.workspace_id = ws) AND g.revoked_at IS NULL
      AND a.workspace_state = 'active'
$$;

ALTER FUNCTION app.oauth_grant_access(grant_id uuid, ws uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.oauth_grant_rank(ws uuid, grant_id uuid) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  have integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'api_rank', true);
  SELECT count(*)::integer INTO have FROM app.oauth_grant_access(oauth_grant_rank.grant_id, oauth_grant_rank.ws);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN have;
END
$$;

ALTER FUNCTION app.oauth_grant_rank(ws uuid, grant_id uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.oauth_grant_tier(ws uuid, grant_id uuid) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  have integer := 0;
BEGIN
  PERFORM set_config('app.job_purpose', 'api_rank', true);
  IF EXISTS (SELECT 1 FROM app.oauth_grant_access(oauth_grant_tier.grant_id, oauth_grant_tier.ws)) THEN
    SELECT app.tenancy_rank(oauth_grant_tier.ws, g.user_id) INTO have
      FROM app.oauth_workspace_grants AS g WHERE g.id = oauth_grant_tier.grant_id;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN coalesce(have, 0);
END
$$;

ALTER FUNCTION app.oauth_grant_tier(ws uuid, grant_id uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.oauth_tokens_end(p_client text, p_user uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'oauth_tokens_end', true);
  IF NOT EXISTS (SELECT 1 FROM app.oauth_workspace_grants AS g
      WHERE g.client_id = p_client AND g.user_id = p_user AND g.revoked_at IS NULL) THEN
    -- The rows go, not only marked: a program that replays a revoked refresh token is taken for a thief, and the
    -- library would then end every token of the person for that client, a newer login's among them.
    DELETE FROM auth.oauth_access_token AS t WHERE t.client_id = p_client AND t.user_id = p_user;
    DELETE FROM auth.oauth_refresh_token AS t WHERE t.client_id = p_client AND t.user_id = p_user;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.oauth_tokens_end(p_client text, p_user uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.grant_workspace_consent(p_client_id text, p_workspace_ids uuid[], p_scopes text[], p_request_id text DEFAULT NULL::text, p_ip_hmac bytea DEFAULT NULL::bytea) RETURNS uuid[]
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  ws uuid;
  made uuid;
  ids uuid[] := ARRAY[]::uuid[];
  wss uuid[] := ARRAY[]::uuid[];
  barred text;
  n integer;
BEGIN
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'grant_workspace_consent: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'grant_workspace_consent', true);
  IF p_workspace_ids IS NULL OR cardinality(p_workspace_ids) NOT BETWEEN 1 AND 50
     OR cardinality(p_workspace_ids) <> (SELECT count(DISTINCT x) FROM unnest(p_workspace_ids) AS x)
     OR p_scopes IS NULL OR cardinality(p_scopes) < 1 THEN
    RAISE EXCEPTION 'grant_workspace_consent: the request is not valid' USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM auth.oauth_client AS c
      WHERE c.client_id = p_client_id AND c.disabled IS NOT TRUE AND p_scopes <@ coalesce(c.scopes, ARRAY[]::text[])) THEN
    RAISE EXCEPTION 'grant_workspace_consent: the client or its scopes are not known' USING ERRCODE = '42501';
  END IF;
  -- Deleting posts goes to an Owner or an Admin alone, as for a key. Every workspace that bars it is named at once; one
  -- the caller cannot enter is not named, and the loop below refuses it.
  IF 'posts:delete' = ANY (p_scopes) THEN
    SELECT string_agg(x::text, ',' ORDER BY x) INTO barred FROM unnest(p_workspace_ids) AS x
      WHERE EXISTS (SELECT 1 FROM app.user_access(caller, x) AS a
        WHERE a.workspace_state = 'active' AND NOT (app.admin_codes() <@ a.permissions));
    IF barred IS NOT NULL THEN
      RAISE EXCEPTION 'grant_workspace_consent: delete_needs_admin' USING ERRCODE = 'SH403', DETAIL = barred;
    END IF;
  END IF;
  -- With no grant left, a token row still here (one rotated while the last grant was revoked) would be revived below.
  PERFORM app.oauth_tokens_end(p_client_id, caller);
  FOR ws IN SELECT x FROM unnest(p_workspace_ids) AS x ORDER BY x LOOP
    IF NOT EXISTS (SELECT 1 FROM app.user_access(caller, ws) AS a WHERE a.workspace_state = 'active') THEN
      RAISE EXCEPTION 'grant_workspace_consent: refused' USING ERRCODE = '42501';
    END IF;
    IF 'approvals:decide' = ANY (p_scopes) AND NOT app.has_permission(ws, caller, 'approval.decide') THEN
      RAISE EXCEPTION 'grant_workspace_consent: refused' USING ERRCODE = '42501';
    END IF;
    INSERT INTO app.oauth_workspace_grants (client_id, user_id, workspace_id, scopes)
      VALUES (p_client_id, caller, ws, p_scopes)
      ON CONFLICT (workspace_id, client_id, user_id) WHERE revoked_at IS NULL
      DO UPDATE SET scopes = EXCLUDED.scopes, added_scopes = '{}', granted_at = clock_timestamp()
      RETURNING id INTO made;
    PERFORM app.create_default_agent_policy(ws, NULL, made, 'bounded');
    INSERT INTO app.agent_people (workspace_id, agent_id, user_id) VALUES (ws, made, caller)
      ON CONFLICT ON CONSTRAINT agent_people_pkey DO NOTHING;
    ids := ids || made;
    wss := wss || ws;
  END LOOP;
  FOR n IN 1 .. cardinality(ids) LOOP
    PERFORM app.audit_append(wss[n], (SELECT w.organization_id FROM app.workspaces AS w WHERE w.id = wss[n]), 'user',
      caller::text, 'oauth.grant_created', 'oauth_grant', ids[n]::text, p_request_id, p_ip_hmac,
      jsonb_build_object('client_id', p_client_id, 'scopes', to_jsonb(p_scopes)));
  END LOOP;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN ids;
END
$$;

ALTER FUNCTION app.grant_workspace_consent(p_client_id text, p_workspace_ids uuid[], p_scopes text[], p_request_id text, p_ip_hmac bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.revoke_oauth_grant(p_grant uuid, p_request_id text DEFAULT NULL::text, p_ip_hmac bytea DEFAULT NULL::bytea) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  g record;
BEGIN
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'revoke_oauth_grant: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'revoke_oauth_grant', true);
  SELECT x.client_id, x.user_id, x.workspace_id INTO g
    FROM app.oauth_workspace_grants AS x WHERE x.id = p_grant AND x.revoked_at IS NULL FOR UPDATE;
  IF NOT FOUND OR (g.user_id <> caller AND NOT EXISTS (SELECT 1 FROM app.user_access(caller, g.workspace_id) AS a
      WHERE 'developers.manage' = ANY (a.permissions))) THEN
    RAISE EXCEPTION 'revoke_oauth_grant: refused' USING ERRCODE = '42501';
  END IF;
  UPDATE app.oauth_workspace_grants AS x SET revoked_at = clock_timestamp() WHERE x.id = p_grant;
  PERFORM app.agent_close_open_requests(ARRAY[g.workspace_id], NULL);
  PERFORM app.audit_append(g.workspace_id, (SELECT w.organization_id FROM app.workspaces AS w WHERE w.id = g.workspace_id),
    'user', caller::text, 'oauth.grant_revoked', 'oauth_grant', p_grant::text, p_request_id, p_ip_hmac,
    jsonb_build_object('client_id', g.client_id));
  PERFORM app.oauth_tokens_end(g.client_id, g.user_id);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.revoke_oauth_grant(p_grant uuid, p_request_id text, p_ip_hmac bytea) OWNER TO shoutory_definer;

-- What a connected app may do in one workspace, changed by the person, or lowered by a holder of developers.manage,
-- and never past what the grant's holder may do. Only the person adds: the app acts with their powers. A scope ticked here and not on the app's own consent is kept in `added_scopes`, which
-- the readers of a token honour. `p_previous` is the set the person saw; offline_access stays as the grant had it.
CREATE FUNCTION app.oauth_grant_scopes_set(p_grant uuid, p_scopes text[], p_previous text[], p_request_id text DEFAULT NULL::text, p_ip_hmac bytea DEFAULT NULL::bytea) RETURNS text[]
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  g record;
  wanted text[];
  ticked text[];
BEGIN
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'oauth_grant_scopes_set: refused' USING ERRCODE = '42501';
  END IF;
  IF p_scopes IS NULL OR p_previous IS NULL OR cardinality(array_remove(p_scopes, 'offline_access')) < 1 THEN
    RAISE EXCEPTION 'oauth_grant_scopes_set: the request is not valid' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'oauth_grant_scopes_set', true);
  SELECT x.client_id, x.user_id, x.workspace_id, x.scopes, x.added_scopes INTO g
    FROM app.oauth_workspace_grants AS x WHERE x.id = p_grant AND x.revoked_at IS NULL FOR UPDATE;
  IF NOT FOUND OR (g.user_id <> caller AND NOT EXISTS (SELECT 1 FROM app.user_access(caller, g.workspace_id) AS a
      WHERE 'developers.manage' = ANY (a.permissions))) THEN
    RAISE EXCEPTION 'oauth_grant_scopes_set: refused' USING ERRCODE = '42501';
  END IF;
  -- A grant is read without what only a key holds, so the caller's picture of it never names that.
  g.scopes := array_remove(g.scopes, 'webhooks:manage');
  wanted := ARRAY(SELECT DISTINCT s FROM unnest(p_scopes) AS s WHERE s <> 'offline_access' ORDER BY s)
    || ARRAY(SELECT s FROM unnest(g.scopes) AS s WHERE s = 'offline_access');
  -- Asking for what is already stored changes nothing, so a caller whose answer was lost may ask again.
  IF wanted <@ g.scopes AND g.scopes <@ wanted THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN wanted;
  END IF;
  IF NOT (p_previous <@ g.scopes AND g.scopes <@ p_previous) THEN
    RAISE EXCEPTION 'oauth_grant_scopes_set: version_changed' USING ERRCODE = 'SH409';
  END IF;
  ticked := ARRAY(SELECT s FROM unnest(wanted) AS s WHERE s <> ALL (g.scopes));
  IF cardinality(ticked) > 0 AND g.user_id <> caller THEN
    RAISE EXCEPTION 'oauth_grant_scopes_set: raise_needs_holder' USING ERRCODE = 'SH403';
  END IF;
  IF cardinality(ticked) > 0 AND NOT EXISTS (SELECT 1 FROM app.user_access(g.user_id, g.workspace_id) AS a
      WHERE a.workspace_state = 'active') THEN
    RAISE EXCEPTION 'oauth_grant_scopes_set: workspace_archived' USING ERRCODE = 'SH403';
  END IF;
  IF 'approvals:decide' = ANY (ticked) AND NOT app.has_permission(g.workspace_id, g.user_id, 'approval.decide') THEN
    RAISE EXCEPTION 'oauth_grant_scopes_set: decide_needs_approver' USING ERRCODE = 'SH403';
  END IF;
  IF 'posts:delete' = ANY (ticked) AND NOT (app.admin_codes() <@ app.member_permissions(g.workspace_id, g.user_id)) THEN
    RAISE EXCEPTION 'oauth_grant_scopes_set: delete_needs_admin' USING ERRCODE = 'SH403';
  END IF;
  UPDATE app.oauth_workspace_grants AS x SET scopes = wanted,
      added_scopes = ARRAY(SELECT s FROM unnest(wanted) AS s WHERE s = ANY (g.added_scopes) OR s = ANY (ticked))
    WHERE x.id = p_grant;
  PERFORM app.audit_append(g.workspace_id, (SELECT w.organization_id FROM app.workspaces AS w WHERE w.id = g.workspace_id),
    'user', caller::text, 'oauth.grant_scopes_changed', 'oauth_grant', p_grant::text, p_request_id, p_ip_hmac,
    jsonb_build_object('client_id', g.client_id, 'from', to_jsonb(g.scopes), 'to', to_jsonb(wanted)));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN wanted;
END
$$;

ALTER FUNCTION app.oauth_grant_scopes_set(p_grant uuid, p_scopes text[], p_previous text[], p_request_id text, p_ip_hmac bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.revoke_oauth_client_grants(p_client_id text, p_request_id text DEFAULT NULL::text, p_ip_hmac bytea DEFAULT NULL::bytea) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  ended integer;
  gone record;
  ids uuid[] := ARRAY[]::uuid[];
  wss uuid[] := ARRAY[]::uuid[];
  n integer;
BEGIN
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'revoke_oauth_client_grants: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'revoke_oauth_client_grants', true);
  ended := 0;
  FOR gone IN
    SELECT x.id, x.workspace_id FROM app.oauth_workspace_grants AS x
      WHERE x.client_id = p_client_id AND x.user_id = caller AND x.revoked_at IS NULL
      ORDER BY x.workspace_id FOR UPDATE
  LOOP
    UPDATE app.oauth_workspace_grants AS x SET revoked_at = clock_timestamp() WHERE x.id = gone.id;
    ended := ended + 1;
    ids := ids || gone.id;
    wss := wss || gone.workspace_id;
  END LOOP;
  PERFORM app.agent_close_open_requests(wss, NULL);
  FOR n IN 1 .. ended LOOP
    PERFORM app.audit_append(wss[n], (SELECT w.organization_id FROM app.workspaces AS w WHERE w.id = wss[n]), 'user',
      caller::text, 'oauth.grant_revoked', 'oauth_grant', ids[n]::text, p_request_id, p_ip_hmac,
      jsonb_build_object('client_id', p_client_id));
  END LOOP;
  PERFORM app.oauth_tokens_end(p_client_id, caller);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN ended;
END
$$;

ALTER FUNCTION app.revoke_oauth_client_grants(p_client_id text, p_request_id text, p_ip_hmac bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.revoke_member_oauth_grants(p_user uuid, p_ws uuid, p_org uuid) RETURNS TABLE(grant_id uuid, client_id text, workspace_id uuid)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  gone record;
  clients text[] := ARRAY[]::text[];
  one text;
BEGIN
  PERFORM set_config('app.job_purpose', 'revoke_member_oauth_grants', true);
  FOR gone IN
    UPDATE app.oauth_workspace_grants AS x SET revoked_at = clock_timestamp()
      WHERE x.user_id = p_user AND x.revoked_at IS NULL AND (p_ws IS NULL OR x.workspace_id = p_ws)
        AND (p_org IS NULL OR x.workspace_id IN (SELECT w.id FROM app.workspaces AS w WHERE w.organization_id = p_org))
      RETURNING x.id, x.client_id, x.workspace_id
  LOOP
    clients := clients || gone.client_id;
    grant_id := gone.id;
    client_id := gone.client_id;
    workspace_id := gone.workspace_id;
    RETURN NEXT;
  END LOOP;
  FOR one IN SELECT DISTINCT c FROM unnest(clients) AS c LOOP
    PERFORM app.oauth_tokens_end(one, p_user);
  END LOOP;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.revoke_member_oauth_grants(p_user uuid, p_ws uuid, p_org uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.oauth_access(token_hash text, ws uuid) RETURNS TABLE(outcome text, client_id text, user_id uuid, grant_id uuid, scopes text[], resources text[], confirmed boolean)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  t record;
  g record;
BEGIN
  PERFORM set_config('app.job_purpose', 'oauth_access', true);
  SELECT a.client_id AS cid, a.user_id AS uid, a.scopes AS asked, a.resources AS aud INTO t
    FROM auth.oauth_access_token AS a
    JOIN auth.oauth_client AS c ON c.client_id = a.client_id
    WHERE a.token = oauth_access.token_hash AND a.revoked IS NULL
      AND a.expires_at IS NOT NULL AND a.expires_at > clock_timestamp()
      AND a.user_id IS NOT NULL AND c.disabled IS NOT TRUE;
  IF NOT FOUND OR app.user_suspended(t.uid) THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN;
  END IF;
  SELECT x.id AS gid, x.scopes AS allowed, x.added_scopes AS added INTO g
    FROM app.oauth_workspace_grants AS x
    WHERE x.client_id = t.cid AND x.user_id = t.uid AND x.workspace_id = oauth_access.ws AND x.revoked_at IS NULL;
  client_id := t.cid;
  user_id := t.uid;
  SELECT u.email_verified INTO confirmed FROM auth."user" AS u WHERE u.id = t.uid;
  grant_id := g.gid;
  resources := t.aud;
  scopes := CASE WHEN g.gid IS NULL THEN ARRAY[]::text[]
    ELSE app.live_scopes(ARRAY(SELECT s FROM unnest(t.asked) AS s WHERE s = ANY (g.allowed))
      || ARRAY(SELECT s FROM unnest(g.added) AS s WHERE s <> ALL (t.asked)), oauth_access.ws, t.uid)
    END;
  outcome := CASE WHEN g.gid IS NULL THEN 'no_grant'
    WHEN NOT EXISTS (SELECT 1 FROM app.user_access(t.uid, oauth_access.ws)) THEN 'member_gone'
    ELSE 'ok' END;
  IF outcome = 'ok' THEN
    UPDATE app.oauth_workspace_grants AS x SET last_used_at = clock_timestamp()
      WHERE x.id = g.gid AND (x.last_used_at IS NULL OR x.last_used_at < clock_timestamp() - interval '1 minute');
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN NEXT;
END
$$;

ALTER FUNCTION app.oauth_access(token_hash text, ws uuid) OWNER TO shoutory_definer;

-- When a connected app last called a workspace, for a call that names it without going through `oauth_access`. Written
-- at most once a minute, and only for the grant of a live token.
CREATE FUNCTION app.oauth_grant_used(token_hash text, ws uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'oauth_grant_used', true);
  UPDATE app.oauth_workspace_grants AS x SET last_used_at = clock_timestamp()
    FROM auth.oauth_access_token AS a
    WHERE a.token = oauth_grant_used.token_hash AND a.revoked IS NULL AND a.expires_at > clock_timestamp()
      AND x.client_id = a.client_id AND x.user_id = a.user_id AND x.workspace_id = oauth_grant_used.ws
      AND x.revoked_at IS NULL
      AND (x.last_used_at IS NULL OR x.last_used_at < clock_timestamp() - interval '1 minute');
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.oauth_grant_used(token_hash text, ws uuid) OWNER TO shoutory_definer;

-- What an upload link is for, read by the signed-in person behind the key or app that made it, without spending it.
-- The key or grant and the person's membership must still be live, as for the upload itself; otherwise no row.
CREATE FUNCTION app.media_upload_link_read(link_hmac bytea) RETURNS TABLE(state text, file_name text, mime text, declared_size bigint, expires_at timestamp with time zone)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
BEGIN
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'media_upload_link_read: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'media_upload_link_read', true);
  RETURN QUERY
    SELECT CASE WHEN l.consumed_at IS NOT NULL OR a.state <> 'pending_upload' THEN 'used'
          WHEN l.expires_at <= clock_timestamp() THEN 'expired' ELSE 'ready' END,
        a.file_name, a.mime, u.declared_size, l.expires_at
      FROM app.media_upload_links AS l
      JOIN app.media_assets AS a ON a.workspace_id = l.workspace_id AND a.id = l.media_id
      LEFT JOIN app.media_uploads AS u ON u.workspace_id = l.workspace_id AND u.media_id = l.media_id
      WHERE l.token_hmac = media_upload_link_read.link_hmac
        AND CASE l.caller_kind
          WHEN 'api_key' THEN EXISTS (SELECT 1 FROM app.api_keys AS k
              CROSS JOIN LATERAL app.api_key_access(k.id, l.workspace_id) AS x
              WHERE k.id = l.caller_id AND k.created_by_actor_ref = caller AND 'library.edit' = ANY (x.permissions))
          ELSE EXISTS (SELECT 1 FROM app.oauth_workspace_grants AS g
              CROSS JOIN LATERAL app.oauth_grant_access(g.id, l.workspace_id) AS x
              WHERE g.id = l.caller_id AND g.user_id = caller AND 'library.edit' = ANY (x.permissions))
        END;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.media_upload_link_read(link_hmac bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.oauth_token_live(token_hash text) RETURNS TABLE(client_id text, user_id uuid, scopes text[], resources text[], confirmed boolean)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'oauth_token_live', true);
  RETURN QUERY
    SELECT a.client_id, a.user_id, a.scopes, a.resources, u.email_verified
      FROM auth.oauth_access_token AS a
      JOIN auth.oauth_client AS c ON c.client_id = a.client_id
      JOIN auth."user" AS u ON u.id = a.user_id
      WHERE a.token = oauth_token_live.token_hash AND a.revoked IS NULL
        AND a.expires_at IS NOT NULL AND a.expires_at > clock_timestamp()
        AND a.user_id IS NOT NULL AND c.disabled IS NOT TRUE AND NOT app.user_suspended(a.user_id);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.oauth_token_live(token_hash text) OWNER TO shoutory_definer;

CREATE FUNCTION app.oauth_grant_workspaces(token_hash text) RETURNS TABLE(workspace_id uuid, grant_id uuid, scopes text[], workspace_name text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'oauth_grant_workspaces', true);
  RETURN QUERY
    SELECT g.workspace_id, g.id,
        app.live_scopes(ARRAY(SELECT s FROM unnest(t.scopes) AS s WHERE s = ANY (g.scopes))
          || ARRAY(SELECT s FROM unnest(g.added_scopes) AS s WHERE s <> ALL (t.scopes)), g.workspace_id, g.user_id),
        w.name
      FROM auth.oauth_access_token AS t
      JOIN auth.oauth_client AS c ON c.client_id = t.client_id
      JOIN app.oauth_workspace_grants AS g ON g.client_id = t.client_id AND g.user_id = t.user_id
      JOIN app.workspaces AS w ON w.id = g.workspace_id
      WHERE t.token = oauth_grant_workspaces.token_hash AND t.revoked IS NULL
        AND t.expires_at IS NOT NULL AND t.expires_at > clock_timestamp()
        AND t.user_id IS NOT NULL AND c.disabled IS NOT TRUE AND NOT app.user_suspended(t.user_id)
        AND g.revoked_at IS NULL
        AND EXISTS (SELECT 1 FROM app.oauth_grant_access(g.id, g.workspace_id))
      ORDER BY g.workspace_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.oauth_grant_workspaces(token_hash text) OWNER TO shoutory_definer;

-- The caller's own live grants of one client: what a new login of that client will reach as well.
CREATE FUNCTION app.oauth_client_reach(p_client_id text) RETURNS TABLE(workspace_id uuid, name text, mode text, daily_post_cap integer)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
BEGIN
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'oauth_client_reach: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'oauth_client_reach', true);
  RETURN QUERY
    SELECT g.workspace_id, w.name, p.mode, p.daily_post_cap
      FROM app.oauth_workspace_grants AS g
      JOIN app.workspaces AS w ON w.id = g.workspace_id
      JOIN app.agent_policies AS p ON p.oauth_grant_id = g.id
      WHERE g.client_id = p_client_id AND g.user_id = caller AND g.revoked_at IS NULL
        AND EXISTS (SELECT 1 FROM app.oauth_grant_access(g.id, g.workspace_id))
      ORDER BY w.name, g.workspace_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.oauth_client_reach(p_client_id text) OWNER TO shoutory_definer;

CREATE FUNCTION app.oauth_client_display(p_client_id text) RETURNS TABLE(name text, uri text, icon text, verified boolean, registration_kind text, first_redirect text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
BEGIN
  IF app.principal_id() IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'oauth_client_display: refused' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT c.name, c.uri, c.icon, c.registration_kind = 'manual', c.registration_kind, c.redirect_uris[1]
      FROM auth.oauth_client AS c
      WHERE c.client_id = p_client_id AND c.disabled IS NOT TRUE;
END
$$;

ALTER FUNCTION app.oauth_client_display(p_client_id text) OWNER TO shoutory_definer;

CREATE FUNCTION app.connected_apps_list(p_scope text, lim integer, after text) RETURNS TABLE(grant_id uuid, client_id text, client_name text, client_uri text, verified boolean, workspace_id uuid, workspace_name text, user_id uuid, user_name text, scopes text[], granted_at timestamp with time zone, last_used_at timestamp with time zone, registration_kind text, first_redirect text, delete_not_live boolean)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
BEGIN
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'connected_apps_list: refused' USING ERRCODE = '42501';
  END IF;
  IF p_scope NOT IN ('mine', 'workspace') OR lim IS NULL OR lim NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'connected_apps_list: the request is not valid' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'connected_apps_list', true);
  RETURN QUERY
    WITH visible AS (
      SELECT g.id, g.client_id AS cid, g.workspace_id AS wid, g.user_id AS uid, g.scopes AS sc, g.granted_at AS at,
          g.last_used_at AS used
        FROM app.oauth_workspace_grants AS g
        WHERE g.revoked_at IS NULL
          AND CASE WHEN p_scope = 'mine' THEN g.user_id = caller
            ELSE g.user_id <> caller AND 'developers.manage' = ANY (app.member_permissions(g.workspace_id, caller)) END
    ), page AS (
      SELECT DISTINCT v.cid FROM visible AS v
        WHERE connected_apps_list.after IS NULL OR v.cid > connected_apps_list.after
        ORDER BY v.cid LIMIT connected_apps_list.lim
    )
    SELECT v.id, v.cid, c.name, c.uri, c.registration_kind = 'manual', v.wid, w.name, v.uid, u.name, v.sc, v.at, v.used, c.registration_kind, c.redirect_uris[1],
        'posts:delete' = ANY (v.sc) AND 'posts:delete' <> ALL (app.live_scopes(v.sc, v.wid, v.uid))
      FROM visible AS v
      JOIN page AS p ON p.cid = v.cid
      JOIN auth.oauth_client AS c ON c.client_id = v.cid
      JOIN app.workspaces AS w ON w.id = v.wid
      LEFT JOIN auth."user" AS u ON u.id = v.uid
      ORDER BY v.cid, v.id DESC;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.connected_apps_list(p_scope text, lim integer, after text) OWNER TO shoutory_definer;

-- The keyed calls of one workspace, newest first, with who made each. The caller needs developers.manage, as a member,
-- or as the person behind a key or an app. A call of a session is not listed.
CREATE FUNCTION app.request_log_list(p_ws uuid, p_principal uuid, p_status text, lim integer, before_at timestamptz, before_id uuid)
    RETURNS TABLE(id uuid, at timestamp with time zone, position_at text, request_id text, method text, route text, status integer, duration_ms integer, tool text, principal_kind text, principal_id uuid, principal_name text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  kind constant text := app.principal_kind();
  who constant uuid := app.principal_id();
  ok boolean := false;
BEGIN
  IF lim IS NULL OR lim NOT BETWEEN 1 AND 100 OR (p_status IS NOT NULL AND p_status NOT IN ('success', '4xx', '5xx')) THEN
    RAISE EXCEPTION 'request_log_list: the request is not valid' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'request_log_list', true);
  IF p_ws IS NOT NULL AND p_ws = ANY (app.ws_ids()) AND who IS NOT NULL THEN
    IF kind = 'user' THEN
      ok := 'developers.manage' = ANY (app.member_permissions(p_ws, who));
    ELSIF kind = 'service' AND app.service_kind() = 'api_key' THEN
      ok := EXISTS (SELECT 1 FROM app.api_key_access(who, p_ws) AS a WHERE 'developers.manage' = ANY (a.permissions));
    ELSIF kind = 'service' AND app.service_kind() = 'oauth_client' THEN
      ok := EXISTS (SELECT 1 FROM app.oauth_grant_access(who, p_ws) AS a WHERE 'developers.manage' = ANY (a.permissions));
    END IF;
  END IF;
  IF NOT ok THEN
    RAISE EXCEPTION 'request_log_list: refused' USING ERRCODE = '42501';
  END IF;
  -- A statement for each choice of caller, and a cursor that is always a bound: a kept plan then walks the index.
  IF p_principal IS NULL THEN
    RETURN QUERY
      SELECT l.id, l.at, l.at::text, l.request_id, l.method, l.route, l.status, l.duration_ms, l.tool,
          CASE WHEN k.id IS NOT NULL THEN 'api_key' WHEN g.id IS NOT NULL THEN 'app' ELSE 'removed' END,
          l.principal_id, coalesce(k.name, c.name)
        FROM app.api_request_log AS l
        LEFT JOIN app.api_keys AS k ON k.id = l.principal_id
        LEFT JOIN app.oauth_workspace_grants AS g ON g.id = l.principal_id AND g.workspace_id = l.workspace_id
        LEFT JOIN auth.oauth_client AS c ON c.client_id = g.client_id
        WHERE l.workspace_id = p_ws AND l.principal_kind = 'service'
          AND (p_status IS NULL OR CASE p_status WHEN 'success' THEN l.status < 400
            WHEN '4xx' THEN l.status BETWEEN 400 AND 499 ELSE l.status >= 500 END)
          AND (l.at, l.id) < (coalesce(before_at, 'infinity'), coalesce(before_id, 'ffffffff-ffff-ffff-ffff-ffffffffffff'))
        ORDER BY l.at DESC, l.id DESC
        LIMIT request_log_list.lim;
  ELSE
    RETURN QUERY
      SELECT l.id, l.at, l.at::text, l.request_id, l.method, l.route, l.status, l.duration_ms, l.tool,
          CASE WHEN k.id IS NOT NULL THEN 'api_key' WHEN g.id IS NOT NULL THEN 'app' ELSE 'removed' END,
          l.principal_id, coalesce(k.name, c.name)
        FROM app.api_request_log AS l
        LEFT JOIN app.api_keys AS k ON k.id = l.principal_id
        LEFT JOIN app.oauth_workspace_grants AS g ON g.id = l.principal_id AND g.workspace_id = l.workspace_id
        LEFT JOIN auth.oauth_client AS c ON c.client_id = g.client_id
        WHERE l.workspace_id = p_ws AND l.principal_kind = 'service' AND l.principal_id = p_principal
          AND (p_status IS NULL OR CASE p_status WHEN 'success' THEN l.status < 400
            WHEN '4xx' THEN l.status BETWEEN 400 AND 499 ELSE l.status >= 500 END)
          AND (l.at, l.id) < (coalesce(before_at, 'infinity'), coalesce(before_id, 'ffffffff-ffff-ffff-ffff-ffffffffffff'))
        ORDER BY l.at DESC, l.id DESC
        LIMIT request_log_list.lim;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.request_log_list(p_ws uuid, p_principal uuid, p_status text, lim integer, before_at timestamptz, before_id uuid) OWNER TO shoutory_definer;

-- What happened to one post, newest first and the creation last: when it was created, edited and acted on, by whom,
-- and for a decision what was decided. Nothing else of the audit rows leaves. The caller needs posts.view, as a member,
-- or as the person behind a key or an app. The creation and the newest nineteen other entries are answered; nothing
-- older than the audit retention.
CREATE FUNCTION app.post_activity(p_ws uuid, p_post uuid, p_now timestamptz)
    RETURNS TABLE(at timestamp with time zone, action text, actor_type text, actor_name text, decision text, older_removed boolean, has_more boolean, handed boolean, handed_name text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  kind constant text := app.principal_kind();
  who constant uuid := app.principal_id();
  ok boolean := false;
  cut timestamptz;
BEGIN
  PERFORM set_config('app.job_purpose', 'post_activity', true);
  IF p_ws IS NOT NULL AND p_ws = ANY (app.ws_ids()) AND who IS NOT NULL THEN
    IF kind = 'user' THEN
      ok := 'posts.view' = ANY (app.member_permissions(p_ws, who));
    ELSIF kind = 'service' AND app.service_kind() = 'api_key' THEN
      ok := EXISTS (SELECT 1 FROM app.api_key_access(who, p_ws) AS a WHERE 'posts.view' = ANY (a.permissions));
    ELSIF kind = 'service' AND app.service_kind() = 'oauth_client' THEN
      ok := EXISTS (SELECT 1 FROM app.oauth_grant_access(who, p_ws) AS a WHERE 'posts.view' = ANY (a.permissions));
    END IF;
  END IF;
  IF NOT ok THEN
    RAISE EXCEPTION 'post_activity: refused' USING ERRCODE = '42501';
  END IF;
  cut := app.audit_retention_cutoff(p_ws, p_now)::timestamp AT TIME ZONE 'UTC';
  RETURN QUERY
    WITH post AS (
      SELECT p.id, p.created_at, p.author_kind,
          CASE WHEN p.author_kind = 'service' THEN coalesce(p.origin_principal, p.author_id) ELSE p.author_id END AS author
        FROM app.posts AS p WHERE p.workspace_id = p_ws AND p.id = p_post AND p.deleted_at IS NULL
    ), events (at, action, by_kind, by_ref, decision, handed_by) AS (
      SELECT v.created_at, 'post.edited', NULL::text, v.created_by::text, NULL::text, NULL::text
        FROM app.post_versions AS v JOIN post ON post.id = v.post_id
        WHERE v.workspace_id = p_ws AND v.kind <> 'autosave' AND v.version_no > 1
      UNION ALL
      SELECT l.at, l.action, l.actor_kind, l.actor_ref, NULL::text, NULL::text
        FROM app.audit_logs AS l JOIN post ON l.resource_id = post.id::text
        WHERE l.workspace_id = p_ws AND l.resource_kind = 'post' AND l.action IN ('post.scheduled', 'post.publish_now',
          'post.queued', 'post.unscheduled', 'post.rescheduled', 'post.discarded', 'post.resumed',
          'post.held', 'post.released', 'post.went_out', 'approval.ask_cancelled')
      UNION ALL
      SELECT l.at, l.action, l.actor_kind, l.actor_ref,
          CASE WHEN l.action = 'approval.decided' AND l.metadata ->> 'decision' IN ('approve', 'request_changes', 'reject')
            THEN l.metadata ->> 'decision' END,
          CASE WHEN l.action = 'approval.decided' THEN l.metadata ->> 'handed_by' END
        FROM post
          JOIN app.approval_requests AS r ON r.workspace_id = p_ws AND r.post_id = post.id
          JOIN app.audit_logs AS l ON l.resource_kind = 'approval_request' AND l.resource_id = r.id::text
        WHERE l.workspace_id = p_ws AND l.action IN ('approval.requested',
          'approval.decided', 'approval.undone', 'approval.withdrawn')
      UNION ALL
      SELECT l.at, l.action, l.actor_kind, l.actor_ref,
          -- A resolution's kind goes out in the decision column: what the person chose.
          CASE WHEN l.action = 'operation.resolved' THEN l.metadata ->> 'kind' END, NULL::text
        FROM post
          JOIN app.post_variants AS t ON t.workspace_id = p_ws AND t.post_id = post.id
          JOIN app.operations AS o ON o.workspace_id = p_ws AND o.variant_id = t.id
          JOIN app.audit_logs AS l ON l.resource_kind = 'operation' AND l.resource_id = o.id::text
        WHERE l.workspace_id = p_ws AND l.action IN ('post.edit_requested', 'post.delete_requested',
          'operation.cancelled', 'operation.resolved')
    ), kept AS (
      SELECT e.*, row_number() OVER (ORDER BY e.at DESC) AS place, count(*) OVER () AS total
        FROM events AS e WHERE e.at >= cut
    ), shown AS (
      SELECT post.created_at AS at, 'post.created' AS action, post.author_kind AS by_kind, post.author::text AS by_ref,
          NULL::text AS decision, NULL::text AS handed_by
        FROM post
      UNION ALL
      SELECT k.at, k.action, k.by_kind, k.by_ref, k.decision, k.handed_by FROM kept AS k WHERE k.place <= 19
    )
    SELECT s.at, s.action,
        CASE WHEN s.by_kind = 'portal' THEN 'client' WHEN u.id IS NOT NULL THEN 'member'
          WHEN k.id IS NOT NULL THEN 'api_key' WHEN g.id IS NOT NULL THEN 'app'
          WHEN s.by_kind = 'user' THEN 'member' ELSE 'removed' END,
        nullif(coalesce(pc.display_name, u.name, k.name, c.name), ''), s.decision,
        (SELECT post.created_at < cut FROM post), (SELECT count(*) > 19 FROM kept),
        s.handed_by IS NOT NULL, nullif(h.name, '')
      FROM shown AS s
      CROSS JOIN LATERAL (SELECT CASE WHEN s.by_ref ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        THEN s.by_ref::uuid END AS id) AS by
      LEFT JOIN app.portal_contacts AS pc ON s.by_kind = 'portal' AND pc.workspace_id = p_ws AND pc.id = by.id
      LEFT JOIN auth."user" AS u ON s.by_kind IS DISTINCT FROM 'portal' AND u.id = by.id
      LEFT JOIN app.api_keys AS k ON s.by_kind IS DISTINCT FROM 'portal' AND k.id = by.id
      LEFT JOIN app.oauth_workspace_grants AS g
        ON s.by_kind IS DISTINCT FROM 'portal' AND g.workspace_id = p_ws AND g.id = by.id
      LEFT JOIN auth.oauth_client AS c ON c.client_id = g.client_id
      LEFT JOIN auth."user" AS h ON h.id = s.handed_by::uuid
      ORDER BY s.at DESC, s.action = 'post.created';
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.post_activity(p_ws uuid, p_post uuid, p_now timestamptz) OWNER TO shoutory_definer;

CREATE FUNCTION app.holds_developers_manage(ws uuid) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  held boolean;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'user' THEN
    RETURN false;
  END IF;
  PERFORM set_config('app.job_purpose', 'api_rank', true);
  held := 'developers.manage' = ANY (app.member_permissions(ws, app.principal_id()));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN held;
END
$$;

ALTER FUNCTION app.holds_developers_manage(ws uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.oauth_app_reserve(p_ws uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'oauth_app_reserve', true);
  IF app.principal_id() IS NULL OR app.principal_kind() IS DISTINCT FROM 'user'
     OR NOT ('developers.manage' = ANY (app.member_permissions(p_ws, app.principal_id()))) THEN
    RAISE EXCEPTION 'oauth_app: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM app.tenancy_lock(p_ws);
  -- A workspace on its way out registers nothing: the purge would end it again, or leave it behind.
  IF EXISTS (SELECT 1 FROM app.workspaces AS w JOIN app.organizations AS o ON o.id = w.organization_id
      WHERE w.id = p_ws AND (w.deletion_requested_at IS NOT NULL OR o.deletion_requested_at IS NOT NULL)) THEN
    RAISE EXCEPTION 'oauth_app: workspace_deletion_pending' USING ERRCODE = 'SH409';
  END IF;
  IF (SELECT count(*) FROM auth.oauth_client AS c
      WHERE c.registration_kind = 'k08' AND c.reference_id = p_ws::text) >= 20 THEN
    RAISE EXCEPTION 'oauth_app: oauth_app_cap' USING ERRCODE = '53400';
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.oauth_app_reserve(p_ws uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.oauth_app_claim(p_ws uuid, p_client_id text, p_request_id text, p_ip_hmac bytea) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
BEGIN
  PERFORM set_config('app.job_purpose', 'oauth_app_claim', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user'
     OR NOT ('developers.manage' = ANY (app.member_permissions(p_ws, caller))) THEN
    RAISE EXCEPTION 'oauth_app: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM app.tenancy_lock(p_ws);
  IF EXISTS (SELECT 1 FROM app.workspaces AS w JOIN app.organizations AS o ON o.id = w.organization_id
      WHERE w.id = p_ws AND (w.deletion_requested_at IS NOT NULL OR o.deletion_requested_at IS NOT NULL)) THEN
    RAISE EXCEPTION 'oauth_app: workspace_deletion_pending' USING ERRCODE = 'SH409';
  END IF;
  IF (SELECT count(*) FROM auth.oauth_client AS c
      WHERE c.registration_kind = 'k08' AND c.reference_id = p_ws::text) >= 20 THEN
    RAISE EXCEPTION 'oauth_app: oauth_app_cap' USING ERRCODE = '53400';
  END IF;
  UPDATE auth.oauth_client AS c SET registration_kind = 'k08', reference_id = p_ws::text
    WHERE c.client_id = p_client_id AND c.registration_kind = 'dcr' AND c.reference_id IS NULL
      AND c.created_at > clock_timestamp() - interval '1 minute';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'oauth_app: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM app.audit_append(p_ws, (SELECT w.organization_id FROM app.workspaces AS w WHERE w.id = p_ws), 'user',
    caller::text, 'oauth.client_registered', 'oauth_app', p_client_id, p_request_id, p_ip_hmac,
    jsonb_build_object('kind', 'k08'));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.oauth_app_claim(p_ws uuid, p_client_id text, p_request_id text, p_ip_hmac bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.oauth_app_list(p_ws uuid) RETURNS TABLE(client_id text, name text, redirect_uris text[], application_type text, created_at timestamp with time zone, grants integer)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'oauth_app_list', true);
  IF app.principal_id() IS NULL OR app.principal_kind() IS DISTINCT FROM 'user'
     OR NOT ('developers.manage' = ANY (app.member_permissions(p_ws, app.principal_id()))) THEN
    RAISE EXCEPTION 'oauth_app: refused' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT c.client_id, c.name, c.redirect_uris, c.application_type, c.created_at,
        (SELECT count(*)::integer FROM app.oauth_workspace_grants AS g
          WHERE g.client_id = c.client_id AND g.workspace_id = p_ws AND g.revoked_at IS NULL)
      FROM auth.oauth_client AS c
      WHERE c.registration_kind = 'k08' AND c.reference_id = p_ws::text
      ORDER BY c.created_at, c.client_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.oauth_app_list(p_ws uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.oauth_app_rename(p_client_id text, p_name text, p_request_id text, p_ip_hmac bytea) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  ws uuid;
BEGIN
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'oauth_app: refused' USING ERRCODE = '42501';
  END IF;
  IF p_name IS NULL OR btrim(p_name) = '' OR char_length(p_name) > 100 THEN
    RAISE EXCEPTION 'oauth_app: malformed request' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'oauth_app_rename', true);
  SELECT c.reference_id::uuid INTO ws FROM auth.oauth_client AS c
    WHERE c.client_id = p_client_id AND c.registration_kind = 'k08';
  IF ws IS NULL OR NOT ('developers.manage' = ANY (app.member_permissions(ws, caller))) THEN
    RAISE EXCEPTION 'oauth_app: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM app.tenancy_lock(ws);
  UPDATE auth.oauth_client AS c SET name = btrim(p_name), updated_at = clock_timestamp()
    WHERE c.client_id = p_client_id AND c.registration_kind = 'k08' AND c.reference_id = ws::text;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'oauth_app: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM app.audit_append(ws, (SELECT w.organization_id FROM app.workspaces AS w WHERE w.id = ws), 'user',
    caller::text, 'oauth.client_updated', 'oauth_app', p_client_id, p_request_id, p_ip_hmac, '{}');
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.oauth_app_rename(p_client_id text, p_name text, p_request_id text, p_ip_hmac bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.oauth_app_delete(p_client_id text, p_request_id text, p_ip_hmac bytea) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  ws uuid;
  org uuid;
  gone record;
  revoked jsonb;
BEGIN
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'oauth_app: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'oauth_app_delete', true);
  SELECT c.reference_id::uuid INTO ws FROM auth.oauth_client AS c
    WHERE c.client_id = p_client_id AND c.registration_kind = 'k08';
  IF ws IS NULL OR NOT ('developers.manage' = ANY (app.member_permissions(ws, caller))) THEN
    RAISE EXCEPTION 'oauth_app: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM app.tenancy_lock(ws);
  SELECT w.organization_id INTO org FROM app.workspaces AS w WHERE w.id = ws;
  WITH ended AS (
      UPDATE app.oauth_workspace_grants AS x SET revoked_at = clock_timestamp()
        WHERE x.client_id = p_client_id AND x.revoked_at IS NULL
        RETURNING x.id, x.workspace_id)
    SELECT coalesce(jsonb_agg(jsonb_build_object('id', e.id, 'ws', e.workspace_id) ORDER BY e.id), '[]'::jsonb)
      INTO revoked FROM ended AS e;
  PERFORM app.agent_close_open_requests(
    ARRAY(SELECT DISTINCT (j.item ->> 'ws')::uuid FROM jsonb_array_elements(revoked) AS j (item)), NULL);
  FOR gone IN
    SELECT (j.item ->> 'id')::uuid AS id, (j.item ->> 'ws')::uuid AS workspace_id
      FROM jsonb_array_elements(revoked) AS j (item)
  LOOP
    PERFORM app.audit_append(gone.workspace_id, (SELECT w.organization_id FROM app.workspaces AS w WHERE w.id = gone.workspace_id),
      'user', caller::text, 'oauth.grant_revoked', 'oauth_grant', gone.id::text, p_request_id, p_ip_hmac,
      jsonb_build_object('client_id', p_client_id));
  END LOOP;
  DELETE FROM auth.oauth_client AS c WHERE c.client_id = p_client_id AND c.registration_kind = 'k08';
  PERFORM app.audit_append(ws, org, 'user', caller::text, 'oauth.client_deleted', 'oauth_app', p_client_id,
    p_request_id, p_ip_hmac, '{}');
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.oauth_app_delete(p_client_id text, p_request_id text, p_ip_hmac bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.workspace_channels_expiring(p_ws uuid, p_now timestamp with time zone, p_days integer) RETURNS TABLE(channel_id uuid, access_expires_at timestamp with time zone)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'workspace_channels_expiring', true);
  PERFORM app.media_caller(workspace_channels_expiring.p_ws, 1, false);
  IF workspace_channels_expiring.p_now IS NULL OR workspace_channels_expiring.p_days IS NULL
      OR workspace_channels_expiring.p_days NOT BETWEEN 1 AND 60 THEN
    RAISE EXCEPTION 'workspace_channels_expiring: the window is out of bounds' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
    SELECT k.channel_id, k.access_expires_at
      FROM app.channel_credentials AS k
      JOIN app.channels AS c ON c.workspace_id = k.workspace_id AND c.id = k.channel_id
      WHERE k.workspace_id = workspace_channels_expiring.p_ws
        AND k.kind = 'channel_token' AND k.state = 'active'
        AND k.refresh_token_digest IS NULL AND c.connection_state = 'connected'
        AND k.access_expires_at > workspace_channels_expiring.p_now
        AND k.access_expires_at <= workspace_channels_expiring.p_now
          + make_interval(days => workspace_channels_expiring.p_days)
      ORDER BY k.access_expires_at, k.channel_id
      LIMIT 51;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.workspace_channels_expiring(p_ws uuid, p_now timestamp with time zone, p_days integer) OWNER TO shoutory_definer;

CREATE FUNCTION app.workspace_notes_save(p_ws uuid, p_text text, p_expected integer) RETURNS TABLE(body text, version integer)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  saved record;
  current_version integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'workspace_notes_save', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user'
      OR NOT app.has_permission(workspace_notes_save.p_ws, caller, 'settings.manage') THEN
    RAISE EXCEPTION 'workspace_notes_save: refused' USING ERRCODE = '42501';
  END IF;
  IF workspace_notes_save.p_text IS NULL OR char_length(workspace_notes_save.p_text) > 2000
      OR workspace_notes_save.p_expected IS NULL THEN
    RAISE EXCEPTION 'workspace_notes_save: the text or the version is out of bounds' USING ERRCODE = '22023';
  END IF;
  UPDATE app.workspace_notes AS n SET body = workspace_notes_save.p_text, version = n.version + 1,
      updated_at = clock_timestamp()
    WHERE n.workspace_id = workspace_notes_save.p_ws AND n.version = workspace_notes_save.p_expected
    RETURNING n.body, n.version INTO saved;
  IF NOT FOUND THEN
    SELECT n.version INTO current_version FROM app.workspace_notes AS n
      WHERE n.workspace_id = workspace_notes_save.p_ws;
    IF workspace_notes_save.p_expected <> 1 OR current_version IS NOT NULL THEN
      RAISE EXCEPTION 'workspace_notes_save: version_changed' USING ERRCODE = 'SH409',
        DETAIL = 'current_version ' || coalesce(current_version, 1);
    END IF;
    INSERT INTO app.workspace_notes AS n (workspace_id, body, version)
      VALUES (workspace_notes_save.p_ws, workspace_notes_save.p_text, 2)
      ON CONFLICT DO NOTHING
      RETURNING n.body, n.version INTO saved;
    IF NOT FOUND THEN
      SELECT n.version INTO current_version FROM app.workspace_notes AS n
        WHERE n.workspace_id = workspace_notes_save.p_ws;
      RAISE EXCEPTION 'workspace_notes_save: version_changed' USING ERRCODE = 'SH409',
        DETAIL = 'current_version ' || coalesce(current_version, 1);
    END IF;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN QUERY SELECT saved.body, saved.version;
END
$$;

ALTER FUNCTION app.workspace_notes_save(p_ws uuid, p_text text, p_expected integer) OWNER TO shoutory_definer;

RESET ROLE;

CREATE TABLE app.api_keys (
    id uuid DEFAULT uuidv7() NOT NULL,
    organization_id uuid NOT NULL,
    public_id text NOT NULL,
    secret_hmac bytea NOT NULL,
    pepper_version text DEFAULT nullif(current_setting('app.pepper_version', true), '')
      CONSTRAINT api_keys_pepper_version_check CHECK (pepper_version ~ '^[0-9a-f]{8}$'),
    name text NOT NULL,
    scopes text[] NOT NULL,
    expires_at timestamp with time zone,
    never_expires_reason text,
    last_used_at timestamp with time zone,
    revoked_at timestamp with time zone,
    created_by_actor_ref uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT api_keys_name_check CHECK (((char_length(name) >= 1) AND (char_length(name) <= 100))),
    CONSTRAINT api_keys_never_expires_reason_check CHECK (((never_expires_reason IS NULL) OR ((char_length(never_expires_reason) >= 1) AND (char_length(never_expires_reason) <= 500)))),
    CONSTRAINT api_keys_public_id_check CHECK ((public_id ~ '^[A-Z0-9]{16}$'::text)),
    CONSTRAINT api_keys_secret_hmac_check CHECK ((octet_length(secret_hmac) = 32)),
    CONSTRAINT api_keys_scopes_catalog CHECK (((cardinality(scopes) >= 1) AND (scopes <@ ARRAY['posts:read'::text, 'posts:create'::text, 'posts:schedule'::text, 'posts:delete'::text, 'drafts:create'::text, 'channels:read'::text, 'channels:manage'::text, 'webhooks:manage'::text, 'requests:read'::text, 'inbox:read'::text, 'inbox:read_dm'::text, 'analytics:read'::text, 'media:read'::text, 'approvals:decide'::text]))),
    CONSTRAINT api_keys_expiry_or_reason CHECK (((expires_at IS NOT NULL) OR (never_expires_reason IS NOT NULL)))
);

ALTER TABLE ONLY app.api_keys FORCE ROW LEVEL SECURITY;

ALTER TABLE app.api_keys OWNER TO shoutory_owner;

CREATE TABLE app.api_key_workspaces (
    api_key_id uuid NOT NULL,
    organization_id uuid NOT NULL,
    workspace_id uuid NOT NULL
);

ALTER TABLE ONLY app.api_key_workspaces FORCE ROW LEVEL SECURITY;

ALTER TABLE app.api_key_workspaces OWNER TO shoutory_owner;

CREATE TABLE app.oauth_workspace_grants (
    id uuid DEFAULT uuidv7() NOT NULL,
    client_id text NOT NULL,
    user_id uuid NOT NULL,
    workspace_id uuid NOT NULL,
    scopes text[] NOT NULL,
    granted_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    revoked_at timestamp with time zone,
    last_used_at timestamp with time zone,
    added_scopes text[] DEFAULT '{}'::text[] NOT NULL,
    CONSTRAINT oauth_workspace_grants_added_within CHECK ((added_scopes <@ scopes)),
    CONSTRAINT oauth_workspace_grants_scopes_catalog CHECK (((cardinality(scopes) >= 1) AND (scopes <@ ARRAY['posts:read'::text, 'posts:create'::text, 'posts:schedule'::text, 'posts:delete'::text, 'drafts:create'::text, 'channels:read'::text, 'channels:manage'::text, 'webhooks:manage'::text, 'requests:read'::text, 'inbox:read'::text, 'inbox:read_dm'::text, 'analytics:read'::text, 'media:read'::text, 'approvals:decide'::text, 'offline_access'::text])))
);

ALTER TABLE ONLY app.oauth_workspace_grants FORCE ROW LEVEL SECURITY;

ALTER TABLE app.oauth_workspace_grants OWNER TO shoutory_owner;

CREATE TABLE app.agent_policies (
    id uuid DEFAULT uuidv7() NOT NULL,
    workspace_id uuid NOT NULL,
    api_key_id uuid,
    oauth_grant_id uuid,
    mode text NOT NULL,
    daily_post_cap integer NOT NULL,
    allowed_kinds text[] NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT agent_policies_allowed_kinds_check CHECK ((allowed_kinds <@ ARRAY['create_draft'::text, 'schedule'::text, 'publish_now'::text, 'delete'::text])),
    CONSTRAINT agent_policies_daily_post_cap_check CHECK (((daily_post_cap >= 0) AND (daily_post_cap <= 1000))),
    CONSTRAINT agent_policies_mode_check CHECK ((mode = ANY (ARRAY['supervised'::text, 'bounded'::text]))),
    CONSTRAINT agent_policies_one_principal_check CHECK (((api_key_id IS NULL) <> (oauth_grant_id IS NULL))),
    CONSTRAINT agent_policies_version_check CHECK ((version > 0))
);

ALTER TABLE ONLY app.agent_policies FORCE ROW LEVEL SECURITY;

ALTER TABLE app.agent_policies OWNER TO shoutory_owner;

-- One row for each agent with a channel of its own on a post that waits to go out or has gone out: the unit of the
-- daily cap that post costs it.
CREATE TABLE app.agent_post_units (
    workspace_id uuid NOT NULL,
    post_id uuid NOT NULL,
    policy_id uuid NOT NULL,
    day date NOT NULL
);

ALTER TABLE ONLY app.agent_post_units FORCE ROW LEVEL SECURITY;

ALTER TABLE app.agent_post_units OWNER TO shoutory_owner;

CREATE TABLE app.agent_budget_counters (
    workspace_id uuid NOT NULL,
    policy_id uuid NOT NULL,
    day date NOT NULL,
    posts_used integer DEFAULT 0 NOT NULL,
    CONSTRAINT agent_budget_counters_posts_used_check CHECK ((posts_used >= 0))
);

ALTER TABLE ONLY app.agent_budget_counters FORCE ROW LEVEL SECURITY;

ALTER TABLE app.agent_budget_counters OWNER TO shoutory_owner;

-- Who each agent acts for, kept after its key or app is gone so that the person still answers for its posts.
CREATE TABLE app.agent_people (
    workspace_id uuid NOT NULL,
    agent_id uuid NOT NULL,
    user_id uuid NOT NULL
);

ALTER TABLE ONLY app.agent_people FORCE ROW LEVEL SECURITY;

ALTER TABLE app.agent_people OWNER TO shoutory_owner;

CREATE TABLE app.workspace_notes (
    workspace_id uuid NOT NULL,
    body text DEFAULT ''::text NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT workspace_notes_body_check CHECK ((char_length(body) <= 2000)),
    CONSTRAINT workspace_notes_version_check CHECK ((version > 0))
);

ALTER TABLE ONLY app.workspace_notes FORCE ROW LEVEL SECURITY;

ALTER TABLE app.workspace_notes OWNER TO shoutory_owner;

SET ROLE shoutory_definer;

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
    idempotency_key_sha256 bytea,
    tool text,
    CONSTRAINT api_request_log_tool_check CHECK (((tool IS NULL) OR (tool = ANY (ARRAY['list_channels'::text, 'create_draft'::text, 'schedule_post'::text, 'get_post_status'::text, 'list_posts'::text, 'validate_post'::text, 'resume_post_parts'::text, 'update_post'::text, 'unschedule_post'::text, 'find_media'::text, 'search'::text, 'fetch'::text, 'create_upload_link'::text, 'create_posts'::text, 'get_workspace_context'::text, 'decide_approval'::text, 'list_webhooks'::text, 'save_webhook'::text, 'delete_webhook'::text, 'test_webhook'::text])))),
    CONSTRAINT api_request_log_idempotency_key_sha256_check CHECK (((idempotency_key_sha256 IS NULL) OR (octet_length(idempotency_key_sha256) = 32))),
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
    tool text,
    CONSTRAINT api_request_log_instance_tool_check CHECK (((tool IS NULL) OR (tool = ANY (ARRAY['list_channels'::text, 'create_draft'::text, 'schedule_post'::text, 'get_post_status'::text, 'list_posts'::text, 'validate_post'::text, 'resume_post_parts'::text, 'update_post'::text, 'unschedule_post'::text, 'find_media'::text, 'search'::text, 'fetch'::text, 'create_upload_link'::text, 'create_posts'::text, 'get_workspace_context'::text, 'decide_approval'::text, 'list_webhooks'::text, 'save_webhook'::text, 'delete_webhook'::text, 'test_webhook'::text])))),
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

RESET ROLE;

ALTER TABLE ONLY app.api_keys
    ADD CONSTRAINT api_keys_pkey PRIMARY KEY (id);

ALTER TABLE ONLY app.api_keys
    ADD CONSTRAINT api_keys_id_organization_id_key UNIQUE (id, organization_id);

ALTER TABLE ONLY app.api_keys
    ADD CONSTRAINT api_keys_public_id_key UNIQUE (public_id);

ALTER TABLE ONLY app.api_keys
    ADD CONSTRAINT api_keys_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES app.organizations(id) ON DELETE CASCADE;

ALTER TABLE ONLY app.api_key_workspaces
    ADD CONSTRAINT api_key_workspaces_pkey PRIMARY KEY (workspace_id, api_key_id);

ALTER TABLE ONLY app.oauth_workspace_grants
    ADD CONSTRAINT oauth_workspace_grants_pkey PRIMARY KEY (id);

ALTER TABLE ONLY app.oauth_workspace_grants
    ADD CONSTRAINT oauth_workspace_grants_workspace_id_key UNIQUE (workspace_id, id);

ALTER TABLE ONLY app.workspace_notes
    ADD CONSTRAINT workspace_notes_pkey PRIMARY KEY (workspace_id);

ALTER TABLE ONLY app.workspace_notes
    ADD CONSTRAINT workspace_notes_workspace_fkey FOREIGN KEY (workspace_id) REFERENCES app.workspaces(id) ON DELETE CASCADE;

CREATE UNIQUE INDEX oauth_workspace_grants_live_key ON app.oauth_workspace_grants USING btree (workspace_id, client_id, user_id) WHERE (revoked_at IS NULL);

ALTER TABLE ONLY app.oauth_workspace_grants
    ADD CONSTRAINT oauth_workspace_grants_client_fkey FOREIGN KEY (client_id) REFERENCES auth.oauth_client(client_id) ON DELETE CASCADE;

ALTER TABLE ONLY app.oauth_workspace_grants
    ADD CONSTRAINT oauth_workspace_grants_user_fkey FOREIGN KEY (user_id) REFERENCES auth."user"(id) ON DELETE CASCADE;

ALTER TABLE ONLY app.oauth_workspace_grants
    ADD CONSTRAINT oauth_workspace_grants_workspace_fkey FOREIGN KEY (workspace_id) REFERENCES app.workspaces(id) ON DELETE CASCADE;

ALTER TABLE ONLY app.agent_policies
    ADD CONSTRAINT agent_policies_pkey PRIMARY KEY (id);

ALTER TABLE ONLY app.agent_policies
    ADD CONSTRAINT agent_policies_workspace_id_id_key UNIQUE (workspace_id, id);

CREATE UNIQUE INDEX agent_policies_key_key ON app.agent_policies USING btree (workspace_id, api_key_id) WHERE (api_key_id IS NOT NULL);

CREATE UNIQUE INDEX agent_policies_grant_key ON app.agent_policies USING btree (workspace_id, oauth_grant_id) WHERE (oauth_grant_id IS NOT NULL);

ALTER TABLE ONLY app.agent_policies
    ADD CONSTRAINT agent_policies_workspace_fkey FOREIGN KEY (workspace_id) REFERENCES app.workspaces(id) ON DELETE CASCADE;

ALTER TABLE ONLY app.agent_policies
    ADD CONSTRAINT agent_policies_api_key_fkey FOREIGN KEY (workspace_id, api_key_id) REFERENCES app.api_key_workspaces(workspace_id, api_key_id) ON DELETE CASCADE;

ALTER TABLE ONLY app.agent_policies
    ADD CONSTRAINT agent_policies_oauth_grant_fkey FOREIGN KEY (workspace_id, oauth_grant_id) REFERENCES app.oauth_workspace_grants(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY app.agent_budget_counters
    ADD CONSTRAINT agent_budget_counters_pkey PRIMARY KEY (workspace_id, policy_id, day);

ALTER TABLE ONLY app.agent_post_units
    ADD CONSTRAINT agent_post_units_pkey PRIMARY KEY (workspace_id, post_id, policy_id);

ALTER TABLE ONLY app.agent_post_units
    ADD CONSTRAINT agent_post_units_post_fkey FOREIGN KEY (workspace_id, post_id) REFERENCES app.posts(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY app.agent_post_units
    ADD CONSTRAINT agent_post_units_policy_fkey FOREIGN KEY (workspace_id, policy_id) REFERENCES app.agent_policies(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY app.agent_people
    ADD CONSTRAINT agent_people_pkey PRIMARY KEY (workspace_id, agent_id);

ALTER TABLE ONLY app.agent_people
    ADD CONSTRAINT agent_people_workspace_fkey FOREIGN KEY (workspace_id) REFERENCES app.workspaces(id) ON DELETE CASCADE;

ALTER TABLE ONLY app.agent_people
    ADD CONSTRAINT agent_people_user_fkey FOREIGN KEY (user_id) REFERENCES auth."user"(id) ON DELETE CASCADE;

ALTER TABLE ONLY app.agent_budget_counters
    ADD CONSTRAINT agent_budget_counters_policy_fkey FOREIGN KEY (workspace_id, policy_id) REFERENCES app.agent_policies(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY app.approval_requests
    ADD CONSTRAINT approval_requests_agent_policy_fkey FOREIGN KEY (workspace_id, agent_policy_id) REFERENCES app.agent_policies(workspace_id, id) ON DELETE SET NULL (agent_policy_id);

ALTER TABLE ONLY app.api_key_workspaces
    ADD CONSTRAINT api_key_workspaces_key_fkey FOREIGN KEY (api_key_id, organization_id) REFERENCES app.api_keys(id, organization_id) ON DELETE CASCADE;

ALTER TABLE ONLY app.api_key_workspaces
    ADD CONSTRAINT api_key_workspaces_workspace_fkey FOREIGN KEY (organization_id, workspace_id) REFERENCES app.workspaces(organization_id, id) ON DELETE CASCADE;

SET ROLE shoutory_definer;

ALTER TABLE ONLY app.api_request_log
    ADD CONSTRAINT api_request_log_pkey PRIMARY KEY (at, id);

ALTER TABLE ONLY app.api_request_log_instance
    ADD CONSTRAINT api_request_log_instance_pkey PRIMARY KEY (at, id);

RESET ROLE;

ALTER TABLE app.api_keys ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.api_key_workspaces ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.oauth_workspace_grants ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.agent_policies ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.agent_budget_counters ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.agent_post_units ENABLE ROW LEVEL SECURITY;

CREATE POLICY portal_restrictive ON app.agent_post_units AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY w_select ON app.agent_post_units FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

CREATE POLICY portal_restrictive ON app.agent_policies AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY w_select ON app.agent_policies FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

CREATE POLICY portal_restrictive ON app.agent_budget_counters AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY w_select ON app.agent_budget_counters FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

ALTER TABLE app.agent_people ENABLE ROW LEVEL SECURITY;

CREATE POLICY portal_restrictive ON app.agent_people AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY w_select ON app.agent_people FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

ALTER TABLE app.workspace_notes ENABLE ROW LEVEL SECURITY;

CREATE POLICY portal_restrictive ON app.workspace_notes AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY w_select ON app.workspace_notes FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

CREATE POLICY portal_restrictive ON app.oauth_workspace_grants AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY w_select ON app.oauth_workspace_grants FOR SELECT TO shoutory_app, shoutory_worker USING (((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])) AND ((user_id = ( SELECT app.principal_id() AS principal_id)) OR app.holds_developers_manage(workspace_id))));

CREATE POLICY portal_restrictive ON app.api_keys AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY w_select ON app.api_keys FOR SELECT TO shoutory_app, shoutory_worker USING ((id IN ( SELECT kw.api_key_id FROM app.api_key_workspaces kw WHERE (kw.workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])))));

CREATE POLICY portal_restrictive ON app.api_key_workspaces AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY w_select ON app.api_key_workspaces FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

SET ROLE shoutory_definer;

ALTER TABLE app.api_request_log ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.api_request_log_instance ENABLE ROW LEVEL SECURITY;

CREATE POLICY portal_restrictive ON app.api_request_log AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY w_select ON app.api_request_log FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

REVOKE ALL ON FUNCTION app.api_log_instance_read(max_rows integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.api_log_instance_read(max_rows integer) TO shoutory_app;

REVOKE ALL ON FUNCTION app.api_log_write(principal_kind text, principal_id uuid, workspace_id uuid, route text, method text, status integer, duration_ms integer, request_id text, idempotency_key_sha256 bytea, tool text) FROM PUBLIC;
GRANT ALL ON FUNCTION app.api_log_write(principal_kind text, principal_id uuid, workspace_id uuid, route text, method text, status integer, duration_ms integer, request_id text, idempotency_key_sha256 bytea, tool text) TO shoutory_app;

REVOKE ALL ON FUNCTION app.api_rank(ws uuid, who uuid) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.api_key_rank(ws uuid, key uuid) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.api_key_tier(ws uuid, key uuid) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.api_key_workspaces_of(key uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.api_key_workspaces_of(key uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.idem_begin(workspace_id uuid, key text, request_hash bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.idem_begin(workspace_id uuid, key text, request_hash bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.idem_finish(workspace_id uuid, key text, request_hash bytea, holder uuid, response_status integer, response_body jsonb, response_headers jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION app.idem_finish(workspace_id uuid, key text, request_hash bytea, holder uuid, response_status integer, response_body jsonb, response_headers jsonb) TO shoutory_app;

REVOKE ALL ON FUNCTION app.idem_release(workspace_id uuid, key text, holder uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.idem_release(workspace_id uuid, key text, holder uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.api_key_scope_permissions(scopes text[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.agent_gate(p_ws uuid, p_kind text) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.agent_policy_hold(p_ws uuid) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.agent_decider(p_ws uuid, p_scope text) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.agent_channel_owners(p_ws uuid, p_post uuid) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.agent_units_sync(p_ws uuid, p_post uuid, p_over uuid[], p_drop uuid[], p_return boolean) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.agent_budget_ask(p_ws uuid, p_post uuid, p_version uuid, p_sent uuid[]) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.agent_close_channels(p_ws uuid, p_request uuid, p_revoked uuid[]) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.agent_close_open_requests(p_ws uuid[], p_user uuid) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.marked_close_open_requests(p_marked uuid[], p_user uuid) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.marked_stop_sources(p_marked uuid[], p_user uuid) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.agent_unit_late(p_ws uuid, p_post uuid, p_variant uuid) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.post_needs_approval(p_ws uuid, p_post uuid) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.create_default_agent_policy(p_ws uuid, p_key uuid, p_grant uuid, p_mode text) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.save_agent_policy(p_ws uuid, p_policy uuid, p_mode text, p_cap integer, p_kinds text[], p_request_id text, p_ip bytea, p_expected integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.save_agent_policy(p_ws uuid, p_policy uuid, p_mode text, p_cap integer, p_kinds text[], p_request_id text, p_ip bytea, p_expected integer) TO shoutory_app;


REVOKE ALL ON FUNCTION app.agent_budget_status(p_ws uuid, p_now timestamp with time zone) FROM PUBLIC;
GRANT ALL ON FUNCTION app.agent_budget_status(p_ws uuid, p_now timestamp with time zone) TO shoutory_app;

REVOKE ALL ON FUNCTION app.agent_policy_list(p_ws uuid, p_limit integer, p_after uuid, p_now timestamp with time zone) FROM PUBLIC;
GRANT ALL ON FUNCTION app.agent_policy_list(p_ws uuid, p_limit integer, p_after uuid, p_now timestamp with time zone) TO shoutory_app;

REVOKE ALL ON FUNCTION app.decide_budget_request(p_ws uuid, p_request uuid, p_decision text, p_request_id text, p_ip bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.decide_budget_request(p_ws uuid, p_request uuid, p_decision text, p_request_id text, p_ip bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.create_api_key(organization_id uuid, name text, scopes text[], permissions text[], workspace_ids uuid[], expires_at timestamp with time zone, never_expires_reason text, public_id text, secret_hmac bytea, request_id text, ip_hmac bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.create_api_key(organization_id uuid, name text, scopes text[], permissions text[], workspace_ids uuid[], expires_at timestamp with time zone, never_expires_reason text, public_id text, secret_hmac bytea, request_id text, ip_hmac bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.revoke_api_key(key_id uuid, request_id text, ip_hmac bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.revoke_api_key(key_id uuid, request_id text, ip_hmac bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.reassign_api_key(key_id uuid, new_creator uuid, request_id text, ip_hmac bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.reassign_api_key(key_id uuid, new_creator uuid, request_id text, ip_hmac bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.api_key_list(workspace_id uuid, lim integer, after uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.api_key_list(workspace_id uuid, lim integer, after uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.lookup_api_key(public_id text, presented_hmac bytea, ws uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.lookup_api_key(public_id text, presented_hmac bytea, ws uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.api_key_rehash(p_public_id text, p_old bytea, p_new bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.api_key_rehash(p_public_id text, p_old bytea, p_new bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.pepper_versions_held() FROM PUBLIC;
GRANT ALL ON FUNCTION app.pepper_versions_held() TO shoutory_worker;

REVOKE ALL ON FUNCTION app.api_keys_revoke_orphaned(p_user uuid, p_ws uuid) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.api_keys_revoke_all(p_user uuid, p_org uuid) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.live_scopes(scopes text[], ws uuid, who uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.oauth_grant_access(grant_id uuid, ws uuid) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.oauth_grant_rank(ws uuid, grant_id uuid) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.oauth_grant_tier(ws uuid, grant_id uuid) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.oauth_tokens_end(p_client text, p_user uuid) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.grant_workspace_consent(p_client_id text, p_workspace_ids uuid[], p_scopes text[], p_request_id text, p_ip_hmac bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.grant_workspace_consent(p_client_id text, p_workspace_ids uuid[], p_scopes text[], p_request_id text, p_ip_hmac bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.revoke_oauth_grant(p_grant uuid, p_request_id text, p_ip_hmac bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.revoke_oauth_grant(p_grant uuid, p_request_id text, p_ip_hmac bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.revoke_oauth_client_grants(p_client_id text, p_request_id text, p_ip_hmac bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.revoke_oauth_client_grants(p_client_id text, p_request_id text, p_ip_hmac bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.revoke_member_oauth_grants(p_user uuid, p_ws uuid, p_org uuid) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.oauth_access(token_hash text, ws uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.oauth_access(token_hash text, ws uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.oauth_token_live(token_hash text) FROM PUBLIC;
GRANT ALL ON FUNCTION app.oauth_token_live(token_hash text) TO shoutory_app;

REVOKE ALL ON FUNCTION app.oauth_grant_workspaces(token_hash text) FROM PUBLIC;
GRANT ALL ON FUNCTION app.oauth_grant_workspaces(token_hash text) TO shoutory_app;

REVOKE ALL ON FUNCTION app.oauth_client_display(p_client_id text) FROM PUBLIC;
GRANT ALL ON FUNCTION app.oauth_client_display(p_client_id text) TO shoutory_app;
REVOKE ALL ON FUNCTION app.oauth_client_reach(p_client_id text) FROM PUBLIC;
GRANT ALL ON FUNCTION app.oauth_client_reach(p_client_id text) TO shoutory_app;

REVOKE ALL ON FUNCTION app.connected_apps_list(p_scope text, lim integer, after text) FROM PUBLIC;
GRANT ALL ON FUNCTION app.connected_apps_list(p_scope text, lim integer, after text) TO shoutory_app;

REVOKE ALL ON FUNCTION app.request_log_list(p_ws uuid, p_principal uuid, p_status text, lim integer, before_at timestamptz, before_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.request_log_list(p_ws uuid, p_principal uuid, p_status text, lim integer, before_at timestamptz, before_id uuid) TO shoutory_app;
REVOKE ALL ON FUNCTION app.oauth_grant_scopes_set(p_grant uuid, p_scopes text[], p_previous text[], p_request_id text, p_ip_hmac bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.oauth_grant_scopes_set(p_grant uuid, p_scopes text[], p_previous text[], p_request_id text, p_ip_hmac bytea) TO shoutory_app;
REVOKE ALL ON FUNCTION app.media_upload_link_read(link_hmac bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.media_upload_link_read(link_hmac bytea) TO shoutory_app;
REVOKE ALL ON FUNCTION app.oauth_grant_used(token_hash text, ws uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.oauth_grant_used(token_hash text, ws uuid) TO shoutory_app;
REVOKE ALL ON FUNCTION app.post_activity(p_ws uuid, p_post uuid, p_now timestamptz) FROM PUBLIC;
GRANT ALL ON FUNCTION app.post_activity(p_ws uuid, p_post uuid, p_now timestamptz) TO shoutory_app;

REVOKE ALL ON FUNCTION app.holds_developers_manage(ws uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.holds_developers_manage(ws uuid) TO shoutory_app;
GRANT ALL ON FUNCTION app.holds_developers_manage(ws uuid) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.oauth_app_reserve(p_ws uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.oauth_app_reserve(p_ws uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.oauth_app_claim(p_ws uuid, p_client_id text, p_request_id text, p_ip_hmac bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.oauth_app_claim(p_ws uuid, p_client_id text, p_request_id text, p_ip_hmac bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.oauth_app_list(p_ws uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.oauth_app_list(p_ws uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.oauth_app_rename(p_client_id text, p_name text, p_request_id text, p_ip_hmac bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.oauth_app_rename(p_client_id text, p_name text, p_request_id text, p_ip_hmac bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.oauth_app_delete(p_client_id text, p_request_id text, p_ip_hmac bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.oauth_app_delete(p_client_id text, p_request_id text, p_ip_hmac bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.workspace_channels_expiring(p_ws uuid, p_now timestamp with time zone, p_days integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.workspace_channels_expiring(p_ws uuid, p_now timestamp with time zone, p_days integer) TO shoutory_app;

REVOKE ALL ON FUNCTION app.workspace_notes_save(p_ws uuid, p_text text, p_expected integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.workspace_notes_save(p_ws uuid, p_text text, p_expected integer) TO shoutory_app;

GRANT SELECT ON TABLE app.api_request_log TO shoutory_app;

RESET ROLE;

GRANT SELECT (id, organization_id, public_id, name, scopes, expires_at, never_expires_reason, last_used_at, revoked_at, created_by_actor_ref, created_at) ON TABLE app.api_keys TO shoutory_app;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE app.api_keys TO shoutory_definer;

GRANT SELECT ON TABLE app.api_key_workspaces TO shoutory_app;
GRANT SELECT,INSERT,DELETE ON TABLE app.api_key_workspaces TO shoutory_definer;

GRANT SELECT ON TABLE app.oauth_workspace_grants TO shoutory_app;
GRANT SELECT,INSERT,UPDATE,DELETE ON TABLE app.oauth_workspace_grants TO shoutory_definer;

GRANT SELECT ON TABLE app.agent_policies TO shoutory_app;
GRANT SELECT,INSERT,DELETE ON TABLE app.agent_policies TO shoutory_definer;
GRANT UPDATE (mode, daily_post_cap, allowed_kinds, version, updated_at) ON TABLE app.agent_policies TO shoutory_definer;

GRANT SELECT ON TABLE app.agent_post_units TO shoutory_app;
GRANT SELECT,INSERT,DELETE ON TABLE app.agent_post_units TO shoutory_definer;

GRANT SELECT ON TABLE app.agent_budget_counters TO shoutory_app;
GRANT SELECT,INSERT,DELETE ON TABLE app.agent_budget_counters TO shoutory_definer;
GRANT UPDATE (posts_used) ON TABLE app.agent_budget_counters TO shoutory_definer;

GRANT SELECT,INSERT,DELETE ON TABLE app.agent_people TO shoutory_definer;
GRANT UPDATE (user_id) ON TABLE app.agent_people TO shoutory_definer;

GRANT SELECT ON TABLE app.workspace_notes TO shoutory_app;
GRANT SELECT,INSERT,UPDATE,DELETE ON TABLE app.workspace_notes TO shoutory_definer;