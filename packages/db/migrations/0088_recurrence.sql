-- A recurrence rule turns a draft into one scheduled post per occurrence. The rule row holds the rule text, the wall time
-- and the zone; each occurrence is a post of its own, found again by the rule and its nominal local time. Rules are written
-- only through the recurrence definers, and posts are deleted only by them: no runtime role holds a write privilege on a
-- rule or DELETE on a post table.

CREATE TABLE app.recurrence_rules (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  template_post_id uuid NOT NULL,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  rule text NOT NULL CHECK (char_length(rule) BETWEEN 1 AND 200),
  local_time time NOT NULL CHECK (extract(second FROM local_time) = 0),
  tz text NOT NULL CHECK (char_length(tz) BETWEEN 1 AND 64),
  starts_on date NOT NULL,
  active boolean NOT NULL DEFAULT true,
  pause_reason text CHECK (pause_reason IN (
    'user', 'template_unavailable', 'channel_disconnected', 'author_unavailable', 'rule_invalid')),
  last_expanded_local timestamp,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT recurrence_rules_workspace_id_key UNIQUE (workspace_id, id),
  -- Two identical rules would publish the same content twice, and a retried create would make the second.
  CONSTRAINT recurrence_rules_identical_key UNIQUE (workspace_id, template_post_id, rule, local_time, tz, starts_on),
  FOREIGN KEY (workspace_id, template_post_id) REFERENCES app.posts (workspace_id, id) ON DELETE RESTRICT
);
-- shoutory:accepted-lock new empty table in this file
CREATE INDEX recurrence_rules_template_idx ON app.recurrence_rules (workspace_id, template_post_id);
SELECT app.apply_rls_template('app.recurrence_rules'::regclass, 'W');

-- The rule and the nominal local time of an occurrence. The constraints are added unvalidated; the table is populated.
ALTER TABLE app.posts ADD COLUMN recurrence_rule_id uuid;
ALTER TABLE app.posts ADD COLUMN occurrence_local timestamp;
ALTER TABLE app.posts ADD CONSTRAINT posts_recurrence_rule_fkey
  FOREIGN KEY (workspace_id, recurrence_rule_id) REFERENCES app.recurrence_rules (workspace_id, id) NOT VALID;
ALTER TABLE app.posts DROP CONSTRAINT posts_origin_check;
ALTER TABLE app.posts ADD CONSTRAINT posts_origin_check CHECK (origin IN ('ui', 'recurrence')) NOT VALID;

GRANT SELECT ON app.recurrence_rules TO shoutory_app, shoutory_worker;
GRANT SELECT, INSERT ON app.recurrence_rules TO shoutory_definer;
GRANT UPDATE (template_post_id, name, rule, local_time, tz, starts_on, active, pause_reason, last_expanded_local,
  version, updated_at) ON app.recurrence_rules TO shoutory_definer;
GRANT DELETE ON app.posts, app.post_versions TO shoutory_definer;

