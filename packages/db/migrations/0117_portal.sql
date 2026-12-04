-- The client reviewer: a contact with no seat who reads only the posts a grant names and decides an approval step. The
-- tables are written only through definers; the runtime role reads them, and never a token digest or a raw address.

CREATE TABLE app.portal_contacts (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  email text NOT NULL CHECK (char_length(email) BETWEEN 3 AND 320),
  display_name text CHECK (char_length(display_name) <= 200),
  locale text NOT NULL DEFAULT 'en' CHECK (char_length(locale) BETWEEN 2 AND 35),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT portal_contacts_workspace_id_key UNIQUE (workspace_id, id)
);
-- shoutory:accepted-lock new empty table in this file
CREATE UNIQUE INDEX portal_contacts_email_key ON app.portal_contacts (workspace_id, lower(email));
SELECT app.apply_rls_template('app.portal_contacts'::regclass, 'W');

-- The name and address a decision claims; nobody checked them, so a decision records the contact and this row.
CREATE TABLE app.portal_contact_identities (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  workspace_id uuid NOT NULL,
  portal_contact_id uuid NOT NULL,
  claimed_name text NOT NULL CHECK (char_length(claimed_name) BETWEEN 1 AND 200),
  claimed_email text NOT NULL CHECK (char_length(claimed_email) BETWEEN 3 AND 320),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT portal_contact_identities_workspace_id_key UNIQUE (workspace_id, id),
  FOREIGN KEY (workspace_id, portal_contact_id) REFERENCES app.portal_contacts (workspace_id, id) ON DELETE CASCADE
);
-- shoutory:accepted-lock new empty table in this file
CREATE INDEX portal_contact_identities_contact_idx ON app.portal_contact_identities (workspace_id, portal_contact_id);
SELECT app.apply_rls_template('app.portal_contact_identities'::regclass, 'W');

-- Both digests are SHA-256 of a random value; the value itself is never stored.
CREATE TABLE app.portal_grants (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  workspace_id uuid NOT NULL,
  portal_contact_id uuid NOT NULL,
  scope text NOT NULL CHECK (scope IN ('items', 'workspace_review_scope')),
  expires_at timestamptz NOT NULL DEFAULT clock_timestamp() + interval '14 days',
  revoked_at timestamptz,
  created_by uuid NOT NULL,
  token_hash bytea NOT NULL CHECK (octet_length(token_hash) = 32),
  device_cookie_hash bytea CHECK (octet_length(device_cookie_hash) = 32),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT portal_grants_workspace_id_key UNIQUE (workspace_id, id),
  FOREIGN KEY (workspace_id, portal_contact_id) REFERENCES app.portal_contacts (workspace_id, id) ON DELETE CASCADE
);
-- shoutory:accepted-lock new empty table in this file
CREATE UNIQUE INDEX portal_grants_token_key ON app.portal_grants (token_hash);
-- shoutory:accepted-lock new empty table in this file
CREATE UNIQUE INDEX portal_grants_device_key ON app.portal_grants (device_cookie_hash) WHERE device_cookie_hash IS NOT NULL;
-- shoutory:accepted-lock new empty table in this file
CREATE UNIQUE INDEX portal_grants_contact_idx ON app.portal_grants (workspace_id, portal_contact_id) WHERE revoked_at IS NULL;
SELECT app.apply_rls_template('app.portal_grants'::regclass, 'W');

-- The portal approvers of a step.
CREATE TABLE app.approval_step_portal_contacts (
  workspace_id uuid NOT NULL,
  step_id uuid NOT NULL,
  portal_contact_id uuid NOT NULL,
  PRIMARY KEY (workspace_id, step_id, portal_contact_id),
  FOREIGN KEY (workspace_id, step_id) REFERENCES app.approval_policy_steps (workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, portal_contact_id) REFERENCES app.portal_contacts (workspace_id, id) ON DELETE CASCADE
);
-- shoutory:accepted-lock new empty table in this file
CREATE INDEX approval_step_portal_contacts_contact_idx ON app.approval_step_portal_contacts
  (workspace_id, portal_contact_id);
SELECT app.apply_rls_template('app.approval_step_portal_contacts'::regclass, 'W');

-- The rows a portal session may read. expires_at and revoked_at copy the grant's and are kept in step by the definers
-- that issue and revoke it, so the policy can judge liveness on the row itself.
CREATE TABLE app.client_review_items (
  workspace_id uuid NOT NULL,
  grant_id uuid NOT NULL,
  post_id uuid NOT NULL,
  version_id uuid NOT NULL,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (workspace_id, grant_id, version_id),
  FOREIGN KEY (workspace_id, grant_id) REFERENCES app.portal_grants (workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, post_id) REFERENCES app.posts (workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, post_id, version_id) REFERENCES app.post_versions (workspace_id, post_id, id)
);
-- shoutory:accepted-lock new empty table in this file
CREATE INDEX client_review_items_post_idx ON app.client_review_items (workspace_id, post_id, version_id);
SELECT app.apply_rls_template('app.client_review_items'::regclass, 'W');

-- shoutory:accepted-lock the decisions table is new in this milestone and holds no released data
ALTER TABLE app.approval_decisions ADD CONSTRAINT approval_decisions_workspace_id_key UNIQUE (workspace_id, id);

-- The raw address of a decision, kept 30 days for abuse handling; the digest stays with the audit trail.
CREATE TABLE app.portal_decision_ips (
  decision_id uuid NOT NULL,
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  ip bytea NOT NULL CHECK (octet_length(ip) BETWEEN 4 AND 16),
  ip_hmac bytea NOT NULL CHECK (octet_length(ip_hmac) = 32),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (workspace_id, decision_id),
  FOREIGN KEY (workspace_id, decision_id) REFERENCES app.approval_decisions (workspace_id, id) ON DELETE CASCADE
);
-- shoutory:accepted-lock new empty table in this file
CREATE INDEX portal_decision_ips_created_idx ON app.portal_decision_ips (created_at);
SELECT app.apply_rls_template('app.portal_decision_ips'::regclass, 'W');

ALTER TABLE app.approval_decisions ADD COLUMN portal_grant_id uuid;
-- shoutory:accepted-lock the foreign keys are added NOT VALID and validated by the last migration of the milestone
ALTER TABLE app.approval_decisions ADD CONSTRAINT approval_decisions_claimed_identity_fkey
  FOREIGN KEY (workspace_id, claimed_identity_id) REFERENCES app.portal_contact_identities (workspace_id, id) NOT VALID;
-- shoutory:accepted-lock the foreign keys are added NOT VALID and validated by the last migration of the milestone
ALTER TABLE app.approval_decisions ADD CONSTRAINT approval_decisions_portal_grant_fkey
  FOREIGN KEY (workspace_id, portal_grant_id) REFERENCES app.portal_grants (workspace_id, id) NOT VALID;

-- The kind of link the session came through; anything else, or nothing, answers NULL and reads nothing.
CREATE FUNCTION app.portal_link_kind() RETURNS text
LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT CASE WHEN v IN ('review', 'calendar', 'preview', 'connect') THEN v END
  FROM (SELECT current_setting('app.portal_link_kind', true) AS v) AS setting
$$;
REVOKE ALL ON FUNCTION app.portal_link_kind() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.portal_link_kind() TO shoutory_app, shoutory_worker, shoutory_definer;

GRANT SELECT ON app.portal_contacts, app.portal_contact_identities, app.approval_step_portal_contacts,
  app.client_review_items TO shoutory_app;
GRANT SELECT (id, workspace_id, portal_contact_id, scope, expires_at, revoked_at, created_by, created_at)
  ON app.portal_grants TO shoutory_app;

-- No runtime role reads the raw address. It has no id column, so the purge reads and deletes by row position and the
-- definer needs the whole table.
GRANT SELECT, INSERT, DELETE ON app.portal_decision_ips TO shoutory_definer;
CALL app.grant_purposes('portal_decision_ips', 'INSERT', ARRAY['portal_session']);
CALL app.grant_purposes('portal_decision_ips', 'SELECT', ARRAY['purge_expired']);
CALL app.grant_purposes('portal_decision_ips', 'DELETE', ARRAY['purge_expired']);
CREATE POLICY retention_seed_insert ON app.retention_classes FOR INSERT TO shoutory_owner WITH CHECK (true);
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, partition_unit) VALUES
  ('app.portal_decision_ips', 'app.portal_decision_ips', 'window', 'created_at', interval '30 days', NULL);
DROP POLICY retention_seed_insert ON app.retention_classes;

-- A portal session reads only the rows of its own grant, and only through a review link. No permissive policy admits it:
-- the restrictive policy of these two tables is what lets it through, and every other tenant table keeps the template's.
DROP POLICY portal_restrictive ON app.client_review_items;
CREATE POLICY portal_restrictive ON app.client_review_items AS RESTRICTIVE FOR ALL TO shoutory_app, shoutory_worker
  USING (
    (SELECT app.principal_kind()) <> 'portal'
    OR ((SELECT app.portal_link_kind()) = 'review' AND grant_id = (SELECT app.portal_grant_id())
      AND revoked_at IS NULL AND expires_at > clock_timestamp()));

