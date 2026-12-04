-- Approval requests, the decisions on them and the grants that let a covered post publish, edit or delete. The three
-- tables are written only through definers: no runtime role holds a write privilege on them.

CREATE TABLE app.approval_requests (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  workspace_id uuid NOT NULL,
  post_id uuid NOT NULL,
  version_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('publish', 'edit', 'delete')),
  policy_id uuid NOT NULL,
  policy_version integer NOT NULL CHECK (policy_version > 0),
  -- The steps as they were at submit: an open request finishes under them when the policy is edited.
  step_plan jsonb NOT NULL CHECK (jsonb_typeof(step_plan) = 'array' AND octet_length(step_plan::text) <= 65536),
  state text NOT NULL DEFAULT 'open' CHECK (state IN (
    'open', 'approved', 'changes_requested', 'withdrawn', 'invalidated', 'no_eligible_approver')),
  closed_reason text CHECK (char_length(closed_reason) <= 64),
  current_step integer NOT NULL DEFAULT 1 CHECK (current_step BETWEEN 1 AND 5),
  cycle integer NOT NULL DEFAULT 0 CHECK (cycle >= 0),
  -- Variant id to the fingerprint the approver saw; the grants are per variant and kind.
  variant_fingerprints jsonb NOT NULL CHECK (
    jsonb_typeof(variant_fingerprints) = 'object' AND octet_length(variant_fingerprints::text) <= 65536),
  requested_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT approval_requests_workspace_id_key UNIQUE (workspace_id, id),
  FOREIGN KEY (workspace_id, post_id) REFERENCES app.posts (workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, post_id, version_id) REFERENCES app.post_versions (workspace_id, post_id, id)
    ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, policy_id) REFERENCES app.approval_policies (workspace_id, id)
);
-- shoutory:accepted-lock new empty table in this file
CREATE UNIQUE INDEX approval_requests_open_key ON app.approval_requests (workspace_id, post_id, kind)
  WHERE state = 'open';
-- shoutory:accepted-lock new empty table in this file
CREATE INDEX approval_requests_post_idx ON app.approval_requests (workspace_id, post_id, created_at DESC);
-- shoutory:accepted-lock new empty table in this file
CREATE INDEX approval_requests_policy_idx ON app.approval_requests (workspace_id, policy_id);
SELECT app.apply_rls_template('app.approval_requests'::regclass, 'W');

-- Append only. A decision that decides (approve, request_changes, reject) is unique per decider, step and cycle; an
-- undo appends an `undone` row and the next cycle lets the same decider decide again.
CREATE TABLE app.approval_decisions (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  workspace_id uuid NOT NULL,
  request_id uuid NOT NULL,
  step_no integer NOT NULL CHECK (step_no BETWEEN 1 AND 5),
  decider_kind text NOT NULL CHECK (decider_kind IN ('member', 'portal')),
  decider_id uuid NOT NULL,
  decision text NOT NULL CHECK (decision IN ('approve', 'request_changes', 'reject', 'comment', 'undone')),
  cycle integer NOT NULL CHECK (cycle >= 0),
  claimed_identity_id uuid,
  comment text CHECK (char_length(comment) <= 2000),
  fingerprint text CHECK (char_length(fingerprint) <= 128),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (workspace_id, request_id) REFERENCES app.approval_requests (workspace_id, id) ON DELETE CASCADE
);
-- shoutory:accepted-lock new empty table in this file
CREATE UNIQUE INDEX approval_decisions_decider_key ON app.approval_decisions
  (workspace_id, request_id, step_no, cycle, decider_kind, decider_id)
  WHERE decision IN ('approve', 'request_changes', 'reject');
-- shoutory:accepted-lock new empty table in this file
CREATE INDEX approval_decisions_step_idx ON app.approval_decisions (workspace_id, request_id, step_no);
SELECT app.apply_rls_template('app.approval_decisions'::regclass, 'A');

-- One live grant per variant and kind, consumed once by the admission of the operation it lets through.
CREATE TABLE app.approval_grants (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  workspace_id uuid NOT NULL,
  variant_id uuid NOT NULL,
  request_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('publish', 'edit', 'delete')),
  fingerprint text NOT NULL CHECK (char_length(fingerprint) BETWEEN 1 AND 128),
  manifest_digest text NOT NULL CHECK (char_length(manifest_digest) BETWEEN 1 AND 256),
  granted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  consumed_at timestamptz,
  consumed_by_operation_id uuid,
  revoked_at timestamptz,
  revoke_reason text CHECK (char_length(revoke_reason) <= 64),
  CONSTRAINT approval_grants_workspace_id_key UNIQUE (workspace_id, id),
  CONSTRAINT approval_grants_revoke_check CHECK ((revoked_at IS NULL) = (revoke_reason IS NULL)),
  CONSTRAINT approval_grants_one_end_check CHECK (consumed_at IS NULL OR revoked_at IS NULL),
  FOREIGN KEY (workspace_id, variant_id) REFERENCES app.post_variants (workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, request_id) REFERENCES app.approval_requests (workspace_id, id) ON DELETE CASCADE
);
-- shoutory:accepted-lock new empty table in this file
CREATE UNIQUE INDEX approval_grants_live_key ON app.approval_grants (workspace_id, variant_id, kind)
  WHERE consumed_at IS NULL AND revoked_at IS NULL;
-- shoutory:accepted-lock new empty table in this file
CREATE INDEX approval_grants_request_idx ON app.approval_grants (workspace_id, request_id);
-- shoutory:accepted-lock new empty table in this file
CREATE INDEX approval_grants_variant_idx ON app.approval_grants (workspace_id, variant_id);
SELECT app.apply_rls_template('app.approval_grants'::regclass, 'W');

GRANT SELECT ON app.approval_requests, app.approval_decisions, app.approval_grants TO shoutory_app;
GRANT SELECT, INSERT ON app.approval_requests, app.approval_decisions, app.approval_grants TO shoutory_definer;
GRANT UPDATE (state, closed_reason, current_step, cycle, variant_fingerprints, updated_at)
  ON app.approval_requests TO shoutory_definer;
GRANT UPDATE (consumed_at, consumed_by_operation_id, revoked_at, revoke_reason) ON app.approval_grants TO shoutory_definer;

-- The operation that a grant let through names it. The key is checked for new rows now and for the existing ones in the
-- migration that validates the foreign keys of this milestone.
ALTER TABLE app.operations ADD CONSTRAINT operations_approval_grant_fkey
  FOREIGN KEY (workspace_id, approval_grant_id) REFERENCES app.approval_grants (workspace_id, id) NOT VALID;

-- A rule or a pool that cannot get a request approved records that reason, as the paused rule and the last fill do for
-- their other reasons.
-- shoutory:accepted-lock small table, the lock is held for this migration only
ALTER TABLE app.recurrence_rules DROP CONSTRAINT recurrence_rules_pause_reason_check;
-- shoutory:accepted-lock same small table, same transaction
ALTER TABLE app.recurrence_rules ADD CONSTRAINT recurrence_rules_pause_reason_check CHECK (pause_reason IN (
  'user', 'template_unavailable', 'channel_disconnected', 'author_unavailable', 'rule_invalid',
  'no_eligible_approver')) NOT VALID;
-- shoutory:accepted-lock VALIDATE takes SHARE UPDATE EXCLUSIVE and scans the same small table, in the same transaction
ALTER TABLE app.recurrence_rules VALIDATE CONSTRAINT recurrence_rules_pause_reason_check;
-- shoutory:accepted-lock small table, the lock is held for this migration only
ALTER TABLE app.evergreen_pools DROP CONSTRAINT evergreen_pools_last_fill_status_check;
-- shoutory:accepted-lock same small table, same transaction
ALTER TABLE app.evergreen_pools ADD CONSTRAINT evergreen_pools_last_fill_status_check CHECK (last_fill_status IN (
  'ok', 'pool_empty', 'too_soon', 'within_gap', 'channel_not_in_queue', 'channel_not_connected', 'source_deleted',
  'media_unavailable', 'author_unavailable', 'queue_paused', 'no_free_slot', 'item_unusable',
  'no_eligible_approver')) NOT VALID;
-- shoutory:accepted-lock VALIDATE takes SHARE UPDATE EXCLUSIVE and scans the same small table, in the same transaction
ALTER TABLE app.evergreen_pools VALIDATE CONSTRAINT evergreen_pools_last_fill_status_check;

-- The internal helpers below read and write under their own purpose, so the definers that call them need no grants on
-- the approval tables.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['approval_policies', 'approval_policy_steps', 'approval_step_approvers',
      'approval_requests', 'approval_grants', 'posts', 'post_variants', 'post_versions', 'workspace_members',
      'organization_members', 'roles', 'workspaces'] LOOP
    CALL app.grant_purposes(t, 'SELECT', ARRAY['approval_core']);
  END LOOP;
END
$$;
CALL app.grant_purposes('approval_requests', 'INSERT', ARRAY['approval_core']);
CALL app.grant_purposes('approval_requests', 'UPDATE', ARRAY['approval_core']);
CALL app.grant_purposes('approval_grants', 'UPDATE', ARRAY['approval_core']);
CALL app.grant_purposes('post_variants', 'UPDATE', ARRAY['approval_core']);
CALL app.grant_purposes('posts', 'UPDATE', ARRAY['approval_core']);

SET ROLE shoutory_definer;

CREATE POLICY approval_core_insert ON app.outbox FOR INSERT TO shoutory_definer
  WITH CHECK ((SELECT app.job_purpose()) = 'approval_core');

-- Whether the workspace's active policy covers a post of this origin. A person asks about their own workspaces only;
-- a job (admission, the machine origins) asks about the workspace it works on.
CREATE FUNCTION app.approval_covers(p_ws uuid, p_origin text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  found boolean;
BEGIN
  IF app.principal_kind() = 'user' AND NOT (p_ws = ANY (app.ws_ids())) THEN
    RAISE EXCEPTION 'approval: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  SELECT EXISTS (SELECT 1 FROM app.approval_policies AS x WHERE x.workspace_id = p_ws AND x.active
    AND (x.covered_origins IS NULL OR p_origin = ANY (x.covered_origins))) INTO found;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN found;
END
$$;

-- The hash of what an approver saw: a fixed text of the kind, the target, the frozen version's snapshot hash (which
-- holds the content, the media and the resolved settings) and the local time with its zone. The live draft rows are
-- never read, and `due_at` is not bound: a nightly shift of the zone rules moves the instant without a new approval.
-- A request of kind edit names its own version; every other kind reads the version the target is frozen on.
CREATE FUNCTION app.approval_fingerprint_for(p_ws uuid, p_variant uuid, p_kind text, p_version uuid)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  made text;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  SELECT encode(sha256(convert_to(concat_ws('|', p_kind, v.id, v.channel_id, coalesce(v.locale, ''), v.post_type,
      encode(pv.snapshot_hash, 'hex'), coalesce(to_char(v.local_due, 'YYYY-MM-DD"T"HH24:MI:SS.US'), ''),
      coalesce(v.due_tz, '')), 'UTF8')), 'hex') INTO made
    FROM app.post_variants AS v
    JOIN app.post_versions AS pv ON pv.workspace_id = v.workspace_id AND pv.id = coalesce(p_version, v.frozen_version_id)
    WHERE v.workspace_id = p_ws AND v.id = p_variant;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN made;
END
$$;

REVOKE ALL ON FUNCTION app.approval_covers(uuid, text), app.approval_fingerprint_for(uuid, uuid, text, uuid)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.approval_covers(uuid, text) TO shoutory_app, shoutory_worker;

-- The members of a step who can decide now: active, in a role that may approve, and either listed or holding the
-- step's role.
CREATE FUNCTION app.approval_step_candidates(p_ws uuid, p_step jsonb)
RETURNS uuid[]
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  found uuid[];
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  SELECT coalesce(array_agg(m.user_id ORDER BY m.user_id), '{}') INTO found
    FROM app.workspace_members AS m JOIN app.roles AS r ON r.id = m.role_id
    WHERE m.workspace_id = p_ws AND m.status = 'active' AND r.workspace_id IS NULL
      AND r.key IN ('owner', 'admin', 'editor', 'approver')
      AND CASE p_step ->> 'kind'
        WHEN 'members' THEN m.user_id::text IN (SELECT jsonb_array_elements_text(p_step -> 'approvers'))
        ELSE r.key = p_step ->> 'role_key' END;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN found;
END
$$;

-- The first step of the plan that nobody can decide, or null. Whoever authored the post or created its version never
-- counts: they cannot approve it.
CREATE FUNCTION app.approval_no_eligible(p_ws uuid, p_plan jsonb, p_post uuid, p_version uuid)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  author uuid;
  editor uuid;
  step jsonb;
  stuck integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  SELECT p.author_id INTO author FROM app.posts AS p WHERE p.workspace_id = p_ws AND p.id = p_post;
  SELECT f.created_by INTO editor FROM app.post_versions AS f WHERE f.workspace_id = p_ws AND f.id = p_version;
  FOR step IN SELECT e FROM jsonb_array_elements(p_plan) AS e LOOP
    IF NOT EXISTS (SELECT 1 FROM unnest(app.approval_step_candidates(p_ws, step)) AS c
        WHERE c IS DISTINCT FROM author AND c IS DISTINCT FROM editor) THEN
      stuck := (step ->> 'step_no')::integer;
      EXIT;
    END IF;
  END LOOP;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN stuck;
END
$$;

-- Locks the open requests of a post (rank 2, in id order) before the caller locks the post. The ids are read unlocked,
-- so a request opened meanwhile is found again after the post lock by approval_supersede.
CREATE FUNCTION app.approval_lock_open(p_ws uuid, p_post uuid)
RETURNS uuid[]
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  ids uuid[];
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  ids := ARRAY(SELECT r.id FROM app.approval_requests AS r
    WHERE r.workspace_id = p_ws AND r.post_id = p_post AND r.state = 'open' ORDER BY r.id);
  PERFORM 1 FROM app.approval_requests AS r WHERE r.workspace_id = p_ws AND r.id = ANY (ids) ORDER BY r.id FOR UPDATE;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN ids;
END
$$;

-- Locks the live grants of a post's targets (rank 4) for a caller that goes on to lock media: an edit of a bound field
-- revokes them, so they are held before anything of a higher rank.
CREATE FUNCTION app.approval_lock_grants(p_ws uuid, p_post uuid)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  targets uuid[];
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  targets := ARRAY(SELECT v.id FROM app.post_variants AS v WHERE v.workspace_id = p_ws AND v.post_id = p_post);
  PERFORM 1 FROM app.approval_grants AS g
    WHERE g.workspace_id = p_ws AND g.consumed_at IS NULL AND g.revoked_at IS NULL AND g.variant_id = ANY (targets)
    ORDER BY g.id FOR UPDATE;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- With the post locked: a request that opened after approval_lock_open read the ids is a concurrent submit and is
-- refused; the locked ones end and their live grants are revoked.
CREATE FUNCTION app.approval_supersede(
  p_ws uuid, p_post uuid, p_locked uuid[], p_reason text, p_kind text DEFAULT NULL)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  r record;
  ended uuid[] := '{}';
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  IF EXISTS (SELECT 1 FROM app.approval_requests AS x WHERE x.workspace_id = p_ws AND x.post_id = p_post
      AND x.state = 'open' AND x.id <> ALL (p_locked) AND (p_kind IS NULL OR x.kind = p_kind)) THEN
    RAISE EXCEPTION 'approval: request_already_open' USING ERRCODE = 'SH409';
  END IF;
  FOR r IN
    UPDATE app.approval_requests AS x SET state = 'withdrawn', closed_reason = p_reason, updated_at = clock_timestamp()
      WHERE x.workspace_id = p_ws AND x.id = ANY (p_locked) AND x.state = 'open' AND (p_kind IS NULL OR x.kind = p_kind)
      RETURNING x.id, x.kind
  LOOP
    ended := ended || r.id;
    -- Events no person causes are joined from two parts, so the audit-code scan does not mistake them for actions.
    INSERT INTO app.outbox (workspace_id, type, payload)
      VALUES (p_ws, 'approval.withdrawn',
        jsonb_build_object('request_id', r.id, 'post_id', p_post, 'reason', p_reason));
  END LOOP;
  UPDATE app.approval_grants AS g SET revoked_at = clock_timestamp(), revoke_reason = p_reason
    WHERE g.workspace_id = p_ws AND g.request_id = ANY (ended) AND g.consumed_at IS NULL AND g.revoked_at IS NULL;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- A target that goes to a new request loses its live grant of that kind (of every kind when the kind is null), since
-- the new request decides.
CREATE FUNCTION app.approval_revoke_live(p_ws uuid, p_variants uuid[], p_kind text, p_reason text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  UPDATE app.approval_grants AS g SET revoked_at = clock_timestamp(), revoke_reason = p_reason
    WHERE g.workspace_id = p_ws AND g.variant_id = ANY (p_variants) AND (p_kind IS NULL OR g.kind = p_kind)
      AND g.consumed_at IS NULL AND g.revoked_at IS NULL;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- Opens one request for the covered targets of a post, or answers null when the policy does not cover it. It only
-- inserts: the callers have locked the rows it replaces. The targets leave `scheduled` for `needs_approval` and the
-- post shows as in review.
CREATE FUNCTION app.approval_submit(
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
    WHERE x.workspace_id = p_ws AND x.active AND (x.covered_origins IS NULL OR origin = ANY (x.covered_origins));
  IF NOT FOUND OR (p_kind = 'delete' AND NOT pol.deletes_need_approval) THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN NULL;
  END IF;
  SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object('step_no', s.step_no, 'kind', s.kind,
      'min_approvals', s.min_approvals, 'role_key', s.role_key,
      'approvers', coalesce((SELECT jsonb_agg(a.user_id ORDER BY a.user_id) FROM app.approval_step_approvers AS a
        WHERE a.workspace_id = s.workspace_id AND a.step_id = s.id), '[]'::jsonb))) ORDER BY s.step_no) INTO plan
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
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN made;
END
$$;

-- What a move or an unschedule does to the requests of a post, with the open ones locked by the caller: they end, and
-- the targets that wait for approval (the moved ones included) go to one new request, on the version the first of them
-- is frozen on. A move never re-freezes, so a waiting target frozen on another version is left to its next schedule
-- action. Answers null when nothing is left to approve or no policy covers the post.
CREATE FUNCTION app.approval_resubmit(p_ws uuid, p_post uuid, p_locked uuid[], p_moved uuid[], p_reason text)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  version uuid;
  everyone uuid[];
  made uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  -- The caller holds these locks; taking them again in rank order keeps the order checkable from this function alone.
  PERFORM app.approval_lock_open(p_ws, p_post);
  PERFORM 1 FROM app.posts AS p WHERE p.workspace_id = p_ws AND p.id = p_post FOR NO KEY UPDATE;
  PERFORM 1 FROM app.post_variants AS v WHERE v.workspace_id = p_ws AND v.post_id = p_post ORDER BY v.id
    FOR NO KEY UPDATE;
  PERFORM app.approval_supersede(p_ws, p_post, p_locked, p_reason, 'publish');
  SELECT v.frozen_version_id INTO version FROM app.post_variants AS v
    WHERE v.workspace_id = p_ws AND v.post_id = p_post AND v.frozen_version_id IS NOT NULL
      AND (v.id = ANY (p_moved) OR v.schedule_state = 'needs_approval')
    ORDER BY (v.id = ANY (p_moved)) DESC, v.id LIMIT 1;
  IF version IS NOT NULL THEN
    everyone := ARRAY(SELECT v.id FROM app.post_variants AS v
      WHERE v.workspace_id = p_ws AND v.post_id = p_post AND v.frozen_version_id = version
        AND (v.id = ANY (p_moved) OR v.schedule_state = 'needs_approval') ORDER BY v.id);
    PERFORM app.approval_revoke_live(p_ws, everyone, 'publish', 'resubmitted');
    made := app.approval_submit(p_ws, p_post, version, 'publish', everyone, app.principal_id());
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN made;
END
$$;

