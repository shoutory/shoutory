-- a customer's own AI provider keys, the workspaces an organization key serves, and the model servers they may reach

SET LOCAL check_function_bodies = false;

-- A server of the customer's own. It is never edited, so a key never follows a changed address, and it is removed by
-- state.
CREATE TABLE app.ai_host_allowlist (
    id uuid DEFAULT uuidv7() NOT NULL,
    organization_id uuid NOT NULL,
    provider_kind text NOT NULL,
    scheme text NOT NULL,
    host text NOT NULL,
    port integer NOT NULL,
    base_path text DEFAULT '' NOT NULL,
    state text DEFAULT 'active' NOT NULL,
    created_by uuid NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    removed_at timestamp with time zone,
    CONSTRAINT ai_host_allowlist_pkey PRIMARY KEY (id),
    CONSTRAINT ai_host_allowlist_organization_id_id_key UNIQUE (organization_id, id),
    CONSTRAINT ai_host_allowlist_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES app.organizations(id) ON DELETE CASCADE,
    CONSTRAINT ai_host_allowlist_provider_kind_check CHECK ((provider_kind = 'openai_compatible')),
    CONSTRAINT ai_host_allowlist_scheme_check CHECK ((scheme IN ('http', 'https'))),
    CONSTRAINT ai_host_allowlist_host_check CHECK ((char_length(host) BETWEEN 1 AND 253)),
    CONSTRAINT ai_host_allowlist_port_check CHECK ((port BETWEEN 1 AND 65535)),
    CONSTRAINT ai_host_allowlist_base_path_check CHECK (((char_length(base_path) <= 200) AND (base_path ~ '^(/[^?#]*)?$'))),
    CONSTRAINT ai_host_allowlist_state_check CHECK ((state IN ('active', 'removed'))),
    CONSTRAINT ai_host_allowlist_removed_check CHECK (((state = 'removed') = (removed_at IS NOT NULL)))
);

ALTER TABLE app.ai_host_allowlist OWNER TO shoutory_owner;

-- shoutory:accepted-lock the table is new and empty
CREATE UNIQUE INDEX ai_host_allowlist_live_key ON app.ai_host_allowlist USING btree (organization_id, provider_kind, host, port, base_path) WHERE (state = 'active');

CREATE TABLE app.ai_credentials (
    id uuid DEFAULT uuidv7() NOT NULL,
    scope text NOT NULL,
    organization_id uuid NOT NULL,
    workspace_id uuid,
    provider_kind text NOT NULL,
    host_entry_id uuid,
    label text NOT NULL,
    last4 text,
    generation integer DEFAULT 1 NOT NULL,
    key_format_version integer,
    key_key_id text,
    key_iv bytea,
    key_ciphertext bytea,
    key_auth_tag bytea,
    key_wrap_iv bytea,
    key_wrap_tag bytea,
    key_wrapped_dek bytea,
    created_by uuid NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    revoked_at timestamp with time zone,
    CONSTRAINT ai_credentials_pkey PRIMARY KEY (id),
    CONSTRAINT ai_credentials_organization_id_id_key UNIQUE (organization_id, id),
    CONSTRAINT ai_credentials_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES app.organizations(id) ON DELETE CASCADE,
    CONSTRAINT ai_credentials_workspace_fkey FOREIGN KEY (organization_id, workspace_id) REFERENCES app.workspaces(organization_id, id),
    CONSTRAINT ai_credentials_host_entry_fkey FOREIGN KEY (organization_id, host_entry_id) REFERENCES app.ai_host_allowlist(organization_id, id) ON DELETE CASCADE,
    CONSTRAINT ai_credentials_scope_check CHECK ((scope IN ('workspace', 'org'))),
    CONSTRAINT ai_credentials_owner_check CHECK (((scope = 'workspace') = (workspace_id IS NOT NULL))),
    CONSTRAINT ai_credentials_provider_kind_check CHECK ((provider_kind IN ('openai', 'anthropic', 'groq', 'deepseek', 'openai_compatible'))),
    CONSTRAINT ai_credentials_host_check CHECK (((provider_kind = 'openai_compatible') = (host_entry_id IS NOT NULL))),
    CONSTRAINT ai_credentials_label_check CHECK ((char_length(label) BETWEEN 1 AND 64)),
    CONSTRAINT ai_credentials_last4_check CHECK ((char_length(last4) = 4)),
    CONSTRAINT ai_credentials_generation_check CHECK ((generation >= 1)),
    CONSTRAINT ai_credentials_key_id_check CHECK ((key_key_id ~ '^[a-z0-9-]{1,32}$')),
    -- A live key has every sealed part; a revoked one has none.
    CONSTRAINT ai_credentials_sealed_check CHECK ((num_nulls(key_format_version, key_key_id, key_iv, key_ciphertext, key_auth_tag, key_wrap_iv, key_wrap_tag, key_wrapped_dek) = CASE WHEN revoked_at IS NULL THEN 0 ELSE 8 END))
);

ALTER TABLE app.ai_credentials OWNER TO shoutory_owner;

-- One live key for an owner, a provider and a server; a provider with no server counts as one.
-- shoutory:accepted-lock the table is new and empty
CREATE UNIQUE INDEX ai_credentials_live_key ON app.ai_credentials USING btree (organization_id, workspace_id, provider_kind, host_entry_id) NULLS NOT DISTINCT WHERE (revoked_at IS NULL);

CREATE TABLE app.ai_credential_workspaces (
    organization_id uuid NOT NULL,
    credential_id uuid NOT NULL,
    workspace_id uuid NOT NULL,
    granted_by uuid NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT ai_credential_workspaces_pkey PRIMARY KEY (credential_id, workspace_id),
    CONSTRAINT ai_credential_workspaces_credential_fkey FOREIGN KEY (organization_id, credential_id) REFERENCES app.ai_credentials(organization_id, id) ON DELETE CASCADE,
    CONSTRAINT ai_credential_workspaces_workspace_fkey FOREIGN KEY (organization_id, workspace_id) REFERENCES app.workspaces(organization_id, id)
);

ALTER TABLE app.ai_credential_workspaces OWNER TO shoutory_owner;

-- The removal of a workspace deletes both tables' rows by workspace.
-- shoutory:accepted-lock the table is new and empty
CREATE INDEX ai_credentials_workspace_idx ON app.ai_credentials USING btree (workspace_id) WHERE (workspace_id IS NOT NULL);
-- shoutory:accepted-lock the table is new and empty
CREATE INDEX ai_credential_workspaces_workspace_idx ON app.ai_credential_workspaces USING btree (workspace_id);

ALTER TABLE app.ai_host_allowlist ENABLE ROW LEVEL SECURITY;
ALTER TABLE ONLY app.ai_host_allowlist FORCE ROW LEVEL SECURITY;
ALTER TABLE app.ai_credentials ENABLE ROW LEVEL SECURITY;
ALTER TABLE ONLY app.ai_credentials FORCE ROW LEVEL SECURITY;
ALTER TABLE app.ai_credential_workspaces ENABLE ROW LEVEL SECURITY;
ALTER TABLE ONLY app.ai_credential_workspaces FORCE ROW LEVEL SECURITY;

