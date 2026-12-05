SET ROLE shoutory_definer;

-- A withdrawal now names who made it, so the author is told only when someone else withdrew their request.
CREATE OR REPLACE FUNCTION app.withdraw_approval_request(p_ws uuid, p_request uuid, p_request_id text, p_ip bytea)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  req record;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL OR NOT (p_ws = ANY (app.ws_ids())) THEN
    RAISE EXCEPTION 'approval: refused' USING ERRCODE = '42501';
  END IF;
  SELECT x.* INTO req FROM app.approval_requests AS x WHERE x.workspace_id = p_ws AND x.id = p_request FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'approval: refused' USING ERRCODE = '42501';
  ELSIF caller IS DISTINCT FROM req.requested_by AND app.tenancy_rank(p_ws, caller) < app.role_weight('admin') THEN
    RAISE EXCEPTION 'approval: not_requester' USING ERRCODE = 'SH403';
  ELSIF req.state NOT IN ('open', 'changes_requested') THEN
    RAISE EXCEPTION 'approval: request_not_open' USING ERRCODE = 'SH409';
  END IF;
  UPDATE app.approval_requests AS x SET state = 'withdrawn', closed_reason = 'withdrawn', updated_at = clock_timestamp()
    WHERE x.workspace_id = p_ws AND x.id = p_request;
  INSERT INTO app.outbox (workspace_id, type, payload)
    VALUES (p_ws, 'approval.withdrawn',
      jsonb_build_object('request_id', p_request, 'post_id', req.post_id, 'reason', 'withdrawn',
        'actor_id', caller));
  PERFORM app.audit_insert('approval.withdrawn', 'approval_request', p_request::text, p_request_id, p_ip,
    jsonb_build_object('post_id', req.post_id));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

REVOKE ALL ON FUNCTION app.withdraw_approval_request(uuid, uuid, text, bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.withdraw_approval_request(uuid, uuid, text, bytea) TO shoutory_app;

RESET ROLE;