-- The principal check reads the tenancy tables under the purpose of the definer that calls it.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['workspace_members', 'organization_members', 'roles'] LOOP
    CALL app.grant_purposes(t, 'SELECT', ARRAY['recurrence_save', 'recurrence_pause', 'recurrence_resume',
      'recurrence_expand_apply']);
  END LOOP;
  CALL app.grant_purposes('recurrence_rules', 'SELECT', ARRAY['recurrence_save', 'recurrence_pause',
    'recurrence_resume', 'recurrence_rules_page', 'recurrence_expand_apply']);
  CALL app.grant_purposes('posts', 'SELECT', ARRAY['recurrence_save', 'recurrence_pause', 'recurrence_expand_apply']);
  CALL app.grant_purposes('post_variants', 'SELECT', ARRAY['recurrence_save', 'recurrence_pause',
    'recurrence_rules_page', 'recurrence_expand_apply']);
  FOREACH t IN ARRAY ARRAY['post_versions', 'post_media'] LOOP
    CALL app.grant_purposes(t, 'SELECT', ARRAY['recurrence_save', 'recurrence_pause', 'recurrence_expand_apply']);
  END LOOP;
  CALL app.grant_purposes('operations', 'SELECT', ARRAY['recurrence_save', 'recurrence_pause']);
  FOREACH t IN ARRAY ARRAY['workspaces', 'channels'] LOOP
    CALL app.grant_purposes(t, 'SELECT', ARRAY['recurrence_rules_page', 'recurrence_expand_apply']);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['recurrence_rules', 'posts'] LOOP
    CALL app.grant_purposes(t, 'UPDATE', ARRAY['recurrence_save', 'recurrence_pause', 'recurrence_expand_apply']);
  END LOOP;
  CALL app.grant_purposes('post_variants', 'UPDATE', ARRAY['recurrence_save', 'recurrence_pause',
    'recurrence_expand_apply']);
  -- Only the replace deletes a post; the apply deletes variants and media through the draft it applies.
  FOREACH t IN ARRAY ARRAY['posts', 'post_versions'] LOOP
    CALL app.grant_purposes(t, 'DELETE', ARRAY['recurrence_save', 'recurrence_pause']);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['post_variants', 'post_media'] LOOP
    CALL app.grant_purposes(t, 'DELETE', ARRAY['recurrence_save', 'recurrence_pause', 'recurrence_expand_apply']);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['posts', 'post_versions', 'post_variants', 'post_media'] LOOP
    CALL app.grant_purposes(t, 'INSERT', ARRAY['recurrence_expand_apply']);
  END LOOP;
END
$$;
CALL app.grant_purposes('recurrence_rules', 'INSERT', ARRAY['recurrence_save']);
CALL app.grant_purposes('recurrence_rules', 'UPDATE', ARRAY['recurrence_resume']);
-- The workspace row lock that serialises the rule count passes the lock policy and refuses every real update.
CALL app.grant_purposes('workspaces', 'SELECT', ARRAY['recurrence_save', 'recurrence_pause', 'recurrence_resume']);
CALL app.grant_purposes('workspaces', 'UPDATE', ARRAY['recurrence_save']);

SET ROLE shoutory_definer;

-- An occurrence is plain while its post is scheduled and not deleted, has the one version expansion wrote, and each of its
-- variants is scheduled, was never written after it was created, has no operation and is due after `cutoff`. The one
-- place this is decided: the replace and pause use it under their locks, and the list counts with it without any.
CREATE FUNCTION app.recurrence_plain(workspace_id uuid, post_id uuid, cutoff timestamptz)
RETURNS boolean
LANGUAGE sql STABLE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT EXISTS (SELECT 1 FROM app.posts AS p
      WHERE p.workspace_id = recurrence_plain.workspace_id AND p.id = recurrence_plain.post_id
        AND p.status = 'scheduled' AND p.deleted_at IS NULL)
    AND (SELECT count(*) FROM app.post_versions AS f
      WHERE f.workspace_id = recurrence_plain.workspace_id AND f.post_id = recurrence_plain.post_id) = 1
    AND EXISTS (SELECT 1 FROM app.post_variants AS v
      WHERE v.workspace_id = recurrence_plain.workspace_id AND v.post_id = recurrence_plain.post_id)
    AND NOT EXISTS (SELECT 1 FROM app.post_variants AS v
      WHERE v.workspace_id = recurrence_plain.workspace_id AND v.post_id = recurrence_plain.post_id
        AND NOT (v.schedule_state = 'scheduled' AND v.updated_at = v.created_at
          AND coalesce(v.due_at > recurrence_plain.cutoff, false)
          AND NOT EXISTS (SELECT 1 FROM app.operations AS o
            WHERE o.workspace_id = v.workspace_id AND o.variant_id = v.id)))
$$;

-- Removes the occurrences of a rule that nothing has touched, and no others. Not an entry point: the caller holds the rule
-- row and its purpose gives the grants. A post is taken only when no other transaction holds it or any of its variants
-- (admission holds a variant while it claims it), and what is kept is judged after the locks, so a move that committed
-- meanwhile is seen.
CREATE FUNCTION app.recurrence_clear(workspace_id uuid, rule_id uuid, margin_seconds integer)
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
BEGIN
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

