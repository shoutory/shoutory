-- A workspace's audit export: one request at a time, built by a job into a file in storage, kept for 7 days. The
-- rows are written only by the definers below; the workspace reads them through row security.
CREATE TABLE app.audit_exports (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id) ON DELETE CASCADE,
  requested_by uuid NOT NULL REFERENCES auth."user" (id) ON DELETE CASCADE,
  from_day date NOT NULL,
  to_day date NOT NULL,
  state text NOT NULL CHECK (state IN ('queued', 'generating', 'ready', 'failed')),
  reason text CHECK (reason IN ('limit_reached', 'not_permitted', 'lease_expired', 'failed')),
  row_count integer,
  byte_size bigint,
  object_key text CHECK (char_length(object_key) <= 256),
  lease_expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL,
  expires_at timestamptz,
  CONSTRAINT audit_exports_days_ordered CHECK (to_day >= from_day)
);
-- shoutory:accepted-lock new empty table in this file
CREATE UNIQUE INDEX audit_exports_in_flight_key ON app.audit_exports (workspace_id)
  WHERE state IN ('queued', 'generating');
-- shoutory:accepted-lock new empty table in this file
CREATE INDEX audit_exports_expiry_idx ON app.audit_exports (expires_at) WHERE state = 'ready';
-- shoutory:accepted-lock new empty table in this file
CREATE INDEX audit_exports_requested_by_idx ON app.audit_exports (requested_by);
SELECT app.apply_rls_template('app.audit_exports'::regclass, 'A');
GRANT SELECT ON app.audit_exports TO shoutory_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON app.audit_exports TO shoutory_definer;

CALL app.grant_purposes('audit_exports', 'SELECT', ARRAY['audit_export_request', 'audit_export_claim',
  'audit_export_page', 'audit_export_end', 'audit_export_sweep']);
CALL app.grant_purposes('audit_exports', 'INSERT', ARRAY['audit_export_request']);
CALL app.grant_purposes('audit_exports', 'UPDATE', ARRAY['audit_export_request', 'audit_export_claim',
  'audit_export_end']);
CALL app.grant_purposes('audit_exports', 'DELETE', ARRAY['audit_export_sweep']);
CALL app.grant_purposes('workspaces', 'SELECT', ARRAY['audit_export_request', 'audit_export_claim']);
CALL app.grant_purposes('workspaces', 'UPDATE', ARRAY['audit_export_request']);
CALL app.grant_purposes('organizations', 'SELECT', ARRAY['audit_export_request', 'audit_export_claim']);
CALL app.grant_purposes('organizations', 'UPDATE', ARRAY['audit_export_request']);
CALL app.grant_purposes('workspace_members', 'SELECT', ARRAY['audit_export_request', 'audit_export_claim']);
CALL app.grant_purposes('organization_members', 'SELECT', ARRAY['audit_export_request', 'audit_export_claim']);
CALL app.grant_purposes('roles', 'SELECT', ARRAY['audit_export_request', 'audit_export_claim']);

SET ROLE shoutory_definer;

CREATE POLICY audit_export_request_select ON app.audit_logs FOR SELECT TO shoutory_definer
  USING ((SELECT app.job_purpose()) = 'audit_export_request');
CREATE POLICY audit_export_page_select ON app.audit_logs FOR SELECT TO shoutory_definer
  USING ((SELECT app.job_purpose()) = 'audit_export_page');
CREATE POLICY audit_export_request_insert ON app.outbox FOR INSERT TO shoutory_definer
  WITH CHECK ((SELECT app.job_purpose()) = 'audit_export_request');

