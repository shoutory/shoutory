-- A workspace has at most one active approval policy: ordered steps, each naming the members or the role that decide.
-- The three tables are written only through the approval policy definers: no runtime role holds a write privilege.

CREATE TABLE app.approval_policies (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  active boolean NOT NULL DEFAULT true,
  allow_owner_override boolean NOT NULL DEFAULT false,
  deletes_need_approval boolean NOT NULL DEFAULT true,
  -- NULL covers every origin, later ones included; a stored set names the origins of posts.origin it covers.
  covered_origins text[] CHECK (covered_origins IS NULL OR (
    cardinality(covered_origins) BETWEEN 1 AND 5
    AND covered_origins <@ ARRAY['ui', 'csv', 'rss', 'recurrence', 'evergreen']::text[])),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT approval_policies_workspace_id_key UNIQUE (workspace_id, id)
);
-- shoutory:accepted-lock new empty table in this file
CREATE UNIQUE INDEX approval_policies_active_key ON app.approval_policies (workspace_id) WHERE active;
SELECT app.apply_rls_template('app.approval_policies'::regclass, 'W');

CREATE TABLE app.approval_policy_steps (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  workspace_id uuid NOT NULL,
  policy_id uuid NOT NULL,
  step_no integer NOT NULL CHECK (step_no BETWEEN 1 AND 5),
  kind text NOT NULL CHECK (kind IN ('members', 'role', 'portal')),
  role_key text CHECK (role_key IN ('owner', 'admin', 'approver', 'editor')),
  min_approvals integer NOT NULL CHECK (min_approvals BETWEEN 1 AND 25),
  CONSTRAINT approval_policy_steps_kind_role_check CHECK ((kind = 'role') = (role_key IS NOT NULL)),
  CONSTRAINT approval_policy_steps_workspace_id_key UNIQUE (workspace_id, id),
  CONSTRAINT approval_policy_steps_no_key UNIQUE (workspace_id, policy_id, step_no),
  FOREIGN KEY (workspace_id, policy_id) REFERENCES app.approval_policies (workspace_id, id) ON DELETE CASCADE
);
SELECT app.apply_rls_template('app.approval_policy_steps'::regclass, 'W');

-- A member who leaves the workspace leaves every step with them.
CREATE TABLE app.approval_step_approvers (
  workspace_id uuid NOT NULL,
  step_id uuid NOT NULL,
  user_id uuid NOT NULL,
  PRIMARY KEY (workspace_id, step_id, user_id),
  FOREIGN KEY (workspace_id, step_id) REFERENCES app.approval_policy_steps (workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, user_id) REFERENCES app.workspace_members (workspace_id, user_id) ON DELETE CASCADE
);
-- shoutory:accepted-lock new empty table in this file
CREATE INDEX approval_step_approvers_member_idx ON app.approval_step_approvers (workspace_id, user_id);
SELECT app.apply_rls_template('app.approval_step_approvers'::regclass, 'W');

GRANT SELECT ON app.approval_policies, app.approval_policy_steps, app.approval_step_approvers TO shoutory_app;
GRANT SELECT, INSERT ON app.approval_policies TO shoutory_definer;
GRANT UPDATE (active, allow_owner_override, deletes_need_approval, covered_origins, version, updated_at)
  ON app.approval_policies TO shoutory_definer;
GRANT SELECT, INSERT, DELETE ON app.approval_policy_steps, app.approval_step_approvers TO shoutory_definer;
GRANT UPDATE (kind, role_key, min_approvals) ON app.approval_policy_steps TO shoutory_definer;

-- The caller check enters the workspace under the purpose of the definer that calls it.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['organizations', 'workspaces'] LOOP
    CALL app.grant_purposes(t, 'SELECT', ARRAY['approval_policy_save', 'approval_policy_deactivate']);
    CALL app.grant_purposes(t, 'UPDATE', ARRAY['approval_policy_save', 'approval_policy_deactivate']);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['workspace_members', 'organization_members', 'roles'] LOOP
    CALL app.grant_purposes(t, 'SELECT', ARRAY['approval_policy_save', 'approval_policy_deactivate']);
  END LOOP;
