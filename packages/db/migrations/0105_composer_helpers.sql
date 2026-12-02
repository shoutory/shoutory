-- Saved text a member inserts into a post (snippets, signatures, variables, hashtag groups), templates that start a draft,
-- ideas that become drafts, and the cache of mention lookups. Every table is written only through the definers below:
-- no runtime role holds a write privilege on one.

CREATE TABLE app.snippets (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  kind text NOT NULL CHECK (kind IN ('snippet', 'signature', 'variable')),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 60),
  body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 2000),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT snippets_workspace_id_key UNIQUE (workspace_id, id),
  CONSTRAINT snippets_variable_check CHECK (kind <> 'variable'
    OR (name ~ '^[a-z][a-z0-9_]{0,31}$' AND char_length(body) <= 500))
);
-- shoutory:accepted-lock new empty table in this file
CREATE UNIQUE INDEX snippets_name_key ON app.snippets (workspace_id, kind, lower(name));
SELECT app.apply_rls_template('app.snippets'::regclass, 'W');

CREATE TABLE app.hashtag_groups (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 60),
  tags text[] NOT NULL CHECK (cardinality(tags) BETWEEN 1 AND 60 AND array_position(tags, NULL) IS NULL
    AND array_position(tags, '') IS NULL
    AND replace(array_to_string(tags, '_'), '_', '') !~ '[[:space:][:punct:][:cntrl:]]'),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT hashtag_groups_workspace_id_key UNIQUE (workspace_id, id)
);
-- shoutory:accepted-lock new empty table in this file
CREATE UNIQUE INDEX hashtag_groups_name_key ON app.hashtag_groups (workspace_id, lower(name));
SELECT app.apply_rls_template('app.hashtag_groups'::regclass, 'W');

-- The snapshot holds the variants (no media) and the ids of the channels and labels they name.
CREATE TABLE app.templates (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 60),
  snapshot jsonb NOT NULL CHECK (jsonb_typeof(snapshot) = 'object' AND octet_length(snapshot::text) <= 262144),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT templates_workspace_id_key UNIQUE (workspace_id, id)
);
-- shoutory:accepted-lock new empty table in this file
CREATE UNIQUE INDEX templates_name_key ON app.templates (workspace_id, lower(name));
SELECT app.apply_rls_template('app.templates'::regclass, 'W');

CREATE TABLE app.ideas (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 120),
  body text NOT NULL DEFAULT '' CHECK (char_length(body) <= 5000),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'converted')),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT ideas_workspace_id_key UNIQUE (workspace_id, id)
);
-- shoutory:accepted-lock new empty table in this file
CREATE INDEX ideas_list_idx ON app.ideas (workspace_id, created_at DESC, id DESC);
SELECT app.apply_rls_template('app.ideas'::regclass, 'W');

-- One row per conversion; the newest is the latest draft of the idea.
CREATE TABLE app.idea_posts (
  workspace_id uuid NOT NULL,
  idea_id uuid NOT NULL,
  post_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (workspace_id, idea_id, post_id),
  FOREIGN KEY (workspace_id, idea_id) REFERENCES app.ideas (workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, post_id) REFERENCES app.posts (workspace_id, id) ON DELETE CASCADE
);
-- shoutory:accepted-lock new empty table in this file
CREATE INDEX idea_posts_post_idx ON app.idea_posts (workspace_id, post_id);
SELECT app.apply_rls_template('app.idea_posts'::regclass, 'W');

CREATE TABLE app.mention_cache (
  workspace_id uuid NOT NULL,
  channel_id uuid NOT NULL,
  provider_user_id text NOT NULL CHECK (char_length(provider_user_id) BETWEEN 1 AND 128),
  handle text NOT NULL CHECK (char_length(handle) BETWEEN 1 AND 318
    AND handle ~ '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}(@[A-Za-z0-9.-]{1,253})?$'),
  display_name text NOT NULL DEFAULT '' CHECK (char_length(display_name) <= 200),
  fetched_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (workspace_id, channel_id, provider_user_id),
  FOREIGN KEY (workspace_id, channel_id) REFERENCES app.channels (workspace_id, id) ON DELETE CASCADE
);
-- shoutory:accepted-lock new empty table in this file
CREATE INDEX mention_cache_handle_idx ON app.mention_cache (workspace_id, channel_id, lower(handle) text_pattern_ops);
SELECT app.apply_rls_template('app.mention_cache'::regclass, 'W');

