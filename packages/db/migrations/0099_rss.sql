-- Feeds whose new items become draft posts. A feed row holds the address, the validators of the last fetch, the lease of
-- the fetch that runs now and the failure count; its items are kept so an item is never posted twice. Every write goes
-- through the definers below; no runtime role holds a write privilege on any of the three tables.

CREATE TABLE app.rss_feeds (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  url text NOT NULL CHECK (char_length(url) BETWEEN 1 AND 2048),
  mode text NOT NULL DEFAULT 'plain' CHECK (mode = 'plain'),
  interval_minutes integer NOT NULL DEFAULT 60 CHECK (interval_minutes BETWEEN 15 AND 1440),
  etag text CHECK (char_length(etag) <= 256),
  last_modified text CHECK (char_length(last_modified) <= 256),
  failures integer NOT NULL DEFAULT 0 CHECK (failures >= 0),
  next_fetch_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  claimed_until timestamptz,
  claim_token uuid,
  last_fetched_at timestamptz,
  last_status text CHECK (char_length(last_status) <= 64),
  last_counts jsonb CHECK (jsonb_typeof(last_counts) = 'object'),
  active boolean NOT NULL DEFAULT true,
  pause_reason text CHECK (pause_reason IN ('user', 'author_unavailable', 'channels_unavailable')),
  notice_streak integer NOT NULL DEFAULT 0 CHECK (notice_streak >= 0),
  created_by uuid NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT rss_feeds_workspace_id_key UNIQUE (workspace_id, id),
  CONSTRAINT rss_feeds_url_key UNIQUE (workspace_id, url)
);
-- shoutory:accepted-lock new empty table in this file
CREATE INDEX rss_feeds_due_idx ON app.rss_feeds (next_fetch_at) WHERE active;
SELECT app.apply_rls_template('app.rss_feeds'::regclass, 'W');

CREATE TABLE app.rss_feed_channels (
  workspace_id uuid NOT NULL,
  feed_id uuid NOT NULL,
  channel_id uuid NOT NULL,
  PRIMARY KEY (workspace_id, feed_id, channel_id),
  FOREIGN KEY (workspace_id, feed_id) REFERENCES app.rss_feeds (workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, channel_id) REFERENCES app.channels (workspace_id, id) ON DELETE CASCADE
);
-- shoutory:accepted-lock new empty table in this file
CREATE INDEX rss_feed_channels_channel_idx ON app.rss_feed_channels (workspace_id, channel_id);
SELECT app.apply_rls_template('app.rss_feed_channels'::regclass, 'W');

-- An item is keyed by the hash of its guid, else its link, else its title and date. A re-issued guid for a link already
-- seen keeps its row with no `link_norm` and the reason. The post is cleared, not the row, when the post is deleted.
CREATE TABLE app.rss_items (
  workspace_id uuid NOT NULL,
  feed_id uuid NOT NULL,
  guid_hash bytea NOT NULL CHECK (octet_length(guid_hash) = 32),
  link text CHECK (char_length(link) <= 2048),
  link_norm text CHECK (char_length(link_norm) <= 2048),
  last_seen_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  post_id uuid,
  skip_reason text CHECK (char_length(skip_reason) <= 64),
  PRIMARY KEY (workspace_id, feed_id, guid_hash),
  FOREIGN KEY (workspace_id, feed_id) REFERENCES app.rss_feeds (workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, post_id) REFERENCES app.posts (workspace_id, id) ON DELETE SET NULL (post_id)
);
-- shoutory:accepted-lock new empty table in this file
CREATE UNIQUE INDEX rss_items_link_key ON app.rss_items (workspace_id, feed_id, link_norm) WHERE link_norm IS NOT NULL;
-- shoutory:accepted-lock new empty table in this file
CREATE INDEX rss_items_seen_idx ON app.rss_items (last_seen_at);
SELECT app.apply_rls_template('app.rss_items'::regclass, 'W');

-- The origin of a post made from a feed and the kind of the notice that a feed which keeps failing sends. The
-- constraints are added unvalidated and validated in the next file.
ALTER TABLE app.posts DROP CONSTRAINT posts_origin_check;
ALTER TABLE app.posts ADD CONSTRAINT posts_origin_check CHECK (origin IN ('ui', 'recurrence', 'csv', 'rss')) NOT VALID;
ALTER TABLE app.notifications DROP CONSTRAINT notifications_kind_check;
ALTER TABLE app.notifications ADD CONSTRAINT notifications_kind_check CHECK (kind IN ('token_expiry',
  'reconnect_deadline', 'needs_human', 'unverified', 'held_media', 'drafts_day_30', 'feed_failing')) NOT VALID;

-- An item is kept 180 days from the last time its feed listed it.
CREATE POLICY retention_seed_insert ON app.retention_classes FOR INSERT TO shoutory_owner WITH CHECK (true);
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, partition_unit) VALUES
  ('app.rss_items', 'app.rss_items', 'window', 'last_seen_at', interval '180 days', NULL);
DROP POLICY retention_seed_insert ON app.retention_classes;

GRANT SELECT ON app.rss_feeds, app.rss_feed_channels, app.rss_items TO shoutory_app, shoutory_worker;
GRANT SELECT, INSERT, DELETE ON app.rss_feeds TO shoutory_definer;
GRANT UPDATE (etag, last_modified, failures, next_fetch_at, claimed_until, claim_token, last_fetched_at, last_status,
  last_counts, active, pause_reason, notice_streak, version, updated_at) ON app.rss_feeds TO shoutory_definer;
