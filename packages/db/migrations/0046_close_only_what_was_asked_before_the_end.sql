-- The closing of an ended agent's requests took any request that recorded the agent or named a channel it wrote,
-- also one a person made after the key or app grant was gone. Every later ending and every undo in the workspace
-- could then send that person's post back to draft. A request is now an ended agent's only when it was made before
-- the end: an agent can make none after it.

SET LOCAL check_function_bodies = false;

SET ROLE shoutory_definer;

-- Which of these agents' keys or app grants ended after the moment given, both read on the database's clock.
CREATE FUNCTION app.agent_ended_after(p_policies uuid[], p_at timestamptz) RETURNS uuid[]
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  SELECT coalesce(array_agg(a.id), '{}') FROM app.agent_policies AS a
    WHERE a.id = ANY (p_policies)
      AND (EXISTS (SELECT 1 FROM app.api_keys AS k WHERE k.id = a.api_key_id AND k.revoked_at > p_at)
        OR EXISTS (SELECT 1 FROM app.oauth_workspace_grants AS g WHERE g.id = a.oauth_grant_id AND g.revoked_at > p_at))
$$;

REVOKE ALL ON FUNCTION app.agent_ended_after(p_policies uuid[], p_at timestamptz) FROM PUBLIC;

CREATE OR REPLACE FUNCTION app.agent_close_channels(p_ws uuid, p_request uuid, p_revoked uuid[]) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  req record;
  ended uuid[];
  theirs uuid[];
  others uuid[];
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  SELECT x.post_id, x.version_id, x.requested_by, x.variant_fingerprints AS named, x.created_at INTO req
    FROM app.approval_requests AS x WHERE x.workspace_id = p_ws AND x.id = p_request;
  PERFORM app.approval_lock_open(p_ws, req.post_id);
  -- A channel of an agent that had already ended when this was asked for was asked for by someone else.
  ended := app.agent_ended_after(p_revoked, req.created_at);
  theirs := ARRAY(SELECT o.variant_id FROM app.agent_channel_owners(p_ws, req.post_id) AS o
    WHERE o.policy_id = ANY (ended) AND req.named ? o.variant_id::text);
  IF cardinality(theirs) = 0 THEN
    PERFORM app.approval_request_to_draft(p_ws, p_request);
  ELSE
    others := ARRAY(SELECT v.id FROM app.post_variants AS v WHERE v.workspace_id = p_ws AND v.post_id = req.post_id
      AND v.schedule_state = 'needs_approval' AND req.named ? v.id::text AND v.id <> ALL (theirs));
    UPDATE app.post_variants AS v SET schedule_state = 'scheduled', updated_at = clock_timestamp()
      WHERE v.workspace_id = p_ws AND v.id = ANY (others);
    PERFORM app.approval_variants_to_draft(p_ws, req.post_id, theirs);
    BEGIN
      IF cardinality(others) > 0 THEN
        PERFORM app.approval_submit(p_ws, req.post_id, req.version_id, 'publish', others, req.requested_by);
      END IF;
    EXCEPTION WHEN SQLSTATE 'SH409' THEN
      -- A revocation is never refused for want of someone to ask.
      PERFORM app.approval_variants_to_draft(p_ws, req.post_id, others);
    END;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