CREATE POLICY portal_restrictive ON app.ai_host_allowlist AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'));
CREATE POLICY portal_restrictive ON app.ai_credentials AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'));
CREATE POLICY portal_restrictive ON app.ai_credential_workspaces AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'));

-- A server's address is for who manages the organization's keys; a workspace's key manager reads it through a function.
CREATE POLICY o_select ON app.ai_host_allowlist FOR SELECT TO shoutory_app, shoutory_worker USING (((organization_id = ( SELECT app.org() AS org)) AND (EXISTS ( SELECT 1 FROM app.organization_members m WHERE ((m.organization_id = ( SELECT app.org() AS org)) AND (m.user_id = ( SELECT app.principal_id() AS principal_id)) AND (m.org_role IN ('owner', 'admin')))))));

-- A workspace sees its own keys and links. A row of the organization has no workspace, so only the second policy, for
-- an Owner or Admin, shows it.
CREATE POLICY w_select ON app.ai_credentials FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));
CREATE POLICY o_select ON app.ai_credentials FOR SELECT TO shoutory_app, shoutory_worker USING (((workspace_id IS NULL) AND (organization_id = ( SELECT app.org() AS org)) AND (EXISTS ( SELECT 1 FROM app.organization_members m WHERE ((m.organization_id = ( SELECT app.org() AS org)) AND (m.user_id = ( SELECT app.principal_id() AS principal_id)) AND (m.org_role IN ('owner', 'admin')))))));
CREATE POLICY o_select ON app.ai_credential_workspaces FOR SELECT TO shoutory_app, shoutory_worker USING (((organization_id = ( SELECT app.org() AS org)) AND (EXISTS ( SELECT 1 FROM app.organization_members m WHERE ((m.organization_id = ( SELECT app.org() AS org)) AND (m.user_id = ( SELECT app.principal_id() AS principal_id)) AND (m.org_role IN ('owner', 'admin')))))));

-- No sealed column is granted to the application: sealed bytes go in and come out through the functions below.
GRANT SELECT ON TABLE app.ai_host_allowlist TO shoutory_app;
GRANT SELECT(id, scope, organization_id, workspace_id, provider_kind, host_entry_id, label, last4, generation, created_by, created_at, updated_at, revoked_at) ON TABLE app.ai_credentials TO shoutory_app;
GRANT SELECT ON TABLE app.ai_credential_workspaces TO shoutory_app;
GRANT SELECT,INSERT,DELETE ON TABLE app.ai_host_allowlist TO shoutory_definer;
GRANT UPDATE(state, removed_at) ON TABLE app.ai_host_allowlist TO shoutory_definer;
GRANT SELECT,INSERT,DELETE ON TABLE app.ai_credentials TO shoutory_definer;
GRANT UPDATE(generation, last4, key_format_version, key_key_id, key_iv, key_ciphertext, key_auth_tag, key_wrap_iv, key_wrap_tag, key_wrapped_dek, updated_at, revoked_at) ON TABLE app.ai_credentials TO shoutory_definer;
GRANT SELECT,INSERT,DELETE ON TABLE app.ai_credential_workspaces TO shoutory_definer;
-- A row lock needs an update right.
GRANT UPDATE(created_at) ON TABLE app.ai_credential_workspaces TO shoutory_definer;

SET ROLE shoutory_definer;

-- The salt of a workspace's sealed settings, made on first use; the caller may change the workspace's settings.
CREATE FUNCTION app.settings_salt_ensure(p_ws uuid, p_salt bytea) RETURNS bytea
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  held bytea;
BEGIN
  PERFORM set_config('app.job_purpose', 'settings_salt_ensure', true);
  PERFORM app.credential_caller(p_ws, 'settings.manage');
  IF p_salt IS NULL OR octet_length(p_salt) <> 32 THEN
    RAISE EXCEPTION 'settings_salt_ensure: the salt must be 32 bytes' USING ERRCODE = '22023';
  END IF;
  INSERT INTO app.workspace_key_salts (workspace_id, salt) VALUES (p_ws, p_salt)
    ON CONFLICT ON CONSTRAINT workspace_key_salts_pkey DO NOTHING;
  SELECT s.salt INTO held FROM app.workspace_key_salts AS s WHERE s.workspace_id = p_ws;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN held;
END
$$;
ALTER FUNCTION app.settings_salt_ensure(p_ws uuid, p_salt bytea) OWNER TO shoutory_definer;

-- The organization's Owner or an Admin. A workspace invitation makes no organization membership, so someone who holds a
-- workspace here is told the role is too low, and only a stranger that there is nothing.
CREATE FUNCTION app.ai_admin_guard(fname text, p_org uuid) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF app.principal_kind() = 'user'
    AND NOT EXISTS (SELECT 1 FROM app.organization_members AS m
      WHERE m.organization_id = p_org AND m.user_id = app.principal_id())
    AND EXISTS (SELECT 1 FROM app.workspace_members AS m JOIN app.workspaces AS w ON w.id = m.workspace_id
      WHERE w.organization_id = p_org AND m.user_id = app.principal_id()) THEN
    RAISE EXCEPTION 'ai_org: rank_too_low' USING ERRCODE = 'SH403';
  END IF;
  PERFORM app.branding_org_guard(fname, p_org);
END
$$;
ALTER FUNCTION app.ai_admin_guard(fname text, p_org uuid) OWNER TO shoutory_definer;

-- An organization's keys and grants: its Owner or an Admin, and never a personal organization.
CREATE FUNCTION app.ai_org_guard(fname text, p_org uuid) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  PERFORM app.ai_admin_guard(fname, p_org);
  IF EXISTS (SELECT 1 FROM app.organizations AS o WHERE o.id = p_org AND o.type = 'personal') THEN
    RAISE EXCEPTION 'ai_org: team_organization_only' USING ERRCODE = 'SH403';
  END IF;
END
$$;
ALTER FUNCTION app.ai_org_guard(fname text, p_org uuid) OWNER TO shoutory_definer;

-- The caller of a write to one key, and the organization the key belongs to: with a workspace, its settings manager.
CREATE FUNCTION app.ai_key_owner(fname text, p_org uuid, p_ws uuid) RETURNS uuid
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF p_ws IS NULL THEN
    PERFORM app.ai_org_guard(fname, p_org);
    RETURN p_org;
  END IF;
  PERFORM app.credential_caller(p_ws, 'settings.manage');
  RETURN (SELECT w.organization_id FROM app.workspaces AS w WHERE w.id = p_ws);
