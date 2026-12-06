-- Reading and changing how long the audit trail is kept, and reading the trail of a whole organization. A change
-- needs an admin of the workspace (or an owner of the organization for the floor) and writes one audit row; the
-- organization log is read by the organization's owners and admins only.
CALL app.grant_purposes('workspaces', 'SELECT', ARRAY['audit_retention_set', 'audit_org_log']);
CALL app.grant_purposes('workspaces', 'UPDATE', ARRAY['audit_retention_set']);
CALL app.grant_purposes('organizations', 'SELECT',
  ARRAY['audit_retention_set', 'audit_retention_floor_set', 'audit_org_log']);
CALL app.grant_purposes('organizations', 'UPDATE', ARRAY['audit_retention_set', 'audit_retention_floor_set']);
CALL app.grant_purposes('workspace_members', 'SELECT', ARRAY['audit_retention_set']);
CALL app.grant_purposes('organization_members', 'SELECT',
  ARRAY['audit_retention_set', 'audit_retention_floor_set', 'audit_org_log']);
CALL app.grant_purposes('roles', 'SELECT', ARRAY['audit_retention_set']);

GRANT UPDATE (audit_retention_months) ON app.workspaces TO shoutory_definer;
GRANT UPDATE (audit_retention_floor_months) ON app.organizations TO shoutory_definer;

SET ROLE shoutory_definer;

CREATE POLICY audit_org_log_select ON app.audit_logs FOR SELECT TO shoutory_definer
  USING ((SELECT app.job_purpose()) = 'audit_org_log');

CREATE FUNCTION app.audit_retention_get(p_workspace uuid)
RETURNS TABLE (months integer, floor_months integer, effective_months integer)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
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

-- An admin of the workspace sets its own window within the bounds, never under the organization's floor.
CREATE FUNCTION app.audit_retention_set(p_workspace uuid, p_months integer, p_request_id text, p_ip_hmac bytea)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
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

-- Only an owner of the organization sets the shortest window any of its workspaces may keep. The change is an
-- organization-scoped row that the organization log returns.
CREATE FUNCTION app.audit_retention_floor_set(p_org uuid, p_months integer, p_request_id text, p_ip_hmac bytea)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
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

-- The rows of every workspace of an organization and the rows written for the organization itself, newest first,
-- for one of its owners or admins. A personal organization has none; one with more than 500 workspaces is refused.
CREATE FUNCTION app.audit_org_log(p_org uuid, p_limit integer, p_cursor uuid, p_now timestamptz)
RETURNS TABLE (
  id uuid, at timestamptz, workspace_id uuid, actor_kind text, actor_ref text, actor_name text,
  actor_deleted boolean, action text, resource_kind text, resource_id text, request_id text, metadata jsonb)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
SET statement_timeout = '10s'
AS $$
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
      (l.actor_kind = 'user' AND u.id IS NULL AND l.actor_ref ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
      l.action, l.resource_kind, l.resource_id, l.request_id, l.metadata
    FROM app.audit_logs AS l
    LEFT JOIN app.workspaces AS w ON w.id = l.workspace_id
    LEFT JOIN auth."user" AS u ON l.actor_kind = 'user' AND u.id::text = l.actor_ref
    LEFT JOIN app.audit_logs AS c ON c.id = p_cursor
      AND (c.workspace_id = ANY (spaces) OR (c.workspace_id IS NULL AND c.organization_id = p_org))
    WHERE (l.workspace_id = ANY (spaces) OR (l.workspace_id IS NULL AND l.organization_id = p_org))
      AND l.at >= (((p_now AT TIME ZONE 'UTC')::date
        - make_interval(months => greatest(coalesce(w.audit_retention_months, 24), floor_months)))::timestamp
        AT TIME ZONE 'UTC')
      AND (p_cursor IS NULL OR (c.id IS NOT NULL AND (l.at < c.at OR (l.at = c.at AND l.id < c.id))))
    ORDER BY l.at DESC, l.id DESC
    LIMIT least(greatest(p_limit, 1), 100);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

REVOKE ALL ON FUNCTION app.audit_retention_get(uuid), app.audit_retention_set(uuid, integer, text, bytea),
  app.audit_retention_floor_set(uuid, integer, text, bytea),
  app.audit_org_log(uuid, integer, uuid, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.audit_retention_get(uuid), app.audit_retention_set(uuid, integer, text, bytea),
  app.audit_retention_floor_set(uuid, integer, text, bytea),
  app.audit_org_log(uuid, integer, uuid, timestamptz) TO shoutory_app;

RESET ROLE;