GRANT SELECT, INSERT ON app.rss_feed_channels TO shoutory_definer;
GRANT SELECT, INSERT, DELETE ON app.rss_items TO shoutory_definer;
GRANT UPDATE (last_seen_at) ON app.rss_items TO shoutory_definer;

-- The principal check reads the tenancy tables under the purpose of the definer that calls it.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['workspace_members', 'organization_members', 'roles'] LOOP
    CALL app.grant_purposes(t, 'SELECT', ARRAY['rss_feed_save', 'rss_feed_pause', 'rss_feed_resume',
      'rss_feed_delete', 'record_feed_items']);
  END LOOP;
  CALL app.grant_purposes('workspaces', 'SELECT', ARRAY['rss_feed_save', 'rss_feed_pause', 'rss_feed_resume',
    'rss_feed_delete', 'rss_feeds_claim', 'record_feed_items']);
  CALL app.grant_purposes('channels', 'SELECT', ARRAY['rss_feed_save', 'rss_feeds_claim', 'record_feed_items']);
  CALL app.grant_purposes('rss_feeds', 'SELECT', ARRAY['rss_feed_save', 'rss_feed_pause', 'rss_feed_resume',
    'rss_feed_delete', 'rss_feeds_claim', 'record_feed_items', 'rss_feed_failed', 'notice_candidates',
    'notice_recipients']);
  -- Holding the feed row `FOR UPDATE` is read by the policy as an update.
  CALL app.grant_purposes('rss_feeds', 'UPDATE', ARRAY['rss_feed_pause', 'rss_feed_resume', 'rss_feed_delete',
    'rss_feeds_claim', 'record_feed_items', 'rss_feed_failed']);
  CALL app.grant_purposes('rss_feeds', 'INSERT', ARRAY['rss_feed_save']);
  CALL app.grant_purposes('rss_feeds', 'DELETE', ARRAY['rss_feed_delete']);
  CALL app.grant_purposes('rss_feed_channels', 'SELECT', ARRAY['rss_feeds_claim', 'record_feed_items']);
  CALL app.grant_purposes('rss_feed_channels', 'INSERT', ARRAY['rss_feed_save']);
  CALL app.grant_purposes('rss_items', 'SELECT', ARRAY['record_feed_items', 'purge_expired']);
  CALL app.grant_purposes('rss_items', 'INSERT', ARRAY['record_feed_items']);
  CALL app.grant_purposes('rss_items', 'UPDATE', ARRAY['record_feed_items']);
  CALL app.grant_purposes('rss_items', 'DELETE', ARRAY['purge_expired']);
  CALL app.grant_purposes('posts', 'SELECT', ARRAY['record_feed_items']);
  CALL app.grant_purposes('posts', 'UPDATE', ARRAY['record_feed_items']);
  CALL app.grant_purposes('post_versions', 'SELECT', ARRAY['record_feed_items']);
  CALL app.grant_purposes('post_variants', 'SELECT', ARRAY['record_feed_items']);
  CALL app.grant_purposes('post_media', 'SELECT', ARRAY['record_feed_items']);
  CALL app.grant_purposes('post_variants', 'UPDATE', ARRAY['record_feed_items']);
  FOREACH t IN ARRAY ARRAY['post_variants', 'post_media'] LOOP
    CALL app.grant_purposes(t, 'DELETE', ARRAY['record_feed_items']);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['posts', 'post_versions', 'post_variants', 'post_media'] LOOP
    CALL app.grant_purposes(t, 'INSERT', ARRAY['record_feed_items']);
  END LOOP;
END
$$;
-- The workspace row lock that serialises the cap of feeds passes the lock policy and refuses every real update.
CALL app.grant_purposes('workspaces', 'UPDATE', ARRAY['rss_feed_save']);

SET ROLE shoutory_definer;

-- Keeps a feed and the channels it posts to. At most 20 feeds a workspace (the workspace row is held, so two saves cannot
-- both pass the count); an address already kept in the workspace is refused. The address was read by the caller before
-- this call, and no item is recorded here: the first run of the job is the baseline.
CREATE FUNCTION app.rss_feed_save(workspace_id uuid, url text, interval_minutes integer, channel_ids uuid[])
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  made uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'rss_feed_save', true);
  PERFORM app.media_caller(rss_feed_save.workspace_id, 3, false);
  IF char_length(coalesce(rss_feed_save.url, '')) NOT BETWEEN 1 AND 2048 OR rss_feed_save.url !~ '^https://'
      OR rss_feed_save.interval_minutes IS NULL OR rss_feed_save.interval_minutes NOT BETWEEN 15 AND 1440
      OR coalesce(cardinality(rss_feed_save.channel_ids), 0) NOT BETWEEN 1 AND 20
      OR cardinality(rss_feed_save.channel_ids) <> (SELECT count(DISTINCT c) FROM unnest(rss_feed_save.channel_ids) AS c) THEN
    RAISE EXCEPTION 'rss: the feed is out of bounds' USING ERRCODE = '22023';
  END IF;
  IF (SELECT count(*) FROM app.channels AS c WHERE c.workspace_id = rss_feed_save.workspace_id
      AND c.id = ANY (rss_feed_save.channel_ids)) <> cardinality(rss_feed_save.channel_ids) THEN
    RAISE EXCEPTION 'rss: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM app.workspaces AS w WHERE w.id = rss_feed_save.workspace_id FOR NO KEY UPDATE;
  IF (SELECT count(*) FROM app.rss_feeds AS f WHERE f.workspace_id = rss_feed_save.workspace_id) >= 20 THEN
    RAISE EXCEPTION 'rss: feed_cap' USING ERRCODE = 'SH429';
  END IF;
  BEGIN
    INSERT INTO app.rss_feeds (workspace_id, url, interval_minutes, created_by)
      VALUES (rss_feed_save.workspace_id, rss_feed_save.url, rss_feed_save.interval_minutes, app.principal_id())
      RETURNING id INTO made;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'rss: duplicate_address' USING ERRCODE = 'SH409';
  END;
  INSERT INTO app.rss_feed_channels (workspace_id, feed_id, channel_id)
    SELECT rss_feed_save.workspace_id, made, c FROM unnest(rss_feed_save.channel_ids) AS c;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN made;