-- A lookup is kept 30 days from the time it was fetched.
CREATE POLICY retention_seed_insert ON app.retention_classes FOR INSERT TO shoutory_owner WITH CHECK (true);
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, partition_unit) VALUES
  ('app.mention_cache', 'app.mention_cache', 'window', 'fetched_at', interval '30 days', NULL);
DROP POLICY retention_seed_insert ON app.retention_classes;

-- The mention lookup spends 60 calls per channel in 5 minutes. The table is small and its rows expire.
-- shoutory:accepted-lock the throttle table is small and its rows expire; the lock is held for this migration only
ALTER TABLE app.rate_buckets DROP CONSTRAINT rate_buckets_scope_check;
-- shoutory:accepted-lock same small table, same transaction
ALTER TABLE app.rate_buckets ADD CONSTRAINT rate_buckets_scope_check CHECK (scope IN (
  'login_account', 'login_ip', 'verification_resend', 'invite', 'invite_accept', 'unsubscribe',
  'two_factor', 'password_reset', 'totp_code', 'link_confirm', 'tenant_create', 'connect_start', 'connect_callback',
  'post_autosave', 'account', 'chat', 'webhook', 'instance', 'app', 'api_principal', 'mention_lookup')) NOT VALID;
-- shoutory:accepted-lock VALIDATE takes SHARE UPDATE EXCLUSIVE and scans the same small table, in the same transaction
ALTER TABLE app.rate_buckets VALIDATE CONSTRAINT rate_buckets_scope_check;

GRANT SELECT ON app.snippets, app.hashtag_groups, app.templates, app.ideas, app.idea_posts, app.mention_cache
  TO shoutory_app;
GRANT SELECT, INSERT, DELETE ON app.snippets, app.hashtag_groups, app.templates, app.ideas TO shoutory_definer;
GRANT UPDATE (name, body, version, updated_at) ON app.snippets TO shoutory_definer;
GRANT UPDATE (name, tags, version, updated_at) ON app.hashtag_groups TO shoutory_definer;
GRANT UPDATE (name, snapshot, version, updated_at) ON app.templates TO shoutory_definer;
GRANT UPDATE (title, body, status, version, updated_at) ON app.ideas TO shoutory_definer;
GRANT SELECT, INSERT ON app.idea_posts TO shoutory_definer;
GRANT SELECT, INSERT, DELETE ON app.mention_cache TO shoutory_definer;
GRANT UPDATE (handle, display_name, fetched_at) ON app.mention_cache TO shoutory_definer;

-- The principal check reads the tenancy tables under the purpose of the definer that calls it.
DO $$
DECLARE
  t text;
  purposes constant text[] := ARRAY['snippet_save', 'snippet_delete', 'hashtag_group_save', 'hashtag_group_delete',
    'template_save', 'template_delete', 'idea_save', 'idea_delete', 'idea_link', 'mention_cache_put'];
BEGIN
  FOREACH t IN ARRAY ARRAY['workspaces', 'workspace_members', 'organization_members', 'roles'] LOOP
    CALL app.grant_purposes(t, 'SELECT', purposes);
  END LOOP;
END
$$;
-- The workspace row lock that serialises a cap passes the lock policy and refuses every real update.
CALL app.grant_purposes('workspaces', 'UPDATE', ARRAY['snippet_save', 'hashtag_group_save', 'template_save',
  'idea_save']);

