-- The close job now lists unsigned heads page by page from where the last page ended, so heads that cannot be signed
-- (a broken day, one already closed by an object) never hide newer days, and it asks whether a day's chain holds before
-- signing it.
SET ROLE shoutory_definer;

DROP FUNCTION app.audit_heads_unsigned(date, integer);

CREATE FUNCTION app.audit_heads_unsigned(p_cutoff date, p_limit integer, p_after_day date, p_after_workspace uuid)
RETURNS TABLE (workspace_id uuid, day date, head_hash bytea)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  zero constant uuid := '00000000-0000-0000-0000-000000000000';
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'audit_head_close' THEN
    RAISE EXCEPTION 'audit_heads_unsigned refuses this caller' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT h.workspace_id, h.day, h.head_hash FROM app.audit_heads AS h
    WHERE h.signature IS NULL AND h.day <= p_cutoff
      AND (p_after_day IS NULL
        OR (h.day, coalesce(h.workspace_id, zero)) > (p_after_day, coalesce(p_after_workspace, zero)))
    ORDER BY h.day, coalesce(h.workspace_id, zero)
    LIMIT least(greatest(p_limit, 1), 5000);
END
$$;

-- The first row of the day's chain that does not hold, or none.
CREATE FUNCTION app.audit_head_check(p_workspace uuid, p_day date)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
SET statement_timeout = '10s'
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  broken uuid;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'audit_head_close' THEN
    RAISE EXCEPTION 'audit_head_check refuses this caller' USING ERRCODE = '42501';
  END IF;
  SELECT c.id INTO broken FROM app.audit_chain_check(p_day, p_workspace, true) AS c LIMIT 1;
  RETURN broken;
END
$$;

REVOKE ALL ON FUNCTION app.audit_heads_unsigned(date, integer, date, uuid),
  app.audit_head_check(uuid, date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.audit_heads_unsigned(date, integer, date, uuid),
  app.audit_head_check(uuid, date) TO shoutory_worker;

RESET ROLE;
