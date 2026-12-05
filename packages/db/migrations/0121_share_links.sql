-- Share links: a read-only calendar of the workspace and the preview of one post, each reached by a link whose token is
-- shown once. The tables are written only through definers, and the runtime role never reads a token or a cookie digest.
-- A share session sees nothing through a query of its own; it reaches the rows only through the functions below.

CREATE TABLE app.share_links (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  kind text NOT NULL CHECK (kind IN ('calendar', 'preview')),
  token_hash bytea NOT NULL CHECK (octet_length(token_hash) = 32),
  device_cookie_hash bytea CHECK (octet_length(device_cookie_hash) = 32),
  expires_at timestamptz NOT NULL DEFAULT clock_timestamp() + interval '14 days',
  revoked_at timestamptz,
  last_used_at timestamptz,
  consumed_at timestamptz,
  comment_at timestamptz,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT share_links_workspace_id_key UNIQUE (workspace_id, id)
);
-- shoutory:accepted-lock new empty table in this file
CREATE UNIQUE INDEX share_links_token_key ON app.share_links (token_hash);
-- shoutory:accepted-lock new empty table in this file
CREATE UNIQUE INDEX share_links_device_key ON app.share_links (device_cookie_hash) WHERE device_cookie_hash IS NOT NULL;
-- shoutory:accepted-lock new empty table in this file
CREATE INDEX share_links_kind_idx ON app.share_links (workspace_id, kind);
SELECT app.apply_rls_template('app.share_links'::regclass, 'W');

-- The post and the version a preview shows. A calendar link has no row here.
CREATE TABLE app.share_link_items (
  workspace_id uuid NOT NULL,
  link_id uuid NOT NULL,
  post_id uuid NOT NULL,
  version_id uuid NOT NULL,
  PRIMARY KEY (workspace_id, link_id, post_id),
  FOREIGN KEY (workspace_id, link_id) REFERENCES app.share_links (workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, post_id) REFERENCES app.posts (workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, post_id, version_id) REFERENCES app.post_versions (workspace_id, post_id, id)
);
SELECT app.apply_rls_template('app.share_link_items'::regclass, 'W');

GRANT SELECT (id, workspace_id, kind, expires_at, revoked_at, last_used_at, consumed_at, comment_at, created_by,
  created_at) ON app.share_links TO shoutory_app;
GRANT SELECT ON app.share_link_items TO shoutory_app;
GRANT SELECT, INSERT, DELETE ON app.share_links TO shoutory_definer;
GRANT UPDATE (consumed_at, device_cookie_hash, last_used_at, comment_at, revoked_at) ON app.share_links
  TO shoutory_definer;
GRANT SELECT, INSERT ON app.share_link_items TO shoutory_definer;

CREATE POLICY retention_seed_insert ON app.retention_classes FOR INSERT TO shoutory_owner WITH CHECK (true);
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, partition_unit) VALUES
  ('app.share_links', 'app.share_links', 'window', 'expires_at', interval '90 days', NULL);
DROP POLICY retention_seed_insert ON app.retention_classes;

-- What each definer purpose does with the rows. The open and the session lookup run as jobs before any context exists;
-- a share session reads under its own purpose; creating and ending a link is for an Admin or Owner.
CALL app.grant_purposes('share_links', 'SELECT', ARRAY['share_open', 'share_context', 'share_session', 'share_admin',
  'purge_expired']);
CALL app.grant_purposes('share_links', 'UPDATE', ARRAY['share_open', 'share_session', 'share_admin']);
CALL app.grant_purposes('share_links', 'INSERT', ARRAY['share_admin']);
CALL app.grant_purposes('share_links', 'DELETE', ARRAY['purge_expired']);
CALL app.grant_purposes('share_link_items', 'SELECT', ARRAY['share_session', 'share_admin']);
CALL app.grant_purposes('share_link_items', 'INSERT', ARRAY['share_admin']);
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['workspaces', 'posts', 'post_versions', 'post_variants', 'channels', 'operations',
      'media_assets', 'media_derivatives'] LOOP
    CALL app.grant_purposes(t, 'SELECT', ARRAY['share_session']);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['workspaces', 'workspace_members', 'organization_members', 'roles', 'posts',
      'post_variants', 'post_versions'] LOOP
    CALL app.grant_purposes(t, 'SELECT', ARRAY['share_admin']);
  END LOOP;