-- A save, a delete that locks the row first (read by the policy as an update), and the delete itself.
CALL app.grant_purposes('snippets', 'SELECT', ARRAY['snippet_save', 'snippet_delete']);
CALL app.grant_purposes('snippets', 'INSERT', ARRAY['snippet_save']);
CALL app.grant_purposes('snippets', 'UPDATE', ARRAY['snippet_save', 'snippet_delete']);
CALL app.grant_purposes('snippets', 'DELETE', ARRAY['snippet_delete']);
CALL app.grant_purposes('hashtag_groups', 'SELECT', ARRAY['hashtag_group_save', 'hashtag_group_delete']);
CALL app.grant_purposes('hashtag_groups', 'INSERT', ARRAY['hashtag_group_save']);
CALL app.grant_purposes('hashtag_groups', 'UPDATE', ARRAY['hashtag_group_save', 'hashtag_group_delete']);
CALL app.grant_purposes('hashtag_groups', 'DELETE', ARRAY['hashtag_group_delete']);
CALL app.grant_purposes('templates', 'SELECT', ARRAY['template_save', 'template_delete']);
CALL app.grant_purposes('templates', 'INSERT', ARRAY['template_save']);
CALL app.grant_purposes('templates', 'UPDATE', ARRAY['template_save', 'template_delete']);
CALL app.grant_purposes('templates', 'DELETE', ARRAY['template_delete']);
CALL app.grant_purposes('channels', 'SELECT', ARRAY['template_save', 'mention_cache_put']);
CALL app.grant_purposes('labels', 'SELECT', ARRAY['template_save']);
CALL app.grant_purposes('ideas', 'SELECT', ARRAY['idea_save', 'idea_delete', 'idea_link']);
CALL app.grant_purposes('ideas', 'INSERT', ARRAY['idea_save']);
CALL app.grant_purposes('ideas', 'UPDATE', ARRAY['idea_save', 'idea_delete', 'idea_link']);
CALL app.grant_purposes('ideas', 'DELETE', ARRAY['idea_delete']);
CALL app.grant_purposes('idea_posts', 'SELECT', ARRAY['idea_link']);
CALL app.grant_purposes('idea_posts', 'INSERT', ARRAY['idea_link']);
CALL app.grant_purposes('posts', 'SELECT', ARRAY['idea_link']);
CALL app.grant_purposes('mention_cache', 'SELECT', ARRAY['mention_cache_put', 'purge_expired']);
CALL app.grant_purposes('mention_cache', 'INSERT', ARRAY['mention_cache_put']);
CALL app.grant_purposes('mention_cache', 'UPDATE', ARRAY['mention_cache_put']);
CALL app.grant_purposes('mention_cache', 'DELETE', ARRAY['purge_expired']);

SET ROLE shoutory_definer;

-- The throttle of the mention lookup.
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
    ('mention_lookup', 60, 300)
  ) AS l (name, capacity, refill_seconds) WHERE l.name = scope
$$;
REVOKE ALL ON FUNCTION app.bucket_limits(text) FROM PUBLIC;

-- Writes a snippet, signature or variable. A new one has no id and no expected version; a saved one names the version it
-- was read at, and a stale one is refused. Names are unique per kind whatever their case.
CREATE FUNCTION app.snippet_save(
  workspace_id uuid, target_snippet uuid, kind text, name text, body text, expected_version integer)
RETURNS TABLE (snippet_id uuid, version integer)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  saved uuid;
  newer integer;
  stored_kind text;