REVOKE ALL ON FUNCTION app.approval_step_candidates(uuid, jsonb), app.approval_no_eligible(uuid, jsonb, uuid, uuid),
  app.approval_lock_open(uuid, uuid), app.approval_lock_grants(uuid, uuid),
  app.approval_supersede(uuid, uuid, uuid[], text, text),
  app.approval_revoke_live(uuid, uuid[], text, text), app.approval_resubmit(uuid, uuid, uuid[], uuid[], text),
  app.approval_submit(uuid, uuid, uuid, text, uuid[], uuid) FROM PUBLIC;

-- Removing the occurrences of a rule also ends their open requests, with an outbox row each, since the requests go
-- with the post. The open requests of the rule's posts are locked (rank 2) before any post is.
CREATE OR REPLACE FUNCTION app.recurrence_clear(workspace_id uuid, rule_id uuid, margin_seconds integer)
RETURNS integer
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  cutoff constant timestamptz := clock_timestamp() + make_interval(secs => recurrence_clear.margin_seconds);
  candidate uuid;
  total integer;
  held integer;
  plain boolean;
  removed integer := 0;
  asked jsonb := '{}';
BEGIN
  FOR candidate IN
    SELECT p.id FROM app.posts AS p
      WHERE p.workspace_id = recurrence_clear.workspace_id AND p.recurrence_rule_id = recurrence_clear.rule_id
        AND p.status = 'scheduled' AND p.deleted_at IS NULL
      ORDER BY p.id
  LOOP
    asked := asked || jsonb_build_object(candidate::text,
      to_jsonb(app.approval_lock_open(recurrence_clear.workspace_id, candidate)));
  END LOOP;
  FOR candidate IN
    SELECT p.id FROM app.posts AS p
      WHERE p.workspace_id = recurrence_clear.workspace_id AND p.recurrence_rule_id = recurrence_clear.rule_id
        AND p.status = 'scheduled' AND p.deleted_at IS NULL
      ORDER BY p.id FOR UPDATE SKIP LOCKED
  LOOP
    SELECT count(*) INTO total FROM app.post_variants AS v
      WHERE v.workspace_id = recurrence_clear.workspace_id AND v.post_id = candidate;
    SELECT count(*) INTO held FROM (
      SELECT v.id FROM app.post_variants AS v
        WHERE v.workspace_id = recurrence_clear.workspace_id AND v.post_id = candidate
        ORDER BY v.id FOR UPDATE SKIP LOCKED) AS locked;
    CONTINUE WHEN total = 0 OR held <> total;
    plain := app.recurrence_plain(recurrence_clear.workspace_id, candidate, cutoff);
    CONTINUE WHEN NOT plain;
    PERFORM app.approval_supersede(recurrence_clear.workspace_id, candidate,
      ARRAY(SELECT jsonb_array_elements_text(asked -> candidate::text)::uuid), 'post_removed');
    DELETE FROM app.post_media AS m WHERE m.workspace_id = recurrence_clear.workspace_id AND m.variant_id IN (
      SELECT v.id FROM app.post_variants AS v
        WHERE v.workspace_id = recurrence_clear.workspace_id AND v.post_id = candidate);
    DELETE FROM app.post_variants AS v
      WHERE v.workspace_id = recurrence_clear.workspace_id AND v.post_id = candidate;
    UPDATE app.posts AS p SET current_version_id = NULL
      WHERE p.workspace_id = recurrence_clear.workspace_id AND p.id = candidate;
    DELETE FROM app.post_versions AS f
      WHERE f.workspace_id = recurrence_clear.workspace_id AND f.post_id = candidate;
    DELETE FROM app.posts AS p WHERE p.workspace_id = recurrence_clear.workspace_id AND p.id = candidate;
    removed := removed + 1;
  END LOOP;
  RETURN removed;
END
$$;

-- The same function as before with one change: the open requests of the occurrences are locked before any occurrence.
CREATE OR REPLACE FUNCTION app.recurrence_delete(
  workspace_id uuid, rule_id uuid, expected_version integer, margin_seconds integer)
RETURNS TABLE (name text, removed integer, kept integer)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
SET lock_timeout = '2s'
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  stored integer;
  title text;
  dropped integer;
  left_over integer;
  candidate uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'recurrence_delete', true);
  PERFORM app.media_caller(recurrence_delete.workspace_id, 3, false);
  IF recurrence_delete.margin_seconds IS NULL OR recurrence_delete.margin_seconds < 0 THEN
    RAISE EXCEPTION 'recurrence: the margin is out of bounds' USING ERRCODE = '22023';
  END IF;
  BEGIN
    SELECT r.version, r.name INTO stored, title FROM app.recurrence_rules AS r
      WHERE r.workspace_id = recurrence_delete.workspace_id AND r.id = recurrence_delete.rule_id FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'recurrence: refused' USING ERRCODE = '42501';
    END IF;
    IF stored IS DISTINCT FROM recurrence_delete.expected_version THEN
      RAISE EXCEPTION 'recurrence: version_changed' USING ERRCODE = 'SH409';
    END IF;
    FOR candidate IN
      SELECT p.id FROM app.posts AS p
        WHERE p.workspace_id = recurrence_delete.workspace_id AND p.recurrence_rule_id = recurrence_delete.rule_id
          AND p.status = 'scheduled' AND p.deleted_at IS NULL
        ORDER BY p.id
    LOOP
      PERFORM app.approval_lock_open(recurrence_delete.workspace_id, candidate);
    END LOOP;
    FOR candidate IN
      SELECT p.id FROM app.posts AS p
        WHERE p.workspace_id = recurrence_delete.workspace_id AND p.recurrence_rule_id = recurrence_delete.rule_id
          AND p.status = 'scheduled' AND p.deleted_at IS NULL
        ORDER BY p.id
    LOOP
      PERFORM 1 FROM app.posts AS p
        WHERE p.workspace_id = recurrence_delete.workspace_id AND p.id = candidate FOR UPDATE;
      PERFORM 1 FROM app.post_variants AS v
        WHERE v.workspace_id = recurrence_delete.workspace_id AND v.post_id = candidate ORDER BY v.id FOR UPDATE;
    END LOOP;
    dropped := app.recurrence_clear(recurrence_delete.workspace_id, recurrence_delete.rule_id,
      recurrence_delete.margin_seconds);
    UPDATE app.posts AS p SET recurrence_rule_id = NULL
      WHERE p.workspace_id = recurrence_delete.workspace_id AND p.recurrence_rule_id = recurrence_delete.rule_id;
    GET DIAGNOSTICS left_over = ROW_COUNT;
    DELETE FROM app.recurrence_rules AS r
      WHERE r.workspace_id = recurrence_delete.workspace_id AND r.id = recurrence_delete.rule_id;
  EXCEPTION WHEN lock_not_available OR deadlock_detected THEN
    RAISE EXCEPTION 'recurrence: busy' USING ERRCODE = 'SH409';
  END;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN QUERY SELECT title, dropped, left_over;
END
$$;

-- The schedule action. The body is `post_schedule_apply`; this wrapper locks the post's open requests first (rank 2),
-- ends them, and opens the request of the covered targets. A caller that creates a new post calls the apply and the
-- submit itself, since a new post has no request to lock.
DROP FUNCTION app.post_publish_now(uuid, uuid, uuid[], uuid);
DROP FUNCTION app.post_schedule(uuid, uuid, uuid[], timestamp, text, timestamptz, boolean, uuid, text);

CREATE FUNCTION app.post_schedule_apply(
  workspace_id uuid, post_id uuid, chosen_variants uuid[], local_due timestamp, due_tz text, due_at timestamptz,
  publish_now boolean, expected_version uuid, due_disambiguation text)
RETURNS uuid[]
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  current_version uuid;
  post_status text;
  held_queue uuid;
  held_slot timestamptz;
  picked uuid[];
  r record;
BEGIN
  PERFORM set_config('app.job_purpose', 'post_schedule', true);
  IF post_schedule_apply.local_due IS NULL OR post_schedule_apply.due_tz IS NULL
      OR post_schedule_apply.due_at IS NULL OR (post_schedule_apply.due_disambiguation IS NOT NULL
      AND post_schedule_apply.due_disambiguation NOT IN ('earlier', 'later')) THEN
    RAISE EXCEPTION 'post: refused' USING ERRCODE = '22023';
  END IF;
  SELECT p.current_version_id, p.status, p.queue_id, p.queue_slot_at
    INTO current_version, post_status, held_queue, held_slot FROM app.posts AS p
    WHERE p.workspace_id = post_schedule_apply.workspace_id AND p.id = post_schedule_apply.post_id
      AND p.deleted_at IS NULL
    FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'post: refused' USING ERRCODE = '42501';
  END IF;
  IF post_status = 'archived' THEN
    RAISE EXCEPTION 'post: post_archived' USING ERRCODE = 'SH409';
  END IF;
  IF current_version IS DISTINCT FROM post_schedule_apply.expected_version THEN
    RAISE EXCEPTION 'post: version_changed' USING ERRCODE = 'SH409';
  END IF;
  IF NOT coalesce(post_schedule_apply.publish_now, false) AND post_schedule_apply.due_at <= clock_timestamp() THEN
    RAISE EXCEPTION 'post: in_the_past' USING ERRCODE = 'SH422';
  END IF;
  SELECT coalesce(array_agg(v.id ORDER BY v.id), '{}') INTO picked FROM app.post_variants AS v
    WHERE v.workspace_id = post_schedule_apply.workspace_id AND v.post_id = post_schedule_apply.post_id
      AND (post_schedule_apply.chosen_variants IS NULL OR v.id = ANY (post_schedule_apply.chosen_variants));
  IF cardinality(picked) = 0 OR (post_schedule_apply.chosen_variants IS NOT NULL
      AND cardinality(picked) <> (SELECT count(DISTINCT x) FROM unnest(post_schedule_apply.chosen_variants) AS x)) THEN
    RAISE EXCEPTION 'post: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM app.post_variants AS v
    WHERE v.workspace_id = post_schedule_apply.workspace_id AND v.id = ANY (picked)
    ORDER BY v.id FOR NO KEY UPDATE;
  FOR r IN
    SELECT v.id, v.schedule_state, v.published_at, c.connection_state,
        EXISTS (SELECT 1 FROM app.operations AS o WHERE o.workspace_id = v.workspace_id AND o.variant_id = v.id
          AND o.state NOT IN ('published', 'failed', 'cancelled', 'missed', 'superseded_after_unknown_outcome')) AS busy
      FROM app.post_variants AS v
      JOIN app.channels AS c ON c.workspace_id = v.workspace_id AND c.id = v.channel_id
      WHERE v.workspace_id = post_schedule_apply.workspace_id AND v.id = ANY (picked) ORDER BY v.id
  LOOP
    IF r.busy OR r.schedule_state IN ('held', 'in_progress') THEN
      RAISE EXCEPTION 'post: post_in_flight' USING ERRCODE = 'SH409';
    ELSIF r.published_at IS NOT NULL THEN
      RAISE EXCEPTION 'post: use_edit' USING ERRCODE = 'SH409';
    ELSIF r.connection_state NOT IN ('connected', 'disabled') THEN
      RAISE EXCEPTION 'post: channel_not_connected' USING ERRCODE = 'SH409';
    END IF;
  END LOOP;
  UPDATE app.post_versions AS f SET kind = 'scheduled'
    WHERE f.workspace_id = post_schedule_apply.workspace_id AND f.id = current_version
      AND f.kind IN ('autosave', 'save');
  IF held_queue IS NOT NULL AND post_schedule_apply.due_at IS DISTINCT FROM held_slot THEN
    PERFORM app.release_queue_slot(post_schedule_apply.workspace_id, post_schedule_apply.post_id, picked);
  END IF;
  UPDATE app.post_variants AS v SET schedule_state = 'scheduled', frozen_version_id = current_version,
      local_due = post_schedule_apply.local_due, due_tz = post_schedule_apply.due_tz,
      due_at = post_schedule_apply.due_at, due_disambiguation = post_schedule_apply.due_disambiguation,
      publish_now = coalesce(post_schedule_apply.publish_now, false), admit_skip_until = NULL,
      updated_at = clock_timestamp()
    WHERE v.workspace_id = post_schedule_apply.workspace_id AND v.id = ANY (picked);
  UPDATE app.posts AS p SET status = 'scheduled', updated_at = clock_timestamp()
    WHERE p.workspace_id = post_schedule_apply.workspace_id AND p.id = post_schedule_apply.post_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN picked;
END
$$;

CREATE FUNCTION app.post_schedule(
  workspace_id uuid, post_id uuid, chosen_variants uuid[], local_due timestamp, due_tz text, due_at timestamptz,
  publish_now boolean, expected_version uuid, due_disambiguation text)
RETURNS TABLE (variant_ids uuid[], outcome text, request_id uuid)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  locked uuid[];
  picked uuid[];
  everyone uuid[];
  made uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'post_schedule', true);
  PERFORM app.media_caller(post_schedule.workspace_id, 3, false);
  locked := app.approval_lock_open(post_schedule.workspace_id, post_schedule.post_id);
  picked := app.post_schedule_apply(post_schedule.workspace_id, post_schedule.post_id,
    post_schedule.chosen_variants, post_schedule.local_due, post_schedule.due_tz, post_schedule.due_at,
    post_schedule.publish_now, post_schedule.expected_version, post_schedule.due_disambiguation);
  PERFORM app.approval_supersede(post_schedule.workspace_id, post_schedule.post_id, locked,
    'superseded_by_new_version', 'publish');
  SELECT coalesce(array_agg(v.id ORDER BY v.id), '{}') INTO everyone FROM app.post_variants AS v
    WHERE v.workspace_id = post_schedule.workspace_id AND v.post_id = post_schedule.post_id
      AND (v.id = ANY (picked) OR v.schedule_state = 'needs_approval');
  PERFORM app.approval_revoke_live(post_schedule.workspace_id, everyone, 'publish', 'resubmitted');
  made := app.approval_submit(post_schedule.workspace_id, post_schedule.post_id, post_schedule.expected_version,
    'publish', everyone, app.principal_id());
  variant_ids := picked;
  outcome := CASE WHEN made IS NULL THEN 'scheduled' ELSE 'needs_approval' END;
  request_id := made;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN NEXT;
END
$$;

CREATE FUNCTION app.post_publish_now(
  workspace_id uuid, post_id uuid, chosen_variants uuid[], expected_version uuid)
RETURNS TABLE (variant_ids uuid[], outcome text, request_id uuid)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  zone text;
  moment constant timestamptz := clock_timestamp();
BEGIN
  PERFORM set_config('app.job_purpose', 'post_schedule', true);
  SELECT w.default_tz INTO zone FROM app.workspaces AS w WHERE w.id = post_publish_now.workspace_id;
  RETURN QUERY SELECT s.variant_ids, s.outcome, s.request_id FROM app.post_schedule(post_publish_now.workspace_id,
    post_publish_now.post_id, post_publish_now.chosen_variants,
    (moment AT TIME ZONE coalesce(zone, 'UTC'))::timestamp, coalesce(zone, 'UTC'), moment, true,
    post_publish_now.expected_version, NULL) AS s;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

