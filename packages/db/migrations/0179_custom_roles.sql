-- A workspace Owner or Admin builds roles from a closed list of permission codes. The list lives in a table, so the guard
-- on the roles table, the definers and the screens read one source. `tier` is the lowest built-in rank whose definers the
-- routes of a code reach: it gives a custom role its floor rank (0180), never more than the codes it holds. `owner_only`
-- codes are held by the Owner alone and never by a custom role.
CREATE TABLE app.permission_codes (
  code text PRIMARY KEY CHECK (code ~ '^[a-z][a-z_]*\.[a-z_]+$'),
  tier integer NOT NULL CHECK (tier BETWEEN 1 AND 5),
  owner_only boolean NOT NULL,
  CONSTRAINT permission_codes_owner_tier_check CHECK (owner_only = (tier = 5))
);
ALTER TABLE app.permission_codes ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.permission_codes FORCE ROW LEVEL SECURITY;
CREATE POLICY seed_insert ON app.permission_codes FOR INSERT TO shoutory_owner WITH CHECK (true);
INSERT INTO app.permission_codes (code, tier, owner_only) VALUES
  ('posts.view', 1, false), ('posts.edit', 3, false), ('approval.decide', 2, false),
  ('publish.override', 5, true), ('publish.resolve', 3, false), ('channels.view', 1, false),
  ('channels.manage', 1, false), ('library.view', 1, false), ('library.edit', 3, false),
  ('inbox.view', 1, false), ('inbox.act', 3, false), ('analytics.view', 1, false),
  ('developers.manage', 1, false), ('keys.auto_approve', 5, true), ('settings.manage', 4, false),
  ('audit.read', 1, false), ('portal.manage', 1, false), ('share.manage', 1, false),
  ('workspace.danger', 5, true);
DROP POLICY seed_insert ON app.permission_codes;
-- Three readers, each under a purpose of its own: the guard on the roles table, and two small definer functions that
-- the rank helpers call, because those helpers run under the purpose of whichever definer called them.
GRANT SELECT ON app.permission_codes TO shoutory_definer;
CALL app.grant_purposes('permission_codes', 'SELECT', ARRAY['roles_guard', 'admin_codes', 'permission_tier']);

-- The Owner and the Admin hold the two new codes. Row security is forced on the table, so the migration owner gets a
-- policy for this one statement only, and the guard trigger that makes built-in rows immutable does not exist yet.
CREATE POLICY roles_builtin_permission_backfill ON app.roles FOR ALL TO CURRENT_USER
  USING (workspace_id IS NULL) WITH CHECK (workspace_id IS NULL);
DO $$
DECLARE
  changed integer;
BEGIN
  UPDATE app.roles
  SET permissions = permissions || ARRAY['portal.manage', 'share.manage']
  WHERE workspace_id IS NULL AND key IN ('owner', 'admin') AND NOT ('portal.manage' = ANY (permissions));
  GET DIAGNOSTICS changed = ROW_COUNT;
  IF changed <> 2 THEN
    RAISE EXCEPTION 'expected to grant portal.manage and share.manage to 2 built-in roles, changed %', changed;
  END IF;
END
$$;
DROP POLICY roles_builtin_permission_backfill ON app.roles;

-- A role is archived, never deleted: a member, a pending invitation or an approval step may still name it. The key is
-- `custom_` plus the random tail of the id, made by the guard below, so it is never client-supplied or reused. A name is
-- unique among the live roles of a workspace.
ALTER TABLE app.roles ADD COLUMN archived_at timestamptz;
-- shoutory:accepted-lock the roles table holds five built-in rows and the custom roles of one deployment
CREATE UNIQUE INDEX roles_live_name_key ON app.roles (workspace_id, lower(name))
  WHERE workspace_id IS NOT NULL AND archived_at IS NULL;

GRANT INSERT ON app.roles TO shoutory_definer;
GRANT UPDATE (name, permissions, archived_at) ON app.roles TO shoutory_definer;
GRANT TRIGGER ON app.roles TO shoutory_definer;
SET ROLE shoutory_definer;

-- Every code but the owner-only ones: what the Admin role holds and what an owner or admin of the organization holds
-- in each of its workspaces.
CREATE FUNCTION app.admin_codes()
RETURNS text[]
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  found text[];
BEGIN
  PERFORM set_config('app.job_purpose', 'admin_codes', true);
  SELECT coalesce(array_agg(p.code ORDER BY p.code), ARRAY[]::text[]) INTO found
    FROM app.permission_codes AS p WHERE NOT p.owner_only;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN found;
