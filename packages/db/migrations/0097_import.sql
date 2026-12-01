-- A bulk import of posts from a CSV file. The file itself is never stored: the upload keeps its SHA-256 and its rows. A job moves staged -> validated -> importing -> done, or is cancelled (deleted) before the first commit. Every
-- write goes through the four definers below; no runtime role holds a write privilege on either table.

CREATE TABLE app.import_jobs (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  created_by uuid NOT NULL,
  file_name text NOT NULL CHECK (char_length(file_name) BETWEEN 1 AND 200),
  file_sha256 bytea NOT NULL CHECK (octet_length(file_sha256) = 32),
  state text NOT NULL DEFAULT 'staged' CHECK (state IN ('staged', 'validated', 'importing', 'done')),
  total_rows integer NOT NULL DEFAULT 0 CHECK (total_rows BETWEEN 0 AND 200),
  valid_rows integer NOT NULL DEFAULT 0 CHECK (valid_rows BETWEEN 0 AND 200),
  invalid_rows integer NOT NULL DEFAULT 0 CHECK (invalid_rows BETWEEN 0 AND 200),
  imported_rows integer NOT NULL DEFAULT 0 CHECK (imported_rows BETWEEN 0 AND 200),
  failed_rows integer NOT NULL DEFAULT 0 CHECK (failed_rows BETWEEN 0 AND 200),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT import_jobs_workspace_id_key UNIQUE (workspace_id, id),
  CONSTRAINT import_jobs_file_key UNIQUE (workspace_id, file_sha256)
);
-- shoutory:accepted-lock new empty table in this file
CREATE INDEX import_jobs_updated_idx ON app.import_jobs (updated_at);
SELECT app.apply_rls_template('app.import_jobs'::regclass, 'W');

-- The post of a row is cleared, not the row, when the post is deleted: only post_id is set to NULL, so the key keeps its
-- workspace.
CREATE TABLE app.import_rows (
  workspace_id uuid NOT NULL,
  job_id uuid NOT NULL,
  row_no integer NOT NULL CHECK (row_no BETWEEN 1 AND 200),
  raw jsonb NOT NULL CHECK (octet_length(raw::text) <= 65536),
  errors jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(errors) = 'array'),
  post_id uuid,
  commit_error text CHECK (char_length(commit_error) <= 64),
  PRIMARY KEY (workspace_id, job_id, row_no),
  FOREIGN KEY (workspace_id, job_id) REFERENCES app.import_jobs (workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, post_id) REFERENCES app.posts (workspace_id, id) ON DELETE SET NULL (post_id)
);
-- shoutory:accepted-lock new empty table in this file
SELECT app.apply_rls_template('app.import_rows'::regclass, 'W');

-- The origin of a post made by an import. The constraint is added unvalidated and validated in the next file.
ALTER TABLE app.posts DROP CONSTRAINT posts_origin_check;
ALTER TABLE app.posts ADD CONSTRAINT posts_origin_check CHECK (origin IN ('ui', 'recurrence', 'csv')) NOT VALID;

-- A job and its rows are kept 30 days from the last update, whatever state they are in.
CREATE POLICY retention_seed_insert ON app.retention_classes FOR INSERT TO shoutory_owner WITH CHECK (true);
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, partition_unit) VALUES
  ('app.import_jobs', 'app.import_jobs', 'window', 'updated_at', interval '30 days', NULL);
DROP POLICY retention_seed_insert ON app.retention_classes;

GRANT SELECT ON app.import_jobs, app.import_rows TO shoutory_app;
GRANT SELECT, INSERT, DELETE ON app.import_jobs TO shoutory_definer;
GRANT UPDATE (state, total_rows, valid_rows, invalid_rows, imported_rows, failed_rows, updated_at)
  ON app.import_jobs TO shoutory_definer;
GRANT SELECT, INSERT ON app.import_rows TO shoutory_definer;
GRANT UPDATE (errors, post_id, commit_error) ON app.import_rows TO shoutory_definer;
GRANT UPDATE (origin) ON app.posts TO shoutory_definer;

