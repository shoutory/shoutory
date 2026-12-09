-- The set of workspaces a caller reaches is read in one grouped pass: the codes of each workspace are one aggregate
-- over the source rows and the winning role is one DISTINCT ON, where the earlier body ran a correlated subquery over
-- every source row for each workspace. The answer, the cap and the refusals are unchanged.
SET ROLE shoutory_definer;

CREATE OR REPLACE FUNCTION app.resolve_workspace_access()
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
    ),
    codes AS (
      SELECT s.wid, array_agg(DISTINCT u.code ORDER BY u.code) AS perms
        FROM src AS s CROSS JOIN LATERAL unnest(s.perms) AS u (code)
        GROUP BY s.wid
    ),
    winner AS (
      SELECT DISTINCT ON (s.wid) s.wid, s.org, s.rkey, s.rname
        FROM src AS s
        ORDER BY s.wid, cardinality(s.perms) DESC, s.implicit
    )
    SELECT x.wid, x.org, x.rkey, x.rname, coalesce(c.perms, ARRAY[]::text[]) AS perms
      FROM winner AS x LEFT JOIN codes AS c ON c.wid = x.wid
      ORDER BY x.wid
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

-- The same answer for one workspace, read by the keys of the two membership tables, for a route that names its
-- workspace. It carries no cap: the cap bounds the context array of the whole set, and a scope narrows that array to
-- one workspace. A workspace the caller does not reach gives no row, as an unknown id does.
CREATE FUNCTION app.resolve_workspace_access_one(ws uuid)
RETURNS TABLE (workspace_id uuid, organization_id uuid, role_key text, role_name text, permissions text[])
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
BEGIN
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'resolve_workspace_access_one refuses this caller' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'resolve_workspace_access', true);
  RETURN QUERY
    WITH src AS (
      SELECT m.workspace_id AS wid, w.organization_id AS org, ro.key AS rkey, ro.name AS rname,
             ro.permissions AS perms, false AS implicit
        FROM app.workspace_members AS m
        JOIN app.workspaces AS w ON w.id = m.workspace_id
        JOIN app.roles AS ro ON ro.id = m.role_id
        WHERE m.workspace_id = resolve_workspace_access_one.ws AND m.user_id = caller AND m.status = 'active'
      UNION ALL
      SELECT w.id, w.organization_id, 'admin', 'Admin', app.admin_codes(), true
        FROM app.workspaces AS w
        JOIN app.organization_members AS om ON om.organization_id = w.organization_id
        WHERE w.id = resolve_workspace_access_one.ws AND om.user_id = caller AND om.org_role IN ('owner', 'admin')
    )
    SELECT s.wid, s.org, s.rkey, s.rname,
           coalesce((SELECT array_agg(DISTINCT u.code ORDER BY u.code) FROM src AS x
              CROSS JOIN LATERAL unnest(x.perms) AS u (code)), ARRAY[]::text[])
      FROM src AS s
      ORDER BY cardinality(s.perms) DESC, s.implicit
      LIMIT 1;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;
REVOKE ALL ON FUNCTION app.resolve_workspace_access_one(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.resolve_workspace_access_one(uuid) TO shoutory_app;

-- The list reads the set once and joins it, with no round trip through a json value. Its columns, its page and its
-- refusals, the 54000 of a set over the cap included, are those it had.
CREATE OR REPLACE FUNCTION app.my_workspaces(lim integer, after uuid)
RETURNS TABLE (workspace_id uuid, organization_id uuid, name text, slug text, role_key text, archived_at timestamptz,
  avatar uuid, organization_type text, role_name text, permissions text[])
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'my_workspaces', true);
  IF app.principal_id() IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'my_workspaces refuses this caller' USING ERRCODE = '42501';
  END IF;
  IF my_workspaces.lim IS NULL OR my_workspaces.lim NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'my_workspaces: lim must be from 1 to 100' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
    SELECT w.id, w.organization_id, w.name, w.slug, a.role_key, w.archived_at, w.avatar, o.type, a.role_name,
           a.permissions
    FROM app.resolve_workspace_access() AS a
    JOIN app.workspaces AS w ON w.id = a.workspace_id
    JOIN app.organizations AS o ON o.id = w.organization_id
    WHERE my_workspaces.after IS NULL OR w.id > my_workspaces.after
    ORDER BY w.id
    LIMIT my_workspaces.lim;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

RESET ROLE;