END
$$;
ALTER FUNCTION app.ai_key_owner(fname text, p_org uuid, p_ws uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.ai_org_salt_ensure(p_org uuid, p_salt bytea) RETURNS bytea
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  held bytea;
BEGIN
  PERFORM set_config('app.job_purpose', 'ai_org_salt_ensure', true);
  PERFORM app.ai_org_guard('ai_org_salt_ensure', p_org);
  IF p_salt IS NULL OR octet_length(p_salt) <> 32 THEN
    RAISE EXCEPTION 'ai_org_salt_ensure: the salt must be 32 bytes' USING ERRCODE = '22023';
  END IF;
  INSERT INTO app.organization_key_salts (organization_id, salt) VALUES (p_org, p_salt)
    ON CONFLICT ON CONSTRAINT organization_key_salts_pkey DO NOTHING;
  SELECT s.salt INTO held FROM app.organization_key_salts AS s WHERE s.organization_id = p_org;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN held;
END
$$;
ALTER FUNCTION app.ai_org_salt_ensure(p_org uuid, p_salt bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.ai_key_create(p_org uuid, p_ws uuid, p_id uuid, p_provider_kind text, p_host_entry uuid, p_label text, p_last4 text, p_format_version integer, p_key_id text, p_iv bytea, p_ciphertext bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_request_id text, p_ip bytea) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  org uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'ai_key_write', true);
  org := app.ai_key_owner('ai_key_create', p_org, p_ws);
  IF p_host_entry IS NOT NULL THEN
    PERFORM 1 FROM app.ai_host_allowlist AS h
      WHERE h.id = p_host_entry AND h.organization_id = org AND h.state = 'active' FOR SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'ai_key: refused' USING ERRCODE = '42501';
    END IF;
  END IF;
  INSERT INTO app.ai_credentials (id, scope, organization_id, workspace_id, provider_kind, host_entry_id, label, last4,
      key_format_version, key_key_id, key_iv, key_ciphertext, key_auth_tag, key_wrap_iv, key_wrap_tag, key_wrapped_dek,
      created_by)
    VALUES (p_id, CASE WHEN p_ws IS NULL THEN 'org' ELSE 'workspace' END, org, p_ws, p_provider_kind, p_host_entry,
      p_label, p_last4, p_format_version, p_key_id, p_iv, p_ciphertext, p_auth_tag, p_wrap_iv, p_wrap_tag,
      p_wrapped_dek, app.principal_id());
  PERFORM app.audit_append(p_ws, org, app.principal_kind(), app.principal_id()::text, 'ai_key.created', 'ai_key',
    p_id::text, p_request_id, p_ip, jsonb_build_object('provider', p_provider_kind));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;
ALTER FUNCTION app.ai_key_create(p_org uuid, p_ws uuid, p_id uuid, p_provider_kind text, p_host_entry uuid, p_label text, p_last4 text, p_format_version integer, p_key_id text, p_iv bytea, p_ciphertext bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_request_id text, p_ip bytea) OWNER TO shoutory_definer;

-- A new key in the same row: the old ciphertext is overwritten, and the generation it was bound to ends.
CREATE FUNCTION app.ai_key_rotate(p_org uuid, p_ws uuid, p_key uuid, p_generation integer, p_last4 text, p_format_version integer, p_key_id text, p_iv bytea, p_ciphertext bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_request_id text, p_ip bytea) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  org uuid;
  held record;
BEGIN
  PERFORM set_config('app.job_purpose', 'ai_key_write', true);
  org := app.ai_key_owner('ai_key_rotate', p_org, p_ws);
  SELECT c.generation, c.provider_kind INTO held FROM app.ai_credentials AS c
    WHERE c.id = p_key AND c.organization_id = org AND c.workspace_id IS NOT DISTINCT FROM p_ws
      AND c.revoked_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ai_key: refused' USING ERRCODE = '42501';
  END IF;
  IF p_generation IS DISTINCT FROM held.generation + 1 THEN
    RAISE EXCEPTION 'ai_key: version_changed' USING ERRCODE = 'SH409';
  END IF;
  UPDATE app.ai_credentials AS c SET generation = p_generation, last4 = p_last4,
      key_format_version = p_format_version, key_key_id = p_key_id, key_iv = p_iv, key_ciphertext = p_ciphertext,
      key_auth_tag = p_auth_tag, key_wrap_iv = p_wrap_iv, key_wrap_tag = p_wrap_tag, key_wrapped_dek = p_wrapped_dek,
      updated_at = clock_timestamp()
    WHERE c.id = p_key;
  PERFORM app.audit_append(p_ws, org, app.principal_kind(), app.principal_id()::text, 'ai_key.rotated', 'ai_key',
    p_key::text, p_request_id, p_ip, jsonb_build_object('provider', held.provider_kind));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;
ALTER FUNCTION app.ai_key_rotate(p_org uuid, p_ws uuid, p_key uuid, p_generation integer, p_last4 text, p_format_version integer, p_key_id text, p_iv bytea, p_ciphertext bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_request_id text, p_ip bytea) OWNER TO shoutory_definer;

-- What a revoke ends, whoever asked: the sealed bytes and the grants. The caller holds the row's lock and writes the
-- audit row.
CREATE FUNCTION app.ai_key_destroy(p_key uuid) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  UPDATE app.ai_credentials AS c SET revoked_at = clock_timestamp(), updated_at = clock_timestamp(),
      key_format_version = NULL, key_key_id = NULL, key_iv = NULL, key_ciphertext = NULL, key_auth_tag = NULL,
      key_wrap_iv = NULL, key_wrap_tag = NULL, key_wrapped_dek = NULL
    WHERE c.id = p_key;
  DELETE FROM app.ai_credential_workspaces AS g WHERE g.credential_id = p_key;
END
$$;
ALTER FUNCTION app.ai_key_destroy(p_key uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.ai_key_revoke(p_org uuid, p_ws uuid, p_key uuid, p_request_id text, p_ip bytea) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  org uuid;
  held record;
BEGIN
  PERFORM set_config('app.job_purpose', 'ai_key_write', true);
  org := app.ai_key_owner('ai_key_revoke', p_org, p_ws);
  SELECT c.provider_kind INTO held FROM app.ai_credentials AS c
    WHERE c.id = p_key AND c.organization_id = org AND c.workspace_id IS NOT DISTINCT FROM p_ws
      AND c.revoked_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ai_key: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM app.ai_key_destroy(p_key);
  PERFORM app.audit_append(p_ws, org, app.principal_kind(), app.principal_id()::text, 'ai_key.revoked', 'ai_key',
    p_key::text, p_request_id, p_ip, jsonb_build_object('provider', held.provider_kind));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;
ALTER FUNCTION app.ai_key_revoke(p_org uuid, p_ws uuid, p_key uuid, p_request_id text, p_ip bytea) OWNER TO shoutory_definer;

-- A server of the organization, its Owner or an Admin only; a personal organization may hold servers too. The guard
-- locks the organization, so two adds cannot both pass the cap.
CREATE FUNCTION app.ai_host_add(p_org uuid, p_id uuid, p_scheme text, p_host text, p_port integer, p_base_path text, p_request_id text, p_ip bytea) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'ai_key_write', true);
  PERFORM app.ai_admin_guard('ai_host_add', p_org);
  IF (SELECT count(*) FROM app.ai_host_allowlist AS h WHERE h.organization_id = p_org AND h.state = 'active') >= 20 THEN
    RAISE EXCEPTION 'ai_host: limit_reached' USING ERRCODE = '53400';
  END IF;
  IF EXISTS (SELECT 1 FROM app.ai_host_allowlist AS h WHERE h.organization_id = p_org AND h.state = 'active'
      AND h.host = p_host AND h.port = p_port AND h.base_path = p_base_path) THEN
    RAISE EXCEPTION 'ai_host: conflict' USING ERRCODE = 'SH409';
  END IF;
  INSERT INTO app.ai_host_allowlist (id, organization_id, provider_kind, scheme, host, port, base_path, created_by)
    VALUES (p_id, p_org, 'openai_compatible', p_scheme, p_host, p_port, p_base_path, app.principal_id());
  PERFORM app.audit_append(NULL, p_org, app.principal_kind(), app.principal_id()::text, 'ai_host.added', 'ai_host',
    p_id::text, p_request_id, p_ip, jsonb_build_object('host', p_host, 'port', p_port));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;
ALTER FUNCTION app.ai_host_add(p_org uuid, p_id uuid, p_scheme text, p_host text, p_port integer, p_base_path text, p_request_id text, p_ip bytea) OWNER TO shoutory_definer;

-- Removing a server revokes every key on it here, so no key is left that names an address nobody may call. The entry
-- is locked first: a save on it waits and then finds it removed. Returns the keys that stopped.
CREATE FUNCTION app.ai_host_remove(p_org uuid, p_id uuid, p_request_id text, p_ip bytea) RETURNS SETOF uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  held record;
  used record;
  stopped uuid[];
  one uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'ai_key_write', true);
  PERFORM app.ai_admin_guard('ai_host_remove', p_org);
  SELECT h.host, h.port INTO held FROM app.ai_host_allowlist AS h
    WHERE h.id = p_id AND h.organization_id = p_org AND h.state = 'active' FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ai_host: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM app.ai_credentials AS c
    WHERE c.organization_id = p_org AND c.host_entry_id = p_id AND c.revoked_at IS NULL ORDER BY c.id FOR UPDATE;
  stopped := ARRAY(SELECT c.id FROM app.ai_credentials AS c
    WHERE c.organization_id = p_org AND c.host_entry_id = p_id AND c.revoked_at IS NULL ORDER BY c.id);
  FOREACH one IN ARRAY stopped LOOP
    PERFORM app.ai_key_destroy(one);
    RETURN NEXT one;
  END LOOP;
  UPDATE app.ai_host_allowlist AS h SET state = 'removed', removed_at = clock_timestamp() WHERE h.id = p_id;
  -- The audit heads are taken last and in one order: the head of no workspace, then the workspaces ascending.
  PERFORM app.audit_append(NULL, p_org, app.principal_kind(), app.principal_id()::text, 'ai_host.removed', 'ai_host',
    p_id::text, p_request_id, p_ip, jsonb_build_object('host', held.host, 'port', held.port));
  FOR used IN SELECT c.id, c.workspace_id, c.provider_kind FROM app.ai_credentials AS c WHERE c.id = ANY (stopped)
      ORDER BY c.workspace_id NULLS FIRST, c.id LOOP
    PERFORM app.audit_append(used.workspace_id, p_org, app.principal_kind(), app.principal_id()::text,
      'ai_key.revoked', 'ai_key', used.id::text, p_request_id, p_ip,
      jsonb_build_object('provider', used.provider_kind));
  END LOOP;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;