CREATE OR REPLACE FUNCTION app.agent_close_open_requests(p_ws uuid[], p_user uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  revoked uuid[];
  places uuid[];
  due uuid[];
  posts uuid[];
  r record;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  IF p_ws IS NULL AND p_user IS NULL THEN
    RAISE EXCEPTION 'agent_close_open_requests: a workspace or a person is required' USING ERRCODE = '22023';
  END IF;
  SELECT coalesce(array_agg(a.id), '{}'), coalesce(array_agg(DISTINCT a.workspace_id), '{}') INTO revoked, places
    FROM app.agent_policies AS a WHERE (p_ws IS NULL OR a.workspace_id = ANY (p_ws))
    AND (EXISTS (SELECT 1 FROM app.api_keys AS k WHERE k.id = a.api_key_id AND k.revoked_at IS NOT NULL
          AND (p_user IS NULL OR k.created_by_actor_ref = p_user))
      OR EXISTS (SELECT 1 FROM app.oauth_workspace_grants AS g WHERE g.id = a.oauth_grant_id
          AND g.revoked_at IS NOT NULL AND (p_user IS NULL OR g.user_id = p_user)));
  PERFORM 1 FROM app.approval_policies AS x WHERE x.active AND x.workspace_id = ANY (places)
    ORDER BY x.workspace_id FOR SHARE;
  -- A revoked agent's, asked for before its end: a request that names a channel it owns, or one it asked for that is
  -- not about a budget.
  SELECT coalesce(array_agg(x.id), '{}'), coalesce(array_agg(x.post_id), '{}') INTO due, posts
    FROM app.approval_requests AS x
    WHERE x.state = 'open' AND (p_ws IS NULL OR x.workspace_id = ANY (p_ws))
      AND ((x.kind <> 'budget' AND x.agent_policy_id = ANY (app.agent_ended_after(revoked, x.created_at)))
        OR EXISTS (SELECT 1 FROM app.agent_channel_owners(x.workspace_id, x.post_id) AS o
          WHERE o.policy_id = ANY (app.agent_ended_after(revoked, x.created_at))
            AND x.variant_fingerprints ? o.variant_id::text));
  -- Every open request of those posts before any post: a decision holds one and then waits for its post.
  PERFORM 1 FROM app.approval_requests AS x WHERE x.state = 'open' AND x.post_id = ANY (posts)
    ORDER BY x.id FOR UPDATE;
  FOR r IN
    WITH ended AS (
        UPDATE app.approval_requests AS x SET state = 'withdrawn', closed_reason = 'agent_revoked',
            updated_at = clock_timestamp()
          WHERE x.id = ANY (due) AND x.state = 'open'
          RETURNING x.workspace_id, x.id, x.post_id, x.version_id, x.requested_by, x.variant_fingerprints AS named),
      -- Every post is locked before the first is changed, in one order.
      held AS (
        SELECT p.id FROM app.posts AS p
          WHERE (p.workspace_id, p.id) IN (SELECT e.workspace_id, e.post_id FROM ended AS e)
          ORDER BY p.id FOR NO KEY UPDATE)
    SELECT e.* FROM ended AS e JOIN held AS h ON h.id = e.post_id ORDER BY e.post_id, e.id
  LOOP
    PERFORM app.agent_close_channels(r.workspace_id, r.id, revoked);
    UPDATE app.approval_grants AS g SET revoked_at = clock_timestamp(), revoke_reason = 'agent_revoked'
      WHERE g.workspace_id = r.workspace_id AND g.request_id = r.id AND g.consumed_at IS NULL AND g.revoked_at IS NULL;
    INSERT INTO app.outbox (workspace_id, type, payload)
      VALUES (r.workspace_id, 'approval.withdrawn', jsonb_build_object('request_id', r.id, 'post_id', r.post_id,
        'reason', 'agent_revoked', 'actor_id', app.principal_id()));
  END LOOP;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- The one ending that stamped the job's clock: it is compared with when a request was made, so it takes the
-- database's.
CREATE OR REPLACE FUNCTION app.purge_workspace_apps(p_workspace uuid, p_now timestamp with time zone) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  asked timestamp with time zone;
  revoked jsonb;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR app.job_purpose() IS DISTINCT FROM 'purge' THEN
    RAISE EXCEPTION 'purge_workspace_apps: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'purge_rows', true);
  SELECT x.deletion_requested_at INTO asked FROM app.workspaces AS x WHERE x.id = p_workspace FOR UPDATE;
  IF NOT FOUND THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN;
  END IF;
  IF asked IS NULL OR p_now < asked + interval '30 days' THEN
    RAISE EXCEPTION 'purge_workspace_apps: refused' USING ERRCODE = '42501';
  END IF;
  -- The grants are of other workspaces, so they are locked, and audited, workspace by workspace in one order.
  PERFORM 1 FROM app.oauth_workspace_grants AS g
    WHERE g.revoked_at IS NULL AND g.client_id IN (SELECT c.client_id FROM auth.oauth_client AS c
      WHERE c.registration_kind = 'k08' AND c.reference_id = p_workspace::text)
    ORDER BY g.workspace_id, g.id FOR UPDATE;
  WITH ended AS (
      UPDATE app.oauth_workspace_grants AS g SET revoked_at = clock_timestamp()
        WHERE g.revoked_at IS NULL AND g.client_id IN (SELECT c.client_id FROM auth.oauth_client AS c
          WHERE c.registration_kind = 'k08' AND c.reference_id = p_workspace::text)
        RETURNING g.id, g.workspace_id, g.client_id)
    SELECT coalesce(jsonb_agg(to_jsonb(e) ORDER BY e.workspace_id, e.id), '[]'::jsonb) INTO revoked FROM ended AS e;
  PERFORM app.agent_close_open_requests(
    ARRAY(SELECT DISTINCT (j.item ->> 'workspace_id')::uuid FROM jsonb_array_elements(revoked) AS j (item)), NULL);
  PERFORM app.audit_append(x.id, x.organization_id, 'job', 'purge', 'oauth.grant_revoked', 'oauth_grant',
      j.item ->> 'id', 'purge-' || p_workspace::text, NULL, jsonb_build_object('client_id', j.item ->> 'client_id'))
    FROM jsonb_array_elements(revoked) WITH ORDINALITY AS j (item, at)
    JOIN app.workspaces AS x ON x.id = (j.item ->> 'workspace_id')::uuid
    ORDER BY j.at;
  DELETE FROM auth.oauth_client AS c WHERE c.registration_kind = 'k08' AND c.reference_id = p_workspace::text;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

RESET ROLE;