-- The principal check reads the tenancy tables under the purpose of the definer that calls it.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['workspaces', 'workspace_members', 'organization_members', 'roles'] LOOP
    CALL app.grant_purposes(t, 'SELECT', ARRAY['import_stage', 'import_rows_set', 'commit_import', 'import_cancel']);
  END LOOP;
END
$$;
-- The workspace row lock that serialises the cap of open jobs passes the lock policy and refuses every real update.
CALL app.grant_purposes('workspaces', 'UPDATE', ARRAY['import_stage']);
CALL app.grant_purposes('import_jobs', 'SELECT', ARRAY['import_stage', 'import_rows_set', 'commit_import',
  'import_cancel', 'purge_expired']);
CALL app.grant_purposes('import_jobs', 'INSERT', ARRAY['import_stage']);
-- Holding the job row `FOR UPDATE` is read by the policy as an update.
CALL app.grant_purposes('import_jobs', 'UPDATE', ARRAY['import_rows_set', 'commit_import', 'import_cancel']);
CALL app.grant_purposes('import_jobs', 'DELETE', ARRAY['import_cancel', 'purge_expired']);
CALL app.grant_purposes('import_rows', 'SELECT', ARRAY['import_rows_set', 'commit_import']);
CALL app.grant_purposes('import_rows', 'INSERT', ARRAY['import_stage']);
CALL app.grant_purposes('import_rows', 'UPDATE', ARRAY['import_rows_set', 'commit_import']);
CALL app.grant_purposes('posts', 'SELECT', ARRAY['commit_import']);
CALL app.grant_purposes('posts', 'UPDATE', ARRAY['commit_import']);
CALL app.grant_purposes('post_variants', 'SELECT', ARRAY['commit_import']);

SET ROLE shoutory_definer;

-- Keeps a job and its rows. At most ten jobs of a workspace are open at once, a job counting while it is unfinished and
-- was touched in the last day (the workspace row is held, so two uploads cannot both pass the count); a file already
-- uploaded to the workspace is refused.
CREATE FUNCTION app.import_stage(
  workspace_id uuid, file_name text, file_sha256 bytea, raw_rows jsonb)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  staged uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'import_stage', true);
  PERFORM app.media_caller(import_stage.workspace_id, 3, false);
  IF char_length(coalesce(import_stage.file_name, '')) NOT BETWEEN 1 AND 200
      OR octet_length(import_stage.file_sha256) IS DISTINCT FROM 32
      OR jsonb_typeof(import_stage.raw_rows) IS DISTINCT FROM 'array'
      OR jsonb_array_length(import_stage.raw_rows) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'import: the file is out of bounds' USING ERRCODE = '22023';
  END IF;
  PERFORM 1 FROM app.workspaces AS w WHERE w.id = import_stage.workspace_id FOR NO KEY UPDATE;
  IF (SELECT count(*) FROM app.import_jobs AS j
      WHERE j.workspace_id = import_stage.workspace_id AND j.state <> 'done'
        AND j.updated_at > clock_timestamp() - interval '24 hours') >= 10 THEN
    RAISE EXCEPTION 'import: open_job_cap' USING ERRCODE = 'SH429';
  END IF;
  BEGIN
    INSERT INTO app.import_jobs (workspace_id, created_by, file_name, file_sha256, total_rows)
      VALUES (import_stage.workspace_id, app.principal_id(), import_stage.file_name, import_stage.file_sha256,
        jsonb_array_length(import_stage.raw_rows))
      RETURNING id INTO staged;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'import: duplicate_file' USING ERRCODE = 'SH409';
  END;
  INSERT INTO app.import_rows (workspace_id, job_id, row_no, raw)
    SELECT import_stage.workspace_id, staged, (x ->> 'row_no')::integer, x -> 'raw'
    FROM jsonb_array_elements(import_stage.raw_rows) AS x;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN staged;
END
$$;