BEGIN
  PERFORM set_config('app.job_purpose', 'snippet_save', true);
  PERFORM app.media_caller(snippet_save.workspace_id, 3, false);
  IF snippet_save.kind IS NULL OR snippet_save.kind NOT IN ('snippet', 'signature', 'variable')
      OR char_length(btrim(coalesce(snippet_save.name, ''))) NOT BETWEEN 1 AND 60
      OR char_length(coalesce(snippet_save.body, '')) NOT BETWEEN 1 AND 2000
      OR (snippet_save.kind = 'variable' AND (btrim(snippet_save.name) !~ '^[a-z][a-z0-9_]{0,31}$'
        OR char_length(snippet_save.body) > 500)) THEN
    RAISE EXCEPTION 'snippet: the kind, name or body is out of bounds' USING ERRCODE = '22023';
  END IF;
  BEGIN
    IF snippet_save.target_snippet IS NULL THEN
      IF snippet_save.expected_version IS NOT NULL THEN
        RAISE EXCEPTION 'snippet: a new snippet has no version' USING ERRCODE = '22023';
      END IF;
      PERFORM 1 FROM app.workspaces AS w WHERE w.id = snippet_save.workspace_id FOR NO KEY UPDATE;
      IF (SELECT count(*) FROM app.snippets AS s WHERE s.workspace_id = snippet_save.workspace_id) >= 200 THEN
        RAISE EXCEPTION 'snippet: snippet_cap' USING ERRCODE = '53400';
      END IF;
      INSERT INTO app.snippets (workspace_id, kind, name, body, created_by)
        VALUES (snippet_save.workspace_id, snippet_save.kind, btrim(snippet_save.name), snippet_save.body,
          app.principal_id())
        RETURNING snippets.id, snippets.version INTO saved, newer;
    ELSE
      SELECT s.kind INTO stored_kind FROM app.snippets AS s
        WHERE s.workspace_id = snippet_save.workspace_id AND s.id = snippet_save.target_snippet FOR UPDATE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'snippet: refused' USING ERRCODE = '42501';
      END IF;
      IF stored_kind <> snippet_save.kind THEN
        RAISE EXCEPTION 'snippet: the kind of a snippet does not change' USING ERRCODE = '22023';
      END IF;
      UPDATE app.snippets AS s SET name = btrim(snippet_save.name), body = snippet_save.body,
          version = s.version + 1, updated_at = clock_timestamp()
        WHERE s.workspace_id = snippet_save.workspace_id AND s.id = snippet_save.target_snippet
          AND s.version = snippet_save.expected_version
        RETURNING s.id, s.version INTO saved, newer;
      IF saved IS NULL THEN
        RAISE EXCEPTION 'snippet: version_changed' USING ERRCODE = 'SH409';
      END IF;
    END IF;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'snippet: snippet_exists' USING ERRCODE = 'SH409';
  END;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN QUERY SELECT saved, newer;
END
$$;

CREATE FUNCTION app.snippet_delete(workspace_id uuid, snippet_id uuid)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'snippet_delete', true);
  PERFORM app.media_caller(snippet_delete.workspace_id, 3, false);
  PERFORM 1 FROM app.snippets AS s
    WHERE s.workspace_id = snippet_delete.workspace_id AND s.id = snippet_delete.snippet_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'snippet: refused' USING ERRCODE = '42501';
  END IF;
  DELETE FROM app.snippets AS s
    WHERE s.workspace_id = snippet_delete.workspace_id AND s.id = snippet_delete.snippet_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN true;
END
$$;

-- Writes a hashtag group. The tags arrive without the leading mark and are checked again here for length and for the
-- characters no tag holds: a tag is letters, marks, digits and the underscore, so no space, punctuation or control
-- character (the regular expression of the database has no letter classes of its own, so it refuses what is not one).
CREATE FUNCTION app.hashtag_group_save(
  workspace_id uuid, target_group uuid, name text, tags text[], expected_version integer)
