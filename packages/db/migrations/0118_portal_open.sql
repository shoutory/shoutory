-- Opening a review link: the first open POST consumes the token and binds a browser cookie, a lost cookie is replaced by
-- a neutral request for a new link, and an Admin adds the contacts a link can go to. The new function and the changed
-- ones run as the definer, so the runtime role never reads a token digest.

-- shoutory:accepted-lock a nullable column with no default is a catalog-only change
ALTER TABLE app.portal_grants ADD COLUMN token_consumed_at timestamptz;
GRANT SELECT (token_consumed_at) ON app.portal_grants TO shoutory_app;
GRANT UPDATE (token_consumed_at, device_cookie_hash) ON app.portal_grants TO shoutory_definer;
GRANT INSERT ON app.portal_contacts TO shoutory_definer;

CALL app.grant_purposes('portal_grants', 'SELECT', ARRAY['portal_open']);
CALL app.grant_purposes('portal_grants', 'UPDATE', ARRAY['portal_open']);
CALL app.grant_purposes('portal_contacts', 'SELECT', ARRAY['portal_open', 'portal_contact_add']);
CALL app.grant_purposes('workspaces', 'SELECT', ARRAY['portal_open', 'portal_contact_add']);
CALL app.grant_purposes('portal_contacts', 'INSERT', ARRAY['portal_contact_add']);
-- The caller's rank in the workspace is read from the membership tables.
CALL app.grant_purposes('workspace_members', 'SELECT', ARRAY['portal_contact_add']);
CALL app.grant_purposes('organization_members', 'SELECT', ARRAY['portal_contact_add']);
CALL app.grant_purposes('roles', 'SELECT', ARRAY['portal_contact_add']);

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
    ('portal_read', 120, 3600)
  ) AS l (name, capacity, refill_seconds) WHERE l.name = scope
$$;

-- A mail with no sealed link stores no generation, so the whole-or-nothing check of the link columns holds for it.
CREATE OR REPLACE FUNCTION app.email_outbox_enqueue(
  id uuid, workspace_id uuid, recipient text, template text, locale text, vars jsonb,
  link_ciphertext bytea, link_iv bytea, link_auth_tag bytea, link_wrap_iv bytea, link_wrap_tag bytea,
  link_wrapped_dek bytea, link_key_id text, link_format_version integer, link_digest text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'email_outbox_enqueue', true);
  INSERT INTO app.email_outbox (id, workspace_id, recipient, template, locale, vars, link_ciphertext, link_iv,
      link_auth_tag, link_wrap_iv, link_wrap_tag, link_wrapped_dek, link_key_id, link_format_version,
      link_generation, link_digest)
    VALUES (email_outbox_enqueue.id, email_outbox_enqueue.workspace_id, email_outbox_enqueue.recipient,
      email_outbox_enqueue.template, email_outbox_enqueue.locale, email_outbox_enqueue.vars,
      email_outbox_enqueue.link_ciphertext, email_outbox_enqueue.link_iv, email_outbox_enqueue.link_auth_tag,
      email_outbox_enqueue.link_wrap_iv, email_outbox_enqueue.link_wrap_tag, email_outbox_enqueue.link_wrapped_dek,
      email_outbox_enqueue.link_key_id, email_outbox_enqueue.link_format_version,
      CASE WHEN email_outbox_enqueue.link_ciphertext IS NULL THEN NULL ELSE 0 END,
      email_outbox_enqueue.link_digest);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- Ends the contact's live grants and makes one new grant, taking the policy row, the contact and then the grants, the
-- order every grant writer takes. With `p_replace` it acts only when that grant has expired or been opened, and answers
-- NULL, with nothing changed, otherwise; it answers NULL as well for a contact that is not active. Internal: the grant
-- definers call it.
CREATE FUNCTION app.portal_swap_grant(
  p_ws uuid, p_contact uuid, p_scope text, p_items jsonb, p_token_hash bytea, p_expires timestamptz,
  p_by uuid, p_replace uuid)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  made constant uuid := uuidv7();
  stamp constant timestamptz := clock_timestamp();
  asked integer;
  seen integer;
  violated text;
