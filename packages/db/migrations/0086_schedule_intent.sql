-- A schedule keeps the fold choice of its wall time, and a nightly job moves the due time of future targets when the
-- zone rules of the runtime change. The avatar key constraint was added unvalidated with the media tables.
ALTER TABLE app.workspaces VALIDATE CONSTRAINT workspaces_avatar_fkey;

-- The choice is a bare column with its check added unvalidated in its own statement.
ALTER TABLE app.post_variants ADD COLUMN due_disambiguation text;
ALTER TABLE app.post_variants ADD CONSTRAINT post_variants_due_disambiguation_check
  CHECK (due_disambiguation IN ('earlier', 'later')) NOT VALID;
GRANT UPDATE (due_disambiguation) ON app.post_variants TO shoutory_definer;

-- The rule string of the zone data the last complete recompute ran against: one row, read and written only through
-- definers.
CREATE TABLE app.zone_rule_state (
  only_row boolean PRIMARY KEY DEFAULT true CHECK (only_row),
  rule text NOT NULL CHECK (char_length(rule) BETWEEN 1 AND 200),
  checked_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
SELECT app.apply_rls_template('app.zone_rule_state'::regclass, 'I');
GRANT SELECT, INSERT, UPDATE ON app.zone_rule_state TO shoutory_definer;
CALL app.grant_purposes('zone_rule_state', 'SELECT', ARRAY['zone_rule_state_read', 'zone_rule_state_write']);
CALL app.grant_purposes('zone_rule_state', 'INSERT', ARRAY['zone_rule_state_write']);
CALL app.grant_purposes('zone_rule_state', 'UPDATE', ARRAY['zone_rule_state_write']);

CALL app.grant_purposes('post_variants', 'SELECT', ARRAY['zone_recompute_candidates', 'zone_recompute_apply']);
CALL app.grant_purposes('post_variants', 'UPDATE', ARRAY['zone_recompute_apply']);
CALL app.grant_purposes('operations', 'SELECT', ARRAY['zone_recompute_apply']);
CALL app.grant_purposes('posts', 'SELECT', ARRAY['zone_recompute_candidates', 'zone_recompute_apply']);
CALL app.grant_purposes('workspaces', 'SELECT', ARRAY['zone_recompute_candidates', 'zone_recompute_apply']);

SET ROLE shoutory_definer;

DROP FUNCTION app.post_publish_now(uuid, uuid, uuid[], uuid);
DROP FUNCTION app.post_schedule(uuid, uuid, uuid[], timestamp, text, timestamptz, boolean, uuid);

CREATE FUNCTION app.post_schedule(
  workspace_id uuid, post_id uuid, variant_ids uuid[], local_due timestamp, due_tz text, due_at timestamptz,
  publish_now boolean, expected_version uuid, due_disambiguation text)
RETURNS uuid[]
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  current_version uuid;
  post_status text;
  picked uuid[];
  r record;
BEGIN
  PERFORM set_config('app.job_purpose', 'post_schedule', true);
  PERFORM app.media_caller(post_schedule.workspace_id, 3, false);
  IF post_schedule.due_disambiguation IS NOT NULL AND post_schedule.due_disambiguation NOT IN ('earlier', 'later') THEN
    RAISE EXCEPTION 'post: refused' USING ERRCODE = '22023';
  END IF;
  SELECT p.current_version_id, p.status INTO current_version, post_status FROM app.posts AS p
    WHERE p.workspace_id = post_schedule.workspace_id AND p.id = post_schedule.post_id AND p.deleted_at IS NULL
    FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'post: refused' USING ERRCODE = '42501';
  END IF;
  IF post_status = 'archived' THEN
    RAISE EXCEPTION 'post: post_archived' USING ERRCODE = 'SH409';
  END IF;
  IF current_version IS DISTINCT FROM post_schedule.expected_version THEN
    RAISE EXCEPTION 'post: version_changed' USING ERRCODE = 'SH409';
  END IF;
  IF NOT coalesce(post_schedule.publish_now, false) AND post_schedule.due_at <= clock_timestamp() THEN
    RAISE EXCEPTION 'post: in_the_past' USING ERRCODE = 'SH422';
  END IF;
  SELECT coalesce(array_agg(v.id ORDER BY v.id), '{}') INTO picked FROM app.post_variants AS v
    WHERE v.workspace_id = post_schedule.workspace_id AND v.post_id = post_schedule.post_id
      AND (post_schedule.variant_ids IS NULL OR v.id = ANY (post_schedule.variant_ids));
  IF cardinality(picked) = 0 OR (post_schedule.variant_ids IS NOT NULL
      AND cardinality(picked) <> (SELECT count(DISTINCT x) FROM unnest(post_schedule.variant_ids) AS x)) THEN
    RAISE EXCEPTION 'post: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM app.post_variants AS v WHERE v.workspace_id = post_schedule.workspace_id AND v.id = ANY (picked)
    ORDER BY v.id FOR NO KEY UPDATE;
  FOR r IN
    SELECT v.id, v.schedule_state, v.published_at, c.connection_state,
        EXISTS (SELECT 1 FROM app.operations AS o WHERE o.workspace_id = v.workspace_id AND o.variant_id = v.id
          AND o.state NOT IN ('published', 'failed', 'cancelled', 'missed', 'superseded_after_unknown_outcome')) AS busy
      FROM app.post_variants AS v
      JOIN app.channels AS c ON c.workspace_id = v.workspace_id AND c.id = v.channel_id
      WHERE v.workspace_id = post_schedule.workspace_id AND v.id = ANY (picked) ORDER BY v.id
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
    WHERE f.workspace_id = post_schedule.workspace_id AND f.id = current_version AND f.kind IN ('autosave', 'save');
  UPDATE app.post_variants AS v SET schedule_state = 'scheduled', frozen_version_id = current_version,
      local_due = post_schedule.local_due, due_tz = post_schedule.due_tz, due_at = post_schedule.due_at,
      due_disambiguation = post_schedule.due_disambiguation,
      publish_now = coalesce(post_schedule.publish_now, false), admit_skip_until = NULL, updated_at = clock_timestamp()
    WHERE v.workspace_id = post_schedule.workspace_id AND v.id = ANY (picked);
  UPDATE app.posts AS p SET status = 'scheduled', updated_at = clock_timestamp()
    WHERE p.workspace_id = post_schedule.workspace_id AND p.id = post_schedule.post_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN picked;
END
$$;

CREATE FUNCTION app.post_publish_now(workspace_id uuid, post_id uuid, variant_ids uuid[], expected_version uuid)
RETURNS uuid[]
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  zone text;
  picked uuid[];
  moment constant timestamptz := clock_timestamp();
BEGIN
  PERFORM set_config('app.job_purpose', 'post_schedule', true);
  SELECT w.default_tz INTO zone FROM app.workspaces AS w WHERE w.id = post_publish_now.workspace_id;
  picked := app.post_schedule(post_publish_now.workspace_id, post_publish_now.post_id, post_publish_now.variant_ids,
    (moment AT TIME ZONE coalesce(zone, 'UTC'))::timestamp, coalesce(zone, 'UTC'), moment, true,
    post_publish_now.expected_version, NULL);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN picked;
END
$$;

CREATE OR REPLACE FUNCTION app.post_unschedule(workspace_id uuid, post_id uuid, variant_ids uuid[])
RETURNS uuid[]
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  picked uuid[];
  r record;
BEGIN
  PERFORM set_config('app.job_purpose', 'post_unschedule', true);
  PERFORM app.media_caller(post_unschedule.workspace_id, 3, false);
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
    IF r.schedule_state <> 'scheduled' THEN
      RAISE EXCEPTION 'post: post_in_flight' USING ERRCODE = 'SH409';
    END IF;
  END LOOP;
  UPDATE app.post_variants AS v SET schedule_state = 'draft', publish_now = false, frozen_version_id = NULL,
      local_due = NULL, due_tz = NULL, due_at = NULL, due_disambiguation = NULL, updated_at = clock_timestamp()
    WHERE v.workspace_id = post_unschedule.workspace_id AND v.id = ANY (picked);
  FOR r IN SELECT x AS id FROM unnest(picked) AS x ORDER BY x LOOP
    PERFORM app.ledger_rollup(post_unschedule.workspace_id, r.id, NULL);
  END LOOP;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN picked;
END
$$;

REVOKE ALL ON FUNCTION app.post_schedule(uuid, uuid, uuid[], timestamp, text, timestamptz, boolean, uuid, text),
  app.post_publish_now(uuid, uuid, uuid[], uuid), app.post_unschedule(uuid, uuid, uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.post_schedule(uuid, uuid, uuid[], timestamp, text, timestamptz, boolean, uuid, text),
  app.post_publish_now(uuid, uuid, uuid[], uuid), app.post_unschedule(uuid, uuid, uuid[]) TO shoutory_app;

-- One page of the future targets that are not admitted, in the order of their id, for the nightly recompute.
CREATE FUNCTION app.zone_recompute_candidates(p_after uuid, p_limit integer)
RETURNS TABLE (workspace_id uuid, variant_id uuid, local_due timestamp, due_tz text, due_disambiguation text,
  due_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' THEN
    RAISE EXCEPTION 'zone recompute: refused' USING ERRCODE = '42501';
  END IF;
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'zone_recompute_candidates: the limit is 1 to 500' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'zone_recompute_candidates', true);
  RETURN QUERY
    SELECT v.workspace_id, v.id, v.local_due, v.due_tz, v.due_disambiguation, v.due_at
      FROM app.post_variants AS v
      JOIN app.posts AS p ON p.workspace_id = v.workspace_id AND p.id = v.post_id
      JOIN app.workspaces AS w ON w.id = v.workspace_id
      WHERE v.schedule_state = 'scheduled' AND NOT v.publish_now AND v.due_at > clock_timestamp()
        AND v.local_due IS NOT NULL AND v.due_tz IS NOT NULL
        AND p.deleted_at IS NULL AND p.status <> 'archived' AND w.archived_at IS NULL
        AND (p_after IS NULL OR v.id > p_after)
      ORDER BY v.id LIMIT p_limit;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- Moves the due time of one target, only while it is still scheduled, ahead, not publish now, without an open
-- operation, and still at the time the caller read. The variant is the only row locked.
CREATE FUNCTION app.zone_recompute_apply(
  p_workspace uuid, p_variant uuid, p_expected_due_at timestamptz, p_new_due_at timestamptz)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  applied boolean := false;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' THEN
    RAISE EXCEPTION 'zone recompute: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'zone_recompute_apply', true);
  PERFORM 1 FROM app.post_variants AS v
    JOIN app.posts AS p ON p.workspace_id = v.workspace_id AND p.id = v.post_id
    JOIN app.workspaces AS w ON w.id = v.workspace_id
    WHERE v.workspace_id = p_workspace AND v.id = p_variant AND v.schedule_state = 'scheduled' AND NOT v.publish_now
      AND v.due_at > clock_timestamp()
      AND p.deleted_at IS NULL AND p.status <> 'archived' AND w.archived_at IS NULL
      AND date_trunc('milliseconds', v.due_at) = date_trunc('milliseconds', p_expected_due_at)
    FOR UPDATE OF v;
  IF FOUND AND p_new_due_at > clock_timestamp()
      AND NOT EXISTS (SELECT 1 FROM app.operations AS o WHERE o.workspace_id = p_workspace AND o.variant_id = p_variant
        AND o.state NOT IN ('published', 'failed', 'cancelled', 'missed', 'superseded_after_unknown_outcome')) THEN
    UPDATE app.post_variants AS v SET due_at = p_new_due_at, updated_at = clock_timestamp()
      WHERE v.workspace_id = p_workspace AND v.id = p_variant;
    applied := true;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN applied;
END
$$;

CREATE FUNCTION app.zone_rule_state_read()
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  stored text;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' THEN
    RAISE EXCEPTION 'zone recompute: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'zone_rule_state_read', true);
  SELECT s.rule INTO stored FROM app.zone_rule_state AS s;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN stored;
END
$$;

-- Called only after the last page of a recompute has been applied, so a run that stops early repeats.
CREATE FUNCTION app.zone_rule_state_write(p_rule text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' THEN
    RAISE EXCEPTION 'zone recompute: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'zone_rule_state_write', true);
  INSERT INTO app.zone_rule_state (rule, checked_at) VALUES (p_rule, clock_timestamp())
    ON CONFLICT (only_row) DO UPDATE SET rule = EXCLUDED.rule, checked_at = EXCLUDED.checked_at;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

REVOKE ALL ON FUNCTION app.zone_recompute_candidates(uuid, integer),
  app.zone_recompute_apply(uuid, uuid, timestamptz, timestamptz), app.zone_rule_state_read(),
  app.zone_rule_state_write(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.zone_recompute_candidates(uuid, integer),
  app.zone_recompute_apply(uuid, uuid, timestamptz, timestamptz), app.zone_rule_state_read(),
  app.zone_rule_state_write(text) TO shoutory_worker;

RESET ROLE;
