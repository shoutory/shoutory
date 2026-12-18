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

CREATE TABLE app.definer_purposes (
    table_name text NOT NULL,
    command text NOT NULL,
    purpose text NOT NULL,
    check_allowed boolean DEFAULT false NOT NULL,
    CONSTRAINT definer_purposes_pkey PRIMARY KEY (table_name, command, purpose),
    CONSTRAINT definer_purposes_command_check CHECK (command IN ('select', 'insert', 'update', 'delete')),
    CONSTRAINT definer_purposes_purpose_check CHECK (purpose ~ '^[a-z0-9_]+$'),
    CONSTRAINT definer_purposes_check_allowed_check CHECK (NOT check_allowed OR command = 'update')
);

ALTER TABLE app.definer_purposes OWNER TO shoutory_owner;

COMMENT ON TABLE app.definer_purposes IS
  'The purposes under which the definer role may read, insert, update or delete a table; check_allowed marks an update purpose that may keep the changed row.';

-- Builds the definer role's policies of one table from the registry: one policy per command that has rows, naming
-- every purpose of that command. It runs with the caller's rights and switches to the table's owner only for the
-- statements, then back, because the definer role owns a few tables that the owner role may not alter otherwise.
CREATE PROCEDURE app.rebuild_definer_policies(IN tbl text)
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  rel regclass := to_regclass(format('app.%I', tbl));
  caller constant name := current_user;
  table_owner name;
  cmd text;
  statement text;
  listed text[];
  allowed text[];
  test constant text := '(SELECT app.job_purpose()) = ANY (%L::text[])';
  using_sql text;
  check_sql text;
BEGIN
  IF rel IS NULL THEN
    RAISE EXCEPTION 'unknown table app.%', tbl USING ERRCODE = '42P01';
  END IF;
  IF octet_length(tbl) + octet_length('_definer_select') > 63 THEN
    RAISE EXCEPTION 'the policy name of table % would pass 63 bytes', tbl USING ERRCODE = '22023';
  END IF;
  SELECT pg_get_userbyid(relowner) INTO table_owner FROM pg_class WHERE oid = rel;
  FOREACH cmd IN ARRAY ARRAY['select', 'insert', 'update', 'delete'] LOOP
    SELECT array_agg(purpose ORDER BY purpose COLLATE "C"),
           array_agg(purpose ORDER BY purpose COLLATE "C") FILTER (WHERE check_allowed)
      INTO listed, allowed
      FROM app.definer_purposes WHERE table_name = tbl AND command = cmd;
    statement := NULL;
    IF listed IS NOT NULL THEN
      using_sql := format(test, listed::text);
      check_sql := CASE
        WHEN cmd <> 'update' THEN using_sql
        WHEN allowed IS NULL THEN 'false'
        ELSE format(test, allowed::text)
      END;
      statement := format('CREATE POLICY %I ON app.%I FOR %s TO shoutory_definer %s', tbl || '_definer_' || cmd, tbl,
        upper(cmd),
        CASE cmd
          WHEN 'insert' THEN 'WITH CHECK (' || check_sql || ')'
          WHEN 'update' THEN 'USING (' || using_sql || ') WITH CHECK (' || check_sql || ')'
          ELSE 'USING (' || using_sql || ')'
        END);
    END IF;
    IF table_owner <> caller THEN
      EXECUTE format('SET LOCAL ROLE %I', table_owner);
    END IF;
    EXECUTE format('DROP POLICY IF EXISTS %I ON app.%I', tbl || '_definer_' || cmd, tbl);
    IF statement IS NOT NULL THEN
      EXECUTE statement;
    END IF;
    IF table_owner <> caller THEN
      EXECUTE format('SET LOCAL ROLE %I', caller);
    END IF;
  END LOOP;
END
$$;

ALTER PROCEDURE app.rebuild_definer_policies(IN tbl text) OWNER TO shoutory_owner;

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

REVOKE ALL ON PROCEDURE app.rebuild_definer_policies(IN tbl text) FROM PUBLIC;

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
