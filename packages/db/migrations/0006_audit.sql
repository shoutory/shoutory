-- shoutory:baseline
-- the audit log, its chains, heads and exports

SET LOCAL check_function_bodies = false;

SET ROLE shoutory_definer;
CREATE FUNCTION app.audit_actor_labels(p_ids uuid[]) RETURNS TABLE(id uuid, name text)
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'user' OR coalesce(cardinality(app.ws_ids()), 0) = 0 THEN
    RAISE EXCEPTION 'audit_actor_labels refuses this caller' USING ERRCODE = '42501';
  END IF;
  IF cardinality(p_ids) > 200 THEN
    RAISE EXCEPTION 'audit_actor_labels takes at most 200 ids' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY SELECT u.id, u.name FROM auth."user" AS u WHERE u.id = ANY (p_ids);
END
$$;

ALTER FUNCTION app.audit_actor_labels(p_ids uuid[]) OWNER TO shoutory_definer;

CREATE FUNCTION app.audit_append(workspace_id uuid, organization_id uuid, actor_kind text, actor_ref text, action text, resource_kind text, resource_id text, request_id text, ip_hmac bytea, metadata jsonb) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  chain_day date := (clock_timestamp() AT TIME ZONE 'UTC')::date;
  stamp timestamptz;
  head_id uuid;
  previous bytea;
  new_id constant uuid := uuidv7();
  new_hash bytea;
BEGIN
  PERFORM set_config('app.job_purpose', 'audit_append', true);
  LOOP
    INSERT INTO app.audit_heads (workspace_id, day, head_hash)
      VALUES (audit_append.workspace_id, chain_day, decode(repeat('00', 32), 'hex'))
      ON CONFLICT ON CONSTRAINT audit_heads_workspace_day_key DO NOTHING;
    SELECT h.id, h.head_hash INTO head_id, previous FROM app.audit_heads AS h
      WHERE h.workspace_id IS NOT DISTINCT FROM audit_append.workspace_id AND h.day = chain_day FOR UPDATE;
    stamp := clock_timestamp();
    EXIT WHEN (stamp AT TIME ZONE 'UTC')::date = chain_day;
    chain_day := (stamp AT TIME ZONE 'UTC')::date;
  END LOOP;
  new_hash := sha256(previous || convert_to(jsonb_build_array(
    new_id, audit_append.workspace_id, audit_append.organization_id, (extract(epoch FROM stamp) * 1000000)::bigint,
    audit_append.actor_kind, audit_append.actor_ref, audit_append.action, audit_append.resource_kind,
    audit_append.resource_id, audit_append.request_id, encode(audit_append.ip_hmac, 'hex'),
    audit_append.metadata)::text, 'UTF8'));
  INSERT INTO app.audit_logs (id, at, workspace_id, organization_id, actor_kind, actor_ref, action, resource_kind,
    resource_id, request_id, ip_hmac, metadata, prev_hash, hash)
    VALUES (new_id, stamp, audit_append.workspace_id, audit_append.organization_id, audit_append.actor_kind,
      audit_append.actor_ref, audit_append.action, audit_append.resource_kind, audit_append.resource_id,
      audit_append.request_id, audit_append.ip_hmac, audit_append.metadata, previous, new_hash);
  UPDATE app.audit_heads SET head_hash = new_hash WHERE id = head_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.audit_append(workspace_id uuid, organization_id uuid, actor_kind text, actor_ref text, action text, resource_kind text, resource_id text, request_id text, ip_hmac bytea, metadata jsonb) OWNER TO shoutory_definer;

CREATE FUNCTION app.audit_chain_check(day date, only_workspace uuid DEFAULT NULL::uuid, scoped boolean DEFAULT false) RETURNS TABLE(id uuid, at timestamp with time zone, workspace_id uuid)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $_$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  -- Fixed fragments only; the day and the workspace travel as parameters.
  chain_filter constant text := CASE
    WHEN NOT audit_chain_check.scoped THEN 'true'
    WHEN audit_chain_check.only_workspace IS NULL THEN 'l.workspace_id IS NULL'
    ELSE 'l.workspace_id = $2' END;
BEGIN
  PERFORM set_config('app.job_purpose', 'audit_chain_check', true);
  RETURN QUERY EXECUTE format($q$
    WITH chain AS (
      SELECT l.id, l.at, l.workspace_id, l.prev_hash,
        lag(l.hash) OVER w AS before,
        -- The last row of a chain must carry the hash its head holds, when that head belongs to this day: a removed
        -- last row or a head moved by hand shows here.
        (row_number() OVER (PARTITION BY l.workspace_id ORDER BY l.at DESC, l.id DESC) = 1
          AND h.head_hash IS NOT NULL AND l.hash IS DISTINCT FROM h.head_hash) AS bad_head,
        l.hash IS DISTINCT FROM sha256(l.prev_hash || convert_to(jsonb_build_array(
          l.id, l.workspace_id, l.organization_id, (extract(epoch FROM l.at) * 1000000)::bigint, l.actor_kind,
          l.actor_ref, l.action, l.resource_kind, l.resource_id, l.request_id, encode(l.ip_hmac, 'hex'),
          l.metadata)::text, 'UTF8')) AS bad_hash
      FROM app.audit_logs AS l
      LEFT JOIN app.audit_heads AS h
        ON h.day = $1 AND h.workspace_id IS NOT DISTINCT FROM l.workspace_id
      WHERE l.at >= ($1::timestamp AT TIME ZONE 'UTC')
        AND l.at < (($1 + 1)::timestamp AT TIME ZONE 'UTC')
        AND %s
      WINDOW w AS (PARTITION BY l.workspace_id ORDER BY l.at, l.id))
    SELECT c.id, c.at, c.workspace_id FROM chain AS c
    WHERE c.bad_hash OR c.bad_head OR c.prev_hash IS DISTINCT FROM coalesce(c.before, decode(repeat('00', 32), 'hex'))
    ORDER BY c.at, c.id LIMIT 1$q$, chain_filter) USING audit_chain_check.day, audit_chain_check.only_workspace;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$_$;

ALTER FUNCTION app.audit_chain_check(day date, only_workspace uuid, scoped boolean) OWNER TO shoutory_definer;

