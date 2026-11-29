-- The first post of an organization counts as confirmed when a later independent read found it: evidence of kind
-- `verified` or `observed`, level `read_back`, outcome `post`, on a publish operation that is published. An absence
-- row, an edit or removal read-back, a receipt, a poll status, a webhook and a human attestation never count. The
-- event is derived from the evidence rows and stored nowhere; an organization's age is the time in its UUIDv7 key.
CALL app.grant_purposes('operations', 'SELECT',
  ARRAY['confirmation_candidate', 'first_post_confirmed', 'activation_metrics']);
CALL app.grant_purposes('operation_evidence', 'SELECT',
  ARRAY['confirmation_candidate', 'first_post_confirmed', 'activation_metrics']);
CALL app.grant_purposes('workspaces', 'SELECT',
  ARRAY['confirmation_candidate', 'first_post_confirmed', 'activation_metrics']);
CALL app.grant_purposes('post_variants', 'SELECT', ARRAY['confirmation_candidate', 'first_post_confirmed']);
CALL app.grant_purposes('organizations', 'SELECT', ARRAY['activation_metrics']);
CALL app.grant_purposes('operations', 'SELECT', ARRAY['confirming_operations']);
CALL app.grant_purposes('operation_evidence', 'SELECT', ARRAY['confirming_operations']);
CALL app.grant_purposes('workspaces', 'SELECT', ARRAY['confirming_operations']);
CALL app.grant_purposes('post_variants', 'SELECT', ARRAY['confirming_operations']);
CALL app.grant_purposes('workspace_members', 'SELECT', ARRAY['confirming_operations']);
CALL app.grant_purposes('organization_members', 'SELECT', ARRAY['confirming_operations']);
CALL app.grant_purposes('roles', 'SELECT', ARRAY['confirming_operations']);
CALL app.grant_purposes('workspace_members', 'SELECT', ARRAY['first_post_confirmed']);
CALL app.grant_purposes('organization_members', 'SELECT', ARRAY['first_post_confirmed']);
CALL app.grant_purposes('roles', 'SELECT', ARRAY['first_post_confirmed']);

SET ROLE shoutory_definer;

-- The outbox belongs to the definer, so this policy is created here in the form app.grant_purposes gives them.
CREATE POLICY confirming_operations_select ON app.outbox FOR SELECT TO shoutory_definer
  USING ((SELECT app.job_purpose()) = 'confirming_operations');

-- The one definition of a confirming row, over every workspace of one organization.
CREATE FUNCTION app.confirmed_publishes(p_org uuid)
RETURNS TABLE (operation_id uuid, evidence_id uuid, post_id uuid, workspace_id uuid, confirmed_at timestamptz)
LANGUAGE sql STABLE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT o.id, e.id, v.post_id, o.workspace_id, e.observed_at
    FROM app.workspaces AS w
    JOIN app.operations AS o ON o.workspace_id = w.id
    JOIN app.operation_evidence AS e ON e.workspace_id = o.workspace_id AND e.operation_id = o.id
    JOIN app.post_variants AS v ON v.workspace_id = o.workspace_id AND v.id = o.variant_id
   WHERE w.organization_id = p_org AND o.kind = 'publish' AND o.state = 'published'
     AND e.kind IN ('verified', 'observed') AND e.level = 'read_back' AND e.outcome_kind = 'post'
$$;

-- A published publish operation of the caller's workspace whose organization has no confirming row in any of its
-- workspaces. Whether the provider can read back is the job's check against its manifest.
CREATE FUNCTION app.confirmation_candidate(p_ws uuid, p_op uuid)
RETURNS TABLE (channel_id uuid, provider_id text, external_id text)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  org uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'confirmation_candidate', true);
  PERFORM app.media_caller(p_ws, 1, true);
  SELECT w.organization_id INTO org FROM app.workspaces AS w WHERE w.id = p_ws;
  RETURN QUERY
    SELECT o.channel_id, o.provider_id, o.external_id FROM app.operations AS o
     WHERE o.workspace_id = p_ws AND o.id = p_op AND o.kind = 'publish' AND o.state = 'published'
       AND o.external_id IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM app.confirmed_publishes(org));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- The earliest confirming row of the caller's organization: one row, or none.
CREATE FUNCTION app.first_post_confirmed(p_ws uuid)
RETURNS TABLE (operation_id uuid, evidence_id uuid, post_id uuid, confirmed_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  org uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'first_post_confirmed', true);
  PERFORM app.media_caller(p_ws, 1, true);
  SELECT w.organization_id INTO org FROM app.workspaces AS w WHERE w.id = p_ws;
  RETURN QUERY
    SELECT c.operation_id, c.evidence_id, c.post_id, c.confirmed_at FROM app.confirmed_publishes(org) AS c
     ORDER BY c.confirmed_at, c.evidence_id LIMIT 1;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- The candidate operations of the caller's workspace whose event of publishing is still to be worked: not delivered
-- and not dead-lettered. The screen says "waiting to confirm" for these and plain "sent" for any other.
CREATE FUNCTION app.confirming_operations(p_ws uuid)
RETURNS TABLE (operation_id uuid)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  org uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'confirming_operations', true);
  PERFORM app.media_caller(p_ws, 1, true);
  SELECT w.organization_id INTO org FROM app.workspaces AS w WHERE w.id = p_ws;
  RETURN QUERY
    SELECT o.id FROM app.operations AS o
     WHERE o.workspace_id = p_ws AND o.kind = 'publish' AND o.state = 'published' AND o.external_id IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM app.confirmed_publishes(org))
       AND EXISTS (SELECT 1 FROM app.outbox AS x
                    WHERE x.workspace_id = p_ws AND x.type = 'operation.published'
                      AND x.payload ->> 'operation_id' = o.id::text
                      AND x.dispatched_at IS NULL AND x.dead_at IS NULL);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- Counts and a median across every organization, with no tenant data; the admin route that calls it is the gate. The
-- median is null while no organization has a first post.
CREATE FUNCTION app.activation_metrics()
RETURNS TABLE (organizations bigint, with_first_post bigint, median_seconds double precision)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'activation_metrics', true);
  RETURN QUERY
    WITH earliest AS (
      SELECT g.id AS organization_id, min(e.observed_at) AS confirmed_at
        FROM app.organizations AS g
        JOIN app.workspaces AS w ON w.organization_id = g.id
        JOIN app.operations AS o ON o.workspace_id = w.id
        JOIN app.operation_evidence AS e ON e.workspace_id = o.workspace_id AND e.operation_id = o.id
       WHERE o.kind = 'publish' AND o.state = 'published'
         AND e.kind IN ('verified', 'observed') AND e.level = 'read_back' AND e.outcome_kind = 'post'
       GROUP BY g.id)
    SELECT (SELECT count(*) FROM app.organizations), count(*),
           percentile_cont(0.5) WITHIN GROUP (
             ORDER BY extract(epoch FROM f.confirmed_at - uuid_extract_timestamp(f.organization_id)))
      FROM earliest AS f;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

REVOKE ALL ON FUNCTION app.confirmed_publishes(uuid), app.confirmation_candidate(uuid, uuid),
  app.first_post_confirmed(uuid), app.confirming_operations(uuid), app.activation_metrics() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.confirmation_candidate(uuid, uuid) TO shoutory_worker;
GRANT EXECUTE ON FUNCTION app.first_post_confirmed(uuid) TO shoutory_app;
GRANT EXECUTE ON FUNCTION app.confirming_operations(uuid) TO shoutory_app;
GRANT EXECUTE ON FUNCTION app.activation_metrics() TO shoutory_app;

RESET ROLE;
