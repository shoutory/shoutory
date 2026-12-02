-- UTM presets, the one link shortener of a workspace with its sealed key, and the short links a post was frozen with.
-- No runtime role holds a write privilege on a table, and none may read the sealed key columns: every write and the
-- key read are definers.

CREATE TABLE app.utm_presets (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 60),
  source text NOT NULL CHECK (char_length(source) BETWEEN 1 AND 100 AND source !~ '[[:cntrl:]]'),
  medium text NOT NULL CHECK (char_length(medium) BETWEEN 1 AND 100 AND medium !~ '[[:cntrl:]]'),
  campaign text NOT NULL CHECK (char_length(campaign) BETWEEN 1 AND 100 AND campaign !~ '[[:cntrl:]]'),
  content text CHECK (char_length(content) BETWEEN 1 AND 100 AND content !~ '[[:cntrl:]]'),
  term text CHECK (char_length(term) BETWEEN 1 AND 100 AND term !~ '[[:cntrl:]]'),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT utm_presets_workspace_id_key UNIQUE (workspace_id, id)
);
-- shoutory:accepted-lock new empty table in this file
CREATE UNIQUE INDEX utm_presets_name_key ON app.utm_presets (workspace_id, lower(name));
SELECT app.apply_rls_template('app.utm_presets'::regclass, 'W');

-- The key is sealed with the config id and the generation in its AAD; a replace moves the generation, so the old
-- ciphertext no longer opens. The columns of the seal follow the layout of the channel credentials.
CREATE TABLE app.link_shortener_configs (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  kind text NOT NULL DEFAULT 'generic' CHECK (kind = 'generic'),
  endpoint text NOT NULL CHECK (char_length(endpoint) <= 2048 AND endpoint ~ '^https://[^/?#]'
    AND endpoint !~ '[?#]'),
  url_field text NOT NULL CHECK (url_field ~ '^[A-Za-z][A-Za-z0-9_]{0,63}$'),
  auth_header text NOT NULL DEFAULT 'authorization' CHECK (auth_header IN ('authorization', 'x-api-key')),
  response_path text NOT NULL DEFAULT 'link' CHECK (response_path ~ '^[A-Za-z0-9_.-]{1,200}$'),
  generation integer NOT NULL DEFAULT 1 CHECK (generation >= 1),
  key_format_version integer NOT NULL,
  key_key_id text NOT NULL CHECK (key_key_id ~ '^[a-z0-9-]{1,32}$'),
  key_iv bytea NOT NULL,
  key_ciphertext bytea NOT NULL,
  key_auth_tag bytea NOT NULL,
  key_wrap_iv bytea NOT NULL,
  key_wrap_tag bytea NOT NULL,
  key_wrapped_dek bytea NOT NULL,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT link_shortener_configs_workspace_id_key UNIQUE (workspace_id, id),
  CONSTRAINT link_shortener_configs_workspace_key UNIQUE (workspace_id)
);
SELECT app.apply_rls_template('app.link_shortener_configs'::regclass, 'W');

-- A short URL is not unique: a shortener may answer one link for two long URLs.
CREATE TABLE app.short_links (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  workspace_id uuid NOT NULL,
  post_id uuid NOT NULL,
  variant_id uuid NOT NULL,
  original text NOT NULL CHECK (char_length(original) BETWEEN 1 AND 2048),
  shortened text NOT NULL CHECK (char_length(shortened) BETWEEN 1 AND 2048),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT short_links_variant_url_key UNIQUE (workspace_id, variant_id, original),
  FOREIGN KEY (workspace_id, post_id) REFERENCES app.posts (workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, variant_id) REFERENCES app.post_variants (workspace_id, id) ON DELETE CASCADE
);
-- shoutory:accepted-lock new empty table in this file
CREATE INDEX short_links_post_idx ON app.short_links (workspace_id, post_id);
SELECT app.apply_rls_template('app.short_links'::regclass, 'W');