END
$$;
CALL app.grant_purposes('approval_policies', 'SELECT', ARRAY['approval_policy_save', 'approval_policy_deactivate']);
CALL app.grant_purposes('approval_policies', 'INSERT', ARRAY['approval_policy_save']);
CALL app.grant_purposes('approval_policies', 'UPDATE', ARRAY['approval_policy_save', 'approval_policy_deactivate']);
CALL app.grant_purposes('posts', 'SELECT', ARRAY['approval_policy_deactivate']);
CALL app.grant_purposes('post_variants', 'SELECT', ARRAY['approval_policy_deactivate']);
CALL app.grant_purposes('approval_policy_steps', 'SELECT', ARRAY['approval_policy_save']);
CALL app.grant_purposes('approval_policy_steps', 'INSERT', ARRAY['approval_policy_save']);
CALL app.grant_purposes('approval_policy_steps', 'UPDATE', ARRAY['approval_policy_save']);
CALL app.grant_purposes('approval_policy_steps', 'DELETE', ARRAY['approval_policy_save']);
CALL app.grant_purposes('approval_step_approvers', 'SELECT', ARRAY['approval_policy_save']);
CALL app.grant_purposes('approval_step_approvers', 'INSERT', ARRAY['approval_policy_save']);
CALL app.grant_purposes('approval_step_approvers', 'DELETE', ARRAY['approval_policy_save']);

SET ROLE shoutory_definer;

-- Writes the active policy and its steps. A first save has no expected version; an edit names the version it was read
-- at, and a stale one is refused. Steps are edited in place by their number, so a step keeps its row when it changes.
-- Answers whether allow_owner_override changed, which the route needs to ask for a fresh step-up before it commits.
CREATE FUNCTION app.save_approval_policy(
  workspace_id uuid, expected_version integer, allow_owner_override boolean, deletes_need_approval boolean,
  covered_origins text[], steps jsonb)
