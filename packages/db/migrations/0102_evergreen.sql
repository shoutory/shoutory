-- An evergreen pool recycles published posts into the free slots of one queue. An item is a post that was published once,
-- pinned to the version it went out with; the filler gives each free slot the least recently used item as a new scheduled
-- post. Both tables are written only through the evergreen definers: no runtime role holds a write privilege on one.

CREATE TABLE app.evergreen_pools (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  queue_id uuid NOT NULL,
  min_gap_days integer NOT NULL CHECK (min_gap_days BETWEEN 1 AND 365),
  created_by uuid NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  last_fill_at timestamptz,
  last_fill_status text CHECK (last_fill_status IN (
    'ok', 'pool_empty', 'too_soon', 'within_gap', 'channel_not_in_queue', 'channel_not_connected', 'source_deleted',
    'media_unavailable', 'author_unavailable', 'queue_paused', 'no_free_slot', 'item_unusable')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT evergreen_pools_workspace_id_key UNIQUE (workspace_id, id),
  CONSTRAINT evergreen_pools_queue_key UNIQUE (workspace_id, queue_id),
  FOREIGN KEY (workspace_id, queue_id) REFERENCES app.queues (workspace_id, id) ON DELETE CASCADE
);
SELECT app.apply_rls_template('app.evergreen_pools'::regclass, 'W');

CREATE TABLE app.evergreen_items (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  workspace_id uuid NOT NULL,
  pool_id uuid NOT NULL,
  post_id uuid NOT NULL,
  source_version_id uuid NOT NULL,
  last_used_at timestamptz NOT NULL,
  uses integer NOT NULL DEFAULT 0 CHECK (uses >= 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT evergreen_items_workspace_id_key UNIQUE (workspace_id, id),
  -- A post sits in one pool of its workspace.
  CONSTRAINT evergreen_items_post_key UNIQUE (workspace_id, post_id),
  FOREIGN KEY (workspace_id, pool_id) REFERENCES app.evergreen_pools (workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, post_id) REFERENCES app.posts (workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, post_id, source_version_id) REFERENCES app.post_versions (workspace_id, post_id, id)
);
-- shoutory:accepted-lock new empty table in this file
CREATE INDEX evergreen_items_pool_idx ON app.evergreen_items (workspace_id, pool_id, last_used_at);
SELECT app.apply_rls_template('app.evergreen_items'::regclass, 'W');

-- The item a post was made from. The constraints are added unvalidated; the table is populated.
ALTER TABLE app.posts ADD COLUMN evergreen_item_id uuid;
ALTER TABLE app.posts ADD CONSTRAINT posts_evergreen_item_fkey
  FOREIGN KEY (workspace_id, evergreen_item_id) REFERENCES app.evergreen_items (workspace_id, id)
  ON DELETE SET NULL (evergreen_item_id) NOT VALID;
ALTER TABLE app.posts DROP CONSTRAINT posts_origin_check;
ALTER TABLE app.posts ADD CONSTRAINT posts_origin_check
  CHECK (origin IN ('ui', 'recurrence', 'csv', 'rss', 'evergreen')) NOT VALID;

GRANT SELECT ON app.evergreen_pools, app.evergreen_items TO shoutory_app;
GRANT SELECT, INSERT, DELETE ON app.evergreen_pools, app.evergreen_items TO shoutory_definer;
GRANT UPDATE (min_gap_days, created_by, version, last_fill_at, last_fill_status, updated_at)
  ON app.evergreen_pools TO shoutory_definer;
GRANT UPDATE (source_version_id, last_used_at, uses) ON app.evergreen_items TO shoutory_definer;

-- The principal check reads the tenancy tables under the purpose of the definer that calls it.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['workspace_members', 'organization_members', 'roles'] LOOP
    CALL app.grant_purposes(t, 'SELECT', ARRAY['evergreen_pool_save', 'evergreen_pool_delete', 'evergreen_item_add',
      'evergreen_item_remove', 'evergreen_pools_page', 'evergreen_pool_preview', 'evergreen_fill_apply']);
  END LOOP;
  -- The page and the apply read the workspace archive flag and the channels the items go to.
  FOREACH t IN ARRAY ARRAY['workspaces', 'channels'] LOOP
    CALL app.grant_purposes(t, 'SELECT', ARRAY['evergreen_pools_page', 'evergreen_pool_preview', 'evergreen_fill_apply']);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['queues', 'queue_channels', 'queue_slots', 'queue_slot_claims', 'posts', 'post_versions',
      'media_assets', 'evergreen_pools', 'evergreen_items'] LOOP
    CALL app.grant_purposes(t, 'SELECT', ARRAY['evergreen_pools_page', 'evergreen_pool_preview']);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['queues', 'queue_channels', 'queue_slot_claims', 'posts', 'post_versions',
      'post_variants', 'post_media', 'evergreen_pools', 'evergreen_items'] LOOP
    CALL app.grant_purposes(t, 'SELECT', ARRAY['evergreen_fill_apply']);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['posts', 'post_versions', 'post_variants', 'post_media', 'queue_slot_claims'] LOOP
    CALL app.grant_purposes(t, 'INSERT', ARRAY['evergreen_fill_apply']);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['queues', 'posts', 'post_variants', 'evergreen_pools', 'evergreen_items'] LOOP
    CALL app.grant_purposes(t, 'UPDATE', ARRAY['evergreen_fill_apply']);
  END LOOP;
END
$$;
CALL app.grant_purposes('workspaces', 'SELECT', ARRAY['evergreen_pool_save']);
-- The workspace row lock that serialises the pool count passes the lock policy and refuses every real update.
CALL app.grant_purposes('workspaces', 'UPDATE', ARRAY['evergreen_pool_save']);
CALL app.grant_purposes('queues', 'SELECT', ARRAY['evergreen_pool_save']);
CALL app.grant_purposes('queue_channels', 'SELECT', ARRAY['evergreen_item_add']);
CALL app.grant_purposes('posts', 'SELECT', ARRAY['evergreen_item_add']);
CALL app.grant_purposes('post_variants', 'SELECT', ARRAY['evergreen_item_add']);
CALL app.grant_purposes('post_versions', 'SELECT', ARRAY['evergreen_item_add']);
CALL app.grant_purposes('evergreen_pools', 'SELECT', ARRAY['evergreen_pool_save', 'evergreen_pool_delete',
  'evergreen_item_add', 'evergreen_item_remove']);
CALL app.grant_purposes('evergreen_pools', 'INSERT', ARRAY['evergreen_pool_save']);
CALL app.grant_purposes('evergreen_pools', 'UPDATE', ARRAY['evergreen_pool_save', 'evergreen_pool_delete',
  'evergreen_item_add', 'evergreen_item_remove']);
CALL app.grant_purposes('evergreen_pools', 'DELETE', ARRAY['evergreen_pool_delete']);
CALL app.grant_purposes('evergreen_items', 'SELECT', ARRAY['evergreen_item_add', 'evergreen_item_remove']);
CALL app.grant_purposes('evergreen_items', 'INSERT', ARRAY['evergreen_item_add']);
CALL app.grant_purposes('evergreen_items', 'UPDATE', ARRAY['evergreen_item_add']);
CALL app.grant_purposes('evergreen_items', 'DELETE', ARRAY['evergreen_item_remove']);

SET ROLE shoutory_definer;

-- Writes a pool. A new pool has no id and no expected version; a saved one names the version it was read at, and a stale
-- one is refused. The member who saves becomes the author of the posts the pool makes, so a pool whose author lost the
-- right to write is revived by the next member who saves it. The queue of a pool never changes.
CREATE FUNCTION app.evergreen_pool_save(
  workspace_id uuid, target_pool uuid, queue_id uuid, min_gap_days integer, expected_version integer)
RETURNS TABLE (pool_id uuid, version integer)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  saved uuid;
  newer integer;
  stored integer;
  held_queue uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'evergreen_pool_save', true);
  PERFORM app.media_caller(evergreen_pool_save.workspace_id, 3, false);
  IF evergreen_pool_save.min_gap_days IS NULL OR evergreen_pool_save.min_gap_days NOT BETWEEN 1 AND 365 THEN
    RAISE EXCEPTION 'evergreen: the minimum gap is out of bounds' USING ERRCODE = '22023';
  END IF;
  IF evergreen_pool_save.target_pool IS NULL THEN
    IF evergreen_pool_save.expected_version IS NOT NULL OR evergreen_pool_save.queue_id IS NULL THEN
      RAISE EXCEPTION 'evergreen: a new pool has a queue and no version' USING ERRCODE = '22023';
    END IF;
    PERFORM 1 FROM app.queues AS q
      WHERE q.workspace_id = evergreen_pool_save.workspace_id AND q.id = evergreen_pool_save.queue_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'evergreen: refused' USING ERRCODE = '42501';
    END IF;
    PERFORM 1 FROM app.workspaces AS w WHERE w.id = evergreen_pool_save.workspace_id FOR NO KEY UPDATE;
    -- The same member asking again for the pool they made answers that pool, so a retried request makes no second one.
    SELECT x.id, x.version INTO saved, newer FROM app.evergreen_pools AS x
      WHERE x.workspace_id = evergreen_pool_save.workspace_id AND x.queue_id = evergreen_pool_save.queue_id
        AND x.min_gap_days = evergreen_pool_save.min_gap_days AND x.created_by = app.principal_id();
    IF FOUND THEN
      PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
      RETURN QUERY SELECT saved, newer;
      RETURN;
    END IF;
    IF (SELECT count(*) FROM app.evergreen_pools AS x WHERE x.workspace_id = evergreen_pool_save.workspace_id) >= 20 THEN
      RAISE EXCEPTION 'evergreen: pool_cap' USING ERRCODE = 'SH429';
    END IF;
    BEGIN
      INSERT INTO app.evergreen_pools (workspace_id, queue_id, min_gap_days, created_by)
        VALUES (evergreen_pool_save.workspace_id, evergreen_pool_save.queue_id, evergreen_pool_save.min_gap_days,
          app.principal_id())
        RETURNING evergreen_pools.id, evergreen_pools.version INTO saved, newer;
    EXCEPTION WHEN unique_violation THEN
      RAISE EXCEPTION 'evergreen: pool_exists' USING ERRCODE = 'SH409';
    END;
  ELSE
    SELECT x.version, x.queue_id INTO stored, held_queue FROM app.evergreen_pools AS x
      WHERE x.workspace_id = evergreen_pool_save.workspace_id AND x.id = evergreen_pool_save.target_pool FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'evergreen: refused' USING ERRCODE = '42501';
    END IF;
    IF evergreen_pool_save.queue_id IS NOT NULL AND evergreen_pool_save.queue_id <> held_queue THEN
      RAISE EXCEPTION 'evergreen: the queue of a pool does not change' USING ERRCODE = '22023';
    END IF;
    IF stored IS DISTINCT FROM evergreen_pool_save.expected_version THEN
      RAISE EXCEPTION 'evergreen: version_changed' USING ERRCODE = 'SH409';
    END IF;
    UPDATE app.evergreen_pools AS x SET min_gap_days = evergreen_pool_save.min_gap_days,
        created_by = app.principal_id(), version = x.version + 1, updated_at = clock_timestamp()
      WHERE x.workspace_id = evergreen_pool_save.workspace_id AND x.id = evergreen_pool_save.target_pool
      RETURNING x.id, x.version INTO saved, newer;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN QUERY SELECT saved, newer;
END
$$;

-- Deletes a pool and, with it, its items. The posts it already made stay as they are, scheduled.
CREATE FUNCTION app.evergreen_pool_delete(workspace_id uuid, pool_id uuid)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'evergreen_pool_delete', true);
  PERFORM app.media_caller(evergreen_pool_delete.workspace_id, 3, false);
  PERFORM 1 FROM app.evergreen_pools AS x
    WHERE x.workspace_id = evergreen_pool_delete.workspace_id AND x.id = evergreen_pool_delete.pool_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'evergreen: refused' USING ERRCODE = '42501';
  END IF;
  DELETE FROM app.evergreen_pools AS x
    WHERE x.workspace_id = evergreen_pool_delete.workspace_id AND x.id = evergreen_pool_delete.pool_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN true;