RETURNS TABLE (group_id uuid, version integer)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  saved uuid;
  newer integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'hashtag_group_save', true);
  PERFORM app.media_caller(hashtag_group_save.workspace_id, 3, false);
  IF char_length(btrim(coalesce(hashtag_group_save.name, ''))) NOT BETWEEN 1 AND 60
      OR hashtag_group_save.tags IS NULL
      OR cardinality(hashtag_group_save.tags) NOT BETWEEN 1 AND 60
      OR EXISTS (SELECT 1 FROM unnest(hashtag_group_save.tags) AS t (tag)
        WHERE t.tag IS NULL OR char_length(t.tag) NOT BETWEEN 1 AND 100
          OR replace(t.tag, '_', '') ~ '[[:space:][:punct:][:cntrl:]]') THEN
    RAISE EXCEPTION 'hashtag_group: the name or tags are out of bounds' USING ERRCODE = '22023';
  END IF;
  BEGIN
    IF hashtag_group_save.target_group IS NULL THEN
      IF hashtag_group_save.expected_version IS NOT NULL THEN
        RAISE EXCEPTION 'hashtag_group: a new group has no version' USING ERRCODE = '22023';
      END IF;
      PERFORM 1 FROM app.workspaces AS w WHERE w.id = hashtag_group_save.workspace_id FOR NO KEY UPDATE;
      IF (SELECT count(*) FROM app.hashtag_groups AS g
          WHERE g.workspace_id = hashtag_group_save.workspace_id) >= 100 THEN
        RAISE EXCEPTION 'hashtag_group: hashtag_group_cap' USING ERRCODE = '53400';
      END IF;
      INSERT INTO app.hashtag_groups (workspace_id, name, tags, created_by)
        VALUES (hashtag_group_save.workspace_id, btrim(hashtag_group_save.name), hashtag_group_save.tags,
          app.principal_id())
        RETURNING hashtag_groups.id, hashtag_groups.version INTO saved, newer;
    ELSE
      PERFORM 1 FROM app.hashtag_groups AS g
        WHERE g.workspace_id = hashtag_group_save.workspace_id AND g.id = hashtag_group_save.target_group FOR UPDATE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'hashtag_group: refused' USING ERRCODE = '42501';
      END IF;
      UPDATE app.hashtag_groups AS g SET name = btrim(hashtag_group_save.name), tags = hashtag_group_save.tags,
          version = g.version + 1, updated_at = clock_timestamp()
        WHERE g.workspace_id = hashtag_group_save.workspace_id AND g.id = hashtag_group_save.target_group
          AND g.version = hashtag_group_save.expected_version
        RETURNING g.id, g.version INTO saved, newer;
      IF saved IS NULL THEN
        RAISE EXCEPTION 'hashtag_group: version_changed' USING ERRCODE = 'SH409';
      END IF;
    END IF;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'hashtag_group: hashtag_group_exists' USING ERRCODE = 'SH409';
  END;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN QUERY SELECT saved, newer;
END
$$;

CREATE FUNCTION app.hashtag_group_delete(workspace_id uuid, group_id uuid)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'hashtag_group_delete', true);
  PERFORM app.media_caller(hashtag_group_delete.workspace_id, 3, false);
  PERFORM 1 FROM app.hashtag_groups AS g
    WHERE g.workspace_id = hashtag_group_delete.workspace_id AND g.id = hashtag_group_delete.group_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'hashtag_group: refused' USING ERRCODE = '42501';
  END IF;
  DELETE FROM app.hashtag_groups AS g
    WHERE g.workspace_id = hashtag_group_delete.workspace_id AND g.id = hashtag_group_delete.group_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN true;
END
$$;

-- Writes a template. The snapshot names the variants (with no media), and the channels and labels they use must be this
-- workspace's own. A save of an existing template with no snapshot only renames it, so a channel or label that has gone
-- since does not stop the rename.
CREATE FUNCTION app.template_save(
  workspace_id uuid, target_template uuid, name text, snapshot jsonb, expected_version integer)