RETURNS TABLE (policy_id uuid, version integer, override_changed boolean)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  origins text[];
  held record;
  saved uuid;
  newer integer;
  changed boolean;
  step record;
  step_row uuid;
  kind text;
  role_key text;
  listed uuid[];
  added uuid[];
  already uuid[];
  min_needed integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_policy_save', true);
  PERFORM app.tenancy_enter('approval_policy', save_approval_policy.workspace_id, app.principal_id(), 4);
  IF save_approval_policy.allow_owner_override IS NULL OR save_approval_policy.deletes_need_approval IS NULL THEN
    RAISE EXCEPTION 'approval_policy: the switches are required' USING ERRCODE = '22023';
  END IF;
  IF save_approval_policy.covered_origins IS NOT NULL THEN
    origins := ARRAY(SELECT DISTINCT o FROM unnest(save_approval_policy.covered_origins) AS o ORDER BY o);
    IF cardinality(origins) = 0 OR NOT origins <@ ARRAY['ui', 'csv', 'rss', 'recurrence', 'evergreen']::text[] THEN
      RAISE EXCEPTION 'approval_policy: the covered origins are out of bounds' USING ERRCODE = '22023';
    END IF;
  END IF;
  IF jsonb_typeof(save_approval_policy.steps) IS DISTINCT FROM 'array'
     OR jsonb_array_length(save_approval_policy.steps) = 0 THEN
    RAISE EXCEPTION 'approval_policy: a policy has at least one step' USING ERRCODE = '22023';
  END IF;
  IF jsonb_array_length(save_approval_policy.steps) > 5 THEN
    RAISE EXCEPTION 'approval_policy: step_cap' USING ERRCODE = 'SH429';
  END IF;

  IF save_approval_policy.expected_version IS NULL THEN
    PERFORM 1 FROM app.approval_policies AS x WHERE x.workspace_id = save_approval_policy.workspace_id AND x.active;
    IF FOUND THEN
      RAISE EXCEPTION 'approval_policy: policy_exists' USING ERRCODE = 'SH409';
    END IF;
    BEGIN
      -- A policy made after an earlier one was turned off continues the workspace's version numbers, so a version
      -- read from the old policy never matches the new one.
      INSERT INTO app.approval_policies AS x (workspace_id, allow_owner_override, deletes_need_approval, covered_origins, version)
        VALUES (save_approval_policy.workspace_id, save_approval_policy.allow_owner_override,
          save_approval_policy.deletes_need_approval, origins,
          coalesce((SELECT max(o.version) FROM app.approval_policies AS o
            WHERE o.workspace_id = save_approval_policy.workspace_id), 0) + 1)
        RETURNING x.id, x.version INTO saved, newer;
    EXCEPTION WHEN unique_violation THEN
      RAISE EXCEPTION 'approval_policy: policy_exists' USING ERRCODE = 'SH409';
    END;
    changed := save_approval_policy.allow_owner_override;
  ELSE
    SELECT x.id, x.version, x.allow_owner_override INTO held FROM app.approval_policies AS x
      WHERE x.workspace_id = save_approval_policy.workspace_id AND x.active FOR UPDATE;
    IF NOT FOUND OR held.version IS DISTINCT FROM save_approval_policy.expected_version THEN
      RAISE EXCEPTION 'approval_policy: version_changed' USING ERRCODE = 'SH409';
    END IF;
    changed := held.allow_owner_override IS DISTINCT FROM save_approval_policy.allow_owner_override;
    UPDATE app.approval_policies AS x SET allow_owner_override = save_approval_policy.allow_owner_override,
        deletes_need_approval = save_approval_policy.deletes_need_approval, covered_origins = origins,
        version = x.version + 1, updated_at = clock_timestamp()
      WHERE x.workspace_id = save_approval_policy.workspace_id AND x.id = held.id
      RETURNING x.id, x.version INTO saved, newer;
  END IF;

  already := ARRAY(SELECT a.user_id FROM app.approval_step_approvers AS a
    JOIN app.approval_policy_steps AS t ON t.workspace_id = a.workspace_id AND t.id = a.step_id
    WHERE t.workspace_id = save_approval_policy.workspace_id AND t.policy_id = saved);

  FOR step IN SELECT s.ord::integer AS no, s.e AS body
      FROM jsonb_array_elements(save_approval_policy.steps) WITH ORDINALITY AS s (e, ord) LOOP
    kind := step.body ->> 'kind';
    role_key := step.body ->> 'role_key';
    IF kind = 'portal' THEN
      RAISE EXCEPTION 'approval_policy: a portal step is not available yet' USING ERRCODE = '22023';
    END IF;
    IF kind IS DISTINCT FROM 'members' AND kind IS DISTINCT FROM 'role' THEN
      RAISE EXCEPTION 'approval_policy: unknown step kind' USING ERRCODE = '22023';
    END IF;
    IF step.body ->> 'min_approvals' IS NULL OR step.body ->> 'min_approvals' !~ '^[0-9]{1,2}$'
       OR (step.body ->> 'min_approvals')::integer NOT BETWEEN 1 AND 25 THEN
      RAISE EXCEPTION 'approval_policy: min_approvals is from 1 to 25' USING ERRCODE = '22023';
    END IF;
    min_needed := (step.body ->> 'min_approvals')::integer;
    IF kind = 'role' THEN
      IF role_key IS NULL OR role_key NOT IN ('owner', 'admin', 'approver', 'editor') THEN
        RAISE EXCEPTION 'approval_policy: unknown role key' USING ERRCODE = '22023';
      END IF;
      listed := ARRAY[]::uuid[];
    ELSE
      role_key := NULL;
      IF jsonb_typeof(step.body -> 'approvers') IS DISTINCT FROM 'array' THEN
        RAISE EXCEPTION 'approval_policy: a members step lists its members' USING ERRCODE = '22023';
      END IF;
      IF jsonb_array_length(step.body -> 'approvers') > 25 THEN
        RAISE EXCEPTION 'approval_policy: approver_cap' USING ERRCODE = 'SH429';
      END IF;
      listed := ARRAY(SELECT DISTINCT (a.v)::uuid FROM jsonb_array_elements_text(step.body -> 'approvers') AS a (v));
      IF cardinality(listed) = 0 OR min_needed > cardinality(listed) THEN
        RAISE EXCEPTION 'approval_policy: min_approvals exceeds the listed members' USING ERRCODE = '22023';
      END IF;
      -- Only a member this save adds must be able to approve now; one already listed keeps their place.
      added := ARRAY(SELECT u FROM unnest(listed) AS u WHERE u <> ALL (already));
      IF (SELECT count(*) FROM app.workspace_members AS m JOIN app.roles AS r ON r.id = m.role_id
          WHERE m.workspace_id = save_approval_policy.workspace_id AND m.user_id = ANY (added) AND m.status = 'active'
            AND r.workspace_id IS NULL AND r.key IN ('owner', 'admin', 'editor', 'approver')) <> cardinality(added) THEN
        RAISE EXCEPTION 'approval_policy: an approver is not an active member who can approve' USING ERRCODE = '22023';
      END IF;
    END IF;
    INSERT INTO app.approval_policy_steps AS t (workspace_id, policy_id, step_no, kind, role_key, min_approvals)
      VALUES (save_approval_policy.workspace_id, saved, step.no, kind, role_key, min_needed)
      ON CONFLICT ON CONSTRAINT approval_policy_steps_no_key
      DO UPDATE SET kind = EXCLUDED.kind, role_key = EXCLUDED.role_key, min_approvals = EXCLUDED.min_approvals
      RETURNING t.id INTO step_row;
    DELETE FROM app.approval_step_approvers AS a
      WHERE a.workspace_id = save_approval_policy.workspace_id AND a.step_id = step_row AND a.user_id <> ALL (listed);
    INSERT INTO app.approval_step_approvers (workspace_id, step_id, user_id)
      SELECT save_approval_policy.workspace_id, step_row, u FROM unnest(listed) AS u
      ON CONFLICT DO NOTHING;
  END LOOP;
  DELETE FROM app.approval_policy_steps AS t
    WHERE t.workspace_id = save_approval_policy.workspace_id AND t.policy_id = saved
      AND t.step_no > jsonb_array_length(save_approval_policy.steps);

  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN QUERY SELECT saved, newer, changed;
