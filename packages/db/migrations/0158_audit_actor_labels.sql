-- The audit log keeps only an opaque actor id. A reader sees the person's current name, and a row whose person has
-- been erased shows as deleted: this returns the names of the ids that still belong to a user and nothing else.
SET ROLE shoutory_definer;

CREATE FUNCTION app.audit_actor_labels(p_ids uuid[])
RETURNS TABLE (id uuid, name text)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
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

REVOKE ALL ON FUNCTION app.audit_actor_labels(uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.audit_actor_labels(uuid[]) TO shoutory_app;

RESET ROLE;