ALTER FUNCTION app.ai_host_remove(p_org uuid, p_id uuid, p_request_id text, p_ip bytea) OWNER TO shoutory_definer;

-- What the organization's Owner or an Admin manages: its own keys with the workspaces each is granted to, and its
-- servers with every live key a removal would stop, the workspaces' own included.
CREATE FUNCTION app.ai_org_view(p_org uuid) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  seen jsonb;
BEGIN
  PERFORM set_config('app.job_purpose', 'ai_key_write', true);
  PERFORM app.ai_admin_guard('ai_org_view', p_org);
  SELECT jsonb_build_object(
    'keys', coalesce((SELECT jsonb_agg(jsonb_build_object('id', c.id, 'provider', c.provider_kind,
          'server_id', c.host_entry_id, 'label', c.label, 'last4', c.last4, 'created_at', c.created_at,
          'updated_at', c.updated_at,
          'added_by', (SELECT u.name FROM auth."user" AS u WHERE u.id = c.created_by),
          'workspace_ids', coalesce((SELECT jsonb_agg(g.workspace_id ORDER BY g.workspace_id)
              FROM app.ai_credential_workspaces AS g WHERE g.credential_id = c.id), '[]'::jsonb))
        ORDER BY c.created_at, c.id)
      FROM app.ai_credentials AS c
      WHERE c.organization_id = p_org AND c.workspace_id IS NULL AND c.revoked_at IS NULL), '[]'::jsonb),
    'servers', coalesce((SELECT jsonb_agg(jsonb_build_object('id', h.id, 'scheme', h.scheme, 'host', h.host,
          'port', h.port, 'base_path', h.base_path, 'created_at', h.created_at,
          'keys', coalesce((SELECT jsonb_agg(jsonb_build_object('id', c.id, 'workspace_id', c.workspace_id,
                'label', c.label) ORDER BY c.created_at, c.id)
              FROM app.ai_credentials AS c
              WHERE c.organization_id = p_org AND c.host_entry_id = h.id AND c.revoked_at IS NULL), '[]'::jsonb))
        ORDER BY h.created_at, h.id)
      FROM app.ai_host_allowlist AS h WHERE h.organization_id = p_org AND h.state = 'active'), '[]'::jsonb))
    INTO seen;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN seen;
END
$$;
ALTER FUNCTION app.ai_org_view(p_org uuid) OWNER TO shoutory_definer;

-- What a workspace's settings manager learns beyond its own keys' rows: who added each of them, the servers it may name,
-- and of which providers the organization's granted keys are. Nothing else of those keys, not even their id.
CREATE FUNCTION app.ai_workspace_view(p_ws uuid) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  seen jsonb;
BEGIN
  PERFORM set_config('app.job_purpose', 'ai_key_write', true);
  PERFORM app.credential_caller(p_ws, 'settings.manage');
  SELECT jsonb_build_object(
    'added_by', coalesce((SELECT jsonb_object_agg(c.id, u.name)
      FROM app.ai_credentials AS c LEFT JOIN auth."user" AS u ON u.id = c.created_by
      WHERE c.workspace_id = p_ws AND c.revoked_at IS NULL), '{}'::jsonb),
    'organization_providers', coalesce((SELECT jsonb_agg(DISTINCT c.provider_kind)
      FROM app.ai_credential_workspaces AS g JOIN app.ai_credentials AS c ON c.id = g.credential_id
      WHERE g.workspace_id = p_ws AND c.revoked_at IS NULL), '[]'::jsonb),
    'servers', coalesce((SELECT jsonb_agg(jsonb_build_object('id', h.id, 'scheme', h.scheme, 'host', h.host,
          'port', h.port, 'base_path', h.base_path) ORDER BY h.created_at, h.id)
      FROM app.ai_host_allowlist AS h JOIN app.workspaces AS w ON w.organization_id = h.organization_id
      WHERE w.id = p_ws AND h.state = 'active'), '[]'::jsonb))
    INTO seen;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN seen;
