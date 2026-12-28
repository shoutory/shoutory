-- shoutory:baseline
-- branding, data export, erasure and deletion

SET LOCAL check_function_bodies = false;

SET ROLE shoutory_definer;
CREATE FUNCTION app.apply_erasure(p_request uuid, p_now timestamp with time zone) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR app.job_purpose() IS DISTINCT FROM 'erasure' THEN
    RAISE EXCEPTION 'apply_erasure: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM app.erase_subject(p_request, p_now, NULL);
END
$$;

ALTER FUNCTION app.apply_erasure(p_request uuid, p_now timestamp with time zone) OWNER TO shoutory_definer;

CREATE FUNCTION app.branding_logo_lock(fname text, ws uuid, media uuid) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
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
    RAISE EXCEPTION '%: logo_unsuitable', fname USING ERRCODE = 'SH422';
  END IF;
END
$$;

ALTER FUNCTION app.branding_logo_lock(fname text, ws uuid, media uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.branding_org_guard(fname text, org uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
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
  IF mine NOT IN ('owner', 'admin') THEN RAISE EXCEPTION '%: rank_too_low', fname USING ERRCODE = 'SH403'; END IF;
  PERFORM 1 FROM app.organizations AS o WHERE o.id = org FOR NO KEY UPDATE;
END
$$;

ALTER FUNCTION app.branding_org_guard(fname text, org uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.branding_resolved(p_ws uuid) RETURNS TABLE(product_name text, primary_light text, on_primary_light text, primary_dark text, on_primary_dark text, logo_workspace_id uuid, logo_media_id uuid)
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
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

ALTER FUNCTION app.branding_resolved(p_ws uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.branding_view(p_ws uuid) RETURNS jsonb
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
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

ALTER FUNCTION app.branding_view(p_ws uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.erase_subject(p_request uuid, p_now timestamp with time zone, p_replayed_ledger uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  r app.erasure_requests;
  ledger_id uuid;
  org uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'erasure_apply', true);
  SELECT x.* INTO r FROM app.erasure_requests AS x WHERE x.id = p_request FOR UPDATE;
  IF NOT FOUND OR r.state <> 'queued' OR r.subject_kind NOT IN ('user', 'portal_contact') THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN;
  END IF;
  IF r.subject_kind = 'user' THEN
    -- The person before anything of theirs, as every writer of their row does.
    PERFORM 1 FROM auth."user" AS u WHERE u.id = r.subject_id FOR NO KEY UPDATE;
    PERFORM app.api_keys_revoke_all(r.subject_id, NULL);
    PERFORM app.revoke_member_oauth_grants(r.subject_id, NULL, NULL);
    -- Rules and pools lock before the requests and posts the closing below takes.
    PERFORM app.marked_stop_sources(ARRAY(SELECT m.workspace_id FROM app.workspace_members AS m
      WHERE m.user_id = r.subject_id AND app.approval_marked(m.workspace_id, m.user_id)), r.subject_id);
  ELSE
    DELETE FROM app.portal_decision_ips AS p WHERE p.workspace_id = r.workspace_id AND p.decision_id IN (
      SELECT d.id FROM app.approval_decisions AS d WHERE d.workspace_id = r.workspace_id AND d.decider_kind = 'portal'
        AND (d.decider_id = r.subject_id OR d.claimed_identity_id IN (
          SELECT i.id FROM app.portal_contact_identities AS i
          WHERE i.workspace_id = r.workspace_id AND i.portal_contact_id = r.subject_id)));
    PERFORM app.approval_lock_policy(r.workspace_id);
    DELETE FROM app.portal_contacts AS c WHERE c.workspace_id = r.workspace_id AND c.id = r.subject_id;
    SELECT w.organization_id INTO org FROM app.workspaces AS w WHERE w.id = r.workspace_id;
  END IF;
  IF r.subject_kind = 'user' THEN
    PERFORM app.marked_close_open_requests(ARRAY(SELECT m.workspace_id FROM app.workspace_members AS m
      WHERE m.user_id = r.subject_id AND app.approval_marked(m.workspace_id, m.user_id)), r.subject_id);
    PERFORM app.agent_close_open_requests(NULL, r.subject_id);
    DELETE FROM app.workspace_members AS m WHERE m.user_id = r.subject_id;
    DELETE FROM app.organization_members AS m WHERE m.user_id = r.subject_id;
    DELETE FROM app.invitations AS i WHERE i.invited_by = r.subject_id OR i.accepted_by = r.subject_id;
    DELETE FROM app.organization_invitations AS i WHERE i.invited_by = r.subject_id OR i.accepted_by = r.subject_id;
    -- A change of the sign-in address still waiting holds the address, and no foreign key takes it.
    DELETE FROM auth.verification AS v WHERE v.identifier = 'email-change:' || r.subject_id::text;
    DELETE FROM auth."user" AS u WHERE u.id = r.subject_id;
  END IF;
  IF p_replayed_ledger IS NULL THEN
    INSERT INTO app.erasure_ledger (kind, subject_hmac, pepper_version)
      VALUES ('person', r.subject_hmac, r.pepper_version) RETURNING id INTO ledger_id;
    INSERT INTO app.outbox (type, payload) VALUES ('erasure.ledger_written', jsonb_build_object('ledger_id', ledger_id));
  ELSE
    INSERT INTO app.erasure_ledger (id, kind, subject_hmac, written_at)
      VALUES (p_replayed_ledger, 'person', r.subject_hmac, clock_timestamp()) ON CONFLICT (id) DO NOTHING;
  END IF;
  UPDATE app.erasure_requests AS x SET state = 'applied', ended_at = p_now WHERE x.id = r.id;
  PERFORM app.audit_append(r.workspace_id, org, 'job', 'erasure', 'erasure.applied', 'erasure_request', r.id::text,
    'erasure-' || r.id::text, NULL, '{}'::jsonb);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.erase_subject(p_request uuid, p_now timestamp with time zone, p_replayed_ledger uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.erasure_ledger_known(p_ids uuid[]) RETURNS TABLE(id uuid)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'erasure' THEN
    RAISE EXCEPTION 'erasure_ledger_known: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'erasure_apply', true);
  RETURN QUERY SELECT l.id FROM app.erasure_ledger AS l WHERE l.id = ANY (p_ids);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.erasure_ledger_known(p_ids uuid[]) OWNER TO shoutory_definer;

CREATE FUNCTION app.erasure_ledger_mark_written(p_ledger uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'erasure' THEN
    RAISE EXCEPTION 'erasure_ledger_mark_written: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'erasure_apply', true);
  UPDATE app.erasure_ledger AS l SET written_at = clock_timestamp() WHERE l.id = p_ledger AND l.written_at IS NULL;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.erasure_ledger_mark_written(p_ledger uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.erasure_ledger_read(p_ledger uuid) RETURNS TABLE(kind text, subject_hmac bytea, created_at timestamp with time zone)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'erasure' THEN
    RAISE EXCEPTION 'erasure_ledger_read: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'erasure_apply', true);
  RETURN QUERY SELECT l.kind, l.subject_hmac, l.created_at FROM app.erasure_ledger AS l WHERE l.id = p_ledger;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.erasure_ledger_read(p_ledger uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.erasure_ledger_unwritten(p_before timestamp with time zone, p_limit integer, p_after uuid DEFAULT NULL) RETURNS TABLE(ledger_id uuid)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'erasure' THEN
    RAISE EXCEPTION 'erasure_ledger_unwritten: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'erasure_apply', true);
  RETURN QUERY SELECT l.id FROM app.erasure_ledger AS l WHERE l.written_at IS NULL AND l.created_at < p_before
    AND (p_after IS NULL OR l.id > p_after) ORDER BY l.id LIMIT least(greatest(p_limit, 1), 500);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.erasure_ledger_unwritten(p_before timestamp with time zone, p_limit integer, p_after uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.erasure_requests_queued(p_limit integer, p_after uuid DEFAULT NULL) RETURNS TABLE(request_id uuid, subject_kind text, subject_id uuid)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'erasure' THEN
    RAISE EXCEPTION 'erasure_requests_queued: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'erasure_apply', true);
  RETURN QUERY SELECT r.id, r.subject_kind, r.subject_id FROM app.erasure_requests AS r
    WHERE r.state = 'queued' AND r.subject_kind IN ('user', 'portal_contact') AND (p_after IS NULL OR r.id > p_after)
    ORDER BY r.id LIMIT least(greatest(p_limit, 1), 500);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.erasure_requests_queued(p_limit integer, p_after uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.organization_branding_save(organization_id uuid, product_name text, primary_light text, on_primary_light text, primary_dark text, on_primary_dark text, logo_workspace_id uuid, logo_media_id uuid, sender_address text, sender_name text, request_id text, ip_hmac bytea) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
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
      RAISE EXCEPTION 'organization_branding_save: unknown_media' USING ERRCODE = 'SH422';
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

ALTER FUNCTION app.organization_branding_save(organization_id uuid, product_name text, primary_light text, on_primary_light text, primary_dark text, on_primary_dark text, logo_workspace_id uuid, logo_media_id uuid, sender_address text, sender_name text, request_id text, ip_hmac bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.purge_due(p_now timestamp with time zone, p_limit integer) RETURNS TABLE(kind text, subject_id uuid)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'purge' THEN
    RAISE EXCEPTION 'purge_due: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'purge_rows', true);
  RETURN QUERY
    (SELECT 'organization'::text, o.id FROM app.organizations AS o
      WHERE o.deletion_requested_at + interval '30 days' <= p_now ORDER BY o.id LIMIT least(greatest(p_limit, 1), 100))
    UNION ALL
    (SELECT 'workspace'::text, w.id FROM app.workspaces AS w
      WHERE w.deletion_requested_at + interval '30 days' <= p_now
        AND NOT EXISTS (SELECT 1 FROM app.organizations AS o
          WHERE o.id = w.organization_id AND o.deletion_requested_at IS NOT NULL)
      ORDER BY w.id LIMIT least(greatest(p_limit, 1), 100));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.purge_due(p_now timestamp with time zone, p_limit integer) OWNER TO shoutory_definer;

-- How many subjects a purge should have removed by then. A count alone, so the status address can ask it.
CREATE FUNCTION app.purge_overdue_count(p_since timestamp with time zone) RETURNS bigint
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  found bigint;
BEGIN
  PERFORM set_config('app.job_purpose', 'purge_rows', true);
  SELECT (SELECT count(*) FROM app.organizations AS o
      WHERE o.deletion_requested_at + interval '30 days' <= p_since)
    + (SELECT count(*) FROM app.workspaces AS w
      WHERE w.deletion_requested_at + interval '30 days' <= p_since
        AND NOT EXISTS (SELECT 1 FROM app.organizations AS o
          WHERE o.id = w.organization_id AND o.deletion_requested_at IS NOT NULL))
    INTO found;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN found;
END
$$;

ALTER FUNCTION app.purge_overdue_count(p_since timestamp with time zone) OWNER TO shoutory_definer;

CREATE FUNCTION app.purge_organization(p_organization uuid, p_now timestamp with time zone, p_limit integer DEFAULT 2000) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $_$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  requested timestamptz;
  ws uuid;
  outcome text;
  waiting boolean := false;
  t text;
  subject bytea;
  pepper text;
  ledger_id uuid;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'purge' THEN
    RAISE EXCEPTION 'purge_organization: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'purge_rows', true);
  SELECT x.deletion_requested_at INTO requested FROM app.organizations AS x WHERE x.id = p_organization FOR UPDATE;
  IF NOT FOUND THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN 'gone';
  END IF;
  IF requested IS NULL OR p_now < requested + interval '30 days' THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN 'not_due';
  END IF;
  -- One batch of one workspace a call; a workspace that waits does not hold up the ones after it.
  FOR ws IN SELECT x.id FROM app.workspaces AS x WHERE x.organization_id = p_organization ORDER BY x.id LOOP
    outcome := app.purge_workspace_rows(ws, p_now, false, false, p_limit);
    IF outcome IN ('more', 'purged') THEN
      PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
      RETURN 'more';
    END IF;
    waiting := waiting OR outcome <> 'gone';
  END LOOP;
  PERFORM set_config('app.job_purpose', 'purge_rows', true);
  IF waiting THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN 'waiting';
  END IF;
  SELECT e.subject_hmac, e.pepper_version INTO subject, pepper FROM app.erasure_requests AS e
    WHERE e.subject_kind = 'organization' AND e.subject_id = p_organization AND e.state = 'grace'
    ORDER BY e.id DESC LIMIT 1;
  FOR t IN SELECT c.table_name FROM app.tenant_data_catalog AS c
      WHERE c.scope = 'organization' AND c.purged AND c.table_name NOT IN ('workspaces', 'organization_key_salts')
      ORDER BY c.purge_rank, c.table_name LOOP
    EXECUTE format('DELETE FROM app.%I WHERE organization_id = $1', t) USING p_organization;
  END LOOP;
  UPDATE app.erasure_requests AS e SET state = 'purged', ended_at = p_now
    WHERE e.subject_kind = 'organization' AND e.subject_id = p_organization AND e.state = 'grace';
  DELETE FROM app.feature_flag_overrides AS f WHERE f.scope = 'organization' AND f.scope_id = p_organization;
  DELETE FROM app.organization_key_salts AS s WHERE s.organization_id = p_organization;
  DELETE FROM app.organizations AS x WHERE x.id = p_organization;
  INSERT INTO app.erasure_ledger (kind, subject_hmac, pepper_version)
    VALUES ('organization', coalesce(subject, decode(repeat('00', 32), 'hex')), pepper) RETURNING id INTO ledger_id;
  INSERT INTO app.outbox (type, payload) VALUES ('erasure.ledger_written', jsonb_build_object('ledger_id', ledger_id));
  PERFORM app.audit_append(NULL, p_organization, 'job', 'purge', 'organization.purged', 'organization',
    p_organization::text, 'purge-' || p_organization::text, NULL, '{}'::jsonb);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN 'purged';
END
$_$;

ALTER FUNCTION app.purge_organization(p_organization uuid, p_now timestamp with time zone, p_limit integer) OWNER TO shoutory_definer;

CREATE FUNCTION app.purge_revoke_begin(p_workspace uuid, p_age interval) RETURNS TABLE(channel_id uuid, provider_id text, revoking_since text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'purge' THEN
    RAISE EXCEPTION 'purge_revoke_begin: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'purge_revoke', true);
  -- Only what this call moved and what an earlier claim left past the lease: a fresh claim belongs to its holder.
  RETURN QUERY
    WITH moved AS (
      UPDATE app.channel_credentials AS k SET state = 'revoking', revoking_since = clock_timestamp()
        WHERE k.workspace_id = p_workspace AND k.state IN ('active', 'read_only')
        RETURNING k.channel_id, k.revoking_since),
    candidates AS (
      SELECT m.channel_id, m.revoking_since FROM moved AS m
      UNION ALL
      SELECT k.channel_id, k.revoking_since FROM app.channel_credentials AS k
        WHERE k.workspace_id = p_workspace AND k.state = 'revoking'
          AND k.revoking_since <= clock_timestamp() - p_age)
    SELECT n.channel_id, c.provider_id, max(n.revoking_since)::text FROM candidates AS n
      JOIN app.channels AS c ON c.workspace_id = p_workspace AND c.id = n.channel_id
      GROUP BY n.channel_id, c.provider_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.purge_revoke_begin(p_workspace uuid, p_age interval) OWNER TO shoutory_definer;

-- The apps a workspace registered end in a transaction of their own, before its rows go: what their agents ask for in
-- other workspaces is closed there, under the locks of those workspaces' posts.
CREATE FUNCTION app.purge_workspace_apps(p_workspace uuid, p_now timestamp with time zone) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  asked timestamp with time zone;
  revoked jsonb;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR app.job_purpose() IS DISTINCT FROM 'purge' THEN
    RAISE EXCEPTION 'purge_workspace_apps: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'purge_rows', true);
  SELECT x.deletion_requested_at INTO asked FROM app.workspaces AS x WHERE x.id = p_workspace FOR UPDATE;
  IF NOT FOUND THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN;
  END IF;
  IF asked IS NULL OR p_now < asked + interval '30 days' THEN
    RAISE EXCEPTION 'purge_workspace_apps: refused' USING ERRCODE = '42501';
  END IF;
  -- The grants are of other workspaces, so they are locked, and audited, workspace by workspace in one order.
  PERFORM 1 FROM app.oauth_workspace_grants AS g
    WHERE g.revoked_at IS NULL AND g.client_id IN (SELECT c.client_id FROM auth.oauth_client AS c
      WHERE c.registration_kind = 'k08' AND c.reference_id = p_workspace::text)
    ORDER BY g.workspace_id, g.id FOR UPDATE;
  WITH ended AS (
      UPDATE app.oauth_workspace_grants AS g SET revoked_at = p_now
        WHERE g.revoked_at IS NULL AND g.client_id IN (SELECT c.client_id FROM auth.oauth_client AS c
          WHERE c.registration_kind = 'k08' AND c.reference_id = p_workspace::text)
        RETURNING g.id, g.workspace_id, g.client_id)
    SELECT coalesce(jsonb_agg(to_jsonb(e) ORDER BY e.workspace_id, e.id), '[]'::jsonb) INTO revoked FROM ended AS e;
  PERFORM app.agent_close_open_requests(
    ARRAY(SELECT DISTINCT (j.item ->> 'workspace_id')::uuid FROM jsonb_array_elements(revoked) AS j (item)), NULL);
  PERFORM app.audit_append(x.id, x.organization_id, 'job', 'purge', 'oauth.grant_revoked', 'oauth_grant',
      j.item ->> 'id', 'purge-' || p_workspace::text, NULL, jsonb_build_object('client_id', j.item ->> 'client_id'))
    FROM jsonb_array_elements(revoked) WITH ORDINALITY AS j (item, at)
    JOIN app.workspaces AS x ON x.id = (j.item ->> 'workspace_id')::uuid
    ORDER BY j.at;
  DELETE FROM auth.oauth_client AS c WHERE c.registration_kind = 'k08' AND c.reference_id = p_workspace::text;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.purge_workspace_apps(p_workspace uuid, p_now timestamp with time zone) OWNER TO shoutory_definer;

CREATE FUNCTION app.purge_workspace(p_workspace uuid, p_now timestamp with time zone, p_limit integer DEFAULT 2000) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR app.job_purpose() IS DISTINCT FROM 'purge' THEN
    RAISE EXCEPTION 'purge_workspace: refused' USING ERRCODE = '42501';
  END IF;
  RETURN app.purge_workspace_rows(p_workspace, p_now, true, false, p_limit);
END
$$;

ALTER FUNCTION app.purge_workspace(p_workspace uuid, p_now timestamp with time zone, p_limit integer) OWNER TO shoutory_definer;

-- Ends at most this many operations that reached no provider; true while it ended any.
CREATE FUNCTION app.purge_end_operations(p_workspace uuid, p_limit integer) RETURNS boolean
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  ids uuid[];
  ended integer;
BEGIN
  ids := ARRAY(SELECT o.id FROM app.operations AS o WHERE o.workspace_id = p_workspace AND o.effect = 'none'
      AND o.state IN ('pending', 'claimed', 'processing', 'retry_wait', 'paused', 'blocked_reconnect')
    ORDER BY o.id LIMIT p_limit);
  IF cardinality(ids) = 0 THEN
    RETURN false;
  END IF;
  -- Ending an operation writes its post and variant, so they are locked first, in rank order.
  PERFORM 1 FROM app.posts AS p WHERE p.workspace_id = p_workspace AND p.id IN (SELECT v.post_id
      FROM app.operations AS o JOIN app.post_variants AS v ON v.workspace_id = o.workspace_id AND v.id = o.variant_id
      WHERE o.workspace_id = p_workspace AND o.id = ANY (ids))
    ORDER BY p.id FOR UPDATE OF p;
  PERFORM 1 FROM app.post_variants AS v WHERE v.workspace_id = p_workspace AND v.id IN (SELECT o.variant_id
      FROM app.operations AS o WHERE o.workspace_id = p_workspace AND o.id = ANY (ids))
    ORDER BY v.id FOR UPDATE OF v;
  UPDATE app.operations AS o SET state = 'cancelled', reason_code = 'workspace_deleted', last_actor = 'S'
    WHERE o.workspace_id = p_workspace AND o.id = ANY (ids) AND o.effect = 'none'
      AND o.state IN ('pending', 'claimed', 'processing', 'retry_wait', 'paused', 'blocked_reconnect');
  GET DIAGNOSTICS ended = ROW_COUNT;
  RETURN ended > 0;
END
$$;

ALTER FUNCTION app.purge_end_operations(p_workspace uuid, p_limit integer) OWNER TO shoutory_definer;

-- Removes one batch from the first workspace table of the catalog that still has rows; false once none has. Every
-- statement names the workspace: a row's place (ctid) repeats across the partitions of a table.
CREATE FUNCTION app.purge_delete_batch(p_workspace uuid, p_limit integer) RETURNS boolean
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $_$
DECLARE
  t text;
  few constant integer := greatest(p_limit / 10, 1);
  gone integer;
  variants uuid[];
  counted jsonb;
BEGIN
  FOR t IN SELECT c.table_name FROM app.tenant_data_catalog AS c
      WHERE c.scope = 'workspace' AND c.purged
        -- Members and their roles go with the workspace itself: while it stands, it keeps exactly one owner.
        AND c.table_name NOT IN ('workspace_key_salts', 'workspace_members', 'roles')
        -- What says how an operation went goes with it, so that a post's outcome stays the same until it is counted.
        AND c.table_name NOT IN ('operation_attempts', 'operation_evidence', 'operation_resolutions')
      ORDER BY c.purge_rank, c.table_name LOOP
    IF t = 'operations' THEN
      -- Operations name one another with no cascade, so all of a variant's go in one statement.
      variants := ARRAY(SELECT x.variant_id FROM app.operations AS x WHERE x.workspace_id = p_workspace LIMIT few);
      -- The totals since the start keep what these variants add, in the transaction that removes them: counted while
      -- the rows are here, and written after them, as the totals are locked later than operations.
      counted := (SELECT coalesce(jsonb_agg(to_jsonb(n)), '[]') FROM (
        SELECT c.provider_id, c.origin, c.outcome, count(*) AS total
          FROM app.target_outcomes('-infinity', 'infinity', p_workspace, NULL, variants) AS c
          GROUP BY c.provider_id, c.origin, c.outcome) AS n);
      DELETE FROM app.operations AS o WHERE o.workspace_id = p_workspace AND o.variant_id = ANY (variants);
      GET DIAGNOSTICS gone = ROW_COUNT;
      INSERT INTO app.removed_totals AS r (provider_id, origin, outcome, total)
        SELECT n.provider_id, n.origin, n.outcome, n.total
          FROM jsonb_to_recordset(counted) AS n(provider_id text, origin text, outcome text, total bigint)
          -- One order for every purge, so that two of them cannot wait on each other's rows.
          ORDER BY n.provider_id, n.origin, n.outcome
        ON CONFLICT ON CONSTRAINT removed_totals_pkey DO UPDATE SET total = r.total + EXCLUDED.total;
    ELSE
      -- A row that cascades takes its children with it, so such a table goes in the small batch.
      EXECUTE format('DELETE FROM app.%1$I WHERE workspace_id = $1 AND ctid = ANY (ARRAY(SELECT ctid FROM app.%1$I '
          'WHERE workspace_id = $1 LIMIT $2))', t)
        USING p_workspace, CASE WHEN EXISTS (SELECT 1 FROM pg_catalog.pg_constraint AS f
          WHERE f.confrelid = format('app.%I', t)::regclass AND f.confdeltype = 'c') THEN few ELSE p_limit END;
      GET DIAGNOSTICS gone = ROW_COUNT;
    END IF;
    IF gone > 0 THEN
      RETURN true;
    END IF;
  END LOOP;
  RETURN false;
END
$_$;

ALTER FUNCTION app.purge_delete_batch(p_workspace uuid, p_limit integer) OWNER TO shoutory_definer;

-- One call is one batch of one transaction: `more` while rows remain. The workspace row, its salt, the ledger entry and
-- the audit row go in the last call only, so a purge cut off half way is found due again.
CREATE FUNCTION app.purge_workspace_rows(p_workspace uuid, p_now timestamp with time zone, p_ledger boolean, p_probe boolean, p_limit integer DEFAULT 2000) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  w record;
  batch constant integer := least(greatest(p_limit, 1), 2000);
  more boolean;
  subject bytea;
  pepper text;
  ledger_id uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'purge_rows', true);
  SELECT x.organization_id, x.deletion_requested_at, x.outcomes_counted_at INTO w
    FROM app.workspaces AS x WHERE x.id = p_workspace FOR UPDATE;
  IF NOT FOUND THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN 'gone';
  END IF;
  IF w.deletion_requested_at IS NULL OR p_now < w.deletion_requested_at + interval '30 days' THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN 'not_due';
  END IF;
  -- A key that reached only this workspace has nothing left to reach once its rows are purged.
  UPDATE app.api_keys AS k SET revoked_at = p_now
    WHERE k.organization_id = w.organization_id AND k.revoked_at IS NULL
      AND EXISTS (SELECT 1 FROM app.api_key_workspaces AS x WHERE x.api_key_id = k.id AND x.workspace_id = p_workspace)
      AND NOT EXISTS (SELECT 1 FROM app.api_key_workspaces AS x WHERE x.api_key_id = k.id AND x.workspace_id <> p_workspace);
  -- What an agent asked for here can no longer be approved. The posts go with the workspace, so none is redrafted.
  UPDATE app.approval_requests AS r SET state = 'withdrawn', closed_reason = 'agent_revoked',
      updated_at = clock_timestamp()
    WHERE r.workspace_id = p_workspace AND r.state = 'open' AND r.agent_policy_id IS NOT NULL;
  more := app.purge_end_operations(p_workspace, greatest(batch / 10, 1));
  IF NOT more THEN
    UPDATE app.posts AS p SET recurrence_rule_id = NULL WHERE p.workspace_id = p_workspace AND p.id = ANY (ARRAY(
      SELECT x.id FROM app.posts AS x
      WHERE x.workspace_id = p_workspace AND x.recurrence_rule_id IS NOT NULL LIMIT batch));
    more := FOUND;
  END IF;
  IF more THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN 'more';
  END IF;
  -- Only work that may still be with a provider is waited for. A row waiting for a person goes with the others.
  IF EXISTS (SELECT 1 FROM app.operations AS o WHERE o.workspace_id = p_workspace
      AND o.state IN ('dispatching', 'provider_accepted', 'unknown_external_state', 'reconciling')) THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN 'waiting';
  END IF;
  -- A probe stops here: the job deletes the objects of a workspace that is ready, and only then asks for the rows.
  IF p_probe THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN 'ready';
  END IF;
  -- A token another process is still ending keeps its credential `revoking`; the salt that opens it must stay.
  IF EXISTS (SELECT 1 FROM app.channel_credentials AS k WHERE k.workspace_id = p_workspace AND k.state = 'revoking') THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN 'waiting';
  END IF;
  SELECT e.subject_hmac, e.pepper_version INTO subject, pepper FROM app.erasure_requests AS e
    WHERE e.subject_kind = 'workspace' AND e.subject_id = p_workspace AND e.state = 'grace'
    ORDER BY e.id DESC LIMIT 1;
  -- The mark says rows are going, so no restore brings the workspace back. With it goes the avatar, which points at a
  -- media row that a batch below removes. One UPDATE for both: at a second one of the same row PostgreSQL locks the
  -- organization to check its key, which a restore of it waits against.
  UPDATE app.workspaces AS x SET outcomes_counted_at = coalesce(x.outcomes_counted_at, p_now), avatar = NULL
    WHERE x.id = p_workspace AND (x.outcomes_counted_at IS NULL OR x.avatar IS NOT NULL);
  IF app.purge_delete_batch(p_workspace, batch) THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN 'more';
  END IF;
  UPDATE app.erasure_requests AS e SET state = 'purged', ended_at = p_now
    WHERE e.subject_kind = 'workspace' AND e.subject_id = p_workspace AND e.state = 'grace';
  DELETE FROM app.feature_flag_overrides AS f WHERE f.scope = 'workspace' AND f.scope_id = p_workspace;
  DELETE FROM app.workspace_members AS m WHERE m.workspace_id = p_workspace;
  DELETE FROM app.roles AS r WHERE r.workspace_id = p_workspace;
  DELETE FROM app.workspace_key_salts AS s WHERE s.workspace_id = p_workspace;
  DELETE FROM app.workspaces AS x WHERE x.id = p_workspace;
  IF p_ledger THEN
    INSERT INTO app.erasure_ledger (kind, subject_hmac, pepper_version)
      VALUES ('workspace', coalesce(subject, decode(repeat('00', 32), 'hex')), pepper) RETURNING id INTO ledger_id;
    INSERT INTO app.outbox (type, payload) VALUES ('erasure.ledger_written', jsonb_build_object('ledger_id', ledger_id));
  END IF;
  PERFORM app.audit_append(p_workspace, w.organization_id, 'job', 'purge', 'workspace.purged', 'workspace',
    p_workspace::text, 'purge-' || p_workspace::text, NULL, '{}'::jsonb);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN 'purged';
END
$$;

ALTER FUNCTION app.purge_workspace_rows(p_workspace uuid, p_now timestamp with time zone, p_ledger boolean, p_probe boolean, p_limit integer) OWNER TO shoutory_definer;

CREATE FUNCTION app.replay_candidates(p_after text, p_limit integer) RETURNS TABLE(sort_key text, kind text, subject_id uuid, workspace_id uuid)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'erasure' THEN
    RAISE EXCEPTION 'replay_candidates: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'erasure_apply', true);
  RETURN QUERY
    SELECT s.k, s.kind, s.id, s.ws FROM (
      SELECT 'a' || u.id::text AS k, 'user'::text AS kind, u.id AS id, NULL::uuid AS ws FROM auth."user" AS u
      UNION ALL SELECT 'b' || c.id::text, 'portal_contact', c.id, c.workspace_id FROM app.portal_contacts AS c
      UNION ALL SELECT 'c' || w.id::text, 'workspace', w.id, NULL::uuid FROM app.workspaces AS w
      UNION ALL SELECT 'd' || o.id::text, 'organization', o.id, NULL::uuid FROM app.organizations AS o) AS s
    WHERE p_after IS NULL OR s.k > p_after ORDER BY s.k LIMIT least(greatest(p_limit, 1), 5000);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.replay_candidates(p_after text, p_limit integer) OWNER TO shoutory_definer;

CREATE FUNCTION app.replay_erase_person(p_kind text, p_subject uuid, p_workspace uuid, p_subject_hmac bytea, p_ledger uuid, p_now timestamp with time zone) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  new_id constant uuid := uuidv7();
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'erasure_replay' OR p_kind NOT IN ('user', 'portal_contact') THEN
    RAISE EXCEPTION 'replay_erase_person: refused' USING ERRCODE = '42501';
  END IF;
  -- The erasure was owed and done once already, so a workspace the backup still shows with this person as its Owner
  -- is left without one for the operator to assign; the Owner guard allows that in a transaction of this purpose only.
  PERFORM set_config('app.job_purpose', 'erasure_apply', true);
  INSERT INTO app.erasure_requests (id, subject_kind, subject_id, workspace_id, requested_by, subject_hmac, state, created_at)
    VALUES (new_id, p_kind, p_subject, p_workspace, p_subject, p_subject_hmac, 'queued', p_now);
  PERFORM app.erase_subject(new_id, p_now, p_ledger);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.replay_erase_person(p_kind text, p_subject uuid, p_workspace uuid, p_subject_hmac bytea, p_ledger uuid, p_now timestamp with time zone) OWNER TO shoutory_definer;

CREATE FUNCTION app.replay_ledger_record(p_ledger uuid, p_kind text, p_subject_hmac bytea) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'erasure' THEN
    RAISE EXCEPTION 'replay_ledger_record: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'erasure_apply', true);
  INSERT INTO app.erasure_ledger (id, kind, subject_hmac, written_at)
    VALUES (p_ledger, p_kind, p_subject_hmac, clock_timestamp()) ON CONFLICT (id) DO NOTHING;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.replay_ledger_record(p_ledger uuid, p_kind text, p_subject_hmac bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.replay_mark_deletion(p_kind text, p_subject uuid, p_subject_hmac bytea, p_now timestamp with time zone) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  past constant timestamptz := p_now - interval '31 days';
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'erasure' OR p_kind NOT IN ('workspace', 'organization') THEN
    RAISE EXCEPTION 'replay_mark_deletion: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'deletion_request', true);
  IF p_kind = 'workspace' THEN
    UPDATE app.workspaces AS w SET archived_before_deletion = w.archived_at, archived_at = NULL
      WHERE w.id = p_subject AND w.archived_at IS NOT NULL AND w.deletion_requested_at IS NULL;
    UPDATE app.workspaces AS w SET deletion_requested_at = past, archived_at = past
      WHERE w.id = p_subject AND w.deletion_requested_at IS NULL;
  ELSE
    UPDATE app.workspaces AS w SET archived_before_deletion = w.archived_at, archived_at = NULL
      WHERE w.organization_id = p_subject AND w.archived_at IS NOT NULL AND w.deletion_requested_at IS NULL;
    -- A workspace already in its own 30 days is brought forward with the rest.
    UPDATE app.workspaces AS w SET archived_at = NULL
      WHERE w.organization_id = p_subject AND w.archived_at IS NOT NULL AND w.deletion_requested_at > past;
    UPDATE app.workspaces AS w SET deletion_requested_at = past, archived_at = past
      WHERE w.organization_id = p_subject AND (w.deletion_requested_at IS NULL OR w.deletion_requested_at > past);
    UPDATE app.organizations AS o SET deletion_requested_at = past WHERE o.id = p_subject;
  END IF;
  INSERT INTO app.erasure_requests (subject_kind, subject_id, requested_by, subject_hmac, state, created_at)
    VALUES (p_kind, p_subject, p_subject, p_subject_hmac, 'grace', past);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.replay_mark_deletion(p_kind text, p_subject uuid, p_subject_hmac bytea, p_now timestamp with time zone) OWNER TO shoutory_definer;

CREATE FUNCTION app.replay_ownerless_workspaces() RETURNS TABLE(workspace_id uuid)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'erasure' THEN
    RAISE EXCEPTION 'replay_ownerless_workspaces: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'replay_ownerless', true);
  RETURN QUERY SELECT w.id FROM app.workspaces AS w
    WHERE NOT EXISTS (SELECT 1 FROM app.workspace_members AS m JOIN app.roles AS r ON r.id = m.role_id
                      WHERE m.workspace_id = w.id AND r.workspace_id IS NULL AND r.key = 'owner')
    ORDER BY w.id LIMIT 1000;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.replay_ownerless_workspaces() OWNER TO shoutory_definer;

CREATE FUNCTION app.replay_ownerless_organizations() RETURNS TABLE(organization_id uuid)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'erasure' THEN
    RAISE EXCEPTION 'replay_ownerless_organizations: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'replay_ownerless', true);
  RETURN QUERY SELECT o.id FROM app.organizations AS o
    WHERE NOT EXISTS (SELECT 1 FROM app.organization_members AS m
                      WHERE m.organization_id = o.id AND m.org_role = 'owner')
    ORDER BY o.id LIMIT 1000;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.replay_ownerless_organizations() OWNER TO shoutory_definer;

-- The person's own organizations: personal, theirs, with nobody else in it or in any of its workspaces.
CREATE FUNCTION app.personal_organizations(p_user uuid) RETURNS uuid[]
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  mine uuid[];
BEGIN
  IF NOT coalesce(app.principal_kind() = 'user' AND app.principal_id() = p_user, false)
     AND NOT coalesce(app.principal_kind() = 'job' AND prior = 'erasure', false) THEN
    RAISE EXCEPTION 'personal_organizations: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'personal_organizations', true);
  SELECT coalesce(array_agg(o.id ORDER BY o.id), '{}') INTO mine FROM app.organizations AS o
    JOIN app.organization_members AS m ON m.organization_id = o.id AND m.user_id = p_user AND m.org_role = 'owner'
    WHERE o.type = 'personal'
      AND NOT EXISTS (SELECT 1 FROM app.organization_members AS x
        WHERE x.organization_id = o.id AND x.user_id <> p_user)
      AND NOT EXISTS (SELECT 1 FROM app.workspaces AS w
        JOIN app.workspace_members AS y ON y.workspace_id = w.id AND y.user_id <> p_user
        WHERE w.organization_id = o.id);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN mine;
END
$$;

ALTER FUNCTION app.personal_organizations(p_user uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.request_erasure(p_kind text, p_subject uuid, p_workspace uuid, p_request_id text, p_ip_hmac bytea, p_subject_hmac bytea, p_personal uuid[] DEFAULT '{}', p_personal_hmacs bytea[] DEFAULT '{}') RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  new_id uuid := uuidv7();
  org uuid;
  owned_workspaces text;
  owned_organizations text;
  erased uuid[] := '{}';
  one uuid;
  past timestamptz;
BEGIN
  PERFORM set_config('app.job_purpose', 'erasure_request', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' OR p_kind NOT IN ('user', 'portal_contact') THEN
    RAISE EXCEPTION 'request_erasure: refused' USING ERRCODE = '42501';
  END IF;
  IF p_kind = 'user' THEN
    IF p_subject IS DISTINCT FROM caller THEN RAISE EXCEPTION 'request_erasure: refused' USING ERRCODE = '42501'; END IF;
    -- The person's own organizations are locked before who is in them is read, so nobody joins in between.
    PERFORM 1 FROM app.organizations AS o WHERE o.type = 'personal' AND o.id IN (SELECT m.organization_id
        FROM app.organization_members AS m WHERE m.user_id = caller AND m.org_role = 'owner')
      ORDER BY o.id FOR NO KEY UPDATE;
    PERFORM app.tenancy_lock(w.id) FROM (SELECT x.id FROM app.workspaces AS x
      WHERE x.organization_id = ANY (p_personal) ORDER BY x.id) AS w;
    erased := ARRAY(SELECT unnest(app.personal_organizations(caller)) INTERSECT SELECT unnest(p_personal) ORDER BY 1);
    SELECT string_agg(m.workspace_id::text, ', ' ORDER BY m.workspace_id) INTO owned_workspaces
      FROM app.workspace_members AS m
      WHERE m.user_id = caller AND 'workspace.danger' = ANY (app.member_permissions(m.workspace_id, caller))
        AND NOT EXISTS (SELECT 1 FROM app.workspaces AS w
          WHERE w.id = m.workspace_id AND w.organization_id = ANY (erased));
    SELECT string_agg(m.organization_id::text, ', ' ORDER BY m.organization_id) INTO owned_organizations
      FROM app.organization_members AS m WHERE m.user_id = caller AND m.org_role = 'owner'
        AND m.organization_id <> ALL (erased)
        AND NOT EXISTS (SELECT 1 FROM app.organization_members AS o
          WHERE o.organization_id = m.organization_id AND o.org_role = 'owner' AND o.user_id <> caller);
    IF owned_workspaces IS NOT NULL OR owned_organizations IS NOT NULL THEN
      RAISE EXCEPTION 'request_erasure: sole_owner' USING ERRCODE = 'SH409',
        DETAIL = format('workspaces=%s organizations=%s', coalesce(owned_workspaces, 'none'),
          coalesce(owned_organizations, 'none'));
    END IF;
  ELSE
    PERFORM app.permission_enter('request_erasure', p_workspace, caller, 'portal.manage');
    IF NOT EXISTS (SELECT 1 FROM app.portal_contacts AS c WHERE c.workspace_id = p_workspace AND c.id = p_subject) THEN
      RAISE EXCEPTION 'request_erasure: refused' USING ERRCODE = '42501';
    END IF;
  END IF;
  -- The same subject asked twice has one request: the queued one is answered again.
  SELECT e.id INTO new_id FROM app.erasure_requests AS e
    WHERE e.subject_kind = p_kind AND e.subject_id = p_subject AND e.state = 'queued' LIMIT 1;
  IF FOUND THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN new_id;
  END IF;
  -- The last admin who can still sign in cannot erase the account: the instance would be left with nobody to run it.
  IF p_kind = 'user' AND EXISTS (SELECT 1 FROM app.instance_admins AS a WHERE a.user_id = p_subject)
    AND NOT EXISTS (SELECT 1 FROM app.instance_admins AS a JOIN auth."user" AS u ON u.id = a.user_id
      WHERE a.user_id <> p_subject AND u.suspended_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM app.erasure_requests AS e WHERE e.subject_kind = 'user'
          AND e.subject_id = a.user_id AND e.state IN ('queued', 'applied', 'grace'))) THEN
    RAISE EXCEPTION 'request_erasure: last_admin' USING ERRCODE = 'SH409';
  END IF;
  -- Each of them goes with the person, past its 30 days at once, every workspace of it included.
  past := clock_timestamp() - interval '30 days 5 minutes';
  FOREACH one IN ARRAY erased LOOP
    -- An archived workspace takes no change of its archive date, so the date is cleared first.
    UPDATE app.workspaces AS w SET archived_before_deletion = w.archived_at, archived_at = NULL
      WHERE w.organization_id = one AND w.archived_at IS NOT NULL AND w.deletion_requested_at IS NULL;
    UPDATE app.workspaces AS w SET archived_at = NULL
      WHERE w.organization_id = one AND w.archived_at IS NOT NULL AND w.deletion_requested_at > past;
    UPDATE app.workspaces AS w SET deletion_requested_at = past, archived_at = past
      WHERE w.organization_id = one AND (w.deletion_requested_at IS NULL OR w.deletion_requested_at > past);
    UPDATE app.organizations AS o SET deletion_requested_at = past WHERE o.id = one;
    INSERT INTO app.erasure_requests (subject_kind, subject_id, requested_by, subject_hmac, state, created_at)
      VALUES ('organization', one, caller, p_personal_hmacs[array_position(p_personal, one)], 'grace', past);
    PERFORM app.audit_append(NULL, one, 'user', caller::text, 'organization.deletion_requested', 'organization',
      one::text, p_request_id, p_ip_hmac, jsonb_build_object('since', past));
  END LOOP;
  new_id := uuidv7();
  INSERT INTO app.erasure_requests (id, subject_kind, subject_id, workspace_id, requested_by, subject_hmac, state, created_at)
    VALUES (new_id, p_kind, p_subject, CASE WHEN p_kind = 'portal_contact' THEN p_workspace END, caller,
      p_subject_hmac, 'queued', clock_timestamp());
  SELECT w.organization_id INTO org FROM app.workspaces AS w WHERE w.id = p_workspace;
  PERFORM app.audit_append(CASE WHEN p_kind = 'portal_contact' THEN p_workspace END,
    CASE WHEN p_kind = 'portal_contact' THEN org END, 'user', caller::text, 'erasure.requested', 'erasure_request',
    new_id::text, p_request_id, p_ip_hmac, '{}'::jsonb);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN new_id;
END
$$;

ALTER FUNCTION app.request_erasure(p_kind text, p_subject uuid, p_workspace uuid, p_request_id text, p_ip_hmac bytea, p_subject_hmac bytea, p_personal uuid[], p_personal_hmacs bytea[]) OWNER TO shoutory_definer;

CREATE FUNCTION app.request_organization_deletion(p_organization uuid, p_typed_name text, p_now timestamp with time zone, p_request_id text, p_ip_hmac bytea, p_subject_hmac bytea) RETURNS timestamp with time zone
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  o record;
BEGIN
  PERFORM set_config('app.job_purpose', 'deletion_request', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' OR NOT EXISTS (
       SELECT 1 FROM app.organization_members AS m
       WHERE m.organization_id = p_organization AND m.user_id = caller AND m.org_role = 'owner') THEN
    RAISE EXCEPTION 'request_organization_deletion: refused' USING ERRCODE = '42501';
  END IF;
  SELECT x.name, x.type, x.deletion_requested_at INTO o FROM app.organizations AS x WHERE x.id = p_organization FOR UPDATE;
  IF o.type = 'personal' THEN
    RAISE EXCEPTION 'request_organization_deletion: personal_organization' USING ERRCODE = 'SH422';
  END IF;
  IF o.name IS DISTINCT FROM p_typed_name THEN
    RAISE EXCEPTION 'request_organization_deletion: typed_name_mismatch' USING ERRCODE = 'SH422';
  END IF;
  IF o.deletion_requested_at IS NULL THEN
    UPDATE app.workspaces AS x SET archived_before_deletion = x.archived_at, archived_at = NULL
      WHERE x.organization_id = p_organization AND x.archived_at IS NOT NULL AND x.deletion_requested_at IS NULL;
    UPDATE app.workspaces AS x SET deletion_requested_at = p_now, archived_at = p_now
      WHERE x.organization_id = p_organization AND x.deletion_requested_at IS NULL;
    UPDATE app.organizations AS x SET deletion_requested_at = p_now WHERE x.id = p_organization;
    INSERT INTO app.erasure_requests (subject_kind, subject_id, requested_by, subject_hmac, state, created_at)
      VALUES ('organization', p_organization, caller, p_subject_hmac, 'grace', p_now);
    PERFORM app.audit_append(NULL, p_organization, 'user', caller::text, 'organization.deletion_requested',
      'organization', p_organization::text, p_request_id, p_ip_hmac, jsonb_build_object('since', p_now));
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN coalesce(o.deletion_requested_at, p_now) + interval '30 days';
END
$$;

ALTER FUNCTION app.request_organization_deletion(p_organization uuid, p_typed_name text, p_now timestamp with time zone, p_request_id text, p_ip_hmac bytea, p_subject_hmac bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.request_user_export(p_now timestamp with time zone, p_request_id text, p_ip_hmac bytea) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  new_id constant uuid := uuidv7();
BEGIN
  PERFORM set_config('app.job_purpose', 'export_request', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'request_user_export: refused' USING ERRCODE = '42501';
  END IF;
  IF (SELECT count(*) FROM app.data_export_jobs AS j WHERE j.user_id = caller AND j.expires_at > p_now) >= 20 THEN
    RAISE EXCEPTION 'request_user_export: export_limit' USING ERRCODE = '54000';
  END IF;
  INSERT INTO app.data_export_jobs (id, scope, user_id, requested_by, state, lease_expires_at, created_at, expires_at)
    VALUES (new_id, 'user', caller, caller, 'queued', p_now + interval '10 minutes', p_now, p_now + interval '7 days');
  INSERT INTO app.outbox (type, payload) VALUES ('export.requested', jsonb_build_object('export_id', new_id));
  PERFORM app.audit_append(NULL, NULL, 'user', caller::text, 'export.requested', 'data_export', new_id::text,
    p_request_id, p_ip_hmac, '{}'::jsonb);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN new_id;
END
$$;

ALTER FUNCTION app.request_user_export(p_now timestamp with time zone, p_request_id text, p_ip_hmac bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.request_workspace_deletion(p_workspace uuid, p_typed_name text, p_now timestamp with time zone, p_request_id text, p_ip_hmac bytea, p_subject_hmac bytea) RETURNS timestamp with time zone
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  w record;
BEGIN
  PERFORM set_config('app.job_purpose', 'deletion_request', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'request_workspace_deletion: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM app.permission_enter_any('request_workspace_deletion', p_workspace, caller, 'workspace.danger');
  SELECT x.name, x.organization_id, x.deletion_requested_at, x.archived_at INTO w
    FROM app.workspaces AS x WHERE x.id = p_workspace FOR UPDATE;
  IF w.name IS DISTINCT FROM p_typed_name THEN
    RAISE EXCEPTION 'request_workspace_deletion: typed_name_mismatch' USING ERRCODE = 'SH422';
  END IF;
  IF w.deletion_requested_at IS NULL THEN
    IF w.archived_at IS NOT NULL THEN
      UPDATE app.workspaces AS x SET archived_before_deletion = x.archived_at, archived_at = NULL
        WHERE x.id = p_workspace;
    END IF;
    UPDATE app.workspaces AS x SET deletion_requested_at = p_now, archived_at = p_now WHERE x.id = p_workspace;
    INSERT INTO app.erasure_requests (subject_kind, subject_id, workspace_id, requested_by, subject_hmac, state, created_at)
      VALUES ('workspace', p_workspace, p_workspace, caller, p_subject_hmac, 'grace', p_now);
    PERFORM app.audit_append(p_workspace, w.organization_id, 'user', caller::text, 'workspace.deletion_requested',
      'workspace', p_workspace::text, p_request_id, p_ip_hmac, jsonb_build_object('since', p_now));
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN coalesce(w.deletion_requested_at, p_now) + interval '30 days';
END
$$;

ALTER FUNCTION app.request_workspace_deletion(p_workspace uuid, p_typed_name text, p_now timestamp with time zone, p_request_id text, p_ip_hmac bytea, p_subject_hmac bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.request_workspace_export(p_workspace uuid, p_now timestamp with time zone, p_request_id text, p_ip_hmac bytea) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  new_id constant uuid := uuidv7();
  org uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'export_request', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'request_workspace_export: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM app.permission_enter_any('request_workspace_export', p_workspace, caller, 'data.export');
  IF (SELECT count(*) FROM app.data_export_jobs AS j
      WHERE j.workspace_id = p_workspace AND j.expires_at > p_now) >= 20 THEN
    RAISE EXCEPTION 'request_workspace_export: export_limit' USING ERRCODE = '54000';
  END IF;
  INSERT INTO app.data_export_jobs (id, scope, workspace_id, requested_by, state, lease_expires_at, created_at, expires_at)
    VALUES (new_id, 'workspace', p_workspace, caller, 'queued', p_now + interval '10 minutes', p_now,
      p_now + interval '7 days');
  INSERT INTO app.outbox (workspace_id, type, payload)
    VALUES (p_workspace, 'export.requested', jsonb_build_object('export_id', new_id));
  SELECT w.organization_id INTO org FROM app.workspaces AS w WHERE w.id = p_workspace;
  PERFORM app.audit_append(p_workspace, org, 'user', caller::text, 'export.requested', 'data_export', new_id::text,
    p_request_id, p_ip_hmac, '{}'::jsonb);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN new_id;
END
$$;

ALTER FUNCTION app.request_workspace_export(p_workspace uuid, p_now timestamp with time zone, p_request_id text, p_ip_hmac bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.restore_organization(p_organization uuid, p_now timestamp with time zone, p_request_id text, p_ip_hmac bytea) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  requested timestamptz;
BEGIN
  PERFORM set_config('app.job_purpose', 'deletion_request', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' OR NOT EXISTS (
       SELECT 1 FROM app.organization_members AS m
       WHERE m.organization_id = p_organization AND m.user_id = caller AND m.org_role = 'owner') THEN
    RAISE EXCEPTION 'restore_organization: refused' USING ERRCODE = '42501';
  END IF;
  SELECT x.deletion_requested_at INTO requested FROM app.organizations AS x WHERE x.id = p_organization FOR UPDATE;
  -- A workspace with a deletion of its own is purged under its own lock alone, so each one is waited for too.
  PERFORM 1 FROM app.workspaces AS x WHERE x.organization_id = p_organization ORDER BY x.id FOR NO KEY UPDATE;
  -- Judged now that the locks are held, as for one workspace. Only the workspaces this cancel brings back count: one
  -- being purged for a deletion of its own stays in it.
  IF requested IS NULL OR greatest(p_now, clock_timestamp()) >= requested + interval '30 days' OR EXISTS (
       SELECT 1 FROM app.workspaces AS x
       WHERE x.organization_id = p_organization AND x.deletion_requested_at = requested
         AND x.outcomes_counted_at IS NOT NULL) THEN
    RAISE EXCEPTION 'restore_organization: not_in_grace' USING ERRCODE = 'SH409';
  END IF;
  UPDATE app.workspaces AS x SET deletion_requested_at = NULL, archived_at = NULL
    WHERE x.organization_id = p_organization AND x.deletion_requested_at = requested;
  UPDATE app.workspaces AS x SET archived_at = x.archived_before_deletion, archived_before_deletion = NULL
    WHERE x.organization_id = p_organization AND x.archived_before_deletion IS NOT NULL
      AND x.deletion_requested_at IS NULL;
  UPDATE app.organizations AS x SET deletion_requested_at = NULL WHERE x.id = p_organization;
  UPDATE app.erasure_requests AS e SET state = 'cancelled', ended_at = p_now
    WHERE e.subject_kind = 'organization' AND e.subject_id = p_organization AND e.state = 'grace';
  PERFORM app.audit_append(NULL, p_organization, 'user', caller::text, 'organization.deletion_restored',
    'organization', p_organization::text, p_request_id, p_ip_hmac, '{}'::jsonb);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.restore_organization(p_organization uuid, p_now timestamp with time zone, p_request_id text, p_ip_hmac bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.restore_workspace(p_workspace uuid, p_now timestamp with time zone, p_request_id text, p_ip_hmac bytea) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
BEGIN
  PERFORM set_config('app.job_purpose', 'deletion_request', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'restore_workspace: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM app.permission_enter_any('restore_workspace', p_workspace, caller, 'workspace.danger');
  PERFORM app.restore_workspace_rows(p_workspace, caller::text, p_now, p_request_id, p_ip_hmac);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.restore_workspace(p_workspace uuid, p_now timestamp with time zone, p_request_id text, p_ip_hmac bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.restore_workspace_rows(p_workspace uuid, p_actor text, p_now timestamp with time zone, p_request_id text, p_ip_hmac bytea) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  w record;
BEGIN
  PERFORM set_config('app.job_purpose', 'deletion_request', true);
  -- The organization first: a deletion request beside this one holds it until the workspaces it dates are committed.
  PERFORM app.tenancy_lock(p_workspace);
  SELECT x.organization_id, x.deletion_requested_at, x.outcomes_counted_at INTO w
    FROM app.workspaces AS x WHERE x.id = p_workspace FOR UPDATE;
  -- The end of the 30 days is judged now that the lock is held: a purge that held it first may have removed rows
  -- already. One that has counted this workspace's posts has, and is never undone.
  IF w.deletion_requested_at IS NULL OR w.outcomes_counted_at IS NOT NULL
     OR greatest(p_now, clock_timestamp()) >= w.deletion_requested_at + interval '30 days' THEN
    RAISE EXCEPTION 'restore_workspace: not_in_grace' USING ERRCODE = 'SH409';
  END IF;
  -- A workspace of an organization in its deletion comes back only with the organization.
  IF EXISTS (SELECT 1 FROM app.organizations AS o WHERE o.id = w.organization_id AND o.deletion_requested_at IS NOT NULL) THEN
    RAISE EXCEPTION 'restore_workspace: organization_in_deletion' USING ERRCODE = 'SH409';
  END IF;
  -- Two steps, because the guard refuses a change from one archived time to another: the grace ends, then the archive
  -- the workspace had before the request is put back.
  UPDATE app.workspaces AS x SET deletion_requested_at = NULL, archived_at = NULL WHERE x.id = p_workspace;
  UPDATE app.workspaces AS x SET archived_at = x.archived_before_deletion, archived_before_deletion = NULL
    WHERE x.id = p_workspace AND x.archived_before_deletion IS NOT NULL;
  UPDATE app.erasure_requests AS e SET state = 'cancelled', ended_at = p_now
    WHERE e.subject_kind = 'workspace' AND e.subject_id = p_workspace AND e.state = 'grace';
  PERFORM app.audit_append(p_workspace, w.organization_id, 'user', p_actor, 'workspace.deletion_restored', 'workspace',
    p_workspace::text, p_request_id, p_ip_hmac, '{}'::jsonb);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.restore_workspace_rows(p_workspace uuid, p_actor text, p_now timestamp with time zone, p_request_id text, p_ip_hmac bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.user_export_read(p_export uuid) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  j app.data_export_jobs;
  result jsonb;
BEGIN
  PERFORM set_config('app.job_purpose', 'export_run', true);
  SELECT x.* INTO j FROM app.data_export_jobs AS x WHERE x.id = p_export AND x.scope = 'user';
  IF j.id IS NULL OR j.expires_at <= clock_timestamp()
     OR NOT ((app.principal_kind() = 'user' AND caller = j.user_id)
          OR (app.principal_kind() = 'job' AND prior = 'workspace_export' AND j.state = 'generating')) THEN
    RAISE EXCEPTION 'user_export_read: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'user_export_read', true);
  SELECT jsonb_build_object(
    'profile', (SELECT jsonb_build_object('id', u.id, 'name', u.name, 'email', u.email, 'created_at', u.created_at,
      'last_sign_in_at', u.last_sign_in_at) FROM auth."user" AS u WHERE u.id = j.user_id),
    'workspace_memberships', coalesce((SELECT jsonb_agg(jsonb_build_object('workspace_id', m.workspace_id,
      'role', r.key, 'status', m.status) ORDER BY m.workspace_id)
      FROM app.workspace_members AS m JOIN app.roles AS r ON r.id = m.role_id WHERE m.user_id = j.user_id), '[]'),
    'organization_memberships', coalesce((SELECT jsonb_agg(jsonb_build_object('organization_id', m.organization_id,
      'role', m.org_role) ORDER BY m.organization_id) FROM app.organization_members AS m
      WHERE m.user_id = j.user_id), '[]'),
    'sessions', coalesce((SELECT jsonb_agg(jsonb_build_object('created_at', s.created_at, 'expires_at', s.expires_at,
      'user_agent', s.user_agent) ORDER BY s.created_at) FROM auth.session AS s WHERE s.user_id = j.user_id), '[]'),
    'audit_actions', coalesce((SELECT jsonb_agg(jsonb_build_object('at', l.at, 'action', l.action,
      'workspace_id', l.workspace_id, 'resource_kind', l.resource_kind, 'resource_id', l.resource_id)
      ORDER BY l.at, l.id) FROM (SELECT * FROM app.audit_logs AS a WHERE a.actor_kind = 'user'
        AND a.actor_ref = j.user_id::text ORDER BY a.at DESC, a.id DESC LIMIT 5000) AS l), '[]'),
    'avatar_key', 'users/' || j.user_id::text || '/avatar.webp')
  INTO result;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN result;
END
$$;

ALTER FUNCTION app.user_export_read(p_export uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.workspace_branding_save(workspace_id uuid, primary_light text, on_primary_light text, primary_dark text, on_primary_dark text, logo_media_id uuid, request_id text, ip_hmac bytea) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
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

ALTER FUNCTION app.workspace_branding_save(workspace_id uuid, primary_light text, on_primary_light text, primary_dark text, on_primary_dark text, logo_media_id uuid, request_id text, ip_hmac bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.workspace_export_claim(p_export uuid, p_workspace uuid, p_now timestamp with time zone, p_lease_seconds integer) RETURNS TABLE(scope text, workspace_id uuid, user_id uuid, generation integer)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  j app.data_export_jobs;
  taken integer;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'workspace_export' THEN
    RAISE EXCEPTION 'workspace_export_claim: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'export_run', true);
  SELECT x.* INTO j FROM app.data_export_jobs AS x WHERE x.id = p_export FOR UPDATE;
  IF FOUND AND j.expires_at > p_now AND (j.state = 'queued' OR (j.state = 'generating' AND j.lease_expires_at < p_now))
     AND j.workspace_id IS NOT DISTINCT FROM p_workspace THEN
    IF j.scope = 'workspace' AND (j.requested_by IS NULL
         OR NOT app.has_permission(j.workspace_id, j.requested_by, 'data.export')) THEN
      UPDATE app.data_export_jobs AS x SET state = 'failed', reason = 'not_permitted' WHERE x.id = p_export;
    ELSE
      UPDATE app.data_export_jobs AS x SET state = 'generating', claim_generation = x.claim_generation + 1,
        lease_expires_at = p_now + make_interval(secs => p_lease_seconds) WHERE x.id = p_export
        RETURNING x.claim_generation INTO taken;
      RETURN QUERY SELECT j.scope, j.workspace_id, j.user_id, taken;
    END IF;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.workspace_export_claim(p_export uuid, p_workspace uuid, p_now timestamp with time zone, p_lease_seconds integer) OWNER TO shoutory_definer;

CREATE FUNCTION app.workspace_export_end(p_export uuid, p_generation integer, p_ready boolean, p_reason text, p_bytes bigint, p_key text, p_now timestamp with time zone) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  held boolean;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'workspace_export' THEN
    RAISE EXCEPTION 'workspace_export_end: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'export_run', true);
  UPDATE app.data_export_jobs AS x SET state = CASE WHEN p_ready THEN 'ready' ELSE 'failed' END,
    reason = p_reason, byte_size = p_bytes, object_key = p_key, expires_at = p_now + interval '7 days'
  WHERE x.id = p_export AND x.state = 'generating' AND x.claim_generation = p_generation;
  held := FOUND;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN held;
END
$$;

ALTER FUNCTION app.workspace_export_end(p_export uuid, p_generation integer, p_ready boolean, p_reason text, p_bytes bigint, p_key text, p_now timestamp with time zone) OWNER TO shoutory_definer;

CREATE FUNCTION app.workspace_export_extend(p_export uuid, p_generation integer, p_now timestamp with time zone, p_lease_seconds integer) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  held boolean;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'workspace_export' THEN
    RAISE EXCEPTION 'workspace_export_extend: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'export_run', true);
  UPDATE app.data_export_jobs AS x SET lease_expires_at = p_now + make_interval(secs => p_lease_seconds)
  WHERE x.id = p_export AND x.state = 'generating' AND x.claim_generation = p_generation;
  held := FOUND;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN held;
END
$$;

ALTER FUNCTION app.workspace_export_extend(p_export uuid, p_generation integer, p_now timestamp with time zone, p_lease_seconds integer) OWNER TO shoutory_definer;

CREATE FUNCTION app.workspace_export_page(p_export uuid, p_workspace uuid, p_table text, p_after text, p_limit integer) RETURNS TABLE(row_key text, data jsonb)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $_$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  j app.data_export_jobs;
  cat app.tenant_data_catalog;
  keys text[];
  key_expr text;
  filter_col text;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'workspace_export' THEN
    RAISE EXCEPTION 'workspace_export_page: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'export_run', true);
  SELECT x.* INTO j FROM app.data_export_jobs AS x
    WHERE x.id = p_export AND x.workspace_id = p_workspace AND x.scope = 'workspace' AND x.state = 'generating'
      AND x.expires_at > clock_timestamp();
  SELECT c.* INTO cat FROM app.tenant_data_catalog AS c WHERE c.table_name = p_table AND c.exported;
  IF j.id IS NULL OR cat.table_name IS NULL THEN
    RAISE EXCEPTION 'workspace_export_page: refused' USING ERRCODE = '42501';
  END IF;
  SELECT array_agg(a.attname ORDER BY k.ord) INTO keys
    FROM pg_index AS i
    CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k (attnum, ord)
    JOIN pg_attribute AS a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
    WHERE i.indrelid = ('app.' || quote_ident(p_table))::regclass AND i.indisprimary;
  key_expr := CASE WHEN keys IS NULL THEN 'md5(t::text)'
    ELSE (SELECT 'concat_ws(''|'', ' || string_agg('t.' || quote_ident(c) || '::text', ', ') || ')' FROM unnest(keys) AS c) END;
  filter_col := CASE WHEN p_table = 'workspaces' THEN 'id' ELSE 'workspace_id' END;
  RETURN QUERY EXECUTE format(
    'SELECT s.k, s.d FROM (SELECT (%s) COLLATE "C" AS k, (SELECT coalesce(jsonb_object_agg(e.key, e.value), ''{}''::jsonb)
        FROM jsonb_each(to_jsonb(t)) AS e WHERE e.key = ANY ($3)) AS d FROM app.%I AS t WHERE t.%I = $1) AS s
      WHERE ($2::text IS NULL OR s.k > ($2::text COLLATE "C")) ORDER BY s.k LIMIT %s',
    key_expr, p_table, filter_col, least(greatest(coalesce(p_limit, 100), 1), 1000))
    USING p_workspace, p_after, cat.export_columns;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$_$;

ALTER FUNCTION app.workspace_export_page(p_export uuid, p_workspace uuid, p_table text, p_after text, p_limit integer) OWNER TO shoutory_definer;

CREATE FUNCTION app.workspace_export_remove(p_export uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'workspace_export' THEN
    RAISE EXCEPTION 'workspace_export_remove: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'export_sweep', true);
  DELETE FROM app.data_export_jobs AS x WHERE x.id = p_export AND x.expires_at < clock_timestamp();
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.workspace_export_remove(p_export uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.workspace_export_tables() RETURNS TABLE(table_name text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'workspace_export' THEN
    RAISE EXCEPTION 'workspace_export_tables: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'export_run', true);
  RETURN QUERY SELECT c.table_name FROM app.tenant_data_catalog AS c
    WHERE c.exported AND (c.scope = 'workspace' OR c.table_name = 'workspaces') ORDER BY c.table_name;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.workspace_export_tables() OWNER TO shoutory_definer;

CREATE FUNCTION app.workspace_exports_expired(p_now timestamp with time zone, p_limit integer) RETURNS TABLE(id uuid, object_key text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'workspace_export' THEN
    RAISE EXCEPTION 'workspace_exports_expired: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'export_sweep', true);
  RETURN QUERY SELECT e.id, e.object_key FROM app.data_export_jobs AS e WHERE e.expires_at < p_now
    ORDER BY e.expires_at, e.id LIMIT least(greatest(p_limit, 1), 500);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.workspace_exports_expired(p_now timestamp with time zone, p_limit integer) OWNER TO shoutory_definer;

RESET ROLE;
CREATE TABLE app.data_export_jobs (
    id uuid DEFAULT uuidv7() NOT NULL,
    scope text NOT NULL,
    workspace_id uuid,
    user_id uuid,
    requested_by uuid,
    state text NOT NULL,
    reason text,
    byte_size bigint,
    object_key text,
    lease_expires_at timestamp with time zone NOT NULL,
    claim_generation integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    CONSTRAINT data_export_jobs_object_key_check CHECK ((char_length(object_key) <= 256)),
    CONSTRAINT data_export_jobs_reason_check CHECK ((reason = ANY (ARRAY['lease_expired'::text, 'failed'::text, 'too_large'::text, 'not_permitted'::text]))),
    CONSTRAINT data_export_jobs_scope_check CHECK ((scope = ANY (ARRAY['workspace'::text, 'user'::text]))),
    CONSTRAINT data_export_jobs_state_check CHECK ((state = ANY (ARRAY['queued'::text, 'generating'::text, 'ready'::text, 'failed'::text]))),
    CONSTRAINT data_export_jobs_subject_check CHECK ((((scope = 'workspace'::text) AND (workspace_id IS NOT NULL) AND (user_id IS NULL)) OR ((scope = 'user'::text) AND (workspace_id IS NULL) AND (user_id IS NOT NULL))))
);

ALTER TABLE ONLY app.data_export_jobs FORCE ROW LEVEL SECURITY;

ALTER TABLE app.data_export_jobs OWNER TO shoutory_owner;

CREATE TABLE app.erasure_ledger (
    id uuid DEFAULT uuidv7() NOT NULL,
    kind text NOT NULL,
    subject_hmac bytea NOT NULL,
    pepper_version text DEFAULT nullif(current_setting('app.pepper_version', true), '')
      CONSTRAINT erasure_ledger_pepper_version_check CHECK (pepper_version ~ '^[0-9a-f]{8}$'),
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    written_at timestamp with time zone,
    CONSTRAINT erasure_ledger_kind_check CHECK ((kind = ANY (ARRAY['person'::text, 'workspace'::text, 'organization'::text]))),
    CONSTRAINT erasure_ledger_subject_hmac_check CHECK ((octet_length(subject_hmac) = 32))
);

ALTER TABLE ONLY app.erasure_ledger FORCE ROW LEVEL SECURITY;

ALTER TABLE app.erasure_ledger OWNER TO shoutory_owner;

CREATE TABLE app.erasure_requests (
    id uuid DEFAULT uuidv7() NOT NULL,
    subject_kind text NOT NULL,
    subject_id uuid NOT NULL,
    workspace_id uuid,
    requested_by uuid NOT NULL,
    subject_hmac bytea NOT NULL,
    pepper_version text DEFAULT nullif(current_setting('app.pepper_version', true), '')
      CONSTRAINT erasure_requests_pepper_version_check CHECK (pepper_version ~ '^[0-9a-f]{8}$'),
    state text NOT NULL,
    created_at timestamp with time zone NOT NULL,
    ended_at timestamp with time zone,
    CONSTRAINT erasure_requests_state_check CHECK ((state = ANY (ARRAY['queued'::text, 'applied'::text, 'grace'::text, 'cancelled'::text, 'purged'::text]))),
    CONSTRAINT erasure_requests_subject_hmac_check CHECK ((octet_length(subject_hmac) = 32)),
    CONSTRAINT erasure_requests_subject_kind_check CHECK ((subject_kind = ANY (ARRAY['user'::text, 'portal_contact'::text, 'workspace'::text, 'organization'::text])))
);

ALTER TABLE ONLY app.erasure_requests FORCE ROW LEVEL SECURITY;

ALTER TABLE app.erasure_requests OWNER TO shoutory_owner;

CREATE TABLE app.organization_branding (
    organization_id uuid NOT NULL,
    product_name text,
    primary_light text,
    on_primary_light text,
    primary_dark text,
    on_primary_dark text,
    logo_workspace_id uuid,
    logo_media_id uuid,
    sender_address text,
    sender_name text,
    sender_verified_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT organization_branding_logo_whole CHECK (((logo_workspace_id IS NULL) = (logo_media_id IS NULL))),
    CONSTRAINT organization_branding_on_primary_dark_check CHECK ((on_primary_dark ~ '^#[0-9a-f]{6}$'::text)),
    CONSTRAINT organization_branding_on_primary_light_check CHECK ((on_primary_light ~ '^#[0-9a-f]{6}$'::text)),
    CONSTRAINT organization_branding_primary_dark_check CHECK ((primary_dark ~ '^#[0-9a-f]{6}$'::text)),
    CONSTRAINT organization_branding_primary_light_check CHECK ((primary_light ~ '^#[0-9a-f]{6}$'::text)),
    CONSTRAINT organization_branding_product_name_check CHECK (((char_length(btrim(product_name)) BETWEEN 1 AND 60) AND (product_name !~ '[[:cntrl:]"\x200b-\x200f\x2028-\x202e\x2066-\x2069\xfeff]'::text))),
    CONSTRAINT organization_branding_sender_address_check CHECK (((char_length(sender_address) <= 254) AND (sender_address ~ '^[A-Za-z0-9.!#$%&''*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$'::text))),
    CONSTRAINT organization_branding_sender_name_check CHECK (((char_length(btrim(sender_name)) BETWEEN 1 AND 78) AND (sender_name !~ '[[:cntrl:]"\x200b-\x200f\x2028-\x202e\x2066-\x2069\xfeff]'::text))),
    CONSTRAINT organization_branding_verified_needs_address CHECK (((sender_verified_at IS NULL) OR (sender_address IS NOT NULL)))
);

ALTER TABLE ONLY app.organization_branding FORCE ROW LEVEL SECURITY;

ALTER TABLE app.organization_branding OWNER TO shoutory_owner;

CREATE TABLE app.tenant_data_catalog (
    table_name text NOT NULL,
    scope text NOT NULL,
    exported boolean NOT NULL,
    purged boolean NOT NULL,
    exempt_reason text,
    export_columns text[],
    purge_rank integer,
    CONSTRAINT tenant_data_catalog_columns_check CHECK (((export_columns IS NOT NULL) = exported)),
    CONSTRAINT tenant_data_catalog_disposition_check CHECK (((exempt_reason IS NOT NULL) = ((NOT exported) AND (NOT purged)))),
    CONSTRAINT tenant_data_catalog_exempt_reason_check CHECK (((char_length(exempt_reason) >= 1) AND (char_length(exempt_reason) <= 200))),
    CONSTRAINT tenant_data_catalog_scope_check CHECK ((scope = ANY (ARRAY['workspace'::text, 'organization'::text])))
);

ALTER TABLE ONLY app.tenant_data_catalog FORCE ROW LEVEL SECURITY;

ALTER TABLE app.tenant_data_catalog OWNER TO shoutory_owner;

CREATE TABLE app.workspace_branding (
    workspace_id uuid NOT NULL,
    logo_media_id uuid,
    primary_light text,
    on_primary_light text,
    primary_dark text,
    on_primary_dark text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT workspace_branding_on_primary_dark_check CHECK ((on_primary_dark ~ '^#[0-9a-f]{6}$'::text)),
    CONSTRAINT workspace_branding_on_primary_light_check CHECK ((on_primary_light ~ '^#[0-9a-f]{6}$'::text)),
    CONSTRAINT workspace_branding_primary_dark_check CHECK ((primary_dark ~ '^#[0-9a-f]{6}$'::text)),
    CONSTRAINT workspace_branding_primary_light_check CHECK ((primary_light ~ '^#[0-9a-f]{6}$'::text))
);

ALTER TABLE ONLY app.workspace_branding FORCE ROW LEVEL SECURITY;

ALTER TABLE app.workspace_branding OWNER TO shoutory_owner;

ALTER TABLE ONLY app.data_export_jobs
    ADD CONSTRAINT data_export_jobs_pkey PRIMARY KEY (id);

ALTER TABLE ONLY app.erasure_ledger
    ADD CONSTRAINT erasure_ledger_pkey PRIMARY KEY (id);

ALTER TABLE ONLY app.erasure_requests
    ADD CONSTRAINT erasure_requests_pkey PRIMARY KEY (id);

ALTER TABLE ONLY app.organization_branding
    ADD CONSTRAINT organization_branding_pkey PRIMARY KEY (organization_id);

ALTER TABLE ONLY app.tenant_data_catalog
    ADD CONSTRAINT tenant_data_catalog_pkey PRIMARY KEY (table_name);

ALTER TABLE ONLY app.workspace_branding
    ADD CONSTRAINT workspace_branding_pkey PRIMARY KEY (workspace_id);

ALTER TABLE ONLY app.data_export_jobs
    ADD CONSTRAINT data_export_jobs_requested_by_fkey FOREIGN KEY (requested_by) REFERENCES auth."user"(id) ON DELETE SET NULL;

ALTER TABLE ONLY app.data_export_jobs
    ADD CONSTRAINT data_export_jobs_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth."user"(id) ON DELETE CASCADE;

ALTER TABLE ONLY app.data_export_jobs
    ADD CONSTRAINT data_export_jobs_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES app.workspaces(id);

ALTER TABLE ONLY app.organization_branding
    ADD CONSTRAINT organization_branding_logo_fkey FOREIGN KEY (logo_workspace_id, logo_media_id) REFERENCES app.media_assets(workspace_id, id) ON DELETE SET NULL;

ALTER TABLE ONLY app.organization_branding
    ADD CONSTRAINT organization_branding_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES app.organizations(id) ON DELETE CASCADE;

ALTER TABLE ONLY app.workspace_branding
    ADD CONSTRAINT workspace_branding_logo_fkey FOREIGN KEY (workspace_id, logo_media_id) REFERENCES app.media_assets(workspace_id, id) ON DELETE SET NULL (logo_media_id);

ALTER TABLE ONLY app.workspace_branding
    ADD CONSTRAINT workspace_branding_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES app.workspaces(id) ON DELETE CASCADE;

ALTER TABLE app.data_export_jobs ENABLE ROW LEVEL SECURITY;

CREATE POLICY data_export_jobs_select ON app.data_export_jobs FOR SELECT TO shoutory_app USING (((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])) OR ((scope = 'user'::text) AND (user_id = ( SELECT app.principal_id() AS principal_id)))));

ALTER TABLE app.erasure_ledger ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.erasure_requests ENABLE ROW LEVEL SECURITY;

CREATE POLICY o_select ON app.organization_branding FOR SELECT TO shoutory_app, shoutory_worker USING ((organization_id = ( SELECT app.org() AS org)));

ALTER TABLE app.organization_branding ENABLE ROW LEVEL SECURITY;

CREATE POLICY portal_restrictive ON app.organization_branding AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY portal_restrictive ON app.workspace_branding AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

ALTER TABLE app.tenant_data_catalog ENABLE ROW LEVEL SECURITY;

CREATE POLICY w_delete ON app.workspace_branding FOR DELETE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_insert ON app.workspace_branding FOR INSERT TO shoutory_app, shoutory_worker WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_select ON app.workspace_branding FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

CREATE POLICY w_update ON app.workspace_branding FOR UPDATE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])))) WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

ALTER TABLE app.workspace_branding ENABLE ROW LEVEL SECURITY;

SET ROLE shoutory_definer;
REVOKE ALL ON FUNCTION app.apply_erasure(p_request uuid, p_now timestamp with time zone) FROM PUBLIC;
GRANT ALL ON FUNCTION app.apply_erasure(p_request uuid, p_now timestamp with time zone) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.branding_logo_lock(fname text, ws uuid, media uuid) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.branding_org_guard(fname text, org uuid) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.branding_resolved(p_ws uuid) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.branding_view(p_ws uuid) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.erase_subject(p_request uuid, p_now timestamp with time zone, p_replayed_ledger uuid) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.erasure_ledger_known(p_ids uuid[]) FROM PUBLIC;
GRANT ALL ON FUNCTION app.erasure_ledger_known(p_ids uuid[]) TO shoutory_worker;
GRANT ALL ON FUNCTION app.erasure_ledger_known(p_ids uuid[]) TO shoutory_app;

REVOKE ALL ON FUNCTION app.erasure_ledger_mark_written(p_ledger uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.erasure_ledger_mark_written(p_ledger uuid) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.erasure_ledger_read(p_ledger uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.erasure_ledger_read(p_ledger uuid) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.erasure_ledger_unwritten(p_before timestamp with time zone, p_limit integer, p_after uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.erasure_ledger_unwritten(p_before timestamp with time zone, p_limit integer, p_after uuid) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.erasure_requests_queued(p_limit integer, p_after uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.erasure_requests_queued(p_limit integer, p_after uuid) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.organization_branding_save(organization_id uuid, product_name text, primary_light text, on_primary_light text, primary_dark text, on_primary_dark text, logo_workspace_id uuid, logo_media_id uuid, sender_address text, sender_name text, request_id text, ip_hmac bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.organization_branding_save(organization_id uuid, product_name text, primary_light text, on_primary_light text, primary_dark text, on_primary_dark text, logo_workspace_id uuid, logo_media_id uuid, sender_address text, sender_name text, request_id text, ip_hmac bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.purge_due(p_now timestamp with time zone, p_limit integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.purge_due(p_now timestamp with time zone, p_limit integer) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.purge_overdue_count(p_since timestamp with time zone) FROM PUBLIC;
GRANT ALL ON FUNCTION app.purge_overdue_count(p_since timestamp with time zone) TO shoutory_app, shoutory_worker;

REVOKE ALL ON FUNCTION app.purge_organization(p_organization uuid, p_now timestamp with time zone, p_limit integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.purge_organization(p_organization uuid, p_now timestamp with time zone, p_limit integer) TO shoutory_worker;
REVOKE ALL ON FUNCTION app.purge_end_operations(p_workspace uuid, p_limit integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.purge_delete_batch(p_workspace uuid, p_limit integer) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.purge_revoke_begin(p_workspace uuid, p_age interval) FROM PUBLIC;
GRANT ALL ON FUNCTION app.purge_revoke_begin(p_workspace uuid, p_age interval) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.purge_workspace_apps(p_workspace uuid, p_now timestamp with time zone) FROM PUBLIC;
GRANT ALL ON FUNCTION app.purge_workspace_apps(p_workspace uuid, p_now timestamp with time zone) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.purge_workspace(p_workspace uuid, p_now timestamp with time zone, p_limit integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.purge_workspace(p_workspace uuid, p_now timestamp with time zone, p_limit integer) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.purge_workspace_rows(p_workspace uuid, p_now timestamp with time zone, p_ledger boolean, p_probe boolean, p_limit integer) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.replay_candidates(p_after text, p_limit integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.replay_candidates(p_after text, p_limit integer) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.replay_erase_person(p_kind text, p_subject uuid, p_workspace uuid, p_subject_hmac bytea, p_ledger uuid, p_now timestamp with time zone) FROM PUBLIC;
GRANT ALL ON FUNCTION app.replay_erase_person(p_kind text, p_subject uuid, p_workspace uuid, p_subject_hmac bytea, p_ledger uuid, p_now timestamp with time zone) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.replay_ledger_record(p_ledger uuid, p_kind text, p_subject_hmac bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.replay_ledger_record(p_ledger uuid, p_kind text, p_subject_hmac bytea) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.replay_mark_deletion(p_kind text, p_subject uuid, p_subject_hmac bytea, p_now timestamp with time zone) FROM PUBLIC;
GRANT ALL ON FUNCTION app.replay_mark_deletion(p_kind text, p_subject uuid, p_subject_hmac bytea, p_now timestamp with time zone) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.replay_ownerless_workspaces() FROM PUBLIC;
GRANT ALL ON FUNCTION app.replay_ownerless_workspaces() TO shoutory_worker;

REVOKE ALL ON FUNCTION app.replay_ownerless_organizations() FROM PUBLIC;
GRANT ALL ON FUNCTION app.replay_ownerless_organizations() TO shoutory_worker;

REVOKE ALL ON FUNCTION app.personal_organizations(p_user uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.personal_organizations(p_user uuid) TO shoutory_app, shoutory_worker;

REVOKE ALL ON FUNCTION app.request_erasure(p_kind text, p_subject uuid, p_workspace uuid, p_request_id text, p_ip_hmac bytea, p_subject_hmac bytea, p_personal uuid[], p_personal_hmacs bytea[]) FROM PUBLIC;
GRANT ALL ON FUNCTION app.request_erasure(p_kind text, p_subject uuid, p_workspace uuid, p_request_id text, p_ip_hmac bytea, p_subject_hmac bytea, p_personal uuid[], p_personal_hmacs bytea[]) TO shoutory_app;

REVOKE ALL ON FUNCTION app.request_organization_deletion(p_organization uuid, p_typed_name text, p_now timestamp with time zone, p_request_id text, p_ip_hmac bytea, p_subject_hmac bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.request_organization_deletion(p_organization uuid, p_typed_name text, p_now timestamp with time zone, p_request_id text, p_ip_hmac bytea, p_subject_hmac bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.request_user_export(p_now timestamp with time zone, p_request_id text, p_ip_hmac bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.request_user_export(p_now timestamp with time zone, p_request_id text, p_ip_hmac bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.request_workspace_deletion(p_workspace uuid, p_typed_name text, p_now timestamp with time zone, p_request_id text, p_ip_hmac bytea, p_subject_hmac bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.request_workspace_deletion(p_workspace uuid, p_typed_name text, p_now timestamp with time zone, p_request_id text, p_ip_hmac bytea, p_subject_hmac bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.request_workspace_export(p_workspace uuid, p_now timestamp with time zone, p_request_id text, p_ip_hmac bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.request_workspace_export(p_workspace uuid, p_now timestamp with time zone, p_request_id text, p_ip_hmac bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.restore_organization(p_organization uuid, p_now timestamp with time zone, p_request_id text, p_ip_hmac bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.restore_organization(p_organization uuid, p_now timestamp with time zone, p_request_id text, p_ip_hmac bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.restore_workspace(p_workspace uuid, p_now timestamp with time zone, p_request_id text, p_ip_hmac bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.restore_workspace(p_workspace uuid, p_now timestamp with time zone, p_request_id text, p_ip_hmac bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.restore_workspace_rows(p_workspace uuid, p_actor text, p_now timestamp with time zone, p_request_id text, p_ip_hmac bytea) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.user_export_read(p_export uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.user_export_read(p_export uuid) TO shoutory_app;
GRANT ALL ON FUNCTION app.user_export_read(p_export uuid) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.workspace_branding_save(workspace_id uuid, primary_light text, on_primary_light text, primary_dark text, on_primary_dark text, logo_media_id uuid, request_id text, ip_hmac bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.workspace_branding_save(workspace_id uuid, primary_light text, on_primary_light text, primary_dark text, on_primary_dark text, logo_media_id uuid, request_id text, ip_hmac bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.workspace_export_claim(p_export uuid, p_workspace uuid, p_now timestamp with time zone, p_lease_seconds integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.workspace_export_claim(p_export uuid, p_workspace uuid, p_now timestamp with time zone, p_lease_seconds integer) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.workspace_export_end(p_export uuid, p_generation integer, p_ready boolean, p_reason text, p_bytes bigint, p_key text, p_now timestamp with time zone) FROM PUBLIC;
GRANT ALL ON FUNCTION app.workspace_export_end(p_export uuid, p_generation integer, p_ready boolean, p_reason text, p_bytes bigint, p_key text, p_now timestamp with time zone) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.workspace_export_extend(p_export uuid, p_generation integer, p_now timestamp with time zone, p_lease_seconds integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.workspace_export_extend(p_export uuid, p_generation integer, p_now timestamp with time zone, p_lease_seconds integer) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.workspace_export_page(p_export uuid, p_workspace uuid, p_table text, p_after text, p_limit integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.workspace_export_page(p_export uuid, p_workspace uuid, p_table text, p_after text, p_limit integer) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.workspace_export_remove(p_export uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.workspace_export_remove(p_export uuid) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.workspace_export_tables() FROM PUBLIC;
GRANT ALL ON FUNCTION app.workspace_export_tables() TO shoutory_worker;

REVOKE ALL ON FUNCTION app.workspace_exports_expired(p_now timestamp with time zone, p_limit integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.workspace_exports_expired(p_now timestamp with time zone, p_limit integer) TO shoutory_worker;

RESET ROLE;
GRANT SELECT ON TABLE app.data_export_jobs TO shoutory_app;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE app.data_export_jobs TO shoutory_definer;

GRANT SELECT,INSERT,UPDATE ON TABLE app.erasure_ledger TO shoutory_definer;

GRANT SELECT,INSERT,UPDATE ON TABLE app.erasure_requests TO shoutory_definer;

GRANT SELECT ON TABLE app.organization_branding TO shoutory_app;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE app.organization_branding TO shoutory_definer;

GRANT SELECT ON TABLE app.tenant_data_catalog TO shoutory_definer;

GRANT SELECT ON TABLE app.workspace_branding TO shoutory_app;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE app.workspace_branding TO shoutory_definer;
