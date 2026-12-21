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
  IF api_log_write.workspace_id IS NULL THEN
    INSERT INTO app.api_request_log_instance (principal_kind, principal_id, route, method, status, duration_ms, request_id, tool)
      VALUES (api_log_write.principal_kind, api_log_write.principal_id, api_log_write.route, api_log_write.method,
        api_log_write.status, api_log_write.duration_ms, api_log_write.request_id, api_log_write.tool);
  ELSE
    IF api_log_write.principal_kind = 'user' AND api_log_write.principal_id IS NOT NULL THEN
      live := app.api_rank(api_log_write.workspace_id, api_log_write.principal_id) > 0;
    ELSIF api_log_write.principal_kind = 'service' AND api_log_write.principal_id IS NOT NULL THEN
      live := app.api_key_rank(api_log_write.workspace_id, api_log_write.principal_id) > 0
        OR app.oauth_grant_rank(api_log_write.workspace_id, api_log_write.principal_id) > 0;
    END IF;
    IF NOT live THEN
      RAISE EXCEPTION 'api_log_write: refused' USING ERRCODE = '42501';
    END IF;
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

CREATE FUNCTION app.api_key_workspaces_of(key uuid) RETURNS TABLE(workspace_id uuid)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'api_rank', true);
  RETURN QUERY
    SELECT kw.workspace_id FROM app.api_key_workspaces AS kw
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
      ('analytics:read', 'analytics.view')
    ) AS m (scope, code) ON m.scope = s.scope
$$;

ALTER FUNCTION app.api_key_scope_permissions(scopes text[]) OWNER TO shoutory_definer;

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
     OR create_api_key.scopes IS NULL OR cardinality(create_api_key.scopes) NOT BETWEEN 1 AND 12
     OR create_api_key.workspace_ids IS NULL OR cardinality(create_api_key.workspace_ids) NOT BETWEEN 1 AND 50 THEN
    RAISE EXCEPTION 'create_api_key: a field is outside its bounds' USING ERRCODE = '54000';
  END IF;
  IF create_api_key.permissions IS NULL OR create_api_key.public_id IS NULL
     OR create_api_key.public_id !~ '^[A-Z0-9]{16}$' OR octet_length(create_api_key.secret_hmac) IS DISTINCT FROM 32
     OR (expiry IS NOT NULL AND create_api_key.never_expires_reason IS NOT NULL) THEN
    RAISE EXCEPTION 'create_api_key: malformed request' USING ERRCODE = '22023';
  END IF;
  IF expiry IS NULL AND create_api_key.never_expires_reason IS NULL THEN
    expiry := clock_timestamp() + interval '90 days';
  ELSIF expiry IS NOT NULL AND (expiry <= clock_timestamp() OR expiry > clock_timestamp() + interval '1 year') THEN
    RAISE EXCEPTION 'create_api_key: the expiry is outside its bounds' USING ERRCODE = '54000';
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
    RAISE EXCEPTION 'create_api_key: too many active keys' USING ERRCODE = '54000';
  END IF;
  BEGIN
    INSERT INTO app.api_keys (id, organization_id, public_id, secret_hmac, name, scopes, expires_at,
        never_expires_reason, created_by_actor_ref)
      VALUES (new_id, org, create_api_key.public_id, create_api_key.secret_hmac, create_api_key.name,
        create_api_key.scopes, expiry, create_api_key.never_expires_reason, caller);
  EXCEPTION WHEN check_violation THEN
    RAISE EXCEPTION 'create_api_key: a field is outside its bounds' USING ERRCODE = '54000';
  END;
  IF (SELECT coalesce(array_agg(DISTINCT p ORDER BY p), ARRAY[]::text[]) FROM unnest(create_api_key.permissions) AS p)
     IS DISTINCT FROM app.api_key_scope_permissions(create_api_key.scopes) THEN
    RAISE EXCEPTION 'create_api_key: malformed request' USING ERRCODE = '22023';
  END IF;
  INSERT INTO app.api_key_workspaces (api_key_id, organization_id, workspace_id)
    SELECT new_id, org, x FROM unnest(spaces) AS x;
  FOREACH ws IN ARRAY spaces LOOP
    PERFORM app.audit_append(ws, org, 'user', caller::text, 'api_key.created', 'api_key', new_id::text,
      create_api_key.request_id, create_api_key.ip_hmac,
      jsonb_build_object('scopes', to_jsonb(create_api_key.scopes), 'expires_at', expiry));
  END LOOP;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN new_id;
END
$$;

ALTER FUNCTION app.create_api_key(organization_id uuid, name text, scopes text[], permissions text[], workspace_ids uuid[], expires_at timestamp with time zone, never_expires_reason text, public_id text, secret_hmac bytea, request_id text, ip_hmac bytea) OWNER TO shoutory_definer;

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
    RAISE EXCEPTION 'reassign_api_key: the key is no longer active' USING ERRCODE = 'SH409';
  END IF;
  FOREACH ws IN ARRAY spaces LOOP
    IF app.tenancy_rank(ws, reassign_api_key.new_creator) = 0 THEN
      RAISE EXCEPTION 'reassign_api_key: the new creator is not an active member of every reached workspace'
        USING ERRCODE = '22023';
    END IF;
  END LOOP;
  UPDATE app.api_keys AS a SET created_by_actor_ref = reassign_api_key.new_creator WHERE a.id = k.id;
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

