-- A client's contact who took an approval back was always answered 'open'. The undo withdraws the request of an agent
-- whose key has ended, so the answer is now the state the request has.

SET LOCAL check_function_bodies = false;

SET ROLE shoutory_definer;

CREATE OR REPLACE FUNCTION app.portal_undo(p_ws uuid, p_request uuid, p_request_id text, p_ip bytea) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  mine constant uuid := app.portal_grant_id();
  contact uuid;
  org uuid;
  req record;
  done record;
  answer text;
BEGIN
  PERFORM set_config('app.job_purpose', 'portal_session', true);
  IF app.principal_kind() IS DISTINCT FROM 'portal' OR app.portal_link_kind() IS DISTINCT FROM 'review'
     OR mine IS NULL OR NOT (p_ws = ANY (app.ws_ids())) OR NOT EXISTS (SELECT 1 FROM app.portal_grants AS g
       WHERE g.workspace_id = p_ws AND g.id = mine AND g.revoked_at IS NULL AND g.expires_at > clock_timestamp()) THEN
    RAISE EXCEPTION 'portal: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM app.approval_lock_policy(p_ws);
  contact := app.portal_lock_grant(p_ws);
  IF p_request IS NULL OR octet_length(p_ip) IS DISTINCT FROM 32 THEN
    RAISE EXCEPTION 'portal: invalid undo' USING ERRCODE = '22023';
  END IF;
  SELECT x.post_id, x.version_id INTO req FROM app.approval_requests AS x
    WHERE x.workspace_id = p_ws AND x.id = p_request;
  IF NOT FOUND OR NOT EXISTS (SELECT 1 FROM app.client_review_items AS i
      WHERE i.workspace_id = p_ws AND i.grant_id = mine AND i.post_id = req.post_id
        AND i.version_id = req.version_id AND i.revoked_at IS NULL AND i.expires_at > clock_timestamp()) THEN
    RAISE EXCEPTION 'portal: refused' USING ERRCODE = '42501';
  END IF;
  SELECT u.* INTO done FROM app.approval_undo(p_ws, p_request, 'portal', contact, mine) AS u;
  SELECT w.organization_id INTO org FROM app.workspaces AS w WHERE w.id = p_ws;
  PERFORM app.audit_append(p_ws, org, 'portal', contact::text, 'approval.undone', 'approval_request',
    p_request::text, p_request_id, p_ip, jsonb_build_object('step_no', done.undone_step, 'post_id', done.undone_post,
      'portal_grant_id', mine, 'claimed_identity_id', done.undone_identity));
  SELECT x.state INTO answer FROM app.approval_requests AS x WHERE x.workspace_id = p_ws AND x.id = p_request;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN answer;
END
$$;

RESET ROLE;
