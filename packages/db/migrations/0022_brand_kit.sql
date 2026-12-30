-- The words a workspace's writing is to avoid. A member reads them; only the function below writes them.

CREATE TABLE app.brand_kits (
    workspace_id uuid NOT NULL,
    banned_words text[] DEFAULT '{}' NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT brand_kits_pkey PRIMARY KEY (workspace_id),
    CONSTRAINT brand_kits_words_check CHECK ((cardinality(banned_words) <= 200)),
    CONSTRAINT brand_kits_version_check CHECK ((version > 0))
);

ALTER TABLE app.brand_kits OWNER TO shoutory_owner;

ALTER TABLE app.brand_kits ADD CONSTRAINT brand_kits_workspace_fkey FOREIGN KEY (workspace_id) REFERENCES app.workspaces(id) NOT VALID;

ALTER TABLE app.brand_kits ENABLE ROW LEVEL SECURITY;
ALTER TABLE ONLY app.brand_kits FORCE ROW LEVEL SECURITY;

CREATE POLICY portal_restrictive ON app.brand_kits AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'));
CREATE POLICY w_select ON app.brand_kits FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

GRANT SELECT ON TABLE app.brand_kits TO shoutory_app;
GRANT SELECT,INSERT,DELETE ON TABLE app.brand_kits TO shoutory_definer;
GRANT UPDATE(banned_words, version, updated_at) ON TABLE app.brand_kits TO shoutory_definer;

SET ROLE shoutory_definer;

CREATE FUNCTION app.brand_kit_save(p_ws uuid, p_words text[], p_expected integer) RETURNS TABLE(banned_words text[], version integer)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  saved record;
  current_version integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'brand_kit_save', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user'
      OR NOT app.has_permission(brand_kit_save.p_ws, caller, 'settings.manage') THEN
    RAISE EXCEPTION 'brand_kit_save: refused' USING ERRCODE = '42501';
  END IF;
  IF brand_kit_save.p_words IS NULL OR brand_kit_save.p_expected IS NULL OR cardinality(brand_kit_save.p_words) > 200
      OR EXISTS (SELECT 1 FROM unnest(brand_kit_save.p_words) AS w (word)
        WHERE w.word IS NULL OR char_length(w.word) NOT BETWEEN 1 AND 60) THEN
    RAISE EXCEPTION 'brand_kit_save: the words or the version are out of bounds' USING ERRCODE = '22023';
  END IF;
  UPDATE app.brand_kits AS k SET banned_words = brand_kit_save.p_words, version = k.version + 1,
      updated_at = clock_timestamp()
    WHERE k.workspace_id = brand_kit_save.p_ws AND k.version = brand_kit_save.p_expected
    RETURNING k.banned_words, k.version INTO saved;
  IF NOT FOUND THEN
    -- The first save makes the row; a workspace with none reads as version 1.
    IF brand_kit_save.p_expected = 1 THEN
      INSERT INTO app.brand_kits AS k (workspace_id, banned_words, version)
        VALUES (brand_kit_save.p_ws, brand_kit_save.p_words, 2)
        ON CONFLICT DO NOTHING
        RETURNING k.banned_words, k.version INTO saved;
    END IF;
    IF saved IS NULL THEN
      SELECT k.version INTO current_version FROM app.brand_kits AS k WHERE k.workspace_id = brand_kit_save.p_ws;
      RAISE EXCEPTION 'brand_kit_save: version_changed' USING ERRCODE = 'SH409',
        DETAIL = 'current_version ' || coalesce(current_version, 1);
    END IF;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN QUERY SELECT saved.banned_words, saved.version;
END
$$;

ALTER FUNCTION app.brand_kit_save(p_ws uuid, p_words text[], p_expected integer) OWNER TO shoutory_definer;
REVOKE ALL ON FUNCTION app.brand_kit_save(p_ws uuid, p_words text[], p_expected integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.brand_kit_save(p_ws uuid, p_words text[], p_expected integer) TO shoutory_app;

RESET ROLE;

ALTER TABLE ONLY app.tenant_data_catalog NO FORCE ROW LEVEL SECURITY;

INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('brand_kits', 'workspace', true, true, NULL, '{workspace_id,banned_words,version,updated_at}', 0);

ALTER TABLE ONLY app.tenant_data_catalog FORCE ROW LEVEL SECURITY;

INSERT INTO app.definer_purposes (table_name, command, purpose, check_allowed)
  SELECT t.name, 'select', 'brand_kit_save', false
    FROM unnest(ARRAY['organizations', 'organization_members', 'workspaces', 'workspace_members', 'roles']) AS t (name);

INSERT INTO app.definer_purposes (table_name, command, purpose, check_allowed) VALUES
  ('brand_kits', 'select', 'brand_kit_save', false),
  ('brand_kits', 'insert', 'brand_kit_save', false),
  ('brand_kits', 'update', 'brand_kit_save', true),
  ('brand_kits', 'select', 'export_run', false),
  ('brand_kits', 'select', 'purge_rows', false),
  ('brand_kits', 'delete', 'purge_rows', false);

CALL app.rebuild_definer_policies('organizations');
CALL app.rebuild_definer_policies('organization_members');
CALL app.rebuild_definer_policies('workspaces');
CALL app.rebuild_definer_policies('workspace_members');
CALL app.rebuild_definer_policies('roles');
CALL app.rebuild_definer_policies('brand_kits');