-- A comment is read when a person on the team may, or when it is a client comment on a version the grant still covers.
DROP POLICY portal_restrictive ON app.content_comments;
CREATE POLICY portal_restrictive ON app.content_comments AS RESTRICTIVE FOR ALL TO shoutory_app, shoutory_worker
  USING (
    (SELECT app.principal_kind()) <> 'portal'
    OR ((SELECT app.portal_link_kind()) = 'review' AND visibility = 'client'
      AND EXISTS (SELECT 1 FROM app.client_review_items AS i
        WHERE i.workspace_id = content_comments.workspace_id AND i.post_id = content_comments.post_id
          AND i.version_id = content_comments.version_id AND i.grant_id = (SELECT app.portal_grant_id()))));

-- A portal step is decided by contacts the way a members step is decided by members: the policy save writes them, the
-- frozen plan carries them, and the approval core reads them under its own purpose.
GRANT SELECT ON app.portal_contacts TO shoutory_definer;
GRANT SELECT, INSERT, DELETE ON app.approval_step_portal_contacts TO shoutory_definer;
GRANT INSERT ON app.portal_contact_identities TO shoutory_definer;
CALL app.grant_purposes('portal_contacts', 'SELECT', ARRAY['approval_core', 'approval_policy_save']);
CALL app.grant_purposes('approval_step_portal_contacts', 'SELECT', ARRAY['approval_core', 'approval_policy_save']);
CALL app.grant_purposes('approval_step_portal_contacts', 'INSERT', ARRAY['approval_policy_save']);
CALL app.grant_purposes('approval_step_portal_contacts', 'DELETE', ARRAY['approval_policy_save']);
CALL app.grant_purposes('portal_contact_identities', 'INSERT', ARRAY['approval_core']);
-- Locking the policy row FOR SHARE needs the update policy as well as the select one.
CALL app.grant_purposes('approval_policies', 'UPDATE', ARRAY['approval_core']);

-- Submit adds the review rows of the scope grants that cover the new request.
GRANT SELECT, INSERT ON app.portal_grants, app.client_review_items TO shoutory_definer;
GRANT UPDATE (revoked_at) ON app.portal_grants, app.client_review_items TO shoutory_definer;
GRANT UPDATE (status) ON app.portal_contacts TO shoutory_definer;
CALL app.grant_purposes('portal_grants', 'SELECT', ARRAY['approval_core']);
CALL app.grant_purposes('client_review_items', 'INSERT', ARRAY['approval_core']);

-- Issuing and revoking a grant, for an Admin or Owner. Locking a row FOR UPDATE needs its update policy as well.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['workspaces', 'workspace_members', 'organization_members', 'roles', 'approval_policies',
      'portal_contacts', 'portal_grants', 'client_review_items', 'posts', 'post_versions', 'approval_requests'] LOOP
    CALL app.grant_purposes(t, 'SELECT', ARRAY['portal_grant_admin']);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['approval_policies', 'portal_contacts', 'portal_grants', 'client_review_items'] LOOP
    CALL app.grant_purposes(t, 'UPDATE', ARRAY['portal_grant_admin']);
  END LOOP;
END
$$;
CALL app.grant_purposes('portal_grants', 'INSERT', ARRAY['portal_grant_admin']);
CALL app.grant_purposes('client_review_items', 'INSERT', ARRAY['portal_grant_admin']);

-- What a portal session does with its own grant: it locks the grant, reads the rows the grant names, comments and decides.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['portal_grants', 'portal_contacts', 'client_review_items', 'posts', 'post_versions',
      'workspaces', 'approval_requests'] LOOP
    CALL app.grant_purposes(t, 'SELECT', ARRAY['portal_session']);
  END LOOP;
END
$$;
CALL app.grant_purposes('portal_grants', 'UPDATE', ARRAY['portal_session']);
CALL app.grant_purposes('content_comments', 'INSERT', ARRAY['portal_session']);

-- The session lookup by device digest runs as a job before any grant context exists.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['portal_grants', 'portal_contacts', 'workspaces'] LOOP
    CALL app.grant_purposes(t, 'SELECT', ARRAY['portal_context']);
  END LOOP;
END
$$;

SET ROLE shoutory_definer;

-- The members of a step who can decide now. A portal step lists contacts, and a contact counts while active.
CREATE OR REPLACE FUNCTION app.approval_step_candidates(p_ws uuid, p_step jsonb)
RETURNS uuid[]
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  found uuid[];
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  IF p_step ->> 'kind' = 'portal' THEN
    SELECT coalesce(array_agg(c.id ORDER BY c.id), '{}') INTO found
      FROM app.portal_contacts AS c
      WHERE c.workspace_id = p_ws AND c.status = 'active'
        AND c.id::text IN (SELECT jsonb_array_elements_text(p_step -> 'contacts'));
  ELSE
    SELECT coalesce(array_agg(m.user_id ORDER BY m.user_id), '{}') INTO found
      FROM app.workspace_members AS m JOIN app.roles AS r ON r.id = m.role_id
      WHERE m.workspace_id = p_ws AND m.status = 'active' AND r.workspace_id IS NULL
        AND r.key IN ('owner', 'admin', 'editor', 'approver')
        AND CASE p_step ->> 'kind'
          WHEN 'members' THEN m.user_id::text IN (SELECT jsonb_array_elements_text(p_step -> 'approvers'))
          ELSE r.key = p_step ->> 'role_key' END;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN found;
END
$$;

-- A caller that goes on to open a request holds the workspace's policy row before it locks the open requests, so a
-- scope grant issued or revoked meanwhile sees either all of that request's review rows or none.
CREATE OR REPLACE FUNCTION app.approval_lock_open(p_ws uuid, p_post uuid)
RETURNS uuid[]
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  ids uuid[];
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  PERFORM 1 FROM app.approval_policies AS x WHERE x.workspace_id = p_ws AND x.active FOR SHARE;
  ids := ARRAY(SELECT r.id FROM app.approval_requests AS r
    WHERE r.workspace_id = p_ws AND r.post_id = p_post AND r.state = 'open' ORDER BY r.id);
  PERFORM 1 FROM app.approval_requests AS r WHERE r.workspace_id = p_ws AND r.id = ANY (ids) ORDER BY r.id FOR UPDATE;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN ids;
END
$$;

-- Opens one request for the covered targets of a post, or answers null when the policy does not cover it. It only
-- inserts: the callers have locked the rows it replaces. The targets leave `scheduled` for `needs_approval` and the
-- post shows as in review. A portal step freezes its contacts where a members step freezes its members.
CREATE OR REPLACE FUNCTION app.approval_submit(
  p_ws uuid, p_post uuid, p_version uuid, p_kind text, p_variants uuid[], p_requested_by uuid)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  origin text;
  pol record;
  plan jsonb;
  prints jsonb;
  made uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  SELECT p.origin INTO origin FROM app.posts AS p WHERE p.workspace_id = p_ws AND p.id = p_post;
  SELECT x.id, x.version, x.deletes_need_approval INTO pol FROM app.approval_policies AS x
    WHERE x.workspace_id = p_ws AND x.active AND (x.covered_origins IS NULL OR origin = ANY (x.covered_origins))
    FOR SHARE;
  IF NOT FOUND OR (p_kind = 'delete' AND NOT pol.deletes_need_approval) THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN NULL;
  END IF;
  SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object('step_no', s.step_no, 'kind', s.kind,
      'min_approvals', s.min_approvals, 'role_key', s.role_key)) || CASE WHEN s.kind = 'portal'
      THEN jsonb_build_object('contacts', coalesce((SELECT jsonb_agg(c.portal_contact_id ORDER BY c.portal_contact_id)
        FROM app.approval_step_portal_contacts AS c WHERE c.workspace_id = s.workspace_id AND c.step_id = s.id),
        '[]'::jsonb))
      ELSE jsonb_build_object('approvers', coalesce((SELECT jsonb_agg(a.user_id ORDER BY a.user_id)
        FROM app.approval_step_approvers AS a WHERE a.workspace_id = s.workspace_id AND a.step_id = s.id),
        '[]'::jsonb)) END ORDER BY s.step_no) INTO plan
    FROM app.approval_policy_steps AS s WHERE s.workspace_id = p_ws AND s.policy_id = pol.id;
  IF app.approval_no_eligible(p_ws, plan, p_post, p_version) IS NOT NULL THEN
    RAISE EXCEPTION 'approval: no_eligible_approver' USING ERRCODE = 'SH409';
  END IF;
  IF p_kind = 'publish' THEN
    UPDATE app.posts AS p SET status = 'in_review', updated_at = clock_timestamp()
      WHERE p.workspace_id = p_ws AND p.id = p_post AND p.status <> 'archived';
    UPDATE app.post_variants AS v SET frozen_version_id = p_version
      WHERE v.workspace_id = p_ws AND v.id = ANY (p_variants) AND v.frozen_version_id IS DISTINCT FROM p_version;
    UPDATE app.post_variants AS v SET schedule_state = 'needs_approval'
      WHERE v.workspace_id = p_ws AND v.id = ANY (p_variants) AND v.schedule_state = 'scheduled';
  END IF;
  SELECT jsonb_object_agg(v::text, app.approval_fingerprint_for(p_ws, v, p_kind,
      CASE WHEN p_kind = 'edit' THEN p_version END)) INTO prints FROM unnest(p_variants) AS v;
  BEGIN
    INSERT INTO app.approval_requests (workspace_id, post_id, version_id, kind, policy_id, policy_version, step_plan,
        variant_fingerprints, requested_by)
      VALUES (p_ws, p_post, p_version, p_kind, pol.id, pol.version, plan, prints, p_requested_by)
      RETURNING id INTO made;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'approval: request_already_open' USING ERRCODE = 'SH409';
  END;
  INSERT INTO app.outbox (workspace_id, type, payload)
    VALUES (p_ws, 'approval.requested', jsonb_build_object('request_id', made, 'post_id', p_post, 'kind', p_kind));
  PERFORM app.approval_scope_rows(p_ws, p_post, p_version, plan -> 0);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN made;