-- The test call of the shortener spends 10 tokens per workspace in 5 minutes. The table is small and its rows expire.
-- shoutory:accepted-lock the throttle table is small and its rows expire; the lock is held for this migration only
ALTER TABLE app.rate_buckets DROP CONSTRAINT rate_buckets_scope_check;
-- shoutory:accepted-lock same small table, same transaction
ALTER TABLE app.rate_buckets ADD CONSTRAINT rate_buckets_scope_check CHECK (scope IN (
  'login_account', 'login_ip', 'verification_resend', 'invite', 'invite_accept', 'unsubscribe',
  'two_factor', 'password_reset', 'totp_code', 'link_confirm', 'tenant_create', 'connect_start', 'connect_callback',
  'post_autosave', 'account', 'chat', 'webhook', 'instance', 'app', 'api_principal', 'mention_lookup',
  'shortener_test')) NOT VALID;
-- shoutory:accepted-lock VALIDATE takes SHARE UPDATE EXCLUSIVE and scans the same small table, in the same transaction
ALTER TABLE app.rate_buckets VALIDATE CONSTRAINT rate_buckets_scope_check;

GRANT SELECT ON app.utm_presets, app.short_links TO shoutory_app;
GRANT SELECT (id, workspace_id, kind, endpoint, url_field, auth_header, response_path, generation,
  created_by, created_at, updated_at) ON app.link_shortener_configs TO shoutory_app;
GRANT SELECT, INSERT, DELETE ON app.utm_presets, app.link_shortener_configs TO shoutory_definer;
GRANT UPDATE (name, source, medium, campaign, content, term, updated_at) ON app.utm_presets TO shoutory_definer;
GRANT UPDATE (endpoint, url_field, auth_header, response_path, generation, key_format_version, key_key_id, key_iv,
  key_ciphertext, key_auth_tag, key_wrap_iv, key_wrap_tag, key_wrapped_dek, updated_at)
  ON app.link_shortener_configs TO shoutory_definer;
GRANT SELECT, INSERT ON app.short_links TO shoutory_definer;

-- The principal check reads the tenancy tables under the purpose of the definer that calls it.
DO $$
DECLARE
  t text;
  purposes constant text[] := ARRAY['utm_preset_save', 'utm_preset_delete', 'link_shortener_config_put',
    'link_shortener_config_delete', 'link_shortener_key_open', 'short_link_record'];
BEGIN
  FOREACH t IN ARRAY ARRAY['workspaces', 'workspace_members', 'organization_members', 'roles'] LOOP
    CALL app.grant_purposes(t, 'SELECT', purposes);
  END LOOP;
END
$$;
-- The workspace row lock that serialises the cap passes the lock policy and refuses every real update.
CALL app.grant_purposes('workspaces', 'UPDATE', ARRAY['utm_preset_save']);

CALL app.grant_purposes('utm_presets', 'SELECT', ARRAY['utm_preset_save', 'utm_preset_delete']);
CALL app.grant_purposes('utm_presets', 'INSERT', ARRAY['utm_preset_save']);
CALL app.grant_purposes('utm_presets', 'UPDATE', ARRAY['utm_preset_save', 'utm_preset_delete']);
CALL app.grant_purposes('utm_presets', 'DELETE', ARRAY['utm_preset_delete']);
CALL app.grant_purposes('link_shortener_configs', 'SELECT', ARRAY['link_shortener_config_put',
  'link_shortener_config_delete', 'link_shortener_key_open', 'sealed_key_ids', 'link_shortener_configs_reseal_batch',
  'link_shortener_configs_reseal_write']);
CALL app.grant_purposes('link_shortener_configs', 'INSERT', ARRAY['link_shortener_config_put']);
CALL app.grant_purposes('link_shortener_configs', 'UPDATE', ARRAY['link_shortener_config_put',
  'link_shortener_config_delete', 'link_shortener_configs_reseal_write']);