CREATE FUNCTION app.lookup_api_key(public_id text, presented_hmac bytea) RETURNS TABLE(key_id uuid, organization_id uuid, creator uuid, scopes text[], status text)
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
  scopes := k.granted;
  IF k.revoked_at IS NOT NULL THEN
    status := 'revoked';
  ELSIF k.expires_at IS NOT NULL AND k.expires_at <= clock_timestamp() THEN
    status := 'expired';
  ELSIF NOT EXISTS (SELECT 1 FROM app.api_key_workspaces AS kw
      CROSS JOIN LATERAL app.user_access(k.made_by, kw.workspace_id) AS ua WHERE kw.api_key_id = k.id) THEN
    status := 'revoked';
  ELSE
    status := 'active';
    UPDATE app.api_keys AS a SET last_used_at = clock_timestamp()
      WHERE a.id = k.id AND (a.last_used_at IS NULL OR a.last_used_at < clock_timestamp() - interval '1 minute');
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN NEXT;
END
$$;

ALTER FUNCTION app.lookup_api_key(public_id text, presented_hmac bytea) OWNER TO shoutory_definer;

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
    UPDATE auth.oauth_refresh_token AS t SET revoked = clock_timestamp()
      WHERE t.client_id = p_client AND t.user_id = p_user AND t.revoked IS NULL;
    UPDATE auth.oauth_access_token AS t SET revoked = clock_timestamp()
      WHERE t.client_id = p_client AND t.user_id = p_user AND t.revoked IS NULL;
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
  FOR ws IN SELECT x FROM unnest(p_workspace_ids) AS x ORDER BY x LOOP
    IF NOT EXISTS (SELECT 1 FROM app.user_access(caller, ws) AS a WHERE a.workspace_state = 'active') THEN
      RAISE EXCEPTION 'grant_workspace_consent: refused' USING ERRCODE = '42501';
    END IF;
    INSERT INTO app.oauth_workspace_grants (client_id, user_id, workspace_id, scopes)
      VALUES (p_client_id, caller, ws, p_scopes)
      ON CONFLICT (workspace_id, client_id, user_id) WHERE revoked_at IS NULL
      DO UPDATE SET scopes = EXCLUDED.scopes, granted_at = clock_timestamp()
      RETURNING id INTO made;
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
  PERFORM app.audit_append(g.workspace_id, (SELECT w.organization_id FROM app.workspaces AS w WHERE w.id = g.workspace_id),
    'user', caller::text, 'oauth.grant_revoked', 'oauth_grant', p_grant::text, p_request_id, p_ip_hmac,
    jsonb_build_object('client_id', g.client_id));
  PERFORM app.oauth_tokens_end(g.client_id, g.user_id);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.revoke_oauth_grant(p_grant uuid, p_request_id text, p_ip_hmac bytea) OWNER TO shoutory_definer;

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

CREATE FUNCTION app.oauth_access(token_hash text, ws uuid) RETURNS TABLE(outcome text, client_id text, user_id uuid, grant_id uuid, scopes text[], resources text[])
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
  SELECT x.id AS gid, x.scopes AS allowed INTO g
    FROM app.oauth_workspace_grants AS x
    WHERE x.client_id = t.cid AND x.user_id = t.uid AND x.workspace_id = oauth_access.ws AND x.revoked_at IS NULL;
  client_id := t.cid;
  user_id := t.uid;
  grant_id := g.gid;
  resources := t.aud;
  scopes := CASE WHEN g.gid IS NULL THEN ARRAY[]::text[]
    ELSE ARRAY(SELECT s FROM unnest(t.asked) AS s WHERE s = ANY (g.allowed)) END;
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

CREATE FUNCTION app.oauth_token_live(token_hash text) RETURNS TABLE(client_id text, user_id uuid, scopes text[], resources text[])
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'oauth_token_live', true);
  RETURN QUERY
    SELECT a.client_id, a.user_id, a.scopes, a.resources
      FROM auth.oauth_access_token AS a
      JOIN auth.oauth_client AS c ON c.client_id = a.client_id
      WHERE a.token = oauth_token_live.token_hash AND a.revoked IS NULL
        AND a.expires_at IS NOT NULL AND a.expires_at > clock_timestamp()
        AND a.user_id IS NOT NULL AND c.disabled IS NOT TRUE AND NOT app.user_suspended(a.user_id);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.oauth_token_live(token_hash text) OWNER TO shoutory_definer;

CREATE FUNCTION app.oauth_grant_workspaces(token_hash text) RETURNS TABLE(workspace_id uuid, grant_id uuid, scopes text[])
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'oauth_grant_workspaces', true);
  RETURN QUERY
    SELECT g.workspace_id, g.id, ARRAY(SELECT s FROM unnest(t.scopes) AS s WHERE s = ANY (g.scopes))
      FROM auth.oauth_access_token AS t
      JOIN auth.oauth_client AS c ON c.client_id = t.client_id
      JOIN app.oauth_workspace_grants AS g ON g.client_id = t.client_id AND g.user_id = t.user_id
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