END
$$;

-- Writes the active policy and its steps. A first save has no expected version; an edit names the version it was read
-- at, and a stale one is refused. Steps are edited in place by their number, so a step keeps its row when it changes.
-- Answers whether allow_owner_override changed, which the route needs to ask for a fresh step-up before it commits.
CREATE OR REPLACE FUNCTION app.save_approval_policy(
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
  contacts uuid[];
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
    IF kind IS DISTINCT FROM 'members' AND kind IS DISTINCT FROM 'role' AND kind IS DISTINCT FROM 'portal' THEN
      RAISE EXCEPTION 'approval_policy: unknown step kind' USING ERRCODE = '22023';
    END IF;
    IF step.body ->> 'min_approvals' IS NULL OR step.body ->> 'min_approvals' !~ '^[0-9]{1,2}$'
       OR (step.body ->> 'min_approvals')::integer NOT BETWEEN 1 AND 25 THEN
      RAISE EXCEPTION 'approval_policy: min_approvals is from 1 to 25' USING ERRCODE = '22023';
    END IF;
    min_needed := (step.body ->> 'min_approvals')::integer;
    listed := ARRAY[]::uuid[];
    contacts := ARRAY[]::uuid[];
    IF kind = 'role' THEN
      IF role_key IS NULL OR role_key NOT IN ('owner', 'admin', 'approver', 'editor') THEN
        RAISE EXCEPTION 'approval_policy: unknown role key' USING ERRCODE = '22023';
      END IF;
    ELSIF kind = 'portal' THEN
      role_key := NULL;
      IF jsonb_typeof(step.body -> 'contacts') IS DISTINCT FROM 'array' THEN
        RAISE EXCEPTION 'approval_policy: a portal step lists its contacts' USING ERRCODE = '22023';
      END IF;
      IF jsonb_array_length(step.body -> 'contacts') > 25 THEN
        RAISE EXCEPTION 'approval_policy: contact_cap' USING ERRCODE = 'SH429';
      END IF;
      contacts := ARRAY(SELECT DISTINCT (a.v)::uuid FROM jsonb_array_elements_text(step.body -> 'contacts') AS a (v));
      IF cardinality(contacts) = 0 OR min_needed > cardinality(contacts) THEN
        RAISE EXCEPTION 'approval_policy: min_approvals exceeds the listed contacts' USING ERRCODE = '22023';
      END IF;
      IF (SELECT count(*) FROM app.portal_contacts AS c
          WHERE c.workspace_id = save_approval_policy.workspace_id AND c.id = ANY (contacts)
            AND c.status = 'active') <> cardinality(contacts) THEN
        RAISE EXCEPTION 'approval_policy: a contact is not active in this workspace' USING ERRCODE = '22023';
      END IF;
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
    DELETE FROM app.approval_step_portal_contacts AS c
      WHERE c.workspace_id = save_approval_policy.workspace_id AND c.step_id = step_row
        AND c.portal_contact_id <> ALL (contacts);
    INSERT INTO app.approval_step_portal_contacts (workspace_id, step_id, portal_contact_id)
      SELECT save_approval_policy.workspace_id, step_row, u FROM unnest(contacts) AS u
      ON CONFLICT DO NOTHING;
  END LOOP;
  DELETE FROM app.approval_policy_steps AS t
    WHERE t.workspace_id = save_approval_policy.workspace_id AND t.policy_id = saved
      AND t.step_no > jsonb_array_length(save_approval_policy.steps);

  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN QUERY SELECT saved, newer, changed;
END
$$;

-- One decision on the current step of an open request, for a member or a portal contact. The caller has checked who
-- the decider is and holds nothing but that decider's own rows; this takes the request lock, and so serialises every
-- decision, withdrawal and override of one request. Whoever authored the post or created its version never decides.
-- The decider must be named by the step the request froze and still be able to decide now. A target that changed
-- since the request opened answers stale_version and writes nothing. The last approval of the last step grants each
-- covered target (approval_finalize). It does not audit: each caller records the decision under its own actor.
CREATE FUNCTION app.approval_decide(
  p_ws uuid, p_request uuid, p_kind text, p_decider uuid, p_grant uuid, p_claimed_name text, p_claimed_email text,
  p_decision text, p_note text, p_providers jsonb)
RETURNS TABLE (outcome text, request_state text, decided_step integer, decided_post uuid, decided_id uuid)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  made constant uuid := uuidv7();
  req record;
  step jsonb;
  in_step boolean;
  identity uuid;
  result text;
  closing text;
  ended text;
  upcoming integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  PERFORM 1 FROM app.approval_policies AS x WHERE x.workspace_id = p_ws AND x.active FOR SHARE;
  SELECT x.* INTO req FROM app.approval_requests AS x WHERE x.workspace_id = p_ws AND x.id = p_request FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'approval: refused' USING ERRCODE = '42501';
  END IF;
  IF req.state IN ('approved', 'changes_requested') THEN
    RAISE EXCEPTION 'approval: already_decided' USING ERRCODE = 'SH409';
  ELSIF req.state <> 'open' THEN
    RAISE EXCEPTION 'approval: request_not_open' USING ERRCODE = 'SH409';
  END IF;
  IF p_kind = 'member' AND (p_decider IS NOT DISTINCT FROM (SELECT p.author_id FROM app.posts AS p
       WHERE p.workspace_id = p_ws AND p.id = req.post_id)
     OR p_decider IS NOT DISTINCT FROM (SELECT f.created_by FROM app.post_versions AS f
       WHERE f.workspace_id = p_ws AND f.id = req.version_id)) THEN
    RAISE EXCEPTION 'approval: self_approval_forbidden' USING ERRCODE = 'SH403';
  END IF;
  SELECT e INTO step FROM jsonb_array_elements(req.step_plan) AS e WHERE (e ->> 'step_no')::integer = req.current_step;
  in_step := CASE
    WHEN p_kind = 'portal' THEN step ->> 'kind' = 'portal' AND step -> 'contacts' @> to_jsonb(p_decider::text)
    WHEN step ->> 'kind' = 'members' THEN step -> 'approvers' @> to_jsonb(p_decider::text)
    WHEN step ->> 'kind' = 'role' THEN EXISTS (SELECT 1 FROM app.workspace_members AS m
      JOIN app.roles AS ro ON ro.id = m.role_id
      WHERE m.workspace_id = p_ws AND m.user_id = p_decider AND m.status = 'active' AND ro.workspace_id IS NULL
        AND ro.key = step ->> 'role_key')
    ELSE false END;
  IF NOT in_step THEN
    RAISE EXCEPTION 'approval: not_in_step' USING ERRCODE = 'SH403';
  ELSIF NOT (p_decider = ANY (app.approval_step_candidates(p_ws, step))) THEN
    RAISE EXCEPTION 'approval: role_lost' USING ERRCODE = 'SH403';
  END IF;
  IF EXISTS (SELECT 1 FROM app.approval_decisions AS d WHERE d.workspace_id = p_ws AND d.request_id = p_request
      AND d.step_no = req.current_step AND d.cycle = req.cycle AND d.decider_kind = p_kind AND d.decider_id = p_decider
      AND d.decision IN ('approve', 'request_changes', 'reject')) THEN
    RAISE EXCEPTION 'approval: already_decided' USING ERRCODE = 'SH409';
  END IF;
  PERFORM 1 FROM app.posts AS p WHERE p.workspace_id = p_ws AND p.id = req.post_id FOR NO KEY UPDATE;
  PERFORM 1 FROM app.post_variants AS v WHERE v.workspace_id = p_ws
    AND v.id IN (SELECT k::uuid FROM jsonb_object_keys(req.variant_fingerprints) AS k) ORDER BY v.id FOR NO KEY UPDATE;
  IF EXISTS (SELECT 1 FROM jsonb_each_text(req.variant_fingerprints) AS f
      LEFT JOIN app.post_variants AS v ON v.workspace_id = p_ws AND v.id = f.key::uuid
      WHERE v.id IS NULL OR (req.kind = 'publish' AND v.schedule_state <> 'needs_approval')
        OR app.approval_fingerprint_for(p_ws, f.key::uuid, req.kind,
          CASE WHEN req.kind = 'edit' THEN req.version_id END) IS DISTINCT FROM f.value) THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN QUERY SELECT 'stale_version'::text, req.state, req.current_step, req.post_id, NULL::uuid;
    RETURN;
  END IF;
  IF p_kind = 'portal' THEN
    identity := uuidv7();
    INSERT INTO app.portal_contact_identities (id, workspace_id, portal_contact_id, claimed_name, claimed_email)
      VALUES (identity, p_ws, p_decider, p_claimed_name, p_claimed_email);
  END IF;
  INSERT INTO app.approval_decisions (id, workspace_id, request_id, step_no, decider_kind, decider_id, decision, cycle,
      comment, claimed_identity_id, portal_grant_id)
    VALUES (made, p_ws, p_request, req.current_step, p_kind, p_decider, p_decision, req.cycle, p_note, identity,
      p_grant);
  IF p_decision <> 'approve' THEN
    closing := CASE p_decision WHEN 'reject' THEN 'rejected' ELSE 'changes_requested' END;
    UPDATE app.approval_requests AS x SET state = 'changes_requested', closed_reason = closing,
        updated_at = clock_timestamp() WHERE x.workspace_id = p_ws AND x.id = p_request;
    UPDATE app.posts AS p SET status = 'changes_requested', updated_at = clock_timestamp()
      WHERE p.workspace_id = p_ws AND p.id = req.post_id AND p.status = 'in_review';
    result := closing;
  ELSIF (SELECT count(*) FROM app.approval_decisions AS d WHERE d.workspace_id = p_ws AND d.request_id = p_request
      AND d.step_no = req.current_step AND d.cycle = req.cycle AND d.decision = 'approve')
      < (step ->> 'min_approvals')::integer THEN
    result := 'recorded';
  ELSIF EXISTS (SELECT 1 FROM jsonb_array_elements(req.step_plan) AS e WHERE (e ->> 'step_no')::integer > req.current_step) THEN
    SELECT min((e ->> 'step_no')::integer) INTO upcoming FROM jsonb_array_elements(req.step_plan) AS e
      WHERE (e ->> 'step_no')::integer > req.current_step;
    UPDATE app.approval_requests AS x SET current_step = upcoming, updated_at = clock_timestamp()
      WHERE x.workspace_id = p_ws AND x.id = p_request;
    PERFORM app.approval_scope_rows(p_ws, req.post_id, req.version_id,
      (SELECT e FROM jsonb_array_elements(req.step_plan) AS e WHERE (e ->> 'step_no')::integer = upcoming));
    result := 'recorded';
  ELSE
    PERFORM app.approval_finalize(p_ws, p_request, p_providers);
    result := 'approved';
  END IF;
  INSERT INTO app.outbox (workspace_id, type, payload)
    VALUES (p_ws, 'approval.decided', jsonb_build_object('request_id', p_request, 'post_id', req.post_id,
      'decision', p_decision, 'step_no', req.current_step, 'outcome', result));
  SELECT x.state INTO ended FROM app.approval_requests AS x WHERE x.workspace_id = p_ws AND x.id = p_request;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN QUERY SELECT result, ended, req.current_step, req.post_id, made;
END
$$;

-- A member decides: the caller must be a signed-in user of the workspace, and the decision is audited under their id.
CREATE OR REPLACE FUNCTION app.decide_approval_step(
  p_ws uuid, p_request uuid, p_decision text, p_comment text, p_providers jsonb, p_request_id text, p_ip bytea)
RETURNS TABLE (outcome text, request_state text)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  note constant text := nullif(btrim(p_comment), '');
  done record;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL OR NOT (p_ws = ANY (app.ws_ids())) THEN
    RAISE EXCEPTION 'approval: refused' USING ERRCODE = '42501';
  END IF;
  IF p_decision IS NULL OR p_decision NOT IN ('approve', 'request_changes', 'reject')
     OR (p_decision = 'request_changes' AND note IS NULL) THEN
    RAISE EXCEPTION 'approval: refused' USING ERRCODE = '22023';
  END IF;
  SELECT d.* INTO done FROM app.approval_decide(p_ws, p_request, 'member', caller, NULL, NULL, NULL, p_decision, note,
    p_providers) AS d;
  IF done.outcome <> 'stale_version' THEN
    PERFORM app.audit_insert('approval.decided', 'approval_request', p_request::text, p_request_id, p_ip,
      jsonb_build_object('decision', p_decision, 'step_no', done.decided_step, 'outcome', done.outcome,
        'post_id', done.decided_post));
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN QUERY SELECT done.outcome, done.request_state;
END
$$;

-- Shows a request to the live scope grants of the contacts of one step, when that step is a portal step. The caller
-- holds the policy row, so a scope grant issued or revoked meanwhile sees all of the request's rows or none.
CREATE FUNCTION app.approval_scope_rows(p_ws uuid, p_post uuid, p_version uuid, p_step jsonb)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  IF p_step ->> 'kind' = 'portal' THEN
    INSERT INTO app.client_review_items (workspace_id, grant_id, post_id, version_id, expires_at)
      SELECT p_ws, g.id, p_post, p_version, g.expires_at FROM app.portal_grants AS g
        WHERE g.workspace_id = p_ws AND g.scope = 'workspace_review_scope' AND g.revoked_at IS NULL
          AND g.expires_at > clock_timestamp() AND p_step -> 'contacts' @> to_jsonb(g.portal_contact_id::text)
      ON CONFLICT DO NOTHING;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- The callers that open a request for a post they have just made hold the workspace's policy row before they lock
-- media, for the reason approval_lock_open gives.
CREATE FUNCTION app.approval_lock_policy(p_ws uuid)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  PERFORM 1 FROM app.approval_policies AS x WHERE x.workspace_id = p_ws AND x.active FOR SHARE;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

CREATE OR REPLACE FUNCTION app.commit_import(workspace_id uuid, job_id uuid, rows jsonb)
RETURNS TABLE (job_state text, imported integer, failed integer)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  held text;
  item jsonb;
  made record;
  stored record;
  slot jsonb;
  numbered integer;
  reason text;
  said text;
  added integer := 0;
  lost integer := 0;
  rest integer;
  scheduled uuid[];
BEGIN
  PERFORM set_config('app.job_purpose', 'commit_import', true);
  PERFORM app.media_caller(commit_import.workspace_id, 3, false);
  PERFORM app.approval_lock_policy(commit_import.workspace_id);
  SELECT j.state INTO held FROM app.import_jobs AS j
    WHERE j.workspace_id = commit_import.workspace_id AND j.id = commit_import.job_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'import: refused' USING ERRCODE = '42501';
  END IF;
  IF held NOT IN ('validated', 'importing', 'done') THEN
    RAISE EXCEPTION 'import: wrong_state' USING ERRCODE = 'SH409';
  END IF;
  IF jsonb_typeof(commit_import.rows) IS DISTINCT FROM 'array' OR jsonb_array_length(commit_import.rows) > 50 THEN
    RAISE EXCEPTION 'import: the batch is out of bounds' USING ERRCODE = '22023';
  END IF;
  FOR item IN SELECT x FROM jsonb_array_elements(CASE WHEN held = 'done' THEN '[]'::jsonb ELSE commit_import.rows END) AS x
      ORDER BY (x ->> 'row_no')::integer LOOP
    numbered := (item ->> 'row_no')::integer;
    SELECT r.post_id, r.commit_error, r.errors INTO stored FROM app.import_rows AS r
      WHERE r.workspace_id = commit_import.workspace_id AND r.job_id = commit_import.job_id AND r.row_no = numbered;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'import: the batch is out of bounds' USING ERRCODE = '22023';
    END IF;
    IF stored.post_id IS NOT NULL OR stored.commit_error IS NOT NULL OR stored.errors <> '[]'::jsonb THEN
      CONTINUE;
    END IF;
    IF item ->> 'error' IS NOT NULL THEN
      IF item ->> 'error' <> ALL (ARRAY['channels_required', 'unknown_channel', 'channel_not_connected',
          'duplicate_channel', 'bad_date', 'bad_time', 'bad_zone', 'invalid_zone', 'bad_fold', 'text_has_nul',
          'unknown_media', 'media_unavailable', 'mixed_media', 'unknown_label', 'too_many_labels',
          'unknown_campaign', 'campaign_archived', 'in_the_past', 'local_time_nonexistent',
          'local_time_ambiguous', 'text_too_long', 'text_empty', 'post_type_unsupported', 'media_too_many',
          'provider_unavailable', 'capability_missing', 'not_importable']) THEN
        RAISE EXCEPTION 'import: the batch is out of bounds' USING ERRCODE = '22023';
      END IF;
      UPDATE app.import_rows AS r SET commit_error = item ->> 'error'
        WHERE r.workspace_id = commit_import.workspace_id AND r.job_id = commit_import.job_id AND r.row_no = numbered;
      lost := lost + 1;
      CONTINUE;
    END IF;
    reason := NULL;
    BEGIN
      SELECT c.post_id, c.version_id INTO made
        FROM app.post_create(commit_import.workspace_id, item -> 'snapshot', decode(item ->> 'snapshot_hash', 'hex')) AS c;
      UPDATE app.posts AS p SET origin = 'csv'
        WHERE p.workspace_id = commit_import.workspace_id AND p.id = made.post_id;
      -- Every channel of a row has the same time, and a null list of variants means all of the post's variants.
      slot := item -> 'variants' -> 0;
      scheduled := app.post_schedule_apply(commit_import.workspace_id, made.post_id, NULL::uuid[],
        (slot ->> 'local_due')::timestamp, slot ->> 'due_tz', (slot ->> 'due_at')::timestamptz, false,
        made.version_id, slot ->> 'fold');
      PERFORM app.approval_submit(commit_import.workspace_id, made.post_id, made.version_id, 'publish', scheduled,
        app.principal_id());
      IF jsonb_array_length(coalesce(item -> 'label_ids', '[]'::jsonb)) > 0 THEN
        PERFORM app.post_labels_set(commit_import.workspace_id, made.post_id,
          ARRAY(SELECT jsonb_array_elements_text(item -> 'label_ids')::uuid));
      END IF;
      IF item ->> 'campaign_id' IS NOT NULL THEN
        PERFORM app.post_campaign_set(commit_import.workspace_id, made.post_id, (item ->> 'campaign_id')::uuid);
      END IF;
      UPDATE app.import_rows AS r SET post_id = made.post_id
        WHERE r.workspace_id = commit_import.workspace_id AND r.job_id = commit_import.job_id AND r.row_no = numbered;
      added := added + 1;
    EXCEPTION WHEN SQLSTATE 'SH409' OR SQLSTATE 'SH422' OR SQLSTATE '42501' OR SQLSTATE '53400' THEN
      GET STACKED DIAGNOSTICS said = MESSAGE_TEXT;
      reason := CASE said
        WHEN 'post: media_unavailable' THEN 'media_unavailable'
        WHEN 'post: channel_not_connected' THEN 'channel_not_connected'
        WHEN 'post: in_the_past' THEN 'in_the_past'
        WHEN 'label: refused' THEN 'unknown_label'
        WHEN 'label: post_label_cap' THEN 'too_many_labels'
        WHEN 'campaign: refused' THEN 'unknown_campaign'
        WHEN 'campaign: campaign_archived' THEN 'campaign_archived'
        WHEN 'approval: no_eligible_approver' THEN 'no_eligible_approver'
        ELSE 'not_importable'
      END;
    END;
    IF reason IS NOT NULL THEN
      UPDATE app.import_rows AS r SET commit_error = reason
        WHERE r.workspace_id = commit_import.workspace_id AND r.job_id = commit_import.job_id AND r.row_no = numbered;
      lost := lost + 1;
    END IF;
  END LOOP;
  SELECT count(*) INTO rest FROM app.import_rows AS r
    WHERE r.workspace_id = commit_import.workspace_id AND r.job_id = commit_import.job_id
      AND r.errors = '[]'::jsonb AND r.post_id IS NULL AND r.commit_error IS NULL;
  IF held <> 'done' THEN
    UPDATE app.import_jobs AS j SET state = CASE WHEN rest = 0 THEN 'done' ELSE 'importing' END,
        imported_rows = j.imported_rows + added, failed_rows = j.failed_rows + lost, updated_at = clock_timestamp()
      WHERE j.workspace_id = commit_import.workspace_id AND j.id = commit_import.job_id;
  END IF;
  SELECT j.state, j.imported_rows, j.failed_rows INTO job_state, imported, failed FROM app.import_jobs AS j
    WHERE j.workspace_id = commit_import.workspace_id AND j.id = commit_import.job_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN NEXT;
END
$$;

CREATE OR REPLACE FUNCTION app.recurrence_expand_apply(
  p_workspace uuid, p_rule uuid, p_version integer, p_cursor timestamp, p_next_cursor timestamp,
  p_margin_seconds integer, p_occurrences jsonb, p_rule_invalid boolean)
RETURNS TABLE (created integer, paused text)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  r app.recurrence_rules%ROWTYPE;
  reason text;
  made integer := 0;
  snap jsonb;
  snap_hash bytea;
  o record;
  new_post uuid;
  new_version uuid;
  failure text;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' THEN
    RAISE EXCEPTION 'recurrence: refused' USING ERRCODE = '42501';
  END IF;
  IF p_margin_seconds IS NULL OR p_margin_seconds < 0
      OR (NOT coalesce(p_rule_invalid, false) AND (jsonb_typeof(p_occurrences) IS DISTINCT FROM 'array'
        OR jsonb_array_length(p_occurrences) > 50)) THEN
    RAISE EXCEPTION 'recurrence: the margin or the occurrences are out of bounds' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'recurrence_expand_apply', true);
  SELECT x.* INTO r FROM app.recurrence_rules AS x WHERE x.workspace_id = p_workspace AND x.id = p_rule FOR UPDATE;
  IF NOT FOUND OR r.version <> p_version OR NOT r.active OR r.last_expanded_local IS DISTINCT FROM p_cursor THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN QUERY SELECT 0, NULL::text;
    RETURN;
  END IF;
  PERFORM app.approval_lock_policy(p_workspace);
  reason := CASE
    WHEN p_rule_invalid THEN 'rule_invalid'
    WHEN app.recurrence_template_problem(r.workspace_id, r.template_post_id) IS NOT NULL THEN 'template_unavailable'
    WHEN EXISTS (SELECT 1 FROM app.post_variants AS v
      JOIN app.channels AS c ON c.workspace_id = v.workspace_id AND c.id = v.channel_id
      WHERE v.workspace_id = r.workspace_id AND v.post_id = r.template_post_id
        AND c.connection_state NOT IN ('connected', 'disabled')) THEN 'channel_disconnected'
    WHEN app.tenancy_rank(r.workspace_id, r.created_by) < 3 THEN 'author_unavailable'
  END;
  IF reason IS NULL THEN
    SELECT f.snapshot, f.snapshot_hash INTO snap, snap_hash FROM app.posts AS p
      JOIN app.post_versions AS f ON f.workspace_id = p.workspace_id AND f.id = p.current_version_id
      WHERE p.workspace_id = r.workspace_id AND p.id = r.template_post_id;
    BEGIN
      FOR o IN
        SELECT (e.value ->> 'occurrence_local')::timestamp AS occurrence_local,
            (e.value ->> 'local_due')::timestamp AS local_due, (e.value ->> 'due_at')::timestamptz AS due_at
          FROM jsonb_array_elements(p_occurrences) AS e (value)
          ORDER BY 1
      LOOP
        CONTINUE WHEN o.due_at <= clock_timestamp() + make_interval(secs => p_margin_seconds);
        new_post := NULL;
        INSERT INTO app.posts (workspace_id, author_kind, author_id, status, origin, recurrence_rule_id, occurrence_local)
          VALUES (r.workspace_id, 'user', r.created_by, 'scheduled', 'recurrence', r.id, o.occurrence_local)
          ON CONFLICT (workspace_id, recurrence_rule_id, occurrence_local) WHERE recurrence_rule_id IS NOT NULL DO NOTHING
          RETURNING posts.id INTO new_post;
        CONTINUE WHEN new_post IS NULL;
        INSERT INTO app.post_versions (workspace_id, post_id, version_no, kind, snapshot, snapshot_hash, created_by)
          VALUES (r.workspace_id, new_post, 1, 'scheduled', snap, snap_hash, r.created_by)
          RETURNING post_versions.id INTO new_version;
        PERFORM app.post_apply_draft(r.workspace_id, new_post, snap -> 'draft');
        UPDATE app.posts AS p SET current_version_id = new_version
          WHERE p.workspace_id = r.workspace_id AND p.id = new_post;
        UPDATE app.post_variants AS v SET schedule_state = 'scheduled', frozen_version_id = new_version,
            local_due = o.local_due, due_tz = r.tz, due_at = o.due_at, due_disambiguation = NULL,
            publish_now = false, updated_at = v.created_at
          WHERE v.workspace_id = r.workspace_id AND v.post_id = new_post;
        PERFORM app.approval_submit(r.workspace_id, new_post, new_version, 'publish',
          ARRAY(SELECT v.id FROM app.post_variants AS v
            WHERE v.workspace_id = r.workspace_id AND v.post_id = new_post ORDER BY v.id), r.created_by);
        made := made + 1;
      END LOOP;
    EXCEPTION WHEN SQLSTATE 'SH422' OR SQLSTATE 'SH409' THEN
      GET STACKED DIAGNOSTICS failure = MESSAGE_TEXT;
      reason := CASE failure
        WHEN 'post: media_unavailable' THEN 'template_unavailable'
        WHEN 'approval: no_eligible_approver' THEN 'no_eligible_approver'
      END;
      IF reason IS NULL THEN
        RAISE;
      END IF;
      made := 0;
    END;
  END IF;
  IF reason IS NOT NULL THEN
    UPDATE app.recurrence_rules AS x SET active = false, pause_reason = reason, version = x.version + 1,
        updated_at = clock_timestamp()
      WHERE x.workspace_id = r.workspace_id AND x.id = r.id;
  ELSE
    UPDATE app.recurrence_rules AS x SET last_expanded_local = coalesce(p_next_cursor, x.last_expanded_local),
        updated_at = clock_timestamp()
      WHERE x.workspace_id = r.workspace_id AND x.id = r.id;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN QUERY SELECT made, reason;