CREATE FUNCTION app.audit_day_chains(p_day date) RETURNS TABLE(workspace_id uuid, has_head boolean, head_hash bytea, signature bytea, key_id text, has_rows boolean, first_broken uuid)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    SET statement_timeout TO '10min'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  chain record;
  head app.audit_heads;
  rows_found boolean;
  broken uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'audit_day_chains', true);
  FOR chain IN
    SELECT DISTINCT c.workspace_id FROM (
      SELECT h.workspace_id FROM app.audit_heads AS h WHERE h.day = p_day
      UNION ALL
      SELECT l.workspace_id FROM app.audit_logs AS l
      WHERE l.at >= (p_day::timestamp AT TIME ZONE 'UTC') AND l.at < ((p_day + 1)::timestamp AT TIME ZONE 'UTC')
    ) AS c
  LOOP
    SELECT * INTO head FROM app.audit_heads AS h
      WHERE h.workspace_id IS NOT DISTINCT FROM chain.workspace_id AND h.day = p_day;
    SELECT EXISTS (
      SELECT 1 FROM app.audit_logs AS l
      WHERE l.workspace_id IS NOT DISTINCT FROM chain.workspace_id
        AND l.at >= (p_day::timestamp AT TIME ZONE 'UTC') AND l.at < ((p_day + 1)::timestamp AT TIME ZONE 'UTC'))
      INTO rows_found;
    SELECT k.id INTO broken FROM app.audit_chain_check(p_day, chain.workspace_id, true) AS k LIMIT 1;
    workspace_id := chain.workspace_id;
    has_head := head.id IS NOT NULL;
    head_hash := head.head_hash;
    signature := head.signature;
    key_id := head.key_id;
    has_rows := rows_found;
    first_broken := broken;
    RETURN NEXT;
  END LOOP;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.audit_day_chains(p_day date) OWNER TO shoutory_definer;

CREATE FUNCTION app.audit_effective_retention(p_workspace uuid) RETURNS integer
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  months integer;
BEGIN
  IF NOT (coalesce(p_workspace = ANY (app.ws_ids()), false) OR app.principal_kind() = 'job'
          OR prior = 'purge_expired') THEN
    RAISE EXCEPTION 'audit_effective_retention refuses this caller' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'audit_retention', true);
  SELECT greatest(w.audit_retention_months, o.audit_retention_floor_months) INTO months
  FROM app.workspaces AS w JOIN app.organizations AS o ON o.id = w.organization_id
  WHERE w.id = p_workspace;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN months;
END
$$;

