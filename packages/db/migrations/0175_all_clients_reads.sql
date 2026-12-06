-- What the all-clients screens read across the workspaces the caller reaches. Each function filters by the reach the
-- transaction carries and takes no workspace list from the caller.
CALL app.grant_purposes('channels', 'SELECT', ARRAY['channels_expiring_unrefreshable', 'channel_quota_used']);
CALL app.grant_purposes('channel_credentials', 'SELECT', ARRAY['channels_expiring_unrefreshable']);
CALL app.grant_purposes('roles', 'SELECT', ARRAY['channels_expiring_unrefreshable']);
CALL app.grant_purposes('provider_quota_ledger', 'SELECT', ARRAY['channel_quota_used']);

SET ROLE shoutory_definer;

-- Whether the caller may decide the current step of an open request now: not their own post or version, a candidate of
-- the step, and no decision of theirs in this cycle. The all-clients reads ask this function; the inbox keeps its own
-- inline test of the same rule, and a test pins the two to the same answers.
CREATE FUNCTION app.approval_may_decide(p_ws uuid, p_request uuid, p_caller uuid)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  decidable boolean;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  SELECT x.state = 'open'
      AND p.author_id IS DISTINCT FROM p_caller AND own.created_by IS DISTINCT FROM p_caller
      AND p_caller = ANY (app.approval_step_candidates(p_ws, (SELECT e FROM jsonb_array_elements(x.step_plan) AS e
        WHERE (e ->> 'step_no')::integer = x.current_step)))
      AND NOT EXISTS (SELECT 1 FROM app.approval_decisions AS d WHERE d.workspace_id = p_ws
        AND d.request_id = x.id AND d.step_no = x.current_step AND d.cycle = x.cycle
        AND d.decider_kind = 'member' AND d.decider_id = p_caller
        AND d.decision IN ('approve', 'request_changes', 'reject'))
    INTO decidable
    FROM app.approval_requests AS x
    JOIN app.posts AS p ON p.workspace_id = x.workspace_id AND p.id = x.post_id
    JOIN app.post_versions AS own ON own.workspace_id = x.workspace_id AND own.id = x.version_id
    WHERE x.workspace_id = p_ws AND x.id = p_request;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN coalesce(decidable, false);
END
$$;

-- The open requests of every workspace the caller reaches, oldest first, each saying whether the caller may decide it.
-- `p_after` is the last row's {created_at, id}.
CREATE FUNCTION app.approval_open_all(p_after jsonb, p_limit integer)
RETURNS TABLE (workspace_id uuid, request_id uuid, post_id uuid, kind text, version_id uuid, version_no integer,
  created_at timestamptz, may_decide boolean, stale boolean)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  after_at constant timestamptz := (p_after ->> 'created_at')::timestamptz;
  after_id constant uuid := (p_after ->> 'id')::uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL THEN
    RAISE EXCEPTION 'approval: refused' USING ERRCODE = '42501';
  END IF;
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'approval: refused' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
    SELECT x.workspace_id, x.id, x.post_id, x.kind, x.version_id, own.version_no, x.created_at,
        app.approval_may_decide(x.workspace_id, x.id, caller),
        app.approval_is_stale(x.workspace_id, x.kind, x.version_id, x.variant_fingerprints)
      FROM app.approval_requests AS x
      JOIN app.post_versions AS own ON own.workspace_id = x.workspace_id AND own.id = x.version_id
      WHERE x.workspace_id = ANY (app.ws_ids()) AND x.state = 'open'
        AND (after_id IS NULL OR (x.created_at, x.id) > (after_at, after_id))
      ORDER BY x.created_at, x.id
      LIMIT p_limit;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- How many open requests of one workspace the caller may decide. A screen asks it for the clients of one page only.
