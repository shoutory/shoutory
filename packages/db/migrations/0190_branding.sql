-- White-label branding: the logo, colours, product name and sender an organization shows its clients, and a workspace's
-- own logo and colours over them. Every write is a definer that checks who is calling; a logo is a reference to a
-- medium that the media cleanup must treat as in use.

-- Names and sender names travel in a mail header and on a client page: no control character, quote, line or paragraph
-- separator, zero-width mark or bidirectional control. The address is the plain dotted form with the characters an
-- address may use unquoted.
CREATE TABLE app.organization_branding (
  organization_id uuid PRIMARY KEY REFERENCES app.organizations (id) ON DELETE CASCADE,
  product_name text CHECK (char_length(btrim(product_name)) BETWEEN 1 AND 60
    AND product_name !~ '[[:cntrl:]"\x200b-\x200f\x2028-\x202e\x2066-\x2069\xfeff]'),
  primary_light text CHECK (primary_light ~ '^#[0-9a-f]{6}$'),
  on_primary_light text CHECK (on_primary_light ~ '^#[0-9a-f]{6}$'),
  primary_dark text CHECK (primary_dark ~ '^#[0-9a-f]{6}$'),
  on_primary_dark text CHECK (on_primary_dark ~ '^#[0-9a-f]{6}$'),
  logo_workspace_id uuid,
  logo_media_id uuid,
  sender_address text CHECK (char_length(sender_address) <= 254
    AND sender_address ~ '^[A-Za-z0-9.!#$%&''*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$'),
  sender_name text CHECK (char_length(btrim(sender_name)) BETWEEN 1 AND 78
    AND sender_name !~ '[[:cntrl:]"\x200b-\x200f\x2028-\x202e\x2066-\x2069\xfeff]'),
  sender_verified_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT organization_branding_logo_whole CHECK ((logo_workspace_id IS NULL) = (logo_media_id IS NULL)),
  CONSTRAINT organization_branding_verified_needs_address CHECK (
    sender_verified_at IS NULL OR sender_address IS NOT NULL),
  CONSTRAINT organization_branding_logo_fkey FOREIGN KEY (logo_workspace_id, logo_media_id)
    REFERENCES app.media_assets (workspace_id, id) ON DELETE SET NULL
);
-- shoutory:accepted-lock new empty table in this file
CREATE INDEX organization_branding_logo_idx ON app.organization_branding (logo_workspace_id, logo_media_id)
  WHERE logo_media_id IS NOT NULL;
SELECT app.apply_rls_template('app.organization_branding'::regclass, 'O', 'organization_id');