END
$$;
CALL app.grant_purposes('workspaces', 'SELECT', ARRAY['share_open', 'share_context']);
CALL app.grant_purposes('content_comments', 'INSERT', ARRAY['share_session']);

-- A comment of a preview link is one a team member reads and nobody else; its author is the link.
-- shoutory:accepted-lock a brief table lock to swap the check; the new one is added NOT VALID and validated by the next migration
ALTER TABLE app.content_comments DROP CONSTRAINT content_comments_author_kind_check;
-- shoutory:accepted-lock the check is added NOT VALID and validated by the next migration
ALTER TABLE app.content_comments ADD CONSTRAINT content_comments_author_kind_check
  CHECK (author_kind IN ('member', 'portal', 'share')) NOT VALID;

SET ROLE shoutory_definer;

-- The archived workspace answers no row, as a revoked review link does.
CREATE OR REPLACE FUNCTION app.portal_context(p_device bytea)
RETURNS TABLE (
  grant_id uuid, workspace_id uuid, organization_id uuid, portal_contact_id uuid, scope text,
  expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR app.job_purpose() IS DISTINCT FROM 'portal_context' THEN
    RAISE EXCEPTION 'portal: refused' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY SELECT g.id, g.workspace_id, w.organization_id, g.portal_contact_id, g.scope, g.expires_at
    FROM app.portal_grants AS g
    JOIN app.portal_contacts AS c ON c.workspace_id = g.workspace_id AND c.id = g.portal_contact_id
      AND c.status = 'active'
    JOIN app.workspaces AS w ON w.id = g.workspace_id AND w.archived_at IS NULL
    WHERE g.device_cookie_hash = p_device AND g.revoked_at IS NULL AND g.expires_at > clock_timestamp();
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- The open POST. A preview is consumed by one conditional update, so of two opens only one wins; a calendar is never
-- consumed and a later device replaces the earlier one. Unknown, revoked, expired and wrong-kind tokens answer one row.
-- A take that drained the link's allowance (`p_drained`) records the lock for a link that exists.
CREATE FUNCTION app.share_open(
  p_token bytea, p_kind text, p_new_device bytea, p_current bytea, p_request_id text, p_ip bytea, p_drained boolean)
RETURNS TABLE (outcome text, own_device boolean, expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  prior text := current_setting('app.job_purpose', true);
  opened record;
  seen record;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR app.job_purpose() IS DISTINCT FROM 'share_open' THEN
    RAISE EXCEPTION 'share: refused' USING ERRCODE = '42501';
  END IF;
  IF p_token IS NULL OR octet_length(p_token) <> 32 OR p_kind IS NULL OR p_kind NOT IN ('calendar', 'preview')
     OR p_new_device IS NULL OR octet_length(p_new_device) <> 32
     OR (p_current IS NOT NULL AND octet_length(p_current) <> 32) OR p_request_id IS NULL
     OR char_length(p_request_id) NOT BETWEEN 1 AND 128 OR p_ip IS NULL OR octet_length(p_ip) <> 32
     OR p_drained IS NULL THEN
    RAISE EXCEPTION 'share: invalid open' USING ERRCODE = '22023';
  END IF;
  UPDATE app.share_links AS l
    SET consumed_at = CASE WHEN l.kind = 'preview' THEN clock_timestamp() ELSE l.consumed_at END,
      device_cookie_hash = p_new_device, last_used_at = clock_timestamp()
    FROM app.workspaces AS w
    WHERE l.token_hash = p_token AND l.kind = p_kind AND l.revoked_at IS NULL AND l.expires_at > clock_timestamp()
      AND (l.kind = 'calendar' OR l.consumed_at IS NULL) AND w.id = l.workspace_id AND w.archived_at IS NULL
    RETURNING l.id, l.workspace_id AS ws, l.expires_at AS ex, w.organization_id AS org INTO opened;
  IF FOUND THEN
    PERFORM app.audit_append(opened.ws, opened.org, 'share', opened.id::text, 'share.opened', 'share_link',
      opened.id::text, p_request_id, p_ip, '{}');
    IF p_drained THEN
      PERFORM app.audit_append(opened.ws, opened.org, 'share', opened.id::text, 'share.link_locked', 'share_link',
        opened.id::text, p_request_id, p_ip, '{}');
    END IF;
    RETURN QUERY SELECT 'opened', false, opened.ex;
  ELSE
    SELECT l.id, l.workspace_id AS ws, l.kind AS k, l.revoked_at, l.expires_at AS ex, l.consumed_at,
        l.device_cookie_hash AS device, w.archived_at AS archived, w.organization_id AS org INTO seen
      FROM app.share_links AS l JOIN app.workspaces AS w ON w.id = l.workspace_id
      WHERE l.token_hash = p_token;
    IF FOUND AND p_drained THEN
      PERFORM app.audit_append(seen.ws, seen.org, 'share', seen.id::text, 'share.link_locked', 'share_link',
        seen.id::text, p_request_id, p_ip, '{}');
    END IF;
    IF NOT FOUND OR seen.k <> p_kind OR seen.revoked_at IS NOT NULL OR seen.ex <= clock_timestamp() THEN
      RETURN QUERY SELECT 'dead', false, NULL::timestamptz;
    ELSIF seen.archived IS NOT NULL THEN
      RETURN QUERY SELECT 'unavailable', false, NULL::timestamptz;
    ELSIF p_kind = 'preview' AND seen.consumed_at IS NOT NULL THEN
      RETURN QUERY SELECT 'consumed', p_current IS NOT NULL AND p_current = seen.device, seen.ex;
    ELSE
      RETURN QUERY SELECT 'dead', false, NULL::timestamptz;
    END IF;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- The session lookup: the live link behind a device digest. Anything that is not live, or whose workspace is archived,
-- answers no row.
CREATE FUNCTION app.share_context(p_device bytea)
RETURNS TABLE (link_id uuid, workspace_id uuid, organization_id uuid, kind text, expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR app.job_purpose() IS DISTINCT FROM 'share_context' THEN
    RAISE EXCEPTION 'share: refused' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY SELECT l.id, l.workspace_id, w.organization_id, l.kind, l.expires_at
    FROM app.share_links AS l
    JOIN app.workspaces AS w ON w.id = l.workspace_id AND w.archived_at IS NULL
    WHERE l.device_cookie_hash = p_device AND l.revoked_at IS NULL AND l.expires_at > clock_timestamp();
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- The one entry of every share call: a share principal of the kind the call serves, in the workspace it holds, whose link
-- is live and whose workspace is not archived. It takes the link row FOR SHARE, so a revoke waits for the call and
-- the call never sees a half-ended link. Every refusal reads the same.
CREATE FUNCTION app.share_lock_link(p_ws uuid, p_kind text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  mine constant uuid := app.portal_grant_id();
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'portal' OR app.portal_link_kind() IS DISTINCT FROM p_kind
     OR mine IS NULL OR p_ws IS NULL OR NOT (p_ws = ANY (app.ws_ids())) THEN
    RAISE EXCEPTION 'share: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM app.share_links AS l JOIN app.workspaces AS w ON w.id = l.workspace_id AND w.archived_at IS NULL
    WHERE l.workspace_id = p_ws AND l.id = mine AND l.kind = p_kind AND l.revoked_at IS NULL
      AND l.expires_at > clock_timestamp() FOR SHARE OF l;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'share: refused' USING ERRCODE = '42501';
  END IF;
END
$$;

-- The calendar of a workspace in a window of at most 1000 items; the route bounds the window. Explicit columns only: local due time, zone,
-- the public status, an excerpt of the version that publishes (the target's frozen version) and the channel's display
-- name. An item whose state the map does not show is left out, and `ref` is a number of this answer, never an id.
CREATE FUNCTION app.share_calendar_range(p_ws uuid, p_from timestamptz, p_to timestamptz)
RETURNS TABLE (
  ref integer, local_due text, due_tz text, status text, excerpt text, channel_name text, truncated boolean)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'share_session', true);
  PERFORM app.share_lock_link(p_ws, 'calendar');
  IF p_from IS NULL OR p_to IS NULL OR p_to <= p_from OR p_to > p_from + interval '62 days' THEN
    RAISE EXCEPTION 'share: invalid range' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
    SELECT y.n, y.local, y.tz, y.stat, y.snippet, y.chan, y.total > 1000
      FROM (SELECT (row_number() OVER (ORDER BY x.due, x.vid))::integer AS n, count(*) OVER () AS total,
          x.local, x.tz, x.stat, x.snippet, x.chan
      FROM (SELECT s.id AS vid, s.due_at AS due, to_char(s.local_due, 'YYYY-MM-DD"T"HH24:MI') AS local,
          s.due_tz AS tz,
          CASE WHEN coalesce(f.state, s.schedule_state) IN ('scheduled', 'held', 'in_progress', 'pending', 'claimed',
              'processing', 'dispatching', 'provider_accepted', 'retry_wait', 'paused', 'reconciling',
              'blocked_reconnect', 'unknown_external_state', 'needs_human', 'unverified') THEN 'scheduled'
            WHEN coalesce(f.state, s.schedule_state) IN ('published', 'settled') THEN 'published' END AS stat,
          (SELECT left(e ->> 'text', 140)
            FROM app.post_versions AS v,
              jsonb_array_elements(CASE WHEN jsonb_typeof(v.snapshot -> 'draft' -> 'variants') = 'array'
                THEN v.snapshot -> 'draft' -> 'variants' ELSE '[]'::jsonb END) AS e
            WHERE v.workspace_id = s.workspace_id AND v.id = s.frozen_version_id
              AND lower(e ->> 'channel_id') = s.channel_id::text AND e ->> 'locale' IS NOT DISTINCT FROM s.locale
            LIMIT 1) AS snippet,
          c.display_name AS chan
        FROM app.post_variants AS s
          JOIN app.posts AS p ON p.workspace_id = s.workspace_id AND p.id = s.post_id AND p.deleted_at IS NULL
          JOIN app.channels AS c ON c.workspace_id = s.workspace_id AND c.id = s.channel_id
          LEFT JOIN LATERAL (SELECT o.state FROM app.operations AS o
            WHERE o.workspace_id = s.workspace_id AND o.variant_id = s.id AND o.kind = 'publish'
              AND (o.state NOT IN ('published', 'failed', 'cancelled', 'missed', 'superseded_after_unknown_outcome')
                OR o.part_index = 0)
            ORDER BY (o.state NOT IN ('published', 'failed', 'cancelled', 'missed',
              'superseded_after_unknown_outcome')) DESC, o.created_at DESC, o.id DESC LIMIT 1) AS f ON true
        WHERE s.workspace_id = p_ws AND s.due_at >= p_from AND s.due_at < p_to) AS x
      WHERE x.stat IS NOT NULL) AS y
      WHERE y.n <= 1000
      ORDER BY y.n;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- The pinned post of a preview link as the page shows it: the frozen snapshot of the pinned version, the targets that
-- carry it and the channels by display name, so the caller builds the page from the same views as the review pages.
-- A deleted post kills the link.
CREATE FUNCTION app.share_preview(p_ws uuid)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  mine constant uuid := app.portal_grant_id();
  item record;
  link record;
  targets jsonb;
  channel_facts jsonb;
BEGIN
  PERFORM set_config('app.job_purpose', 'share_session', true);
  PERFORM app.share_lock_link(p_ws, 'preview');
  SELECT i.post_id, v.snapshot INTO item FROM app.share_link_items AS i
    JOIN app.posts AS p ON p.workspace_id = i.workspace_id AND p.id = i.post_id AND p.deleted_at IS NULL
    JOIN app.post_versions AS v ON v.workspace_id = i.workspace_id AND v.post_id = i.post_id AND v.id = i.version_id
    WHERE i.workspace_id = p_ws AND i.link_id = mine;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'share: refused' USING ERRCODE = '42501';
  END IF;
  SELECT l.comment_at, l.expires_at INTO link FROM app.share_links AS l WHERE l.workspace_id = p_ws AND l.id = mine;
  SELECT coalesce(jsonb_agg(jsonb_build_object('channel_id', c.id, 'locale', t.e ->> 'locale',
      'post_type', t.e ->> 'post_type', 'local_due', to_char(s.local_due, 'YYYY-MM-DD"T"HH24:MI:SS'),
      'due_tz', s.due_tz, 'due_at', s.due_at) ORDER BY t.pos), '[]'::jsonb) INTO targets
    FROM jsonb_array_elements(CASE WHEN jsonb_typeof(item.snapshot -> 'draft' -> 'variants') = 'array'
      THEN item.snapshot -> 'draft' -> 'variants' ELSE '[]'::jsonb END) WITH ORDINALITY AS t(e, pos)
      JOIN app.channels AS c ON c.workspace_id = p_ws AND c.id::text = lower(t.e ->> 'channel_id')
      LEFT JOIN app.post_variants AS s ON s.workspace_id = p_ws AND s.post_id = item.post_id AND s.channel_id = c.id
        AND s.locale IS NOT DISTINCT FROM (t.e ->> 'locale');
  SELECT coalesce(jsonb_object_agg(c.id::text, jsonb_build_object('display_name', c.display_name)), '{}'::jsonb)
    INTO channel_facts FROM app.channels AS c
    WHERE c.workspace_id = p_ws AND c.id IN (SELECT (t ->> 'channel_id')::uuid FROM jsonb_array_elements(targets) AS t);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN jsonb_build_object('snapshot', item.snapshot, 'targets', targets, 'channels', channel_facts,
    'can_comment', link.comment_at IS NULL, 'expires_at', link.expires_at);
END
$$;

-- One comment per link, on the whole post. A single conditional update takes the one slot, so of two comments only one
-- lands, and a revoke that came first leaves nothing written.
CREATE FUNCTION app.share_preview_comment(p_ws uuid, p_body text, p_request_id text, p_ip bytea)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  mine constant uuid := app.portal_grant_id();
  made constant uuid := uuidv7();
  note constant text := nullif(btrim(p_body), '');
  item record;
  org uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'share_session', true);
  IF app.principal_kind() IS DISTINCT FROM 'portal' OR app.portal_link_kind() IS DISTINCT FROM 'preview'
     OR mine IS NULL OR p_ws IS NULL OR NOT (p_ws = ANY (app.ws_ids())) THEN
    RAISE EXCEPTION 'share: refused' USING ERRCODE = '42501';
  END IF;
  IF note IS NULL OR char_length(note) > 2000 OR p_ip IS NULL OR octet_length(p_ip) <> 32 OR p_request_id IS NULL
     OR char_length(p_request_id) NOT BETWEEN 1 AND 128 THEN
    RAISE EXCEPTION 'share: invalid comment' USING ERRCODE = '22023';
  END IF;
  UPDATE app.share_links AS l SET comment_at = clock_timestamp()
    FROM app.workspaces AS w
    WHERE l.workspace_id = p_ws AND l.id = mine AND l.kind = 'preview' AND l.revoked_at IS NULL
      AND l.expires_at > clock_timestamp() AND l.comment_at IS NULL AND w.id = l.workspace_id
      AND w.archived_at IS NULL
    RETURNING w.organization_id INTO org;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'share: refused' USING ERRCODE = '42501';
  END IF;
  SELECT i.post_id, i.version_id INTO item FROM app.share_link_items AS i
    JOIN app.posts AS p ON p.workspace_id = i.workspace_id AND p.id = i.post_id AND p.deleted_at IS NULL
    WHERE i.workspace_id = p_ws AND i.link_id = mine;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'share: refused' USING ERRCODE = '42501';
  END IF;
  INSERT INTO app.content_comments (id, workspace_id, post_id, version_id, visibility, author_kind, author_id, body)
    VALUES (made, p_ws, item.post_id, item.version_id, 'team', 'share', mine, note);
  PERFORM app.audit_append(p_ws, org, 'share', mine::text, 'share.commented', 'share_link', mine::text, p_request_id,
    p_ip, '{}');
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN made;
END
$$;

-- A thumbnail or a stripped copy of a medium the pinned version uses, and nothing else; every other id, profile or
-- state is the same refusal.
CREATE FUNCTION app.share_media(p_ws uuid, p_media uuid, p_profile text)
RETURNS TABLE (object_key text, mime text, byte_size bigint, sha256 text)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  prior text := current_setting('app.job_purpose', true);
  mine constant uuid := app.portal_grant_id();
BEGIN
  PERFORM set_config('app.job_purpose', 'share_session', true);
  PERFORM app.share_lock_link(p_ws, 'preview');
  IF p_media IS NULL OR p_profile IS NULL THEN
    RAISE EXCEPTION 'share: invalid media' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
    SELECT d.object_key, a.mime, d.byte_size, encode(d.sha256, 'hex')
      FROM app.media_derivatives AS d
      JOIN app.media_assets AS a ON a.workspace_id = d.workspace_id AND a.id = d.media_id AND a.state = 'ready'
      WHERE d.workspace_id = p_ws AND d.media_id = p_media AND d.profile = p_profile
        AND p_profile IN ('thumb', 'stripped') AND d.state = 'ready'
        AND EXISTS (SELECT 1 FROM app.share_link_items AS i
          JOIN app.posts AS p ON p.workspace_id = i.workspace_id AND p.id = i.post_id AND p.deleted_at IS NULL
          JOIN app.post_versions AS f ON f.workspace_id = i.workspace_id AND f.post_id = i.post_id
            AND f.id = i.version_id
          WHERE i.workspace_id = p_ws AND i.link_id = mine
            AND jsonb_path_exists(f.snapshot, '$.draft.variants[*].media[*] ? (@.media_id == $m)',
              jsonb_build_object('m', p_media::text)));
  IF NOT FOUND THEN
    RAISE EXCEPTION 'share: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- A link for an Admin or Owner. A preview pins the post's current version, as it is now; the token digest
-- is the caller's, never stored in clear. At most 200 live links a workspace.
CREATE FUNCTION app.create_share_link(p_ws uuid, p_kind text, p_post uuid, p_expires timestamptz, p_token_hash bytea)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  made constant uuid := uuidv7();
  stamp constant timestamptz := clock_timestamp();
  pinned uuid;
  violated text;
BEGIN
  PERFORM set_config('app.job_purpose', 'share_admin', true);
  IF p_ws IS NULL OR p_kind IS NULL OR p_expires IS NULL OR p_token_hash IS NULL
     OR octet_length(p_token_hash) <> 32 OR p_kind NOT IN ('calendar', 'preview')
     OR (p_kind = 'calendar') <> (p_post IS NULL) OR p_expires <= stamp OR p_expires > stamp + interval '90 days' THEN
    RAISE EXCEPTION 'share: invalid link' USING ERRCODE = '22023';
  END IF;
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL OR NOT (p_ws = ANY (app.ws_ids()))
     OR app.tenancy_rank(p_ws, caller) < app.role_weight('admin') THEN
    RAISE EXCEPTION 'share: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM app.workspaces AS w WHERE w.id = p_ws AND w.archived_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'share: refused' USING ERRCODE = '42501';
  END IF;
  IF p_kind = 'preview' THEN
    SELECT p.current_version_id INTO pinned
      FROM app.posts AS p WHERE p.workspace_id = p_ws AND p.id = p_post AND p.deleted_at IS NULL;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'share: refused' USING ERRCODE = '42501';
    ELSIF pinned IS NULL THEN
      RAISE EXCEPTION 'share: invalid link' USING ERRCODE = '22023';
    END IF;
  END IF;
  IF (SELECT count(*) FROM app.share_links AS l
      WHERE l.workspace_id = p_ws AND l.revoked_at IS NULL AND l.expires_at > stamp) >= 200 THEN
    RAISE EXCEPTION 'share: too many links' USING ERRCODE = '53400';
  END IF;
  BEGIN
    INSERT INTO app.share_links (id, workspace_id, kind, token_hash, expires_at, created_by)
      VALUES (made, p_ws, p_kind, p_token_hash, p_expires, caller);
  EXCEPTION WHEN unique_violation THEN
    GET STACKED DIAGNOSTICS violated = CONSTRAINT_NAME;
    IF violated IS DISTINCT FROM 'share_links_token_key' THEN
      RAISE;
    END IF;
    RAISE EXCEPTION 'share: token_reused' USING ERRCODE = 'SH409';
  END;
  IF p_kind = 'preview' THEN
    INSERT INTO app.share_link_items (workspace_id, link_id, post_id, version_id) VALUES (p_ws, made, p_post, pinned);
  END IF;
  PERFORM app.audit_insert('share.created', 'share_link', made::text, NULL, NULL,
    jsonb_build_object('kind', p_kind, 'expires_at', p_expires));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN made;
END
$$;

-- Ends a link. Ending a link that has ended already changes nothing and audits nothing.
CREATE FUNCTION app.revoke_share_link(p_ws uuid, p_link uuid)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  ended timestamptz;
  found_kind text;
BEGIN
  PERFORM set_config('app.job_purpose', 'share_admin', true);
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL OR p_ws IS NULL OR p_link IS NULL
     OR NOT (p_ws = ANY (app.ws_ids())) OR app.tenancy_rank(p_ws, caller) < app.role_weight('admin') THEN
    RAISE EXCEPTION 'share: refused' USING ERRCODE = '42501';
  END IF;
  SELECT l.revoked_at, l.kind INTO ended, found_kind FROM app.share_links AS l
    WHERE l.workspace_id = p_ws AND l.id = p_link FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'share: refused' USING ERRCODE = '42501';
  END IF;
  IF ended IS NULL THEN
    UPDATE app.share_links AS l SET revoked_at = clock_timestamp() WHERE l.workspace_id = p_ws AND l.id = p_link;
    PERFORM app.audit_insert('share.revoked', 'share_link', p_link::text, NULL, NULL,
      jsonb_build_object('kind', found_kind));
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- The limits of the share pages: an open is 10 in 15 minutes for an address and 5 an hour for a link, a comment 30 an
-- hour for an address and for a link.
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
    ('shortener_test', 10, 300),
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
    ('share_comment', 30, 3600)
  ) AS l (name, capacity, refill_seconds) WHERE l.name = scope
$$;

REVOKE ALL ON FUNCTION app.share_open(bytea, text, bytea, bytea, text, bytea, boolean), app.share_context(bytea),
  app.share_lock_link(uuid, text), app.share_calendar_range(uuid, timestamptz, timestamptz),
  app.share_preview(uuid), app.share_preview_comment(uuid, text, text, bytea), app.share_media(uuid, uuid, text),
  app.create_share_link(uuid, text, uuid, timestamptz, bytea), app.revoke_share_link(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.share_open(bytea, text, bytea, bytea, text, bytea, boolean), app.share_context(bytea),
  app.share_calendar_range(uuid, timestamptz, timestamptz), app.share_preview(uuid),
  app.share_preview_comment(uuid, text, text, bytea), app.share_media(uuid, uuid, text),
  app.create_share_link(uuid, text, uuid, timestamptz, bytea), app.revoke_share_link(uuid, uuid) TO shoutory_app;
RESET ROLE;

-- The scope check is last, so its lock on the throttle table is held only until the commit.
-- shoutory:accepted-lock the throttle table is small and its rows expire
ALTER TABLE app.rate_buckets DROP CONSTRAINT rate_buckets_scope_check;
-- shoutory:accepted-lock same small table, same transaction
ALTER TABLE app.rate_buckets ADD CONSTRAINT rate_buckets_scope_check CHECK (scope IN (
  'login_account', 'login_ip', 'verification_resend', 'invite', 'invite_accept', 'unsubscribe',
  'two_factor', 'password_reset', 'totp_code', 'link_confirm', 'tenant_create', 'connect_start', 'connect_callback',
  'post_autosave', 'account', 'chat', 'webhook', 'instance', 'app', 'api_principal', 'mention_lookup',
  'shortener_test', 'magic_link_send_email', 'magic_link_send_ip', 'magic_link_guess_ip',
  'portal_ip', 'portal_link', 'portal_new_link', 'portal_lock_notice', 'portal_mail',
  'portal_read', 'portal_decide', 'portal_comment', 'share_ip', 'share_link', 'share_comment')) NOT VALID;
