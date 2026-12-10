-- shoutory:baseline
-- the helpers every policy and definer function builds on

SET LOCAL check_function_bodies = false;

CREATE FUNCTION app.apply_rls_template(tbl regclass, template text, key_col text DEFAULT 'workspace_id'::text) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  read_set constant text := format('%I = ANY ((SELECT app.ws_ids())::uuid[])', key_col);
  write_set constant text := format('%I = (SELECT app.write_ws()) AND ', key_col) || read_set;
  builtin_set constant text := format('%I IS NULL AND cardinality((SELECT app.ws_ids())) > 0', key_col);
BEGIN
  IF template IS NULL OR template NOT IN ('W', 'W_builtin', 'O', 'U', 'I', 'D', 'A') THEN
    RAISE EXCEPTION 'unknown template %', template USING ERRCODE = '22023';
  END IF;
  EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', tbl);
  EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', tbl);
  IF template = 'U' THEN
    EXECUTE format(
      'CREATE POLICY u_select ON %s FOR SELECT TO shoutory_app, shoutory_worker '
      || 'USING (%I = (SELECT app.principal_id()) AND (SELECT app.principal_kind()) = ''user'')',
      tbl, key_col);
  ELSIF template = 'O' THEN
    EXECUTE format(
      'CREATE POLICY o_select ON %s FOR SELECT TO shoutory_app, shoutory_worker USING (%I = (SELECT app.org()))',
      tbl, key_col);
  ELSIF template IN ('W', 'W_builtin', 'A') THEN
    EXECUTE format(
      'CREATE POLICY w_select ON %s FOR SELECT TO shoutory_app, shoutory_worker USING (%s)',
      tbl, CASE WHEN template = 'W_builtin' THEN format('(%s) OR (%s)', read_set, builtin_set) ELSE read_set END);
  END IF;
  IF template IN ('W', 'W_builtin') THEN
    EXECUTE format('CREATE POLICY w_insert ON %s FOR INSERT TO shoutory_app, shoutory_worker WITH CHECK (%s)', tbl, write_set);
    EXECUTE format(
      'CREATE POLICY w_update ON %s FOR UPDATE TO shoutory_app, shoutory_worker USING (%s) WITH CHECK (%s)',
      tbl, write_set, write_set);
    EXECUTE format('CREATE POLICY w_delete ON %s FOR DELETE TO shoutory_app, shoutory_worker USING (%s)', tbl, write_set);
  END IF;
  IF template IN ('W', 'W_builtin', 'O', 'A') THEN
    EXECUTE format(
      'CREATE POLICY portal_restrictive ON %s AS RESTRICTIVE FOR ALL TO shoutory_app, shoutory_worker '
      || 'USING ((SELECT app.principal_kind()) <> ''portal'')',
      tbl);
  END IF;
END
$$;

ALTER FUNCTION app.apply_rls_template(tbl regclass, template text, key_col text) OWNER TO shoutory_owner;

CREATE PROCEDURE app.grant_purposes(IN tbl text, IN cmd text, IN purposes text[])
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  p text;
  test constant text := '(SELECT app.job_purpose()) = %L';
BEGIN
  FOREACH p IN ARRAY purposes LOOP
    EXECUTE format('CREATE POLICY %I ON app.%I FOR %s TO shoutory_definer %s', p || '_' || lower(cmd), tbl, cmd,
      CASE cmd
        WHEN 'INSERT' THEN format('WITH CHECK (' || test || ')', p)
        WHEN 'UPDATE' THEN format('USING (' || test || ') WITH CHECK (' || test || ')', p, p)
        ELSE format('USING (' || test || ')', p)
      END);
  END LOOP;
END
$$;

ALTER PROCEDURE app.grant_purposes(IN tbl text, IN cmd text, IN purposes text[]) OWNER TO shoutory_owner;

CREATE FUNCTION app.job_purpose() RETURNS text
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  SELECT NULLIF(current_setting('app.job_purpose', true), '')
$$;

ALTER FUNCTION app.job_purpose() OWNER TO shoutory_owner;

CREATE FUNCTION app.org() RETURNS uuid
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $_$
  SELECT CASE WHEN v ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN v::uuid END
  FROM (SELECT current_setting('app.organization_id', true) AS v) AS setting
$_$;

ALTER FUNCTION app.org() OWNER TO shoutory_owner;