END
$$;

-- A member stops a feed. The version is the one the member saw, so a pause of a feed that changed meanwhile is refused.
CREATE FUNCTION app.rss_feed_pause(workspace_id uuid, feed_id uuid, expected_version integer)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  held app.rss_feeds%ROWTYPE;
  next_version integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'rss_feed_pause', true);
  PERFORM app.media_caller(rss_feed_pause.workspace_id, 3, false);
  SELECT x.* INTO held FROM app.rss_feeds AS x
    WHERE x.workspace_id = rss_feed_pause.workspace_id AND x.id = rss_feed_pause.feed_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'rss: refused' USING ERRCODE = '42501';
  END IF;
  IF held.version IS DISTINCT FROM rss_feed_pause.expected_version THEN
    RAISE EXCEPTION 'rss: stale' USING ERRCODE = 'SH409';
  END IF;
  UPDATE app.rss_feeds AS x SET active = false, pause_reason = 'user', claimed_until = NULL, claim_token = NULL,
      version = x.version + 1, updated_at = clock_timestamp()
    WHERE x.workspace_id = held.workspace_id AND x.id = held.id
    RETURNING x.version INTO next_version;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN next_version;
END
$$;

-- A member starts a feed again. A feed the system stopped, or one that had failed long enough to be announced, begins a
-- new failure streak, so the next streak is announced again.
CREATE FUNCTION app.rss_feed_resume(workspace_id uuid, feed_id uuid, expected_version integer)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  held app.rss_feeds%ROWTYPE;
  next_version integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'rss_feed_resume', true);
  PERFORM app.media_caller(rss_feed_resume.workspace_id, 3, false);
  SELECT x.* INTO held FROM app.rss_feeds AS x
    WHERE x.workspace_id = rss_feed_resume.workspace_id AND x.id = rss_feed_resume.feed_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'rss: refused' USING ERRCODE = '42501';
  END IF;
  IF held.version IS DISTINCT FROM rss_feed_resume.expected_version THEN
    RAISE EXCEPTION 'rss: stale' USING ERRCODE = 'SH409';
  END IF;
  UPDATE app.rss_feeds AS x SET active = true, pause_reason = NULL, failures = 0, next_fetch_at = clock_timestamp(),
      claimed_until = NULL, claim_token = NULL,
      notice_streak = x.notice_streak + CASE WHEN held.pause_reason IN ('author_unavailable', 'channels_unavailable')
        OR held.failures >= 5 THEN 1 ELSE 0 END,
      version = x.version + 1, updated_at = clock_timestamp()
    WHERE x.workspace_id = held.workspace_id AND x.id = held.id
    RETURNING x.version INTO next_version;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN next_version;
END
$$;

-- Deletes a feed with its channel links and item rows; the posts it made stay.
CREATE FUNCTION app.rss_feed_delete(workspace_id uuid, feed_id uuid)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'rss_feed_delete', true);
  PERFORM app.media_caller(rss_feed_delete.workspace_id, 3, false);
  PERFORM 1 FROM app.rss_feeds AS x
    WHERE x.workspace_id = rss_feed_delete.workspace_id AND x.id = rss_feed_delete.feed_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'rss: refused' USING ERRCODE = '42501';
  END IF;
  DELETE FROM app.rss_feeds AS x
    WHERE x.workspace_id = rss_feed_delete.workspace_id AND x.id = rss_feed_delete.feed_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN true;
END
$$;