END
$$;

CREATE OR REPLACE FUNCTION app.evergreen_fill_apply(
  p_workspace uuid, p_pool uuid, p_version integer, p_picks jsonb, p_status text)
RETURNS TABLE (created integer, status text)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  pool_queue uuid;
  zone text;
  paused timestamptz;
  pool app.evergreen_pools%ROWTYPE;
  pick record;
  it app.evergreen_items%ROWTYPE;
  snap jsonb;
  snap_hash bytea;
  new_post uuid;
  new_version uuid;
  claimed integer;
  made integer := 0;
  stopped boolean := false;
  media_failed boolean := false;
  no_approver boolean := false;
  unusable boolean := false;
  failure text;
  recorded text;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' THEN
    RAISE EXCEPTION 'evergreen: refused' USING ERRCODE = '42501';
  END IF;
  IF jsonb_typeof(p_picks) IS DISTINCT FROM 'array' OR jsonb_array_length(p_picks) > 50
      OR p_status IS NULL OR p_status NOT IN ('ok', 'pool_empty', 'too_soon', 'within_gap', 'channel_not_in_queue',
        'channel_not_connected', 'source_deleted', 'media_unavailable', 'author_unavailable', 'queue_paused',
        'no_free_slot') THEN
    RAISE EXCEPTION 'evergreen: the picks or the status are out of bounds' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'evergreen_fill_apply', true);
  SELECT x.queue_id INTO pool_queue FROM app.evergreen_pools AS x WHERE x.workspace_id = p_workspace AND x.id = p_pool;
  IF NOT FOUND THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN QUERY SELECT 0, 'stale'::text;
    RETURN;
  END IF;
  SELECT q.tz, q.paused_at INTO zone, paused FROM app.queues AS q
    WHERE q.workspace_id = p_workspace AND q.id = pool_queue FOR UPDATE;
  SELECT x.* INTO pool FROM app.evergreen_pools AS x WHERE x.workspace_id = p_workspace AND x.id = p_pool FOR UPDATE;
  IF NOT FOUND OR pool.version <> p_version THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN QUERY SELECT 0, 'stale'::text;
    RETURN;
  END IF;
  PERFORM app.approval_lock_policy(p_workspace);
  recorded := CASE
    WHEN paused IS NOT NULL THEN 'queue_paused'
    WHEN app.tenancy_rank(p_workspace, pool.created_by) < 3 THEN 'author_unavailable'
  END;
  IF recorded IS NULL THEN
    FOR pick IN
      SELECT (e.value ->> 'slot')::timestamptz AS slot, (e.value ->> 'item_id')::uuid AS item_id,
          (e.value ->> 'last_used_at')::timestamptz AS last_used, (e.value ->> 'uses')::integer AS uses
        FROM jsonb_array_elements(p_picks) WITH ORDINALITY AS e (value, ord) ORDER BY e.ord
    LOOP
      EXIT WHEN stopped;
      SELECT i.* INTO it FROM app.evergreen_items AS i
        WHERE i.workspace_id = p_workspace AND i.pool_id = p_pool AND i.id = pick.item_id FOR UPDATE;
      IF NOT FOUND OR it.uses <> pick.uses
          OR date_trunc('milliseconds', it.last_used_at) <> date_trunc('milliseconds', pick.last_used)
          OR pick.slot <= clock_timestamp() THEN
        stopped := true;
        CONTINUE;
      END IF;
      BEGIN
        SELECT f.snapshot, f.snapshot_hash INTO snap, snap_hash FROM app.post_versions AS f
          WHERE f.workspace_id = p_workspace AND f.id = it.source_version_id;
        IF EXISTS (SELECT 1 FROM app.posts AS sp
              WHERE sp.workspace_id = p_workspace AND sp.id = it.post_id AND sp.deleted_at IS NOT NULL)
            OR EXISTS (SELECT 1 FROM jsonb_array_elements(snap -> 'draft' -> 'variants') AS e (v)
              LEFT JOIN app.channels AS ch ON ch.workspace_id = p_workspace AND ch.id = (e.v ->> 'channel_id')::uuid
              LEFT JOIN app.queue_channels AS qc ON qc.workspace_id = p_workspace AND qc.queue_id = pool_queue
                AND qc.channel_id = ch.id
              WHERE qc.channel_id IS NULL OR ch.connection_state NOT IN ('connected', 'disabled')) THEN
          stopped := true;
          CONTINUE;
        END IF;
        INSERT INTO app.posts (workspace_id, author_kind, author_id, status, origin, evergreen_item_id)
          VALUES (p_workspace, 'user', pool.created_by, 'scheduled', 'evergreen', it.id)
          RETURNING posts.id INTO new_post;
        -- The claim is taken before the draft is written, which locks media: a slot held by someone else ends the pick
        -- before anything else is done for it.
        INSERT INTO app.queue_slot_claims (workspace_id, queue_id, slot_at, post_id)
          VALUES (p_workspace, pool_queue, pick.slot, new_post)
          ON CONFLICT ON CONSTRAINT queue_slot_claims_pkey DO NOTHING;
        GET DIAGNOSTICS claimed = ROW_COUNT;
        IF claimed = 0 THEN
          RAISE EXCEPTION 'evergreen: slot_taken' USING ERRCODE = 'SH409';
        END IF;
        INSERT INTO app.post_versions (workspace_id, post_id, version_no, kind, snapshot, snapshot_hash, created_by)
          VALUES (p_workspace, new_post, 1, 'scheduled', snap, snap_hash, pool.created_by)
          RETURNING post_versions.id INTO new_version;
        PERFORM app.post_apply_draft(p_workspace, new_post, snap -> 'draft');
        UPDATE app.posts AS p SET current_version_id = new_version WHERE p.workspace_id = p_workspace AND p.id = new_post;
        UPDATE app.post_variants AS v SET schedule_state = 'scheduled', frozen_version_id = new_version,
            local_due = (pick.slot AT TIME ZONE zone)::timestamp, due_tz = zone, due_at = pick.slot,
            due_disambiguation = NULL, publish_now = false, admit_skip_until = NULL, updated_at = clock_timestamp()
          WHERE v.workspace_id = p_workspace AND v.post_id = new_post;
        PERFORM app.approval_submit(p_workspace, new_post, new_version, 'publish',
          ARRAY(SELECT v.id FROM app.post_variants AS v WHERE v.workspace_id = p_workspace AND v.post_id = new_post
            ORDER BY v.id), pool.created_by);
        UPDATE app.posts AS p SET queue_id = pool_queue, queue_slot_at = pick.slot
          WHERE p.workspace_id = p_workspace AND p.id = new_post;
        UPDATE app.evergreen_items AS i SET last_used_at = pick.slot, uses = i.uses + 1
          WHERE i.workspace_id = p_workspace AND i.id = it.id;
        made := made + 1;
      EXCEPTION
        WHEN SQLSTATE 'SH409' OR SQLSTATE 'SH422' OR data_exception OR integrity_constraint_violation THEN
          GET STACKED DIAGNOSTICS failure = MESSAGE_TEXT;
          stopped := true;
          media_failed := failure = 'post: media_unavailable';
          no_approver := failure = 'approval: no_eligible_approver';
          unusable := failure NOT IN ('evergreen: slot_taken', 'post: media_unavailable',
            'approval: no_eligible_approver');
      END;
    END LOOP;
  END IF;
  UPDATE app.evergreen_pools AS x SET last_fill_at = clock_timestamp(),
      last_fill_status = CASE WHEN media_failed THEN 'media_unavailable' WHEN no_approver THEN 'no_eligible_approver'
        WHEN unusable THEN 'item_unusable'
        ELSE coalesce(recorded, p_status) END,
      updated_at = clock_timestamp()
    WHERE x.workspace_id = p_workspace AND x.id = p_pool;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN QUERY SELECT made, coalesce(recorded, 'done');