REVOKE ALL ON FUNCTION app.post_schedule_apply(uuid, uuid, uuid[], timestamp, text, timestamptz, boolean, uuid, text),
  app.post_schedule(uuid, uuid, uuid[], timestamp, text, timestamptz, boolean, uuid, text),
  app.post_publish_now(uuid, uuid, uuid[], uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.post_schedule(uuid, uuid, uuid[], timestamp, text, timestamptz, boolean, uuid, text),
  app.post_publish_now(uuid, uuid, uuid[], uuid) TO shoutory_app;

-- The queue path locks the post's open requests before the post, and reads the targets the schedule returns.
CREATE OR REPLACE FUNCTION app.allocate_queue_slot(
  workspace_id uuid, queue_id uuid, post_id uuid, mode text, candidates timestamptz[], lead_seconds integer,
  expected_version uuid, variant_ids uuid[] DEFAULT NULL, local_due timestamp DEFAULT NULL, due_tz text DEFAULT NULL,
  due_disambiguation text DEFAULT NULL)
RETURNS TABLE (slot_at timestamptz, picked uuid[])
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  moment constant timestamptz := clock_timestamp();
  zone text;
  held_queue uuid;
  held_slot timestamptz;
  shared boolean;
  moving uuid[];
  chosen timestamptz;
  candidate timestamptz;
  inserted integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'allocate_queue_slot', true);
  PERFORM app.media_caller(allocate_queue_slot.workspace_id, 3, false);
  IF allocate_queue_slot.mode IS DISTINCT FROM 'slot' AND allocate_queue_slot.mode IS DISTINCT FROM 'date'
      OR allocate_queue_slot.lead_seconds IS NULL OR allocate_queue_slot.lead_seconds NOT BETWEEN 0 AND 86400
      OR allocate_queue_slot.candidates IS NULL OR cardinality(allocate_queue_slot.candidates) NOT BETWEEN 1 AND 100
      OR EXISTS (SELECT 1 FROM unnest(allocate_queue_slot.candidates) AS c WHERE c IS NULL)
      OR EXISTS (SELECT 1 FROM unnest(allocate_queue_slot.candidates) WITH ORDINALITY AS a (moment, n)
        JOIN unnest(allocate_queue_slot.candidates) WITH ORDINALITY AS b (moment, n) ON b.n = a.n + 1
        WHERE b.moment <= a.moment)
      OR (allocate_queue_slot.mode = 'slot'
        AND allocate_queue_slot.candidates[cardinality(allocate_queue_slot.candidates)] > moment + interval '60 days')
      OR (allocate_queue_slot.mode = 'date' AND (cardinality(allocate_queue_slot.candidates) <> 1
        OR allocate_queue_slot.local_due IS NULL OR char_length(coalesce(allocate_queue_slot.due_tz, '')) NOT BETWEEN 1 AND 64)) THEN
    RAISE EXCEPTION 'queue: the candidates or the lead are out of bounds' USING ERRCODE = '22023';
  END IF;
  SELECT q.tz INTO zone FROM app.queues AS q
    WHERE q.workspace_id = allocate_queue_slot.workspace_id AND q.id = allocate_queue_slot.queue_id FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'queue: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM app.approval_lock_open(allocate_queue_slot.workspace_id, allocate_queue_slot.post_id);
  PERFORM 1 FROM app.posts AS p
    WHERE p.workspace_id = allocate_queue_slot.workspace_id AND p.id = allocate_queue_slot.post_id AND p.deleted_at IS NULL
    FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'queue: refused' USING ERRCODE = '42501';
  END IF;
  IF EXISTS (SELECT 1 FROM app.post_variants AS v
      WHERE v.workspace_id = allocate_queue_slot.workspace_id AND v.post_id = allocate_queue_slot.post_id
        AND (allocate_queue_slot.variant_ids IS NULL OR v.id = ANY (allocate_queue_slot.variant_ids))
        AND NOT EXISTS (SELECT 1 FROM app.queue_channels AS qc WHERE qc.workspace_id = v.workspace_id
          AND qc.queue_id = allocate_queue_slot.queue_id AND qc.channel_id = v.channel_id)) THEN
    RAISE EXCEPTION 'queue: channel_not_in_queue' USING ERRCODE = 'SH422';
  END IF;
  SELECT c.queue_id, c.slot_at INTO held_queue, held_slot FROM app.queue_slot_claims AS c
    WHERE c.workspace_id = allocate_queue_slot.workspace_id AND c.post_id = allocate_queue_slot.post_id;
  IF FOUND THEN
    -- The claim is the post's, so it is let go only when no variant left out of this request is still at its slot.
    shared := EXISTS (SELECT 1 FROM app.post_variants AS v WHERE v.workspace_id = allocate_queue_slot.workspace_id
      AND v.post_id = allocate_queue_slot.post_id AND v.schedule_state = 'scheduled' AND v.due_at = held_slot
      AND NOT (allocate_queue_slot.variant_ids IS NULL OR v.id = ANY (allocate_queue_slot.variant_ids)));
    IF allocate_queue_slot.mode = 'slot' AND held_queue = allocate_queue_slot.queue_id
        AND held_slot > moment + make_interval(secs => allocate_queue_slot.lead_seconds)
        AND held_slot = ANY (allocate_queue_slot.candidates)
        AND EXISTS (SELECT 1 FROM app.post_variants AS v WHERE v.workspace_id = allocate_queue_slot.workspace_id
          AND v.post_id = allocate_queue_slot.post_id AND v.schedule_state = 'scheduled' AND v.due_at = held_slot) THEN
      SELECT coalesce(array_agg(v.id ORDER BY v.id), '{}') INTO moving FROM app.post_variants AS v
        WHERE v.workspace_id = allocate_queue_slot.workspace_id AND v.post_id = allocate_queue_slot.post_id
          AND (allocate_queue_slot.variant_ids IS NULL OR v.id = ANY (allocate_queue_slot.variant_ids))
          AND NOT (v.schedule_state = 'scheduled' AND v.due_at = held_slot);
      IF cardinality(moving) > 0 THEN
        PERFORM app.post_schedule(allocate_queue_slot.workspace_id, allocate_queue_slot.post_id, moving,
          (held_slot AT TIME ZONE zone)::timestamp, zone, held_slot, false, allocate_queue_slot.expected_version, NULL);
      END IF;
      slot_at := held_slot;
      SELECT coalesce(array_agg(v.id ORDER BY v.id), '{}') INTO picked FROM app.post_variants AS v
        WHERE v.workspace_id = allocate_queue_slot.workspace_id AND v.post_id = allocate_queue_slot.post_id
          AND (allocate_queue_slot.variant_ids IS NULL OR v.id = ANY (allocate_queue_slot.variant_ids));
      PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
      RETURN NEXT;
      RETURN;
    END IF;
    IF shared THEN
      RAISE EXCEPTION 'queue: queue_slot_shared' USING ERRCODE = 'SH409';
    END IF;
    DELETE FROM app.queue_slot_claims AS c
      WHERE c.workspace_id = allocate_queue_slot.workspace_id AND c.post_id = allocate_queue_slot.post_id;
  END IF;
  IF allocate_queue_slot.mode = 'slot' THEN
    FOREACH candidate IN ARRAY allocate_queue_slot.candidates LOOP
      CONTINUE WHEN candidate <= moment + make_interval(secs => allocate_queue_slot.lead_seconds);
      INSERT INTO app.queue_slot_claims (workspace_id, queue_id, slot_at, post_id)
        VALUES (allocate_queue_slot.workspace_id, allocate_queue_slot.queue_id, candidate, allocate_queue_slot.post_id)
        ON CONFLICT ON CONSTRAINT queue_slot_claims_pkey DO NOTHING;
      GET DIAGNOSTICS inserted = ROW_COUNT;
      IF inserted = 1 THEN
        chosen := candidate;
        EXIT;
      END IF;
    END LOOP;
    IF chosen IS NULL THEN
      RAISE EXCEPTION 'queue: no_free_slot' USING ERRCODE = 'SH422';
    END IF;
  END IF;
  IF allocate_queue_slot.mode = 'slot' THEN
    UPDATE app.posts AS p SET queue_id = allocate_queue_slot.queue_id, queue_slot_at = chosen
      WHERE p.workspace_id = allocate_queue_slot.workspace_id AND p.id = allocate_queue_slot.post_id;
    SELECT s.variant_ids INTO picked FROM app.post_schedule(allocate_queue_slot.workspace_id,
      allocate_queue_slot.post_id, allocate_queue_slot.variant_ids, (chosen AT TIME ZONE zone)::timestamp, zone,
      chosen, false, allocate_queue_slot.expected_version, NULL) AS s;
  ELSE
    SELECT s.variant_ids INTO picked FROM app.post_schedule(allocate_queue_slot.workspace_id,
      allocate_queue_slot.post_id, allocate_queue_slot.variant_ids, allocate_queue_slot.local_due,
      allocate_queue_slot.due_tz, allocate_queue_slot.candidates[1], false, allocate_queue_slot.expected_version,
      allocate_queue_slot.due_disambiguation) AS s;
    UPDATE app.posts AS p SET queue_id = allocate_queue_slot.queue_id, queue_slot_at = NULL
      WHERE p.workspace_id = allocate_queue_slot.workspace_id AND p.id = allocate_queue_slot.post_id;
  END IF;
  slot_at := chosen;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN NEXT;
END
$$;

-- The machine origins create new posts only. Each schedules the post without the request lock, which a new post has
-- nothing to lock for, and submits it to the policy in its own transaction.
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
RESET ROLE;

CALL app.grant_purposes('approval_decisions', 'SELECT', ARRAY['approval_core']);
CALL app.grant_purposes('approval_decisions', 'INSERT', ARRAY['approval_core']);
CALL app.grant_purposes('approval_grants', 'INSERT', ARRAY['approval_core']);
CALL app.grant_purposes('operations', 'SELECT', ARRAY['approval_core']);
CALL app.grant_purposes('channels', 'SELECT', ARRAY['approval_core']);
CALL app.grant_purposes('channels', 'UPDATE', ARRAY['approval_core']);
GRANT TRIGGER ON app.post_variants TO shoutory_definer;

SET ROLE shoutory_definer;

-- A decision on the current step of an open request. Whoever authored the post or created its version never decides.
-- The decider must hold a role that may approve now and be named by the step the request froze. A target that changed
-- since the request opened answers stale_version and writes nothing. The last approval of the last step grants each
-- covered target (approval_finalize); the provider facts are read only when that approval carries out an edit or a
-- delete.
CREATE FUNCTION app.decide_approval_step(
  p_ws uuid, p_request uuid, p_decision text, p_comment text, p_providers jsonb, p_request_id text, p_ip bytea)