END
$$;

-- Puts a post that went out into a pool, pinned to the version of the published variant that went out last, and starts
-- its gap clock at that variant's publish time. A post already in the pool is pinned again and keeps its last use and
-- its count.
CREATE FUNCTION app.evergreen_item_add(workspace_id uuid, pool_id uuid, post_id uuid)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  pool_queue uuid;
  post_origin text;
  pinned uuid;
  went_out timestamptz;
  held_id uuid;
  held_pool uuid;
  item uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'evergreen_item_add', true);
  PERFORM app.media_caller(evergreen_item_add.workspace_id, 3, false);
  SELECT x.queue_id INTO pool_queue FROM app.evergreen_pools AS x
    WHERE x.workspace_id = evergreen_item_add.workspace_id AND x.id = evergreen_item_add.pool_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'evergreen: refused' USING ERRCODE = '42501';
  END IF;
  SELECT p.origin INTO post_origin FROM app.posts AS p
    WHERE p.workspace_id = evergreen_item_add.workspace_id AND p.id = evergreen_item_add.post_id AND p.deleted_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'evergreen: refused' USING ERRCODE = '42501';
  END IF;
  IF post_origin = 'evergreen' THEN
    RAISE EXCEPTION 'evergreen: is_copy' USING ERRCODE = 'SH422';
  END IF;
  SELECT v.frozen_version_id, v.published_at INTO pinned, went_out FROM app.post_variants AS v
    WHERE v.workspace_id = evergreen_item_add.workspace_id AND v.post_id = evergreen_item_add.post_id
      AND v.published_at IS NOT NULL AND v.frozen_version_id IS NOT NULL
    ORDER BY v.published_at DESC, v.id LIMIT 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'evergreen: not_published' USING ERRCODE = 'SH409';
  END IF;
  IF EXISTS (SELECT 1 FROM app.post_versions AS f,
        jsonb_array_elements(f.snapshot -> 'draft' -> 'variants') AS e (v)
      WHERE f.workspace_id = evergreen_item_add.workspace_id AND f.id = pinned
        AND NOT EXISTS (SELECT 1 FROM app.queue_channels AS qc
          WHERE qc.workspace_id = f.workspace_id AND qc.queue_id = pool_queue
            AND qc.channel_id = (e.v ->> 'channel_id')::uuid)) THEN
    RAISE EXCEPTION 'evergreen: channel_not_in_queue' USING ERRCODE = 'SH422';
  END IF;
  SELECT i.id, i.pool_id INTO held_id, held_pool FROM app.evergreen_items AS i
    WHERE i.workspace_id = evergreen_item_add.workspace_id AND i.post_id = evergreen_item_add.post_id;
  IF FOUND THEN
    IF held_pool <> evergreen_item_add.pool_id THEN
      RAISE EXCEPTION 'evergreen: already_in_pool' USING ERRCODE = 'SH409';
    END IF;
    UPDATE app.evergreen_items AS i SET source_version_id = pinned
      WHERE i.workspace_id = evergreen_item_add.workspace_id AND i.id = held_id;
    item := held_id;
  ELSE
    IF (SELECT count(*) FROM app.evergreen_items AS i
        WHERE i.workspace_id = evergreen_item_add.workspace_id AND i.pool_id = evergreen_item_add.pool_id) >= 500 THEN
      RAISE EXCEPTION 'evergreen: item_cap' USING ERRCODE = 'SH429';
    END IF;
    BEGIN
      INSERT INTO app.evergreen_items (workspace_id, pool_id, post_id, source_version_id, last_used_at)
        VALUES (evergreen_item_add.workspace_id, evergreen_item_add.pool_id, evergreen_item_add.post_id, pinned, went_out)
        RETURNING evergreen_items.id INTO item;
    EXCEPTION WHEN unique_violation THEN
      RAISE EXCEPTION 'evergreen: already_in_pool' USING ERRCODE = 'SH409';
    END;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN item;