END
$$;

-- Issues a grant to one contact and ends the contact's older one. An `items` grant names the versions it shows; a
-- scope grant shows the requests that wait on the contact now, and approval_submit adds the later ones. A scope grant
-- takes the policy row first, as the callers of approval_submit do, then the contact, then its grants.
CREATE FUNCTION app.issue_portal_grant(
  p_ws uuid, p_contact uuid, p_scope text, p_items jsonb, p_token_hash bytea, p_expires timestamptz)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  made constant uuid := uuidv7();
  stamp constant timestamptz := clock_timestamp();
  asked integer;
  seen integer;
  violated text;
BEGIN
  PERFORM set_config('app.job_purpose', 'portal_grant_admin', true);
  IF p_ws IS NULL OR p_contact IS NULL OR p_scope IS NULL OR p_token_hash IS NULL OR p_expires IS NULL THEN
    RAISE EXCEPTION 'portal: invalid grant' USING ERRCODE = '22023';
  END IF;
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL OR NOT (p_ws = ANY (app.ws_ids()))
     OR app.tenancy_rank(p_ws, caller) < app.role_weight('admin') THEN
    RAISE EXCEPTION 'portal: refused' USING ERRCODE = '42501';
  END IF;
  IF p_scope NOT IN ('items', 'workspace_review_scope') OR p_expires <= stamp
     OR p_expires > stamp + interval '90 days'
     OR (p_scope = 'items' AND (jsonb_typeof(p_items) IS DISTINCT FROM 'array'
       OR jsonb_array_length(p_items) NOT BETWEEN 1 AND 100))
     OR (p_scope <> 'items' AND p_items IS NOT NULL) THEN
    RAISE EXCEPTION 'portal: invalid grant' USING ERRCODE = '22023';
  END IF;
  IF p_scope = 'items' AND EXISTS (SELECT 1 FROM jsonb_array_elements(p_items) AS e
      WHERE jsonb_typeof(e) IS DISTINCT FROM 'object'
        OR NOT coalesce(e ->> 'post_id' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$', false)
        OR NOT coalesce(e ->> 'version_id' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$', false))
  THEN
    RAISE EXCEPTION 'portal: invalid grant' USING ERRCODE = '22023';
  END IF;
  -- An items grant also ends the contact's older grant, which may be a scope grant, so the policy row is taken for both.
  PERFORM 1 FROM app.approval_policies AS x WHERE x.workspace_id = p_ws AND x.active FOR UPDATE;
  PERFORM 1 FROM app.portal_contacts AS c
    WHERE c.workspace_id = p_ws AND c.id = p_contact AND c.status = 'active' FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'portal: refused' USING ERRCODE = '42501';
  END IF;
  IF p_scope = 'items' THEN
    WITH n AS (SELECT DISTINCT (e ->> 'post_id')::uuid AS pid, (e ->> 'version_id')::uuid AS vid
      FROM jsonb_array_elements(p_items) AS e)
    SELECT count(*), count(*) FILTER (WHERE EXISTS (SELECT 1 FROM app.post_versions AS v
        JOIN app.posts AS p ON p.workspace_id = v.workspace_id AND p.id = v.post_id AND p.deleted_at IS NULL
        WHERE v.workspace_id = p_ws AND v.post_id = n.pid AND v.id = n.vid)) INTO asked, seen FROM n;
    IF asked <> seen THEN
      RAISE EXCEPTION 'portal: refused' USING ERRCODE = '42501';
    END IF;
  END IF;
  PERFORM 1 FROM app.portal_grants AS g
    WHERE g.workspace_id = p_ws AND g.portal_contact_id = p_contact AND g.revoked_at IS NULL ORDER BY g.id FOR UPDATE;
  UPDATE app.client_review_items AS i SET revoked_at = stamp
    WHERE i.workspace_id = p_ws AND i.revoked_at IS NULL
      AND i.grant_id IN (SELECT g.id FROM app.portal_grants AS g
        WHERE g.workspace_id = p_ws AND g.portal_contact_id = p_contact AND g.revoked_at IS NULL);
  UPDATE app.portal_grants AS g SET revoked_at = stamp
    WHERE g.workspace_id = p_ws AND g.portal_contact_id = p_contact AND g.revoked_at IS NULL;
  BEGIN
    INSERT INTO app.portal_grants (id, workspace_id, portal_contact_id, scope, expires_at, created_by, token_hash)
      VALUES (made, p_ws, p_contact, p_scope, p_expires, caller, p_token_hash);
  EXCEPTION WHEN unique_violation THEN
    GET STACKED DIAGNOSTICS violated = CONSTRAINT_NAME;
    IF violated IS DISTINCT FROM 'portal_grants_token_key' THEN
      RAISE;
    END IF;
    RAISE EXCEPTION 'portal: token_reused' USING ERRCODE = 'SH409';
  END;
  IF p_scope = 'items' THEN
    INSERT INTO app.client_review_items (workspace_id, grant_id, post_id, version_id, expires_at)
      SELECT DISTINCT p_ws, made, (e ->> 'post_id')::uuid, (e ->> 'version_id')::uuid, p_expires
        FROM jsonb_array_elements(p_items) AS e;
  ELSE
    INSERT INTO app.client_review_items (workspace_id, grant_id, post_id, version_id, expires_at)
      SELECT r.workspace_id, made, r.post_id, r.version_id, p_expires FROM app.approval_requests AS r
        WHERE r.workspace_id = p_ws AND r.state = 'open'
          AND EXISTS (SELECT 1 FROM jsonb_array_elements(r.step_plan) AS e
            WHERE (e ->> 'step_no')::integer = r.current_step AND e ->> 'kind' = 'portal'
              AND e -> 'contacts' @> to_jsonb(p_contact::text))
      ON CONFLICT DO NOTHING;
  END IF;
  PERFORM app.audit_insert('portal.grant_issued', 'portal_grant', made::text, NULL, NULL,
    jsonb_build_object('portal_contact_id', p_contact, 'scope', p_scope, 'expires_at', p_expires));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN made;
END
$$;

-- Ends a grant and its review rows in one transaction, so the portal policy reads the row alone. Ending a grant that
-- has ended already changes nothing.
CREATE FUNCTION app.revoke_portal_grant(p_ws uuid, p_grant uuid)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  stamp constant timestamptz := clock_timestamp();
  held record;
  ended timestamptz;
BEGIN
  PERFORM set_config('app.job_purpose', 'portal_grant_admin', true);
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL OR NOT (p_ws = ANY (app.ws_ids()))
     OR app.tenancy_rank(p_ws, caller) < app.role_weight('admin') THEN
    RAISE EXCEPTION 'portal: refused' USING ERRCODE = '42501';
  END IF;
  SELECT g.scope, g.portal_contact_id INTO held FROM app.portal_grants AS g
    WHERE g.workspace_id = p_ws AND g.id = p_grant;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'portal: refused' USING ERRCODE = '42501';
  END IF;
  IF held.scope = 'workspace_review_scope' THEN
    PERFORM 1 FROM app.approval_policies AS x WHERE x.workspace_id = p_ws AND x.active FOR UPDATE;
  END IF;
  PERFORM 1 FROM app.portal_contacts AS c WHERE c.workspace_id = p_ws AND c.id = held.portal_contact_id FOR UPDATE;
  SELECT g.revoked_at INTO ended FROM app.portal_grants AS g WHERE g.workspace_id = p_ws AND g.id = p_grant FOR UPDATE;
  IF ended IS NULL THEN
    UPDATE app.portal_grants AS g SET revoked_at = stamp WHERE g.workspace_id = p_ws AND g.id = p_grant;
    UPDATE app.client_review_items AS i SET revoked_at = stamp
      WHERE i.workspace_id = p_ws AND i.grant_id = p_grant AND i.revoked_at IS NULL;
    PERFORM app.audit_insert('portal.grant_revoked', 'portal_grant', p_grant::text, NULL, NULL,
      jsonb_build_object('portal_contact_id', held.portal_contact_id, 'scope', held.scope));
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- The session lookup: the live grant behind a device digest, with the workspace and organization it belongs to. It runs
-- as a job under its own purpose before any grant context exists, and answers no row for anything that is not live.
CREATE FUNCTION app.portal_context(p_device bytea)
RETURNS TABLE (grant_id uuid, workspace_id uuid, organization_id uuid, portal_contact_id uuid, scope text)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR app.job_purpose() IS DISTINCT FROM 'portal_context' THEN
    RAISE EXCEPTION 'portal: refused' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY SELECT g.id, g.workspace_id, w.organization_id, g.portal_contact_id, g.scope
    FROM app.portal_grants AS g
    JOIN app.portal_contacts AS c ON c.workspace_id = g.workspace_id AND c.id = g.portal_contact_id
      AND c.status = 'active'
    JOIN app.workspaces AS w ON w.id = g.workspace_id
    WHERE g.device_cookie_hash = p_device AND g.revoked_at IS NULL AND g.expires_at > clock_timestamp();
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- The one entry of every portal call: a portal principal on a review link, in the workspace it holds, whose grant is
-- live. It holds the grant FOR SHARE and answers the contact. Every refusal reads the same.
CREATE FUNCTION app.portal_lock_grant(p_ws uuid)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  mine constant uuid := app.portal_grant_id();
  contact uuid;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'portal' OR app.portal_link_kind() IS DISTINCT FROM 'review'
     OR mine IS NULL OR NOT (p_ws = ANY (app.ws_ids())) THEN
    RAISE EXCEPTION 'portal: refused' USING ERRCODE = '42501';
  END IF;
  SELECT g.portal_contact_id INTO contact FROM app.portal_grants AS g
    WHERE g.workspace_id = p_ws AND g.id = mine AND g.revoked_at IS NULL AND g.expires_at > clock_timestamp()
    FOR SHARE;
  IF contact IS NULL OR NOT EXISTS (SELECT 1 FROM app.portal_contacts AS c
      WHERE c.workspace_id = p_ws AND c.id = contact AND c.status = 'active') THEN
    RAISE EXCEPTION 'portal: refused' USING ERRCODE = '42501';
  END IF;
  RETURN contact;
END
$$;

-- A page of 50 in version id order; the next page names the last version id of this one.
CREATE FUNCTION app.portal_list_items(p_ws uuid, p_after uuid)
RETURNS TABLE (post_id uuid, version_id uuid, expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'portal_session', true);
  PERFORM app.portal_lock_grant(p_ws);
  RETURN QUERY SELECT i.post_id, i.version_id, i.expires_at FROM app.client_review_items AS i
    JOIN app.posts AS p ON p.workspace_id = i.workspace_id AND p.id = i.post_id AND p.deleted_at IS NULL
    WHERE i.workspace_id = p_ws AND i.grant_id = app.portal_grant_id() AND i.revoked_at IS NULL
      AND i.expires_at > clock_timestamp() AND (p_after IS NULL OR i.version_id > p_after)
    ORDER BY i.version_id LIMIT 50;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- The only way a portal session reads a post: one version the grant names, as it was saved.
CREATE FUNCTION app.portal_read_item(p_ws uuid, p_post uuid, p_version uuid)
RETURNS TABLE (post_id uuid, version_id uuid, version_no integer, snapshot jsonb, created_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'portal_session', true);
  PERFORM app.portal_lock_grant(p_ws);
  RETURN QUERY SELECT v.post_id, v.id, v.version_no, v.snapshot, v.created_at FROM app.client_review_items AS i
    JOIN app.posts AS p ON p.workspace_id = i.workspace_id AND p.id = i.post_id AND p.deleted_at IS NULL
    JOIN app.post_versions AS v ON v.workspace_id = i.workspace_id AND v.post_id = i.post_id AND v.id = i.version_id
    WHERE i.workspace_id = p_ws AND i.grant_id = app.portal_grant_id() AND i.post_id = p_post
      AND i.version_id = p_version AND i.revoked_at IS NULL AND i.expires_at > clock_timestamp();
  IF NOT FOUND THEN
    RAISE EXCEPTION 'portal: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- A client comment on a version the grant names; the author is the contact of the grant.
CREATE FUNCTION app.portal_comment(p_ws uuid, p_post uuid, p_version uuid, p_body text)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  made constant uuid := uuidv7();
  note constant text := nullif(btrim(p_body), '');
  mine constant uuid := app.portal_grant_id();
  contact uuid;
  org uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'portal_session', true);
  contact := app.portal_lock_grant(p_ws);
  PERFORM 1 FROM app.client_review_items AS i
    WHERE i.workspace_id = p_ws AND i.grant_id = mine AND i.post_id = p_post AND i.version_id = p_version
      AND i.revoked_at IS NULL AND i.expires_at > clock_timestamp();
  IF NOT FOUND THEN
    RAISE EXCEPTION 'portal: refused' USING ERRCODE = '42501';
  ELSIF note IS NULL OR char_length(note) > 2000 THEN
    RAISE EXCEPTION 'portal: invalid comment' USING ERRCODE = '22023';
  END IF;
  INSERT INTO app.content_comments (id, workspace_id, post_id, version_id, visibility, author_kind, author_id, body)
    VALUES (made, p_ws, p_post, p_version, 'client', 'portal', contact, note);
  SELECT w.organization_id INTO org FROM app.workspaces AS w WHERE w.id = p_ws;
  PERFORM app.audit_append(p_ws, org, 'portal', contact::text, 'portal.comment_created', 'comment', made::text,
    NULL, NULL, jsonb_build_object('post_id', p_post, 'version_id', p_version, 'portal_grant_id', mine));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN made;
END
$$;

-- A contact decides a step: the grant must show the request's version, and the shared core does the rest. The identity
-- is what the decider typed; nobody checked it, so the decision records the contact, the grant and that claim.
CREATE FUNCTION app.portal_decide(
  p_ws uuid, p_request uuid, p_decision text, p_note text, p_providers jsonb, p_request_id text, p_ip bytea,
  p_ip_raw inet, p_claimed_name text, p_claimed_email text)
RETURNS TABLE (outcome text, request_state text)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  mine constant uuid := app.portal_grant_id();
  note constant text := nullif(btrim(p_note), '');
  name constant text := btrim(p_claimed_name);
  email constant text := btrim(p_claimed_email);
  contact uuid;
  org uuid;
  req record;
  done record;
BEGIN
  PERFORM set_config('app.job_purpose', 'portal_session', true);
  IF p_ws IS NULL THEN
    RAISE EXCEPTION 'portal: invalid decision' USING ERRCODE = '22023';
  END IF;
  -- A caller that is not a live review session is refused before any lock; the policy row is taken before the grant.
  IF app.principal_kind() IS DISTINCT FROM 'portal' OR app.portal_link_kind() IS DISTINCT FROM 'review'
     OR mine IS NULL OR NOT (p_ws = ANY (app.ws_ids())) OR NOT EXISTS (SELECT 1 FROM app.portal_grants AS g
       WHERE g.workspace_id = p_ws AND g.id = mine AND g.revoked_at IS NULL AND g.expires_at > clock_timestamp()) THEN
    RAISE EXCEPTION 'portal: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM app.approval_lock_policy(p_ws);
  contact := app.portal_lock_grant(p_ws);
  IF p_request IS NULL OR p_decision IS NULL OR p_decision NOT IN ('approve', 'request_changes', 'reject')
     OR (p_decision = 'request_changes' AND note IS NULL) OR p_providers IS NULL
     OR coalesce(char_length(name), 0) NOT BETWEEN 1 AND 200 OR coalesce(char_length(email), 0) NOT BETWEEN 3 AND 320
     OR p_ip_raw IS NULL OR octet_length(p_ip) IS DISTINCT FROM 32 THEN
    RAISE EXCEPTION 'portal: invalid decision' USING ERRCODE = '22023';
  END IF;
  SELECT x.post_id, x.version_id INTO req FROM app.approval_requests AS x
    WHERE x.workspace_id = p_ws AND x.id = p_request;
  IF NOT FOUND OR NOT EXISTS (SELECT 1 FROM app.client_review_items AS i
      WHERE i.workspace_id = p_ws AND i.grant_id = mine AND i.post_id = req.post_id
        AND i.version_id = req.version_id AND i.revoked_at IS NULL AND i.expires_at > clock_timestamp()) THEN
    RAISE EXCEPTION 'portal: refused' USING ERRCODE = '42501';
  END IF;
  SELECT d.* INTO done FROM app.approval_decide(p_ws, p_request, 'portal', contact, mine, name, email, p_decision,
    note, p_providers) AS d;
  IF done.outcome <> 'stale_version' THEN
    SELECT w.organization_id INTO org FROM app.workspaces AS w WHERE w.id = p_ws;
    PERFORM app.audit_append(p_ws, org, 'portal', contact::text, 'approval.decided', 'approval_request',
      p_request::text, p_request_id, p_ip, jsonb_build_object('decision', p_decision, 'step_no', done.decided_step,
        'outcome', done.outcome, 'post_id', done.decided_post, 'portal_grant_id', mine));
    INSERT INTO app.portal_decision_ips (decision_id, workspace_id, ip, ip_hmac)
      VALUES (done.decided_id, p_ws, substring(inet_send(p_ip_raw) FROM 5), p_ip);
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN QUERY SELECT done.outcome, done.request_state;
END
$$;

REVOKE ALL ON FUNCTION app.approval_decide(uuid, uuid, text, uuid, uuid, text, text, text, text, jsonb),
  app.approval_lock_policy(uuid), app.approval_scope_rows(uuid, uuid, uuid, jsonb), app.portal_lock_grant(uuid),
  app.issue_portal_grant(uuid, uuid, text, jsonb, bytea, timestamptz), app.revoke_portal_grant(uuid, uuid),
  app.portal_context(bytea), app.portal_list_items(uuid, uuid), app.portal_read_item(uuid, uuid, uuid),
  app.portal_comment(uuid, uuid, uuid, text),
  app.portal_decide(uuid, uuid, text, text, jsonb, text, bytea, inet, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.issue_portal_grant(uuid, uuid, text, jsonb, bytea, timestamptz),
  app.revoke_portal_grant(uuid, uuid), app.portal_context(bytea), app.portal_list_items(uuid, uuid),
  app.portal_read_item(uuid, uuid, uuid), app.portal_comment(uuid, uuid, uuid, text),
  app.portal_decide(uuid, uuid, text, text, jsonb, text, bytea, inet, text, text) TO shoutory_app;
RESET ROLE;