CREATE FUNCTION app.approval_decidable_count(p_ws uuid)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  decidable integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL OR NOT (p_ws = ANY (app.ws_ids())) THEN
    RAISE EXCEPTION 'approval: refused' USING ERRCODE = '42501';
  END IF;
  SELECT count(*)::integer INTO decidable FROM app.approval_requests AS x
    WHERE x.workspace_id = p_ws AND x.state = 'open' AND app.approval_may_decide(p_ws, x.id, caller);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN decidable;
END
$$;

-- The connected channels of the caller's workspaces, where the caller's role may view channels, whose token ends within
-- 7 days and holds no refresh token, soonest end first. The same test as the 14, 7 and 1 day notices. A workspace whose
-- role may not view channels is left out before the limit, so its rows never push a visible one out.
CREATE FUNCTION app.channels_expiring_unrefreshable()
RETURNS TABLE (workspace_id uuid, channel_id uuid, access_expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'channels_expiring_unrefreshable', true);
  IF app.principal_kind() IS DISTINCT FROM 'user' OR app.principal_id() IS NULL THEN
    RAISE EXCEPTION 'channels_expiring_unrefreshable: refused' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT k.workspace_id, k.channel_id, k.access_expires_at
      FROM app.channel_credentials AS k
      JOIN app.channels AS c ON c.workspace_id = k.workspace_id AND c.id = k.channel_id
      WHERE k.workspace_id IN (SELECT a.workspace_id FROM app.resolve_workspace_access() AS a
          JOIN app.roles AS r ON r.workspace_id IS NULL AND r.key = a.role_key AND 'channels.view' = ANY (r.permissions))
        AND k.workspace_id = ANY (app.ws_ids()) AND k.kind = 'channel_token' AND k.state = 'active'
        AND k.refresh_token_digest IS NULL AND c.connection_state = 'connected'
        AND k.access_expires_at > clock_timestamp() AND k.access_expires_at <= clock_timestamp() + interval '7 days'
      ORDER BY k.access_expires_at, k.channel_id
      LIMIT 501;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- What the channel has spent of one quota in its own workspace: reserved and booked calls inside the window, never a
-- refunded one and never another workspace's call on the same provider account.
CREATE FUNCTION app.channel_quota_used(p_ws uuid, p_channel uuid, p_quota_key text, p_window_seconds integer)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  target record;
  used integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'channel_quota_used', true);
  IF app.principal_kind() IS DISTINCT FROM 'user' OR app.principal_id() IS NULL OR NOT (p_ws = ANY (app.ws_ids())) THEN
    RAISE EXCEPTION 'channel_quota_used: refused' USING ERRCODE = '42501';
  END IF;
  IF p_window_seconds IS NULL OR p_window_seconds NOT BETWEEN 1 AND 86400 THEN
    RAISE EXCEPTION 'channel_quota_used: the window is 1 to 86400 seconds' USING ERRCODE = '22023';
  END IF;
  SELECT c.provider_id, c.provider_account_id INTO target FROM app.channels AS c
    WHERE c.workspace_id = p_ws AND c.id = p_channel;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'channel_quota_used: refused' USING ERRCODE = '42501';
  END IF;
  SELECT count(*)::integer INTO used FROM app.provider_quota_ledger AS l
    WHERE l.workspace_id = p_ws AND l.provider_id = target.provider_id
      AND l.provider_account_id = target.provider_account_id AND l.quota_key = p_quota_key
      AND l.state <> 'refunded' AND l.at > clock_timestamp() - make_interval(secs => p_window_seconds);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN used;
END
$$;

REVOKE ALL ON FUNCTION app.approval_may_decide(uuid, uuid, uuid), app.approval_open_all(jsonb, integer),
  app.approval_decidable_count(uuid), app.channels_expiring_unrefreshable(),
  app.channel_quota_used(uuid, uuid, text, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.approval_open_all(jsonb, integer), app.approval_decidable_count(uuid),
  app.channels_expiring_unrefreshable(), app.channel_quota_used(uuid, uuid, text, integer) TO shoutory_app;
RESET ROLE;