END
$$;

-- Takes an item out of its pool. The posts it already made stay as they are, scheduled.
CREATE FUNCTION app.evergreen_item_remove(workspace_id uuid, item_id uuid)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  held_pool uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'evergreen_item_remove', true);
  PERFORM app.media_caller(evergreen_item_remove.workspace_id, 3, false);
  SELECT i.pool_id INTO held_pool FROM app.evergreen_items AS i
    WHERE i.workspace_id = evergreen_item_remove.workspace_id AND i.id = evergreen_item_remove.item_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'evergreen: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM app.evergreen_pools AS x
    WHERE x.workspace_id = evergreen_item_remove.workspace_id AND x.id = held_pool FOR UPDATE;
  DELETE FROM app.evergreen_items AS i
    WHERE i.workspace_id = evergreen_item_remove.workspace_id AND i.id = evergreen_item_remove.item_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN true;
END
$$;

-- What a plan needs to know about a pool, the pool checked longest ago first: the queue's zone and slots, the slots already
-- held, the author's rank, and each item with its last use to the millisecond, the providers of its channels and why it
-- cannot be used right now. The caller maps the providers to their duplicate windows, which no database function can
-- read. The one read behind both the fill and the preview, so they plan from the same facts. Not an entry point: the
-- page and the preview call it under their own purposes.
CREATE FUNCTION app.evergreen_pool_facts(p_workspace uuid, p_pool uuid, p_limit integer, p_held_seconds integer)
RETURNS TABLE (pool_id uuid, workspace_id uuid, version integer, min_gap_days integer,
  queue_id uuid, tz text, paused boolean, slots jsonb, held jsonb, author_rank integer, items jsonb)
