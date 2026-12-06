-- The daily close job lists the heads of days that ended and are not signed yet, and stores a signature only on a
-- head that still holds the hash that was signed and has no signature. A head with a signature is never rewritten.
SET ROLE shoutory_definer;

CREATE POLICY audit_head_close_select ON app.audit_heads FOR SELECT TO shoutory_definer
  USING ((SELECT app.job_purpose()) = 'audit_head_close');
CREATE POLICY audit_head_close_update ON app.audit_heads FOR UPDATE TO shoutory_definer
  USING ((SELECT app.job_purpose()) = 'audit_head_close')
  WITH CHECK ((SELECT app.job_purpose()) = 'audit_head_close');

CREATE FUNCTION app.audit_heads_unsigned(p_cutoff date, p_limit integer)
RETURNS TABLE (workspace_id uuid, day date, head_hash bytea)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'audit_head_close' THEN
    RAISE EXCEPTION 'audit_heads_unsigned refuses this caller' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT h.workspace_id, h.day, h.head_hash FROM app.audit_heads AS h
    WHERE h.signature IS NULL AND h.day <= p_cutoff
    ORDER BY h.day, h.workspace_id NULLS FIRST
    LIMIT least(greatest(p_limit, 1), 5000);
END
$$;

CREATE FUNCTION app.audit_head_sign(
  p_workspace uuid, p_day date, p_head bytea, p_signature bytea, p_alg text, p_key_id text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'audit_head_close' THEN
    RAISE EXCEPTION 'audit_head_sign refuses this caller' USING ERRCODE = '42501';
  END IF;
  UPDATE app.audit_heads AS h SET signature = p_signature, alg = p_alg, key_id = p_key_id
  WHERE h.workspace_id IS NOT DISTINCT FROM p_workspace AND h.day = p_day AND h.head_hash = p_head
    AND h.signature IS NULL;
  RETURN FOUND;
END
$$;

REVOKE ALL ON FUNCTION app.audit_heads_unsigned(date, integer),
  app.audit_head_sign(uuid, date, bytea, bytea, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.audit_heads_unsigned(date, integer),
  app.audit_head_sign(uuid, date, bytea, bytea, text, text) TO shoutory_worker;

RESET ROLE;