RETURNS TABLE (outcome text, request_state text)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  note constant text := nullif(btrim(p_comment), '');
  req record;
  step jsonb;
  in_step boolean;
  result text;
  closing text;
  ended text;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL OR NOT (p_ws = ANY (app.ws_ids())) THEN
    RAISE EXCEPTION 'approval: refused' USING ERRCODE = '42501';
  END IF;
  IF p_decision NOT IN ('approve', 'request_changes', 'reject') OR (p_decision = 'request_changes' AND note IS NULL) THEN
    RAISE EXCEPTION 'approval: refused' USING ERRCODE = '22023';
  END IF;
  SELECT x.* INTO req FROM app.approval_requests AS x WHERE x.workspace_id = p_ws AND x.id = p_request FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'approval: refused' USING ERRCODE = '42501';
  END IF;
  IF req.state IN ('approved', 'changes_requested') THEN
    RAISE EXCEPTION 'approval: already_decided' USING ERRCODE = 'SH409';
  ELSIF req.state <> 'open' THEN
    RAISE EXCEPTION 'approval: request_not_open' USING ERRCODE = 'SH409';
  END IF;
  IF caller IS NOT DISTINCT FROM (SELECT p.author_id FROM app.posts AS p WHERE p.workspace_id = p_ws AND p.id = req.post_id)
     OR caller IS NOT DISTINCT FROM (SELECT f.created_by FROM app.post_versions AS f
       WHERE f.workspace_id = p_ws AND f.id = req.version_id) THEN
    RAISE EXCEPTION 'approval: self_approval_forbidden' USING ERRCODE = 'SH403';
  END IF;
  SELECT e INTO step FROM jsonb_array_elements(req.step_plan) AS e WHERE (e ->> 'step_no')::integer = req.current_step;
  in_step := CASE WHEN step ->> 'kind' = 'members' THEN step -> 'approvers' @> to_jsonb(caller::text)
    ELSE EXISTS (SELECT 1 FROM app.workspace_members AS m JOIN app.roles AS ro ON ro.id = m.role_id
      WHERE m.workspace_id = p_ws AND m.user_id = caller AND m.status = 'active' AND ro.workspace_id IS NULL
        AND ro.key = step ->> 'role_key') END;
  IF NOT in_step THEN
    RAISE EXCEPTION 'approval: not_in_step' USING ERRCODE = 'SH403';
  ELSIF NOT (caller = ANY (app.approval_step_candidates(p_ws, step))) THEN
    RAISE EXCEPTION 'approval: role_lost' USING ERRCODE = 'SH403';
  END IF;
  IF EXISTS (SELECT 1 FROM app.approval_decisions AS d WHERE d.workspace_id = p_ws AND d.request_id = p_request
      AND d.step_no = req.current_step AND d.cycle = req.cycle AND d.decider_kind = 'member' AND d.decider_id = caller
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
    RETURN QUERY SELECT 'stale_version'::text, req.state;
    RETURN;
  END IF;
  INSERT INTO app.approval_decisions (workspace_id, request_id, step_no, decider_kind, decider_id, decision, cycle,
      comment)
    VALUES (p_ws, p_request, req.current_step, 'member', caller, p_decision, req.cycle, note);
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
    UPDATE app.approval_requests AS x SET current_step = (SELECT min((e ->> 'step_no')::integer)
        FROM jsonb_array_elements(req.step_plan) AS e WHERE (e ->> 'step_no')::integer > req.current_step),
        updated_at = clock_timestamp() WHERE x.workspace_id = p_ws AND x.id = p_request;
    result := 'recorded';
  ELSE
    PERFORM app.approval_finalize(p_ws, p_request, p_providers);
    result := 'approved';
  END IF;
  INSERT INTO app.outbox (workspace_id, type, payload)
    VALUES (p_ws, 'approval.decided', jsonb_build_object('request_id', p_request, 'post_id', req.post_id,
      'decision', p_decision, 'step_no', req.current_step, 'outcome', result));
  PERFORM app.audit_insert('approval.decided', 'approval_request', p_request::text, p_request_id, p_ip,
    jsonb_build_object('decision', p_decision, 'step_no', req.current_step, 'outcome', result,
      'post_id', req.post_id));
  SELECT x.state INTO ended FROM app.approval_requests AS x WHERE x.workspace_id = p_ws AND x.id = p_request;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN QUERY SELECT result, ended;
END
$$;

-- The decider takes an approval back within ten minutes and until admission has consumed a grant of the request. The
-- request opens again at its first step in the next cycle, so every approver decides again.
CREATE FUNCTION app.undo_approval_decision(p_ws uuid, p_request uuid, p_request_id text, p_ip bytea)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  req record;
  mine record;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL OR NOT (p_ws = ANY (app.ws_ids())) THEN
    RAISE EXCEPTION 'approval: refused' USING ERRCODE = '42501';
  END IF;
  SELECT x.* INTO req FROM app.approval_requests AS x WHERE x.workspace_id = p_ws AND x.id = p_request FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'approval: refused' USING ERRCODE = '42501';
  ELSIF req.state NOT IN ('open', 'approved') THEN
    RAISE EXCEPTION 'approval: request_not_open' USING ERRCODE = 'SH409';
  END IF;
  SELECT d.step_no, d.created_at INTO mine FROM app.approval_decisions AS d
    WHERE d.workspace_id = p_ws AND d.request_id = p_request AND d.cycle = req.cycle AND d.decider_kind = 'member'
      AND d.decider_id = caller AND d.decision = 'approve' ORDER BY d.created_at DESC, d.id DESC LIMIT 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'approval: not_decider' USING ERRCODE = 'SH403';
  ELSIF clock_timestamp() - mine.created_at > interval '10 minutes' THEN
    RAISE EXCEPTION 'approval: undo_window_closed' USING ERRCODE = 'SH409';
  END IF;
  PERFORM 1 FROM app.posts AS p WHERE p.workspace_id = p_ws AND p.id = req.post_id FOR NO KEY UPDATE;
  PERFORM 1 FROM app.post_variants AS v WHERE v.workspace_id = p_ws
    AND v.id IN (SELECT k::uuid FROM jsonb_object_keys(req.variant_fingerprints) AS k) ORDER BY v.id FOR NO KEY UPDATE;
  PERFORM 1 FROM app.approval_grants AS g WHERE g.workspace_id = p_ws AND g.request_id = p_request ORDER BY g.id
    FOR UPDATE;
  IF EXISTS (SELECT 1 FROM app.approval_grants AS g WHERE g.workspace_id = p_ws AND g.request_id = p_request
      AND g.consumed_at IS NOT NULL) THEN
    RAISE EXCEPTION 'approval: grant_consumed' USING ERRCODE = 'SH409';
  END IF;
  INSERT INTO app.approval_decisions (workspace_id, request_id, step_no, decider_kind, decider_id, decision, cycle)
    VALUES (p_ws, p_request, mine.step_no, 'member', caller, 'undone', req.cycle);
  UPDATE app.approval_grants AS g SET revoked_at = clock_timestamp(), revoke_reason = 'decision_undone'
    WHERE g.workspace_id = p_ws AND g.request_id = p_request AND g.consumed_at IS NULL AND g.revoked_at IS NULL;
  IF req.kind = 'publish' THEN
    UPDATE app.post_variants AS v SET schedule_state = 'needs_approval', updated_at = clock_timestamp()
      WHERE v.workspace_id = p_ws AND v.schedule_state = 'scheduled'
        AND v.id IN (SELECT k::uuid FROM jsonb_object_keys(req.variant_fingerprints) AS k);
    UPDATE app.posts AS p SET status = 'in_review', updated_at = clock_timestamp()
      WHERE p.workspace_id = p_ws AND p.id = req.post_id AND p.status = 'scheduled';
  END IF;
  UPDATE app.approval_requests AS x SET state = 'open', current_step = 1, cycle = req.cycle + 1,
      updated_at = clock_timestamp() WHERE x.workspace_id = p_ws AND x.id = p_request;
  INSERT INTO app.outbox (workspace_id, type, payload)
    VALUES (p_ws, 'approval.undone', jsonb_build_object('request_id', p_request, 'post_id', req.post_id,
      'step_no', mine.step_no));
  PERFORM app.audit_insert('approval.undone', 'approval_request', p_request::text, p_request_id, p_ip,
    jsonb_build_object('step_no', mine.step_no, 'post_id', req.post_id));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

REVOKE ALL ON FUNCTION app.decide_approval_step(uuid, uuid, text, text, jsonb, text, bytea),
  app.undo_approval_decision(uuid, uuid, text, bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.decide_approval_step(uuid, uuid, text, text, jsonb, text, bytea),
  app.undo_approval_decision(uuid, uuid, text, bytea) TO shoutory_app;

-- A change to a field the approver saw ends the live grants of the target in the same statement, so no later read can
-- find a grant for content that moved. A scheduled target of a covered post goes back to needs_approval; the due
-- instant is not bound, since a shift of the zone rules moves it without a new approval.
CREATE FUNCTION app.post_variant_revoke_grants()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  why constant text := CASE WHEN OLD.local_due IS DISTINCT FROM NEW.local_due
    OR OLD.due_tz IS DISTINCT FROM NEW.due_tz THEN 'schedule_changed' ELSE 'bound_field_changed' END;
  revoked integer;
  origin text;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  UPDATE app.approval_grants AS g SET revoked_at = clock_timestamp(), revoke_reason = why
    WHERE g.workspace_id = NEW.workspace_id AND g.variant_id = NEW.id AND g.consumed_at IS NULL
      AND g.revoked_at IS NULL;
  GET DIAGNOSTICS revoked = ROW_COUNT;
  IF revoked > 0 THEN
    INSERT INTO app.outbox (workspace_id, type, payload)
      VALUES (NEW.workspace_id, 'approval.grant_revoked', jsonb_build_object('variant_id', NEW.id, 'reason', why));
    SELECT p.origin INTO origin FROM app.posts AS p WHERE p.workspace_id = NEW.workspace_id AND p.id = NEW.post_id;
    IF NEW.schedule_state = 'scheduled' AND app.approval_covers(NEW.workspace_id, origin) THEN
      NEW.schedule_state := 'needs_approval';
    END IF;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION app.post_variant_revoke_grants() FROM PUBLIC;

-- The move of a target's time: the body of 0095 with two changes. A target that waits for approval moves like a
-- scheduled one, and its live grants end before any operation is locked.
CREATE OR REPLACE FUNCTION app.reschedule_target(p_ws uuid, p_variant uuid, p_args jsonb, p_absence_ok boolean)
RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  who constant uuid := app.principal_id();
  pid uuid;
  post_state text;
  by_kind text;
  by_id uuid;
  vstate text;
  vdue timestamptz;
  root record;
  cancels boolean := false;
  shown text;
BEGIN
  IF jsonb_typeof(p_args) IS DISTINCT FROM 'object'
     OR EXISTS (SELECT 1 FROM jsonb_object_keys(p_args) AS k WHERE k <> ALL (ARRAY['variant_id', 'local_due', 'due_tz',
       'due_at', 'expected_due_at', 'due_disambiguation', 'operation_id', 'post_id']))
     OR NOT (jsonb_typeof(p_args -> 'local_due') = 'string' AND jsonb_typeof(p_args -> 'due_tz') = 'string'
       AND jsonb_typeof(p_args -> 'due_at') = 'string')
     OR (jsonb_exists(p_args, 'variant_id') AND p_args ->> 'variant_id' IS DISTINCT FROM p_variant::text)
     OR coalesce(p_args ->> 'due_disambiguation' NOT IN ('earlier', 'later'), false) THEN
    RAISE EXCEPTION 'post: refused' USING ERRCODE = '22023';
  END IF;
  SELECT v.post_id INTO pid FROM app.post_variants AS v WHERE v.workspace_id = p_ws AND v.id = p_variant;
  IF NOT FOUND OR (jsonb_exists(p_args, 'post_id') AND p_args ->> 'post_id' IS DISTINCT FROM pid::text) THEN
    RAISE EXCEPTION 'post: refused' USING ERRCODE = '42501';
  END IF;
  SELECT p.status, p.author_kind, p.author_id INTO post_state, by_kind, by_id FROM app.posts AS p
    WHERE p.workspace_id = p_ws AND p.id = pid AND p.deleted_at IS NULL FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'post: refused' USING ERRCODE = '42501';
  END IF;
  SELECT v.schedule_state, v.due_at INTO vstate, vdue FROM app.post_variants AS v
    WHERE v.workspace_id = p_ws AND v.id = p_variant FOR NO KEY UPDATE;
  IF post_state = 'archived' THEN
    RAISE EXCEPTION 'post: post_archived' USING ERRCODE = 'SH409';
  END IF;
  IF jsonb_exists(p_args, 'expected_due_at')
     AND date_trunc('milliseconds', vdue) IS DISTINCT FROM date_trunc('milliseconds', (p_args ->> 'expected_due_at')::timestamptz) THEN
    RAISE EXCEPTION 'post: version_changed' USING ERRCODE = 'SH409';
  END IF;
  IF vstate NOT IN ('scheduled', 'needs_approval') THEN
    SELECT o.id, o.state, o.effect INTO root FROM app.operations AS o
      WHERE o.workspace_id = p_ws AND o.variant_id = p_variant AND o.kind = 'publish' AND o.part_index = 0
      ORDER BY o.created_at DESC, o.id DESC LIMIT 1;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'post: post_not_scheduled' USING ERRCODE = 'SH409';
    END IF;
    IF app.tenancy_rank(p_ws, who) < 4 AND NOT (by_kind = 'user' AND by_id = who) THEN
      RAISE EXCEPTION 'post: refused' USING ERRCODE = '42501';
    END IF;
    IF jsonb_exists(p_args, 'operation_id') AND p_args ->> 'operation_id' IS DISTINCT FROM root.id::text THEN
      RAISE EXCEPTION 'post: version_changed' USING ERRCODE = 'SH409';
    END IF;
    IF root.state = 'published' THEN
      RAISE EXCEPTION 'post: use_edit' USING ERRCODE = 'SH409';
    ELSIF root.state IN ('unknown_external_state', 'unverified', 'superseded_after_unknown_outcome') THEN
      RAISE EXCEPTION 'post: post_unknown_state' USING ERRCODE = 'SH409';
    ELSIF root.state IN ('failed', 'cancelled') THEN
      RAISE EXCEPTION 'post: post_not_scheduled' USING ERRCODE = 'SH409';
    ELSIF root.state NOT IN ('pending', 'retry_wait', 'paused', 'blocked_reconnect', 'needs_human', 'missed')
        OR (root.effect <> 'none' AND NOT (root.state = 'needs_human' AND p_absence_ok)) THEN
      RAISE EXCEPTION 'post: post_in_flight' USING ERRCODE = 'SH409';
    END IF;
    cancels := root.state <> 'missed';
  ELSIF jsonb_exists(p_args, 'operation_id') THEN
    RAISE EXCEPTION 'post: version_changed' USING ERRCODE = 'SH409';
  END IF;
  IF (p_args ->> 'due_at')::timestamptz <= clock_timestamp() THEN
    RAISE EXCEPTION 'post: in_the_past' USING ERRCODE = 'SH422';
  END IF;
  PERFORM app.release_queue_slot(p_ws, pid, ARRAY[p_variant], true);
  PERFORM app.approval_revoke_live(p_ws, ARRAY[p_variant], NULL, 'schedule_changed');
  IF cancels THEN
    UPDATE app.operations AS o SET state = 'cancelled', last_actor = 'U', reason_code = NULL, blocked_since = NULL,
        lease_owner = NULL, lease_expires_at = NULL, heartbeat_at = NULL, processing_deadline = NULL, poll_deadline = NULL,
        effect = 'none'
      WHERE o.workspace_id = p_ws AND o.id = root.id AND o.state = root.state AND o.effect = root.effect;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'post: version_changed' USING ERRCODE = 'SH409';
    END IF;
    INSERT INTO app.outbox (workspace_id, type, payload)
      VALUES (p_ws, 'operation.cancelled', jsonb_build_object('operation_id', root.id, 'from', root.state, 'to', 'cancelled'));
  END IF;
  UPDATE app.post_variants AS v SET schedule_state = 'scheduled', local_due = (p_args ->> 'local_due')::timestamp,
      due_tz = p_args ->> 'due_tz', due_at = (p_args ->> 'due_at')::timestamptz,
      due_disambiguation = p_args ->> 'due_disambiguation', publish_now = false, admit_skip_until = NULL,
      updated_at = clock_timestamp()
    WHERE v.workspace_id = p_ws AND v.id = p_variant;
  shown := CASE WHEN EXISTS (SELECT 1 FROM app.post_variants AS s
    WHERE s.workspace_id = p_ws AND s.post_id = pid AND s.schedule_state = 'held') THEN 'needs_attention'
    ELSE 'scheduled' END;
  UPDATE app.posts AS p SET status = shown, updated_at = clock_timestamp()
    WHERE p.workspace_id = p_ws AND p.id = pid AND p.status <> 'archived' AND p.status IS DISTINCT FROM shown;
  INSERT INTO app.outbox (workspace_id, type, payload)
    VALUES (p_ws, 'post.rescheduled', jsonb_build_object('variant_id', p_variant));
END
$$;

-- The calendar's move. A covered post asks for the confirm before anything changes, then ends its open requests and
-- opens one for the moved target and the others that wait.
DROP FUNCTION app.post_reschedule(uuid, uuid, jsonb);
CREATE FUNCTION app.post_reschedule(p_ws uuid, p_variant uuid, p_args jsonb)
RETURNS TABLE (variant_ids uuid[], outcome text, request_id uuid)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  pid uuid;
  origin text;
  locked uuid[];
  made uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'post_reschedule', true);
  PERFORM app.media_caller(p_ws, 3, false);
  IF jsonb_typeof(p_args) = 'object' AND jsonb_exists(p_args, 'operation_id') THEN
    RAISE EXCEPTION 'post: refused' USING ERRCODE = '22023';
  END IF;
  SELECT v.post_id, p.origin INTO pid, origin FROM app.post_variants AS v
    JOIN app.posts AS p ON p.workspace_id = v.workspace_id AND p.id = v.post_id
    WHERE v.workspace_id = p_ws AND v.id = p_variant;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'post: refused' USING ERRCODE = '42501';
  END IF;
  locked := app.approval_lock_open(p_ws, pid);
  IF app.approval_covers(p_ws, origin) AND p_args ->> 'confirm_approval_reset' IS DISTINCT FROM 'true' THEN
    RAISE EXCEPTION 'post: approval_reset_needs_confirm' USING ERRCODE = 'SH409';
  END IF;
  PERFORM app.reschedule_target(p_ws, p_variant,
    CASE WHEN jsonb_typeof(p_args) = 'object' THEN p_args - 'confirm_approval_reset' ELSE p_args END, false);
  made := app.approval_resubmit(p_ws, pid, locked, ARRAY[p_variant], 'rescheduled');
  variant_ids := ARRAY[p_variant];
  outcome := CASE WHEN made IS NULL THEN 'scheduled' ELSE 'needs_approval' END;
  request_id := made;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN NEXT;
END
$$;

REVOKE ALL ON FUNCTION app.post_reschedule(uuid, uuid, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.post_reschedule(uuid, uuid, jsonb) TO shoutory_app;

-- The resolution of an operation keeps its body as `resolve_operation_core`. A `reschedule` resolution of a covered
-- post goes through the same confirm and request handling as the calendar's move; every other kind passes straight
-- through.
ALTER FUNCTION app.resolve_operation(uuid, uuid, text, jsonb) RENAME TO resolve_operation_core;
REVOKE ALL ON FUNCTION app.resolve_operation_core(uuid, uuid, text, jsonb) FROM PUBLIC, shoutory_app;

-- The body of 0095 with one addition: a reschedule locks the live grants of the post right after it frees the queue
-- slot, before any operation or reservation, since moving the target revokes them.
CREATE OR REPLACE FUNCTION app.resolve_operation_core(p_ws uuid, p_op uuid, p_kind text, p_args jsonb DEFAULT '{}'::jsonb)
RETURNS TABLE (new_operation_id uuid)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  who constant uuid := app.principal_id();
  seen record;
  st text;
  eff text;
  ch text;
  into_state text;
  tol interval;
  org uuid;
  made uuid;
  absent_ok boolean;
  ack text := nullif(btrim(p_args ->> 'ack_text'), '');
  stepped constant boolean := p_kind IN ('attest_published', 'attest_not_executed', 'supersede', 'confirm_removed');
  sends constant boolean := p_kind IN ('attest_not_executed', 'publish_late', 'supersede');
BEGIN
  PERFORM set_config('app.job_purpose', 'resolve_operation', true);
  PERFORM app.media_caller(p_ws, 3, false);
  IF p_kind IS NULL OR p_kind NOT IN ('attest_published', 'attest_not_executed', 'supersede', 'confirm_removed',
        'publish_late', 'reschedule', 'drop', 'dismiss')
     OR jsonb_typeof(p_args) IS DISTINCT FROM 'object'
     OR EXISTS (SELECT 1 FROM jsonb_object_keys(p_args) AS k
       WHERE k <> ALL (ARRAY['ack_text', 'note', 'permalink', 'absence_evidence_id', 'local_due', 'due_tz', 'due_at',
         'due_disambiguation']))
     OR (p_kind IN ('attest_not_executed', 'supersede') AND ack IS NULL)
     OR (jsonb_exists(p_args, 'permalink')
       AND NOT coalesce((p_args ->> 'permalink') ~ '^https?://' AND char_length(p_args ->> 'permalink') <= 2048, false))
     OR (p_kind = 'reschedule'
       AND NOT (jsonb_typeof(p_args -> 'local_due') = 'string' AND jsonb_typeof(p_args -> 'due_tz') = 'string'
         AND jsonb_typeof(p_args -> 'due_at') = 'string'))
     OR (p_kind <> 'reschedule'
       AND (jsonb_exists(p_args, 'local_due') OR jsonb_exists(p_args, 'due_tz') OR jsonb_exists(p_args, 'due_at')
         OR jsonb_exists(p_args, 'due_disambiguation'))) THEN
    RAISE EXCEPTION 'resolve_operation: the kind or its arguments are not valid' USING ERRCODE = '22023';
  END IF;
  PERFORM app.ledger_prelock(p_ws, p_op);
  SELECT o.created_at, o.kind, o.channel_id, o.variant_id, o.provider_id, o.part_index, o.lease_seconds, o.frozen_version_id,
      o.frozen_snapshot_hash, p.id AS post_id, p.author_kind, p.author_id INTO seen
    FROM app.operations AS o
    JOIN app.post_variants AS v ON v.workspace_id = o.workspace_id AND v.id = o.variant_id
    JOIN app.posts AS p ON p.workspace_id = v.workspace_id AND p.id = v.post_id
    WHERE o.workspace_id = p_ws AND o.id = p_op;
  IF NOT FOUND OR (app.tenancy_rank(p_ws, who) < 4 AND NOT (seen.author_kind = 'user' AND seen.author_id = who)) THEN
    RAISE EXCEPTION 'resolve_operation: refused' USING ERRCODE = '42501';
  END IF;
  IF (p_kind = 'reschedule' AND (seen.kind <> 'publish' OR seen.part_index <> 0))
     OR (p_kind IN ('attest_published', 'attest_not_executed', 'supersede') AND seen.kind = 'delete') THEN
    RAISE EXCEPTION 'resolve_operation: % is not allowed for this operation', p_kind USING ERRCODE = 'SH409';
  END IF;
  absent_ok := jsonb_exists(p_args, 'absence_evidence_id') AND EXISTS (SELECT 1 FROM app.operation_evidence AS e
    WHERE e.workspace_id = p_ws AND e.operation_id = p_op AND e.id = (p_args ->> 'absence_evidence_id')::uuid
      AND e.kind = 'absent' AND e.observed_at > coalesce((SELECT a.started_at FROM app.operation_attempts AS a
        WHERE a.workspace_id = p_ws AND a.operation_id = p_op ORDER BY a.attempt_no DESC LIMIT 1), '-infinity'));
  IF p_kind = 'reschedule' THEN
    PERFORM app.release_queue_slot(p_ws, seen.post_id, ARRAY[seen.variant_id], true);
    PERFORM app.approval_lock_grants(p_ws, seen.post_id);
  END IF;
  IF p_kind <> 'reschedule' THEN
    IF sends THEN
      SELECT c.connection_state INTO ch FROM app.channels AS c WHERE c.workspace_id = p_ws AND c.id = seen.channel_id FOR SHARE;
      IF ch IS DISTINCT FROM 'connected' THEN
        RAISE EXCEPTION 'resolve_operation: the channel is not connected, reconnect it first' USING ERRCODE = 'SH409';
      END IF;
    END IF;
    SELECT o.state, o.effect INTO st, eff FROM app.operations AS o
      WHERE o.workspace_id = p_ws AND o.id = p_op FOR NO KEY UPDATE;
    into_state := CASE p_kind
      WHEN 'attest_published' THEN CASE WHEN st IN ('needs_human', 'unverified') THEN 'published' END
      WHEN 'attest_not_executed' THEN CASE WHEN st = 'needs_human' THEN 'retry_wait' END
      WHEN 'publish_late' THEN CASE WHEN eff = 'none' AND st = 'needs_human' THEN 'retry_wait'
        WHEN eff = 'none' AND st = 'missed' THEN 'missed' END
      WHEN 'drop' THEN CASE WHEN (eff = 'none' OR absent_ok) AND st = 'needs_human' THEN 'cancelled' END
      WHEN 'dismiss' THEN CASE WHEN st = 'needs_human' THEN 'unverified' END
      WHEN 'supersede' THEN CASE WHEN st IN ('needs_human', 'unverified') THEN 'superseded_after_unknown_outcome' END
      WHEN 'confirm_removed' THEN CASE WHEN st = 'needs_human' AND seen.kind = 'delete' THEN 'published' END END;
    IF into_state IS NULL THEN
      RAISE EXCEPTION 'resolve_operation: % is not allowed from this state', p_kind USING ERRCODE = 'SH409';
    END IF;
    SELECT w.lateness_tolerance, w.organization_id INTO tol, org FROM app.workspaces AS w WHERE w.id = p_ws;
    IF p_kind = 'supersede' OR (p_kind = 'publish_late' AND st = 'missed') THEN
      PERFORM app.operation_media_lock(p_ws, seen.frozen_version_id, p_op);
    END IF;
    IF p_kind IN ('attest_published', 'attest_not_executed', 'confirm_removed') THEN
      INSERT INTO app.operation_evidence (workspace_id, operation_id, part_index, kind, level, outcome_kind, permalink, source)
        VALUES (p_ws, p_op, seen.part_index, CASE p_kind WHEN 'confirm_removed' THEN 'removed' ELSE 'human_confirmed' END,
          'human', CASE WHEN p_kind = 'attest_published' THEN 'post' END, p_args ->> 'permalink', 'resolver');
    END IF;
    IF into_state <> st THEN
      UPDATE app.operations AS o SET state = into_state, last_actor = 'U', reason_code = NULL, blocked_since = NULL,
          lease_owner = NULL, lease_expires_at = NULL, heartbeat_at = NULL, processing_deadline = NULL, poll_deadline = NULL,
          effect = CASE WHEN p_kind IN ('attest_not_executed', 'drop') THEN 'none' ELSE o.effect END,
          queue = CASE WHEN into_state = 'retry_wait' THEN 'publish.' || o.provider_id ELSE o.queue END,
          next_attempt_at = CASE WHEN into_state = 'retry_wait' THEN clock_timestamp() ELSE o.next_attempt_at END,
          lateness_deadline = CASE WHEN p_kind = 'publish_late' THEN clock_timestamp() + tol ELSE o.lateness_deadline END
        WHERE o.workspace_id = p_ws AND o.id = p_op AND o.state = st;
      INSERT INTO app.outbox (workspace_id, type, payload)
        VALUES (p_ws, 'operation.' || into_state, jsonb_build_object('operation_id', p_op, 'from', st, 'to', into_state));
    END IF;
    INSERT INTO app.operation_resolutions (workspace_id, operation_id, kind, actor, ack_text, step_up_at, absence_evidence_id,
        note)
      VALUES (p_ws, p_op, p_kind, who, ack, CASE WHEN stepped THEN clock_timestamp() END,
        (p_args ->> 'absence_evidence_id')::uuid, p_args ->> 'note');
    IF p_kind = 'supersede' OR (p_kind = 'publish_late' AND st = 'missed') THEN
      made := app.operation_insert(p_ws, jsonb_strip_nulls(jsonb_build_object(
        'variant_id', seen.variant_id, 'channel_id', seen.channel_id, 'provider_id', seen.provider_id,
        'queue', 'publish.' || seen.provider_id, 'kind', seen.kind, 'part_index', seen.part_index, 'state', 'pending',
        'due_at', clock_timestamp(), 'lateness_deadline', clock_timestamp() + tol, 'next_attempt_at', clock_timestamp(),
        'idempotency_marker', 'resolve-' || uuidv7()::text, 'requested_by', who, 'lease_seconds', seen.lease_seconds,
        'supersedes_operation_id', p_op, 'frozen_version_id', seen.frozen_version_id,
        'frozen_snapshot_hash', encode(seen.frozen_snapshot_hash, 'hex'))), 'U');
      PERFORM app.operation_media_pin(p_ws, made, seen.frozen_version_id);
      INSERT INTO app.usage_reservations (workspace_id, organization_id, operation_id, key, amount)
        VALUES (p_ws, org, made, 'posts_per_month', 1);
      IF p_kind = 'supersede' THEN
        UPDATE app.operations AS o SET superseded_by_operation_id = made WHERE o.workspace_id = p_ws AND o.id = p_op;
      END IF;
      INSERT INTO app.outbox (workspace_id, type, payload)
        VALUES (p_ws, 'operation.admitted', jsonb_build_object('operation_id', made, 'state', 'pending'));
      PERFORM app.ledger_rollup(p_ws, seen.variant_id, 'pending');
    ELSIF p_kind = 'confirm_removed' AND seen.part_index = 0 THEN
      UPDATE app.post_variants AS v SET presence = 'removal_reported', updated_at = clock_timestamp()
        WHERE v.workspace_id = p_ws AND v.id = seen.variant_id;
    END IF;
  ELSE
    PERFORM app.reschedule_target(p_ws, seen.variant_id, jsonb_strip_nulls(jsonb_build_object(
      'local_due', p_args -> 'local_due', 'due_tz', p_args -> 'due_tz', 'due_at', p_args -> 'due_at',
      'due_disambiguation', p_args -> 'due_disambiguation', 'operation_id', p_op)), absent_ok);
    INSERT INTO app.operation_resolutions (workspace_id, operation_id, kind, actor, ack_text, step_up_at,
        absence_evidence_id, note)
      VALUES (p_ws, p_op, p_kind, who, ack, NULL, (p_args ->> 'absence_evidence_id')::uuid, p_args ->> 'note');
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  new_operation_id := made;
  RETURN NEXT;
END
$$;

CREATE FUNCTION app.resolve_operation(p_ws uuid, p_op uuid, p_kind text, p_args jsonb DEFAULT '{}'::jsonb)
RETURNS TABLE (new_operation_id uuid)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  pid uuid;
  vid uuid;
  origin text;
  locked uuid[];
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  IF p_kind IS NOT DISTINCT FROM 'reschedule' AND jsonb_typeof(p_args) IS NOT DISTINCT FROM 'object'
     AND p_ws = ANY (app.ws_ids()) AND app.tenancy_rank(p_ws, app.principal_id()) >= 3 THEN
    SELECT v.post_id, v.id, p.origin INTO pid, vid, origin FROM app.operations AS o
      JOIN app.post_variants AS v ON v.workspace_id = o.workspace_id AND v.id = o.variant_id
      JOIN app.posts AS p ON p.workspace_id = v.workspace_id AND p.id = v.post_id
      WHERE o.workspace_id = p_ws AND o.id = p_op;
    IF FOUND THEN
      locked := app.approval_lock_open(p_ws, pid);
      IF app.approval_covers(p_ws, origin) AND p_args ->> 'confirm_approval_reset' IS DISTINCT FROM 'true' THEN
        RAISE EXCEPTION 'resolve_operation: approval_reset_needs_confirm' USING ERRCODE = 'SH409';
      END IF;
    END IF;
    RETURN QUERY SELECT c.new_operation_id FROM app.resolve_operation_core(p_ws, p_op, p_kind,
      p_args - 'confirm_approval_reset') AS c;
    IF FOUND THEN
      PERFORM app.approval_resubmit(p_ws, pid, locked, ARRAY[vid], 'rescheduled');
    END IF;
  ELSE
    RETURN QUERY SELECT c.new_operation_id FROM app.resolve_operation_core(p_ws, p_op, p_kind, p_args) AS c;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

REVOKE ALL ON FUNCTION app.resolve_operation(uuid, uuid, text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.resolve_operation(uuid, uuid, text, jsonb) TO shoutory_app;

-- Unscheduling takes a target that waits for approval back to draft and ends the request that held it; the targets
-- that stay go to a new request.
CREATE OR REPLACE FUNCTION app.post_unschedule(workspace_id uuid, post_id uuid, variant_ids uuid[])
RETURNS uuid[]
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  picked uuid[];
  locked uuid[];
  r record;
BEGIN
  PERFORM set_config('app.job_purpose', 'post_unschedule', true);
  PERFORM app.media_caller(post_unschedule.workspace_id, 3, false);
  locked := app.approval_lock_open(post_unschedule.workspace_id, post_unschedule.post_id);
  PERFORM 1 FROM app.posts AS p
    WHERE p.workspace_id = post_unschedule.workspace_id AND p.id = post_unschedule.post_id AND p.deleted_at IS NULL
    FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'post: refused' USING ERRCODE = '42501';
  END IF;
  SELECT coalesce(array_agg(v.id ORDER BY v.id), '{}') INTO picked FROM app.post_variants AS v
    WHERE v.workspace_id = post_unschedule.workspace_id AND v.post_id = post_unschedule.post_id
      AND (post_unschedule.variant_ids IS NULL OR v.id = ANY (post_unschedule.variant_ids));
  IF cardinality(picked) = 0 OR (post_unschedule.variant_ids IS NOT NULL
      AND cardinality(picked) <> (SELECT count(DISTINCT x) FROM unnest(post_unschedule.variant_ids) AS x)) THEN
    RAISE EXCEPTION 'post: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM app.post_variants AS v WHERE v.workspace_id = post_unschedule.workspace_id AND v.id = ANY (picked)
    ORDER BY v.id FOR NO KEY UPDATE;
  FOR r IN
    SELECT v.id, v.schedule_state FROM app.post_variants AS v
      WHERE v.workspace_id = post_unschedule.workspace_id AND v.id = ANY (picked) ORDER BY v.id
  LOOP
    IF r.schedule_state NOT IN ('scheduled', 'needs_approval') THEN
      RAISE EXCEPTION 'post: post_in_flight' USING ERRCODE = 'SH409';
    END IF;
  END LOOP;
  PERFORM app.release_queue_slot(post_unschedule.workspace_id, post_unschedule.post_id, picked);
  UPDATE app.post_variants AS v SET schedule_state = 'draft', publish_now = false, frozen_version_id = NULL,
      local_due = NULL, due_tz = NULL, due_at = NULL, due_disambiguation = NULL, updated_at = clock_timestamp()
    WHERE v.workspace_id = post_unschedule.workspace_id AND v.id = ANY (picked);
  FOR r IN SELECT x AS id FROM unnest(picked) AS x ORDER BY x LOOP
    PERFORM app.ledger_rollup(post_unschedule.workspace_id, r.id, NULL);
  END LOOP;
  PERFORM app.approval_resubmit(post_unschedule.workspace_id, post_unschedule.post_id, locked, '{}', 'unscheduled');
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN picked;
END
$$;

-- Applying a draft: the body of 0044 with the live grants of the post locked right after its targets, because a change
-- to a bound field of a target revokes them and the media locks that follow rank higher.
CREATE OR REPLACE FUNCTION app.post_apply_draft(workspace_id uuid, post_id uuid, draft jsonb)
RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  r record;
  vid uuid;
  gone uuid;
  kept uuid[] := '{}';
  freed uuid[] := '{}';
  named uuid[];
BEGIN
  IF jsonb_typeof(post_apply_draft.draft) IS DISTINCT FROM 'object'
     OR jsonb_typeof(post_apply_draft.draft -> 'variants') IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'post: the snapshot needs a draft object with a variants array' USING ERRCODE = '22023';
  END IF;
  IF jsonb_array_length(post_apply_draft.draft -> 'variants') > 100 THEN
    RAISE EXCEPTION 'post: a draft holds at most 100 variants' USING ERRCODE = '23514';
  END IF;
  PERFORM 1 FROM app.posts AS p
    WHERE p.workspace_id = post_apply_draft.workspace_id AND p.id = post_apply_draft.post_id FOR UPDATE;
  PERFORM 1 FROM app.post_variants AS v
    WHERE v.workspace_id = post_apply_draft.workspace_id AND v.post_id = post_apply_draft.post_id ORDER BY v.id FOR UPDATE;
  PERFORM app.approval_lock_grants(post_apply_draft.workspace_id, post_apply_draft.post_id);
  SELECT coalesce(array_agg(DISTINCT (m.value ->> 'media_id')::uuid), '{}') INTO named
    FROM jsonb_array_elements(post_apply_draft.draft -> 'variants') AS e (value),
      jsonb_array_elements(CASE jsonb_typeof(e.value -> 'media') WHEN 'array' THEN e.value -> 'media' ELSE '[]' END)
        AS m (value);
  PERFORM set_config('app.job_purpose', 'post_apply_draft', true);
  PERFORM 1 FROM app.media_assets AS a
    WHERE a.workspace_id = post_apply_draft.workspace_id AND a.id = ANY (named) ORDER BY a.id FOR UPDATE;
  UPDATE app.media_assets AS a SET unreferenced_since = NULL
    WHERE a.workspace_id = post_apply_draft.workspace_id AND a.id = ANY (named) AND a.unreferenced_since IS NOT NULL;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  FOR r IN
    SELECT e.value AS element, x.* FROM jsonb_array_elements(post_apply_draft.draft -> 'variants') AS e (value),
      jsonb_to_record(e.value) AS x (channel_id uuid, locale text, post_type text, "text" text, parts jsonb,
        settings jsonb, media jsonb)
  LOOP
    SELECT v.id INTO vid FROM app.post_variants AS v
      WHERE v.workspace_id = post_apply_draft.workspace_id AND v.post_id = post_apply_draft.post_id
        AND v.channel_id = r.channel_id AND v.locale IS NOT DISTINCT FROM r.locale;
    IF vid IS NOT NULL AND vid = ANY (kept) THEN
      RAISE EXCEPTION 'post: two variants of one channel and locale' USING ERRCODE = '23505';
    ELSIF vid IS NOT NULL AND app.post_variant_body(r.element)
        IS NOT DISTINCT FROM app.post_variant_stored(post_apply_draft.workspace_id, vid) THEN
      kept := kept || vid;
      vid := NULL;
      CONTINUE;
    ELSIF vid IS NOT NULL THEN
      IF app.post_guard_variant(post_apply_draft.workspace_id, vid, false) THEN
        freed := freed || vid;
      END IF;
      UPDATE app.post_variants SET post_type = coalesce(r.post_type, 'text'), "text" = coalesce(r."text", ''),
        parts = coalesce(r.parts, '[]'), settings = coalesce(r.settings, '{}'), updated_at = clock_timestamp()
        WHERE id = vid;
    ELSE
      INSERT INTO app.post_variants (workspace_id, post_id, channel_id, locale, post_type, "text", parts, settings)
        VALUES (post_apply_draft.workspace_id, post_apply_draft.post_id, r.channel_id, r.locale,
          coalesce(r.post_type, 'text'), coalesce(r."text", ''), coalesce(r.parts, '[]'), coalesce(r.settings, '{}'))
        RETURNING id INTO vid;
    END IF;
    kept := kept || vid;
    DELETE FROM app.post_media AS m WHERE m.workspace_id = post_apply_draft.workspace_id AND m.variant_id = vid;
    INSERT INTO app.post_media (workspace_id, variant_id, position, media_id, alt_text, crop)
      SELECT post_apply_draft.workspace_id, vid, (m.ord - 1)::integer, (m.value ->> 'media_id')::uuid,
        m.value ->> 'alt_text', m.value -> 'crop'
      FROM jsonb_array_elements(coalesce(r.media, '[]')) WITH ORDINALITY AS m (value, ord);
    vid := NULL;
  END LOOP;
  FOR gone IN SELECT v.id FROM app.post_variants AS v
    WHERE v.workspace_id = post_apply_draft.workspace_id AND v.post_id = post_apply_draft.post_id AND v.id <> ALL (kept)
    ORDER BY v.id
  LOOP
    PERFORM app.post_guard_variant(post_apply_draft.workspace_id, gone, true);
  END LOOP;
  DELETE FROM app.post_variants AS v
    WHERE v.workspace_id = post_apply_draft.workspace_id AND v.post_id = post_apply_draft.post_id AND v.id <> ALL (kept);
  FOREACH gone IN ARRAY freed LOOP
    PERFORM app.ledger_rollup(post_apply_draft.workspace_id, gone, NULL);
  END LOOP;
END
$$;

CREATE TRIGGER post_variants_revoke_grants BEFORE UPDATE OF frozen_version_id, local_due, due_tz, channel_id, locale,
  post_type ON app.post_variants FOR EACH ROW
  WHEN (OLD.frozen_version_id IS DISTINCT FROM NEW.frozen_version_id OR OLD.local_due IS DISTINCT FROM NEW.local_due
    OR OLD.due_tz IS DISTINCT FROM NEW.due_tz OR OLD.channel_id IS DISTINCT FROM NEW.channel_id
    OR OLD.locale IS DISTINCT FROM NEW.locale OR OLD.post_type IS DISTINCT FROM NEW.post_type)
  EXECUTE FUNCTION app.post_variant_revoke_grants();
RESET ROLE;

SET ROLE shoutory_definer;

-- Whether an operation of this kind on this target needs a grant: an active policy covers the post's origin, and a
-- delete counts only when the policy asks approval for deletes.
CREATE FUNCTION app.approval_needs_grant(p_ws uuid, p_variant uuid, p_kind text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  needed boolean;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  SELECT EXISTS (SELECT 1 FROM app.post_variants AS v
      JOIN app.posts AS p ON p.workspace_id = v.workspace_id AND p.id = v.post_id
      JOIN app.approval_policies AS x ON x.workspace_id = v.workspace_id AND x.active
        AND (x.covered_origins IS NULL OR p.origin = ANY (x.covered_origins))
      WHERE v.workspace_id = p_ws AND v.id = p_variant AND (p_kind <> 'delete' OR x.deletes_need_approval))
    INTO needed;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN needed;
END
$$;

-- Admission of a due target: the live publish grant of a covered target, or a block. A grant that no longer matches
-- what the target is now is ended; either way the target goes back to needs_approval and nothing is sent.
CREATE FUNCTION app.approval_admission_check(p_ws uuid, p_variant uuid, p_kind text)
RETURNS TABLE (blocked boolean, grant_id uuid)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  live record;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  blocked := false;
  grant_id := NULL;
  IF app.approval_needs_grant(p_ws, p_variant, p_kind) THEN
    PERFORM 1 FROM app.post_variants AS v WHERE v.workspace_id = p_ws AND v.id = p_variant FOR NO KEY UPDATE;
    SELECT g.id, g.fingerprint INTO live FROM app.approval_grants AS g
      WHERE g.workspace_id = p_ws AND g.variant_id = p_variant AND g.kind = p_kind AND g.consumed_at IS NULL
        AND g.revoked_at IS NULL FOR UPDATE;
    IF FOUND AND live.fingerprint = app.approval_fingerprint_for(p_ws, p_variant, p_kind, NULL) THEN
      grant_id := live.id;
    ELSE
      IF FOUND THEN
        UPDATE app.approval_grants AS g SET revoked_at = clock_timestamp(), revoke_reason = 'fingerprint_mismatch'
          WHERE g.workspace_id = p_ws AND g.id = live.id;
      END IF;
      UPDATE app.post_variants AS v SET schedule_state = 'needs_approval', updated_at = clock_timestamp()
        WHERE v.workspace_id = p_ws AND v.id = p_variant AND v.schedule_state = 'scheduled';
      INSERT INTO app.outbox (workspace_id, type, payload)
        VALUES (p_ws, 'approval.admission_blocked', jsonb_build_object('variant_id', p_variant));
      blocked := true;
    END IF;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN NEXT;
END
$$;

-- The grant an operation is admitted on, locked and checked before the operation exists: only the first part of an
-- operation carries one, a covered operation must carry a live one, and it must still match what was approved.
CREATE FUNCTION app.approval_take_grant(
  p_ws uuid, p_variant uuid, p_kind text, p_version uuid, p_part integer, p_grant uuid)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  needed constant boolean := app.approval_needs_grant(p_ws, p_variant, p_kind);
  held record;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  IF p_grant IS NOT NULL AND (p_part <> 0 OR NOT needed) THEN
    RAISE EXCEPTION 'approval: refused' USING ERRCODE = '22023';
  ELSIF p_grant IS NULL AND needed AND p_part = 0 THEN
    RAISE EXCEPTION 'approval: grant_required' USING ERRCODE = 'SH409';
  ELSIF p_grant IS NOT NULL THEN
    SELECT g.fingerprint INTO held FROM app.approval_grants AS g
      WHERE g.workspace_id = p_ws AND g.id = p_grant AND g.variant_id = p_variant AND g.kind = p_kind
        AND g.consumed_at IS NULL AND g.revoked_at IS NULL FOR UPDATE;
    IF NOT FOUND OR held.fingerprint IS DISTINCT FROM app.approval_fingerprint_for(p_ws, p_variant, p_kind,
        CASE WHEN p_kind = 'edit' THEN p_version END) THEN
      RAISE EXCEPTION 'approval: grant_stale' USING ERRCODE = 'SH409';
    END IF;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

CREATE FUNCTION app.approval_consume_grant(p_ws uuid, p_grant uuid, p_operation uuid)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  UPDATE app.approval_grants AS g SET consumed_at = clock_timestamp(), consumed_by_operation_id = p_operation
    WHERE g.workspace_id = p_ws AND g.id = p_grant AND g.consumed_at IS NULL AND g.revoked_at IS NULL;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

REVOKE ALL ON FUNCTION app.approval_needs_grant(uuid, uuid, text), app.approval_admission_check(uuid, uuid, text),
  app.approval_take_grant(uuid, uuid, text, uuid, integer, uuid), app.approval_consume_grant(uuid, uuid, uuid)
  FROM PUBLIC;

-- Admission creates the operation of a first part on a grant: the body of 0076 with the grant taken before the
-- channel is locked and consumed with the operation. A caller of an operation no policy covers passes null.
DROP FUNCTION app.ledger_admit_target(uuid, uuid, uuid, text, text, integer, uuid, timestamptz, boolean, uuid,
  integer, uuid, text, boolean, boolean, text, text, bytea);
CREATE FUNCTION app.ledger_admit_target(
  p_ws uuid, p_variant uuid, p_channel uuid, p_provider text, p_kind text, p_part integer, p_parent uuid,
  p_due timestamptz, p_missed boolean, p_requested_by uuid, p_lease integer, p_version uuid, p_marker text,
  p_pin boolean, p_reserve boolean, p_audit text, p_request text, p_ip bytea, p_grant uuid)
RETURNS TABLE (new_operation uuid, new_state text)
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  tolerance interval;
  org uuid;
  ch text;
  st text;
  op_reason text;
  digest bytea;
  frozen uuid;
  first_now boolean;
BEGIN
  IF p_kind = 'publish' AND p_part = 0 THEN
    UPDATE app.post_variants AS v SET publish_now = false
      WHERE v.workspace_id = p_ws AND v.id = p_variant AND v.publish_now
      RETURNING true INTO first_now;
  END IF;
  PERFORM app.approval_take_grant(p_ws, p_variant, p_kind, p_version, p_part, p_grant);
  SELECT w.lateness_tolerance, w.organization_id INTO tolerance, org FROM app.workspaces AS w WHERE w.id = p_ws;
  SELECT c.connection_state INTO ch FROM app.channels AS c WHERE c.workspace_id = p_ws AND c.id = p_channel FOR SHARE;
  IF p_missed THEN
    st := 'missed';
  ELSIF ch = 'connected' THEN
    st := 'pending';
  ELSIF ch = 'disabled' THEN
    st := 'paused'; op_reason := 'channel_disabled';
  ELSE
    st := 'blocked_reconnect'; op_reason := 'pending';
  END IF;
  SELECT pv.snapshot_hash INTO digest FROM app.post_versions AS pv WHERE pv.workspace_id = p_ws AND pv.id = p_version;
  frozen := CASE WHEN digest IS NOT NULL THEN p_version END;
  new_operation := app.operation_insert(p_ws, jsonb_strip_nulls(jsonb_build_object(
    'variant_id', p_variant, 'channel_id', p_channel, 'provider_id', p_provider, 'queue', 'publish.' || p_provider,
    'kind', p_kind, 'part_index', p_part, 'depends_on_operation_id', p_parent, 'state', st, 'reason_code', op_reason,
    'due_at', p_due, 'lateness_deadline', p_due + tolerance, 'next_attempt_at', p_due,
    'blocked_since', CASE WHEN st = 'blocked_reconnect' THEN clock_timestamp() END,
    'idempotency_marker', p_marker, 'requested_by', p_requested_by, 'lease_seconds', p_lease,
    'priority', coalesce(first_now, false), 'approval_grant_id', p_grant,
    'frozen_version_id', frozen, 'frozen_snapshot_hash', encode(digest, 'hex'))), 'S');
  IF p_grant IS NOT NULL THEN
    PERFORM app.approval_consume_grant(p_ws, p_grant, new_operation);
  END IF;
  IF st <> 'missed' THEN
    IF p_pin THEN
      PERFORM app.operation_media_lock(p_ws, frozen, new_operation);
      PERFORM app.operation_media_pin(p_ws, new_operation, frozen);
    END IF;
    IF p_reserve THEN
      INSERT INTO app.usage_reservations (workspace_id, organization_id, operation_id, key, amount)
        VALUES (p_ws, org, new_operation, 'posts_per_month', 1);
    END IF;
  END IF;
  INSERT INTO app.outbox (workspace_id, type, payload)
    VALUES (p_ws, 'operation.admitted', jsonb_build_object('operation_id', new_operation, 'state', st));
  IF p_audit IS NOT NULL THEN
    PERFORM app.audit_insert(p_audit, 'operation', new_operation::text, p_request, p_ip,
      jsonb_build_object('kind', p_kind, 'variant_id', p_variant));
  END IF;
  new_state := st;
  RETURN NEXT;
END
$$;
REVOKE ALL ON FUNCTION app.ledger_admit_target(uuid, uuid, uuid, text, text, integer, uuid, timestamptz, boolean,
  uuid, integer, uuid, text, boolean, boolean, text, text, bytea, uuid) FROM PUBLIC;

-- Admission as it was in 0087, with a covered target admitted only on its live grant: a target without one, or whose
-- grant no longer matches, goes back to needs_approval and nothing is sent.
CREATE OR REPLACE FUNCTION app.admit_due_targets(p_limit integer, p_providers jsonb)
RETURNS TABLE (operation_id uuid, workspace_id uuid, queue text, state text, variant_id uuid, reason text,
  wake_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  r record;
  st text;
  tolerance interval;
  secs integer;
  new_op uuid;
  cname text;
  added boolean;
  late boolean;
  first_done boolean;
  why text;
  chain_root uuid;
  gate record;
BEGIN
  PERFORM app.ledger_caller();
  PERFORM set_config('app.job_purpose', 'admit_due_targets', true);
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 500 OR jsonb_typeof(p_providers) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'admit_due_targets: the limit is 1 to 500 and the providers an object' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_each(p_providers) AS e (provider, facts)
      WHERE NOT coalesce(jsonb_typeof(e.facts -> 'lease_seconds' -> 'publish') = 'number'
        AND (e.facts -> 'lease_seconds' ->> 'publish') ~ '^[1-9][0-9]{0,8}$', false)
        OR (jsonb_exists(e.facts -> 'lease_seconds', 'delete')
          AND NOT coalesce(jsonb_typeof(e.facts -> 'lease_seconds' -> 'delete') = 'number'
            AND (e.facts -> 'lease_seconds' ->> 'delete') ~ '^[1-9][0-9]{0,8}$', false))) THEN
    RAISE EXCEPTION 'admit_due_targets: the lease of every provider is a positive whole number of seconds'
      USING ERRCODE = '22023';
  END IF;
  FOR r IN
    SELECT v.id AS vid, v.workspace_id AS ws, v.channel_id, v.due_at, v.frozen_version_id, c.provider_id,
        p.author_id, p.id AS post_id
      FROM app.workspaces AS w
      JOIN app.post_variants AS v ON v.workspace_id = w.id
      JOIN app.posts AS p ON p.workspace_id = v.workspace_id AND p.id = v.post_id
      JOIN app.channels AS c ON c.workspace_id = v.workspace_id AND c.id = v.channel_id
      WHERE w.archived_at IS NULL
        AND v.schedule_state = 'scheduled' AND v.due_at IS NOT NULL AND p.deleted_at IS NULL AND p.status <> 'archived'
        AND NOT EXISTS (SELECT 1 FROM app.queues AS q WHERE q.workspace_id = p.workspace_id AND q.id = p.queue_id
          AND q.paused_at IS NOT NULL)
        AND (v.admit_skip_until IS NULL OR v.admit_skip_until <= clock_timestamp())
        AND jsonb_exists(p_providers, c.provider_id)
        AND v.due_at <= clock_timestamp() + make_interval(secs => (p_providers -> c.provider_id ->> 'margin_seconds')::float8)
        AND (clock_timestamp() > v.due_at + w.lateness_tolerance
          OR NOT app.media_held(v.workspace_id, v.frozen_version_id))
      ORDER BY v.due_at, v.id LIMIT p_limit FOR UPDATE OF v SKIP LOCKED
  LOOP
    added := false;
    why := NULL;
    BEGIN
      first_done := EXISTS (SELECT 1 FROM app.operations AS o WHERE o.workspace_id = r.ws AND o.variant_id = r.vid
          AND o.kind = 'publish' AND o.part_index = 0 AND o.state = 'published');
      IF first_done THEN
        PERFORM 1 FROM app.posts AS p WHERE p.workspace_id = r.ws AND p.id = r.post_id FOR NO KEY UPDATE SKIP LOCKED;
        IF NOT FOUND THEN
          CONTINUE;
        END IF;
        UPDATE app.post_variants AS v SET schedule_state = 'settled', updated_at = clock_timestamp()
          WHERE v.workspace_id = r.ws AND v.id = r.vid;
        PERFORM app.ledger_rollup(r.ws, r.vid, NULL);
        CONTINUE;
      END IF;
      SELECT w.lateness_tolerance INTO tolerance FROM app.workspaces AS w WHERE w.id = r.ws;
      late := clock_timestamp() > r.due_at + tolerance;
      IF late THEN
        PERFORM 1 FROM app.posts AS p WHERE p.workspace_id = r.ws AND p.id = r.post_id FOR NO KEY UPDATE SKIP LOCKED;
        IF NOT FOUND THEN
          CONTINUE;
        END IF;
      END IF;
      SELECT c.blocked, c.grant_id INTO gate FROM app.approval_admission_check(r.ws, r.vid, 'publish') AS c;
      IF gate.blocked THEN
        CONTINUE;
      END IF;
      secs := (p_providers -> r.provider_id -> 'lease_seconds' ->> 'publish')::integer;
      SELECT f.new_operation, f.new_state INTO new_op, st FROM app.ledger_admit_target(r.ws, r.vid, r.channel_id,
        r.provider_id, 'publish', 0, NULL, r.due_at, late, r.author_id, secs, r.frozen_version_id,
        'admit-' || uuidv7()::text, true, true, NULL, NULL, NULL, gate.grant_id) AS f;
      IF st <> 'missed' THEN
        UPDATE app.post_variants AS v SET schedule_state = CASE WHEN st = 'blocked_reconnect' THEN 'held' ELSE 'in_progress' END
          WHERE v.workspace_id = r.ws AND v.id = r.vid;
      END IF;
      added := true;
    EXCEPTION
      WHEN unique_violation THEN
        GET STACKED DIAGNOSTICS cname = CONSTRAINT_NAME;
        IF cname IS DISTINCT FROM 'operations_target_key' THEN
          RAISE;
        END IF;
        why := 'target_in_flight';
      WHEN SQLSTATE 'SH409' THEN
        why := 'guard_refused';
      WHEN SQLSTATE 'SH422' THEN
        NULL;
    END;
    IF added THEN
      operation_id := new_op; workspace_id := r.ws; queue := 'publish.' || r.provider_id; state := st;
      variant_id := r.vid; reason := NULL;
      SELECT o.next_attempt_at INTO wake_at FROM app.operations AS o
        WHERE o.workspace_id = r.ws AND o.id = new_op AND o.state = 'pending' AND o.next_attempt_at > clock_timestamp();
      RETURN NEXT;
    ELSIF why IS NOT NULL THEN
      UPDATE app.post_variants AS v SET admit_skip_until = clock_timestamp() + interval '5 minutes'
        WHERE v.workspace_id = r.ws AND v.id = r.vid;
      operation_id := NULL; workspace_id := r.ws; queue := NULL; state := 'refused'; variant_id := r.vid; reason := why;
      wake_at := NULL;
      RETURN NEXT;
    END IF;
  END LOOP;
  FOR r IN
    SELECT v.id AS vid, v.workspace_id AS ws, v.channel_id, c.provider_id, prev.id AS prev_id,
        prev.part_index AS prev_part, prev.requested_by AS req, root.id AS root_id,
        root.frozen_version_id AS version_id, root.frozen_snapshot_hash AS hash, prev.lease_seconds AS lease,
        jsonb_exists(p_providers, c.provider_id) AS known
      FROM app.post_variants AS v
      JOIN app.workspaces AS w ON w.id = v.workspace_id
      JOIN app.posts AS p ON p.workspace_id = v.workspace_id AND p.id = v.post_id
      JOIN app.channels AS c ON c.workspace_id = v.workspace_id AND c.id = v.channel_id
      JOIN LATERAL (SELECT o.id, o.part_index, o.requested_by, o.lease_seconds FROM app.operations AS o
          WHERE o.workspace_id = v.workspace_id AND o.variant_id = v.id AND o.kind = 'publish' AND o.state = 'published'
          ORDER BY o.part_index DESC LIMIT 1) AS prev ON true
      JOIN app.operations AS root ON root.workspace_id = v.workspace_id AND root.variant_id = v.id
        AND root.kind = 'publish' AND root.part_index = 0 AND root.state = 'published'
      WHERE w.archived_at IS NULL AND v.schedule_state = 'in_progress' AND p.deleted_at IS NULL AND p.status <> 'archived'
        AND (v.admit_skip_until IS NULL OR v.admit_skip_until <= clock_timestamp())
        AND prev.part_index < jsonb_array_length(
          app.ledger_thread_parts(v.workspace_id, root.frozen_version_id, v.channel_id, v.locale))
        AND NOT EXISTS (SELECT 1 FROM app.operations AS n WHERE n.workspace_id = v.workspace_id AND n.variant_id = v.id
          AND n.kind = 'publish' AND n.part_index = prev.part_index + 1)
      ORDER BY v.id LIMIT p_limit FOR UPDATE OF v SKIP LOCKED
  LOOP
    added := false;
    why := NULL;
    BEGIN
      IF r.known THEN
        SELECT f.new_operation, f.new_state INTO new_op, st FROM app.ledger_insert_follow_up(r.ws, r.vid, r.channel_id,
          r.provider_id, 'publish.' || r.provider_id, 'publish', r.prev_part + 1, r.prev_id,
          'part-' || r.root_id || '-' || (r.prev_part + 1), r.req,
          (p_providers -> r.provider_id -> 'lease_seconds' ->> 'publish')::integer, r.version_id, r.hash, false) AS f;
        added := true;
      ELSE
        why := 'provider_unavailable';
      END IF;
    EXCEPTION
      WHEN unique_violation THEN
        GET STACKED DIAGNOSTICS cname = CONSTRAINT_NAME;
        IF cname IS NULL OR cname NOT IN ('operations_target_key', 'operations_marker_key') THEN
          RAISE;
        END IF;
      WHEN SQLSTATE 'SH409' THEN
        why := 'guard_refused';
    END;
    IF added THEN
      operation_id := new_op; workspace_id := r.ws; queue := 'publish.' || r.provider_id; state := st;
      variant_id := r.vid; reason := NULL; wake_at := NULL;
      RETURN NEXT;
    ELSIF why IS NOT NULL THEN
      BEGIN
        PERFORM app.ledger_insert_follow_up(r.ws, r.vid, r.channel_id, r.provider_id, 'publish.' || r.provider_id,
          'publish', r.prev_part + 1, r.prev_id, 'part-' || r.root_id || '-' || (r.prev_part + 1), r.req, r.lease,
          r.version_id, r.hash, true);
      EXCEPTION WHEN SQLSTATE 'SH409' THEN
        UPDATE app.post_variants AS v SET admit_skip_until = clock_timestamp() + interval '5 minutes'
          WHERE v.workspace_id = r.ws AND v.id = r.vid;
      END;
      operation_id := NULL; workspace_id := r.ws; queue := NULL; state := 'refused'; variant_id := r.vid; reason := why;
      wake_at := NULL;
      RETURN NEXT;
    END IF;
  END LOOP;
  FOR r IN
    SELECT d.id AS did, d.workspace_id AS ws, d.variant_id AS vid, d.channel_id, d.provider_id, d.queue AS dqueue,
        d.requested_by AS req, d.frozen_version_id AS version_id, d.frozen_snapshot_hash AS hash,
        d.lease_seconds AS dlease, nxt.part_index AS next_part, jsonb_exists(p_providers, d.provider_id) AS known
      FROM app.operations AS d
      JOIN app.post_variants AS v ON v.workspace_id = d.workspace_id AND v.id = d.variant_id
      JOIN app.workspaces AS w ON w.id = d.workspace_id
      JOIN LATERAL (SELECT max(o.part_index) AS part_index FROM app.operations AS o
          WHERE o.workspace_id = d.workspace_id AND o.variant_id = d.variant_id AND o.kind = 'publish'
            AND o.state = 'published' AND o.part_index < d.part_index) AS nxt ON nxt.part_index IS NOT NULL
      WHERE d.kind = 'delete' AND d.state = 'published' AND d.part_index > 0 AND v.presence = 'removal_pending'
        AND w.archived_at IS NULL AND (v.admit_skip_until IS NULL OR v.admit_skip_until <= clock_timestamp())
        AND NOT EXISTS (SELECT 1 FROM app.operations AS n WHERE n.workspace_id = d.workspace_id
          AND n.depends_on_operation_id = d.id)
      ORDER BY d.id LIMIT p_limit FOR UPDATE OF v SKIP LOCKED
  LOOP
    added := false;
    why := NULL;
    BEGIN
      WITH RECURSIVE chain (id, parent, depth) AS (
        SELECT o.id, o.depends_on_operation_id, 0 FROM app.operations AS o WHERE o.workspace_id = r.ws AND o.id = r.did
        UNION ALL
        SELECT o.id, o.depends_on_operation_id, c.depth + 1 FROM chain AS c
          JOIN app.operations AS o ON o.workspace_id = r.ws AND o.id = c.parent AND o.kind = 'delete')
      SELECT c.id INTO chain_root FROM chain AS c ORDER BY c.depth DESC LIMIT 1;
      IF r.known THEN
        SELECT f.new_operation, f.new_state INTO new_op, st FROM app.ledger_insert_follow_up(r.ws, r.vid, r.channel_id,
          r.provider_id, r.dqueue, 'delete', r.next_part, r.did, 'delete-' || chain_root || '-' || r.next_part, r.req,
          coalesce((p_providers -> r.provider_id -> 'lease_seconds' ->> 'delete')::integer, r.dlease), r.version_id,
          r.hash, false) AS f;
        added := true;
      ELSE
        why := 'provider_unavailable';
      END IF;
    EXCEPTION
      WHEN unique_violation THEN
        GET STACKED DIAGNOSTICS cname = CONSTRAINT_NAME;
        IF cname IS NULL OR cname NOT IN ('operations_target_key', 'operations_marker_key') THEN
          RAISE;
        END IF;
      WHEN SQLSTATE 'SH409' THEN
        why := 'guard_refused';
    END;
    IF added THEN
      operation_id := new_op; workspace_id := r.ws; queue := r.dqueue; state := st;
      variant_id := r.vid; reason := NULL; wake_at := NULL;
      RETURN NEXT;
    ELSIF why IS NOT NULL THEN
      BEGIN
        PERFORM app.ledger_insert_follow_up(r.ws, r.vid, r.channel_id, r.provider_id, r.dqueue, 'delete', r.next_part,
          r.did, 'delete-' || chain_root || '-' || r.next_part, r.req, r.dlease, r.version_id, r.hash, true);
      EXCEPTION WHEN SQLSTATE 'SH409' THEN
        UPDATE app.post_variants AS v SET admit_skip_until = clock_timestamp() + interval '5 minutes'
          WHERE v.workspace_id = r.ws AND v.id = r.vid;
      END;
      operation_id := NULL; workspace_id := r.ws; queue := NULL; state := 'refused'; variant_id := r.vid; reason := why;
      wake_at := NULL;
      RETURN NEXT;
    END IF;
  END LOOP;
  PERFORM set_config('app.job_purpose', 'ledger', true);
END
$$;
RESET ROLE;

-- Edit and delete of a published post under an approval policy. A covered edit writes its new version and opens an
-- edit request on it; the live targets and the post's current version stay as they are and no operation exists until
-- the last approval applies the version, grants it and admits the operation on the grant. A covered delete opens a
-- delete request on the same terms when the policy asks approval for deletes.
SET ROLE shoutory_definer;

-- What an edit does to one target: its content and media become those of the version's element.
CREATE FUNCTION app.post_edit_apply_variant(p_ws uuid, p_variant uuid, p_element jsonb)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'post_edit', true);
  UPDATE app.post_variants AS v SET post_type = coalesce(p_element ->> 'post_type', 'text'),
      "text" = coalesce(p_element ->> 'text', ''), parts = coalesce(nullif(p_element -> 'parts', 'null'), '[]'),
      settings = coalesce(nullif(p_element -> 'settings', 'null'), '{}'), updated_at = clock_timestamp()
    WHERE v.workspace_id = p_ws AND v.id = p_variant;
  DELETE FROM app.post_media AS m WHERE m.workspace_id = p_ws AND m.variant_id = p_variant;
  INSERT INTO app.post_media (workspace_id, variant_id, position, media_id, alt_text, crop)
    SELECT p_ws, p_variant, (m.ord - 1)::integer, (m.value ->> 'media_id')::uuid, m.value ->> 'alt_text',
      m.value -> 'crop'
    FROM jsonb_array_elements(coalesce(nullif(p_element -> 'media', 'null'), '[]')) WITH ORDINALITY AS m (value, ord);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- The last approval of a request. A publish request puts its targets and the post in the schedule. An edit or delete
-- request does its work in this transaction, on the provider facts the decider passed: the edit is applied first, so
-- the revoke trigger finds no grant to end, then the grants are inserted, then each operation is admitted on its
-- grant. The capability and the window are checked now, not when the request was opened.
CREATE FUNCTION app.approval_finalize(p_ws uuid, p_request uuid, p_providers jsonb)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  req record;
  r record;
  element jsonb;
  secs integer;
  window_secs integer;
  held uuid;
  top record;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  -- The caller holds these locks; taking them again in rank order keeps the order checkable from this function alone.
  SELECT x.* INTO req FROM app.approval_requests AS x WHERE x.workspace_id = p_ws AND x.id = p_request FOR UPDATE;
  IF req.kind <> 'publish' AND jsonb_typeof(p_providers) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'approval: refused' USING ERRCODE = '22023';
  END IF;
  PERFORM 1 FROM app.posts AS p WHERE p.workspace_id = p_ws AND p.id = req.post_id FOR NO KEY UPDATE;
  PERFORM 1 FROM app.post_variants AS v WHERE v.workspace_id = p_ws
    AND v.id IN (SELECT k::uuid FROM jsonb_object_keys(req.variant_fingerprints) AS k) ORDER BY v.id FOR NO KEY UPDATE;
  FOR r IN
    SELECT v.id, v.channel_id, v.locale, v.published_at, v.schedule_state, v.presence, c.provider_id,
        EXISTS (SELECT 1 FROM app.operations AS o WHERE o.workspace_id = v.workspace_id AND o.variant_id = v.id
          AND o.state NOT IN ('published', 'failed', 'cancelled', 'missed', 'superseded_after_unknown_outcome')) AS busy
      FROM jsonb_object_keys(req.variant_fingerprints) AS k
      JOIN app.post_variants AS v ON v.workspace_id = p_ws AND v.id = k::uuid
      JOIN app.channels AS c ON c.workspace_id = v.workspace_id AND c.id = v.channel_id
      WHERE req.kind <> 'publish' ORDER BY v.id
  LOOP
    IF r.busy OR r.schedule_state IN ('held', 'in_progress') THEN
      RAISE EXCEPTION 'post: post_in_flight' USING ERRCODE = 'SH409';
    ELSIF r.published_at IS NULL OR r.presence <> 'present' THEN
      RAISE EXCEPTION 'post: not_published' USING ERRCODE = 'SH409';
    END IF;
    secs := (p_providers -> r.provider_id -> 'lease_seconds' ->> req.kind)::integer;
    IF secs IS NULL THEN
      RAISE EXCEPTION 'post: capability_missing' USING ERRCODE = 'SH422';
    END IF;
    window_secs := (p_providers -> r.provider_id ->> (req.kind || '_window_seconds'))::integer;
    IF window_secs IS NOT NULL AND clock_timestamp() > r.published_at + make_interval(secs => window_secs) THEN
      RAISE EXCEPTION 'post: %', req.kind || '_window_closed' USING ERRCODE = 'SH409';
    END IF;
    IF req.kind = 'edit' THEN
      SELECT e.value INTO element FROM app.post_versions AS pv,
          jsonb_array_elements(pv.snapshot -> 'draft' -> 'variants') AS e (value)
        WHERE pv.workspace_id = p_ws AND pv.id = req.version_id AND (e.value ->> 'channel_id')::uuid = r.channel_id
          AND r.locale IS NOT DISTINCT FROM (e.value ->> 'locale');
      IF NOT FOUND THEN
        RAISE EXCEPTION 'approval: refused' USING ERRCODE = '22023';
      END IF;
      PERFORM app.post_edit_apply_variant(p_ws, r.id, element);
    END IF;
  END LOOP;
  UPDATE app.approval_grants AS g SET revoked_at = clock_timestamp(), revoke_reason = 'superseded'
    WHERE g.workspace_id = p_ws AND g.kind = req.kind AND g.consumed_at IS NULL AND g.revoked_at IS NULL
      AND g.variant_id IN (SELECT k::uuid FROM jsonb_object_keys(req.variant_fingerprints) AS k);
  INSERT INTO app.approval_grants (workspace_id, variant_id, request_id, kind, fingerprint, manifest_digest)
    SELECT p_ws, v.id, p_request, req.kind,
        CASE WHEN req.kind = 'edit' THEN app.approval_fingerprint_for(p_ws, v.id, 'edit', req.version_id)
          ELSE f.value END,
        coalesce(pv.snapshot -> 'resolved' -> 'manifestDigest' ->> v.channel_id::text, 'unrecorded')
      FROM jsonb_each_text(req.variant_fingerprints) AS f
      JOIN app.post_variants AS v ON v.workspace_id = p_ws AND v.id = f.key::uuid
      JOIN app.post_versions AS pv ON pv.workspace_id = p_ws
        AND pv.id = CASE WHEN req.kind = 'edit' THEN req.version_id ELSE v.frozen_version_id END;
  IF req.kind = 'publish' THEN
    UPDATE app.post_variants AS v SET schedule_state = 'scheduled', updated_at = clock_timestamp()
      WHERE v.workspace_id = p_ws AND v.schedule_state = 'needs_approval'
        AND v.id IN (SELECT k::uuid FROM jsonb_object_keys(req.variant_fingerprints) AS k);
    UPDATE app.posts AS p SET status = 'scheduled', updated_at = clock_timestamp()
      WHERE p.workspace_id = p_ws AND p.id = req.post_id AND p.status IN ('in_review', 'changes_requested');
  ELSE
    FOR r IN
      SELECT v.id, v.channel_id, c.provider_id FROM jsonb_object_keys(req.variant_fingerprints) AS k
        JOIN app.post_variants AS v ON v.workspace_id = p_ws AND v.id = k::uuid
        JOIN app.channels AS c ON c.workspace_id = v.workspace_id AND c.id = v.channel_id ORDER BY v.id
    LOOP
      secs := (p_providers -> r.provider_id -> 'lease_seconds' ->> req.kind)::integer;
      SELECT g.id INTO held FROM app.approval_grants AS g WHERE g.workspace_id = p_ws AND g.request_id = p_request
        AND g.variant_id = r.id AND g.kind = req.kind AND g.consumed_at IS NULL AND g.revoked_at IS NULL;
      IF req.kind = 'edit' THEN
        PERFORM app.ledger_admit_target(p_ws, r.id, r.channel_id, r.provider_id, 'edit', 0, NULL, clock_timestamp(),
          false, req.requested_by, secs, req.version_id, 'edit-' || uuidv7()::text, true, false, NULL, NULL, NULL,
          held);
      ELSE
        SELECT o.part_index, o.frozen_version_id INTO top FROM app.operations AS o
          WHERE o.workspace_id = p_ws AND o.variant_id = r.id AND o.kind = 'publish' AND o.state = 'published'
          ORDER BY o.part_index DESC LIMIT 1;
        IF NOT FOUND THEN
          RAISE EXCEPTION 'post: not_published' USING ERRCODE = 'SH409';
        END IF;
        PERFORM app.ledger_admit_target(p_ws, r.id, r.channel_id, r.provider_id, 'delete', top.part_index, NULL,
          clock_timestamp(), false, req.requested_by, secs, top.frozen_version_id,
          'delete-' || uuidv7()::text || '-' || top.part_index, false, false, NULL, NULL, NULL, held);
      END IF;
    END LOOP;
    IF req.kind = 'edit' THEN
      UPDATE app.posts AS p SET current_version_id = req.version_id, updated_at = clock_timestamp()
        WHERE p.workspace_id = p_ws AND p.id = req.post_id AND (SELECT cv.version_no FROM app.post_versions AS cv
          WHERE cv.workspace_id = p_ws AND cv.id = p.current_version_id) < (SELECT nv.version_no
          FROM app.post_versions AS nv WHERE nv.workspace_id = p_ws AND nv.id = req.version_id);
    END IF;
  END IF;
  UPDATE app.approval_requests AS x SET state = 'approved', updated_at = clock_timestamp()
    WHERE x.workspace_id = p_ws AND x.id = p_request;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

REVOKE ALL ON FUNCTION app.post_edit_apply_variant(uuid, uuid, jsonb), app.approval_finalize(uuid, uuid, jsonb)
  FROM PUBLIC;

DROP FUNCTION app.post_edit(uuid, uuid, uuid, jsonb, bytea, jsonb, text, bytea);
CREATE FUNCTION app.post_edit(
  workspace_id uuid, post_id uuid, expected_version uuid, snapshot jsonb, snapshot_hash bytea, providers jsonb,
  request_id text, ip_hmac bytea)
RETURNS TABLE (outcome text, version_id uuid, operation_ids uuid[], approval_request_id uuid)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  current_id uuid;
  post_status text;
  post_origin text;
  new_version constant uuid := uuidv7();
  who constant uuid := app.principal_id();
  r record;
  secs integer;
  window_secs integer;
  made uuid;
  matched integer := 0;
  locked uuid[];
  covered boolean;
  changed uuid[] := '{}';
BEGIN
  PERFORM set_config('app.job_purpose', 'post_edit', true);
  PERFORM app.media_caller(post_edit.workspace_id, 3, false);
  IF jsonb_typeof(post_edit.providers) IS DISTINCT FROM 'object'
     OR jsonb_typeof(post_edit.snapshot -> 'draft' -> 'variants') IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'post: the edit needs a draft with variants and the provider facts' USING ERRCODE = '22023';
  END IF;
  locked := app.approval_lock_open(post_edit.workspace_id, post_edit.post_id);
  SELECT p.current_version_id, p.status, p.origin INTO current_id, post_status, post_origin FROM app.posts AS p
    WHERE p.workspace_id = post_edit.workspace_id AND p.id = post_edit.post_id AND p.deleted_at IS NULL
    FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'post: refused' USING ERRCODE = '42501';
  END IF;
  IF current_id IS DISTINCT FROM post_edit.expected_version THEN
    outcome := 'stale'; version_id := current_id; operation_ids := '{}'; approval_request_id := NULL;
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN NEXT;
    RETURN;
  END IF;
  IF post_status = 'archived' THEN
    RAISE EXCEPTION 'post: post_archived' USING ERRCODE = 'SH409';
  END IF;
  covered := app.approval_covers(post_edit.workspace_id, post_origin);
  PERFORM 1 FROM app.post_variants AS v WHERE v.workspace_id = post_edit.workspace_id AND v.post_id = post_edit.post_id
    ORDER BY v.id FOR NO KEY UPDATE;
  INSERT INTO app.post_versions (id, workspace_id, post_id, version_no, kind, snapshot, snapshot_hash, created_by)
    SELECT new_version, post_edit.workspace_id, post_edit.post_id, coalesce(max(v.version_no), 0) + 1, 'save',
      post_edit.snapshot, post_edit.snapshot_hash, who
    FROM app.post_versions AS v WHERE v.workspace_id = post_edit.workspace_id AND v.post_id = post_edit.post_id;
  outcome := 'ok'; version_id := new_version; operation_ids := '{}'; approval_request_id := NULL;
  FOR r IN
    SELECT v.id, v.channel_id, c.provider_id, v.published_at, v.schedule_state, v.presence, e.value AS element,
        EXISTS (SELECT 1 FROM app.operations AS o WHERE o.workspace_id = v.workspace_id AND o.variant_id = v.id
          AND o.state NOT IN ('published', 'failed', 'cancelled', 'missed', 'superseded_after_unknown_outcome')) AS busy,
        app.post_variant_body(e.value) IS DISTINCT FROM app.post_variant_stored(v.workspace_id, v.id) AS changed
      FROM jsonb_array_elements(post_edit.snapshot -> 'draft' -> 'variants') AS e (value)
      JOIN app.post_variants AS v ON v.workspace_id = post_edit.workspace_id AND v.post_id = post_edit.post_id
        AND v.channel_id = (e.value ->> 'channel_id')::uuid AND v.locale IS NOT DISTINCT FROM (e.value ->> 'locale')
      JOIN app.channels AS c ON c.workspace_id = v.workspace_id AND c.id = v.channel_id
      ORDER BY v.id
  LOOP
    matched := matched + 1;
    IF r.busy OR r.schedule_state IN ('held', 'in_progress') THEN
      RAISE EXCEPTION 'post: post_in_flight' USING ERRCODE = 'SH409';
    ELSIF r.published_at IS NULL OR r.presence <> 'present' THEN
      RAISE EXCEPTION 'post: not_published' USING ERRCODE = 'SH409';
    END IF;
    secs := (post_edit.providers -> r.provider_id -> 'lease_seconds' ->> 'edit')::integer;
    IF secs IS NULL THEN
      RAISE EXCEPTION 'post: capability_missing' USING ERRCODE = 'SH422';
    END IF;
    window_secs := (post_edit.providers -> r.provider_id ->> 'edit_window_seconds')::integer;
    IF window_secs IS NOT NULL AND clock_timestamp() > r.published_at + make_interval(secs => window_secs) THEN
      RAISE EXCEPTION 'post: edit_window_closed' USING ERRCODE = 'SH409';
    END IF;
    IF NOT r.changed THEN
      CONTINUE;
    END IF;
    changed := changed || r.id;
    IF NOT covered THEN
      PERFORM app.post_edit_apply_variant(post_edit.workspace_id, r.id, r.element);
      SELECT f.new_operation INTO made FROM app.ledger_admit_target(post_edit.workspace_id, r.id, r.channel_id,
        r.provider_id, 'edit', 0, NULL, clock_timestamp(), false, who, secs, new_version, 'edit-' || uuidv7()::text,
        true, false, 'post.edit_requested', post_edit.request_id, post_edit.ip_hmac, NULL) AS f;
      operation_ids := operation_ids || made;
    END IF;
  END LOOP;
  IF matched <> jsonb_array_length(post_edit.snapshot -> 'draft' -> 'variants') THEN
    RAISE EXCEPTION 'post: the draft names a target the post does not have' USING ERRCODE = '22023';
  END IF;
  IF cardinality(changed) = 0 THEN
    RAISE EXCEPTION 'post: the draft changes nothing' USING ERRCODE = '22023';
  END IF;
  IF covered THEN
    PERFORM app.approval_supersede(post_edit.workspace_id, post_edit.post_id, locked, 'superseded_by_new_version',
      'edit');
    PERFORM app.approval_revoke_live(post_edit.workspace_id, changed, 'edit', 'resubmitted');
    approval_request_id := app.approval_submit(post_edit.workspace_id, post_edit.post_id, new_version, 'edit',
      changed, who);
    outcome := 'needs_approval';
  ELSE
    UPDATE app.posts AS p SET current_version_id = new_version, updated_at = clock_timestamp()
      WHERE p.workspace_id = post_edit.workspace_id AND p.id = post_edit.post_id;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN NEXT;
END
$$;

DROP FUNCTION app.post_delete(uuid, uuid, uuid, uuid[], jsonb, text, bytea);
CREATE FUNCTION app.post_delete(
  workspace_id uuid, post_id uuid, expected_version uuid, variant_ids uuid[], providers jsonb, request_id text,
  ip_hmac bytea)
RETURNS TABLE (outcome text, version_id uuid, operation_ids uuid[], approval_request_id uuid)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  current_id uuid;
  who constant uuid := app.principal_id();
  picked uuid[];
  r record;
  top record;
  secs integer;
  window_secs integer;
  made uuid;
  locked uuid[];
  covered boolean;
BEGIN
  PERFORM set_config('app.job_purpose', 'post_delete', true);
  PERFORM app.media_caller(post_delete.workspace_id, 3, false);
  IF jsonb_typeof(post_delete.providers) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'post: the delete needs the provider facts' USING ERRCODE = '22023';
  END IF;
  locked := app.approval_lock_open(post_delete.workspace_id, post_delete.post_id);
  SELECT p.current_version_id INTO current_id FROM app.posts AS p
    WHERE p.workspace_id = post_delete.workspace_id AND p.id = post_delete.post_id AND p.deleted_at IS NULL
    FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'post: refused' USING ERRCODE = '42501';
  END IF;
  outcome := 'ok'; version_id := current_id; operation_ids := '{}'; approval_request_id := NULL;
  IF current_id IS DISTINCT FROM post_delete.expected_version THEN
    outcome := 'stale';
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN NEXT;
    RETURN;
  END IF;
  SELECT coalesce(array_agg(v.id ORDER BY v.id), '{}') INTO picked FROM app.post_variants AS v
    WHERE v.workspace_id = post_delete.workspace_id AND v.post_id = post_delete.post_id
      AND (v.id = ANY (post_delete.variant_ids) OR (post_delete.variant_ids IS NULL AND (v.published_at IS NOT NULL
        OR v.schedule_state IN ('held', 'in_progress'))));
  IF post_delete.variant_ids IS NOT NULL AND cardinality(picked) <> (SELECT count(DISTINCT x) FROM unnest(post_delete.variant_ids) AS x) THEN
    RAISE EXCEPTION 'post: refused' USING ERRCODE = '42501';
  ELSIF cardinality(picked) = 0 THEN
    RAISE EXCEPTION 'post: not_published' USING ERRCODE = 'SH409';
  END IF;
  covered := app.approval_needs_grant(post_delete.workspace_id, picked[1], 'delete');
  PERFORM 1 FROM app.post_variants AS v WHERE v.workspace_id = post_delete.workspace_id AND v.id = ANY (picked)
    ORDER BY v.id FOR NO KEY UPDATE;
  FOR r IN
    SELECT v.id, v.channel_id, c.provider_id, v.published_at, v.schedule_state, v.presence,
        EXISTS (SELECT 1 FROM app.operations AS o WHERE o.workspace_id = v.workspace_id AND o.variant_id = v.id
          AND o.state NOT IN ('published', 'failed', 'cancelled', 'missed', 'superseded_after_unknown_outcome')) AS busy
      FROM app.post_variants AS v
      JOIN app.channels AS c ON c.workspace_id = v.workspace_id AND c.id = v.channel_id
      WHERE v.workspace_id = post_delete.workspace_id AND v.id = ANY (picked) ORDER BY v.id
  LOOP
    IF r.busy OR r.schedule_state IN ('held', 'in_progress') THEN
      RAISE EXCEPTION 'post: post_in_flight' USING ERRCODE = 'SH409';
    ELSIF r.published_at IS NULL OR r.presence <> 'present' THEN
      RAISE EXCEPTION 'post: not_published' USING ERRCODE = 'SH409';
    END IF;
    secs := (post_delete.providers -> r.provider_id -> 'lease_seconds' ->> 'delete')::integer;
    IF secs IS NULL THEN
      RAISE EXCEPTION 'post: capability_missing' USING ERRCODE = 'SH422';
    END IF;
    window_secs := (post_delete.providers -> r.provider_id ->> 'delete_window_seconds')::integer;
    IF window_secs IS NOT NULL AND clock_timestamp() > r.published_at + make_interval(secs => window_secs) THEN
      RAISE EXCEPTION 'post: delete_window_closed' USING ERRCODE = 'SH409';
    END IF;
    SELECT o.part_index, o.frozen_version_id INTO top FROM app.operations AS o
      WHERE o.workspace_id = post_delete.workspace_id AND o.variant_id = r.id AND o.kind = 'publish'
        AND o.state = 'published'
      ORDER BY o.part_index DESC LIMIT 1;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'post: not_published' USING ERRCODE = 'SH409';
    END IF;
    IF NOT covered THEN
      SELECT f.new_operation INTO made FROM app.ledger_admit_target(post_delete.workspace_id, r.id, r.channel_id,
        r.provider_id, 'delete', top.part_index, NULL, clock_timestamp(), false, who, secs, top.frozen_version_id,
        'delete-' || uuidv7()::text || '-' || top.part_index, false, false, 'post.delete_requested',
        post_delete.request_id, post_delete.ip_hmac, NULL) AS f;
      operation_ids := operation_ids || made;
    END IF;
  END LOOP;
  IF covered THEN
    PERFORM app.approval_supersede(post_delete.workspace_id, post_delete.post_id, locked,
      'superseded_by_new_version', 'delete');
    PERFORM app.approval_revoke_live(post_delete.workspace_id, picked, 'delete', 'resubmitted');
    approval_request_id := app.approval_submit(post_delete.workspace_id, post_delete.post_id, current_id, 'delete',
      picked, who);
    outcome := 'needs_approval';
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN NEXT;
END
$$;

REVOKE ALL ON FUNCTION app.post_edit(uuid, uuid, uuid, jsonb, bytea, jsonb, text, bytea),
  app.post_delete(uuid, uuid, uuid, uuid[], jsonb, text, bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.post_edit(uuid, uuid, uuid, jsonb, bytea, jsonb, text, bytea),
  app.post_delete(uuid, uuid, uuid, uuid[], jsonb, text, bytea) TO shoutory_app;

-- The Owner's way past the approvers, only where the policy allows it and with a reason that stays on record. It
-- approves the request whole, on what the targets are now, and does what the last approval does. The audit row holds
-- the actor's id and the reason, never a name.
CREATE FUNCTION app.owner_override_publish(
  p_ws uuid, p_request uuid, p_reason text, p_providers jsonb, p_request_id text, p_ip bytea)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  note constant text := nullif(btrim(p_reason), '');
  req record;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL OR NOT (p_ws = ANY (app.ws_ids())) THEN
    RAISE EXCEPTION 'approval: refused' USING ERRCODE = '42501';
  END IF;
  SELECT x.* INTO req FROM app.approval_requests AS x WHERE x.workspace_id = p_ws AND x.id = p_request FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'approval: refused' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM app.workspace_members AS m JOIN app.roles AS ro ON ro.id = m.role_id
        WHERE m.workspace_id = p_ws AND m.user_id = caller AND m.status = 'active' AND ro.workspace_id IS NULL
          AND ro.key = 'owner')
     OR NOT EXISTS (SELECT 1 FROM app.approval_policies AS x WHERE x.workspace_id = p_ws AND x.active
          AND x.allow_owner_override) THEN
    RAISE EXCEPTION 'approval: override_not_allowed' USING ERRCODE = 'SH403';
  ELSIF note IS NULL OR char_length(note) > 2000 THEN
    RAISE EXCEPTION 'approval: refused' USING ERRCODE = '22023';
  ELSIF req.state <> 'open' THEN
    RAISE EXCEPTION 'approval: request_not_open' USING ERRCODE = 'SH409';
  END IF;
  PERFORM 1 FROM app.posts AS p WHERE p.workspace_id = p_ws AND p.id = req.post_id FOR NO KEY UPDATE;
  PERFORM 1 FROM app.post_variants AS v WHERE v.workspace_id = p_ws
    AND v.id IN (SELECT k::uuid FROM jsonb_object_keys(req.variant_fingerprints) AS k) ORDER BY v.id FOR NO KEY UPDATE;
  UPDATE app.approval_requests AS x SET variant_fingerprints = (
      SELECT jsonb_object_agg(v.id::text, app.approval_fingerprint_for(p_ws, v.id, req.kind,
        CASE WHEN req.kind = 'edit' THEN req.version_id END))
      FROM app.post_variants AS v WHERE v.workspace_id = p_ws
        AND v.id IN (SELECT k::uuid FROM jsonb_object_keys(req.variant_fingerprints) AS k)),
      updated_at = clock_timestamp()
    WHERE x.workspace_id = p_ws AND x.id = p_request;
  BEGIN
    INSERT INTO app.approval_decisions (workspace_id, request_id, step_no, decider_kind, decider_id, decision, cycle,
        comment)
      VALUES (p_ws, p_request, req.current_step, 'member', caller, 'approve', req.cycle, note);
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'approval: already_decided' USING ERRCODE = 'SH409';
  END;
  PERFORM app.approval_finalize(p_ws, p_request, p_providers);
  INSERT INTO app.outbox (workspace_id, type, payload)
    VALUES (p_ws, 'approval.decided', jsonb_build_object('request_id', p_request, 'post_id', req.post_id,
      'decision', 'approve', 'step_no', req.current_step, 'outcome', 'approved', 'override', true));
  PERFORM app.audit_insert('approval.owner_override_used', 'approval_request', p_request::text, p_request_id, p_ip,
    jsonb_build_object('actor_id', caller, 'reason', note, 'post_id', req.post_id));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN 'approved';
END
$$;

-- The requester, or an Owner or Admin, takes a request back while it is open or waits for changes. Its targets stay as
-- they are and the next schedule action opens a new request.
CREATE FUNCTION app.withdraw_approval_request(p_ws uuid, p_request uuid, p_request_id text, p_ip bytea)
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
  ELSIF caller IS DISTINCT FROM req.requested_by AND NOT EXISTS (SELECT 1 FROM app.workspace_members AS m
      JOIN app.roles AS ro ON ro.id = m.role_id WHERE m.workspace_id = p_ws AND m.user_id = caller
        AND m.status = 'active' AND ro.workspace_id IS NULL AND ro.key IN ('owner', 'admin')) THEN
    RAISE EXCEPTION 'approval: not_requester' USING ERRCODE = 'SH403';
  ELSIF req.state NOT IN ('open', 'changes_requested') THEN
    RAISE EXCEPTION 'approval: request_not_open' USING ERRCODE = 'SH409';
  END IF;
  UPDATE app.approval_requests AS x SET state = 'withdrawn', closed_reason = 'withdrawn', updated_at = clock_timestamp()
    WHERE x.workspace_id = p_ws AND x.id = p_request;
  INSERT INTO app.outbox (workspace_id, type, payload)
    VALUES (p_ws, 'approval.withdrawn',
      jsonb_build_object('request_id', p_request, 'post_id', req.post_id, 'reason', 'withdrawn'));
  PERFORM app.audit_insert('approval.withdrawn', 'approval_request', p_request::text, p_request_id, p_ip,
    jsonb_build_object('post_id', req.post_id));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

REVOKE ALL ON FUNCTION app.owner_override_publish(uuid, uuid, text, jsonb, text, bytea),
  app.withdraw_approval_request(uuid, uuid, text, bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.owner_override_publish(uuid, uuid, text, jsonb, text, bytea),
  app.withdraw_approval_request(uuid, uuid, text, bytea) TO shoutory_app;
RESET ROLE;

-- When a policy goes away or a decider loses the right. Turning the policy off puts every waiting target and its post
-- in the schedule and ends the open requests; losing the last decider of a step moves its request to
-- no_eligible_approver, for an Admin to see, and never approves the post.
SET ROLE shoutory_definer;

CREATE FUNCTION app.approval_deactivate_apply(p_ws uuid)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  affected uuid[];
  ended record;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  PERFORM 1 FROM app.approval_requests AS x WHERE x.workspace_id = p_ws AND x.state IN ('open', 'changes_requested')
    ORDER BY x.id FOR UPDATE;
  affected := ARRAY(SELECT DISTINCT v.post_id FROM app.post_variants AS v
    WHERE v.workspace_id = p_ws AND v.schedule_state = 'needs_approval');
  PERFORM 1 FROM app.posts AS p WHERE p.workspace_id = p_ws AND p.id = ANY (affected) ORDER BY p.id
    FOR NO KEY UPDATE;
  PERFORM 1 FROM app.post_variants AS v WHERE v.workspace_id = p_ws AND v.post_id = ANY (affected) ORDER BY v.id
    FOR NO KEY UPDATE;
  FOR ended IN
    UPDATE app.approval_requests AS x SET state = 'invalidated', closed_reason = 'policy_changed',
        updated_at = clock_timestamp()
      WHERE x.workspace_id = p_ws AND x.state IN ('open', 'changes_requested') RETURNING x.id, x.post_id
  LOOP
    INSERT INTO app.outbox (workspace_id, type, payload)
      VALUES (p_ws, 'approval.invalidated',
        jsonb_build_object('request_id', ended.id, 'post_id', ended.post_id, 'reason', 'policy_changed'));
  END LOOP;
  UPDATE app.post_variants AS v SET schedule_state = 'scheduled', updated_at = clock_timestamp()
    WHERE v.workspace_id = p_ws AND v.post_id = ANY (affected) AND v.schedule_state = 'needs_approval';
  UPDATE app.posts AS p SET status = 'scheduled', updated_at = clock_timestamp()
    WHERE p.workspace_id = p_ws AND p.id = ANY (affected) AND p.status IN ('in_review', 'changes_requested');
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

CREATE FUNCTION app.approval_recheck_deciders(p_ws uuid)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  r record;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  FOR r IN
    SELECT x.id, x.post_id, x.version_id, x.step_plan, x.current_step FROM app.approval_requests AS x
      WHERE x.workspace_id = p_ws AND x.state = 'open' ORDER BY x.id FOR UPDATE
  LOOP
    IF app.approval_no_eligible(p_ws, (SELECT jsonb_agg(e.value) FROM jsonb_array_elements(r.step_plan) AS e (value)
        WHERE (e.value ->> 'step_no')::integer >= r.current_step), r.post_id, r.version_id) IS NOT NULL THEN
      UPDATE app.approval_requests AS x SET state = 'no_eligible_approver', closed_reason = 'no_eligible_approver',
          updated_at = clock_timestamp() WHERE x.workspace_id = p_ws AND x.id = r.id;
      INSERT INTO app.outbox (workspace_id, type, payload)
        VALUES (p_ws, 'approval.no_eligible_approver',
          jsonb_build_object('request_id', r.id, 'post_id', r.post_id));
    END IF;
  END LOOP;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

REVOKE ALL ON FUNCTION app.approval_deactivate_apply(uuid), app.approval_recheck_deciders(uuid) FROM PUBLIC;

CREATE OR REPLACE FUNCTION app.deactivate_approval_policy(workspace_id uuid, expected_version integer, confirm boolean)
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
    PERFORM app.approval_deactivate_apply(deactivate_approval_policy.workspace_id);
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN QUERY SELECT held.id, at_version, pending, deactivate_approval_policy.confirm IS TRUE;
END
$$;

CREATE OR REPLACE FUNCTION app.member_role_set(
  workspace_id uuid, user_id uuid, role_key text, request_id text, ip_hmac bytea)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  c_rank integer;
  want uuid;
  target record;
  own_key text;
  org uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'member_role_set', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'member_role_set: refused' USING ERRCODE = '42501';
  END IF;
  c_rank := app.tenancy_enter('member_role_set', member_role_set.workspace_id, caller, 4);
  SELECT r.id INTO want FROM app.roles AS r WHERE r.workspace_id IS NULL AND r.key = member_role_set.role_key;
  SELECT m.id, ro.key, m.status INTO target FROM app.workspace_members AS m JOIN app.roles AS ro ON ro.id = m.role_id
    WHERE m.workspace_id = member_role_set.workspace_id AND m.user_id = member_role_set.user_id;
  IF want IS NULL OR target.id IS NULL THEN RAISE EXCEPTION 'member_role_set: refused' USING ERRCODE = '42501'; END IF;
  SELECT w.organization_id INTO org FROM app.workspaces AS w WHERE w.id = member_role_set.workspace_id;
  IF target.key = 'owner' AND member_role_set.user_id <> caller AND member_role_set.role_key <> 'owner' THEN
    RAISE EXCEPTION 'member_role_set: the Owner is not changed here' USING ERRCODE = 'SH403';
  ELSIF target.status <> 'active' THEN
    RAISE EXCEPTION 'member_role_set: refused' USING ERRCODE = '42501';
  END IF;
  IF member_role_set.role_key = 'owner' THEN
    SELECT ro.key INTO own_key FROM app.workspace_members AS m JOIN app.roles AS ro ON ro.id = m.role_id
      WHERE m.workspace_id = member_role_set.workspace_id AND m.user_id = caller AND m.status = 'active'
        AND ro.workspace_id IS NULL;
    IF own_key IS DISTINCT FROM 'owner' THEN
      RAISE EXCEPTION 'member_role_set: only the Owner transfers ownership' USING ERRCODE = 'SH403';
    END IF;
    IF member_role_set.user_id = caller THEN
      RAISE EXCEPTION 'member_role_set: already_owner' USING ERRCODE = 'SH409';
    END IF;
    UPDATE app.workspace_members AS m SET role_id = want WHERE m.id = target.id;
    UPDATE app.workspace_members AS m
      SET role_id = (SELECT r.id FROM app.roles AS r WHERE r.workspace_id IS NULL AND r.key = 'admin')
      WHERE m.workspace_id = member_role_set.workspace_id AND m.user_id = caller;
  ELSE
    IF target.key = 'owner' AND member_role_set.user_id = caller THEN
      RAISE EXCEPTION 'member_role_set: last_owner' USING ERRCODE = 'SH409';
    END IF;
    IF app.tenancy_rank(member_role_set.workspace_id, member_role_set.user_id) >= c_rank
       OR app.role_weight(member_role_set.role_key) > c_rank THEN
      RAISE EXCEPTION 'member_role_set: rank too low' USING ERRCODE = 'SH403';
    END IF;
    UPDATE app.workspace_members AS m SET role_id = want WHERE m.id = target.id;
  END IF;
  PERFORM app.approval_recheck_deciders(member_role_set.workspace_id);
  PERFORM app.audit_append(member_role_set.workspace_id, org, 'user', caller::text,
    CASE member_role_set.role_key WHEN 'owner' THEN 'workspace.owner_transferred' ELSE 'member.role_changed' END,
    'member', member_role_set.user_id::text, member_role_set.request_id, member_role_set.ip_hmac,
    jsonb_build_object('from', target.key, 'to', member_role_set.role_key));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

CREATE OR REPLACE FUNCTION app.member_remove(workspace_id uuid, user_id uuid, request_id text, ip_hmac bytea)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  leaving constant boolean := member_remove.user_id = caller;
  c_rank integer;
  target record;
  org uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'member_remove', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'member_remove: refused' USING ERRCODE = '42501';
  END IF;
  c_rank := app.tenancy_enter('member_remove', member_remove.workspace_id, caller, CASE WHEN leaving THEN 1 ELSE 4 END);
  SELECT m.id, ro.key INTO target FROM app.workspace_members AS m JOIN app.roles AS ro ON ro.id = m.role_id
    WHERE m.workspace_id = member_remove.workspace_id AND m.user_id = member_remove.user_id;
  IF target.id IS NULL AND leaving THEN
    RAISE EXCEPTION 'member_remove: not a stored member' USING ERRCODE = 'SH403';
  ELSIF target.id IS NULL THEN
    RAISE EXCEPTION 'member_remove: refused' USING ERRCODE = '42501';
  END IF;
  IF target.key = 'owner' AND leaving THEN
    RAISE EXCEPTION 'member_remove: last_owner' USING ERRCODE = 'SH409';
  ELSIF target.key = 'owner' THEN
    RAISE EXCEPTION 'member_remove: the Owner is not removed here' USING ERRCODE = 'SH403';
  END IF;
  IF NOT leaving AND app.tenancy_rank(member_remove.workspace_id, member_remove.user_id) >= c_rank THEN
    RAISE EXCEPTION 'member_remove: rank too low' USING ERRCODE = 'SH403';
  END IF;
  DELETE FROM app.workspace_members AS m WHERE m.id = target.id;
  PERFORM app.approval_recheck_deciders(member_remove.workspace_id);
  SELECT w.organization_id INTO org FROM app.workspaces AS w WHERE w.id = member_remove.workspace_id;
  PERFORM app.audit_append(member_remove.workspace_id, org, 'user', caller::text,
    CASE WHEN leaving THEN 'member.left' ELSE 'member.removed' END, 'member', member_remove.user_id::text,
    member_remove.request_id, member_remove.ip_hmac, jsonb_build_object('role', target.key));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- A manifest upgrade can change what a target would publish without any person touching it. The worker passes the
-- registry's current resolved digest of each provider; a live grant on another digest ends with manifest_changed, its
-- target goes back to needs_approval and a notice is queued for the author and the approvers. The approved request
-- stays closed: the author's next schedule action freezes the new manifest and opens a new one. A grant that recorded
-- no digest, and a provider the registry does not know, are left alone.
CREATE FUNCTION app.approval_manifest_recheck(p_digests jsonb, p_limit integer)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  hit record;
  stale uuid[];
  changed integer := 0;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR jsonb_typeof(p_digests) IS DISTINCT FROM 'object'
     OR p_limit NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'approval: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  stale := ARRAY(SELECT g.variant_id FROM app.approval_grants AS g
    JOIN app.post_variants AS v ON v.workspace_id = g.workspace_id AND v.id = g.variant_id
    JOIN app.channels AS c ON c.workspace_id = v.workspace_id AND c.id = v.channel_id
    WHERE g.consumed_at IS NULL AND g.revoked_at IS NULL AND g.manifest_digest <> 'unrecorded'
      AND p_digests ->> c.provider_id IS NOT NULL AND g.manifest_digest <> p_digests ->> c.provider_id
    ORDER BY g.id LIMIT p_limit);
  PERFORM 1 FROM app.post_variants AS v WHERE v.id = ANY (stale) ORDER BY v.id FOR NO KEY UPDATE;
  FOR hit IN
    SELECT g.id, g.workspace_id, g.variant_id, g.request_id, v.post_id, c.provider_id
      FROM app.approval_grants AS g
      JOIN app.post_variants AS v ON v.workspace_id = g.workspace_id AND v.id = g.variant_id
      JOIN app.channels AS c ON c.workspace_id = v.workspace_id AND c.id = v.channel_id
      WHERE g.variant_id = ANY (stale) AND g.consumed_at IS NULL AND g.revoked_at IS NULL
        AND g.manifest_digest <> 'unrecorded' AND p_digests ->> c.provider_id IS NOT NULL
        AND g.manifest_digest <> p_digests ->> c.provider_id
      ORDER BY g.id FOR UPDATE OF g
  LOOP
    UPDATE app.approval_grants AS g SET revoked_at = clock_timestamp(), revoke_reason = 'manifest_changed'
      WHERE g.workspace_id = hit.workspace_id AND g.id = hit.id;
    UPDATE app.post_variants AS v SET schedule_state = 'needs_approval', updated_at = clock_timestamp()
      WHERE v.workspace_id = hit.workspace_id AND v.id = hit.variant_id AND v.schedule_state = 'scheduled';
    INSERT INTO app.outbox (workspace_id, type, payload)
      VALUES (hit.workspace_id, 'approval.manifest_changed', jsonb_build_object('request_id', hit.request_id,
        'post_id', hit.post_id, 'variant_id', hit.variant_id, 'provider_id', hit.provider_id));
    changed := changed + 1;
  END LOOP;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN changed;
END
$$;

REVOKE ALL ON FUNCTION app.approval_manifest_recheck(jsonb, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.approval_manifest_recheck(jsonb, integer) TO shoutory_worker;
RESET ROLE;
