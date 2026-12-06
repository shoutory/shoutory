-- The retention in force for a workspace, the cut-off date that follows from it, the chain check of one workspace,
-- and the facts verify needs about one workspace-day. The signature and the object outside the database are checked
-- by the API, which holds the public keys.
CREATE POLICY audit_retention_select ON app.workspaces FOR SELECT TO shoutory_definer
  USING ((SELECT app.job_purpose()) = 'audit_retention');
CREATE POLICY audit_retention_select ON app.organizations FOR SELECT TO shoutory_definer
  USING ((SELECT app.job_purpose()) = 'audit_retention');

-- The log and its heads belong to the definer role, so their policies are made by that role.
SET ROLE shoutory_definer;

CREATE POLICY audit_verify_select ON app.audit_heads FOR SELECT TO shoutory_definer
  USING ((SELECT app.job_purpose()) = 'audit_verify');
CREATE POLICY audit_verify_select ON app.audit_logs FOR SELECT TO shoutory_definer
  USING ((SELECT app.job_purpose()) = 'audit_verify');

-- The greater of the workspace's own window and its organization's floor, in months. A caller reaches only a workspace
-- of its own context; the retention job may ask about any.
CREATE FUNCTION app.audit_effective_retention(p_workspace uuid)
RETURNS integer
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  months integer;
BEGIN
  IF NOT (coalesce(p_workspace = ANY (app.ws_ids()), false) OR app.principal_kind() = 'job'
          OR prior = 'purge_expired') THEN
    RAISE EXCEPTION 'audit_effective_retention refuses this caller' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'audit_retention', true);
  SELECT greatest(w.audit_retention_months, o.audit_retention_floor_months) INTO months
  FROM app.workspaces AS w JOIN app.organizations AS o ON o.id = w.organization_id
  WHERE w.id = p_workspace;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN months;
END
$$;

-- The first UTC day still inside the window; an earlier day is hidden and cannot be verified or exported.
CREATE FUNCTION app.audit_retention_cutoff(p_workspace uuid, p_now timestamptz)
RETURNS date
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
  SELECT ((p_now AT TIME ZONE 'UTC')::date - make_interval(months => app.audit_effective_retention(p_workspace)))::date
$$;

-- Replaces the one-argument check: the same hash and head rules, now optionally for one workspace's chain.
DROP FUNCTION app.audit_chain_check(date);
CREATE FUNCTION app.audit_chain_check(day date, only_workspace uuid DEFAULT NULL, scoped boolean DEFAULT false)
RETURNS TABLE (id uuid, at timestamptz, workspace_id uuid)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'audit_chain_check', true);
  RETURN QUERY
    WITH chain AS (
      SELECT l.id, l.at, l.workspace_id, l.prev_hash,
        lag(l.hash) OVER w AS before,
        -- The last row of a chain must carry the hash its head holds, when that head belongs to this day: a removed
        -- last row or a head moved by hand shows here.
        (row_number() OVER (PARTITION BY l.workspace_id ORDER BY l.at DESC, l.id DESC) = 1
          AND h.head_hash IS NOT NULL AND l.hash IS DISTINCT FROM h.head_hash) AS bad_head,
        l.hash IS DISTINCT FROM sha256(l.prev_hash || convert_to(jsonb_build_array(
          l.id, l.workspace_id, l.organization_id, (extract(epoch FROM l.at) * 1000000)::bigint, l.actor_kind,
          l.actor_ref, l.action, l.resource_kind, l.resource_id, l.request_id, encode(l.ip_hmac, 'hex'),
          l.metadata)::text, 'UTF8')) AS bad_hash
      FROM app.audit_logs AS l
      LEFT JOIN app.audit_heads AS h
        ON h.day = audit_chain_check.day AND h.workspace_id IS NOT DISTINCT FROM l.workspace_id
      WHERE l.at >= (audit_chain_check.day::timestamp AT TIME ZONE 'UTC')
        AND l.at < ((audit_chain_check.day + 1)::timestamp AT TIME ZONE 'UTC')
        AND (NOT audit_chain_check.scoped OR l.workspace_id IS NOT DISTINCT FROM audit_chain_check.only_workspace)
      WINDOW w AS (PARTITION BY l.workspace_id ORDER BY l.at, l.id))
    SELECT c.id, c.at, c.workspace_id FROM chain AS c
    WHERE c.bad_hash OR c.bad_head OR c.prev_hash IS DISTINCT FROM coalesce(c.before, decode(repeat('00', 32), 'hex'))
    ORDER BY c.at, c.id LIMIT 1;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- What verify needs for one workspace-day: the stored head and signature, whether any row exists, and the first row
-- whose hash or link does not hold. The call is bounded in time.
CREATE FUNCTION app.audit_verify_day(p_workspace uuid, p_day date)
RETURNS TABLE (
  has_head boolean, head_hash bytea, signature bytea, alg text, key_id text, has_rows boolean, first_broken uuid)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
SET statement_timeout = '10s'
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  head app.audit_heads;
  rows_found boolean;
  broken uuid;
BEGIN
  IF NOT coalesce(p_workspace = ANY (app.ws_ids()), false) THEN
    RAISE EXCEPTION 'audit_verify_day refuses this caller' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'audit_verify', true);
  SELECT * INTO head FROM app.audit_heads AS h WHERE h.workspace_id = p_workspace AND h.day = p_day;
  SELECT EXISTS (
    SELECT 1 FROM app.audit_logs AS l
    WHERE l.workspace_id = p_workspace AND l.at >= (p_day::timestamp AT TIME ZONE 'UTC')
      AND l.at < ((p_day + 1)::timestamp AT TIME ZONE 'UTC')) INTO rows_found;
  SELECT c.id INTO broken FROM app.audit_chain_check(p_day, p_workspace, true) AS c LIMIT 1;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN QUERY SELECT head.id IS NOT NULL, head.head_hash, head.signature, head.alg, head.key_id, rows_found, broken;
END
$$;

REVOKE ALL ON FUNCTION app.audit_effective_retention(uuid), app.audit_retention_cutoff(uuid, timestamptz),
  app.audit_chain_check(date, uuid, boolean), app.audit_verify_day(uuid, date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.audit_effective_retention(uuid), app.audit_retention_cutoff(uuid, timestamptz)
  TO shoutory_app, shoutory_worker;
GRANT EXECUTE ON FUNCTION app.audit_verify_day(uuid, date) TO shoutory_app;
GRANT EXECUTE ON FUNCTION app.audit_chain_check(date, uuid, boolean) TO shoutory_owner;

RESET ROLE;