ALTER FUNCTION app.audit_effective_retention(p_workspace uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.audit_export_claim(p_export uuid, p_workspace uuid, p_now timestamp with time zone, p_lease_seconds integer) RETURNS TABLE(from_day date, to_day date, object_key text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  e app.audit_exports;
  allowed boolean;
  claimed text;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'audit_export' THEN
    RAISE EXCEPTION 'audit_export_claim: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'audit_export_claim', true);
  SELECT x.* INTO e FROM app.audit_exports AS x WHERE x.id = p_export AND x.workspace_id = p_workspace FOR UPDATE;
  IF FOUND AND (e.state = 'queued' OR (e.state = 'generating' AND e.lease_expires_at < p_now)) THEN
    SELECT EXISTS (
        SELECT 1 FROM app.workspace_members AS m JOIN app.roles AS r ON r.id = m.role_id
        WHERE m.workspace_id = p_workspace AND m.user_id = e.requested_by AND m.status = 'active'
          AND 'audit.read' = ANY (r.permissions))
      OR EXISTS (
        SELECT 1 FROM app.workspaces AS w JOIN app.organization_members AS om ON om.organization_id = w.organization_id
        WHERE w.id = p_workspace AND om.user_id = e.requested_by AND om.org_role IN ('owner', 'admin'))
      INTO allowed;
    IF NOT allowed THEN
      UPDATE app.audit_exports AS x SET state = 'failed', reason = 'not_permitted' WHERE x.id = p_export;
    ELSE
      claimed := 'audit-exports/' || p_workspace::text || '/' || p_export::text || '-' || (e.attempts + 1)::text
        || '.csv';
      UPDATE app.audit_exports AS x SET state = 'generating', attempts = e.attempts + 1, object_key = claimed,
        lease_expires_at = p_now + make_interval(secs => p_lease_seconds) WHERE x.id = p_export;
      RETURN QUERY SELECT e.from_day, e.to_day, claimed;
    END IF;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.audit_export_claim(p_export uuid, p_workspace uuid, p_now timestamp with time zone, p_lease_seconds integer) OWNER TO shoutory_definer;

CREATE FUNCTION app.audit_export_end(p_export uuid, p_workspace uuid, p_claimed text, p_ready boolean, p_reason text, p_rows integer, p_bytes bigint, p_expires_at timestamp with time zone) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  held boolean;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'audit_export' THEN
    RAISE EXCEPTION 'audit_export_end: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'audit_export_end', true);
  UPDATE app.audit_exports AS x SET state = CASE WHEN p_ready THEN 'ready' ELSE 'failed' END, reason = p_reason,
    row_count = p_rows, byte_size = p_bytes, object_key = CASE WHEN p_ready THEN x.object_key END,
    expires_at = p_expires_at
  WHERE x.id = p_export AND x.workspace_id = p_workspace AND x.state = 'generating' AND x.object_key = p_claimed;
  held := FOUND;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN held;
END
$$;

ALTER FUNCTION app.audit_export_end(p_export uuid, p_workspace uuid, p_claimed text, p_ready boolean, p_reason text, p_rows integer, p_bytes bigint, p_expires_at timestamp with time zone) OWNER TO shoutory_definer;

CREATE FUNCTION app.audit_export_keys_named(p_keys text[]) RETURNS TABLE(object_key text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'audit_export' THEN
    RAISE EXCEPTION 'audit_export_keys_named: refused' USING ERRCODE = '42501';
  END IF;
  IF cardinality(p_keys) > 1000 THEN
    RAISE EXCEPTION 'audit_export_keys_named takes at most 1000 keys' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'audit_export_sweep', true);
  RETURN QUERY SELECT e.object_key FROM app.audit_exports AS e WHERE e.object_key = ANY (p_keys);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.audit_export_keys_named(p_keys text[]) OWNER TO shoutory_definer;

CREATE FUNCTION app.audit_export_page(p_export uuid, p_workspace uuid, p_now timestamp with time zone, p_after_at timestamp with time zone, p_after_id uuid, p_limit integer) RETURNS TABLE(id uuid, at timestamp with time zone, actor_kind text, actor_ref text, actor_name text, actor_deleted boolean, action text, resource_kind text, resource_id text, request_id text, metadata jsonb)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $_$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  e app.audit_exports;
  first_day date;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'audit_export' THEN
    RAISE EXCEPTION 'audit_export_page: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'audit_export_page', true);
  SELECT x.* INTO e FROM app.audit_exports AS x
    WHERE x.id = p_export AND x.workspace_id = p_workspace AND x.state = 'generating';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'audit_export_page: refused' USING ERRCODE = '42501';
  END IF;
  first_day := greatest(e.from_day, app.audit_retention_cutoff(p_workspace, p_now));
  RETURN QUERY
    SELECT l.id, l.at, l.actor_kind, l.actor_ref, u.name,
      (l.actor_kind = 'user' AND u.id IS NULL
        AND l.actor_ref ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
      l.action, l.resource_kind, l.resource_id, l.request_id, l.metadata
    FROM app.audit_logs AS l
    LEFT JOIN auth."user" AS u ON l.actor_kind = 'user' AND u.id::text = l.actor_ref
    WHERE l.workspace_id = p_workspace AND l.at >= (first_day::timestamp AT TIME ZONE 'UTC')
      AND l.at < ((e.to_day + 1)::timestamp AT TIME ZONE 'UTC')
      AND (p_after_at IS NULL OR l.at > p_after_at OR (l.at = p_after_at AND l.id > p_after_id))
    ORDER BY l.at, l.id
    LIMIT least(greatest(p_limit, 1), 5000);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$_$;

ALTER FUNCTION app.audit_export_page(p_export uuid, p_workspace uuid, p_now timestamp with time zone, p_after_at timestamp with time zone, p_after_id uuid, p_limit integer) OWNER TO shoutory_definer;

CREATE FUNCTION app.audit_export_remove(p_export uuid, p_workspace uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'audit_export' THEN
    RAISE EXCEPTION 'audit_export_remove: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'audit_export_sweep', true);
  DELETE FROM app.audit_exports AS x WHERE x.id = p_export AND x.workspace_id = p_workspace;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.audit_export_remove(p_export uuid, p_workspace uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.audit_export_request(p_workspace uuid, p_from date, p_to date, p_now timestamp with time zone, p_cap integer, p_lease_seconds integer, p_request_id text, p_ip_hmac bytea) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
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

ALTER FUNCTION app.audit_export_request(p_workspace uuid, p_from date, p_to date, p_now timestamp with time zone, p_cap integer, p_lease_seconds integer, p_request_id text, p_ip_hmac bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.audit_exports_expired(p_now timestamp with time zone, p_limit integer) RETURNS TABLE(id uuid, workspace_id uuid, object_key text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'audit_export' THEN
    RAISE EXCEPTION 'audit_exports_expired: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'audit_export_sweep', true);
  RETURN QUERY
    SELECT e.id, e.workspace_id, e.object_key FROM app.audit_exports AS e
    WHERE (e.state = 'ready' AND e.expires_at < p_now)
      OR (e.state = 'failed' AND e.created_at < p_now - interval '7 days')
    ORDER BY e.id LIMIT least(greatest(p_limit, 1), 500);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.audit_exports_expired(p_now timestamp with time zone, p_limit integer) OWNER TO shoutory_definer;

CREATE FUNCTION app.audit_head_check(p_workspace uuid, p_day date) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    SET statement_timeout TO '10s'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  broken uuid;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'audit_head_close' THEN
    RAISE EXCEPTION 'audit_head_check refuses this caller' USING ERRCODE = '42501';
  END IF;
  SELECT c.id INTO broken FROM app.audit_chain_check(p_day, p_workspace, true) AS c LIMIT 1;
  RETURN broken;
END
$$;

ALTER FUNCTION app.audit_head_check(p_workspace uuid, p_day date) OWNER TO shoutory_definer;

CREATE FUNCTION app.audit_head_sign(p_workspace uuid, p_day date, p_head bytea, p_signature bytea, p_alg text, p_key_id text) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'audit_head_close' THEN
    RAISE EXCEPTION 'audit_head_sign refuses this caller' USING ERRCODE = '42501';
  END IF;
  UPDATE app.audit_heads AS h SET signature = p_signature, alg = p_alg, key_id = p_key_id
  WHERE h.workspace_id IS NOT DISTINCT FROM p_workspace AND h.day = p_day AND h.head_hash = p_head
    AND h.signature IS NULL;
  RETURN FOUND;
END
$$;

ALTER FUNCTION app.audit_head_sign(p_workspace uuid, p_day date, p_head bytea, p_signature bytea, p_alg text, p_key_id text) OWNER TO shoutory_definer;

CREATE FUNCTION app.audit_heads_gone(p_days jsonb, p_now timestamp with time zone) RETURNS TABLE(workspace_id uuid, day date)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  cutoff date;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' THEN
    RAISE EXCEPTION 'audit_heads_gone refuses this caller' USING ERRCODE = '42501';
  END IF;
  IF jsonb_array_length(p_days) > 1000 THEN
    RAISE EXCEPTION 'audit_heads_gone takes at most 1000 days' USING ERRCODE = '22023';
  END IF;
  cutoff := ((p_now AT TIME ZONE 'UTC') - app.audit_longest_window())::date;
  PERFORM set_config('app.job_purpose', 'audit_heads_gone', true);
  RETURN QUERY
    SELECT c.workspace_id, c.day FROM jsonb_to_recordset(p_days) AS c (workspace_id uuid, day date)
    WHERE c.day < cutoff
      AND NOT EXISTS (SELECT 1 FROM app.audit_heads AS h
                      WHERE h.workspace_id IS NOT DISTINCT FROM c.workspace_id AND h.day = c.day)
      AND NOT EXISTS (SELECT 1 FROM app.audit_logs AS l
                      WHERE l.workspace_id IS NOT DISTINCT FROM c.workspace_id
                        AND l.at >= (c.day::timestamp AT TIME ZONE 'UTC')
                        AND l.at < ((c.day + 1)::timestamp AT TIME ZONE 'UTC'));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.audit_heads_gone(p_days jsonb, p_now timestamp with time zone) OWNER TO shoutory_definer;

CREATE FUNCTION app.audit_heads_unsigned(p_cutoff date, p_limit integer, p_after_day date, p_after_workspace uuid) RETURNS TABLE(workspace_id uuid, day date, head_hash bytea)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  zero constant uuid := '00000000-0000-0000-0000-000000000000';
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'audit_head_close' THEN
    RAISE EXCEPTION 'audit_heads_unsigned refuses this caller' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT h.workspace_id, h.day, h.head_hash FROM app.audit_heads AS h
    WHERE h.signature IS NULL AND h.day <= p_cutoff
      AND (p_after_day IS NULL
        OR (h.day, coalesce(h.workspace_id, zero)) > (p_after_day, coalesce(p_after_workspace, zero)))
    ORDER BY h.day, coalesce(h.workspace_id, zero)
    LIMIT least(greatest(p_limit, 1), 5000);
END
$$;

ALTER FUNCTION app.audit_heads_unsigned(p_cutoff date, p_limit integer, p_after_day date, p_after_workspace uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.audit_immutable() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  RAISE EXCEPTION 'app.audit_logs is insert-only (% refused)', TG_OP USING ERRCODE = '55000';
END
$$;

ALTER FUNCTION app.audit_immutable() OWNER TO shoutory_definer;

CREATE FUNCTION app.audit_insert(action text, resource_kind text, resource_id text, request_id text, ip_hmac bytea, metadata jsonb) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  workspace constant uuid := app.write_ws();
  organization constant uuid := app.org();
  kind constant text := app.principal_kind();
  principal constant uuid := app.principal_id();
BEGIN
  IF workspace IS NULL OR NOT (workspace = ANY (app.ws_ids())) OR organization IS NULL OR kind IS NULL
     OR principal IS NULL THEN
    RAISE EXCEPTION 'audit_insert refuses this caller' USING ERRCODE = '42501';
  END IF;
  PERFORM app.audit_append(workspace, organization, kind, principal::text, audit_insert.action,
    audit_insert.resource_kind, audit_insert.resource_id, audit_insert.request_id, audit_insert.ip_hmac,
    coalesce(audit_insert.metadata, '{}'));
END
$$;

ALTER FUNCTION app.audit_insert(action text, resource_kind text, resource_id text, request_id text, ip_hmac bytea, metadata jsonb) OWNER TO shoutory_definer;

CREATE FUNCTION app.audit_insert_instance(action text, actor_kind text, actor_ref text, request_id text, ip_hmac bytea, metadata jsonb) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
BEGIN
  PERFORM app.audit_append(NULL, NULL, audit_insert_instance.actor_kind, audit_insert_instance.actor_ref,
    audit_insert_instance.action, audit_insert_instance.actor_kind, audit_insert_instance.actor_ref,
    audit_insert_instance.request_id, audit_insert_instance.ip_hmac, coalesce(audit_insert_instance.metadata, '{}'));
END
$$;

ALTER FUNCTION app.audit_insert_instance(action text, actor_kind text, actor_ref text, request_id text, ip_hmac bytea, metadata jsonb) OWNER TO shoutory_definer;

CREATE FUNCTION app.audit_longest_window() RETURNS interval
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  window_of interval;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' AND prior IS DISTINCT FROM 'purge_expired' THEN
    RAISE EXCEPTION 'audit_longest_window refuses this caller' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'purge_expired', true);
  SELECT coalesce(make_interval(months => max(app.audit_effective_retention(w.id))),
    (SELECT k.retain FROM app.retention_classes AS k WHERE k.class = 'audit_logs')) INTO window_of
  FROM app.workspaces AS w;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN window_of;
END
$$;

ALTER FUNCTION app.audit_longest_window() OWNER TO shoutory_definer;

CREATE FUNCTION app.audit_org_log(p_org uuid, p_limit integer, p_cursor uuid, p_now timestamp with time zone, p_actor text, p_action text, p_resource_kind text, p_resource_id text, p_from date, p_to date) RETURNS TABLE(id uuid, at timestamp with time zone, workspace_id uuid, actor_kind text, actor_ref text, actor_name text, actor_deleted boolean, action text, resource_kind text, resource_id text, request_id text, metadata jsonb)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    SET statement_timeout TO '10s'
    AS $_$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  kind text;
  floor_months integer;
  spaces uuid[];
BEGIN
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'audit_org_log: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'audit_org_log', true);
  SELECT o.type, o.audit_retention_floor_months INTO kind, floor_months
    FROM app.organizations AS o JOIN app.organization_members AS m ON m.organization_id = o.id
    WHERE o.id = p_org AND m.user_id = caller AND m.org_role IN ('owner', 'admin');
  IF NOT FOUND OR kind = 'personal' THEN
    RAISE EXCEPTION 'audit_org_log: refused' USING ERRCODE = '42501';
  END IF;
  SELECT array_agg(s.id) INTO spaces FROM (
    SELECT w.id FROM app.workspaces AS w WHERE w.organization_id = p_org LIMIT 501) AS s;
  IF cardinality(spaces) > 500 THEN
    RAISE EXCEPTION 'audit_org_log: too_many_workspaces' USING ERRCODE = '54000';
  END IF;
  RETURN QUERY
    SELECT l.id, l.at, l.workspace_id, l.actor_kind, l.actor_ref, u.name,
      (l.actor_kind = 'user' AND u.id IS NULL
        AND l.actor_ref ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
      l.action, l.resource_kind, l.resource_id, l.request_id, l.metadata
    FROM app.audit_logs AS l
    LEFT JOIN app.workspaces AS w ON w.id = l.workspace_id
    LEFT JOIN auth."user" AS u ON l.actor_kind = 'user' AND u.id::text = l.actor_ref
    LEFT JOIN app.audit_logs AS c ON c.id = p_cursor
      AND (c.workspace_id = ANY (spaces) OR (c.workspace_id IS NULL AND c.organization_id = p_org))
    WHERE (l.workspace_id = ANY (spaces) OR (l.workspace_id IS NULL AND l.organization_id = p_org))
      AND l.at >= (((p_now AT TIME ZONE 'UTC')::date
        - make_interval(months => greatest(coalesce(w.audit_retention_months, floor_months), floor_months)))::timestamp
        AT TIME ZONE 'UTC')
      AND (p_cursor IS NULL OR (c.id IS NOT NULL AND (l.at < c.at OR (l.at = c.at AND l.id < c.id))))
      AND (p_actor IS NULL OR l.actor_ref = p_actor)
      AND (p_action IS NULL OR l.action = p_action)
      AND (p_resource_kind IS NULL OR l.resource_kind = p_resource_kind)
      AND (p_resource_id IS NULL OR l.resource_id = p_resource_id)
      AND (p_from IS NULL OR l.at >= (p_from::timestamp AT TIME ZONE 'UTC'))
      AND (p_to IS NULL OR l.at < ((p_to + 1)::timestamp AT TIME ZONE 'UTC'))
    ORDER BY l.at DESC, l.id DESC
    LIMIT least(greatest(p_limit, 1), 100);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$_$;

ALTER FUNCTION app.audit_org_log(p_org uuid, p_limit integer, p_cursor uuid, p_now timestamp with time zone, p_actor text, p_action text, p_resource_kind text, p_resource_id text, p_from date, p_to date) OWNER TO shoutory_definer;

CREATE FUNCTION app.audit_retention_cutoff(p_workspace uuid, p_now timestamp with time zone) RETURNS date
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
  SELECT ((p_now AT TIME ZONE 'UTC')::date - make_interval(months => app.audit_effective_retention(p_workspace)))::date
$$;

ALTER FUNCTION app.audit_retention_cutoff(p_workspace uuid, p_now timestamp with time zone) OWNER TO shoutory_definer;

CREATE FUNCTION app.audit_retention_floor_get(p_org uuid) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  months integer;
BEGIN
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'audit_retention_floor_get: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'audit_retention_floor_get', true);
  SELECT o.audit_retention_floor_months INTO months
    FROM app.organizations AS o
    JOIN app.organization_members AS m ON m.organization_id = o.id
    WHERE o.id = p_org AND m.user_id = caller AND m.org_role IN ('owner', 'admin');
  IF months IS NULL THEN
    RAISE EXCEPTION 'audit_retention_floor_get: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN months;
END
$$;

ALTER FUNCTION app.audit_retention_floor_get(p_org uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.audit_retention_floor_set(p_org uuid, p_months integer, p_request_id text, p_ip_hmac bytea) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  previous integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'audit_retention_floor_set', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' OR NOT EXISTS (
    SELECT 1 FROM app.organization_members AS m
    WHERE m.organization_id = p_org AND m.user_id = caller AND m.org_role = 'owner') THEN
    RAISE EXCEPTION 'audit_retention_floor_set: refused' USING ERRCODE = '42501';
  END IF;
  IF p_months IS NULL OR p_months NOT BETWEEN 12 AND 84 THEN
    RAISE EXCEPTION 'audit_retention_floor_set: out_of_bounds' USING ERRCODE = '22023';
  END IF;
  SELECT o.audit_retention_floor_months INTO previous FROM app.organizations AS o WHERE o.id = p_org FOR NO KEY UPDATE;
  IF p_months <> previous THEN
    UPDATE app.organizations AS o SET audit_retention_floor_months = p_months WHERE o.id = p_org;
    PERFORM app.audit_append(NULL, p_org, 'user', caller::text, 'audit.retention_changed', 'organization',
      p_org::text, p_request_id, p_ip_hmac, jsonb_build_object('months', p_months, 'previous', previous));
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.audit_retention_floor_set(p_org uuid, p_months integer, p_request_id text, p_ip_hmac bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.audit_retention_get(p_workspace uuid) RETURNS TABLE(months integer, floor_months integer, effective_months integer)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF NOT coalesce(p_workspace = ANY (app.ws_ids()), false) THEN
    RAISE EXCEPTION 'audit_retention_get: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'audit_retention', true);
  RETURN QUERY
    SELECT w.audit_retention_months, o.audit_retention_floor_months,
      greatest(w.audit_retention_months, o.audit_retention_floor_months)
    FROM app.workspaces AS w JOIN app.organizations AS o ON o.id = w.organization_id
    WHERE w.id = p_workspace;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.audit_retention_get(p_workspace uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.audit_retention_set(p_workspace uuid, p_months integer, p_request_id text, p_ip_hmac bytea) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  cur record;
BEGIN
  PERFORM set_config('app.job_purpose', 'audit_retention_set', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'audit_retention_set: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM app.tenancy_enter('audit_retention_set', p_workspace, caller, 4);
  IF p_months IS NULL OR p_months NOT BETWEEN 12 AND 84 THEN
    RAISE EXCEPTION 'audit_retention_set: out_of_bounds' USING ERRCODE = '22023';
  END IF;
  SELECT w.organization_id, w.audit_retention_months AS months, o.audit_retention_floor_months AS floor_months
    INTO cur FROM app.workspaces AS w JOIN app.organizations AS o ON o.id = w.organization_id
    WHERE w.id = p_workspace;
  IF p_months < cur.floor_months THEN
    RAISE EXCEPTION 'audit_retention_set: below_floor' USING ERRCODE = 'SH422';
  END IF;
  IF p_months <> cur.months THEN
    UPDATE app.workspaces AS w SET audit_retention_months = p_months WHERE w.id = p_workspace;
    PERFORM app.audit_append(p_workspace, cur.organization_id, 'user', caller::text, 'audit.retention_changed',
      'workspace', p_workspace::text, p_request_id, p_ip_hmac,
      jsonb_build_object('months', p_months, 'previous', cur.months));
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.audit_retention_set(p_workspace uuid, p_months integer, p_request_id text, p_ip_hmac bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.audit_verify_day(p_workspace uuid, p_day date) RETURNS TABLE(has_head boolean, head_hash bytea, signature bytea, alg text, key_id text, has_rows boolean, first_broken uuid)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    SET statement_timeout TO '10s'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  head app.audit_heads;
  rows_found boolean;
  broken uuid;
BEGIN
  IF NOT coalesce(p_workspace = ANY (app.ws_ids()), false) THEN
    RAISE EXCEPTION 'audit_verify_day refuses this caller' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'audit_verify', true);
  SELECT * INTO head FROM app.audit_heads AS h WHERE h.workspace_id = p_workspace AND h.day = p_day;
  SELECT EXISTS (
    SELECT 1 FROM app.audit_logs AS l
    WHERE l.workspace_id = p_workspace AND l.at >= (p_day::timestamp AT TIME ZONE 'UTC')
      AND l.at < ((p_day + 1)::timestamp AT TIME ZONE 'UTC')) INTO rows_found;
  SELECT c.id INTO broken FROM app.audit_chain_check(p_day, p_workspace, true) AS c LIMIT 1;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN QUERY SELECT head.id IS NOT NULL, head.head_hash, head.signature, head.alg, head.key_id, rows_found, broken;
END
$$;

ALTER FUNCTION app.audit_verify_day(p_workspace uuid, p_day date) OWNER TO shoutory_definer;

RESET ROLE;
CREATE TABLE app.audit_exports (
    id uuid DEFAULT uuidv7() NOT NULL,
    workspace_id uuid NOT NULL,
    requested_by uuid NOT NULL,
    from_day date NOT NULL,
    to_day date NOT NULL,
    state text NOT NULL,
    reason text,
    row_count integer,
    byte_size bigint,
    object_key text,
    lease_expires_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone NOT NULL,
    expires_at timestamp with time zone,
    attempts integer DEFAULT 0 NOT NULL,
    CONSTRAINT audit_exports_days_ordered CHECK ((to_day >= from_day)),
    CONSTRAINT audit_exports_object_key_check CHECK ((char_length(object_key) <= 256)),
    CONSTRAINT audit_exports_reason_check CHECK ((reason = ANY (ARRAY['limit_reached'::text, 'not_permitted'::text, 'lease_expired'::text, 'failed'::text]))),
    CONSTRAINT audit_exports_state_check CHECK ((state = ANY (ARRAY['queued'::text, 'generating'::text, 'ready'::text, 'failed'::text])))
);

ALTER TABLE ONLY app.audit_exports FORCE ROW LEVEL SECURITY;

ALTER TABLE app.audit_exports OWNER TO shoutory_owner;

SET ROLE shoutory_definer;
CREATE TABLE app.audit_heads (
    id uuid DEFAULT uuidv7() NOT NULL,
    workspace_id uuid,
    day date NOT NULL,
    head_hash bytea NOT NULL,
    signature bytea,
    alg text,
    key_id text,
    CONSTRAINT audit_heads_head_hash_check CHECK ((octet_length(head_hash) = 32)),
    CONSTRAINT audit_heads_signature_shape CHECK (((signature IS NULL) OR ((octet_length(signature) = 64) AND (alg = 'ed25519'::text) AND (key_id ~ '^[a-z0-9-]{1,32}$'::text))))
);

ALTER TABLE ONLY app.audit_heads FORCE ROW LEVEL SECURITY;

ALTER TABLE app.audit_heads OWNER TO shoutory_definer;

CREATE TABLE app.audit_logs (
    id uuid DEFAULT uuidv7() NOT NULL,
    at timestamp with time zone NOT NULL,
    workspace_id uuid,
    organization_id uuid,
    actor_kind text NOT NULL,
    actor_ref text NOT NULL,
    action text NOT NULL,
    resource_kind text NOT NULL,
    resource_id text NOT NULL,
    request_id text,
    ip_hmac bytea,
    metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    prev_hash bytea NOT NULL,
    hash bytea NOT NULL,
    CONSTRAINT audit_logs_action_check CHECK (((action ~ '^[a-z]+(\.[a-z_]+)+$'::text) AND (char_length(action) <= 64))),
    CONSTRAINT audit_logs_actor_kind_check CHECK (((char_length(actor_kind) >= 1) AND (char_length(actor_kind) <= 32))),
    CONSTRAINT audit_logs_actor_ref_check CHECK (((char_length(actor_ref) >= 1) AND (char_length(actor_ref) <= 128))),
    CONSTRAINT audit_logs_hash_check CHECK ((octet_length(hash) = 32)),
    CONSTRAINT audit_logs_ip_hmac_check CHECK ((octet_length(ip_hmac) <= 64)),
    CONSTRAINT audit_logs_metadata_check CHECK ((octet_length((metadata)::text) <= 16384)),
    CONSTRAINT audit_logs_prev_hash_check CHECK ((octet_length(prev_hash) = 32)),
    CONSTRAINT audit_logs_request_id_check CHECK ((char_length(request_id) <= 128)),
    CONSTRAINT audit_logs_resource_id_check CHECK (((char_length(resource_id) >= 1) AND (char_length(resource_id) <= 128))),
    CONSTRAINT audit_logs_resource_kind_check CHECK (((char_length(resource_kind) >= 1) AND (char_length(resource_kind) <= 64)))
)
PARTITION BY RANGE (at);

ALTER TABLE ONLY app.audit_logs FORCE ROW LEVEL SECURITY;

ALTER TABLE app.audit_logs OWNER TO shoutory_definer;

RESET ROLE;
ALTER TABLE ONLY app.audit_exports
    ADD CONSTRAINT audit_exports_pkey PRIMARY KEY (id);

SET ROLE shoutory_definer;
ALTER TABLE ONLY app.audit_heads
    ADD CONSTRAINT audit_heads_pkey PRIMARY KEY (id);

ALTER TABLE ONLY app.audit_heads
    ADD CONSTRAINT audit_heads_workspace_day_key UNIQUE NULLS NOT DISTINCT (workspace_id, day);

ALTER TABLE ONLY app.audit_logs
    ADD CONSTRAINT audit_logs_pkey PRIMARY KEY (at, id);

RESET ROLE;
CREATE UNIQUE INDEX audit_exports_in_flight_key ON app.audit_exports USING btree (workspace_id) WHERE (state = ANY (ARRAY['queued'::text, 'generating'::text]));

SET ROLE shoutory_definer;
CREATE TRIGGER audit_logs_immutable BEFORE DELETE OR UPDATE ON app.audit_logs FOR EACH ROW EXECUTE FUNCTION app.audit_immutable();

ALTER TABLE app.audit_logs ENABLE ALWAYS TRIGGER audit_logs_immutable;

CREATE TRIGGER audit_logs_no_truncate BEFORE TRUNCATE ON app.audit_logs FOR EACH STATEMENT EXECUTE FUNCTION app.audit_immutable();

ALTER TABLE app.audit_logs ENABLE ALWAYS TRIGGER audit_logs_no_truncate;

RESET ROLE;
ALTER TABLE ONLY app.audit_exports
    ADD CONSTRAINT audit_exports_requested_by_fkey FOREIGN KEY (requested_by) REFERENCES auth."user"(id) ON DELETE CASCADE;

ALTER TABLE ONLY app.audit_exports
    ADD CONSTRAINT audit_exports_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES app.workspaces(id) ON DELETE CASCADE;

SET ROLE shoutory_definer;
CREATE POLICY audit_append_insert ON app.audit_heads FOR INSERT TO shoutory_definer WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'audit_append'::text));

CREATE POLICY audit_append_insert ON app.audit_logs FOR INSERT TO shoutory_definer WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'audit_append'::text));

CREATE POLICY audit_append_select ON app.audit_heads FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'audit_append'::text));

CREATE POLICY audit_append_update ON app.audit_heads FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'audit_append'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'audit_append'::text));

CREATE POLICY audit_chain_check_select ON app.audit_heads FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'audit_chain_check'::text));

CREATE POLICY audit_chain_check_select ON app.audit_logs FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'audit_chain_check'::text));