CALL app.grant_purposes('link_shortener_configs', 'DELETE', ARRAY['link_shortener_config_delete']);
CALL app.grant_purposes('workspace_key_salts', 'SELECT', ARRAY['link_shortener_key_open',
  'link_shortener_configs_reseal_batch']);
CALL app.grant_purposes('post_variants', 'SELECT', ARRAY['short_link_record']);
CALL app.grant_purposes('short_links', 'SELECT', ARRAY['short_link_record']);
CALL app.grant_purposes('short_links', 'INSERT', ARRAY['short_link_record']);

SET ROLE shoutory_definer;

CREATE OR REPLACE FUNCTION app.bucket_limits(scope text)
RETURNS TABLE (capacity integer, refill_seconds integer)
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT l.capacity, l.refill_seconds FROM (VALUES
    ('login_account', 100, 86400),
    ('login_ip', 60, 900),
    ('verification_resend', 5, 3600),
    ('two_factor', 10, 900),
    ('password_reset', 5, 3600),
    ('totp_code', 1, 90),
    ('link_confirm', 20, 900),
    ('invite', 20, 3600),
    ('invite_accept', 10, 900),
    ('unsubscribe', 20, 900),
    ('tenant_create', 10, 86400),
    ('connect_start', 10, 600),
    ('connect_callback', 20, 600),
    ('post_autosave', 120, 60),
    ('mention_lookup', 60, 300),
    ('shortener_test', 10, 300)
  ) AS l (name, capacity, refill_seconds) WHERE l.name = scope
$$;
REVOKE ALL ON FUNCTION app.bucket_limits(text) FROM PUBLIC;

-- Writes a preset. A new one has no target; names are unique whatever their case, and a workspace holds 100. A change
-- leaves a field that is null as it is, and an empty content or term clears it.
CREATE FUNCTION app.utm_preset_save(
  workspace_id uuid, target_preset uuid, name text, source text, medium text, campaign text, content text,
  term text)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  saved uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'utm_preset_save', true);
  PERFORM app.media_caller(utm_preset_save.workspace_id, 3, false);
  BEGIN
    IF utm_preset_save.target_preset IS NULL THEN
      PERFORM 1 FROM app.workspaces AS w WHERE w.id = utm_preset_save.workspace_id FOR NO KEY UPDATE;
      IF (SELECT count(*) FROM app.utm_presets AS p WHERE p.workspace_id = utm_preset_save.workspace_id) >= 100 THEN
        RAISE EXCEPTION 'utm_preset: preset_cap' USING ERRCODE = '53400';
      END IF;
      INSERT INTO app.utm_presets (workspace_id, name, source, medium, campaign, content, term, created_by)
        VALUES (utm_preset_save.workspace_id, btrim(utm_preset_save.name), utm_preset_save.source,
          utm_preset_save.medium, utm_preset_save.campaign, utm_preset_save.content, utm_preset_save.term,
          app.principal_id())
        RETURNING utm_presets.id INTO saved;
    ELSE
      UPDATE app.utm_presets AS p SET name = coalesce(btrim(utm_preset_save.name), p.name),
          source = coalesce(utm_preset_save.source, p.source), medium = coalesce(utm_preset_save.medium, p.medium),
          campaign = coalesce(utm_preset_save.campaign, p.campaign),
          content = CASE WHEN utm_preset_save.content IS NULL THEN p.content
            ELSE nullif(utm_preset_save.content, '') END,
          term = CASE WHEN utm_preset_save.term IS NULL THEN p.term ELSE nullif(utm_preset_save.term, '') END,
          updated_at = clock_timestamp()
        WHERE p.workspace_id = utm_preset_save.workspace_id AND p.id = utm_preset_save.target_preset
        RETURNING p.id INTO saved;
      IF saved IS NULL THEN
        RAISE EXCEPTION 'utm_preset: refused' USING ERRCODE = '42501';
      END IF;
    END IF;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'utm_preset: utm_preset_exists' USING ERRCODE = 'SH409';
  END;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN saved;