BEGIN
  PERFORM 1 FROM app.approval_policies AS x WHERE x.workspace_id = p_ws AND x.active FOR UPDATE;
  PERFORM 1 FROM app.portal_contacts AS c
    WHERE c.workspace_id = p_ws AND c.id = p_contact AND c.status = 'active' FOR UPDATE;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  IF p_scope = 'items' THEN
    WITH n AS (SELECT DISTINCT (e ->> 'post_id')::uuid AS pid, (e ->> 'version_id')::uuid AS vid
      FROM jsonb_array_elements(p_items) AS e)
    SELECT count(*), count(*) FILTER (WHERE EXISTS (SELECT 1 FROM app.post_versions AS v
        JOIN app.posts AS p ON p.workspace_id = v.workspace_id AND p.id = v.post_id AND p.deleted_at IS NULL
        WHERE v.workspace_id = p_ws AND v.post_id = n.pid AND v.id = n.vid)) INTO asked, seen FROM n;
    IF asked <> seen THEN
      RAISE EXCEPTION 'portal: refused' USING ERRCODE = '42501';
    END IF;
  END IF;
  PERFORM 1 FROM app.portal_grants AS g
    WHERE g.workspace_id = p_ws AND g.portal_contact_id = p_contact AND g.revoked_at IS NULL ORDER BY g.id FOR UPDATE;
  IF p_replace IS NOT NULL AND NOT EXISTS (SELECT 1 FROM app.portal_grants AS g
      WHERE g.workspace_id = p_ws AND g.id = p_replace AND g.revoked_at IS NULL
        AND (g.expires_at <= stamp OR g.token_consumed_at IS NOT NULL)) THEN
    RETURN NULL;
  END IF;
  UPDATE app.client_review_items AS i SET revoked_at = stamp
    WHERE i.workspace_id = p_ws AND i.revoked_at IS NULL
      AND i.grant_id IN (SELECT g.id FROM app.portal_grants AS g
        WHERE g.workspace_id = p_ws AND g.portal_contact_id = p_contact AND g.revoked_at IS NULL);
  UPDATE app.portal_grants AS g SET revoked_at = stamp
    WHERE g.workspace_id = p_ws AND g.portal_contact_id = p_contact AND g.revoked_at IS NULL;
  BEGIN
    INSERT INTO app.portal_grants (id, workspace_id, portal_contact_id, scope, expires_at, created_by, token_hash)
      VALUES (made, p_ws, p_contact, p_scope, p_expires, p_by, p_token_hash);
  EXCEPTION WHEN unique_violation THEN
    GET STACKED DIAGNOSTICS violated = CONSTRAINT_NAME;
    IF violated IS DISTINCT FROM 'portal_grants_token_key' THEN
      RAISE;
    END IF;
    RAISE EXCEPTION 'portal: token_reused' USING ERRCODE = 'SH409';
  END;
  IF p_scope = 'items' THEN
    INSERT INTO app.client_review_items (workspace_id, grant_id, post_id, version_id, expires_at)
      SELECT DISTINCT p_ws, made, (e ->> 'post_id')::uuid, (e ->> 'version_id')::uuid, p_expires
        FROM jsonb_array_elements(p_items) AS e;
  ELSE
    INSERT INTO app.client_review_items (workspace_id, grant_id, post_id, version_id, expires_at)
      SELECT r.workspace_id, made, r.post_id, r.version_id, p_expires FROM app.approval_requests AS r
        WHERE r.workspace_id = p_ws AND r.state = 'open'
          AND EXISTS (SELECT 1 FROM jsonb_array_elements(r.step_plan) AS e
            WHERE (e ->> 'step_no')::integer = r.current_step AND e ->> 'kind' = 'portal'
              AND e -> 'contacts' @> to_jsonb(p_contact::text))
      ON CONFLICT DO NOTHING;
  END IF;
  RETURN made;
END
$$;

