-- Reading the organization's retention floor, for the organization's owners and admins: the floor control of the
-- organization audit log shows the saved value before it is changed.
CALL app.grant_purposes('organizations', 'SELECT', ARRAY['audit_retention_floor_get']);
CALL app.grant_purposes('organization_members', 'SELECT', ARRAY['audit_retention_floor_get']);

SET ROLE shoutory_definer;

CREATE FUNCTION app.audit_retention_floor_get(p_org uuid)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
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

REVOKE ALL ON FUNCTION app.audit_retention_floor_get(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.audit_retention_floor_get(uuid) TO shoutory_app;

RESET ROLE;