END
$$;

-- The highest tier of the given codes that a custom role may hold, 0 for none.
CREATE FUNCTION app.permission_tier(codes text[])
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  found integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'permission_tier', true);
  SELECT coalesce(max(p.tier), 0) INTO found FROM app.permission_codes AS p
    WHERE p.code = ANY (permission_tier.codes) AND NOT p.owner_only;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN found;
END
$$;

-- The permissions a member holds in a workspace: the codes of the stored active role, and every code but the owner-only
-- ones for an owner or admin of the workspace's organization (the implicit admin, the same list the Admin role holds).
CREATE FUNCTION app.member_permissions(ws uuid, who uuid)
RETURNS text[]
LANGUAGE sql STABLE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT coalesce(array_agg(DISTINCT u.code ORDER BY u.code), ARRAY[]::text[])
  FROM (
    SELECT unnest(ro.permissions) AS code
      FROM app.workspace_members AS m JOIN app.roles AS ro ON ro.id = m.role_id
      WHERE m.workspace_id = ws AND m.user_id = who AND m.status = 'active'
    UNION
    SELECT unnest(app.admin_codes()) AS code
      WHERE EXISTS (SELECT 1 FROM app.workspaces AS w
        JOIN app.organization_members AS om ON om.organization_id = w.organization_id
        WHERE w.id = ws AND om.user_id = who AND om.org_role IN ('owner', 'admin'))
  ) AS u
$$;

CREATE FUNCTION app.has_permission(ws uuid, who uuid, code text)
RETURNS boolean
LANGUAGE sql STABLE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT has_permission.code = ANY (app.member_permissions(ws, who))
$$;

-- The code-checked twin of tenancy_enter: a caller with no reach is refused (42501), one who reaches the workspace
-- without the code gets SH403, an archived workspace refuses all but archive and restore (SH409). The codes are read
-- again under the workspace lock, so a concurrent role change cannot slip past the check. It returns the caller's codes.
CREATE FUNCTION app.permission_enter(fname text, ws uuid, caller uuid, need text)
RETURNS text[]
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  held text[] := app.member_permissions(ws, caller);
BEGIN
  IF cardinality(held) = 0 THEN RAISE EXCEPTION '%: refused', fname USING ERRCODE = '42501'; END IF;
  PERFORM app.tenancy_lock(ws);
  held := app.member_permissions(ws, caller);
  IF cardinality(held) = 0 THEN RAISE EXCEPTION '%: refused', fname USING ERRCODE = '42501'; END IF;
  IF NOT need = ANY (held) THEN RAISE EXCEPTION '%: rank too low', fname USING ERRCODE = 'SH403'; END IF;
  IF fname NOT IN ('workspace_archive', 'workspace_unarchive')
     AND EXISTS (SELECT 1 FROM app.workspaces AS w WHERE w.id = ws AND w.archived_at IS NOT NULL) THEN
    RAISE EXCEPTION '%: workspace_archived', fname USING ERRCODE = 'SH409';
  END IF;
  RETURN held;
END
$$;

REVOKE ALL ON FUNCTION app.admin_codes(), app.permission_tier(text[]), app.member_permissions(uuid, uuid),
  app.has_permission(uuid, uuid, text), app.permission_enter(text, uuid, uuid, text) FROM PUBLIC;

-- Built-in rows are immutable and every custom row holds a valid list (a CHECK cannot read the code table): known and
-- not owner-only codes, no repeats, posts.view, and the view code of an area for each of its other codes.
CREATE FUNCTION app.permissions_valid(codes text[])
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  invalid boolean;
BEGIN
  PERFORM set_config('app.job_purpose', 'roles_guard', true);
  invalid := codes IS NULL OR cardinality(codes) = 0
     OR cardinality(codes) <> (SELECT count(DISTINCT u.code) FROM unnest(codes) AS u (code))
     OR EXISTS (SELECT 1 FROM unnest(codes) AS u (code)
                LEFT JOIN app.permission_codes AS p ON p.code = u.code WHERE p.code IS NULL OR p.owner_only)
     OR NOT ('posts.view' = ANY (codes))
     OR EXISTS (SELECT 1 FROM unnest(codes) AS u (code)
                WHERE u.code !~ '\.view$'
                  AND EXISTS (SELECT 1 FROM app.permission_codes AS v WHERE v.code = split_part(u.code, '.', 1) || '.view')
                  AND NOT (split_part(u.code, '.', 1) || '.view' = ANY (codes)));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN NOT invalid;