-- Takes the feeds that are due and have no live lease, for two minutes each, and answers each with its fencing token and
-- the channels it posts to that are connected. The claim commits before any fetch, so a slow feed never holds a lock.
CREATE FUNCTION app.rss_feeds_claim(p_limit integer)
RETURNS TABLE (id uuid, workspace_id uuid, url text, etag text, last_modified text, interval_minutes integer,
  failures integer, first_run boolean, claim_token uuid, channels jsonb)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' THEN
    RAISE EXCEPTION 'rss: refused' USING ERRCODE = '42501';
  END IF;
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'rss_feeds_claim: the limit is 1 to 100' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'rss_feeds_claim', true);
  RETURN QUERY
    WITH due AS (
      SELECT f.workspace_id AS ws, f.id AS feed FROM app.rss_feeds AS f
        JOIN app.workspaces AS w ON w.id = f.workspace_id
        WHERE f.active AND w.archived_at IS NULL AND f.next_fetch_at <= clock_timestamp()
          AND (f.claimed_until IS NULL OR f.claimed_until < clock_timestamp())
        ORDER BY f.next_fetch_at, f.id LIMIT p_limit FOR UPDATE OF f SKIP LOCKED),
    taken AS (
      UPDATE app.rss_feeds AS x SET claimed_until = clock_timestamp() + interval '2 minutes',
          claim_token = gen_random_uuid(), updated_at = clock_timestamp()
        FROM due WHERE x.workspace_id = due.ws AND x.id = due.feed
        RETURNING x.id, x.workspace_id, x.url, x.etag, x.last_modified, x.interval_minutes, x.failures,
          x.last_fetched_at, x.claim_token)
    SELECT t.id, t.workspace_id, t.url, t.etag, t.last_modified, t.interval_minutes, t.failures,
        t.last_fetched_at IS NULL, t.claim_token,
        coalesce((SELECT jsonb_agg(jsonb_build_object('id', c.id, 'provider_id', c.provider_id) ORDER BY c.id)
          FROM app.rss_feed_channels AS fc
          JOIN app.channels AS c ON c.workspace_id = fc.workspace_id AND c.id = fc.channel_id
          WHERE fc.workspace_id = t.workspace_id AND fc.feed_id = t.id AND c.connection_state = 'connected'), '[]')
      FROM taken AS t ORDER BY t.id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- Records what one fetch read, under the feed row, and writes nothing when the claim is no longer the feed's: a stale or