END
$$;

CREATE FUNCTION app.utm_preset_delete(workspace_id uuid, preset_id uuid)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  removed integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'utm_preset_delete', true);
  PERFORM app.media_caller(utm_preset_delete.workspace_id, 3, false);
  PERFORM 1 FROM app.utm_presets AS p
    WHERE p.workspace_id = utm_preset_delete.workspace_id AND p.id = utm_preset_delete.preset_id FOR UPDATE;
  DELETE FROM app.utm_presets AS p
    WHERE p.workspace_id = utm_preset_delete.workspace_id AND p.id = utm_preset_delete.preset_id;
  GET DIAGNOSTICS removed = ROW_COUNT;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN removed > 0;
END
$$;

-- Saves the one config of the workspace. The caller sealed the key with the id and generation it passes: a first save
-- is generation 1 under an id of its choosing, a replace keeps the id and names the stored generation plus one. A
-- caller that lost a race, or sealed against a stale generation, is refused with the generic SH409.
CREATE FUNCTION app.link_shortener_config_put(
  workspace_id uuid, config_id uuid, endpoint text, url_field text, auth_header text, response_path text,
  generation integer, key_format_version integer, key_key_id text, key_iv bytea, key_ciphertext bytea,
  key_auth_tag bytea, key_wrap_iv bytea, key_wrap_tag bytea, key_wrapped_dek bytea)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  held record;
BEGIN
  PERFORM set_config('app.job_purpose', 'link_shortener_config_put', true);
  PERFORM app.credential_caller(link_shortener_config_put.workspace_id);
  SELECT c.id, c.generation INTO held FROM app.link_shortener_configs AS c
    WHERE c.workspace_id = link_shortener_config_put.workspace_id FOR UPDATE;
  BEGIN
    IF NOT FOUND THEN
      IF link_shortener_config_put.generation <> 1 THEN
        RAISE EXCEPTION 'link_shortener: version_changed' USING ERRCODE = 'SH409';
      END IF;
      INSERT INTO app.link_shortener_configs (id, workspace_id, endpoint, url_field, auth_header, response_path,
          generation, key_format_version, key_key_id, key_iv, key_ciphertext, key_auth_tag, key_wrap_iv,
          key_wrap_tag, key_wrapped_dek, created_by)
        VALUES (link_shortener_config_put.config_id, link_shortener_config_put.workspace_id,
          link_shortener_config_put.endpoint, link_shortener_config_put.url_field,
          link_shortener_config_put.auth_header, link_shortener_config_put.response_path,
          link_shortener_config_put.generation, link_shortener_config_put.key_format_version,
          link_shortener_config_put.key_key_id, link_shortener_config_put.key_iv,
          link_shortener_config_put.key_ciphertext, link_shortener_config_put.key_auth_tag,
          link_shortener_config_put.key_wrap_iv, link_shortener_config_put.key_wrap_tag,
          link_shortener_config_put.key_wrapped_dek, app.principal_id());
    ELSE
      IF held.id <> link_shortener_config_put.config_id
          OR held.generation + 1 <> link_shortener_config_put.generation THEN
        RAISE EXCEPTION 'link_shortener: version_changed' USING ERRCODE = 'SH409';
      END IF;
      UPDATE app.link_shortener_configs AS c SET endpoint = link_shortener_config_put.endpoint,
          url_field = link_shortener_config_put.url_field, auth_header = link_shortener_config_put.auth_header,
          response_path = link_shortener_config_put.response_path, generation = link_shortener_config_put.generation,
          key_format_version = link_shortener_config_put.key_format_version,
          key_key_id = link_shortener_config_put.key_key_id, key_iv = link_shortener_config_put.key_iv,
          key_ciphertext = link_shortener_config_put.key_ciphertext,
          key_auth_tag = link_shortener_config_put.key_auth_tag, key_wrap_iv = link_shortener_config_put.key_wrap_iv,
          key_wrap_tag = link_shortener_config_put.key_wrap_tag,
          key_wrapped_dek = link_shortener_config_put.key_wrapped_dek, updated_at = clock_timestamp()
        WHERE c.id = held.id;
    END IF;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'link_shortener: version_changed' USING ERRCODE = 'SH409';
  END;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN link_shortener_config_put.generation;