-- Admins and owners may export. The range is at most 366 days inside the retention window and at most `p_cap` rows
-- (counted one past the cap), a stuck request stops holding the slot when its lease ends, and the work itself is a
-- job that carries the export id only.
CREATE FUNCTION app.audit_export_request(
  p_workspace uuid, p_from date, p_to date, p_now timestamptz, p_cap integer, p_lease_seconds integer,
  p_request_id text, p_ip_hmac bytea)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  new_id constant uuid := uuidv7();
  org uuid;
  counted integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'audit_export_request', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'audit_export_request: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM app.tenancy_enter('audit_export_request', p_workspace, caller, 4);
  IF p_from IS NULL OR p_to IS NULL OR p_to < p_from OR p_to - p_from > 365
     OR p_from < app.audit_retention_cutoff(p_workspace, p_now) THEN
    RAISE EXCEPTION 'audit_export_request: out_of_bounds' USING ERRCODE = '22023';
  END IF;
  UPDATE app.audit_exports AS e SET state = 'failed', reason = 'lease_expired'
    WHERE e.workspace_id = p_workspace AND e.state IN ('queued', 'generating') AND e.lease_expires_at < p_now;
  IF EXISTS (SELECT 1 FROM app.audit_exports AS e
             WHERE e.workspace_id = p_workspace AND e.state IN ('queued', 'generating')) THEN
    RAISE EXCEPTION 'audit_export_request: in_progress' USING ERRCODE = 'SH409';
  END IF;
  SELECT count(*) INTO counted FROM (
    SELECT 1 FROM app.audit_logs AS l
    WHERE l.workspace_id = p_workspace AND l.at >= (p_from::timestamp AT TIME ZONE 'UTC')
      AND l.at < ((p_to + 1)::timestamp AT TIME ZONE 'UTC')
    LIMIT p_cap + 1) AS s;
  IF counted > p_cap THEN
    RAISE EXCEPTION 'audit_export_request: too_many_rows' USING ERRCODE = '54000';
  END IF;
  INSERT INTO app.audit_exports (id, workspace_id, requested_by, from_day, to_day, state, lease_expires_at, created_at)
    VALUES (new_id, p_workspace, caller, p_from, p_to, 'queued', p_now + make_interval(secs => p_lease_seconds),
      p_now);
  INSERT INTO app.outbox (workspace_id, type, payload)
    VALUES (p_workspace, 'audit.export_requested', jsonb_build_object('export_id', new_id));
  SELECT w.organization_id INTO org FROM app.workspaces AS w WHERE w.id = p_workspace;
  PERFORM app.audit_append(p_workspace, org, 'user', caller::text, 'audit.export_requested', 'audit_export',
    new_id::text, p_request_id, p_ip_hmac, jsonb_build_object('from', p_from, 'to', p_to));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN new_id;
END
$$;

-- The job takes the export if it is queued (or its lease ended) and re-reads that the person who asked still may.
CREATE FUNCTION app.audit_export_claim(p_export uuid, p_workspace uuid, p_now timestamptz, p_lease_seconds integer)
RETURNS TABLE (from_day date, to_day date)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  e app.audit_exports;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'audit_export' THEN
    RAISE EXCEPTION 'audit_export_claim: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'audit_export_claim', true);
  SELECT x.* INTO e FROM app.audit_exports AS x WHERE x.id = p_export AND x.workspace_id = p_workspace FOR UPDATE;
  IF FOUND AND (e.state = 'queued' OR (e.state = 'generating' AND e.lease_expires_at < p_now)) THEN
    IF app.tenancy_rank(p_workspace, e.requested_by) < 4 THEN
      UPDATE app.audit_exports AS x SET state = 'failed', reason = 'not_permitted' WHERE x.id = p_export;
    ELSE
      UPDATE app.audit_exports AS x SET state = 'generating',
        lease_expires_at = p_now + make_interval(secs => p_lease_seconds) WHERE x.id = p_export;
      RETURN QUERY SELECT e.from_day, e.to_day;
    END IF;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- One batch of the export's rows in time order, after the last row the job wrote.
CREATE FUNCTION app.audit_export_page(
  p_export uuid, p_workspace uuid, p_after_at timestamptz, p_after_id uuid, p_limit integer)