CREATE TABLE app.workspace_branding (
  workspace_id uuid PRIMARY KEY REFERENCES app.workspaces (id) ON DELETE CASCADE,
  logo_media_id uuid,
  primary_light text CHECK (primary_light ~ '^#[0-9a-f]{6}$'),
  on_primary_light text CHECK (on_primary_light ~ '^#[0-9a-f]{6}$'),
  primary_dark text CHECK (primary_dark ~ '^#[0-9a-f]{6}$'),
  on_primary_dark text CHECK (on_primary_dark ~ '^#[0-9a-f]{6}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT workspace_branding_logo_fkey FOREIGN KEY (workspace_id, logo_media_id)
    REFERENCES app.media_assets (workspace_id, id) ON DELETE SET NULL (logo_media_id)
);
SELECT app.apply_rls_template('app.workspace_branding'::regclass, 'W');

GRANT SELECT ON app.organization_branding, app.workspace_branding TO shoutory_app;
GRANT SELECT, INSERT, UPDATE ON app.organization_branding, app.workspace_branding TO shoutory_definer;

-- The scope of the sender check joins the closed list of throttle scopes. Constraints are added NOT VALID and
-- validated in 0191.
-- shoutory:accepted-lock the throttle table is small and its rows expire; the lock is held for this migration only
ALTER TABLE app.rate_buckets DROP CONSTRAINT rate_buckets_scope_check;
-- shoutory:accepted-lock same small table, same transaction
ALTER TABLE app.rate_buckets ADD CONSTRAINT rate_buckets_scope_check CHECK (scope IN (
  'login_account', 'login_ip', 'verification_resend', 'invite', 'invite_accept', 'unsubscribe',
  'two_factor', 'password_reset', 'totp_code', 'link_confirm', 'tenant_create', 'connect_start', 'connect_callback',
  'post_autosave', 'account', 'chat', 'webhook', 'instance', 'app', 'api_principal', 'mention_lookup',
  'shortener_test', 'magic_link_send_email', 'magic_link_send_ip', 'magic_link_guess_ip',
  'portal_ip', 'portal_link', 'portal_new_link', 'portal_lock_notice', 'portal_mail',
  'portal_read', 'portal_decide', 'portal_comment', 'share_ip', 'share_link', 'share_comment',
  'connect_link_ip', 'connect_link', 'connect_link_callback', 'target_test_message',
  'sso_discover_ip', 'sso_start_ip', 'branding_check')) NOT VALID;

-- The code list and the built-in Owner and Admin arrays. The roles guard refuses a write of a built-in role, so it is
-- switched off for this statement alone.
CREATE POLICY permission_codes_branding_seed ON app.permission_codes FOR INSERT TO shoutory_owner WITH CHECK (true);
INSERT INTO app.permission_codes (code, tier, owner_only) VALUES ('branding.manage', 1, false);
DROP POLICY permission_codes_branding_seed ON app.permission_codes;
CREATE POLICY roles_builtin_permission_backfill ON app.roles FOR ALL TO CURRENT_USER
  USING (workspace_id IS NULL) WITH CHECK (workspace_id IS NULL);
ALTER TABLE app.roles DISABLE TRIGGER roles_guard;
DO $$
DECLARE
  changed integer;
BEGIN
  UPDATE app.roles SET permissions = array_append(permissions, 'branding.manage')
    WHERE workspace_id IS NULL AND key IN ('owner', 'admin') AND NOT ('branding.manage' = ANY (permissions));
  GET DIAGNOSTICS changed = ROW_COUNT;
  IF changed <> 2 THEN
    RAISE EXCEPTION 'expected to grant branding.manage to the built-in Owner and Admin, changed %', changed;
  END IF;
END
$$;
ALTER TABLE app.roles ENABLE TRIGGER roles_guard;
DROP POLICY roles_builtin_permission_backfill ON app.roles;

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
    ('share_comment', 30, 3600),
    ('connect_link_ip', 30, 3600),
    ('connect_link', 10, 3600),
    ('connect_link_callback', 20, 600),
    ('target_test_message', 10, 300),
    ('sso_discover_ip', 60, 900),
    ('sso_start_ip', 30, 900),
    ('branding_check', 10, 600)
  ) AS l (name, capacity, refill_seconds) WHERE l.name = scope
$$;
REVOKE ALL ON FUNCTION app.bucket_limits(text) FROM PUBLIC;

-- A logo is in use for as long as a branding row names it: it is neither collected nor deleted.
CREATE OR REPLACE FUNCTION app.media_unused(workspaces uuid[], only_asset uuid)
RETURNS TABLE (workspace_id uuid, asset_id uuid, object_key text, state text, created_at timestamptz,
  deleted_at timestamptz, object_removed_at timestamptz, unreferenced_since timestamptz)