CREATE POLICY audit_day_chains_select ON app.audit_heads FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'audit_day_chains'::text));

CREATE POLICY audit_day_chains_select ON app.audit_logs FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'audit_day_chains'::text));

RESET ROLE;
CREATE POLICY audit_export_claim_select ON app.audit_exports FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'audit_export_claim'::text));

CREATE POLICY audit_export_claim_update ON app.audit_exports FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'audit_export_claim'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'audit_export_claim'::text));

CREATE POLICY audit_export_end_select ON app.audit_exports FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'audit_export_end'::text));

CREATE POLICY audit_export_end_update ON app.audit_exports FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'audit_export_end'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'audit_export_end'::text));

CREATE POLICY audit_export_page_select ON app.audit_exports FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'audit_export_page'::text));

SET ROLE shoutory_definer;
CREATE POLICY audit_export_page_select ON app.audit_logs FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'audit_export_page'::text));

RESET ROLE;
CREATE POLICY audit_export_request_insert ON app.audit_exports FOR INSERT TO shoutory_definer WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'audit_export_request'::text));

CREATE POLICY audit_export_request_select ON app.audit_exports FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'audit_export_request'::text));

SET ROLE shoutory_definer;
CREATE POLICY audit_export_request_select ON app.audit_logs FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'audit_export_request'::text));