END
$$;
ALTER FUNCTION app.ai_workspace_view(p_ws uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.ai_key_grant(p_org uuid, p_key uuid, p_ws uuid, p_request_id text, p_ip bytea) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'ai_key_grant', true);
  PERFORM app.ai_org_guard('ai_key_grant', p_org);
  IF NOT EXISTS (SELECT 1 FROM app.workspaces AS w WHERE w.id = p_ws AND w.organization_id = p_org) THEN
    RAISE EXCEPTION 'ai_key: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM app.ai_credentials AS c
    WHERE c.id = p_key AND c.organization_id = p_org AND c.scope = 'org' AND c.revoked_at IS NULL FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ai_key: refused' USING ERRCODE = '42501';
  END IF;
  INSERT INTO app.ai_credential_workspaces (organization_id, credential_id, workspace_id, granted_by)
    VALUES (p_org, p_key, p_ws, app.principal_id())
    ON CONFLICT ON CONSTRAINT ai_credential_workspaces_pkey DO NOTHING;
  IF FOUND THEN
    PERFORM app.audit_append(NULL, p_org, app.principal_kind(), app.principal_id()::text, 'ai_key.granted', 'ai_key',
      p_key::text, p_request_id, p_ip, jsonb_build_object('workspace_id', p_ws));
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;
ALTER FUNCTION app.ai_key_grant(p_org uuid, p_key uuid, p_ws uuid, p_request_id text, p_ip bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.ai_key_ungrant(p_org uuid, p_key uuid, p_ws uuid, p_request_id text, p_ip bytea) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'ai_key_grant', true);
  PERFORM app.ai_org_guard('ai_key_ungrant', p_org);
  DELETE FROM app.ai_credential_workspaces AS g
    WHERE g.organization_id = p_org AND g.credential_id = p_key AND g.workspace_id = p_ws;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ai_key: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM app.audit_append(NULL, p_org, app.principal_kind(), app.principal_id()::text, 'ai_key.ungranted', 'ai_key',
    p_key::text, p_request_id, p_ip, jsonb_build_object('workspace_id', p_ws));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;
ALTER FUNCTION app.ai_key_ungrant(p_org uuid, p_key uuid, p_ws uuid, p_request_id text, p_ip bytea) OWNER TO shoutory_definer;

-- The sealed bytes of the one key a call of this workspace uses: its own, else an organization key granted to it.
CREATE FUNCTION app.ai_key_for_use(p_ws uuid, p_provider_kind text, p_host_entry uuid) RETURNS TABLE(id uuid, scope text, organization_id uuid, workspace_id uuid, generation integer, provider_kind text, host_entry_id uuid, scheme text, host text, port integer, base_path text, salt bytea, key_format_version integer, key_key_id text, key_iv bytea, key_ciphertext bytea, key_auth_tag bytea, key_wrap_iv bytea, key_wrap_tag bytea, key_wrapped_dek bytea)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
#variable_conflict use_column
DECLARE
  prior text := current_setting('app.job_purpose', true);
  kind constant text := app.principal_kind();
  ok boolean;
BEGIN
  PERFORM set_config('app.job_purpose', 'ai_key_open', true);
  IF kind = 'user' THEN
    ok := app.member_permissions(p_ws, app.principal_id()) @> ARRAY['posts.edit'];
  ELSIF kind = 'job' THEN
    ok := p_ws = ANY (app.ws_ids());
  END IF;
  IF NOT coalesce(ok, false) THEN
    RAISE EXCEPTION 'ai_key: refused' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT c.id, c.scope, c.organization_id, c.workspace_id, c.generation, c.provider_kind, c.host_entry_id, h.scheme,
        h.host, h.port, h.base_path, coalesce(ws.salt, os.salt), c.key_format_version, c.key_key_id, c.key_iv,
        c.key_ciphertext, c.key_auth_tag, c.key_wrap_iv, c.key_wrap_tag, c.key_wrapped_dek
      FROM app.ai_credentials AS c
      JOIN app.workspaces AS w ON w.id = p_ws AND w.organization_id = c.organization_id
      LEFT JOIN app.ai_host_allowlist AS h ON h.id = c.host_entry_id
      LEFT JOIN app.workspace_key_salts AS ws ON ws.workspace_id = c.workspace_id
      LEFT JOIN app.organization_key_salts AS os ON c.workspace_id IS NULL AND os.organization_id = c.organization_id
      WHERE c.revoked_at IS NULL AND c.provider_kind = p_provider_kind
        AND c.host_entry_id IS NOT DISTINCT FROM p_host_entry AND (h.id IS NULL OR h.state = 'active')
        AND (c.workspace_id = p_ws OR (c.workspace_id IS NULL AND EXISTS (SELECT 1 FROM app.ai_credential_workspaces AS g
          WHERE g.credential_id = c.id AND g.workspace_id = p_ws)))
      ORDER BY (c.workspace_id IS NULL) LIMIT 1;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;
ALTER FUNCTION app.ai_key_for_use(p_ws uuid, p_provider_kind text, p_host_entry uuid) OWNER TO shoutory_definer;