LANGUAGE sql STABLE
SET search_path = pg_catalog, pg_temp
AS $$
  WITH pinned AS (
    SELECT m.workspace_id, m.media_id FROM app.operation_media AS m
      JOIN app.operations AS o ON o.workspace_id = m.workspace_id AND o.id = m.operation_id
      WHERE (media_unused.workspaces IS NULL OR m.workspace_id = ANY (media_unused.workspaces))
        AND (media_unused.only_asset IS NULL OR m.media_id = media_unused.only_asset)
        AND (o.state NOT IN ('published', 'failed', 'cancelled', 'missed', 'superseded_after_unknown_outcome')
          OR (o.state = 'superseded_after_unknown_outcome'
            AND (o.unverified_until IS NULL OR o.unverified_until > clock_timestamp())))
  )
  SELECT a.workspace_id, a.id, a.object_key, a.state, a.created_at, a.deleted_at, a.object_removed_at,
      a.unreferenced_since
    FROM app.media_assets AS a
    WHERE (media_unused.workspaces IS NULL OR a.workspace_id = ANY (media_unused.workspaces))
      AND (media_unused.only_asset IS NULL OR a.id = media_unused.only_asset)
      AND NOT a.in_library
      AND NOT EXISTS (SELECT 1 FROM app.post_media AS pm WHERE pm.workspace_id = a.workspace_id AND pm.media_id = a.id)
      AND NOT EXISTS (SELECT 1 FROM pinned AS p WHERE p.workspace_id = a.workspace_id AND p.media_id = a.id)
      AND NOT EXISTS (SELECT 1 FROM app.workspaces AS w WHERE w.id = a.workspace_id AND w.avatar = a.id)
      AND NOT EXISTS (SELECT 1 FROM app.organization_branding AS ob
        WHERE ob.logo_workspace_id = a.workspace_id AND ob.logo_media_id = a.id)
      AND NOT EXISTS (SELECT 1 FROM app.workspace_branding AS wb
        WHERE wb.workspace_id = a.workspace_id AND wb.logo_media_id = a.id)
$$;

-- An Owner or Admin of the organization passes: a stranger is refused (42501), a plainer member is too low (SH403).
-- The organization row is locked, the first lock every writer of the organization's settings takes.
CREATE FUNCTION app.branding_org_guard(fname text, org uuid)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  caller constant uuid := app.principal_id();
  mine text;
BEGIN
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION '%: refused', fname USING ERRCODE = '42501';
  END IF;
  SELECT m.org_role INTO mine FROM app.organization_members AS m
    WHERE m.organization_id = org AND m.user_id = caller;
  IF mine IS NULL THEN RAISE EXCEPTION '%: refused', fname USING ERRCODE = '42501'; END IF;
  IF mine NOT IN ('owner', 'admin') THEN RAISE EXCEPTION '%: rank too low', fname USING ERRCODE = 'SH403'; END IF;
  PERFORM 1 FROM app.organizations AS o WHERE o.id = org FOR NO KEY UPDATE;
END
$$;

-- Locks the medium against a delete until the caller commits and refuses one that is not a ready PNG or JPEG of at most
-- 256 KiB and 1024 pixels a side, and whose metadata-stripped copy is ready and within the same size: clients are only
-- ever shown that copy. A medium that does not exist is refused the same way.
CREATE FUNCTION app.branding_logo_lock(fname text, ws uuid, media uuid)
RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  asset record;
BEGIN
  SELECT m.state, m.mime, m.byte_size, m.width, m.height,
      (SELECT d.byte_size FROM app.media_derivatives AS d
        WHERE d.workspace_id = m.workspace_id AND d.media_id = m.id AND d.profile = 'stripped'
          AND d.state = 'ready') AS copy_size
    INTO asset FROM app.media_assets AS m
    WHERE m.workspace_id = ws AND m.id = media FOR SHARE;
  IF NOT FOUND OR asset.state <> 'ready' OR asset.mime IS NULL OR asset.mime NOT IN ('image/png', 'image/jpeg')
     OR asset.byte_size IS NULL OR asset.byte_size > 262144
     OR asset.copy_size IS NULL OR asset.copy_size > 262144
     OR asset.width IS NULL OR asset.width > 1024 OR asset.height IS NULL OR asset.height > 1024 THEN
    RAISE EXCEPTION '%: the logo must be a ready PNG or JPEG of at most 256 KiB and 1024 pixels a side', fname
      USING ERRCODE = '22023';
  END IF;
END
$$;

