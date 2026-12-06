-- A custom role ranks at the highest tier of its codes, never above 4 and never as an Owner, so the definers that
-- compare a rank keep working and a custom role is never refused by a definer its route admits. A built-in role keeps
-- its weight; an owner or admin of the organization is an implicit Admin.
SET ROLE shoutory_definer;

CREATE OR REPLACE FUNCTION app.tenancy_rank(ws uuid, who uuid)
RETURNS integer
LANGUAGE sql STABLE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT greatest(
    coalesce((SELECT CASE WHEN ro.workspace_id IS NULL THEN app.role_weight(ro.key)
                          ELSE app.permission_tier(ro.permissions) END
              FROM app.workspace_members AS m JOIN app.roles AS ro ON ro.id = m.role_id
              WHERE m.workspace_id = ws AND m.user_id = who AND m.status = 'active'), 0),
    CASE WHEN EXISTS (SELECT 1 FROM app.workspaces AS w
                      JOIN app.organization_members AS om ON om.organization_id = w.organization_id
                      WHERE w.id = ws AND om.user_id = who AND om.org_role IN ('owner', 'admin')) THEN 4 ELSE 0 END)
$$;

-- The workspaces the caller reaches, each with the name and codes of the role that gives the most (the stored role
-- or the implicit Admin) and the union of the codes of both. The route layer reads the codes from here, never from the
-- name of the role.
DROP FUNCTION app.resolve_workspace_access();
CREATE FUNCTION app.resolve_workspace_access()
RETURNS TABLE (workspace_id uuid, organization_id uuid, role_key text, role_name text, permissions text[])
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  admins constant text[] := app.admin_codes();
  reached record;
  seen integer := 0;
BEGIN
  PERFORM set_config('app.job_purpose', 'resolve_workspace_access', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'resolve_workspace_access refuses this caller' USING ERRCODE = '42501';
  END IF;
  FOR reached IN
    WITH src AS (
      SELECT m.workspace_id AS wid, w.organization_id AS org, ro.key AS rkey, ro.name AS rname,
             ro.permissions AS perms, false AS implicit
        FROM app.workspace_members AS m
        JOIN app.workspaces AS w ON w.id = m.workspace_id
        JOIN app.roles AS ro ON ro.id = m.role_id
        WHERE m.user_id = caller AND m.status = 'active'
      UNION ALL
      SELECT w.id, w.organization_id, 'admin', 'Admin', admins, true
        FROM app.organization_members AS om
        JOIN app.workspaces AS w ON w.organization_id = om.organization_id
        WHERE om.user_id = caller AND om.org_role IN ('owner', 'admin')
    )
    SELECT g.wid, g.org, g.rkey, g.rname,
           coalesce((SELECT array_agg(DISTINCT u.code ORDER BY u.code) FROM src AS x
              CROSS JOIN LATERAL unnest(x.perms) AS u (code) WHERE x.wid = g.wid), ARRAY[]::text[]) AS perms
    FROM (SELECT s.wid, s.org,
                 (array_agg(s.rkey ORDER BY cardinality(s.perms) DESC, s.implicit))[1] AS rkey,
                 (array_agg(s.rname ORDER BY cardinality(s.perms) DESC, s.implicit))[1] AS rname
            FROM src AS s GROUP BY s.wid, s.org) AS g
    ORDER BY g.wid
    LIMIT 501
  LOOP
    seen := seen + 1;
    IF seen > 500 THEN
      RAISE EXCEPTION 'resolve_workspace_access: more than 500 reachable workspaces' USING ERRCODE = '54000';
    END IF;
    workspace_id := reached.wid;
    organization_id := reached.org;
    role_key := reached.rkey;
    role_name := reached.rname;
    permissions := reached.perms;
    RETURN NEXT;
  END LOOP;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;
REVOKE ALL ON FUNCTION app.resolve_workspace_access() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.resolve_workspace_access() TO shoutory_app;

-- The list of workspaces carries the role's name and codes as well, for the screens that show or hide by code.
DROP FUNCTION app.my_workspaces(integer, uuid);
CREATE FUNCTION app.my_workspaces(lim integer, after uuid)
RETURNS TABLE (workspace_id uuid, organization_id uuid, name text, slug text, role_key text, archived_at timestamptz,
  avatar uuid, organization_type text, role_name text, permissions text[])
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  reach jsonb;
BEGIN
  PERFORM set_config('app.job_purpose', 'my_workspaces', true);
  IF app.principal_id() IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'my_workspaces refuses this caller' USING ERRCODE = '42501';
  END IF;
  IF my_workspaces.lim IS NULL OR my_workspaces.lim NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'my_workspaces: lim must be from 1 to 100' USING ERRCODE = '22023';
  END IF;
  SELECT coalesce(jsonb_agg(jsonb_build_object('w', a.workspace_id, 'k', a.role_key, 'n', a.role_name,
      'p', to_jsonb(a.permissions))), '[]'::jsonb) INTO reach FROM app.resolve_workspace_access() AS a;
  RETURN QUERY
    SELECT w.id, w.organization_id, w.name, w.slug, r.k, w.archived_at, w.avatar, o.type, r.n, r.p
    FROM jsonb_to_recordset(reach) AS r (w uuid, k text, n text, p text[])
    JOIN app.workspaces AS w ON w.id = r.w
    JOIN app.organizations AS o ON o.id = w.organization_id
    WHERE my_workspaces.after IS NULL OR w.id > my_workspaces.after
    ORDER BY w.id
    LIMIT my_workspaces.lim;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;
REVOKE ALL ON FUNCTION app.my_workspaces(integer, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.my_workspaces(integer, uuid) TO shoutory_app;

-- A role names the workspace it belongs to: a member, an invitation or an assignment never carries the custom role of
-- another workspace, and never an archived one. Row security cannot say this because the role id is a
-- single-column key (a built-in role has no workspace). A role the trigger cannot see is refused like any row the
-- caller may not reach (42501), so a write under a missing or forged context answers as row security does; a role it
-- can see that belongs to another workspace, or is archived, is a check violation.
CREATE FUNCTION app.role_workspace_guard()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  fits boolean;
BEGIN
  PERFORM set_config('app.job_purpose', 'role_workspace_guard', true);
  -- A built-in role has no workspace, so the comparison is unknown for it and passes; a custom role must match.
  SELECT (r.workspace_id = NEW.workspace_id) IS NOT FALSE AND r.archived_at IS NULL INTO fits
    FROM app.roles AS r WHERE r.id = NEW.role_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  IF fits IS NULL THEN
    RAISE EXCEPTION 'the role is not one this caller reaches' USING ERRCODE = '42501';
  ELSIF NOT fits THEN
    RAISE EXCEPTION 'the role does not belong to this workspace' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION app.role_workspace_guard() FROM PUBLIC;

RESET ROLE;
CALL app.grant_purposes('roles', 'SELECT', ARRAY['role_workspace_guard']);

GRANT TRIGGER ON app.workspace_members, app.invitations TO shoutory_definer;
SET ROLE shoutory_definer;
CREATE TRIGGER role_workspace_guard BEFORE INSERT OR UPDATE OF role_id ON app.workspace_members
  FOR EACH ROW EXECUTE FUNCTION app.role_workspace_guard();
CREATE TRIGGER role_workspace_guard BEFORE INSERT OR UPDATE OF role_id ON app.invitations
  FOR EACH ROW EXECUTE FUNCTION app.role_workspace_guard();
RESET ROLE;
REVOKE TRIGGER ON app.workspace_members, app.invitations FROM shoutory_definer;