END
$$;

REVOKE ALL ON FUNCTION app.save_approval_policy(uuid, integer, boolean, boolean, text[], jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.save_approval_policy(uuid, integer, boolean, boolean, text[], jsonb) TO shoutory_app;

-- Turns the active policy off. Without confirm it only counts the posts that wait for approval, which stop needing it,
-- so a person sees the count before choosing. The row stays, inactive, and the next save creates a new policy.
CREATE FUNCTION app.deactivate_approval_policy(workspace_id uuid, expected_version integer, confirm boolean)
RETURNS TABLE (policy_id uuid, version integer, waiting integer, deactivated boolean)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  held record;
  pending integer;
  at_version integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_policy_deactivate', true);
  PERFORM app.tenancy_enter('approval_policy', deactivate_approval_policy.workspace_id, app.principal_id(), 4);
  SELECT x.id, x.version INTO held FROM app.approval_policies AS x
    WHERE x.workspace_id = deactivate_approval_policy.workspace_id AND x.active FOR UPDATE;
  IF NOT FOUND OR held.version IS DISTINCT FROM deactivate_approval_policy.expected_version THEN
    RAISE EXCEPTION 'approval_policy: version_changed' USING ERRCODE = 'SH409';
  END IF;
  SELECT count(DISTINCT p.id)::integer INTO pending FROM app.posts AS p
    JOIN app.post_variants AS v ON v.workspace_id = p.workspace_id AND v.post_id = p.id
    WHERE p.workspace_id = deactivate_approval_policy.workspace_id AND p.deleted_at IS NULL
      AND v.schedule_state = 'needs_approval';
  at_version := held.version;
  IF deactivate_approval_policy.confirm IS TRUE THEN
    UPDATE app.approval_policies AS x SET active = false, version = x.version + 1, updated_at = clock_timestamp()
      WHERE x.workspace_id = deactivate_approval_policy.workspace_id AND x.id = held.id
      RETURNING x.version INTO at_version;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN QUERY SELECT held.id, at_version, pending, deactivate_approval_policy.confirm IS TRUE;
END
$$;

REVOKE ALL ON FUNCTION app.deactivate_approval_policy(uuid, integer, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.deactivate_approval_policy(uuid, integer, boolean) TO shoutory_app;
RESET ROLE;

-- Derived, never stored: a workspace needs approval while it has an active policy. It runs as the caller, so row
-- security hides every other workspace's policy.
CREATE FUNCTION app.workspace_approval_required(workspace_id uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1 FROM app.approval_policies AS p WHERE p.workspace_id = workspace_approval_required.workspace_id AND p.active)
$$;
REVOKE ALL ON FUNCTION app.workspace_approval_required(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.workspace_approval_required(uuid) TO shoutory_app;