-- Saves the organization's branding as one row. A null value clears it. The sender stays verified only while its
-- address is the one that was verified.
CREATE FUNCTION app.organization_branding_save(
  organization_id uuid, product_name text, primary_light text, on_primary_light text, primary_dark text,
  on_primary_dark text, logo_workspace_id uuid, logo_media_id uuid, sender_address text, sender_name text,
  request_id text, ip_hmac bytea)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  org constant uuid := organization_branding_save.organization_id;
  logo_ws constant uuid := organization_branding_save.logo_workspace_id;
  logo constant uuid := organization_branding_save.logo_media_id;
BEGIN
  PERFORM set_config('app.job_purpose', 'organization_branding_save', true);
  PERFORM app.branding_org_guard('organization_branding_save', org);
  IF (logo_ws IS NULL) <> (logo IS NULL) THEN
    RAISE EXCEPTION 'organization_branding_save: the logo names a workspace and a medium together'
      USING ERRCODE = '22023';
  END IF;
  IF logo IS NOT NULL THEN
    IF NOT EXISTS (SELECT 1 FROM app.workspaces AS w WHERE w.id = logo_ws AND w.organization_id = org) THEN
      RAISE EXCEPTION 'organization_branding_save: the logo is not a medium of this organization'
        USING ERRCODE = '22023';
    END IF;
    PERFORM app.branding_logo_lock('organization_branding_save', logo_ws, logo);
  END IF;
  INSERT INTO app.organization_branding AS b (organization_id, product_name, primary_light, on_primary_light,
      primary_dark, on_primary_dark, logo_workspace_id, logo_media_id, sender_address, sender_name)
    VALUES (org, organization_branding_save.product_name, organization_branding_save.primary_light,
      organization_branding_save.on_primary_light, organization_branding_save.primary_dark,
      organization_branding_save.on_primary_dark, logo_ws, logo, organization_branding_save.sender_address,
      organization_branding_save.sender_name)
    ON CONFLICT ON CONSTRAINT organization_branding_pkey DO UPDATE SET
      product_name = excluded.product_name, primary_light = excluded.primary_light,
      on_primary_light = excluded.on_primary_light, primary_dark = excluded.primary_dark,
      on_primary_dark = excluded.on_primary_dark, logo_workspace_id = excluded.logo_workspace_id,
      logo_media_id = excluded.logo_media_id, sender_address = excluded.sender_address,
      sender_name = excluded.sender_name,
      sender_verified_at = CASE WHEN excluded.sender_address IS NOT DISTINCT FROM b.sender_address
        THEN b.sender_verified_at END,
      updated_at = now();
  PERFORM app.audit_append(NULL, org, 'user', caller::text, 'branding.organization_saved', 'organization',
    org::text, organization_branding_save.request_id, organization_branding_save.ip_hmac, '{}');
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- Saves a workspace's own logo and colours over the organization's. A caller needs the branding code in the workspace.
CREATE FUNCTION app.workspace_branding_save(
  workspace_id uuid, primary_light text, on_primary_light text, primary_dark text, on_primary_dark text,
  logo_media_id uuid, request_id text, ip_hmac bytea)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  ws constant uuid := workspace_branding_save.workspace_id;
  logo constant uuid := workspace_branding_save.logo_media_id;
  org uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'workspace_branding_save', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'workspace_branding_save: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM app.permission_enter('workspace_branding_save', ws, caller, 'branding.manage');
  IF logo IS NOT NULL THEN
    PERFORM app.branding_logo_lock('workspace_branding_save', ws, logo);
  END IF;
  INSERT INTO app.workspace_branding (workspace_id, primary_light, on_primary_light, primary_dark, on_primary_dark,
      logo_media_id)
    VALUES (ws, workspace_branding_save.primary_light, workspace_branding_save.on_primary_light,
      workspace_branding_save.primary_dark, workspace_branding_save.on_primary_dark, logo)
    ON CONFLICT ON CONSTRAINT workspace_branding_pkey DO UPDATE SET
      primary_light = excluded.primary_light, on_primary_light = excluded.on_primary_light,
      primary_dark = excluded.primary_dark, on_primary_dark = excluded.on_primary_dark,
      logo_media_id = excluded.logo_media_id, updated_at = now();
  SELECT w.organization_id INTO org FROM app.workspaces AS w WHERE w.id = ws;
  PERFORM app.audit_append(ws, org, 'user', caller::text, 'branding.workspace_saved', 'workspace', ws::text,
    workspace_branding_save.request_id, workspace_branding_save.ip_hmac, '{}');
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- What a client page shows: the workspace's colours and logo over the organization's, the organization's name. A set of
-- colours is the workspace's only when all four are set. Helpers: they run with the purpose of the definer that calls
-- them.
CREATE FUNCTION app.branding_resolved(p_ws uuid)
RETURNS TABLE (product_name text, primary_light text, on_primary_light text, primary_dark text,
  on_primary_dark text, logo_workspace_id uuid, logo_media_id uuid)