-- Why a post cannot be a template, or NULL when it can: it must be a draft none of whose variants is scheduled or further
-- along, and it must have at least one variant.
CREATE FUNCTION app.recurrence_template_problem(workspace_id uuid, post_id uuid)
RETURNS text
LANGUAGE sql STABLE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT CASE
    WHEN NOT EXISTS (SELECT 1 FROM app.posts AS p
      WHERE p.workspace_id = recurrence_template_problem.workspace_id AND p.id = recurrence_template_problem.post_id
        AND p.status = 'draft' AND p.deleted_at IS NULL)
      OR EXISTS (SELECT 1 FROM app.post_variants AS v
        WHERE v.workspace_id = recurrence_template_problem.workspace_id
          AND v.post_id = recurrence_template_problem.post_id AND v.schedule_state <> 'draft') THEN 'not_a_draft'
    WHEN NOT EXISTS (SELECT 1 FROM app.post_variants AS v
      WHERE v.workspace_id = recurrence_template_problem.workspace_id
        AND v.post_id = recurrence_template_problem.post_id) THEN 'template_has_no_variant'
  END
$$;

-- Writes a rule. A new rule has no id and no expected version; a saved one names the version it was read at, and a stale
-- one is refused. An edit starts expansion again from now and removes the occurrences nothing has touched.
CREATE FUNCTION app.recurrence_save(
  workspace_id uuid, target_rule uuid, template_post uuid, name text, rule text, local_time text, tz text,
  starts_on date, expected_version integer, margin_seconds integer)
RETURNS TABLE (rule_id uuid, version integer, replaced integer)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  saved uuid;
  newer integer;
  stored integer;
  template uuid := recurrence_save.template_post;
  problem text;
  removed integer := 0;
BEGIN
  PERFORM set_config('app.job_purpose', 'recurrence_save', true);
  PERFORM app.media_caller(recurrence_save.workspace_id, 3, false);
  IF char_length(btrim(coalesce(recurrence_save.name, ''))) NOT BETWEEN 1 AND 80
      OR char_length(coalesce(recurrence_save.rule, '')) NOT BETWEEN 1 AND 200
      OR coalesce(recurrence_save.local_time, '') !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
      OR char_length(coalesce(recurrence_save.tz, '')) NOT BETWEEN 1 AND 64
      OR recurrence_save.starts_on IS NULL
      OR recurrence_save.margin_seconds IS NULL OR recurrence_save.margin_seconds < 0 THEN
    RAISE EXCEPTION 'recurrence: the name, rule, time, zone, start or margin is out of bounds' USING ERRCODE = '22023';
  END IF;
  IF recurrence_save.target_rule IS NULL THEN
    IF recurrence_save.expected_version IS NOT NULL OR template IS NULL THEN
      RAISE EXCEPTION 'recurrence: a new rule has a template and no version' USING ERRCODE = '22023';
    END IF;
    problem := app.recurrence_template_problem(recurrence_save.workspace_id, template);
    IF problem = 'template_has_no_variant' THEN
      RAISE EXCEPTION 'recurrence: template_has_no_variant' USING ERRCODE = 'SH422';
    ELSIF problem IS NOT NULL THEN
      RAISE EXCEPTION 'recurrence: the template is not a draft' USING ERRCODE = '22023';
    END IF;
    PERFORM 1 FROM app.workspaces AS w WHERE w.id = recurrence_save.workspace_id FOR NO KEY UPDATE;
    IF (SELECT count(*) FROM app.recurrence_rules AS r WHERE r.workspace_id = recurrence_save.workspace_id) >= 50 THEN
      RAISE EXCEPTION 'recurrence: at most 50 rules per workspace' USING ERRCODE = '53400';
    END IF;
    BEGIN
      INSERT INTO app.recurrence_rules (workspace_id, template_post_id, name, rule, local_time, tz, starts_on, created_by)
        VALUES (recurrence_save.workspace_id, template, btrim(recurrence_save.name), recurrence_save.rule,
          recurrence_save.local_time::time, recurrence_save.tz, recurrence_save.starts_on, app.principal_id())
        RETURNING recurrence_rules.id, recurrence_rules.version INTO saved, newer;
    EXCEPTION WHEN unique_violation THEN
      RAISE EXCEPTION 'recurrence: recurrence_exists' USING ERRCODE = 'SH409';
    END;
  ELSE
    SELECT r.version, coalesce(template, r.template_post_id) INTO stored, template FROM app.recurrence_rules AS r
      WHERE r.workspace_id = recurrence_save.workspace_id AND r.id = recurrence_save.target_rule FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'recurrence: refused' USING ERRCODE = '42501';
    END IF;
    IF stored IS DISTINCT FROM recurrence_save.expected_version THEN
      RAISE EXCEPTION 'recurrence: version_changed' USING ERRCODE = 'SH409';
    END IF;
    problem := app.recurrence_template_problem(recurrence_save.workspace_id, template);
    IF problem = 'template_has_no_variant' THEN
      RAISE EXCEPTION 'recurrence: template_has_no_variant' USING ERRCODE = 'SH422';
    ELSIF problem IS NOT NULL THEN
      RAISE EXCEPTION 'recurrence: the template is not a draft' USING ERRCODE = '22023';
    END IF;
    removed := app.recurrence_clear(recurrence_save.workspace_id, recurrence_save.target_rule,
      recurrence_save.margin_seconds);
    BEGIN
      UPDATE app.recurrence_rules AS r SET template_post_id = template, name = btrim(recurrence_save.name),
          rule = recurrence_save.rule, local_time = recurrence_save.local_time::time, tz = recurrence_save.tz,
          starts_on = recurrence_save.starts_on, last_expanded_local = NULL, version = r.version + 1,
          updated_at = clock_timestamp()
        WHERE r.workspace_id = recurrence_save.workspace_id AND r.id = recurrence_save.target_rule
        RETURNING r.id, r.version INTO saved, newer;
    EXCEPTION WHEN unique_violation THEN
      RAISE EXCEPTION 'recurrence: recurrence_exists' USING ERRCODE = 'SH409';
    END;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN QUERY SELECT saved, newer, removed;