END
$$;

CREATE FUNCTION app.roles_guard()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
BEGIN
  IF NEW.workspace_id IS NULL OR (TG_OP = 'UPDATE' AND OLD.workspace_id IS NULL) THEN
    RAISE EXCEPTION 'roles: a built-in role is not written' USING ERRCODE = '42501';
  END IF;
  IF TG_OP = 'INSERT' THEN
    NEW.key := 'custom_' || right(replace(NEW.id::text, '-', ''), 25);
  ELSIF NEW.key IS DISTINCT FROM OLD.key OR (OLD.archived_at IS NOT NULL AND NEW.archived_at IS NULL) THEN
    RAISE EXCEPTION 'roles: a role keeps its key and stays archived' USING ERRCODE = '22023';
  END IF;
  IF NOT app.permissions_valid(NEW.permissions) THEN
    RAISE EXCEPTION 'roles: the permissions are not valid' USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER roles_guard BEFORE INSERT OR UPDATE ON app.roles
  FOR EACH ROW EXECUTE FUNCTION app.roles_guard();
REVOKE ALL ON FUNCTION app.roles_guard(), app.permissions_valid(text[]) FROM PUBLIC;

RESET ROLE;
REVOKE TRIGGER ON app.roles FROM shoutory_definer;

-- The role definers read the tenancy tables for the rank of their caller and take the workspace lock like the other
-- member definers; they write only the roles table.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['workspaces', 'workspace_members', 'organization_members', 'roles', 'organizations'] LOOP
    CALL app.grant_purposes(t, 'SELECT', ARRAY['role_create', 'role_update', 'role_archive']);
  END LOOP;
END
$$;
CALL app.grant_purposes('organizations', 'UPDATE', ARRAY['role_create', 'role_update', 'role_archive']);
CALL app.grant_purposes('workspaces', 'UPDATE', ARRAY['role_create', 'role_update', 'role_archive']);
CALL app.grant_purposes('roles', 'INSERT', ARRAY['role_create']);
CALL app.grant_purposes('roles', 'UPDATE', ARRAY['role_update', 'role_archive']);
CALL app.grant_purposes('invitations', 'SELECT', ARRAY['role_archive']);

SET ROLE shoutory_definer;

-- A caller creates, edits or archives a role only with codes their own list holds, and edits or archives only a role
-- whose codes are a strict subset of theirs, so nobody reaches a role equal to their own or above it. A role of another
-- workspace, a built-in role and an unknown id all answer 42501.
CREATE FUNCTION app.role_create(workspace_id uuid, name text, permissions text[], request_id text, ip_hmac bytea)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  held text[];
  made uuid;
  org uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'role_create', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'role_create: refused' USING ERRCODE = '42501';
  END IF;
  held := app.permission_enter('role_create', role_create.workspace_id, caller, 'settings.manage');
  IF char_length(btrim(coalesce(role_create.name, ''))) NOT BETWEEN 1 AND 128 THEN
    RAISE EXCEPTION 'role_create: the name is not valid' USING ERRCODE = '22023';
  ELSIF NOT app.permissions_valid(role_create.permissions) THEN
    RAISE EXCEPTION 'roles: the permissions are not valid' USING ERRCODE = '22023';
  ELSIF NOT (role_create.permissions <@ held) THEN
    RAISE EXCEPTION 'role_create: rank too low' USING ERRCODE = 'SH403';
  ELSIF (SELECT count(*) FROM app.roles AS r WHERE r.workspace_id = role_create.workspace_id
           AND r.archived_at IS NULL) >= 50 THEN
    RAISE EXCEPTION 'role_create: role_cap' USING ERRCODE = '53400';
  END IF;
  BEGIN
    INSERT INTO app.roles (workspace_id, key, name, permissions)
      VALUES (role_create.workspace_id, 'custom_pending', btrim(role_create.name), role_create.permissions)
      RETURNING roles.id INTO made;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'role_create: name_taken' USING ERRCODE = 'SH409';
  END;
  SELECT w.organization_id INTO org FROM app.workspaces AS w WHERE w.id = role_create.workspace_id;
  PERFORM app.audit_append(role_create.workspace_id, org, 'user', caller::text, 'role.created', 'role', made::text,
    role_create.request_id, role_create.ip_hmac, jsonb_build_object('role_id', made));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN made;
END
$$;