END
$$;

CREATE FUNCTION app.link_shortener_config_delete(workspace_id uuid)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  removed integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'link_shortener_config_delete', true);
  PERFORM app.credential_caller(link_shortener_config_delete.workspace_id);
  PERFORM 1 FROM app.link_shortener_configs AS c
    WHERE c.workspace_id = link_shortener_config_delete.workspace_id FOR UPDATE;
  DELETE FROM app.link_shortener_configs AS c WHERE c.workspace_id = link_shortener_config_delete.workspace_id;
  GET DIAGNOSTICS removed = ROW_COUNT;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN removed > 0;
END
$$;

-- The sealed key of the workspace's config with its salt, for the server to open in memory; it is never sent on.
CREATE FUNCTION app.link_shortener_key_open(workspace_id uuid)
RETURNS TABLE (
  id uuid, generation integer, endpoint text, url_field text, auth_header text, response_path text,
  key_format_version integer, key_key_id text, key_iv bytea, key_ciphertext bytea, key_auth_tag bytea,
  key_wrap_iv bytea, key_wrap_tag bytea, key_wrapped_dek bytea, salt bytea)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'link_shortener_key_open', true);
  PERFORM app.media_caller(link_shortener_key_open.workspace_id, 3, false);
  RETURN QUERY
    SELECT c.id, c.generation, c.endpoint, c.url_field, c.auth_header, c.response_path, c.key_format_version,
        c.key_key_id, c.key_iv, c.key_ciphertext, c.key_auth_tag, c.key_wrap_iv, c.key_wrap_tag, c.key_wrapped_dek,
        s.salt
      FROM app.link_shortener_configs AS c
      LEFT JOIN app.workspace_key_salts AS s ON s.workspace_id = c.workspace_id
      WHERE c.workspace_id = link_shortener_key_open.workspace_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- Records the short links of one variant: one row per long URL, a row that exists is kept as it is.
CREATE FUNCTION app.short_link_record(workspace_id uuid, post_id uuid, variant_id uuid, links jsonb)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  written integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'short_link_record', true);
  PERFORM app.media_caller(short_link_record.workspace_id, 3, false);
  IF jsonb_typeof(short_link_record.links) IS DISTINCT FROM 'array' OR jsonb_array_length(short_link_record.links) > 10 THEN
    RAISE EXCEPTION 'short_link: at most 10 links of an array' USING ERRCODE = '22023';
  END IF;
  PERFORM 1 FROM app.post_variants AS v
    WHERE v.workspace_id = short_link_record.workspace_id AND v.post_id = short_link_record.post_id
      AND v.id = short_link_record.variant_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'short_link: refused' USING ERRCODE = '42501';
  END IF;
  INSERT INTO app.short_links (workspace_id, post_id, variant_id, original, shortened)
    SELECT short_link_record.workspace_id, short_link_record.post_id, short_link_record.variant_id, e.original,
        e.shortened
      FROM jsonb_to_recordset(short_link_record.links) AS e (original text, shortened text)
    ON CONFLICT ON CONSTRAINT short_links_variant_url_key DO NOTHING;
  GET DIAGNOSTICS written = ROW_COUNT;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN written;
END
$$;

CREATE OR REPLACE FUNCTION app.sealed_key_ids()
RETURNS TABLE (key_id text)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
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
    SELECT l.key_key_id FROM app.link_shortener_configs AS l;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