-- One saved key by its id, for its test: the person who may replace it.
CREATE FUNCTION app.ai_key_sealed(p_org uuid, p_ws uuid, p_key uuid) RETURNS TABLE(id uuid, scope text, organization_id uuid, workspace_id uuid, generation integer, provider_kind text, host_entry_id uuid, scheme text, host text, port integer, base_path text, salt bytea, key_format_version integer, key_key_id text, key_iv bytea, key_ciphertext bytea, key_auth_tag bytea, key_wrap_iv bytea, key_wrap_tag bytea, key_wrapped_dek bytea)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
#variable_conflict use_column
DECLARE
  prior text := current_setting('app.job_purpose', true);
  org uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'ai_key_open', true);
  org := app.ai_key_owner('ai_key_sealed', p_org, p_ws);
  RETURN QUERY
    SELECT c.id, c.scope, c.organization_id, c.workspace_id, c.generation, c.provider_kind, c.host_entry_id, h.scheme,
        h.host, h.port, h.base_path, coalesce(ws.salt, os.salt), c.key_format_version, c.key_key_id, c.key_iv,
        c.key_ciphertext, c.key_auth_tag, c.key_wrap_iv, c.key_wrap_tag, c.key_wrapped_dek
      FROM app.ai_credentials AS c
      LEFT JOIN app.ai_host_allowlist AS h ON h.id = c.host_entry_id
      LEFT JOIN app.workspace_key_salts AS ws ON ws.workspace_id = c.workspace_id
      LEFT JOIN app.organization_key_salts AS os ON c.workspace_id IS NULL AND os.organization_id = c.organization_id
      WHERE c.id = p_key AND c.organization_id = org AND c.workspace_id IS NOT DISTINCT FROM p_ws
        AND c.revoked_at IS NULL AND (h.id IS NULL OR h.state = 'active');
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;
ALTER FUNCTION app.ai_key_sealed(p_org uuid, p_ws uuid, p_key uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.ai_credentials_reseal_batch(lim integer, active_key_id text, after_id uuid) RETURNS TABLE(id uuid, organization_id uuid, workspace_id uuid, generation integer, key_format_version integer, key_key_id text, key_iv bytea, key_ciphertext bytea, key_auth_tag bytea, key_wrap_iv bytea, key_wrap_tag bytea, key_wrapped_dek bytea, salt bytea)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
#variable_conflict use_column
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF lim IS NULL OR lim NOT BETWEEN 1 AND 500 OR ai_credentials_reseal_batch.active_key_id IS NULL THEN
    RAISE EXCEPTION 'ai_credentials_reseal_batch refuses this limit or key id' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'ai_credentials_reseal_batch', true);
  RETURN QUERY
    SELECT c.id, c.organization_id, c.workspace_id, c.generation, c.key_format_version, c.key_key_id, c.key_iv,
        c.key_ciphertext, c.key_auth_tag, c.key_wrap_iv, c.key_wrap_tag, c.key_wrapped_dek, coalesce(ws.salt, os.salt)
      FROM app.ai_credentials AS c
      LEFT JOIN app.workspace_key_salts AS ws ON ws.workspace_id = c.workspace_id
      LEFT JOIN app.organization_key_salts AS os ON c.workspace_id IS NULL AND os.organization_id = c.organization_id
      WHERE c.revoked_at IS NULL AND c.key_key_id <> ai_credentials_reseal_batch.active_key_id
        AND (ai_credentials_reseal_batch.after_id IS NULL OR c.id > ai_credentials_reseal_batch.after_id)
      ORDER BY c.id LIMIT lim;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;
ALTER FUNCTION app.ai_credentials_reseal_batch(lim integer, active_key_id text, after_id uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.ai_credentials_reseal_write(p_id uuid, p_generation integer, p_ciphertext bytea, p_iv bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_key_id text, p_format_version integer) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  stored integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'ai_credentials_reseal_write', true);
  SELECT c.generation INTO stored FROM app.ai_credentials AS c WHERE c.id = p_id AND c.revoked_at IS NULL FOR UPDATE;
  IF NOT FOUND OR stored <> p_generation THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN 'busy';
  END IF;
  UPDATE app.ai_credentials AS c SET key_ciphertext = p_ciphertext, key_iv = p_iv, key_auth_tag = p_auth_tag,
      key_wrap_iv = p_wrap_iv, key_wrap_tag = p_wrap_tag, key_wrapped_dek = p_wrapped_dek, key_key_id = p_key_id,
      key_format_version = p_format_version, generation = p_generation + 1
    WHERE c.id = p_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN 'resealed';
END
$$;
ALTER FUNCTION app.ai_credentials_reseal_write(p_id uuid, p_generation integer, p_ciphertext bytea, p_iv bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_key_id text, p_format_version integer) OWNER TO shoutory_definer;

CREATE OR REPLACE FUNCTION app.sealed_key_ids() RETURNS TABLE(key_id text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $_$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'sealed_key_ids', true);
  RETURN QUERY
    SELECT e.link_key_id FROM app.email_outbox AS e WHERE e.link_ciphertext IS NOT NULL
    UNION
    SELECT k.key_id FROM app.channel_credentials AS k WHERE k.state <> 'destroyed'
    UNION
    SELECT f.key_id FROM app.oauth_flows AS f
    UNION
    SELECT c.key_id FROM app.connect_challenges AS c WHERE c.key_id IS NOT NULL
    UNION
    SELECT a.secret_key_id FROM app.provider_instance_apps AS a
    UNION
    SELECT p.secret_key_id FROM app.provider_apps AS p
    UNION
    SELECT l.key_key_id FROM app.link_shortener_configs AS l
    UNION
    SELECT i.key_key_id FROM app.ai_credentials AS i WHERE i.revoked_at IS NULL
    UNION
    SELECT n.secret_key_id FROM app.notification_targets AS n
    UNION
    SELECT w.secret_key_id FROM app.webhook_endpoints AS w
    UNION
    SELECT w.previous_secret_key_id FROM app.webhook_endpoints AS w WHERE w.previous_secret_key_id IS NOT NULL
    UNION
    SELECT sp.secret_key_id FROM app.sso_providers AS sp
    UNION
    SELECT st.secret_key_id FROM app.sso_session_tokens AS st WHERE st.secret_key_id IS NOT NULL
    UNION
    SELECT t.value ->> 'keyId' FROM app.instance_settings AS t WHERE t.key ~ '_client_secret$';
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$_$;

-- The same list as before with one bucket more: the test of a key, per workspace or organization.
CREATE OR REPLACE FUNCTION app.bucket_limits(scope text) RETURNS TABLE(capacity integer, refill_seconds integer)
    LANGUAGE sql IMMUTABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  SELECT l.capacity, l.refill_seconds FROM (VALUES
    ('login_account', 100, 86400),
    ('login_known', 10, 8640),
    ('login_ip', 60, 900),
    ('verification_resend', 5, 3600),
    ('signup_invited', 5, 3600),
    ('two_factor', 10, 900),
    ('password_reset', 5, 3600),
    ('email_change', 5, 3600),
    ('totp_code', 1, 90),
    ('link_confirm', 20, 900),
    ('invite', 20, 3600),
    ('invite_accept', 10, 900),
    ('invite_peek', 60, 900),
    ('invite_join', 20, 900),
    ('unsubscribe', 20, 900),
    ('tenant_create', 10, 86400),
    ('connect_start', 10, 600),
    ('connect_callback', 20, 600),
    ('post_autosave', 120, 60),
    ('mention_lookup', 60, 300),
    ('link_card', 30, 600),
    ('shortener_test', 10, 300),
    ('ai_key_test', 3, 60),
    ('magic_link_send_email', 5, 3600),
    ('magic_link_send_ip', 20, 3600),
    ('magic_link_guess_ip', 10, 900),
    ('portal_ip', 10, 900),
    ('portal_link', 5, 3600),
    ('portal_new_link', 3, 3600),
    ('portal_lock_notice', 1, 86400),
    ('portal_mail', 20, 3600),
    ('portal_read', 120, 3600),
    ('portal_decide', 60, 3600),
    ('portal_comment', 30, 3600),
    ('share_ip', 10, 900),
    ('share_link', 5, 3600),
    ('share_comment', 30, 3600),
    ('connect_link_ip', 30, 3600),
    ('connect_link', 10, 3600),
    ('connect_link_callback', 20, 600),
    ('target_test_message', 10, 300),
    ('sso_discover_ip', 60, 900),
    ('sso_start_ip', 30, 900),
    ('branding_check', 10, 600),
    ('api_key', 600, 60),
    ('api_user', 1200, 60),
    ('session_user', 1200, 60),
    ('ip', 300, 60),
    ('api_validate', 60, 60),
    ('cimd_fetch_ip', 5, 60),
    ('cimd_fetch_host', 10, 60),
    ('cimd_fetch_global', 100, 60),
    ('oauth_register_ip', 10, 3600),
    ('oauth_register_global', 200, 3600),
    ('webhook_test', 10, 300),
    ('webhook_workspace', 60, 300),
    ('oauth_token_ip', 60, 60),
    ('device_code_ip', 10, 600),
    ('device_guess_user', 5, 1800),
    ('device_guess_ip', 20, 1800),
    ('oauth_revoke_ip', 30, 60),
    ('oauth_refused_ip', 1, 3600),
    ('oauth_refused_global', 60, 3600),
    ('oauth_authorize_user', 60, 60),
    ('oauth_authorize_ip', 300, 60)
  ) AS l (name, capacity, refill_seconds) WHERE l.name = scope