RESET ROLE;
CREATE POLICY audit_export_request_update ON app.audit_exports FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'audit_export_request'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'audit_export_request'::text));

CREATE POLICY audit_export_sweep_delete ON app.audit_exports FOR DELETE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'audit_export_sweep'::text));

CREATE POLICY audit_export_sweep_select ON app.audit_exports FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'audit_export_sweep'::text));

ALTER TABLE app.audit_exports ENABLE ROW LEVEL SECURITY;

SET ROLE shoutory_definer;
CREATE POLICY audit_head_close_select ON app.audit_heads FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'audit_head_close'::text));

CREATE POLICY audit_head_close_update ON app.audit_heads FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'audit_head_close'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'audit_head_close'::text));

ALTER TABLE app.audit_heads ENABLE ROW LEVEL SECURITY;

CREATE POLICY audit_heads_gone_select ON app.audit_heads FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'audit_heads_gone'::text));

CREATE POLICY audit_heads_gone_select ON app.audit_logs FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'audit_heads_gone'::text));

ALTER TABLE app.audit_logs ENABLE ROW LEVEL SECURITY;

CREATE POLICY audit_org_log_select ON app.audit_logs FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'audit_org_log'::text));

CREATE POLICY audit_verify_select ON app.audit_heads FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'audit_verify'::text));

