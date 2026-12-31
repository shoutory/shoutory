-- A comparison with NULL is neither true nor false, so a caller that named nothing it needs was let in.
SET LOCAL check_function_bodies = false;

SET ROLE shoutory_definer;

CREATE OR REPLACE FUNCTION app.permission_enter(fname text, ws uuid, caller uuid, need text) RETURNS text[]
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  held text[] := app.member_permissions(ws, caller);
BEGIN
  IF cardinality(held) = 0 THEN RAISE EXCEPTION '%: refused', fname USING ERRCODE = '42501'; END IF;
  PERFORM app.tenancy_lock(ws);
  held := app.member_permissions(ws, caller);
  IF cardinality(held) = 0 THEN RAISE EXCEPTION '%: refused', fname USING ERRCODE = '42501'; END IF;
  IF need IS NULL OR NOT need = ANY (held) THEN
    RAISE EXCEPTION '%: rank_too_low', fname USING ERRCODE = 'SH403';
  END IF;
  IF fname NOT IN ('workspace_archive', 'workspace_unarchive')
     AND EXISTS (SELECT 1 FROM app.workspaces AS w WHERE w.id = ws AND w.archived_at IS NOT NULL) THEN
    RAISE EXCEPTION '%: workspace_archived', fname USING ERRCODE = 'SH409';
  END IF;
  RETURN held;
END
$$;

CREATE OR REPLACE FUNCTION app.permission_enter_any(fname text, ws uuid, caller uuid, need text) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  held text[] := app.member_permissions(ws, caller);
BEGIN
  IF cardinality(held) = 0 THEN RAISE EXCEPTION '%: refused', fname USING ERRCODE = '42501'; END IF;
  PERFORM app.tenancy_lock(ws);
  held := app.member_permissions(ws, caller);
  IF cardinality(held) = 0 THEN RAISE EXCEPTION '%: refused', fname USING ERRCODE = '42501'; END IF;
  IF need IS NULL OR NOT need = ANY (held) THEN
    RAISE EXCEPTION '%: rank_too_low', fname USING ERRCODE = 'SH403';
  END IF;
END
$$;

CREATE OR REPLACE FUNCTION app.tenancy_enter(fname text, ws uuid, caller uuid, need integer) RETURNS integer
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  have integer := app.tenancy_rank(ws, caller);
BEGIN
  IF have = 0 THEN RAISE EXCEPTION '%: refused', fname USING ERRCODE = '42501'; END IF;
  PERFORM app.tenancy_lock(ws);
  have := app.tenancy_rank(ws, caller);
  IF have = 0 THEN RAISE EXCEPTION '%: refused', fname USING ERRCODE = '42501'; END IF;
  IF need IS NULL OR have < need THEN
    RAISE EXCEPTION '%: rank_too_low', fname USING ERRCODE = 'SH403';
  END IF;
  IF fname NOT IN ('workspace_archive', 'workspace_unarchive')
     AND EXISTS (SELECT 1 FROM app.workspaces AS w WHERE w.id = ws AND w.archived_at IS NOT NULL) THEN
    RAISE EXCEPTION '%: workspace_archived', fname USING ERRCODE = 'SH409';
  END IF;
  RETURN have;
END
$$;

RESET ROLE;