$$;

REVOKE ALL ON FUNCTION app.settings_salt_ensure(p_ws uuid, p_salt bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.settings_salt_ensure(p_ws uuid, p_salt bytea) TO shoutory_app;
REVOKE ALL ON FUNCTION app.ai_admin_guard(fname text, p_org uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.ai_org_guard(fname text, p_org uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.ai_key_owner(fname text, p_org uuid, p_ws uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.ai_org_salt_ensure(p_org uuid, p_salt bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.ai_org_salt_ensure(p_org uuid, p_salt bytea) TO shoutory_app;
REVOKE ALL ON FUNCTION app.ai_key_create(p_org uuid, p_ws uuid, p_id uuid, p_provider_kind text, p_host_entry uuid, p_label text, p_last4 text, p_format_version integer, p_key_id text, p_iv bytea, p_ciphertext bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_request_id text, p_ip bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.ai_key_create(p_org uuid, p_ws uuid, p_id uuid, p_provider_kind text, p_host_entry uuid, p_label text, p_last4 text, p_format_version integer, p_key_id text, p_iv bytea, p_ciphertext bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_request_id text, p_ip bytea) TO shoutory_app;
REVOKE ALL ON FUNCTION app.ai_key_rotate(p_org uuid, p_ws uuid, p_key uuid, p_generation integer, p_last4 text, p_format_version integer, p_key_id text, p_iv bytea, p_ciphertext bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_request_id text, p_ip bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.ai_key_rotate(p_org uuid, p_ws uuid, p_key uuid, p_generation integer, p_last4 text, p_format_version integer, p_key_id text, p_iv bytea, p_ciphertext bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_request_id text, p_ip bytea) TO shoutory_app;
REVOKE ALL ON FUNCTION app.ai_key_destroy(p_key uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.ai_host_add(p_org uuid, p_id uuid, p_scheme text, p_host text, p_port integer, p_base_path text, p_request_id text, p_ip bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.ai_host_add(p_org uuid, p_id uuid, p_scheme text, p_host text, p_port integer, p_base_path text, p_request_id text, p_ip bytea) TO shoutory_app;
REVOKE ALL ON FUNCTION app.ai_host_remove(p_org uuid, p_id uuid, p_request_id text, p_ip bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.ai_host_remove(p_org uuid, p_id uuid, p_request_id text, p_ip bytea) TO shoutory_app;
REVOKE ALL ON FUNCTION app.ai_org_view(p_org uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.ai_org_view(p_org uuid) TO shoutory_app;
REVOKE ALL ON FUNCTION app.ai_workspace_view(p_ws uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.ai_workspace_view(p_ws uuid) TO shoutory_app;
REVOKE ALL ON FUNCTION app.ai_key_revoke(p_org uuid, p_ws uuid, p_key uuid, p_request_id text, p_ip bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.ai_key_revoke(p_org uuid, p_ws uuid, p_key uuid, p_request_id text, p_ip bytea) TO shoutory_app;
REVOKE ALL ON FUNCTION app.ai_key_grant(p_org uuid, p_key uuid, p_ws uuid, p_request_id text, p_ip bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.ai_key_grant(p_org uuid, p_key uuid, p_ws uuid, p_request_id text, p_ip bytea) TO shoutory_app;
REVOKE ALL ON FUNCTION app.ai_key_ungrant(p_org uuid, p_key uuid, p_ws uuid, p_request_id text, p_ip bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.ai_key_ungrant(p_org uuid, p_key uuid, p_ws uuid, p_request_id text, p_ip bytea) TO shoutory_app;
REVOKE ALL ON FUNCTION app.ai_key_for_use(p_ws uuid, p_provider_kind text, p_host_entry uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.ai_key_for_use(p_ws uuid, p_provider_kind text, p_host_entry uuid) TO shoutory_app;
GRANT ALL ON FUNCTION app.ai_key_for_use(p_ws uuid, p_provider_kind text, p_host_entry uuid) TO shoutory_worker;
REVOKE ALL ON FUNCTION app.ai_key_sealed(p_org uuid, p_ws uuid, p_key uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.ai_key_sealed(p_org uuid, p_ws uuid, p_key uuid) TO shoutory_app;
REVOKE ALL ON FUNCTION app.ai_credentials_reseal_batch(lim integer, active_key_id text, after_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.ai_credentials_reseal_batch(lim integer, active_key_id text, after_id uuid) TO shoutory_worker;
REVOKE ALL ON FUNCTION app.ai_credentials_reseal_write(p_id uuid, p_generation integer, p_ciphertext bytea, p_iv bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_key_id text, p_format_version integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.ai_credentials_reseal_write(p_id uuid, p_generation integer, p_ciphertext bytea, p_iv bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_key_id text, p_format_version integer) TO shoutory_worker;

RESET ROLE;

ALTER TABLE app.rate_buckets DROP CONSTRAINT rate_buckets_scope_check;
ALTER TABLE app.rate_buckets ADD CONSTRAINT rate_buckets_scope_check CHECK ((scope = ANY (ARRAY['login_account', 'login_known', 'login_ip', 'verification_resend', 'signup_invited', 'invite', 'invite_accept', 'invite_peek', 'invite_join', 'unsubscribe', 'two_factor', 'password_reset', 'email_change', 'totp_code', 'link_confirm', 'tenant_create', 'connect_start', 'connect_callback', 'post_autosave', 'account', 'chat', 'webhook', 'instance', 'app', 'mention_lookup', 'link_card', 'shortener_test', 'ai_key_test', 'magic_link_send_email', 'magic_link_send_ip', 'magic_link_guess_ip', 'portal_ip', 'portal_link', 'portal_new_link', 'portal_lock_notice', 'portal_mail', 'portal_read', 'portal_decide', 'portal_comment', 'share_ip', 'share_link', 'share_comment', 'connect_link_ip', 'connect_link', 'connect_link_callback', 'target_test_message', 'sso_discover_ip', 'sso_start_ip', 'branding_check', 'api_key', 'api_user', 'session_user', 'ip', 'api_validate', 'cimd_fetch_ip', 'cimd_fetch_host', 'cimd_fetch_global', 'oauth_register_ip', 'oauth_register_global', 'webhook_test', 'webhook_workspace', 'oauth_token_ip', 'device_code_ip', 'device_guess_user', 'device_guess_ip', 'oauth_revoke_ip', 'oauth_refused_ip', 'oauth_refused_global', 'oauth_authorize_user', 'oauth_authorize_ip']))) NOT VALID;

ALTER TABLE ONLY app.audit_access_actions NO FORCE ROW LEVEL SECURITY;

INSERT INTO app.audit_access_actions (action, answer) VALUES
  ('ai_host.added', 'none'), ('ai_host.removed', 'none'), ('ai_key.created', 'none'), ('ai_key.granted', 'none'),
  ('ai_key.revoked', 'none'), ('ai_key.rotated', 'none'), ('ai_key.ungranted', 'none');

ALTER TABLE ONLY app.audit_access_actions FORCE ROW LEVEL SECURITY;

ALTER TABLE ONLY app.tenant_data_catalog NO FORCE ROW LEVEL SECURITY;

INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('ai_credential_workspaces', 'workspace', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('ai_credentials', 'workspace', true, true, NULL, '{id,scope,organization_id,workspace_id,provider_kind,host_entry_id,label,last4,created_by,created_at,updated_at,revoked_at}', 1);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('ai_host_allowlist', 'organization', false, true, NULL, NULL, 0);

ALTER TABLE ONLY app.tenant_data_catalog FORCE ROW LEVEL SECURITY;

INSERT INTO app.definer_purposes (table_name, command, purpose, check_allowed) VALUES
  ('ai_credentials', 'select', 'ai_credentials_reseal_batch', false),
  ('ai_credentials', 'select', 'ai_credentials_reseal_write', false),
  ('ai_credentials', 'select', 'ai_key_grant', false),
  ('ai_credentials', 'select', 'ai_key_open', false),
  ('ai_credentials', 'select', 'ai_key_write', false),
  ('ai_credentials', 'select', 'export_run', false),
  ('ai_credentials', 'select', 'purge_rows', false),
  ('ai_credentials', 'select', 'sealed_key_ids', false),
  ('ai_credentials', 'insert', 'ai_key_write', false),
  ('ai_credentials', 'update', 'ai_credentials_reseal_write', true),
  -- A row lock needs the update policy; this one changes nothing.
  ('ai_credentials', 'update', 'ai_key_grant', false),
  ('ai_credentials', 'update', 'ai_key_write', true),
  ('ai_credentials', 'delete', 'purge_rows', false),
  ('ai_credential_workspaces', 'select', 'ai_key_grant', false),
  ('ai_credential_workspaces', 'select', 'ai_key_open', false),
  ('ai_credential_workspaces', 'select', 'ai_key_write', false),
  ('ai_credential_workspaces', 'select', 'purge_rows', false),
  ('ai_credential_workspaces', 'insert', 'ai_key_grant', false),
  ('ai_credential_workspaces', 'delete', 'ai_key_grant', false),
  ('ai_credential_workspaces', 'delete', 'ai_key_write', false),
  ('ai_credential_workspaces', 'delete', 'purge_rows', false),
  ('ai_host_allowlist', 'select', 'ai_key_open', false),
  ('ai_host_allowlist', 'select', 'ai_key_write', false),
  ('ai_host_allowlist', 'insert', 'ai_key_write', false),
  ('ai_host_allowlist', 'select', 'purge_rows', false),
  ('ai_host_allowlist', 'update', 'ai_key_write', true),
  ('ai_host_allowlist', 'delete', 'purge_rows', false),
  ('organization_key_salts', 'select', 'ai_credentials_reseal_batch', false),
  ('organization_key_salts', 'select', 'ai_key_open', false),
  ('organization_key_salts', 'select', 'ai_org_salt_ensure', false),
  ('organization_key_salts', 'insert', 'ai_org_salt_ensure', false),
  ('organization_members', 'select', 'ai_key_grant', false),
  ('organization_members', 'select', 'ai_key_open', false),
  ('organization_members', 'select', 'ai_key_write', false),
  ('organization_members', 'select', 'ai_org_salt_ensure', false),
  ('organization_members', 'select', 'settings_salt_ensure', false),
  ('organizations', 'select', 'ai_key_grant', false),
  ('organizations', 'select', 'ai_key_open', false),
  ('organizations', 'select', 'ai_key_write', false),
  ('organizations', 'select', 'ai_org_salt_ensure', false),
  ('organizations', 'update', 'ai_key_grant', false),
  ('organizations', 'update', 'ai_key_open', false),
  ('organizations', 'update', 'ai_key_write', false),
  ('organizations', 'update', 'ai_org_salt_ensure', false),
  ('roles', 'select', 'ai_key_open', false),
  ('roles', 'select', 'ai_key_write', false),
  ('roles', 'select', 'settings_salt_ensure', false),
  ('workspace_key_salts', 'select', 'ai_credentials_reseal_batch', false),
  ('workspace_key_salts', 'select', 'ai_key_open', false),
  ('workspace_key_salts', 'select', 'settings_salt_ensure', false),
  ('workspace_key_salts', 'insert', 'settings_salt_ensure', false),
  ('workspace_members', 'select', 'ai_key_open', false),
  ('workspace_members', 'select', 'ai_key_write', false),
  ('workspace_members', 'select', 'settings_salt_ensure', false),
  ('workspaces', 'select', 'ai_key_grant', false),
  ('workspaces', 'select', 'ai_org_salt_ensure', false),
  ('workspace_members', 'select', 'ai_key_grant', false),
  ('workspace_members', 'select', 'ai_org_salt_ensure', false),
  ('workspaces', 'select', 'ai_key_open', false),
  ('workspaces', 'select', 'ai_key_write', false),
  ('workspaces', 'select', 'settings_salt_ensure', false);

CALL app.rebuild_definer_policies('ai_credentials');
CALL app.rebuild_definer_policies('ai_credential_workspaces');
CALL app.rebuild_definer_policies('ai_host_allowlist');
CALL app.rebuild_definer_policies('organization_key_salts');
CALL app.rebuild_definer_policies('organization_members');
CALL app.rebuild_definer_policies('organizations');
CALL app.rebuild_definer_policies('roles');
CALL app.rebuild_definer_policies('workspace_key_salts');
CALL app.rebuild_definer_policies('workspace_members');
CALL app.rebuild_definer_policies('workspaces');
