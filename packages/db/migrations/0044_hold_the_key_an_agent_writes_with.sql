-- An agent's write read its key without a lock, so the key could end while the write was still open: the closing of the
-- agent's requests then ran before the write's request was there, and that request stayed open. Every agent write now
-- holds the row of the key or the app grant it writes with. The ending waits for the write and sees its request; a
-- write that comes after the ending is refused.

-- The lock needs an update policy on both tables; no row is changed under it.
INSERT INTO app.definer_purposes (table_name, command, purpose, check_allowed) VALUES
  ('api_keys', 'update', 'approval_core', false),
  ('oauth_workspace_grants', 'update', 'approval_core', false)
  ON CONFLICT ON CONSTRAINT definer_purposes_pkey DO NOTHING;

CALL app.rebuild_definer_policies('api_keys');
CALL app.rebuild_definer_policies('oauth_workspace_grants');

SET LOCAL check_function_bodies = false;

SET ROLE shoutory_definer;

-- A change of an agent's policy waits for what the agent is spending under it, and the end of its key or grant waits
-- for what it is writing. Nothing is locked for anyone else. The key or grant ranks before the policy.
CREATE OR REPLACE FUNCTION app.agent_policy_hold(p_ws uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  live boolean;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'service' THEN
    RETURN;
  END IF;
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  PERFORM 1 FROM app.api_keys AS k WHERE k.id = app.principal_id() AND k.revoked_at IS NULL FOR SHARE;
  live := FOUND;
  IF NOT live THEN
    PERFORM 1 FROM app.oauth_workspace_grants AS g
      WHERE g.id = app.principal_id() AND g.revoked_at IS NULL FOR SHARE;
    live := FOUND;
  END IF;
  IF NOT live THEN
    RAISE EXCEPTION 'agent_policy_hold: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM app.agent_policies AS x
    WHERE x.workspace_id = p_ws AND (x.api_key_id = app.principal_id() OR x.oauth_grant_id = app.principal_id())
    FOR SHARE;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

RESET ROLE;