LANGUAGE sql STABLE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT o.product_name,
      CASE WHEN s.own THEN w.primary_light ELSE o.primary_light END,
      CASE WHEN s.own THEN w.on_primary_light ELSE o.on_primary_light END,
      CASE WHEN s.own THEN w.primary_dark ELSE o.primary_dark END,
      CASE WHEN s.own THEN w.on_primary_dark ELSE o.on_primary_dark END,
      CASE WHEN w.logo_media_id IS NOT NULL THEN w.workspace_id ELSE o.logo_workspace_id END,
      coalesce(w.logo_media_id, o.logo_media_id)
    FROM app.workspaces AS ws
    LEFT JOIN app.organization_branding AS o ON o.organization_id = ws.organization_id
    LEFT JOIN app.workspace_branding AS w ON w.workspace_id = ws.id
    CROSS JOIN LATERAL (SELECT w.primary_light IS NOT NULL AND w.on_primary_light IS NOT NULL
      AND w.primary_dark IS NOT NULL AND w.on_primary_dark IS NOT NULL AS own) AS s
    WHERE ws.id = p_ws
$$;

CREATE FUNCTION app.branding_view(p_ws uuid)
RETURNS jsonb
LANGUAGE sql STABLE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT jsonb_build_object('product_name', r.product_name,
      'colours', CASE WHEN r.primary_light IS NOT NULL AND r.on_primary_light IS NOT NULL
          AND r.primary_dark IS NOT NULL AND r.on_primary_dark IS NOT NULL
        THEN jsonb_build_object(
          'light', jsonb_build_object('primary', r.primary_light, 'on_primary', r.on_primary_light),
          'dark', jsonb_build_object('primary', r.primary_dark, 'on_primary', r.on_primary_dark)) END,
      'has_logo', r.logo_media_id IS NOT NULL)
    FROM app.branding_resolved(p_ws) AS r
$$;

-- The portal shell answers the branding with the contact's name, the workspace's name, the language and the end of the
-- link; nothing in it can change what the portal says about the link.
CREATE OR REPLACE FUNCTION app.portal_shell(p_ws uuid)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  mine constant uuid := app.portal_grant_id();
  contact uuid;
  shown jsonb;
BEGIN
  PERFORM set_config('app.job_purpose', 'portal_session', true);
  contact := app.portal_lock_grant(p_ws);
  SELECT jsonb_build_object('contact_name', coalesce(c.display_name, ''), 'workspace_name', w.name,
      'locale', CASE WHEN c.locale IN ('en', 'ar') THEN c.locale ELSE w.portal_default_locale END,
      'expires_at', g.expires_at, 'branding', app.branding_view(p_ws))
    INTO shown FROM app.portal_grants AS g
    JOIN app.portal_contacts AS c ON c.workspace_id = g.workspace_id AND c.id = g.portal_contact_id
    JOIN app.workspaces AS w ON w.id = g.workspace_id
    WHERE g.workspace_id = p_ws AND g.id = mine AND c.id = contact;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN shown;
END
$$;

CREATE FUNCTION app.share_branding(p_ws uuid, p_kind text)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  shown jsonb;
BEGIN
  -- The link is locked under the purpose of its own kind; the connect kind is the one that checks the member who made it.
  PERFORM set_config('app.job_purpose', CASE WHEN p_kind = 'connect' THEN 'connect_link' ELSE 'share_session' END,
    true);
  PERFORM app.share_lock_link(p_ws, p_kind);
  PERFORM set_config('app.job_purpose', 'share_branding', true);
  shown := app.branding_view(p_ws);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN shown;
