-- The organization log takes the same filters as a workspace's: person, action, resource and a range of UTC days.
-- The window of an entry written for the organization itself is the organization's floor, and a workspace's entry is
-- hidden by the window of its own workspace.
SET ROLE shoutory_definer;

DROP FUNCTION app.audit_org_log(uuid, integer, uuid, timestamptz);

CREATE FUNCTION app.audit_org_log(
  p_org uuid, p_limit integer, p_cursor uuid, p_now timestamptz, p_actor text, p_action text, p_resource_kind text,
  p_resource_id text, p_from date, p_to date)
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
$$;

REVOKE ALL ON FUNCTION app.audit_org_log(uuid, integer, uuid, timestamptz, text, text, text, text, date, date)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.audit_org_log(uuid, integer, uuid, timestamptz, text, text, text, text, date, date)
  TO shoutory_app;

RESET ROLE;
