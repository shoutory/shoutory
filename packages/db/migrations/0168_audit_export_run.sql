-- The export run: the claim names the file in the row (so a lost run's file can be found), the requester is re-checked for
-- the audit.read permission itself (a role that holds it, or an owner or admin of the organization), the page applies the
-- retention in force at run time, ending a run says whether the run still held the export, and two requests at once
-- end in one conflict instead of a unique violation.
SET ROLE shoutory_definer;

DROP FUNCTION app.audit_export_claim(uuid, uuid, timestamptz, integer);
CREATE FUNCTION app.audit_export_claim(p_export uuid, p_workspace uuid, p_now timestamptz, p_lease_seconds integer)
RETURNS TABLE (from_day date, to_day date, object_key text)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  e app.audit_exports;
  allowed boolean;
  key constant text := 'audit-exports/' || p_workspace::text || '/' || p_export::text || '.csv';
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
      UPDATE app.audit_exports AS x SET state = 'generating', object_key = key,
        lease_expires_at = p_now + make_interval(secs => p_lease_seconds) WHERE x.id = p_export;
      RETURN QUERY SELECT e.from_day, e.to_day, key;
    END IF;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

DROP FUNCTION app.audit_export_page(uuid, uuid, timestamptz, uuid, integer);
CREATE FUNCTION app.audit_export_page(
  p_export uuid, p_workspace uuid, p_now timestamptz, p_after_at timestamptz, p_after_id uuid, p_limit integer)
RETURNS TABLE (
  id uuid, at timestamptz, actor_kind text, actor_ref text, actor_name text, actor_deleted boolean, action text,
  resource_kind text, resource_id text, request_id text, metadata jsonb)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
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
$$;

DROP FUNCTION app.audit_export_end(uuid, uuid, boolean, text, integer, bigint, text, timestamptz);
CREATE FUNCTION app.audit_export_end(
  p_export uuid, p_workspace uuid, p_ready boolean, p_reason text, p_rows integer, p_bytes bigint, p_key text,
  p_expires_at timestamptz)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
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
    row_count = p_rows, byte_size = p_bytes, object_key = p_key, expires_at = p_expires_at
  WHERE x.id = p_export AND x.workspace_id = p_workspace AND x.state = 'generating';
  held := FOUND;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN held;
END
$$;

-- The ids, of those named, that still have an export row.
CREATE FUNCTION app.audit_exports_present(p_ids uuid[])
RETURNS TABLE (id uuid)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'audit_export' THEN
    RAISE EXCEPTION 'audit_exports_present: refused' USING ERRCODE = '42501';
  END IF;
  IF cardinality(p_ids) > 1000 THEN
    RAISE EXCEPTION 'audit_exports_present takes at most 1000 ids' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'audit_export_sweep', true);
  RETURN QUERY SELECT e.id FROM app.audit_exports AS e WHERE e.id = ANY (p_ids);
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
  PERFORM app.tenancy_enter('audit_export_request', p_workspace, caller, 4);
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

REVOKE ALL ON FUNCTION app.audit_export_claim(uuid, uuid, timestamptz, integer),
  app.audit_export_page(uuid, uuid, timestamptz, timestamptz, uuid, integer),
  app.audit_export_end(uuid, uuid, boolean, text, integer, bigint, text, timestamptz),
  app.audit_exports_present(uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.audit_export_claim(uuid, uuid, timestamptz, integer),
  app.audit_export_page(uuid, uuid, timestamptz, timestamptz, uuid, integer),
  app.audit_export_end(uuid, uuid, boolean, text, integer, bigint, text, timestamptz),
  app.audit_exports_present(uuid[]) TO shoutory_worker;

RESET ROLE;