CREATE FUNCTION app.connected_apps_list(p_scope text, lim integer, after text) RETURNS TABLE(grant_id uuid, client_id text, client_name text, client_uri text, verified boolean, workspace_id uuid, workspace_name text, user_id uuid, user_name text, scopes text[], granted_at timestamp with time zone, last_used_at timestamp with time zone, registration_kind text, first_redirect text)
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
    SELECT v.id, v.cid, c.name, c.uri, c.registration_kind = 'manual', v.wid, w.name, v.uid, u.name, v.sc, v.at, v.used, c.registration_kind, c.redirect_uris[1]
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
  FOR gone IN
    UPDATE app.oauth_workspace_grants AS x SET revoked_at = clock_timestamp()
      WHERE x.client_id = p_client_id AND x.revoked_at IS NULL
      RETURNING x.id, x.workspace_id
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
    CONSTRAINT api_keys_scopes_catalog CHECK (((cardinality(scopes) >= 1) AND (scopes <@ ARRAY['posts:read'::text, 'posts:create'::text, 'posts:schedule'::text, 'posts:delete'::text, 'drafts:create'::text, 'channels:read'::text, 'channels:manage'::text, 'webhooks:manage'::text, 'requests:read'::text, 'inbox:read'::text, 'inbox:read_dm'::text, 'analytics:read'::text, 'media:read'::text]))),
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
    CONSTRAINT oauth_workspace_grants_scopes_catalog CHECK (((cardinality(scopes) >= 1) AND (scopes <@ ARRAY['posts:read'::text, 'posts:create'::text, 'posts:schedule'::text, 'posts:delete'::text, 'drafts:create'::text, 'channels:read'::text, 'channels:manage'::text, 'webhooks:manage'::text, 'requests:read'::text, 'inbox:read'::text, 'inbox:read_dm'::text, 'analytics:read'::text, 'media:read'::text, 'offline_access'::text])))
);

ALTER TABLE ONLY app.oauth_workspace_grants FORCE ROW LEVEL SECURITY;

ALTER TABLE app.oauth_workspace_grants OWNER TO shoutory_owner;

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
    CONSTRAINT api_request_log_tool_check CHECK (((tool IS NULL) OR (tool = ANY (ARRAY['list_channels'::text, 'create_draft'::text, 'schedule_post'::text, 'get_post_status'::text, 'list_posts'::text, 'validate_post'::text, 'resume_post_parts'::text, 'update_post'::text, 'unschedule_post'::text, 'find_media'::text, 'search'::text, 'fetch'::text, 'create_upload_link'::text, 'create_posts'::text, 'get_workspace_context'::text])))),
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
    CONSTRAINT api_request_log_instance_tool_check CHECK (((tool IS NULL) OR (tool = ANY (ARRAY['list_channels'::text, 'create_draft'::text, 'schedule_post'::text, 'get_post_status'::text, 'list_posts'::text, 'validate_post'::text, 'resume_post_parts'::text, 'update_post'::text, 'unschedule_post'::text, 'find_media'::text, 'search'::text, 'fetch'::text, 'create_upload_link'::text, 'create_posts'::text, 'get_workspace_context'::text])))),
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
REVOKE ALL ON FUNCTION app.create_api_key(organization_id uuid, name text, scopes text[], permissions text[], workspace_ids uuid[], expires_at timestamp with time zone, never_expires_reason text, public_id text, secret_hmac bytea, request_id text, ip_hmac bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.create_api_key(organization_id uuid, name text, scopes text[], permissions text[], workspace_ids uuid[], expires_at timestamp with time zone, never_expires_reason text, public_id text, secret_hmac bytea, request_id text, ip_hmac bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.revoke_api_key(key_id uuid, request_id text, ip_hmac bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.revoke_api_key(key_id uuid, request_id text, ip_hmac bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.reassign_api_key(key_id uuid, new_creator uuid, request_id text, ip_hmac bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.reassign_api_key(key_id uuid, new_creator uuid, request_id text, ip_hmac bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.api_key_list(workspace_id uuid, lim integer, after uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.api_key_list(workspace_id uuid, lim integer, after uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.lookup_api_key(public_id text, presented_hmac bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.lookup_api_key(public_id text, presented_hmac bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.api_keys_revoke_orphaned(p_user uuid, p_ws uuid) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.api_keys_revoke_all(p_user uuid, p_org uuid) FROM PUBLIC;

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

REVOKE ALL ON FUNCTION app.connected_apps_list(p_scope text, lim integer, after text) FROM PUBLIC;
GRANT ALL ON FUNCTION app.connected_apps_list(p_scope text, lim integer, after text) TO shoutory_app;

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

GRANT SELECT ON TABLE app.workspace_notes TO shoutory_app;
GRANT SELECT,INSERT,UPDATE,DELETE ON TABLE app.workspace_notes TO shoutory_definer;