-- The last generation of a stored key that a workspace was told its provider refuses, so that a refused key is told
-- once however many calls meet it. Only the functions here reach the table, and a row goes with its key.

CREATE TABLE app.ai_key_notices (
    organization_id uuid NOT NULL,
    workspace_id uuid NOT NULL,
    credential_id uuid NOT NULL,
    generation integer NOT NULL,
    CONSTRAINT ai_key_notices_pkey PRIMARY KEY (workspace_id, credential_id),
    CONSTRAINT ai_key_notices_generation_check CHECK ((generation >= 1))
);

ALTER TABLE app.ai_key_notices OWNER TO shoutory_owner;

ALTER TABLE app.ai_key_notices ADD CONSTRAINT ai_key_notices_workspace_fkey FOREIGN KEY (organization_id, workspace_id) REFERENCES app.workspaces(organization_id, id) ON DELETE CASCADE NOT VALID;
ALTER TABLE app.ai_key_notices ADD CONSTRAINT ai_key_notices_credential_fkey FOREIGN KEY (organization_id, credential_id) REFERENCES app.ai_credentials(organization_id, id) ON DELETE CASCADE NOT VALID;

-- The removal of a key or of a workspace finds its rows here.
-- shoutory:accepted-lock the table is new and empty
CREATE INDEX ai_key_notices_credential_idx ON app.ai_key_notices USING btree (organization_id, credential_id);
-- shoutory:accepted-lock the table is new and empty
CREATE INDEX ai_key_notices_workspace_idx ON app.ai_key_notices USING btree (organization_id, workspace_id);

ALTER TABLE app.ai_key_notices ENABLE ROW LEVEL SECURITY;
ALTER TABLE ONLY app.ai_key_notices FORCE ROW LEVEL SECURITY;

CREATE POLICY portal_restrictive ON app.ai_key_notices AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'));
CREATE POLICY w_select ON app.ai_key_notices FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

GRANT SELECT,INSERT,DELETE ON TABLE app.ai_key_notices TO shoutory_definer;
GRANT UPDATE(generation) ON TABLE app.ai_key_notices TO shoutory_definer;

SET ROLE shoutory_definer;

-- A provider refused the key a call of this workspace used. One event for each generation of the key: the upsert
-- decides, so two calls refused at the same moment write one. A key replaced while the call was on its way is not the
-- one refused, so an older generation writes nothing and is no error.
CREATE FUNCTION app.ai_key_failing(p_ws uuid, p_key uuid, p_generation integer) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  org uuid;
  held record;
BEGIN
  PERFORM set_config('app.job_purpose', 'ai_key_failing', true);
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL
     OR NOT app.has_permission(p_ws, caller, 'posts.edit') THEN
    RAISE EXCEPTION 'ai_key_failing: refused' USING ERRCODE = '42501';
  END IF;
  SELECT w.organization_id INTO org FROM app.workspaces AS w WHERE w.id = p_ws;
  -- Held so that a revoke waits, or has already removed the key. A generation the key never had is not taken.
  SELECT c.workspace_id, c.generation INTO held FROM app.ai_credentials AS c
    WHERE c.id = p_key AND c.organization_id = org AND c.revoked_at IS NULL AND c.generation >= p_generation
      AND (c.workspace_id = p_ws OR c.workspace_id IS NULL)
    FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ai_key_failing: refused' USING ERRCODE = '42501';
  END IF;
  IF held.workspace_id IS NULL THEN
    PERFORM 1 FROM app.ai_credential_workspaces AS g
      WHERE g.credential_id = p_key AND g.workspace_id = p_ws FOR SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'ai_key_failing: refused' USING ERRCODE = '42501';
    END IF;
  END IF;
  IF held.generation = p_generation THEN
    INSERT INTO app.ai_key_notices AS n (organization_id, workspace_id, credential_id, generation)
      VALUES (org, p_ws, p_key, p_generation)
      ON CONFLICT ON CONSTRAINT ai_key_notices_pkey DO UPDATE SET generation = excluded.generation
        WHERE n.generation < excluded.generation;
    IF FOUND THEN
      INSERT INTO app.outbox (workspace_id, type, payload)
        VALUES (p_ws, 'ai.key_failing', jsonb_build_object('credential_id', p_key));
    END IF;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;