END
$$;

-- The stored logo a client's session may be shown: the original of the resolved logo, which only a ready PNG or JPEG of
-- the limits can be. A session with no logo gets the same refusal as any other.
CREATE FUNCTION app.portal_branding_logo(p_ws uuid)
RETURNS TABLE (object_key text, mime text, byte_size bigint, sha256 text)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'portal_session', true);
  PERFORM app.portal_lock_grant(p_ws);
  RETURN QUERY
    SELECT d.object_key, a.mime, d.byte_size, encode(d.sha256, 'hex')
      FROM app.branding_resolved(p_ws) AS r
      JOIN app.media_assets AS a ON a.workspace_id = r.logo_workspace_id AND a.id = r.logo_media_id
        AND a.state = 'ready'
      JOIN app.media_derivatives AS d ON d.workspace_id = a.workspace_id AND d.media_id = a.id
        AND d.profile = 'stripped' AND d.state = 'ready';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'portal: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

CREATE FUNCTION app.share_branding_logo(p_ws uuid, p_kind text)
RETURNS TABLE (object_key text, mime text, byte_size bigint, sha256 text)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', CASE WHEN p_kind = 'connect' THEN 'connect_link' ELSE 'share_session' END,
    true);
  PERFORM app.share_lock_link(p_ws, p_kind);
  PERFORM set_config('app.job_purpose', 'share_branding', true);
  RETURN QUERY
    SELECT d.object_key, a.mime, d.byte_size, encode(d.sha256, 'hex')
      FROM app.branding_resolved(p_ws) AS r
      JOIN app.media_assets AS a ON a.workspace_id = r.logo_workspace_id AND a.id = r.logo_media_id
        AND a.state = 'ready'
      JOIN app.media_derivatives AS d ON d.workspace_id = a.workspace_id AND d.media_id = a.id
        AND d.profile = 'stripped' AND d.state = 'ready';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'share: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