RETURNS TABLE (template_id uuid, version integer)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  saved uuid;
  newer integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'template_save', true);
  PERFORM app.media_caller(template_save.workspace_id, 3, false);
  IF char_length(btrim(coalesce(template_save.name, ''))) NOT BETWEEN 1 AND 60
      OR (template_save.snapshot IS NULL AND template_save.target_template IS NULL) THEN
    RAISE EXCEPTION 'template: the name or snapshot is out of bounds' USING ERRCODE = '22023';
  END IF;
  IF template_save.snapshot IS NOT NULL THEN
    IF jsonb_typeof(template_save.snapshot) IS DISTINCT FROM 'object'
        OR jsonb_typeof(template_save.snapshot -> 'variants') IS DISTINCT FROM 'array'
        OR jsonb_typeof(coalesce(template_save.snapshot -> 'label_ids', '[]'::jsonb)) <> 'array'
        OR octet_length(template_save.snapshot::text) > 262144 THEN
      RAISE EXCEPTION 'template: the name or snapshot is out of bounds' USING ERRCODE = '22023';
    END IF;
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(template_save.snapshot -> 'variants') AS v (item)
        WHERE jsonb_typeof(v.item) <> 'object'
          OR jsonb_array_length(coalesce(NULLIF(v.item -> 'media', 'null'::jsonb), '[]'::jsonb)) > 0) THEN
      RAISE EXCEPTION 'template: a template holds no media' USING ERRCODE = '22023';
    END IF;
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(template_save.snapshot -> 'variants') AS v (item)
        WHERE NOT EXISTS (SELECT 1 FROM app.channels AS c
          WHERE c.workspace_id = template_save.workspace_id AND c.id::text = lower(v.item ->> 'channel_id')))
       OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(coalesce(template_save.snapshot -> 'label_ids', '[]'::jsonb))
          AS l (label_id)
        WHERE NOT EXISTS (SELECT 1 FROM app.labels AS x
          WHERE x.workspace_id = template_save.workspace_id AND x.id::text = lower(l.label_id))) THEN
      RAISE EXCEPTION 'template: refused' USING ERRCODE = '42501';
    END IF;
  END IF;
  BEGIN
    IF template_save.target_template IS NULL THEN
      IF template_save.expected_version IS NOT NULL THEN
        RAISE EXCEPTION 'template: a new template has no version' USING ERRCODE = '22023';
      END IF;
      PERFORM 1 FROM app.workspaces AS w WHERE w.id = template_save.workspace_id FOR NO KEY UPDATE;
      IF (SELECT count(*) FROM app.templates AS t WHERE t.workspace_id = template_save.workspace_id) >= 100 THEN
        RAISE EXCEPTION 'template: template_cap' USING ERRCODE = '53400';
      END IF;
      INSERT INTO app.templates (workspace_id, name, snapshot, created_by)
        VALUES (template_save.workspace_id, btrim(template_save.name), template_save.snapshot, app.principal_id())
        RETURNING templates.id, templates.version INTO saved, newer;
    ELSE
      PERFORM 1 FROM app.templates AS t
        WHERE t.workspace_id = template_save.workspace_id AND t.id = template_save.target_template FOR UPDATE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'template: refused' USING ERRCODE = '42501';
      END IF;
      UPDATE app.templates AS t SET name = btrim(template_save.name), snapshot = coalesce(template_save.snapshot, t.snapshot),
          version = t.version + 1, updated_at = clock_timestamp()
        WHERE t.workspace_id = template_save.workspace_id AND t.id = template_save.target_template
          AND t.version = template_save.expected_version
        RETURNING t.id, t.version INTO saved, newer;
      IF saved IS NULL THEN
        RAISE EXCEPTION 'template: version_changed' USING ERRCODE = 'SH409';
      END IF;
    END IF;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'template: template_exists' USING ERRCODE = 'SH409';
  END;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN QUERY SELECT saved, newer;
END
$$;

CREATE FUNCTION app.template_delete(workspace_id uuid, template_id uuid)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'template_delete', true);
  PERFORM app.media_caller(template_delete.workspace_id, 3, false);
  PERFORM 1 FROM app.templates AS t
    WHERE t.workspace_id = template_delete.workspace_id AND t.id = template_delete.template_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'template: refused' USING ERRCODE = '42501';
  END IF;
  DELETE FROM app.templates AS t
    WHERE t.workspace_id = template_delete.workspace_id AND t.id = template_delete.template_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN true;
END
$$;

CREATE FUNCTION app.idea_save(
  workspace_id uuid, target_idea uuid, title text, body text, expected_version integer)