CREATE POLICY audit_verify_select ON app.audit_logs FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'audit_verify'::text));

RESET ROLE;
CREATE POLICY portal_restrictive ON app.audit_exports AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

SET ROLE shoutory_definer;
CREATE POLICY portal_restrictive ON app.audit_logs AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY purge_expired_delete ON app.audit_heads FOR DELETE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'purge_expired'::text));

CREATE POLICY purge_expired_select ON app.audit_heads FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'purge_expired'::text));

RESET ROLE;
CREATE POLICY purge_rows_delete ON app.audit_exports FOR DELETE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'purge_rows'::text));

CREATE POLICY purge_rows_select ON app.audit_exports FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'purge_rows'::text));

SET ROLE shoutory_definer;
CREATE POLICY user_export_read_select ON app.audit_logs FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'user_export_read'::text));

RESET ROLE;
CREATE POLICY w_select ON app.audit_exports FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

SET ROLE shoutory_definer;
CREATE POLICY w_select ON app.audit_logs FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

REVOKE ALL ON FUNCTION app.audit_actor_labels(p_ids uuid[]) FROM PUBLIC;
GRANT ALL ON FUNCTION app.audit_actor_labels(p_ids uuid[]) TO shoutory_app;

REVOKE ALL ON FUNCTION app.audit_append(workspace_id uuid, organization_id uuid, actor_kind text, actor_ref text, action text, resource_kind text, resource_id text, request_id text, ip_hmac bytea, metadata jsonb) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.audit_chain_check(day date, only_workspace uuid, scoped boolean) FROM PUBLIC;
GRANT ALL ON FUNCTION app.audit_chain_check(day date, only_workspace uuid, scoped boolean) TO shoutory_owner;