REVOKE ALL ON FUNCTION app.branding_resolved(uuid), app.branding_view(uuid), app.share_branding(uuid, text),
  app.portal_branding_logo(uuid), app.share_branding_logo(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.share_branding(uuid, text), app.portal_branding_logo(uuid),
  app.share_branding_logo(uuid, text) TO shoutory_app;

-- The address a sender check looks up. An organization with none is refused.
CREATE FUNCTION app.organization_sender_open(organization_id uuid)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  held text;
BEGIN
  PERFORM set_config('app.job_purpose', 'organization_sender_open', true);
  PERFORM app.branding_org_guard('organization_sender_open', organization_sender_open.organization_id);
  SELECT b.sender_address INTO held FROM app.organization_branding AS b
    WHERE b.organization_id = organization_sender_open.organization_id;
  IF held IS NULL THEN
    RAISE EXCEPTION 'organization_sender_open: the organization has no sender address' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN held;
END
$$;

-- Records the answer of a check made for one address. A sender that was changed meanwhile keeps the state it has: the
-- answer was for the old address.
CREATE FUNCTION app.organization_sender_mark(organization_id uuid, address text, verified boolean,
  request_id text, ip_hmac bytea)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  changed integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'organization_sender_mark', true);
  PERFORM app.branding_org_guard('organization_sender_mark', organization_sender_mark.organization_id);
  UPDATE app.organization_branding AS b
    SET sender_verified_at = CASE WHEN organization_sender_mark.verified THEN clock_timestamp() END
    WHERE b.organization_id = organization_sender_mark.organization_id
      AND b.sender_address = organization_sender_mark.address;
  GET DIAGNOSTICS changed = ROW_COUNT;
  IF changed = 1 THEN
    PERFORM app.audit_append(NULL, organization_sender_mark.organization_id, 'user', caller::text,
      'branding.sender_checked', 'organization', organization_sender_mark.organization_id::text,
      organization_sender_mark.request_id, organization_sender_mark.ip_hmac,
      jsonb_build_object('verified', organization_sender_mark.verified));
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- What the mail sender may use for a client mail of a workspace: the sender of its organization, and only while it is
-- verified (otherwise the columns are null and the instance's own sender is used), and the look the client sees: the
-- product name, the accent colour and the stored logo, resolved as a client page resolves them. A workspace with no
-- branding answers a row of nulls.
CREATE FUNCTION app.mail_branding(p_ws uuid)
RETURNS TABLE (sender_address text, sender_name text, product_name text, accent text, logo_key text, logo_mime text,
  logo_size bigint)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' THEN
    RAISE EXCEPTION 'mail_branding: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'mail_branding', true);
  RETURN QUERY
    SELECT CASE WHEN b.sender_verified_at IS NOT NULL THEN b.sender_address END,
        CASE WHEN b.sender_verified_at IS NOT NULL THEN b.sender_name END,
        r.product_name, r.primary_light, d.object_key, a.mime, d.byte_size
      FROM app.workspaces AS w
      LEFT JOIN app.organization_branding AS b ON b.organization_id = w.organization_id
      CROSS JOIN LATERAL app.branding_resolved(w.id) AS r
      LEFT JOIN app.media_assets AS a ON a.workspace_id = r.logo_workspace_id AND a.id = r.logo_media_id
        AND a.state = 'ready'
      LEFT JOIN app.media_derivatives AS d ON d.workspace_id = a.workspace_id AND d.media_id = a.id
        AND d.profile = 'stripped' AND d.state = 'ready'
      WHERE w.id = p_ws;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- The relay refused the branded sender: it is no longer verified, so the next mail starts from the default.
CREATE FUNCTION app.mail_sender_refused(p_ws uuid)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  org uuid;
  changed integer;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' THEN
    RAISE EXCEPTION 'mail_sender_refused: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'mail_sender_refused', true);
  SELECT w.organization_id INTO org FROM app.workspaces AS w WHERE w.id = p_ws;
  UPDATE app.organization_branding AS b SET sender_verified_at = NULL
    WHERE b.organization_id = org AND b.sender_verified_at IS NOT NULL;
  GET DIAGNOSTICS changed = ROW_COUNT;
  IF changed = 1 THEN
    PERFORM app.audit_append(NULL, org, 'job', 'mail_sender', 'branding.sender_checked', 'organization', org::text,
      NULL, NULL, jsonb_build_object('verified', false));
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

REVOKE ALL ON FUNCTION app.organization_sender_open(uuid), app.organization_sender_mark(uuid, text, boolean, text, bytea),
  app.mail_branding(uuid), app.mail_sender_refused(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.organization_sender_open(uuid),
  app.organization_sender_mark(uuid, text, boolean, text, bytea) TO shoutory_app;
GRANT EXECUTE ON FUNCTION app.mail_branding(uuid), app.mail_sender_refused(uuid) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.media_unused(uuid[], uuid), app.branding_org_guard(text, uuid),
  app.branding_logo_lock(text, uuid, uuid),
  app.organization_branding_save(uuid, text, text, text, text, text, uuid, uuid, text, text, text, bytea),
  app.workspace_branding_save(uuid, text, text, text, text, uuid, text, bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  app.organization_branding_save(uuid, text, text, text, text, text, uuid, uuid, text, text, text, bytea),
  app.workspace_branding_save(uuid, text, text, text, text, uuid, text, bytea) TO shoutory_app;

RESET ROLE;

-- The writers
CALL app.grant_purposes('organizations', 'SELECT', ARRAY['organization_branding_save']);
-- The row lock the organization guard takes needs the update policy too; without it the lock would find no row.
CALL app.grant_purposes('organizations', 'UPDATE', ARRAY['organization_branding_save']);
CALL app.grant_purposes('organization_members', 'SELECT', ARRAY['organization_branding_save',
  'workspace_branding_save']);
CALL app.grant_purposes('workspaces', 'SELECT', ARRAY['organization_branding_save', 'workspace_branding_save']);
CALL app.grant_purposes('workspaces', 'UPDATE', ARRAY['workspace_branding_save']);
CALL app.grant_purposes('workspace_members', 'SELECT', ARRAY['workspace_branding_save']);
CALL app.grant_purposes('roles', 'SELECT', ARRAY['workspace_branding_save']);
-- The medium is locked against a delete with a share lock, which needs an update policy to find the row; these
-- policies let the lock through and refuse every actual change (WITH CHECK false).
CALL app.grant_purposes('media_assets', 'SELECT', ARRAY['organization_branding_save', 'workspace_branding_save']);
CALL app.grant_purposes('media_derivatives', 'SELECT', ARRAY['organization_branding_save', 'workspace_branding_save']);
CREATE POLICY organization_branding_save_update ON app.media_assets FOR UPDATE TO shoutory_definer
  USING ((SELECT app.job_purpose()) = 'organization_branding_save') WITH CHECK (false);
CREATE POLICY workspace_branding_save_update ON app.media_assets FOR UPDATE TO shoutory_definer
  USING ((SELECT app.job_purpose()) = 'workspace_branding_save') WITH CHECK (false);
CALL app.grant_purposes('organization_branding', 'SELECT', ARRAY['organization_branding_save']);
CALL app.grant_purposes('organization_branding', 'INSERT', ARRAY['organization_branding_save']);
CALL app.grant_purposes('organization_branding', 'UPDATE', ARRAY['organization_branding_save']);
CALL app.grant_purposes('workspace_branding', 'SELECT', ARRAY['workspace_branding_save']);
CALL app.grant_purposes('workspace_branding', 'INSERT', ARRAY['workspace_branding_save']);
CALL app.grant_purposes('workspace_branding', 'UPDATE', ARRAY['workspace_branding_save']);

-- The sender check, and the mail sender's read of the verified sender.
CALL app.grant_purposes('organizations', 'SELECT', ARRAY['organization_sender_open', 'organization_sender_mark']);
CALL app.grant_purposes('organizations', 'UPDATE', ARRAY['organization_sender_open', 'organization_sender_mark']);
CALL app.grant_purposes('organization_members', 'SELECT', ARRAY['organization_sender_open',
  'organization_sender_mark']);
CALL app.grant_purposes('organization_branding', 'SELECT', ARRAY['organization_sender_open',
  'organization_sender_mark', 'mail_branding', 'mail_sender_refused']);
CALL app.grant_purposes('organization_branding', 'UPDATE', ARRAY['organization_sender_mark', 'mail_sender_refused']);
CALL app.grant_purposes('workspaces', 'SELECT', ARRAY['mail_branding', 'mail_sender_refused']);
CALL app.grant_purposes('workspace_branding', 'SELECT', ARRAY['mail_branding']);
CALL app.grant_purposes('media_assets', 'SELECT', ARRAY['mail_branding']);
CALL app.grant_purposes('media_derivatives', 'SELECT', ARRAY['mail_branding']);

-- The client pages read the resolved branding: the portal with the purpose of its session, a share page with a purpose
-- of its own once its link is locked, and the logo from the media row.
CALL app.grant_purposes('organization_branding', 'SELECT', ARRAY['portal_session', 'share_branding']);
CALL app.grant_purposes('workspace_branding', 'SELECT', ARRAY['portal_session', 'share_branding']);
CALL app.grant_purposes('workspaces', 'SELECT', ARRAY['share_branding']);
CALL app.grant_purposes('media_assets', 'SELECT', ARRAY['share_branding']);
CALL app.grant_purposes('media_derivatives', 'SELECT', ARRAY['share_branding']);

-- The media cleanup reads both tables through media_unused.
CALL app.grant_purposes('organization_branding', 'SELECT', ARRAY['media_mark_unreferenced', 'media_delete',
  'media_gc_take', 'media_gc_candidates']);
CALL app.grant_purposes('workspace_branding', 'SELECT', ARRAY['media_mark_unreferenced', 'media_delete',
  'media_gc_take', 'media_gc_candidates']);