RETURNS TABLE (idea_id uuid, version integer)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  saved uuid;
  newer integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'idea_save', true);
  PERFORM app.media_caller(idea_save.workspace_id, 3, false);
  IF char_length(btrim(coalesce(idea_save.title, ''))) NOT BETWEEN 1 AND 120
      OR char_length(coalesce(idea_save.body, '')) > 5000 THEN
    RAISE EXCEPTION 'idea: the title or body is out of bounds' USING ERRCODE = '22023';
  END IF;
  IF idea_save.target_idea IS NULL THEN
    IF idea_save.expected_version IS NOT NULL THEN
      RAISE EXCEPTION 'idea: a new idea has no version' USING ERRCODE = '22023';
    END IF;
    PERFORM 1 FROM app.workspaces AS w WHERE w.id = idea_save.workspace_id FOR NO KEY UPDATE;
    IF (SELECT count(*) FROM app.ideas AS i WHERE i.workspace_id = idea_save.workspace_id) >= 1000 THEN
      RAISE EXCEPTION 'idea: idea_cap' USING ERRCODE = '53400';
    END IF;
    INSERT INTO app.ideas (workspace_id, title, body, created_by)
      VALUES (idea_save.workspace_id, btrim(idea_save.title), coalesce(idea_save.body, ''), app.principal_id())
      RETURNING ideas.id, ideas.version INTO saved, newer;
  ELSE
    PERFORM 1 FROM app.ideas AS i
      WHERE i.workspace_id = idea_save.workspace_id AND i.id = idea_save.target_idea FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'idea: refused' USING ERRCODE = '42501';
    END IF;
    UPDATE app.ideas AS i SET title = btrim(idea_save.title), body = coalesce(idea_save.body, ''),
        version = i.version + 1, updated_at = clock_timestamp()
      WHERE i.workspace_id = idea_save.workspace_id AND i.id = idea_save.target_idea
        AND i.version = idea_save.expected_version
      RETURNING i.id, i.version INTO saved, newer;
    IF saved IS NULL THEN
      RAISE EXCEPTION 'idea: version_changed' USING ERRCODE = 'SH409';
    END IF;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN QUERY SELECT saved, newer;
END
$$;

-- Deletes an idea and the links to the drafts made from it. The drafts stay.
CREATE FUNCTION app.idea_delete(workspace_id uuid, idea_id uuid)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'idea_delete', true);
  PERFORM app.media_caller(idea_delete.workspace_id, 3, false);
  PERFORM 1 FROM app.ideas AS i
    WHERE i.workspace_id = idea_delete.workspace_id AND i.id = idea_delete.idea_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'idea: refused' USING ERRCODE = '42501';
  END IF;
  DELETE FROM app.ideas AS i WHERE i.workspace_id = idea_delete.workspace_id AND i.id = idea_delete.idea_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN true;
END
$$;

-- Links the draft a conversion made to its idea and marks the idea converted. An idea deleted meanwhile refuses the
-- link, which rolls the whole conversion back.
CREATE FUNCTION app.idea_link(workspace_id uuid, idea_id uuid, post_id uuid)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'idea_link', true);
  PERFORM app.media_caller(idea_link.workspace_id, 3, false);
  PERFORM 1 FROM app.ideas AS i
    WHERE i.workspace_id = idea_link.workspace_id AND i.id = idea_link.idea_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'idea: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM app.posts AS p
    WHERE p.workspace_id = idea_link.workspace_id AND p.id = idea_link.post_id AND p.deleted_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'idea: refused' USING ERRCODE = '42501';
  END IF;
  INSERT INTO app.idea_posts (workspace_id, idea_id, post_id)
    VALUES (idea_link.workspace_id, idea_link.idea_id, idea_link.post_id)
    ON CONFLICT DO NOTHING;
  UPDATE app.ideas AS i SET status = 'converted', updated_at = clock_timestamp()
    WHERE i.workspace_id = idea_link.workspace_id AND i.id = idea_link.idea_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN true;
END
$$;