RETURNS TABLE (
  id uuid, at timestamptz, actor_kind text, actor_ref text, actor_name text, actor_deleted boolean, action text,
  resource_kind text, resource_id text, request_id text, metadata jsonb)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  e app.audit_exports;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'audit_export' THEN
    RAISE EXCEPTION 'audit_export_page: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'audit_export_page', true);
  SELECT x.* INTO e FROM app.audit_exports AS x
    WHERE x.id = p_export AND x.workspace_id = p_workspace AND x.state = 'generating';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'audit_export_page: refused' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT l.id, l.at, l.actor_kind, l.actor_ref, u.name,
      (l.actor_kind = 'user' AND u.id IS NULL
        AND l.actor_ref ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
      l.action, l.resource_kind, l.resource_id, l.request_id, l.metadata
    FROM app.audit_logs AS l
    LEFT JOIN auth."user" AS u ON l.actor_kind = 'user' AND u.id::text = l.actor_ref
    WHERE l.workspace_id = p_workspace AND l.at >= (e.from_day::timestamp AT TIME ZONE 'UTC')
      AND l.at < ((e.to_day + 1)::timestamp AT TIME ZONE 'UTC')
      AND (p_after_at IS NULL OR l.at > p_after_at OR (l.at = p_after_at AND l.id > p_after_id))
    ORDER BY l.at, l.id
    LIMIT least(greatest(p_limit, 1), 5000);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

CREATE FUNCTION app.audit_export_end(
  p_export uuid, p_workspace uuid, p_ready boolean, p_reason text, p_rows integer, p_bytes bigint, p_key text,
  p_expires_at timestamptz)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'audit_export' THEN
    RAISE EXCEPTION 'audit_export_end: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'audit_export_end', true);
  UPDATE app.audit_exports AS x SET state = CASE WHEN p_ready THEN 'ready' ELSE 'failed' END, reason = p_reason,
    row_count = p_rows, byte_size = p_bytes, object_key = p_key, expires_at = p_expires_at
  WHERE x.id = p_export AND x.workspace_id = p_workspace AND x.state = 'generating';
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- The exports whose file is due to go: ready past their time, and failed ones a week old.
CREATE FUNCTION app.audit_exports_expired(p_now timestamptz, p_limit integer)
RETURNS TABLE (id uuid, workspace_id uuid, object_key text)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'audit_export' THEN
    RAISE EXCEPTION 'audit_exports_expired: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'audit_export_sweep', true);
  RETURN QUERY
    SELECT e.id, e.workspace_id, e.object_key FROM app.audit_exports AS e
    WHERE (e.state = 'ready' AND e.expires_at < p_now)
      OR (e.state = 'failed' AND e.created_at < p_now - interval '7 days')
    ORDER BY e.id LIMIT least(greatest(p_limit, 1), 500);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

CREATE FUNCTION app.audit_export_remove(p_export uuid, p_workspace uuid)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'audit_export' THEN
    RAISE EXCEPTION 'audit_export_remove: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'audit_export_sweep', true);
  DELETE FROM app.audit_exports AS x WHERE x.id = p_export AND x.workspace_id = p_workspace;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

REVOKE ALL ON FUNCTION app.audit_export_request(uuid, date, date, timestamptz, integer, integer, text, bytea),
  app.audit_export_claim(uuid, uuid, timestamptz, integer),
  app.audit_export_page(uuid, uuid, timestamptz, uuid, integer),
  app.audit_export_end(uuid, uuid, boolean, text, integer, bigint, text, timestamptz),
  app.audit_exports_expired(timestamptz, integer), app.audit_export_remove(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.audit_export_request(uuid, date, date, timestamptz, integer, integer, text, bytea)
  TO shoutory_app;
GRANT EXECUTE ON FUNCTION app.audit_export_claim(uuid, uuid, timestamptz, integer),
  app.audit_export_page(uuid, uuid, timestamptz, uuid, integer),
  app.audit_export_end(uuid, uuid, boolean, text, integer, bigint, text, timestamptz),
  app.audit_exports_expired(timestamptz, integer), app.audit_export_remove(uuid, uuid) TO shoutory_worker;

RESET ROLE;
