-- The usage screen also reads today's credits by feature, in the same statement as the total.

SET ROLE shoutory_definer;

CREATE OR REPLACE FUNCTION app.ai_settings_view(p_ws uuid) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  zone text;
  today date;
  seen jsonb;
BEGIN
  PERFORM set_config('app.job_purpose', 'ai_settings_view', true);
  PERFORM app.ai_settings_caller(p_ws);
  SELECT w.default_tz INTO zone FROM app.workspaces AS w WHERE w.id = p_ws;
  today := (clock_timestamp() AT TIME ZONE zone)::date;
  SELECT jsonb_build_object(
    'ai_enabled', coalesce(s.ai_enabled, true), 'daily_credit_cap', coalesce(s.daily_credit_cap, 5000000),
    'provider_kind', s.provider_kind, 'host_entry_id', s.host_entry_id, 'model', s.model, 'day', today, 'zone', zone,
    -- The chosen server's address, also once no key serves it.
    'server', (SELECT jsonb_build_object('scheme', h.scheme, 'host', h.host, 'port', h.port, 'base_path', h.base_path)
      FROM app.ai_host_allowlist AS h WHERE h.id = s.host_entry_id),
    'used_credits',coalesce((SELECT n.credits_used FROM app.ai_workspace_counters AS n
      WHERE n.workspace_id = p_ws AND n.day = today), 0),
    -- Counted as the total is: an open call by its reserve, a settled one by what was booked for it.
    'by_feature', coalesce((SELECT jsonb_object_agg(f.purpose, f.credits)
      FROM (SELECT c.purpose,
              sum(CASE WHEN c.state = 'open' THEN c.reserved_credits ELSE c.booked_credits END) AS credits
            FROM app.ai_calls AS c WHERE c.workspace_id = p_ws AND c.day = today
            GROUP BY c.purpose) AS f
      WHERE f.credits > 0), '{}'::jsonb),
    'providers', coalesce((SELECT jsonb_agg(jsonb_build_object('provider_kind', k.provider_kind,
          'host_entry_id', k.host_entry_id, 'source', k.source, 'server', CASE WHEN h.id IS NOT NULL THEN
            jsonb_build_object('scheme', h.scheme, 'host', h.host, 'port', h.port, 'base_path', h.base_path) END)
          ORDER BY k.provider_kind, h.host, k.host_entry_id)
      FROM (SELECT c.provider_kind, c.host_entry_id,
              CASE WHEN bool_or(c.workspace_id = p_ws) THEN 'workspace' ELSE 'org' END AS source
            FROM app.ai_credentials AS c
            JOIN app.workspaces AS w ON w.id = p_ws AND w.organization_id = c.organization_id
            WHERE c.revoked_at IS NULL AND (c.workspace_id = p_ws OR (c.workspace_id IS NULL AND EXISTS (
              SELECT 1 FROM app.ai_credential_workspaces AS g WHERE g.credential_id = c.id AND g.workspace_id = p_ws)))
            GROUP BY c.provider_kind, c.host_entry_id) AS k
      LEFT JOIN app.ai_host_allowlist AS h ON h.id = k.host_entry_id
      WHERE h.id IS NULL OR h.state = 'active'), '[]'::jsonb))
    INTO seen
    FROM (SELECT p_ws AS id) AS asked LEFT JOIN app.workspace_ai_settings AS s ON s.workspace_id = asked.id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN seen;
END
$$;

RESET ROLE;

INSERT INTO app.definer_purposes (table_name, command, purpose, check_allowed) VALUES
  ('ai_calls', 'select', 'ai_settings_view', false);

CALL app.rebuild_definer_policies('ai_calls');