LANGUAGE sql STABLE
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT p.id, p.workspace_id, p.version, p.min_gap_days, p.queue_id, q.tz,
        q.paused_at IS NOT NULL,
        coalesce((SELECT jsonb_agg(jsonb_build_object('weekday', s.weekday, 'local_time', to_char(s.local_time, 'HH24:MI'))
            ORDER BY s.weekday, s.local_time)
          FROM app.queue_slots AS s WHERE s.workspace_id = p.workspace_id AND s.queue_id = p.queue_id), '[]'::jsonb),
        coalesce((SELECT jsonb_agg(to_char(c.slot_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') ORDER BY c.slot_at)
          FROM app.queue_slot_claims AS c WHERE c.workspace_id = p.workspace_id AND c.queue_id = p.queue_id
            AND c.slot_at > clock_timestamp() AND c.slot_at <= clock_timestamp() + make_interval(secs => p_held_seconds)), '[]'::jsonb),
        app.tenancy_rank(p.workspace_id, p.created_by),
        coalesce((SELECT jsonb_agg(jsonb_build_object(
              'id', i.id,
              'last_used_at', to_char(date_trunc('milliseconds', i.last_used_at) AT TIME ZONE 'UTC',
                'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
              'uses', i.uses, 'provider_ids', c.providers, 'blocked', c.blocked)
            ORDER BY i.last_used_at, i.uses, i.id)
          FROM app.evergreen_items AS i
          JOIN app.posts AS sp ON sp.workspace_id = i.workspace_id AND sp.id = i.post_id
          JOIN app.post_versions AS f ON f.workspace_id = i.workspace_id AND f.id = i.source_version_id
          CROSS JOIN LATERAL (
            SELECT coalesce(array_agg(DISTINCT ch.provider_id), '{}') AS providers,
                CASE
                  WHEN sp.deleted_at IS NOT NULL THEN 'source_deleted'
                  WHEN bool_or(ch.id IS NULL OR qc.channel_id IS NULL) THEN 'channel_not_in_queue'
                  WHEN bool_or(ch.connection_state NOT IN ('connected', 'disabled')) THEN 'channel_not_connected'
                  WHEN bool_or(EXISTS (SELECT 1 FROM jsonb_array_elements(
                        CASE jsonb_typeof(e.v -> 'media') WHEN 'array' THEN e.v -> 'media' ELSE '[]'::jsonb END) AS m (x)
                      LEFT JOIN app.media_assets AS a ON a.workspace_id = i.workspace_id
                        AND a.id = (m.x ->> 'media_id')::uuid
                      WHERE a.id IS NULL OR a.state <> 'ready' OR a.deleted_at IS NOT NULL)) THEN 'media_unavailable'
                END AS blocked
              FROM jsonb_array_elements(f.snapshot -> 'draft' -> 'variants') AS e (v)
              LEFT JOIN app.channels AS ch ON ch.workspace_id = i.workspace_id AND ch.id = (e.v ->> 'channel_id')::uuid
              LEFT JOIN app.queue_channels AS qc ON qc.workspace_id = i.workspace_id AND qc.queue_id = p.queue_id
                AND qc.channel_id = ch.id) AS c
          WHERE i.workspace_id = p.workspace_id AND i.pool_id = p.id), '[]'::jsonb)
      FROM app.evergreen_pools AS p
      JOIN app.queues AS q ON q.workspace_id = p.workspace_id AND q.id = p.queue_id
      JOIN app.workspaces AS w ON w.id = p.workspace_id
      WHERE w.archived_at IS NULL AND (p_workspace IS NULL OR p.workspace_id = p_workspace)
        AND (p_pool IS NULL OR p.id = p_pool)
      ORDER BY p.last_fill_at NULLS FIRST, p.id LIMIT p_limit
$$;

-- The pools of live workspaces that were checked longest ago, for the worker. Every check stamps the pool, so a tick that
-- reads ten pools always comes round to the rest.
CREATE FUNCTION app.evergreen_pools_page(p_limit integer, p_held_seconds integer)
RETURNS TABLE (pool_id uuid, workspace_id uuid, version integer, min_gap_days integer,
  queue_id uuid, tz text, paused boolean, slots jsonb, held jsonb, author_rank integer, items jsonb)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' THEN
    RAISE EXCEPTION 'evergreen: refused' USING ERRCODE = '42501';
  END IF;
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 10 OR p_held_seconds IS NULL
      OR p_held_seconds NOT BETWEEN 1 AND 5184000 THEN
    RAISE EXCEPTION 'evergreen_pools_page: the limit is 1 to 10 and the held window up to 60 days'
      USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'evergreen_pools_page', true);
  RETURN QUERY SELECT f.* FROM app.evergreen_pool_facts(NULL, NULL, p_limit, p_held_seconds) AS f;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- One pool of the caller's workspace for the screen's preview, to a member who may see posts. The same facts the worker
-- plans from; it writes nothing.
CREATE FUNCTION app.evergreen_pool_preview(p_workspace uuid, p_pool uuid, p_held_seconds integer)
RETURNS TABLE (pool_id uuid, workspace_id uuid, version integer, min_gap_days integer,
  queue_id uuid, tz text, paused boolean, slots jsonb, held jsonb, author_rank integer, items jsonb)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'evergreen_pool_preview', true);
  PERFORM app.media_caller(p_workspace, 1, false);
  IF p_held_seconds IS NULL OR p_held_seconds NOT BETWEEN 1 AND 5184000 THEN
    RAISE EXCEPTION 'evergreen_pool_preview: the held window is up to 60 days' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY SELECT f.* FROM app.evergreen_pool_facts(p_workspace, p_pool, 1, p_held_seconds) AS f;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- Makes the posts of a plan the caller computed from a read of the pool, and writes nothing when the pool is no longer
-- what that read saw: a changed version, a deleted pool. Under the queue row and then the pool row, each pick is
-- compared with its item (the last use and the count it was planned from) and made in a subtransaction of its own: a
-- post copied from the pinned version, its variants scheduled at the slot, and the slot claim inserted here on its key.
-- A pick that no longer fits stops itself and every later one, so a replan sees the truth. The pool version is not
-- moved: a fill must not make a member's pending edit stale.
CREATE FUNCTION app.evergreen_fill_apply(
  p_workspace uuid, p_pool uuid, p_version integer, p_picks jsonb, p_status text)
RETURNS TABLE (created integer, status text)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  pool_queue uuid;
  zone text;
  paused timestamptz;
  pool app.evergreen_pools%ROWTYPE;
  pick record;
  it app.evergreen_items%ROWTYPE;
  snap jsonb;
  snap_hash bytea;
  new_post uuid;
  new_version uuid;
  claimed integer;
  made integer := 0;
  stopped boolean := false;
  media_failed boolean := false;
  unusable boolean := false;
  failure text;
  recorded text;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' THEN
    RAISE EXCEPTION 'evergreen: refused' USING ERRCODE = '42501';
  END IF;
  IF jsonb_typeof(p_picks) IS DISTINCT FROM 'array' OR jsonb_array_length(p_picks) > 50
      OR p_status IS NULL OR p_status NOT IN ('ok', 'pool_empty', 'too_soon', 'within_gap', 'channel_not_in_queue',
        'channel_not_connected', 'source_deleted', 'media_unavailable', 'author_unavailable', 'queue_paused',
        'no_free_slot') THEN
    RAISE EXCEPTION 'evergreen: the picks or the status are out of bounds' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'evergreen_fill_apply', true);
  SELECT x.queue_id INTO pool_queue FROM app.evergreen_pools AS x WHERE x.workspace_id = p_workspace AND x.id = p_pool;
  IF NOT FOUND THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN QUERY SELECT 0, 'stale'::text;
    RETURN;
  END IF;
  SELECT q.tz, q.paused_at INTO zone, paused FROM app.queues AS q
    WHERE q.workspace_id = p_workspace AND q.id = pool_queue FOR UPDATE;
  SELECT x.* INTO pool FROM app.evergreen_pools AS x WHERE x.workspace_id = p_workspace AND x.id = p_pool FOR UPDATE;
  IF NOT FOUND OR pool.version <> p_version THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN QUERY SELECT 0, 'stale'::text;
    RETURN;
  END IF;
  recorded := CASE
    WHEN paused IS NOT NULL THEN 'queue_paused'
    WHEN app.tenancy_rank(p_workspace, pool.created_by) < 3 THEN 'author_unavailable'
  END;
  IF recorded IS NULL THEN
    FOR pick IN
      SELECT (e.value ->> 'slot')::timestamptz AS slot, (e.value ->> 'item_id')::uuid AS item_id,
          (e.value ->> 'last_used_at')::timestamptz AS last_used, (e.value ->> 'uses')::integer AS uses
        FROM jsonb_array_elements(p_picks) WITH ORDINALITY AS e (value, ord) ORDER BY e.ord
    LOOP
      EXIT WHEN stopped;
      SELECT i.* INTO it FROM app.evergreen_items AS i
        WHERE i.workspace_id = p_workspace AND i.pool_id = p_pool AND i.id = pick.item_id FOR UPDATE;
      IF NOT FOUND OR it.uses <> pick.uses
          OR date_trunc('milliseconds', it.last_used_at) <> date_trunc('milliseconds', pick.last_used)
          OR pick.slot <= clock_timestamp() THEN
        stopped := true;
        CONTINUE;
      END IF;
      BEGIN
        SELECT f.snapshot, f.snapshot_hash INTO snap, snap_hash FROM app.post_versions AS f
          WHERE f.workspace_id = p_workspace AND f.id = it.source_version_id;
        IF EXISTS (SELECT 1 FROM app.posts AS sp
              WHERE sp.workspace_id = p_workspace AND sp.id = it.post_id AND sp.deleted_at IS NOT NULL)
            OR EXISTS (SELECT 1 FROM jsonb_array_elements(snap -> 'draft' -> 'variants') AS e (v)
              LEFT JOIN app.channels AS ch ON ch.workspace_id = p_workspace AND ch.id = (e.v ->> 'channel_id')::uuid
              LEFT JOIN app.queue_channels AS qc ON qc.workspace_id = p_workspace AND qc.queue_id = pool_queue
                AND qc.channel_id = ch.id
              WHERE qc.channel_id IS NULL OR ch.connection_state NOT IN ('connected', 'disabled')) THEN
          stopped := true;
          CONTINUE;
        END IF;
        INSERT INTO app.posts (workspace_id, author_kind, author_id, status, origin, evergreen_item_id)
          VALUES (p_workspace, 'user', pool.created_by, 'scheduled', 'evergreen', it.id)
          RETURNING posts.id INTO new_post;
        -- The claim is taken before the draft is written, which locks media: a slot held by someone else ends the pick
        -- before anything else is done for it.
        INSERT INTO app.queue_slot_claims (workspace_id, queue_id, slot_at, post_id)
          VALUES (p_workspace, pool_queue, pick.slot, new_post)
          ON CONFLICT ON CONSTRAINT queue_slot_claims_pkey DO NOTHING;
        GET DIAGNOSTICS claimed = ROW_COUNT;
        IF claimed = 0 THEN
          RAISE EXCEPTION 'evergreen: slot_taken' USING ERRCODE = 'SH409';
        END IF;
        INSERT INTO app.post_versions (workspace_id, post_id, version_no, kind, snapshot, snapshot_hash, created_by)
          VALUES (p_workspace, new_post, 1, 'scheduled', snap, snap_hash, pool.created_by)
          RETURNING post_versions.id INTO new_version;
        PERFORM app.post_apply_draft(p_workspace, new_post, snap -> 'draft');
        UPDATE app.posts AS p SET current_version_id = new_version WHERE p.workspace_id = p_workspace AND p.id = new_post;
        UPDATE app.post_variants AS v SET schedule_state = 'scheduled', frozen_version_id = new_version,
            local_due = (pick.slot AT TIME ZONE zone)::timestamp, due_tz = zone, due_at = pick.slot,
            due_disambiguation = NULL, publish_now = false, admit_skip_until = NULL, updated_at = clock_timestamp()
          WHERE v.workspace_id = p_workspace AND v.post_id = new_post;
        UPDATE app.posts AS p SET queue_id = pool_queue, queue_slot_at = pick.slot
          WHERE p.workspace_id = p_workspace AND p.id = new_post;
        UPDATE app.evergreen_items AS i SET last_used_at = pick.slot, uses = i.uses + 1
          WHERE i.workspace_id = p_workspace AND i.id = it.id;
        made := made + 1;
      EXCEPTION
        WHEN SQLSTATE 'SH409' OR SQLSTATE 'SH422' OR data_exception OR integrity_constraint_violation THEN
          GET STACKED DIAGNOSTICS failure = MESSAGE_TEXT;
          stopped := true;
          media_failed := failure = 'post: media_unavailable';
          unusable := failure NOT IN ('evergreen: slot_taken', 'post: media_unavailable');
      END;
    END LOOP;
  END IF;
  UPDATE app.evergreen_pools AS x SET last_fill_at = clock_timestamp(),
      last_fill_status = CASE WHEN media_failed THEN 'media_unavailable' WHEN unusable THEN 'item_unusable'
        ELSE coalesce(recorded, p_status) END,
      updated_at = clock_timestamp()
    WHERE x.workspace_id = p_workspace AND x.id = p_pool;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN QUERY SELECT made, coalesce(recorded, 'done');
END
$$;

REVOKE ALL ON FUNCTION app.evergreen_pool_save(uuid, uuid, uuid, integer, integer),
  app.evergreen_pool_delete(uuid, uuid), app.evergreen_item_add(uuid, uuid, uuid),
  app.evergreen_item_remove(uuid, uuid), app.evergreen_pools_page(integer, integer),
  app.evergreen_pool_facts(uuid, uuid, integer, integer), app.evergreen_pool_preview(uuid, uuid, integer),
  app.evergreen_fill_apply(uuid, uuid, integer, jsonb, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.evergreen_pool_save(uuid, uuid, uuid, integer, integer),
  app.evergreen_pool_delete(uuid, uuid), app.evergreen_item_add(uuid, uuid, uuid),
  app.evergreen_item_remove(uuid, uuid), app.evergreen_pool_preview(uuid, uuid, integer) TO shoutory_app;
GRANT EXECUTE ON FUNCTION app.evergreen_pools_page(integer, integer),
  app.evergreen_fill_apply(uuid, uuid, integer, jsonb, text) TO shoutory_worker;
RESET ROLE;