-- Records what validation found for every row of the job, in one call, and answers how many rows are valid.
CREATE FUNCTION app.import_rows_set(workspace_id uuid, job_id uuid, results jsonb)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  held text;
  total integer;
  touched integer;
  good integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'import_rows_set', true);
  PERFORM app.media_caller(import_rows_set.workspace_id, 3, false);
  SELECT j.state, j.total_rows INTO held, total FROM app.import_jobs AS j
    WHERE j.workspace_id = import_rows_set.workspace_id AND j.id = import_rows_set.job_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'import: refused' USING ERRCODE = '42501';
  END IF;
  IF held NOT IN ('staged', 'validated') THEN
    RAISE EXCEPTION 'import: wrong_state' USING ERRCODE = 'SH409';
  END IF;
  IF jsonb_typeof(import_rows_set.results) IS DISTINCT FROM 'array'
      OR jsonb_array_length(import_rows_set.results) <> total THEN
    RAISE EXCEPTION 'import: the results are out of bounds' USING ERRCODE = '22023';
  END IF;
  UPDATE app.import_rows AS r SET errors = coalesce(x -> 'errors', '[]'::jsonb)
    FROM jsonb_array_elements(import_rows_set.results) AS x
    WHERE r.workspace_id = import_rows_set.workspace_id AND r.job_id = import_rows_set.job_id
      AND r.row_no = (x ->> 'row_no')::integer;
  GET DIAGNOSTICS touched = ROW_COUNT;
  IF touched <> total THEN
    RAISE EXCEPTION 'import: the results are out of bounds' USING ERRCODE = '22023';
  END IF;
  SELECT count(*) INTO good FROM app.import_rows AS r
    WHERE r.workspace_id = import_rows_set.workspace_id AND r.job_id = import_rows_set.job_id
      AND r.errors = '[]'::jsonb;
  UPDATE app.import_jobs AS j SET state = 'validated', valid_rows = good, invalid_rows = total - good,
      updated_at = clock_timestamp()
    WHERE j.workspace_id = import_rows_set.workspace_id AND j.id = import_rows_set.job_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN good;
END
$$;

-- Makes the posts of up to 50 valid rows. A row that already has its post, or already failed, is skipped, so a repeated
-- or resumed commit makes each post once. Each row runs in its own subtransaction: the refusals a row can meet leave
-- the row marked and the others go on; any other error rolls the whole batch back. A row that carries an `error` is one
-- the caller found invalid just now (a channel disconnected, a time gone by): it is marked and no post is made.
-- The job row is held first.
CREATE FUNCTION app.commit_import(workspace_id uuid, job_id uuid, rows jsonb)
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
      PERFORM app.post_schedule(commit_import.workspace_id, made.post_id, NULL::uuid[],
        (slot ->> 'local_due')::timestamp, slot ->> 'due_tz', (slot ->> 'due_at')::timestamptz, false,
        made.version_id, slot ->> 'fold');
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

-- Deletes a job that no commit has touched, with its rows; the same file can then be uploaded again.
CREATE FUNCTION app.import_cancel(workspace_id uuid, job_id uuid)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  held text;
BEGIN
  PERFORM set_config('app.job_purpose', 'import_cancel', true);
  PERFORM app.media_caller(import_cancel.workspace_id, 3, false);
  SELECT j.state INTO held FROM app.import_jobs AS j
    WHERE j.workspace_id = import_cancel.workspace_id AND j.id = import_cancel.job_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'import: refused' USING ERRCODE = '42501';
  END IF;
  IF held NOT IN ('staged', 'validated') THEN
    RAISE EXCEPTION 'import: wrong_state' USING ERRCODE = 'SH409';
  END IF;
  DELETE FROM app.import_jobs AS j
    WHERE j.workspace_id = import_cancel.workspace_id AND j.id = import_cancel.job_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

REVOKE ALL ON FUNCTION app.import_stage(uuid, text, bytea, jsonb), app.import_rows_set(uuid, uuid, jsonb),
  app.commit_import(uuid, uuid, jsonb), app.import_cancel(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.import_stage(uuid, text, bytea, jsonb), app.import_rows_set(uuid, uuid, jsonb),
  app.commit_import(uuid, uuid, jsonb), app.import_cancel(uuid, uuid) TO shoutory_app;
RESET ROLE;