ALTER FUNCTION app.ai_key_failing(p_ws uuid, p_key uuid, p_generation integer) OWNER TO shoutory_definer;
REVOKE ALL ON FUNCTION app.ai_key_failing(p_ws uuid, p_key uuid, p_generation integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.ai_key_failing(p_ws uuid, p_key uuid, p_generation integer) TO shoutory_app;

-- What a revoke ends, whoever asked: the sealed bytes, the grants and what was told about the key. The caller holds
-- the row's lock and writes the audit row.
CREATE OR REPLACE FUNCTION app.ai_key_destroy(p_key uuid) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  UPDATE app.ai_credentials AS c SET revoked_at = clock_timestamp(), updated_at = clock_timestamp(),
      key_format_version = NULL, key_key_id = NULL, key_iv = NULL, key_ciphertext = NULL, key_auth_tag = NULL,
      key_wrap_iv = NULL, key_wrap_tag = NULL, key_wrapped_dek = NULL
    WHERE c.id = p_key;
  DELETE FROM app.ai_credential_workspaces AS g WHERE g.credential_id = p_key;
  DELETE FROM app.ai_key_notices AS n WHERE n.credential_id = p_key;
END
$$;

-- As before, and what was told about the key goes along: the same key sealed again under a new master key is not a
-- new one. The notices change under the key's row lock.
CREATE OR REPLACE FUNCTION app.ai_credentials_reseal_write(p_id uuid, p_generation integer, p_ciphertext bytea, p_iv bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_key_id text, p_format_version integer) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  stored integer;
  org uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'ai_credentials_reseal_write', true);
  SELECT c.generation, c.organization_id INTO stored, org FROM app.ai_credentials AS c
    WHERE c.id = p_id AND c.revoked_at IS NULL FOR UPDATE;
  IF NOT FOUND OR stored <> p_generation THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN 'busy';
  END IF;
  UPDATE app.ai_credentials AS c SET key_ciphertext = p_ciphertext, key_iv = p_iv, key_auth_tag = p_auth_tag,
      key_wrap_iv = p_wrap_iv, key_wrap_tag = p_wrap_tag, key_wrapped_dek = p_wrapped_dek, key_key_id = p_key_id,
      key_format_version = p_format_version, generation = p_generation + 1
    WHERE c.id = p_id;
  UPDATE app.ai_key_notices AS n SET generation = p_generation + 1
    WHERE n.organization_id = org AND n.credential_id = p_id AND n.generation = p_generation;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN 'resealed';
END
$$;

RESET ROLE;

ALTER TABLE ONLY app.tenant_data_catalog NO FORCE ROW LEVEL SECURITY;

INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('ai_key_notices', 'workspace', false, true, NULL, NULL, 0);

ALTER TABLE ONLY app.tenant_data_catalog FORCE ROW LEVEL SECURITY;

INSERT INTO app.definer_purposes (table_name, command, purpose, check_allowed)
  SELECT t.name, 'select', 'ai_key_failing', false
    FROM unnest(ARRAY['organizations', 'organization_members', 'workspaces', 'workspace_members', 'roles']) AS t (name);

INSERT INTO app.definer_purposes (table_name, command, purpose, check_allowed) VALUES
  ('ai_credentials', 'select', 'ai_key_failing', false),
  -- A row lock needs the update policy; these two change nothing.
  ('ai_credentials', 'update', 'ai_key_failing', false),
  ('ai_credential_workspaces', 'select', 'ai_key_failing', false),
  ('ai_credential_workspaces', 'update', 'ai_key_failing', false),
  ('ai_key_notices', 'select', 'ai_key_failing', false),
  ('ai_key_notices', 'insert', 'ai_key_failing', false),
  ('ai_key_notices', 'update', 'ai_key_failing', true),
  ('outbox', 'insert', 'ai_key_failing', false),
  ('ai_key_notices', 'select', 'ai_credentials_reseal_write', false),
  ('ai_key_notices', 'update', 'ai_credentials_reseal_write', true),
  ('ai_key_notices', 'select', 'ai_key_write', false),
  ('ai_key_notices', 'delete', 'ai_key_write', false),
  ('ai_key_notices', 'select', 'purge_rows', false),
  ('ai_key_notices', 'delete', 'purge_rows', false);

CALL app.rebuild_definer_policies('organizations');
CALL app.rebuild_definer_policies('organization_members');
CALL app.rebuild_definer_policies('workspaces');
CALL app.rebuild_definer_policies('workspace_members');
CALL app.rebuild_definer_policies('roles');
CALL app.rebuild_definer_policies('ai_credentials');
CALL app.rebuild_definer_policies('ai_credential_workspaces');
CALL app.rebuild_definer_policies('ai_key_notices');
CALL app.rebuild_definer_policies('outbox');