CREATE FUNCTION app.principal_id() RETURNS uuid
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $_$
  SELECT CASE WHEN v ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN v::uuid END
  FROM (SELECT current_setting('app.principal_id', true) AS v) AS setting
$_$;

ALTER FUNCTION app.principal_id() OWNER TO shoutory_owner;

CREATE FUNCTION app.principal_kind() RETURNS text
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  SELECT CASE WHEN v IN ('user', 'service', 'job', 'portal') THEN v END
  FROM (SELECT current_setting('app.principal_kind', true) AS v) AS setting
$$;

ALTER FUNCTION app.principal_kind() OWNER TO shoutory_owner;

SET ROLE shoutory_definer;
CREATE FUNCTION app.role_weight(key text) RETURNS integer
    LANGUAGE sql IMMUTABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  SELECT CASE key WHEN 'owner' THEN 5 WHEN 'admin' THEN 4 WHEN 'editor' THEN 3 WHEN 'approver' THEN 2
    WHEN 'viewer' THEN 1 ELSE 0 END
$$;

ALTER FUNCTION app.role_weight(key text) OWNER TO shoutory_definer;

RESET ROLE;
CREATE FUNCTION app.write_ws() RETURNS uuid
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $_$
  SELECT CASE WHEN v ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN v::uuid END
  FROM (SELECT current_setting('app.write_workspace_id', true) AS v) AS setting
$_$;

ALTER FUNCTION app.write_ws() OWNER TO shoutory_owner;

CREATE FUNCTION app.ws_ids() RETURNS uuid[]
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $_$
  SELECT CASE
    WHEN v ~ '^\{([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(,[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})*)?\}$'
      AND length(v) - length(replace(v, ',', '')) < 500
    THEN v::uuid[]
    ELSE ARRAY[]::uuid[]
  END
  FROM (SELECT current_setting('app.workspace_ids', true) AS v) AS setting
$_$;

ALTER FUNCTION app.ws_ids() OWNER TO shoutory_owner;

REVOKE ALL ON FUNCTION app.apply_rls_template(tbl regclass, template text, key_col text) FROM PUBLIC;

REVOKE ALL ON PROCEDURE app.grant_purposes(IN tbl text, IN cmd text, IN purposes text[]) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.job_purpose() FROM PUBLIC;
GRANT ALL ON FUNCTION app.job_purpose() TO shoutory_app;
GRANT ALL ON FUNCTION app.job_purpose() TO shoutory_worker;
GRANT ALL ON FUNCTION app.job_purpose() TO shoutory_definer;

REVOKE ALL ON FUNCTION app.org() FROM PUBLIC;
GRANT ALL ON FUNCTION app.org() TO shoutory_app;
GRANT ALL ON FUNCTION app.org() TO shoutory_worker;
GRANT ALL ON FUNCTION app.org() TO shoutory_definer;

REVOKE ALL ON FUNCTION app.principal_id() FROM PUBLIC;
GRANT ALL ON FUNCTION app.principal_id() TO shoutory_app;
GRANT ALL ON FUNCTION app.principal_id() TO shoutory_worker;
GRANT ALL ON FUNCTION app.principal_id() TO shoutory_definer;

REVOKE ALL ON FUNCTION app.principal_kind() FROM PUBLIC;
GRANT ALL ON FUNCTION app.principal_kind() TO shoutory_app;
GRANT ALL ON FUNCTION app.principal_kind() TO shoutory_worker;
GRANT ALL ON FUNCTION app.principal_kind() TO shoutory_definer;

SET ROLE shoutory_definer;
REVOKE ALL ON FUNCTION app.role_weight(key text) FROM PUBLIC;

RESET ROLE;
REVOKE ALL ON FUNCTION app.write_ws() FROM PUBLIC;
GRANT ALL ON FUNCTION app.write_ws() TO shoutory_app;
GRANT ALL ON FUNCTION app.write_ws() TO shoutory_worker;
GRANT ALL ON FUNCTION app.write_ws() TO shoutory_definer;

REVOKE ALL ON FUNCTION app.ws_ids() FROM PUBLIC;
GRANT ALL ON FUNCTION app.ws_ids() TO shoutory_app;
GRANT ALL ON FUNCTION app.ws_ids() TO shoutory_worker;
GRANT ALL ON FUNCTION app.ws_ids() TO shoutory_definer;