END
$$;

-- Stops a rule and removes what an edit would. Answers how many occurrences it removed.
CREATE FUNCTION app.recurrence_pause(workspace_id uuid, rule_id uuid, margin_seconds integer)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  removed integer;
  was_active boolean;
  was_reason text;
BEGIN
  PERFORM set_config('app.job_purpose', 'recurrence_pause', true);
  PERFORM app.media_caller(recurrence_pause.workspace_id, 3, false);
  IF recurrence_pause.margin_seconds IS NULL OR recurrence_pause.margin_seconds < 0 THEN
    RAISE EXCEPTION 'recurrence: the margin is out of bounds' USING ERRCODE = '22023';
  END IF;
  SELECT r.active, r.pause_reason INTO was_active, was_reason FROM app.recurrence_rules AS r
    WHERE r.workspace_id = recurrence_pause.workspace_id AND r.id = recurrence_pause.rule_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'recurrence: refused' USING ERRCODE = '42501';
  END IF;
  -- A request that repeats a pause the member already made changes nothing.
  IF NOT was_active AND was_reason = 'user' THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN 0;
  END IF;
  removed := app.recurrence_clear(recurrence_pause.workspace_id, recurrence_pause.rule_id,
    recurrence_pause.margin_seconds);
  UPDATE app.recurrence_rules AS r SET active = false, pause_reason = 'user', version = r.version + 1,
      updated_at = clock_timestamp()
    WHERE r.workspace_id = recurrence_pause.workspace_id AND r.id = recurrence_pause.rule_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN removed;
END
$$;