-- foreign token, a feed paused or deleted meanwhile. The first run of a feed records every item as seen and posts none;
-- later, at most ten new items become drafts and the rest are recorded as seen. Each draft is made in its own
-- subtransaction, so an item that cannot be made is recorded with its reason and the others go on. A feed whose creator
-- can no longer write, or none of whose channels is connected, is paused with the reason instead.
CREATE FUNCTION app.record_feed_items(workspace_id uuid, feed_id uuid, claim_token uuid, result jsonb)
RETURNS TABLE (created integer, failed integer)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  held app.rss_feeds%ROWTYPE;
  entry record;
  outcome text;
  pause text;
  baseline boolean;
  norm text;
  reason text;
  made integer := 0;
  bad integer := 0;
  listed integer;
  new_post uuid;
  new_version uuid;
  snap jsonb;
  snap_hash bytea;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' THEN
    RAISE EXCEPTION 'rss: refused' USING ERRCODE = '42501';
  END IF;
  outcome := record_feed_items.result ->> 'outcome';
  IF jsonb_typeof(record_feed_items.result) IS DISTINCT FROM 'object'
      OR jsonb_typeof(record_feed_items.result -> 'items') IS DISTINCT FROM 'array'
      OR jsonb_array_length(record_feed_items.result -> 'items') > 200
      OR outcome IS NULL OR outcome NOT IN ('fetched', 'not_modified')
      OR (record_feed_items.result ->> 'next_fetch_at')::timestamptz IS NULL THEN
    RAISE EXCEPTION 'rss: the result is out of bounds' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'record_feed_items', true);
  SELECT x.* INTO held FROM app.rss_feeds AS x
    WHERE x.workspace_id = record_feed_items.workspace_id AND x.id = record_feed_items.feed_id FOR UPDATE;
  IF NOT FOUND OR NOT held.active OR held.claim_token IS DISTINCT FROM record_feed_items.claim_token THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN;
  END IF;
  pause := CASE
    WHEN outcome = 'not_modified' THEN NULL
    WHEN app.tenancy_rank(held.workspace_id, held.created_by) < 3 THEN 'author_unavailable'
    WHEN NOT EXISTS (SELECT 1 FROM app.rss_feed_channels AS fc
      JOIN app.channels AS c ON c.workspace_id = fc.workspace_id AND c.id = fc.channel_id
      WHERE fc.workspace_id = held.workspace_id AND fc.feed_id = held.id AND c.connection_state = 'connected')
      THEN 'channels_unavailable'
  END;
  IF pause IS NOT NULL THEN
    UPDATE app.rss_feeds AS x SET active = false, pause_reason = pause, claimed_until = NULL, claim_token = NULL,
        version = x.version + 1, updated_at = clock_timestamp()
      WHERE x.workspace_id = held.workspace_id AND x.id = held.id;
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN QUERY SELECT 0, 0;
    RETURN;
  END IF;
  baseline := held.last_fetched_at IS NULL;
  listed := jsonb_array_length(record_feed_items.result -> 'items');
  IF outcome = 'not_modified' THEN
    UPDATE app.rss_items AS i SET last_seen_at = clock_timestamp()
      WHERE i.workspace_id = held.workspace_id AND i.feed_id = held.id;
  END IF;
  FOR entry IN
    SELECT e.value AS item, decode(e.value ->> 'guid_hash', 'hex') AS guid_hash
      FROM jsonb_array_elements(record_feed_items.result -> 'items') WITH ORDINALITY AS e (value, ord)
      WHERE outcome = 'fetched' ORDER BY e.ord
  LOOP
    IF octet_length(entry.guid_hash) IS DISTINCT FROM 32 THEN
      RAISE EXCEPTION 'rss: the result is out of bounds' USING ERRCODE = '22023';
    END IF;
    UPDATE app.rss_items AS i SET last_seen_at = clock_timestamp()
      WHERE i.workspace_id = held.workspace_id AND i.feed_id = held.id AND i.guid_hash = entry.guid_hash;
    CONTINUE WHEN FOUND;
    norm := nullif(entry.item ->> 'link_norm', '');
    IF norm IS NOT NULL AND EXISTS (SELECT 1 FROM app.rss_items AS i
        WHERE i.workspace_id = held.workspace_id AND i.feed_id = held.id AND i.link_norm = norm) THEN
      INSERT INTO app.rss_items (workspace_id, feed_id, guid_hash, link, skip_reason)
        VALUES (held.workspace_id, held.id, entry.guid_hash, entry.item ->> 'link', 'duplicate_link');
      CONTINUE;
    END IF;
    snap := entry.item -> 'snapshot';
    reason := CASE
      WHEN baseline THEN 'baseline'
      WHEN made >= 10 THEN 'over_limit'
      WHEN snap IS NULL OR jsonb_typeof(snap) <> 'object' THEN 'no_content'
    END;
    IF reason IS NOT NULL THEN
      INSERT INTO app.rss_items (workspace_id, feed_id, guid_hash, link, link_norm, skip_reason)
        VALUES (held.workspace_id, held.id, entry.guid_hash, entry.item ->> 'link', norm, reason);
      CONTINUE;
    END IF;
    BEGIN
      new_post := NULL;
      INSERT INTO app.posts (workspace_id, author_kind, author_id, status, origin)
        VALUES (held.workspace_id, 'user', held.created_by, 'draft', 'rss')
        RETURNING posts.id INTO new_post;
      INSERT INTO app.post_versions (workspace_id, post_id, version_no, kind, snapshot, snapshot_hash, created_by)
        VALUES (held.workspace_id, new_post, 1, 'save', snap, decode(entry.item ->> 'snapshot_hash', 'hex'),
          held.created_by)
        RETURNING post_versions.id INTO new_version;
      PERFORM app.post_apply_draft(held.workspace_id, new_post, snap -> 'draft');
      UPDATE app.posts AS p SET current_version_id = new_version
        WHERE p.workspace_id = held.workspace_id AND p.id = new_post;
      INSERT INTO app.rss_items (workspace_id, feed_id, guid_hash, link, link_norm, post_id)
        VALUES (held.workspace_id, held.id, entry.guid_hash, entry.item ->> 'link', norm, new_post);
      made := made + 1;
    EXCEPTION WHEN data_exception OR integrity_constraint_violation OR SQLSTATE 'SH422' THEN
      INSERT INTO app.rss_items (workspace_id, feed_id, guid_hash, link, link_norm, skip_reason)
        VALUES (held.workspace_id, held.id, entry.guid_hash, entry.item ->> 'link', norm, 'draft_failed');
      bad := bad + 1;
    END;
  END LOOP;
  UPDATE app.rss_feeds AS x SET
      etag = CASE WHEN char_length(coalesce(record_feed_items.result ->> 'etag', '')) BETWEEN 1 AND 256
        THEN record_feed_items.result ->> 'etag' WHEN outcome = 'not_modified' THEN x.etag END,
      last_modified = CASE WHEN char_length(coalesce(record_feed_items.result ->> 'last_modified', '')) BETWEEN 1 AND 256
        THEN record_feed_items.result ->> 'last_modified' WHEN outcome = 'not_modified' THEN x.last_modified END,
      failures = 0, last_fetched_at = clock_timestamp(),
      last_status = CASE outcome WHEN 'fetched' THEN 'ok' ELSE 'not_modified' END,
      last_counts = jsonb_build_object('created', made, 'failed', bad, 'listed', listed),
      next_fetch_at = (record_feed_items.result ->> 'next_fetch_at')::timestamptz,
      claimed_until = NULL, claim_token = NULL,
      notice_streak = x.notice_streak + CASE WHEN x.failures >= 5 THEN 1 ELSE 0 END,
      updated_at = clock_timestamp()
    WHERE x.workspace_id = held.workspace_id AND x.id = held.id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN QUERY SELECT made, bad;
END
$$;

-- Records one failed fetch with its reason, under the same claim checks, and answers the count of failures in a row.
CREATE FUNCTION app.rss_feed_failed(
  workspace_id uuid, feed_id uuid, claim_token uuid, reason text, next_fetch_at timestamp with time zone)
RETURNS SETOF integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  held app.rss_feeds%ROWTYPE;
  count_now integer;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' THEN
    RAISE EXCEPTION 'rss: refused' USING ERRCODE = '42501';
  END IF;
  IF char_length(coalesce(rss_feed_failed.reason, '')) NOT BETWEEN 1 AND 64 OR rss_feed_failed.next_fetch_at IS NULL THEN
    RAISE EXCEPTION 'rss: the failure is out of bounds' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'rss_feed_failed', true);
  SELECT x.* INTO held FROM app.rss_feeds AS x
    WHERE x.workspace_id = rss_feed_failed.workspace_id AND x.id = rss_feed_failed.feed_id FOR UPDATE;
  IF FOUND AND held.active AND held.claim_token IS NOT DISTINCT FROM rss_feed_failed.claim_token THEN
    UPDATE app.rss_feeds AS x SET failures = x.failures + 1, last_status = rss_feed_failed.reason,
        next_fetch_at = rss_feed_failed.next_fetch_at, claimed_until = NULL, claim_token = NULL,
        updated_at = clock_timestamp()
      WHERE x.workspace_id = held.workspace_id AND x.id = held.id
      RETURNING x.failures INTO count_now;
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN NEXT count_now;
    RETURN;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- The notice of a feed that keeps failing: the kind joins the three notice functions. The level is the streak number of