-- Caches up to 10 accounts a lookup found for one connected channel of the workspace. Rows are written in the order of
-- the provider's user id, the same user twice keeps the first, and answers how many rows were written.
CREATE FUNCTION app.mention_cache_put(workspace_id uuid, channel_id uuid, entries jsonb)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  state text;
  written integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'mention_cache_put', true);
  PERFORM app.media_caller(mention_cache_put.workspace_id, 3, false);
  IF jsonb_typeof(mention_cache_put.entries) IS DISTINCT FROM 'array'
      OR jsonb_array_length(mention_cache_put.entries) > 10 THEN
    RAISE EXCEPTION 'mention_cache: at most 10 entries' USING ERRCODE = '22023';
  END IF;
  SELECT c.connection_state INTO state FROM app.channels AS c
    WHERE c.workspace_id = mention_cache_put.workspace_id AND c.id = mention_cache_put.channel_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'mention_cache: refused' USING ERRCODE = '42501';
  END IF;
  IF state <> 'connected' THEN
    RAISE EXCEPTION 'mention_cache: channel_not_connected' USING ERRCODE = 'SH409';
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(mention_cache_put.entries) AS e (item)
      WHERE jsonb_typeof(e.item) <> 'object'
        OR jsonb_typeof(e.item -> 'provider_user_id') IS DISTINCT FROM 'string'
        OR jsonb_typeof(e.item -> 'handle') IS DISTINCT FROM 'string'
        OR jsonb_typeof(coalesce(e.item -> 'display_name', '""'::jsonb)) <> 'string'
        OR char_length(e.item ->> 'provider_user_id') NOT BETWEEN 1 AND 128
        OR char_length(e.item ->> 'handle') > 318
        OR (e.item ->> 'handle') !~ '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}(@[A-Za-z0-9.-]{1,253})?$'
        OR char_length(coalesce(e.item ->> 'display_name', '')) > 200) THEN
    RAISE EXCEPTION 'mention_cache: an entry is out of bounds' USING ERRCODE = '22023';
  END IF;
  INSERT INTO app.mention_cache (workspace_id, channel_id, provider_user_id, handle, display_name, fetched_at)
    SELECT mention_cache_put.workspace_id, mention_cache_put.channel_id, d.provider_user_id, d.handle,
        d.display_name, clock_timestamp()
      FROM (SELECT DISTINCT ON (e.item ->> 'provider_user_id') e.item ->> 'provider_user_id' AS provider_user_id,
              e.item ->> 'handle' AS handle, coalesce(e.item ->> 'display_name', '') AS display_name
            FROM jsonb_array_elements(mention_cache_put.entries) WITH ORDINALITY AS e (item, pos)
            ORDER BY e.item ->> 'provider_user_id', e.pos) AS d
      ORDER BY d.provider_user_id
    ON CONFLICT ON CONSTRAINT mention_cache_pkey DO UPDATE
      SET handle = excluded.handle, display_name = excluded.display_name, fetched_at = excluded.fetched_at;
  GET DIAGNOSTICS written = ROW_COUNT;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN written;
END
$$;

REVOKE ALL ON FUNCTION app.snippet_save(uuid, uuid, text, text, text, integer), app.snippet_delete(uuid, uuid),
  app.hashtag_group_save(uuid, uuid, text, text[], integer), app.hashtag_group_delete(uuid, uuid),
  app.template_save(uuid, uuid, text, jsonb, integer), app.template_delete(uuid, uuid),
  app.idea_save(uuid, uuid, text, text, integer), app.idea_delete(uuid, uuid), app.idea_link(uuid, uuid, uuid),
  app.mention_cache_put(uuid, uuid, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.snippet_save(uuid, uuid, text, text, text, integer), app.snippet_delete(uuid, uuid),
  app.hashtag_group_save(uuid, uuid, text, text[], integer), app.hashtag_group_delete(uuid, uuid),
  app.template_save(uuid, uuid, text, jsonb, integer), app.template_delete(uuid, uuid),
  app.idea_save(uuid, uuid, text, text, integer), app.idea_delete(uuid, uuid), app.idea_link(uuid, uuid, uuid),
  app.mention_cache_put(uuid, uuid, jsonb) TO shoutory_app;
RESET ROLE;
