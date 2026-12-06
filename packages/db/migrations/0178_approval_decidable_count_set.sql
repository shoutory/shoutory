-- The waiting count of one client reads its open requests in one statement. The step's approvers are asked once for each
-- distinct step of the workspace, not once for each request, and the rest of the test is the one of
-- `approval_may_decide`; a test holds the two to the same answers.
SET ROLE shoutory_definer;

CREATE OR REPLACE FUNCTION app.approval_decidable_count(p_ws uuid)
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
  WITH open AS (
    SELECT x.id, x.cycle, x.current_step, p.author_id, own.created_by,
      (SELECT e FROM jsonb_array_elements(x.step_plan) AS e WHERE (e ->> 'step_no')::integer = x.current_step) AS step
    FROM app.approval_requests AS x
    JOIN app.posts AS p ON p.workspace_id = x.workspace_id AND p.id = x.post_id
    JOIN app.post_versions AS own ON own.workspace_id = x.workspace_id AND own.id = x.version_id
    WHERE x.workspace_id = p_ws AND x.state = 'open'
  ), asked AS MATERIALIZED (
    SELECT s.step, app.approval_step_candidates(p_ws, s.step) AS candidates
    FROM (SELECT DISTINCT o.step FROM open AS o) AS s
  )
  SELECT count(*)::integer INTO decidable
    FROM open AS o JOIN asked AS a ON a.step IS NOT DISTINCT FROM o.step
    WHERE o.author_id IS DISTINCT FROM caller AND o.created_by IS DISTINCT FROM caller AND caller = ANY (a.candidates)
      AND NOT EXISTS (SELECT 1 FROM app.approval_decisions AS d WHERE d.workspace_id = p_ws
        AND d.request_id = o.id AND d.step_no = o.current_step AND d.cycle = o.cycle
        AND d.decider_kind = 'member' AND d.decider_id = caller
        AND d.decision IN ('approve', 'request_changes', 'reject'));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN decidable;
END
$$;

RESET ROLE;