CREATE FUNCTION app.link_shortener_configs_reseal_batch(lim integer, active_key_id text, after_id uuid)
RETURNS TABLE (
  id uuid, workspace_id uuid, generation integer, key_format_version integer, key_key_id text, key_iv bytea,
  key_ciphertext bytea, key_auth_tag bytea, key_wrap_iv bytea, key_wrap_tag bytea, key_wrapped_dek bytea, salt bytea)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF lim IS NULL OR lim NOT BETWEEN 1 AND 500 OR link_shortener_configs_reseal_batch.active_key_id IS NULL THEN
    RAISE EXCEPTION 'link_shortener_configs_reseal_batch refuses this limit or key id' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'link_shortener_configs_reseal_batch', true);
  RETURN QUERY
    SELECT c.id, c.workspace_id, c.generation, c.key_format_version, c.key_key_id, c.key_iv, c.key_ciphertext,
        c.key_auth_tag, c.key_wrap_iv, c.key_wrap_tag, c.key_wrapped_dek, s.salt
      FROM app.link_shortener_configs AS c
      LEFT JOIN app.workspace_key_salts AS s ON s.workspace_id = c.workspace_id
      WHERE c.key_key_id <> link_shortener_configs_reseal_batch.active_key_id AND (after_id IS NULL OR c.id > after_id)
      ORDER BY c.id LIMIT lim;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- A row whose generation moved since the batch read it is left alone: a replace sealed a new key under the new
-- generation, and the old bytes must not overwrite it.
CREATE FUNCTION app.link_shortener_configs_reseal_write(
  p_id uuid, p_generation integer, p_ciphertext bytea, p_iv bytea, p_auth_tag bytea, p_wrap_iv bytea,
  p_wrap_tag bytea, p_wrapped_dek bytea, p_key_id text, p_format_version integer)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  stored integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'link_shortener_configs_reseal_write', true);
  SELECT c.generation INTO stored FROM app.link_shortener_configs AS c WHERE c.id = p_id FOR UPDATE;
  IF NOT FOUND OR stored <> p_generation THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN 'busy';
  END IF;
  UPDATE app.link_shortener_configs AS c SET key_ciphertext = p_ciphertext, key_iv = p_iv, key_auth_tag = p_auth_tag,
      key_wrap_iv = p_wrap_iv, key_wrap_tag = p_wrap_tag, key_wrapped_dek = p_wrapped_dek, key_key_id = p_key_id,
      key_format_version = p_format_version, generation = p_generation + 1
    WHERE c.id = p_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN 'resealed';
END
$$;

REVOKE ALL ON FUNCTION app.sealed_key_ids(), app.utm_preset_save(uuid, uuid, text, text, text, text, text, text),
  app.utm_preset_delete(uuid, uuid),
  app.link_shortener_config_put(uuid, uuid, text, text, text, text, integer, integer, text, bytea, bytea, bytea,
    bytea, bytea, bytea),
  app.link_shortener_config_delete(uuid), app.link_shortener_key_open(uuid),
  app.short_link_record(uuid, uuid, uuid, jsonb), app.link_shortener_configs_reseal_batch(integer, text, uuid),
  app.link_shortener_configs_reseal_write(uuid, integer, bytea, bytea, bytea, bytea, bytea, bytea, text, integer)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.sealed_key_ids() TO shoutory_app, shoutory_worker;
GRANT EXECUTE ON FUNCTION app.utm_preset_save(uuid, uuid, text, text, text, text, text, text),
  app.utm_preset_delete(uuid, uuid),
  app.link_shortener_config_put(uuid, uuid, text, text, text, text, integer, integer, text, bytea, bytea, bytea,
    bytea, bytea, bytea),
  app.link_shortener_config_delete(uuid), app.link_shortener_key_open(uuid),
  app.short_link_record(uuid, uuid, uuid, jsonb) TO shoutory_app;
GRANT EXECUTE ON FUNCTION app.link_shortener_configs_reseal_batch(integer, text, uuid),
  app.link_shortener_configs_reseal_write(uuid, integer, bytea, bytea, bytea, bytea, bytea, bytea, text, integer)
  TO shoutory_worker;
RESET ROLE;
