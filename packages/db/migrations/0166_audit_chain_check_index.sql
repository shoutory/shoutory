-- The check of one workspace's chain filters the log by equality (or IS NULL for the instance chain) on workspace_id, so
-- the (workspace_id, at) index serves it; a null-safe comparison against a parameter cannot use an index. The check of
-- every chain, run from the command line, takes no filter. The purge never reads organizations, so its policy goes.
DROP POLICY purge_expired_select ON app.organizations;

SET ROLE shoutory_definer;

CREATE OR REPLACE FUNCTION app.audit_chain_check(day date, only_workspace uuid DEFAULT NULL, scoped boolean DEFAULT false)
RETURNS TABLE (id uuid, at timestamptz, workspace_id uuid)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  -- Fixed fragments only; the day and the workspace travel as parameters.
  chain_filter constant text := CASE
    WHEN NOT audit_chain_check.scoped THEN 'true'
    WHEN audit_chain_check.only_workspace IS NULL THEN 'l.workspace_id IS NULL'
    ELSE 'l.workspace_id = $2' END;
BEGIN
  PERFORM set_config('app.job_purpose', 'audit_chain_check', true);
  RETURN QUERY EXECUTE format($q$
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
        ON h.day = $1 AND h.workspace_id IS NOT DISTINCT FROM l.workspace_id
      WHERE l.at >= ($1::timestamp AT TIME ZONE 'UTC')
        AND l.at < (($1 + 1)::timestamp AT TIME ZONE 'UTC')
        AND %s
      WINDOW w AS (PARTITION BY l.workspace_id ORDER BY l.at, l.id))
    SELECT c.id, c.at, c.workspace_id FROM chain AS c
    WHERE c.bad_hash OR c.bad_head OR c.prev_hash IS DISTINCT FROM coalesce(c.before, decode(repeat('00', 32), 'hex'))
    ORDER BY c.at, c.id LIMIT 1$q$, chain_filter) USING audit_chain_check.day, audit_chain_check.only_workspace;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

RESET ROLE;
