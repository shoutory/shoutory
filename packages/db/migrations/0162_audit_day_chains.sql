-- The image-side check of a day: every chain that has a head or a row on the day, with what verify needs to judge it.
-- Only the migration owner role runs it, from the command line.
SET ROLE shoutory_definer;

CREATE POLICY audit_day_chains_select ON app.audit_heads FOR SELECT TO shoutory_definer
  USING ((SELECT app.job_purpose()) = 'audit_day_chains');
CREATE POLICY audit_day_chains_select ON app.audit_logs FOR SELECT TO shoutory_definer
  USING ((SELECT app.job_purpose()) = 'audit_day_chains');

CREATE FUNCTION app.audit_day_chains(p_day date)
RETURNS TABLE (
  workspace_id uuid, has_head boolean, head_hash bytea, signature bytea, key_id text, has_rows boolean,
  first_broken uuid)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
SET statement_timeout = '10min'
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  chain record;
  head app.audit_heads;
  rows_found boolean;
  broken uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'audit_day_chains', true);
  FOR chain IN
    SELECT DISTINCT c.workspace_id FROM (
      SELECT h.workspace_id FROM app.audit_heads AS h WHERE h.day = p_day
      UNION ALL
      SELECT l.workspace_id FROM app.audit_logs AS l
      WHERE l.at >= (p_day::timestamp AT TIME ZONE 'UTC') AND l.at < ((p_day + 1)::timestamp AT TIME ZONE 'UTC')
    ) AS c
  LOOP
    SELECT * INTO head FROM app.audit_heads AS h
      WHERE h.workspace_id IS NOT DISTINCT FROM chain.workspace_id AND h.day = p_day;
    SELECT EXISTS (
      SELECT 1 FROM app.audit_logs AS l
      WHERE l.workspace_id IS NOT DISTINCT FROM chain.workspace_id
        AND l.at >= (p_day::timestamp AT TIME ZONE 'UTC') AND l.at < ((p_day + 1)::timestamp AT TIME ZONE 'UTC'))
      INTO rows_found;
    SELECT k.id INTO broken FROM app.audit_chain_check(p_day, chain.workspace_id, true) AS k LIMIT 1;
    workspace_id := chain.workspace_id;
    has_head := head.id IS NOT NULL;
    head_hash := head.head_hash;
    signature := head.signature;
    key_id := head.key_id;
    has_rows := rows_found;
    first_broken := broken;
    RETURN NEXT;
  END LOOP;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

REVOKE ALL ON FUNCTION app.audit_day_chains(date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.audit_day_chains(date) TO shoutory_owner;

RESET ROLE;