REVOKE ALL ON FUNCTION app.audit_day_chains(p_day date) FROM PUBLIC;
GRANT ALL ON FUNCTION app.audit_day_chains(p_day date) TO shoutory_owner;

REVOKE ALL ON FUNCTION app.audit_effective_retention(p_workspace uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.audit_effective_retention(p_workspace uuid) TO shoutory_app;
GRANT ALL ON FUNCTION app.audit_effective_retention(p_workspace uuid) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.audit_export_claim(p_export uuid, p_workspace uuid, p_now timestamp with time zone, p_lease_seconds integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.audit_export_claim(p_export uuid, p_workspace uuid, p_now timestamp with time zone, p_lease_seconds integer) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.audit_export_end(p_export uuid, p_workspace uuid, p_claimed text, p_ready boolean, p_reason text, p_rows integer, p_bytes bigint, p_expires_at timestamp with time zone) FROM PUBLIC;
GRANT ALL ON FUNCTION app.audit_export_end(p_export uuid, p_workspace uuid, p_claimed text, p_ready boolean, p_reason text, p_rows integer, p_bytes bigint, p_expires_at timestamp with time zone) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.audit_export_keys_named(p_keys text[]) FROM PUBLIC;
GRANT ALL ON FUNCTION app.audit_export_keys_named(p_keys text[]) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.audit_export_page(p_export uuid, p_workspace uuid, p_now timestamp with time zone, p_after_at timestamp with time zone, p_after_id uuid, p_limit integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.audit_export_page(p_export uuid, p_workspace uuid, p_now timestamp with time zone, p_after_at timestamp with time zone, p_after_id uuid, p_limit integer) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.audit_export_remove(p_export uuid, p_workspace uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.audit_export_remove(p_export uuid, p_workspace uuid) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.audit_export_request(p_workspace uuid, p_from date, p_to date, p_now timestamp with time zone, p_cap integer, p_lease_seconds integer, p_request_id text, p_ip_hmac bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.audit_export_request(p_workspace uuid, p_from date, p_to date, p_now timestamp with time zone, p_cap integer, p_lease_seconds integer, p_request_id text, p_ip_hmac bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.audit_exports_expired(p_now timestamp with time zone, p_limit integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.audit_exports_expired(p_now timestamp with time zone, p_limit integer) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.audit_head_check(p_workspace uuid, p_day date) FROM PUBLIC;
GRANT ALL ON FUNCTION app.audit_head_check(p_workspace uuid, p_day date) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.audit_head_sign(p_workspace uuid, p_day date, p_head bytea, p_signature bytea, p_alg text, p_key_id text) FROM PUBLIC;
GRANT ALL ON FUNCTION app.audit_head_sign(p_workspace uuid, p_day date, p_head bytea, p_signature bytea, p_alg text, p_key_id text) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.audit_heads_gone(p_days jsonb, p_now timestamp with time zone) FROM PUBLIC;
GRANT ALL ON FUNCTION app.audit_heads_gone(p_days jsonb, p_now timestamp with time zone) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.audit_heads_unsigned(p_cutoff date, p_limit integer, p_after_day date, p_after_workspace uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.audit_heads_unsigned(p_cutoff date, p_limit integer, p_after_day date, p_after_workspace uuid) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.audit_immutable() FROM PUBLIC;

REVOKE ALL ON FUNCTION app.audit_insert(action text, resource_kind text, resource_id text, request_id text, ip_hmac bytea, metadata jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION app.audit_insert(action text, resource_kind text, resource_id text, request_id text, ip_hmac bytea, metadata jsonb) TO shoutory_app;

REVOKE ALL ON FUNCTION app.audit_insert_instance(action text, actor_kind text, actor_ref text, request_id text, ip_hmac bytea, metadata jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION app.audit_insert_instance(action text, actor_kind text, actor_ref text, request_id text, ip_hmac bytea, metadata jsonb) TO shoutory_auth;

REVOKE ALL ON FUNCTION app.audit_longest_window() FROM PUBLIC;
GRANT ALL ON FUNCTION app.audit_longest_window() TO shoutory_worker;

REVOKE ALL ON FUNCTION app.audit_org_log(p_org uuid, p_limit integer, p_cursor uuid, p_now timestamp with time zone, p_actor text, p_action text, p_resource_kind text, p_resource_id text, p_from date, p_to date) FROM PUBLIC;
GRANT ALL ON FUNCTION app.audit_org_log(p_org uuid, p_limit integer, p_cursor uuid, p_now timestamp with time zone, p_actor text, p_action text, p_resource_kind text, p_resource_id text, p_from date, p_to date) TO shoutory_app;

REVOKE ALL ON FUNCTION app.audit_retention_cutoff(p_workspace uuid, p_now timestamp with time zone) FROM PUBLIC;
GRANT ALL ON FUNCTION app.audit_retention_cutoff(p_workspace uuid, p_now timestamp with time zone) TO shoutory_app;
GRANT ALL ON FUNCTION app.audit_retention_cutoff(p_workspace uuid, p_now timestamp with time zone) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.audit_retention_floor_get(p_org uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.audit_retention_floor_get(p_org uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.audit_retention_floor_set(p_org uuid, p_months integer, p_request_id text, p_ip_hmac bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.audit_retention_floor_set(p_org uuid, p_months integer, p_request_id text, p_ip_hmac bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.audit_retention_get(p_workspace uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.audit_retention_get(p_workspace uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.audit_retention_set(p_workspace uuid, p_months integer, p_request_id text, p_ip_hmac bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.audit_retention_set(p_workspace uuid, p_months integer, p_request_id text, p_ip_hmac bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.audit_verify_day(p_workspace uuid, p_day date) FROM PUBLIC;
GRANT ALL ON FUNCTION app.audit_verify_day(p_workspace uuid, p_day date) TO shoutory_app;

RESET ROLE;
GRANT SELECT ON TABLE app.audit_exports TO shoutory_app;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE app.audit_exports TO shoutory_definer;

SET ROLE shoutory_definer;
GRANT SELECT ON TABLE app.audit_logs TO shoutory_app;

RESET ROLE;