-- Starts a rule again from now: the cursor is cleared, so no occurrence missed while it was off is created. A rule that
-- still cannot expand pauses itself again at the next run with its reason.
CREATE FUNCTION app.recurrence_resume(workspace_id uuid, rule_id uuid)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'recurrence_resume', true);
  PERFORM app.media_caller(recurrence_resume.workspace_id, 3, false);
  PERFORM 1 FROM app.recurrence_rules AS r
    WHERE r.workspace_id = recurrence_resume.workspace_id AND r.id = recurrence_resume.rule_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'recurrence: refused' USING ERRCODE = '42501';
  END IF;
  UPDATE app.recurrence_rules AS r SET active = true, pause_reason = NULL, last_expanded_local = NULL,
      version = r.version + 1, updated_at = clock_timestamp()
    WHERE r.workspace_id = recurrence_resume.workspace_id AND r.id = recurrence_resume.rule_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- One page of the active rules in the order of their id, with the providers of the template's channels, which the caller
-- needs to compute the dispatch margin.
CREATE FUNCTION app.recurrence_rules_page(p_after uuid, p_limit integer)
RETURNS TABLE (id uuid, workspace_id uuid, template_post_id uuid, rule text, local_time text, tz text, starts_on date,
  version integer, last_expanded_local timestamp, provider_ids text[])
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' THEN
    RAISE EXCEPTION 'recurrence: refused' USING ERRCODE = '42501';
  END IF;
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'recurrence_rules_page: the limit is 1 to 500' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'recurrence_rules_page', true);
  RETURN QUERY
    SELECT r.id, r.workspace_id, r.template_post_id, r.rule, to_char(r.local_time, 'HH24:MI'), r.tz, r.starts_on,
        r.version, r.last_expanded_local,
        coalesce((SELECT array_agg(DISTINCT c.provider_id ORDER BY c.provider_id) FROM app.post_variants AS v
          JOIN app.channels AS c ON c.workspace_id = v.workspace_id AND c.id = v.channel_id
          WHERE v.workspace_id = r.workspace_id AND v.post_id = r.template_post_id), '{}')
      FROM app.recurrence_rules AS r
      JOIN app.workspaces AS w ON w.id = r.workspace_id
      WHERE r.active AND w.archived_at IS NULL AND (p_after IS NULL OR r.id > p_after)
      ORDER BY r.id LIMIT p_limit;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- Creates the occurrences the caller computed from a read of the rule, and writes nothing when the rule is no longer what
-- that read saw: the version, the active flag and the cursor must all match. An occurrence due inside the margin is
-- skipped, and the cursor moves past it. A rule that cannot expand pauses itself with its reason and writes nothing
-- else. `p_rule_invalid` is the caller saying the stored rule text could not be read; the list is then ignored, and
-- without the flag a list must be an array.
CREATE FUNCTION app.recurrence_expand_apply(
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
        made := made + 1;
      END LOOP;
    EXCEPTION WHEN SQLSTATE 'SH422' THEN
      GET STACKED DIAGNOSTICS failure = MESSAGE_TEXT;
      IF failure IS DISTINCT FROM 'post: media_unavailable' THEN
        RAISE;
      END IF;
      reason := 'template_unavailable';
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

REVOKE ALL ON FUNCTION app.recurrence_plain(uuid, uuid, timestamptz), app.recurrence_clear(uuid, uuid, integer),
  app.recurrence_template_problem(uuid, uuid),
  app.recurrence_save(uuid, uuid, uuid, text, text, text, text, date, integer, integer),
  app.recurrence_pause(uuid, uuid, integer), app.recurrence_resume(uuid, uuid),
  app.recurrence_rules_page(uuid, integer),
  app.recurrence_expand_apply(uuid, uuid, integer, timestamp, timestamp, integer, jsonb, boolean) FROM PUBLIC;
-- The list counts the replaceable occurrences with the same test, under the caller's own row security.
GRANT EXECUTE ON FUNCTION app.recurrence_plain(uuid, uuid, timestamptz) TO shoutory_app;
GRANT EXECUTE ON FUNCTION app.recurrence_save(uuid, uuid, uuid, text, text, text, text, date, integer, integer),
  app.recurrence_pause(uuid, uuid, integer), app.recurrence_resume(uuid, uuid) TO shoutory_app;
GRANT EXECUTE ON FUNCTION app.recurrence_rules_page(uuid, integer),
  app.recurrence_expand_apply(uuid, uuid, integer, timestamp, timestamp, integer, jsonb, boolean)
  TO shoutory_worker;
RESET ROLE;