CREATE OR REPLACE FUNCTION app.issue_portal_grant(
  p_ws uuid, p_contact uuid, p_scope text, p_items jsonb, p_token_hash bytea, p_expires timestamptz)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  stamp constant timestamptz := clock_timestamp();
  made uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'portal_grant_admin', true);
  IF p_ws IS NULL OR p_contact IS NULL OR p_scope IS NULL OR p_token_hash IS NULL OR p_expires IS NULL THEN
    RAISE EXCEPTION 'portal: invalid grant' USING ERRCODE = '22023';
  END IF;
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL OR NOT (p_ws = ANY (app.ws_ids()))
     OR app.tenancy_rank(p_ws, caller) < app.role_weight('admin') THEN
    RAISE EXCEPTION 'portal: refused' USING ERRCODE = '42501';
  END IF;
  IF p_scope NOT IN ('items', 'workspace_review_scope') OR p_expires <= stamp
     OR p_expires > stamp + interval '90 days'
     OR (p_scope = 'items' AND (jsonb_typeof(p_items) IS DISTINCT FROM 'array'
       OR jsonb_array_length(p_items) NOT BETWEEN 1 AND 100))
     OR (p_scope <> 'items' AND p_items IS NOT NULL) THEN
    RAISE EXCEPTION 'portal: invalid grant' USING ERRCODE = '22023';
  END IF;
  IF p_scope = 'items' AND EXISTS (SELECT 1 FROM jsonb_array_elements(p_items) AS e
      WHERE jsonb_typeof(e) IS DISTINCT FROM 'object'
        OR NOT coalesce(e ->> 'post_id' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$', false)
        OR NOT coalesce(e ->> 'version_id' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$', false))
  THEN
    RAISE EXCEPTION 'portal: invalid grant' USING ERRCODE = '22023';
  END IF;
  made := app.portal_swap_grant(p_ws, p_contact, p_scope, p_items, p_token_hash, p_expires, caller, NULL);
  IF made IS NULL THEN
    RAISE EXCEPTION 'portal: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM app.audit_insert('portal.grant_issued', 'portal_grant', made::text, NULL, NULL,
    jsonb_build_object('portal_contact_id', p_contact, 'scope', p_scope, 'expires_at', p_expires));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN made;
END
$$;

-- The open POST. One statement consumes the token, so of two opens only one wins; the rest read the grant to say why
-- they did not. Only a grant that was not revoked, of a known token, names its contact, for the lockout notice. When the
-- caller's take drained the link's allowance (`p_drained`), a known token that did not open also records the lock.
CREATE FUNCTION app.portal_open(
  p_token bytea, p_device bytea, p_current bytea, p_request_id text, p_ip bytea, p_drained boolean)
RETURNS TABLE (
  outcome text, own_device boolean, grant_id uuid, workspace_id uuid, organization_id uuid, scope text,
  expires_at timestamptz, contact_email text, contact_locale text)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  opened record;
  seen record;
  org uuid;
  ended boolean;
  own boolean;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR app.job_purpose() IS DISTINCT FROM 'portal_open' THEN
    RAISE EXCEPTION 'portal: refused' USING ERRCODE = '42501';
  END IF;
  IF p_token IS NULL OR octet_length(p_token) <> 32 OR p_device IS NULL OR octet_length(p_device) <> 32
     OR (p_current IS NOT NULL AND octet_length(p_current) <> 32) OR p_request_id IS NULL
     OR char_length(p_request_id) NOT BETWEEN 1 AND 128 OR p_ip IS NULL OR octet_length(p_ip) <> 32
     OR p_drained IS NULL THEN
    RAISE EXCEPTION 'portal: invalid open' USING ERRCODE = '22023';
  END IF;
  UPDATE app.portal_grants AS g SET token_consumed_at = clock_timestamp(), device_cookie_hash = p_device
    FROM app.portal_contacts AS c
    WHERE g.token_hash = p_token AND g.token_consumed_at IS NULL AND g.revoked_at IS NULL
      AND g.expires_at > clock_timestamp()
      AND c.workspace_id = g.workspace_id AND c.id = g.portal_contact_id AND c.status = 'active'
    RETURNING g.id, g.workspace_id, g.portal_contact_id, g.scope, g.expires_at INTO opened;
  IF FOUND THEN
    SELECT w.organization_id INTO org FROM app.workspaces AS w WHERE w.id = opened.workspace_id;
    PERFORM app.audit_append(opened.workspace_id, org, 'portal', opened.portal_contact_id::text,
      'portal.link_opened', 'portal_grant', opened.id::text, p_request_id, p_ip, '{}');
    RETURN QUERY SELECT 'opened', false, opened.id, opened.workspace_id, org, opened.scope, opened.expires_at,
      NULL::text, NULL::text;
  ELSE
    SELECT g.id, g.workspace_id, g.portal_contact_id, g.scope, g.revoked_at, g.expires_at, g.token_consumed_at,
        g.device_cookie_hash, c.email, c.locale, c.status INTO seen
      FROM app.portal_grants AS g
      JOIN app.portal_contacts AS c ON c.workspace_id = g.workspace_id AND c.id = g.portal_contact_id
      WHERE g.token_hash = p_token;
    IF NOT FOUND THEN
      RETURN QUERY SELECT 'unknown', false, NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::timestamptz,
        NULL::text, NULL::text;
    ELSE
      ended := seen.revoked_at IS NOT NULL OR seen.expires_at <= clock_timestamp() OR seen.status <> 'active';
      own := p_current IS NOT NULL AND p_current = seen.device_cookie_hash;
      -- A press from the opening device is no failure: the caller gives its tokens back, so it locks nothing.
      IF p_drained AND (ended OR NOT own) THEN
        SELECT w.organization_id INTO org FROM app.workspaces AS w WHERE w.id = seen.workspace_id;
        PERFORM app.audit_append(seen.workspace_id, org, 'portal', seen.portal_contact_id::text,
          'portal.link_locked', 'portal_grant', seen.id::text, p_request_id, p_ip, '{}');
      END IF;
      IF ended THEN
        RETURN QUERY SELECT 'dead', false, seen.id, seen.workspace_id, NULL::uuid, seen.scope, seen.expires_at,
          CASE WHEN seen.revoked_at IS NULL THEN seen.email END, CASE WHEN seen.revoked_at IS NULL THEN seen.locale END;
      ELSE
        RETURN QUERY SELECT 'consumed', own, seen.id,
          seen.workspace_id, NULL::uuid, seen.scope, seen.expires_at, seen.email, seen.locale;
      END IF;
    END IF;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- The new-link form. A grant that expired or was opened gets a new grant that replaces it, and a row comes back so the
-- caller mails the contact. Every other case, a live or ended grant or an unknown token, answers no row. The answer
-- and the statements the caller runs are the same in every case; only the mail it queues after a row differs.
CREATE FUNCTION app.portal_request_new_link(p_token bytea, p_new_hash bytea, p_request_id text, p_ip bytea)
RETURNS TABLE (grant_id uuid, workspace_id uuid, contact_email text, contact_locale text)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  old record;
  items jsonb;
  made uuid;
  org uuid;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR app.job_purpose() IS DISTINCT FROM 'portal_link' THEN
    RAISE EXCEPTION 'portal: refused' USING ERRCODE = '42501';
  END IF;
  IF p_token IS NULL OR octet_length(p_token) <> 32 OR p_new_hash IS NULL OR octet_length(p_new_hash) <> 32
     OR p_request_id IS NULL OR char_length(p_request_id) NOT BETWEEN 1 AND 128 OR p_ip IS NULL
     OR octet_length(p_ip) <> 32 THEN
    RAISE EXCEPTION 'portal: invalid request' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'portal_grant_admin', true);
  SELECT g.id, g.workspace_id, g.portal_contact_id, g.scope, g.created_by INTO old
    FROM app.portal_grants AS g WHERE g.token_hash = p_token;
  IF NOT FOUND THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN;
  END IF;
  IF old.scope = 'items' THEN
    SELECT jsonb_agg(jsonb_build_object('post_id', i.post_id, 'version_id', i.version_id)) INTO items
      FROM app.client_review_items AS i
      WHERE i.workspace_id = old.workspace_id AND i.grant_id = old.id AND EXISTS (SELECT 1 FROM app.posts AS p
        WHERE p.workspace_id = i.workspace_id AND p.id = i.post_id AND p.deleted_at IS NULL);
  END IF;
  IF old.scope = 'items' AND items IS NULL THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN;
  END IF;
  made := app.portal_swap_grant(old.workspace_id, old.portal_contact_id, old.scope, items, p_new_hash,
    clock_timestamp() + interval '14 days', old.created_by, old.id);
  IF made IS NOT NULL THEN
    SELECT w.organization_id INTO org FROM app.workspaces AS w WHERE w.id = old.workspace_id;
    PERFORM app.audit_append(old.workspace_id, org, 'portal', old.portal_contact_id::text,
      'portal.new_link_requested', 'portal_grant', made::text, p_request_id, p_ip,
      jsonb_build_object('previous_grant_id', old.id));
    RETURN QUERY SELECT made, old.workspace_id, c.email, c.locale FROM app.portal_contacts AS c
      WHERE c.workspace_id = old.workspace_id AND c.id = old.portal_contact_id;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- Adds a contact a review link can go to. The address is kept as written and is unique per workspace without regard to
-- case; a workspace holds at most 500 contacts.
CREATE FUNCTION app.add_portal_contact(p_ws uuid, p_email text, p_name text, p_locale text)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  made constant uuid := uuidv7();
BEGIN
  PERFORM set_config('app.job_purpose', 'portal_contact_add', true);
  IF p_ws IS NULL OR p_email IS NULL OR char_length(p_email) NOT BETWEEN 3 AND 320 OR p_locale IS NULL
     OR char_length(p_locale) NOT BETWEEN 2 AND 35 OR char_length(p_name) > 200 THEN
    RAISE EXCEPTION 'portal: invalid contact' USING ERRCODE = '22023';
  END IF;
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL OR NOT (p_ws = ANY (app.ws_ids()))
     OR app.tenancy_rank(p_ws, caller) < app.role_weight('admin') THEN
    RAISE EXCEPTION 'portal: refused' USING ERRCODE = '42501';
  END IF;
  IF (SELECT count(*) FROM app.portal_contacts AS c WHERE c.workspace_id = p_ws) >= 500 THEN
    RAISE EXCEPTION 'portal: contact_cap' USING ERRCODE = '53400';
  END IF;
  BEGIN
    INSERT INTO app.portal_contacts (id, workspace_id, email, display_name, locale)
      VALUES (made, p_ws, p_email, p_name, p_locale);
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'portal: contact_exists' USING ERRCODE = 'SH409';
  END;
  PERFORM app.audit_insert('portal.contact_added', 'portal_contact', made::text, NULL, NULL,
    jsonb_build_object('locale', p_locale));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN made;
END
$$;

-- The session lookup also answers when the grant ends, which the shell shows and the device cookie's lifetime follows.
DROP FUNCTION app.portal_context(bytea);
CREATE FUNCTION app.portal_context(p_device bytea)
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
    JOIN app.workspaces AS w ON w.id = g.workspace_id
    WHERE g.device_cookie_hash = p_device AND g.revoked_at IS NULL AND g.expires_at > clock_timestamp();
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

REVOKE ALL ON FUNCTION app.portal_context(bytea), app.portal_swap_grant(uuid, uuid, text, jsonb, bytea, timestamptz, uuid, uuid),
  app.portal_open(bytea, bytea, bytea, text, bytea, boolean), app.portal_request_new_link(bytea, bytea, text, bytea),
  app.add_portal_contact(uuid, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.portal_context(bytea), app.portal_open(bytea, bytea, bytea, text, bytea, boolean),
  app.portal_request_new_link(bytea, bytea, text, bytea), app.add_portal_contact(uuid, text, text, text)
  TO shoutory_app;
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
  'portal_read')) NOT VALID;
-- shoutory:accepted-lock VALIDATE takes SHARE UPDATE EXCLUSIVE and scans the same small table, in the same transaction
ALTER TABLE app.rate_buckets VALIDATE CONSTRAINT rate_buckets_scope_check;