CREATE FUNCTION app.role_update(
  workspace_id uuid, role_id uuid, name text, permissions text[], request_id text, ip_hmac bytea)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  held text[];
  target record;
  org uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'role_update', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'role_update: refused' USING ERRCODE = '42501';
  END IF;
  held := app.permission_enter('role_update', role_update.workspace_id, caller, 'settings.manage');
  SELECT r.id, r.key, r.permissions INTO target FROM app.roles AS r
    WHERE r.workspace_id = role_update.workspace_id AND r.id = role_update.role_id AND r.archived_at IS NULL
    FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'role_update: refused' USING ERRCODE = '42501'; END IF;
  IF char_length(btrim(coalesce(role_update.name, ''))) NOT BETWEEN 1 AND 128 THEN
    RAISE EXCEPTION 'role_update: the name is not valid' USING ERRCODE = '22023';
  ELSIF NOT app.permissions_valid(role_update.permissions) THEN
    RAISE EXCEPTION 'roles: the permissions are not valid' USING ERRCODE = '22023';
  ELSIF NOT (target.permissions <@ held) OR held <@ target.permissions
        OR NOT (role_update.permissions <@ held) THEN
    RAISE EXCEPTION 'role_update: rank too low' USING ERRCODE = 'SH403';
  ELSIF app.approval_eligible(target.permissions) AND NOT app.approval_eligible(role_update.permissions)
        AND app.role_named_in_approvals(role_update.workspace_id, target.key) THEN
    RAISE EXCEPTION 'role_update: in_use' USING ERRCODE = 'SH409';
  END IF;
  BEGIN
    UPDATE app.roles AS r SET name = btrim(role_update.name), permissions = role_update.permissions
      WHERE r.id = target.id;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'role_update: name_taken' USING ERRCODE = 'SH409';
  END;
  PERFORM app.approval_recheck_deciders(role_update.workspace_id);
  SELECT w.organization_id INTO org FROM app.workspaces AS w WHERE w.id = role_update.workspace_id;
  PERFORM app.audit_append(role_update.workspace_id, org, 'user', caller::text, 'role.updated', 'role',
    target.id::text, role_update.request_id, role_update.ip_hmac, jsonb_build_object('role_id', target.id));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- Archiving is refused while a member holds the role, a pending invitation names it or an approval step names it.
CREATE FUNCTION app.role_archive(workspace_id uuid, role_id uuid, request_id text, ip_hmac bytea)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  held text[];
  target record;
  org uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'role_archive', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'role_archive: refused' USING ERRCODE = '42501';
  END IF;
  held := app.permission_enter('role_archive', role_archive.workspace_id, caller, 'settings.manage');
  SELECT r.id, r.key, r.permissions INTO target FROM app.roles AS r
    WHERE r.workspace_id = role_archive.workspace_id AND r.id = role_archive.role_id AND r.archived_at IS NULL
    FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'role_archive: refused' USING ERRCODE = '42501'; END IF;
  IF NOT (target.permissions <@ held) OR held <@ target.permissions THEN
    RAISE EXCEPTION 'role_archive: rank too low' USING ERRCODE = 'SH403';
  ELSIF EXISTS (SELECT 1 FROM app.workspace_members AS m WHERE m.workspace_id = role_archive.workspace_id
                  AND m.role_id = target.id)
     OR EXISTS (SELECT 1 FROM app.invitations AS i WHERE i.workspace_id = role_archive.workspace_id
                  AND i.role_id = target.id AND i.accepted_at IS NULL AND i.revoked_at IS NULL
                  AND i.expires_at > clock_timestamp())
     OR app.role_named_in_approvals(role_archive.workspace_id, target.key) THEN
    RAISE EXCEPTION 'role_archive: in_use' USING ERRCODE = 'SH409';
  END IF;
  UPDATE app.roles AS r SET archived_at = clock_timestamp() WHERE r.id = target.id;
  SELECT w.organization_id INTO org FROM app.workspaces AS w WHERE w.id = role_archive.workspace_id;
  PERFORM app.audit_append(role_archive.workspace_id, org, 'user', caller::text, 'role.archived', 'role',
    target.id::text, role_archive.request_id, role_archive.ip_hmac, jsonb_build_object('role_id', target.id));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

REVOKE ALL ON FUNCTION app.role_create(uuid, text, text[], text, bytea),
  app.role_update(uuid, uuid, text, text[], text, bytea), app.role_archive(uuid, uuid, text, bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.role_create(uuid, text, text[], text, bytea),
  app.role_update(uuid, uuid, text, text[], text, bytea), app.role_archive(uuid, uuid, text, bytea)
  TO shoutory_app;

RESET ROLE;
