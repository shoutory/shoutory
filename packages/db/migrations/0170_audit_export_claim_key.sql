-- Each claim of an export writes its own file, so a run whose claim was taken over can neither overwrite nor delete the
-- file the row now names. A run ends the export only while the row still names the file it wrote, and the sweep keeps
-- exactly the files that rows name.
ALTER TABLE app.audit_exports ADD COLUMN attempts integer NOT NULL DEFAULT 0;

SET ROLE shoutory_definer;

CREATE OR REPLACE FUNCTION app.audit_export_claim(p_export uuid, p_workspace uuid, p_now timestamptz, p_lease_seconds integer)
RETURNS TABLE (from_day date, to_day date, object_key text)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  e app.audit_exports;
  allowed boolean;
  claimed text;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'audit_export' THEN
    RAISE EXCEPTION 'audit_export_claim: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'audit_export_claim', true);
  SELECT x.* INTO e FROM app.audit_exports AS x WHERE x.id = p_export AND x.workspace_id = p_workspace FOR UPDATE;
  IF FOUND AND (e.state = 'queued' OR (e.state = 'generating' AND e.lease_expires_at < p_now)) THEN
    SELECT EXISTS (
        SELECT 1 FROM app.workspace_members AS m JOIN app.roles AS r ON r.id = m.role_id
        WHERE m.workspace_id = p_workspace AND m.user_id = e.requested_by AND m.status = 'active'
          AND 'audit.read' = ANY (r.permissions))
      OR EXISTS (
        SELECT 1 FROM app.workspaces AS w JOIN app.organization_members AS om ON om.organization_id = w.organization_id
        WHERE w.id = p_workspace AND om.user_id = e.requested_by AND om.org_role IN ('owner', 'admin'))
      INTO allowed;
    IF NOT allowed THEN
      UPDATE app.audit_exports AS x SET state = 'failed', reason = 'not_permitted' WHERE x.id = p_export;
    ELSE
      claimed := 'audit-exports/' || p_workspace::text || '/' || p_export::text || '-' || (e.attempts + 1)::text
        || '.csv';
      UPDATE app.audit_exports AS x SET state = 'generating', attempts = e.attempts + 1, object_key = claimed,
        lease_expires_at = p_now + make_interval(secs => p_lease_seconds) WHERE x.id = p_export;
      RETURN QUERY SELECT e.from_day, e.to_day, claimed;
    END IF;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

DROP FUNCTION app.audit_export_end(uuid, uuid, boolean, text, integer, bigint, text, timestamptz);
CREATE FUNCTION app.audit_export_end(
  p_export uuid, p_workspace uuid, p_claimed text, p_ready boolean, p_reason text, p_rows integer, p_bytes bigint,
  p_expires_at timestamptz)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  held boolean;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'audit_export' THEN
    RAISE EXCEPTION 'audit_export_end: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'audit_export_end', true);
  UPDATE app.audit_exports AS x SET state = CASE WHEN p_ready THEN 'ready' ELSE 'failed' END, reason = p_reason,
    row_count = p_rows, byte_size = p_bytes, object_key = CASE WHEN p_ready THEN x.object_key END,
    expires_at = p_expires_at
  WHERE x.id = p_export AND x.workspace_id = p_workspace AND x.state = 'generating' AND x.object_key = p_claimed;
  held := FOUND;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN held;
END
$$;

DROP FUNCTION app.audit_exports_present(uuid[]);
-- Of the keys named, those a row names.
CREATE FUNCTION app.audit_export_keys_named(p_keys text[])
RETURNS TABLE (object_key text)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'audit_export' THEN
    RAISE EXCEPTION 'audit_export_keys_named: refused' USING ERRCODE = '42501';
  END IF;
  IF cardinality(p_keys) > 1000 THEN
    RAISE EXCEPTION 'audit_export_keys_named takes at most 1000 keys' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'audit_export_sweep', true);
  RETURN QUERY SELECT e.object_key FROM app.audit_exports AS e WHERE e.object_key = ANY (p_keys);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

REVOKE ALL ON FUNCTION app.audit_export_end(uuid, uuid, text, boolean, text, integer, bigint, timestamptz),
  app.audit_export_keys_named(text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.audit_export_end(uuid, uuid, text, boolean, text, integer, bigint, timestamptz),
  app.audit_export_keys_named(text[]) TO shoutory_worker;

RESET ROLE;