-- the feed, so one notice goes out for each streak. The creator gets it while a member, else the Owners and Admins.
CREATE OR REPLACE FUNCTION app.notice_create(
  workspace_id uuid, user_id uuid, kind text, subject_id uuid, level text, vars jsonb)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  made uuid;
  address text;
  language text;
  kept jsonb;
BEGIN
  PERFORM app.ledger_caller();
  PERFORM set_config('app.job_purpose', 'notice_create', true);
  IF notice_create.kind IS NULL OR notice_create.kind NOT IN ('token_expiry', 'reconnect_deadline', 'needs_human',
      'unverified', 'held_media', 'drafts_day_30', 'feed_failing')
     OR notice_create.level IS NULL OR char_length(notice_create.level) NOT BETWEEN 1 AND 16
     OR jsonb_typeof(notice_create.vars) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'notice_create: the kind, the level or the variables are not valid' USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM app.workspace_members AS m WHERE m.workspace_id = notice_create.workspace_id
      AND m.user_id = notice_create.user_id AND m.status = 'active') THEN
    RAISE EXCEPTION 'notice_create: refused' USING ERRCODE = '42501';
  END IF;
  SELECT coalesce(jsonb_object_agg(e.key, CASE WHEN jsonb_typeof(e.value) = 'string'
      THEN to_jsonb(left(e.value #>> '{}', 128)) ELSE e.value END), '{}') INTO kept
    FROM jsonb_each(notice_create.vars) AS e
    WHERE e.key IN ('name', 'days') AND jsonb_typeof(e.value) IN ('string', 'number');
  INSERT INTO app.notifications (workspace_id, user_id, kind, subject_id, level, vars)
    VALUES (notice_create.workspace_id, notice_create.user_id, notice_create.kind, notice_create.subject_id,
      notice_create.level, kept)
    ON CONFLICT ON CONSTRAINT notifications_key DO NOTHING
    RETURNING id INTO made;
  IF made IS NULL THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN false;
  END IF;
  SELECT u.email, coalesce(p.locale, 'en') INTO address, language FROM auth."user" AS u
    LEFT JOIN app.user_profiles AS p ON p.user_id = u.id WHERE u.id = notice_create.user_id;
  INSERT INTO app.email_outbox (id, workspace_id, recipient, template, locale, vars)
    VALUES (uuidv7(), notice_create.workspace_id, address, notice_create.kind, language,
      kept || jsonb_build_object('level', notice_create.level));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN true;
END
$$;

CREATE OR REPLACE FUNCTION app.notice_recipients(workspace_id uuid, kind text, subject_id uuid)
RETURNS TABLE (user_id uuid, email text, locale text)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  post uuid;
  channel_known boolean := false;
  feed_creator uuid;
  creator_member boolean := false;
BEGIN
  PERFORM app.ledger_caller();
  PERFORM set_config('app.job_purpose', 'notice_recipients', true);
  IF notice_recipients.kind IS NULL OR notice_recipients.kind NOT IN ('token_expiry', 'reconnect_deadline',
      'needs_human', 'unverified', 'held_media', 'drafts_day_30', 'feed_failing') THEN
    RAISE EXCEPTION 'notice_recipients: the kind is not known' USING ERRCODE = '22023';
  END IF;
  IF notice_recipients.kind IN ('token_expiry', 'reconnect_deadline') THEN
    SELECT true INTO channel_known FROM app.channel_credentials AS k
      WHERE k.workspace_id = notice_recipients.workspace_id AND k.id = notice_recipients.subject_id;
  ELSIF notice_recipients.kind IN ('needs_human', 'unverified') THEN
    SELECT v.post_id INTO post FROM app.operations AS o
      JOIN app.post_variants AS v ON v.workspace_id = o.workspace_id AND v.id = o.variant_id
      WHERE o.workspace_id = notice_recipients.workspace_id AND o.id = notice_recipients.subject_id;
  ELSIF notice_recipients.kind = 'held_media' THEN
    SELECT v.post_id INTO post FROM app.post_variants AS v
      WHERE v.workspace_id = notice_recipients.workspace_id AND v.id = notice_recipients.subject_id;
  ELSIF notice_recipients.kind = 'feed_failing' THEN
    SELECT f.created_by INTO feed_creator FROM app.rss_feeds AS f
      WHERE f.workspace_id = notice_recipients.workspace_id AND f.id = notice_recipients.subject_id;
    creator_member := feed_creator IS NOT NULL AND EXISTS (SELECT 1 FROM app.workspace_members AS m
      WHERE m.workspace_id = notice_recipients.workspace_id AND m.user_id = feed_creator AND m.status = 'active');
  ELSE
    post := notice_recipients.subject_id;
  END IF;
  RETURN QUERY
    WITH wanted AS (
      SELECT m.user_id AS who FROM app.workspace_members AS m JOIN app.roles AS r ON r.id = m.role_id
        WHERE m.workspace_id = notice_recipients.workspace_id AND m.status = 'active' AND r.workspace_id IS NULL
          AND r.key IN ('owner', 'admin')
          AND (channel_known OR (post IS NOT NULL AND notice_recipients.kind IN ('needs_human', 'unverified'))
            OR (feed_creator IS NOT NULL AND NOT creator_member))
      UNION
      SELECT p.author_id FROM app.posts AS p
        WHERE p.workspace_id = notice_recipients.workspace_id AND p.id = post AND p.author_kind = 'user'
          AND notice_recipients.kind IN ('needs_human', 'unverified', 'held_media', 'drafts_day_30')
      UNION
      SELECT feed_creator WHERE creator_member)
    SELECT u.id, u.email, coalesce(pr.locale, 'en') FROM wanted AS w
      JOIN auth."user" AS u ON u.id = w.who
      JOIN app.workspace_members AS m ON m.workspace_id = notice_recipients.workspace_id AND m.user_id = u.id
        AND m.status = 'active'
      LEFT JOIN app.user_profiles AS pr ON pr.user_id = u.id
      ORDER BY u.id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

CREATE OR REPLACE FUNCTION app.notice_candidates(p_limit integer)
RETURNS TABLE (kind text, workspace_id uuid, subject_id uuid, level text, step integer, vars jsonb)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM app.ledger_caller();
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'notice_candidates: the limit is 1 to 500' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'notice_candidates', true);

  RETURN QUERY
    SELECT 'token_expiry'::text, c.workspace_id, k.id, 'g' || k.generation || ':' || w.days || 'd', 0,
        jsonb_build_object('name', coalesce(c.nickname, c.display_name), 'days', w.days)
      FROM app.channels AS c
      JOIN app.channel_credentials AS k ON k.workspace_id = c.workspace_id AND k.channel_id = c.id
      CROSS JOIN LATERAL (SELECT CASE WHEN k.access_expires_at <= clock_timestamp() + interval '1 day' THEN 1
        WHEN k.access_expires_at <= clock_timestamp() + interval '7 days' THEN 7 ELSE 14 END AS days) AS w
      WHERE c.connection_state = 'connected' AND k.kind = 'channel_token' AND k.state = 'active'
        AND k.refresh_token_digest IS NULL AND k.access_expires_at > clock_timestamp()
        AND k.access_expires_at <= clock_timestamp() + interval '14 days'
        AND NOT EXISTS (SELECT 1 FROM app.notifications AS n WHERE n.workspace_id = c.workspace_id
          AND n.kind = 'token_expiry' AND n.subject_id = k.id
          AND n.level = 'g' || k.generation || ':' || w.days || 'd')
      ORDER BY k.access_expires_at, c.id LIMIT p_limit;

  RETURN QUERY
    SELECT 'reconnect_deadline'::text, c.workspace_id, k.id, 'g' || k.generation || ':' || w.days || 'd', 0,
        jsonb_build_object('name', coalesce(c.nickname, c.display_name), 'days', w.days)
      FROM app.channels AS c
      CROSS JOIN LATERAL (SELECT x.id, x.generation FROM app.channel_credentials AS x
        WHERE x.workspace_id = c.workspace_id AND x.channel_id = c.id ORDER BY x.generation DESC LIMIT 1) AS k
      CROSS JOIN LATERAL (SELECT CASE WHEN c.reconnect_deadline <= clock_timestamp() + interval '1 day' THEN 1
        WHEN c.reconnect_deadline <= clock_timestamp() + interval '7 days' THEN 7 ELSE 14 END AS days) AS w
      WHERE c.connection_state IN ('needs_reconnect', 'disconnected', 'revoked_by_provider')
        AND c.reconnect_deadline > clock_timestamp() AND c.reconnect_deadline <= clock_timestamp() + interval '14 days'
        AND NOT EXISTS (SELECT 1 FROM app.notifications AS n WHERE n.workspace_id = c.workspace_id
          AND n.kind = 'reconnect_deadline' AND n.subject_id = k.id
          AND n.level = 'g' || k.generation || ':' || w.days || 'd')
      ORDER BY c.reconnect_deadline, c.id LIMIT p_limit;

  RETURN QUERY
    SELECT o.state, o.workspace_id, o.id, 'escalation_' || s.next_step, s.next_step,
        jsonb_build_object('name', coalesce(c.nickname, c.display_name))
      FROM app.operations AS o
      JOIN app.channels AS c ON c.workspace_id = o.workspace_id AND c.id = o.channel_id
      CROSS JOIN LATERAL (SELECT coalesce(max(substring(n.level FROM 12)::integer) + 1, 0) AS next_step
        FROM app.notifications AS n WHERE n.workspace_id = o.workspace_id AND n.kind = o.state
          AND n.subject_id = o.id AND n.level ~ '^escalation_[0-9]{1,6}$') AS s
      WHERE o.state IN ('needs_human', 'unverified') AND o.next_escalation_at <= clock_timestamp()
      ORDER BY o.next_escalation_at, o.id LIMIT p_limit;

  RETURN QUERY
    SELECT 'held_media'::text, v.workspace_id, v.id, 'held'::text, 0,
        jsonb_build_object('name', coalesce(c.nickname, c.display_name))
      FROM app.post_variants AS v
      JOIN app.workspaces AS w ON w.id = v.workspace_id
      JOIN app.posts AS p ON p.workspace_id = v.workspace_id AND p.id = v.post_id
      JOIN app.channels AS c ON c.workspace_id = v.workspace_id AND c.id = v.channel_id
      WHERE w.archived_at IS NULL AND v.schedule_state = 'scheduled' AND v.due_at IS NOT NULL
        AND v.due_at <= clock_timestamp() AND clock_timestamp() <= v.due_at + w.lateness_tolerance
        AND p.deleted_at IS NULL AND p.status <> 'archived' AND v.frozen_version_id IS NOT NULL
        AND p.author_kind = 'user'
        AND EXISTS (SELECT 1 FROM app.workspace_members AS m WHERE m.workspace_id = p.workspace_id
          AND m.user_id = p.author_id AND m.status = 'active')
        AND app.media_held(v.workspace_id, v.frozen_version_id)
        AND NOT EXISTS (SELECT 1 FROM app.notifications AS n WHERE n.workspace_id = v.workspace_id
          AND n.kind = 'held_media' AND n.subject_id = v.id AND n.level = 'held')
      ORDER BY v.due_at, v.id LIMIT p_limit;

  RETURN QUERY
    SELECT 'drafts_day_30'::text, d.workspace_id, d.post_id, '30d'::text, 0,
        jsonb_build_object('name', d.name, 'days', 30)
      FROM (SELECT DISTINCT ON (v.workspace_id, v.post_id) v.workspace_id, v.post_id, o.settled_at,
          coalesce(c.nickname, c.display_name) AS name
        FROM app.operations AS o
        JOIN app.post_variants AS v ON v.workspace_id = o.workspace_id AND v.id = o.variant_id
        JOIN app.posts AS p ON p.workspace_id = v.workspace_id AND p.id = v.post_id
        JOIN app.channels AS c ON c.workspace_id = o.workspace_id AND c.id = o.channel_id
        WHERE o.state = 'cancelled' AND o.last_actor = 'S' AND o.settled_at > clock_timestamp() - interval '7 days'
          AND c.connection_state <> 'connected' AND c.reconnect_deadline <= o.settled_at
          AND p.author_kind = 'user'
          AND EXISTS (SELECT 1 FROM app.workspace_members AS m WHERE m.workspace_id = p.workspace_id
            AND m.user_id = p.author_id AND m.status = 'active')
          AND NOT EXISTS (SELECT 1 FROM app.notifications AS n WHERE n.workspace_id = v.workspace_id
            AND n.kind = 'drafts_day_30' AND n.subject_id = v.post_id AND n.level = '30d')
        ORDER BY v.workspace_id, v.post_id, o.settled_at) AS d
      ORDER BY d.settled_at, d.post_id LIMIT p_limit;

  RETURN QUERY
    SELECT 'feed_failing'::text, f.workspace_id, f.id, 's' || f.notice_streak, 0,
        jsonb_build_object('name', substring(f.url FROM '^https://([^/:?#]+)'))
      FROM app.rss_feeds AS f
      JOIN app.workspaces AS w ON w.id = f.workspace_id
      WHERE w.archived_at IS NULL
        AND ((f.active AND f.failures >= 5)
          OR (NOT f.active AND f.pause_reason IN ('author_unavailable', 'channels_unavailable')))
        AND NOT EXISTS (SELECT 1 FROM app.notifications AS n WHERE n.workspace_id = f.workspace_id
          AND n.kind = 'feed_failing' AND n.subject_id = f.id AND n.level = 's' || f.notice_streak)
      ORDER BY f.updated_at, f.id LIMIT p_limit;

  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

REVOKE ALL ON FUNCTION app.rss_feed_save(uuid, text, integer, uuid[]), app.rss_feed_pause(uuid, uuid, integer),
  app.rss_feed_resume(uuid, uuid, integer), app.rss_feed_delete(uuid, uuid), app.rss_feeds_claim(integer),
  app.record_feed_items(uuid, uuid, uuid, jsonb), app.rss_feed_failed(uuid, uuid, uuid, text, timestamptz)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.rss_feed_save(uuid, text, integer, uuid[]), app.rss_feed_pause(uuid, uuid, integer),
  app.rss_feed_resume(uuid, uuid, integer), app.rss_feed_delete(uuid, uuid) TO shoutory_app;
GRANT EXECUTE ON FUNCTION app.rss_feeds_claim(integer), app.record_feed_items(uuid, uuid, uuid, jsonb),
  app.rss_feed_failed(uuid, uuid, uuid, text, timestamptz) TO shoutory_worker;

-- The notice functions are replaced above and state their rights again.
REVOKE ALL ON FUNCTION app.notice_create(uuid, uuid, text, uuid, text, jsonb),
  app.notice_recipients(uuid, text, uuid), app.notice_candidates(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.notice_create(uuid, uuid, text, uuid, text, jsonb),
  app.notice_recipients(uuid, text, uuid), app.notice_candidates(integer) TO shoutory_worker;

RESET ROLE;
