-- A bulk import of 500 rows with media links, slot proposals and an editable review. A job moves staged -> fetching ->
-- validated -> committing -> done, or is cancelled before the first commit. A job has no user principal: the worker
-- steps below read the creator from the job row, check the creator's codes again and act as the creator for the
-- calls that make media and posts. The constraints are added unvalidated and validated in the next file.

ALTER TABLE app.import_jobs DROP CONSTRAINT import_jobs_total_rows_check, DROP CONSTRAINT import_jobs_valid_rows_check,
  DROP CONSTRAINT import_jobs_invalid_rows_check, DROP CONSTRAINT import_jobs_imported_rows_check,
  DROP CONSTRAINT import_jobs_failed_rows_check, DROP CONSTRAINT import_jobs_state_check;
ALTER TABLE app.import_jobs
  ADD CONSTRAINT import_jobs_total_rows_check CHECK (total_rows BETWEEN 0 AND 500) NOT VALID,
  ADD CONSTRAINT import_jobs_valid_rows_check CHECK (valid_rows BETWEEN 0 AND 500) NOT VALID,
  ADD CONSTRAINT import_jobs_invalid_rows_check CHECK (invalid_rows BETWEEN 0 AND 500) NOT VALID,
  ADD CONSTRAINT import_jobs_imported_rows_check CHECK (imported_rows BETWEEN 0 AND 500) NOT VALID,
  ADD CONSTRAINT import_jobs_failed_rows_check CHECK (failed_rows BETWEEN 0 AND 500) NOT VALID,
  ADD CONSTRAINT import_jobs_state_check
    CHECK (state IN ('staged', 'fetching', 'validated', 'committing', 'done')) NOT VALID;

-- The mode is stored by the first commit request; the deadline is two hours from the validate request; the flag keeps
-- the validate event to one per job.
ALTER TABLE app.import_jobs ADD COLUMN mode text;
ALTER TABLE app.import_jobs ADD COLUMN fetch_until timestamptz;
ALTER TABLE app.import_jobs ADD COLUMN validate_queued boolean NOT NULL DEFAULT false;
ALTER TABLE app.import_jobs ADD CONSTRAINT import_jobs_mode_check CHECK (mode IN ('schedule', 'drafts')) NOT VALID;

ALTER TABLE app.import_rows DROP CONSTRAINT import_rows_row_no_check;
ALTER TABLE app.import_rows ADD CONSTRAINT import_rows_row_no_check CHECK (row_no BETWEEN 1 AND 500) NOT VALID;
-- `version` guards the review edit; `media` holds the media the row's links became; `fetched` is set when the row's fetch
-- step ended; the slot is the proposal made at validation.
ALTER TABLE app.import_rows ADD COLUMN version integer NOT NULL DEFAULT 1;
ALTER TABLE app.import_rows ADD COLUMN media uuid[] NOT NULL DEFAULT '{}';
ALTER TABLE app.import_rows ADD COLUMN fetched boolean NOT NULL DEFAULT false;
ALTER TABLE app.import_rows ADD COLUMN slot_queue uuid;
ALTER TABLE app.import_rows ADD COLUMN slot_at timestamptz;
ALTER TABLE app.import_rows ADD COLUMN slot_reason text;
ALTER TABLE app.import_rows ADD CONSTRAINT import_rows_slot_reason_check CHECK (slot_reason IS NULL OR (slot_queue IS NULL
  AND slot_reason IN ('set_a_schedule_or_write_the_date', 'queue_choice_required', 'no_free_slot'))) NOT VALID;
ALTER TABLE app.import_rows ADD CONSTRAINT import_rows_media_check CHECK (cardinality(media) <= 40) NOT VALID;
ALTER TABLE app.import_rows ADD CONSTRAINT import_rows_slot_check CHECK ((slot_queue IS NULL) = (slot_at IS NULL)) NOT VALID;

-- The closed list of reasons a row can carry; the code holds the same list and a contract test compares the two.
ALTER TABLE app.import_rows ADD CONSTRAINT import_rows_commit_error_reason_check CHECK (commit_error = ANY (ARRAY[
  'channels_required', 'unknown_channel', 'channel_not_connected', 'duplicate_channel', 'bad_date', 'bad_time',
  'bad_zone', 'invalid_zone', 'bad_fold', 'text_has_nul', 'unknown_media', 'media_unavailable', 'mixed_media',
  'unknown_label', 'too_many_labels', 'unknown_campaign', 'campaign_archived', 'in_the_past', 'local_time_nonexistent',
  'local_time_ambiguous', 'text_too_long', 'text_empty', 'post_type_unsupported', 'media_too_many',
  'provider_unavailable', 'capability_missing', 'not_importable', 'text_or_media_required', 'too_many_media_urls',
  'set_a_schedule_or_write_the_date', 'no_eligible_approver', 'settings_undeclared', 'settings_type',
  'library_edit_required', 'posts_edit_required', 'address_not_allowed', 'too_large', 'unsupported_type',
  'fetch_failed', 'storage_full', 'pending_uploads_full', 'budget_exceeded', 'fetch_timeout', 'media_fetch_failed',
  'no_free_slot', 'queue_choice_required', 'fetching_off'])) NOT VALID;
ALTER TABLE app.import_rows ADD CONSTRAINT import_rows_errors_reason_check CHECK (
  jsonb_path_query_array(errors, '$[*].reason') <@ to_jsonb(ARRAY[
  'channels_required', 'unknown_channel', 'channel_not_connected', 'duplicate_channel', 'bad_date', 'bad_time',
  'bad_zone', 'invalid_zone', 'bad_fold', 'text_has_nul', 'unknown_media', 'media_unavailable', 'mixed_media',
  'unknown_label', 'too_many_labels', 'unknown_campaign', 'campaign_archived', 'in_the_past', 'local_time_nonexistent',
  'local_time_ambiguous', 'text_too_long', 'text_empty', 'post_type_unsupported', 'media_too_many',
  'provider_unavailable', 'capability_missing', 'not_importable', 'text_or_media_required', 'too_many_media_urls',
  'set_a_schedule_or_write_the_date', 'no_eligible_approver', 'settings_undeclared', 'settings_type',
  'library_edit_required', 'posts_edit_required', 'address_not_allowed', 'too_large', 'unsupported_type',
  'fetch_failed', 'storage_full', 'pending_uploads_full', 'budget_exceeded', 'fetch_timeout', 'media_fetch_failed',
  'no_free_slot', 'queue_choice_required', 'fetching_off'])) NOT VALID;

-- One row per link of a job: a redelivered fetch event, or the same link in two rows, finds the medium it made.
CREATE TABLE app.import_media (
  workspace_id uuid NOT NULL,
  job_id uuid NOT NULL,
  url_sha256 bytea NOT NULL CHECK (octet_length(url_sha256) = 32),
  media_id uuid NOT NULL,
  live_id uuid,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (workspace_id, job_id, url_sha256),
  FOREIGN KEY (workspace_id, job_id) REFERENCES app.import_jobs (workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, media_id) REFERENCES app.media_assets (workspace_id, id) ON DELETE CASCADE
);
-- shoutory:accepted-lock new empty table in this file
CREATE INDEX import_media_media_idx ON app.import_media (workspace_id, media_id);
SELECT app.apply_rls_template('app.import_media'::regclass, 'W');

GRANT SELECT ON app.import_media TO shoutory_app;
GRANT SELECT, INSERT ON app.import_media TO shoutory_definer;
GRANT UPDATE (live_id) ON app.import_media TO shoutory_definer;
GRANT UPDATE (mode, fetch_until, validate_queued) ON app.import_jobs TO shoutory_definer;
GRANT UPDATE (raw, version, media, fetched, slot_queue, slot_at, slot_reason) ON app.import_rows TO shoutory_definer;
GRANT SELECT ON app.queues, app.queue_channels, app.queue_slot_claims, app.media_assets TO shoutory_definer;
GRANT INSERT ON app.queue_slot_claims TO shoutory_definer;

-- The workspace catalog: the new table is purged with its job and the export names the new job column it may show.
CREATE POLICY tenant_data_catalog_seed ON app.tenant_data_catalog FOR ALL TO shoutory_owner
  USING (true) WITH CHECK (true);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank)
  VALUES ('import_media', 'workspace', false, true, NULL, NULL, 0);
UPDATE app.tenant_data_catalog SET export_columns = export_columns || ARRAY['mode']::text[]
  WHERE table_name = 'import_jobs';
DROP POLICY tenant_data_catalog_seed ON app.tenant_data_catalog;
GRANT SELECT, DELETE ON app.import_media TO shoutory_definer;
CALL app.grant_purposes('import_media', 'SELECT', ARRAY['purge_rows', 'import_media_register', 'import_media_mark',
  'import_fetch_attach', 'import_cancel']);
CALL app.grant_purposes('import_media', 'DELETE', ARRAY['purge_rows']);
CALL app.grant_purposes('import_media', 'INSERT', ARRAY['import_media_register']);
CALL app.grant_purposes('import_media', 'UPDATE', ARRAY['import_fetch_attach']);

-- The principal check reads the tenancy tables under the purpose of the definer that calls it.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['workspaces', 'workspace_members', 'organization_members', 'roles'] LOOP
    CALL app.grant_purposes(t, 'SELECT', ARRAY['import_media_register', 'import_fetch_begin',
      'import_validate_request', 'import_commit_request', 'import_row_edit']);
  END LOOP;
END
$$;
CALL app.grant_purposes('workspaces', 'UPDATE', ARRAY['import_media_register']);

CALL app.grant_purposes('import_jobs', 'SELECT', ARRAY['import_media_register', 'import_media_mark',
  'import_fetch_begin', 'import_fetch_attach', 'import_fetch_finish', 'import_validate_request',
  'import_commit_request', 'import_row_edit', 'import_rows_read', 'import_job_read', 'import_sweep']);
CALL app.grant_purposes('import_jobs', 'UPDATE', ARRAY['import_media_register', 'import_fetch_attach',
  'import_fetch_finish', 'import_validate_request', 'import_commit_request', 'import_row_edit', 'import_sweep']);
CALL app.grant_purposes('import_rows', 'SELECT', ARRAY['import_fetch_begin', 'import_fetch_attach',
  'import_fetch_finish', 'import_validate_request', 'import_row_edit', 'import_rows_read', 'import_sweep']);
CALL app.grant_purposes('import_rows', 'UPDATE', ARRAY['import_fetch_begin', 'import_fetch_attach',
  'import_fetch_finish', 'import_validate_request', 'import_row_edit', 'import_sweep']);
CALL app.grant_purposes('media_assets', 'SELECT', ARRAY['import_row_edit']);
CALL app.grant_purposes('queues', 'SELECT', ARRAY['commit_import']);
CALL app.grant_purposes('queues', 'UPDATE', ARRAY['commit_import']);
CALL app.grant_purposes('queue_channels', 'SELECT', ARRAY['commit_import']);
CALL app.grant_purposes('queue_slot_claims', 'SELECT', ARRAY['commit_import']);
CALL app.grant_purposes('queue_slot_claims', 'INSERT', ARRAY['commit_import']);
CALL app.grant_purposes('import_media', 'SELECT', ARRAY['commit_import']);

CALL app.grant_purposes('media_assets', 'SELECT', ARRAY['import_media_register', 'import_media_mark']);
CALL app.grant_purposes('media_assets', 'INSERT', ARRAY['import_media_register']);
CALL app.grant_purposes('media_assets', 'UPDATE', ARRAY['import_media_mark']);
CALL app.grant_purposes('media_uploads', 'SELECT', ARRAY['import_media_register', 'import_media_mark']);
CALL app.grant_purposes('media_uploads', 'INSERT', ARRAY['import_media_register']);
CALL app.grant_purposes('media_uploads', 'UPDATE', ARRAY['import_media_mark']);
CALL app.grant_purposes('media_derivatives', 'SELECT', ARRAY['import_media_register']);

CALL app.grant_purposes('posts', 'INSERT', ARRAY['commit_import']);
CALL app.grant_purposes('post_versions', 'SELECT', ARRAY['commit_import']);
CALL app.grant_purposes('post_versions', 'INSERT', ARRAY['commit_import']);
CALL app.grant_purposes('post_variants', 'INSERT', ARRAY['commit_import']);
CALL app.grant_purposes('post_variants', 'UPDATE', ARRAY['commit_import']);
CALL app.grant_purposes('post_variants', 'DELETE', ARRAY['commit_import']);
CALL app.grant_purposes('post_media', 'SELECT', ARRAY['commit_import']);
CALL app.grant_purposes('post_media', 'INSERT', ARRAY['commit_import']);
CALL app.grant_purposes('post_media', 'DELETE', ARRAY['commit_import']);
CALL app.grant_purposes('labels', 'SELECT', ARRAY['commit_import']);
CALL app.grant_purposes('labels', 'UPDATE', ARRAY['commit_import']);
CALL app.grant_purposes('post_labels', 'INSERT', ARRAY['commit_import']);
CALL app.grant_purposes('campaigns', 'SELECT', ARRAY['commit_import']);
CALL app.grant_purposes('campaigns', 'UPDATE', ARRAY['commit_import']);

-- The validate and commit steps of a job read what a person's own check reads, so the worker may read these columns of the
-- tables the check looks at. Row security still limits every read to the workspaces of the job's context, and no column
-- named here is a secret or a person's content.
GRANT SELECT (id, default_tz) ON app.workspaces TO shoutory_worker;
GRANT SELECT (id, workspace_id, name) ON app.labels TO shoutory_worker;
GRANT SELECT (id, workspace_id, name, archived_at) ON app.campaigns TO shoutory_worker;
GRANT SELECT (id, workspace_id, name, tz, paused_at, version, created_at) ON app.queues TO shoutory_worker;
GRANT SELECT (workspace_id, queue_id, weekday, local_time) ON app.queue_slots TO shoutory_worker;
GRANT SELECT (workspace_id, queue_id, channel_id) ON app.queue_channels TO shoutory_worker;
GRANT SELECT (workspace_id, queue_id, slot_at) ON app.queue_slot_claims TO shoutory_worker;
GRANT SELECT (id, workspace_id, state, sha256, mime, width, height, duration_ms) ON app.media_assets TO shoutory_worker;
GRANT SELECT (workspace_id, media_id, profile, state, byte_size) ON app.media_derivatives TO shoutory_worker;

SET ROLE shoutory_definer;

-- The sweep reads the outbox for a live commit event of a job and queues the validate event of a job past its deadline.
CREATE POLICY import_sweep_select ON app.outbox FOR SELECT TO shoutory_definer
  USING ((SELECT app.job_purpose()) = 'import_sweep');
CREATE POLICY import_sweep_insert ON app.outbox FOR INSERT TO shoutory_definer
  WITH CHECK ((SELECT app.job_purpose()) = 'import_sweep');
-- Each step that queues an event of a job names its own purpose.
CREATE POLICY import_validate_request_insert ON app.outbox FOR INSERT TO shoutory_definer
  WITH CHECK ((SELECT app.job_purpose()) = 'import_validate_request');
CREATE POLICY import_commit_request_insert ON app.outbox FOR INSERT TO shoutory_definer
  WITH CHECK ((SELECT app.job_purpose()) = 'import_commit_request');
CREATE POLICY import_fetch_finish_insert ON app.outbox FOR INSERT TO shoutory_definer
  WITH CHECK ((SELECT app.job_purpose()) = 'import_fetch_finish');
CREATE POLICY import_media_mark_insert ON app.outbox FOR INSERT TO shoutory_definer
  WITH CHECK ((SELECT app.job_purpose()) = 'import_media_mark');

-- A call from a worker step: the context is a job, holds the workspace, and carries the purpose the step runs under.
CREATE FUNCTION app.import_job_caller(workspace_id uuid, purpose text)
RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR app.job_purpose() IS DISTINCT FROM import_job_caller.purpose
      OR NOT (import_job_caller.workspace_id = ANY (app.ws_ids())) THEN
    RAISE EXCEPTION 'import: refused' USING ERRCODE = '42501';
  END IF;
END
$$;

-- Keeps a job and its rows. At most ten jobs of a workspace are open at once, a job counting while it is unfinished and
-- was touched in the last day (the workspace row is held, so two uploads cannot both pass the count); a file already
-- uploaded to the workspace is refused.
CREATE OR REPLACE FUNCTION app.import_stage(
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
      OR jsonb_array_length(import_stage.raw_rows) NOT BETWEEN 1 AND 500 THEN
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

-- Records what validation found for every row of the job, in one call, and answers how many rows are valid. Only the
-- worker's validate step calls it, as the job's fetch purpose; no member does.
CREATE OR REPLACE FUNCTION app.import_rows_set(workspace_id uuid, job_id uuid, results jsonb)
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
  PERFORM app.import_job_caller(import_rows_set.workspace_id, 'import_fetch');
  PERFORM set_config('app.job_purpose', 'import_rows_set', true);
  SELECT j.state, j.total_rows INTO held, total FROM app.import_jobs AS j
    WHERE j.workspace_id = import_rows_set.workspace_id AND j.id = import_rows_set.job_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'import: refused' USING ERRCODE = '42501';
  END IF;
  IF held NOT IN ('staged', 'fetching', 'validated') THEN
    RAISE EXCEPTION 'import: wrong_state' USING ERRCODE = 'SH409';
  END IF;
  IF jsonb_typeof(import_rows_set.results) IS DISTINCT FROM 'array'
      OR jsonb_array_length(import_rows_set.results) <> total THEN
    RAISE EXCEPTION 'import: the results are out of bounds' USING ERRCODE = '22023';
  END IF;
  UPDATE app.import_rows AS r SET errors = coalesce(x -> 'errors', '[]'::jsonb),
      slot_queue = nullif(x ->> 'slot_queue', '')::uuid, slot_at = nullif(x ->> 'slot_at', '')::timestamptz,
      slot_reason = nullif(x ->> 'slot_reason', '')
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

-- The validate request: the job goes to `fetching` and one event is queued for each row with links, or one validate
-- event when no row has any. The rows without links are marked fetched at once.
CREATE FUNCTION app.import_validate_request(workspace_id uuid, job_id uuid)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  held text;
  linked integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'import_validate_request', true);
  PERFORM app.media_caller(import_validate_request.workspace_id, 3, false);
  SELECT j.state INTO held FROM app.import_jobs AS j
    WHERE j.workspace_id = import_validate_request.workspace_id AND j.id = import_validate_request.job_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'import: refused' USING ERRCODE = '42501';
  END IF;
  IF held = 'fetching' THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN 'fetching';
  END IF;
  IF held <> 'staged' THEN
    RAISE EXCEPTION 'import: wrong_state' USING ERRCODE = 'SH409';
  END IF;
  UPDATE app.import_rows AS r SET fetched = coalesce(r.raw ->> 'media_urls', '') = ''
    WHERE r.workspace_id = import_validate_request.workspace_id AND r.job_id = import_validate_request.job_id;
  INSERT INTO app.outbox (workspace_id, type, payload)
    SELECT import_validate_request.workspace_id, 'import.fetch',
      jsonb_build_object('job_id', import_validate_request.job_id, 'row_no', r.row_no)
    FROM app.import_rows AS r
    WHERE r.workspace_id = import_validate_request.workspace_id AND r.job_id = import_validate_request.job_id
      AND NOT r.fetched ORDER BY r.row_no;
  GET DIAGNOSTICS linked = ROW_COUNT;
  IF linked = 0 THEN
    INSERT INTO app.outbox (workspace_id, type, payload)
      VALUES (import_validate_request.workspace_id, 'import.validate',
        jsonb_build_object('job_id', import_validate_request.job_id));
  END IF;
  UPDATE app.import_jobs AS j SET state = 'fetching', fetch_until = clock_timestamp() + interval '2 hours',
      validate_queued = (linked = 0), updated_at = clock_timestamp()
    WHERE j.workspace_id = import_validate_request.workspace_id AND j.id = import_validate_request.job_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN 'fetching';
END
$$;

-- What a fetch step reads: the links of the row, or nothing when there is nothing to fetch. A creator who lost a code
-- gets the row's reason and nothing is fetched.
CREATE FUNCTION app.import_fetch_begin(workspace_id uuid, job_id uuid, row_no integer)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  creator uuid;
  held text;
  cell text;
  found_errors jsonb;
  done boolean;
  lacks text;
BEGIN
  PERFORM app.import_job_caller(import_fetch_begin.workspace_id, 'import_fetch');
  PERFORM set_config('app.job_purpose', 'import_fetch_begin', true);
  SELECT j.created_by, j.state INTO creator, held FROM app.import_jobs AS j
    WHERE j.workspace_id = import_fetch_begin.workspace_id AND j.id = import_fetch_begin.job_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'import: wrong_state' USING ERRCODE = 'SH409';
  END IF;
  SELECT r.raw ->> 'media_urls', r.errors, r.fetched INTO cell, found_errors, done FROM app.import_rows AS r
    WHERE r.workspace_id = import_fetch_begin.workspace_id AND r.job_id = import_fetch_begin.job_id
      AND r.row_no = import_fetch_begin.row_no;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'import: refused' USING ERRCODE = '42501';
  END IF;
  IF held <> 'fetching' OR done OR found_errors <> '[]'::jsonb OR coalesce(cell, '') = '' THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN NULL;
  END IF;
  lacks := CASE
    WHEN NOT app.has_permission(import_fetch_begin.workspace_id, creator, 'posts.edit') THEN 'posts_edit_required'
    WHEN NOT app.has_permission(import_fetch_begin.workspace_id, creator, 'library.edit') THEN 'library_edit_required'
  END;
  IF lacks IS NOT NULL THEN
    UPDATE app.import_rows AS r SET errors = jsonb_build_array(jsonb_build_object('reason', lacks, 'column', 'media_urls'))
      WHERE r.workspace_id = import_fetch_begin.workspace_id AND r.job_id = import_fetch_begin.job_id
        AND r.row_no = import_fetch_begin.row_no;
    cell := NULL;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN cell;
END
$$;

-- Registers the medium a link became, with the creator as its author. The workspace row is held first, then the job
-- row, as every step that takes both does; the marker is written after the medium so that a link seen again finds it.
-- The stored sizes and the pending cap are counted as the library's own register counts them.
CREATE FUNCTION app.import_media_register(
  workspace_id uuid, job_id uuid, row_no integer, url_digest bytea, file_name text, mime text, declared_size bigint,
  workspace_max_bytes bigint)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  ws constant uuid := import_media_register.workspace_id;
  new_id constant uuid := uuidv7();
  creator uuid;
  known record;
BEGIN
  PERFORM app.import_job_caller(import_media_register.workspace_id, 'import_fetch');
  PERFORM set_config('app.job_purpose', 'import_media_register', true);
  IF octet_length(import_media_register.url_digest) IS DISTINCT FROM 32
      OR import_media_register.declared_size IS NULL
      OR import_media_register.declared_size NOT BETWEEN 1 AND 5368709120 THEN
    RAISE EXCEPTION 'import: the link digest or the size is out of bounds' USING ERRCODE = '22023';
  END IF;
  PERFORM 1 FROM app.workspaces AS w WHERE w.id = import_media_register.workspace_id FOR NO KEY UPDATE;
  SELECT j.created_by INTO creator FROM app.import_jobs AS j
    WHERE j.workspace_id = import_media_register.workspace_id AND j.id = import_media_register.job_id
      AND j.state IN ('staged', 'fetching') FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'import: wrong_state' USING ERRCODE = 'SH409';
  END IF;
  IF NOT app.has_permission(import_media_register.workspace_id, creator, 'posts.edit') THEN
    RAISE EXCEPTION 'import: posts_edit_required' USING ERRCODE = 'SH422';
  END IF;
  IF NOT app.has_permission(import_media_register.workspace_id, creator, 'library.edit') THEN
    RAISE EXCEPTION 'import: library_edit_required' USING ERRCODE = 'SH422';
  END IF;
  SELECT m.media_id, m.live_id INTO known FROM app.import_media AS m
    WHERE m.workspace_id = import_media_register.workspace_id AND m.job_id = import_media_register.job_id
      AND m.url_sha256 = import_media_register.url_digest;
  IF FOUND THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN coalesce(known.live_id, known.media_id);
  END IF;
  IF (SELECT count(*) FROM app.media_assets AS a WHERE a.workspace_id = ws AND a.state = 'pending_upload') >= 100 THEN
    RAISE EXCEPTION 'import: pending_uploads_full' USING ERRCODE = '53400';
  END IF;
  IF (SELECT coalesce(sum(u.declared_size), 0) FROM app.import_media AS m
        JOIN app.media_uploads AS u ON u.workspace_id = m.workspace_id AND u.media_id = m.media_id
        WHERE m.workspace_id = ws AND m.job_id = import_media_register.job_id)
      + import_media_register.declared_size > 2147483648 THEN
    RAISE EXCEPTION 'import: budget_exceeded' USING ERRCODE = 'SH422';
  END IF;
  IF import_media_register.workspace_max_bytes IS NOT NULL
     AND (SELECT coalesce(sum(coalesce(a.byte_size, (SELECT max(u.declared_size) FROM app.media_uploads AS u
            WHERE u.workspace_id = ws AND u.media_id = a.id))), 0) FROM app.media_assets AS a
          WHERE a.workspace_id = ws AND (a.state IN ('uploaded', 'scanning', 'processing', 'ready')
            OR (a.state = 'deleted' AND a.object_removed_at IS NULL)))
       + (SELECT coalesce(sum(d.byte_size), 0) FROM app.media_derivatives AS d
          WHERE d.workspace_id = ws AND d.state = 'ready')
       + (SELECT coalesce(sum(u.declared_size), 0) FROM app.media_uploads AS u
          JOIN app.media_assets AS a ON a.workspace_id = u.workspace_id AND a.id = u.media_id
          WHERE u.workspace_id = ws AND a.state = 'pending_upload')
       + import_media_register.declared_size > import_media_register.workspace_max_bytes THEN
    RAISE EXCEPTION 'import: storage_full' USING ERRCODE = 'SH422';
  END IF;
  INSERT INTO app.media_assets (id, workspace_id, object_key, file_name, mime, source, source_ref, created_by)
    VALUES (new_id, ws, 'ws/' || ws::text || '/' || new_id::text || '/1/original', import_media_register.file_name,
      import_media_register.mime, 'url_import', NULL, creator);
  INSERT INTO app.media_uploads (workspace_id, media_id, multipart_upload_id, part_size, declared_size, expires_at)
    VALUES (ws, new_id, NULL, NULL, import_media_register.declared_size, clock_timestamp() + interval '24 hours');
  INSERT INTO app.import_media (workspace_id, job_id, url_sha256, media_id)
    VALUES (ws, import_media_register.job_id, import_media_register.url_digest, new_id);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN new_id;
END
$$;

-- Marks the stored object of a registered medium uploaded and answers the live medium: the medium itself, or the one the
-- library already held with the same bytes, in which case the registered one is deleted. A medium that is not the
-- marker's, or is no longer pending, is refused.
CREATE FUNCTION app.import_media_mark(
  workspace_id uuid, job_id uuid, asset_id uuid, digest bytea, byte_size bigint, mime text)
RETURNS TABLE (outcome text, live_id uuid)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  was text;
  declared bigint;
  existing uuid;
BEGIN
  PERFORM app.import_job_caller(import_media_mark.workspace_id, 'import_fetch');
  PERFORM set_config('app.job_purpose', 'import_media_mark', true);
  PERFORM 1 FROM app.import_media AS m
    WHERE m.workspace_id = import_media_mark.workspace_id AND m.job_id = import_media_mark.job_id
      AND import_media_mark.asset_id IN (m.media_id, m.live_id);
  IF NOT FOUND THEN
    RAISE EXCEPTION 'import: refused' USING ERRCODE = '42501';
  END IF;
  IF octet_length(import_media_mark.digest) IS DISTINCT FROM 32 THEN
    RAISE EXCEPTION 'import: the hash must be 32 bytes' USING ERRCODE = '22023';
  END IF;
  SELECT a.state INTO was FROM app.media_assets AS a
    WHERE a.workspace_id = import_media_mark.workspace_id AND a.id = import_media_mark.asset_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'import: refused' USING ERRCODE = '42501';
  END IF;
  IF was <> 'pending_upload' THEN
    -- A step that ran before (redelivered after a crash, or the same link in another row) is answered with what it
    -- came to: the medium itself, or the one the library held with the same bytes.
    IF was = 'deleted' THEN
      SELECT a.id INTO existing FROM app.media_assets AS a
        WHERE a.workspace_id = import_media_mark.workspace_id AND a.sha256 = import_media_mark.digest
          AND a.state IN ('uploaded', 'scanning', 'processing', 'ready') ORDER BY a.created_at LIMIT 1;
    ELSIF was IN ('uploaded', 'scanning', 'processing', 'ready') THEN
      existing := import_media_mark.asset_id;
    END IF;
    IF existing IS NULL THEN
      RAISE EXCEPTION 'import: the medium is not pending' USING ERRCODE = 'SH409';
    END IF;
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    outcome := CASE WHEN existing = import_media_mark.asset_id THEN 'ok' ELSE 'duplicate' END;
    live_id := existing;
    RETURN NEXT;
    RETURN;
  END IF;
  SELECT u.declared_size INTO declared FROM app.media_uploads AS u
    WHERE u.workspace_id = import_media_mark.workspace_id AND u.media_id = import_media_mark.asset_id
      AND u.completed_at IS NULL;
  IF import_media_mark.byte_size > declared THEN
    RAISE EXCEPTION 'import: too_large' USING ERRCODE = 'SH422';
  END IF;
  BEGIN
    UPDATE app.media_assets AS a SET sha256 = import_media_mark.digest, byte_size = import_media_mark.byte_size,
        mime = import_media_mark.mime, state = 'uploaded'
      WHERE a.workspace_id = import_media_mark.workspace_id AND a.id = import_media_mark.asset_id;
    existing := import_media_mark.asset_id;
    outcome := 'ok';
  EXCEPTION WHEN unique_violation THEN
    SELECT a.id INTO existing FROM app.media_assets AS a
      WHERE a.workspace_id = import_media_mark.workspace_id AND a.sha256 = import_media_mark.digest
        AND a.state IN ('uploaded', 'scanning', 'processing', 'ready') ORDER BY a.created_at LIMIT 1;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'import: the live medium is gone, try again' USING ERRCODE = 'SH409';
    END IF;
    UPDATE app.media_assets AS a SET state = 'deleted', deleted_at = clock_timestamp()
      WHERE a.workspace_id = import_media_mark.workspace_id AND a.id = import_media_mark.asset_id;
    outcome := 'duplicate';
  END;
  UPDATE app.media_uploads AS u SET completed_at = clock_timestamp()
    WHERE u.workspace_id = import_media_mark.workspace_id AND u.media_id = import_media_mark.asset_id
      AND u.completed_at IS NULL;
  IF outcome = 'ok' THEN
    INSERT INTO app.outbox (workspace_id, type, payload)
      VALUES (import_media_mark.workspace_id, 'media.uploaded',
        jsonb_build_object('media_id', import_media_mark.asset_id));
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  live_id := existing;
  RETURN NEXT;
END
$$;

-- Attaches the live medium of a link to its row once, and remembers it for the other rows of the job with the same link.
CREATE FUNCTION app.import_fetch_attach(workspace_id uuid, job_id uuid, row_no integer, url_digest bytea, live_id uuid)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  held text;
BEGIN
  PERFORM app.import_job_caller(import_fetch_attach.workspace_id, 'import_fetch');
  PERFORM set_config('app.job_purpose', 'import_fetch_attach', true);
  SELECT j.state INTO held FROM app.import_jobs AS j
    WHERE j.workspace_id = import_fetch_attach.workspace_id AND j.id = import_fetch_attach.job_id FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'import: wrong_state' USING ERRCODE = 'SH409';
  END IF;
  IF held <> 'fetching' THEN
    RAISE EXCEPTION 'import: wrong_state' USING ERRCODE = 'SH409';
  END IF;
  UPDATE app.import_media AS m SET live_id = import_fetch_attach.live_id
    WHERE m.workspace_id = import_fetch_attach.workspace_id AND m.job_id = import_fetch_attach.job_id
      AND m.url_sha256 = import_fetch_attach.url_digest AND m.media_id <> import_fetch_attach.live_id;
  UPDATE app.import_rows AS r SET media = array_append(r.media, import_fetch_attach.live_id)
    WHERE r.workspace_id = import_fetch_attach.workspace_id AND r.job_id = import_fetch_attach.job_id
      AND r.row_no = import_fetch_attach.row_no AND NOT import_fetch_attach.live_id = ANY (r.media);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- Ends the fetch step of a row, with the row's reason when it failed, and queues the validate event when it was the
-- last row of the job.
CREATE FUNCTION app.import_fetch_finish(workspace_id uuid, job_id uuid, row_no integer, reason text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  held text;
  queued boolean;
BEGIN
  PERFORM app.import_job_caller(import_fetch_finish.workspace_id, 'import_fetch');
  PERFORM set_config('app.job_purpose', 'import_fetch_finish', true);
  SELECT j.state, j.validate_queued INTO held, queued FROM app.import_jobs AS j
    WHERE j.workspace_id = import_fetch_finish.workspace_id AND j.id = import_fetch_finish.job_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'import: wrong_state' USING ERRCODE = 'SH409';
  END IF;
  IF held <> 'fetching' THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN;
  END IF;
  UPDATE app.import_rows AS r SET fetched = true,
      errors = CASE WHEN import_fetch_finish.reason IS NOT NULL AND r.errors = '[]'::jsonb
        THEN jsonb_build_array(jsonb_build_object('reason', import_fetch_finish.reason, 'column', 'media_urls'))
        ELSE r.errors END
    WHERE r.workspace_id = import_fetch_finish.workspace_id AND r.job_id = import_fetch_finish.job_id
      AND r.row_no = import_fetch_finish.row_no;
  IF NOT queued AND NOT EXISTS (SELECT 1 FROM app.import_rows AS r
      WHERE r.workspace_id = import_fetch_finish.workspace_id AND r.job_id = import_fetch_finish.job_id
        AND NOT r.fetched) THEN
    INSERT INTO app.outbox (workspace_id, type, payload)
      VALUES (import_fetch_finish.workspace_id, 'import.validate',
        jsonb_build_object('job_id', import_fetch_finish.job_id));
    UPDATE app.import_jobs AS j SET validate_queued = true, updated_at = clock_timestamp()
      WHERE j.workspace_id = import_fetch_finish.workspace_id AND j.id = import_fetch_finish.job_id;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- What a worker step reads of a job and of its rows. The creator never leaves the database.
CREATE FUNCTION app.import_job_read(workspace_id uuid, job_id uuid)
RETURNS TABLE (state text, mode text, total_rows integer)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF prior IS DISTINCT FROM 'import_fetch' AND prior IS DISTINCT FROM 'import_commit' THEN
    RAISE EXCEPTION 'import: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM app.import_job_caller(import_job_read.workspace_id, prior);
  PERFORM set_config('app.job_purpose', 'import_job_read', true);
  RETURN QUERY SELECT j.state, j.mode, j.total_rows FROM app.import_jobs AS j
    WHERE j.workspace_id = import_job_read.workspace_id AND j.id = import_job_read.job_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

CREATE FUNCTION app.import_rows_read(workspace_id uuid, job_id uuid, after_row integer, lim integer)
RETURNS TABLE (row_no integer, raw jsonb, media uuid[], errors jsonb, post_id uuid, commit_error text,
  slot_queue uuid, slot_at timestamptz, slot_reason text)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF prior IS DISTINCT FROM 'import_fetch' AND prior IS DISTINCT FROM 'import_commit' THEN
    RAISE EXCEPTION 'import: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM app.import_job_caller(import_rows_read.workspace_id, prior);
  IF import_rows_read.lim IS NULL OR import_rows_read.lim NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'import: the page is out of bounds' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'import_rows_read', true);
  RETURN QUERY SELECT r.row_no, r.raw, r.media, r.errors, r.post_id, r.commit_error, r.slot_queue, r.slot_at,
      r.slot_reason
    FROM app.import_rows AS r
    WHERE r.workspace_id = import_rows_read.workspace_id AND r.job_id = import_rows_read.job_id
      AND r.row_no > coalesce(import_rows_read.after_row, 0)
    ORDER BY r.row_no LIMIT import_rows_read.lim;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- The commit request stores the mode on the first call and queues the commit event; the same mode again replays the
-- answer, another mode is refused.
CREATE FUNCTION app.import_commit_request(workspace_id uuid, job_id uuid, mode text)
RETURNS TABLE (job_state text, job_mode text)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  held text;
  stored text;
BEGIN
  PERFORM set_config('app.job_purpose', 'import_commit_request', true);
  PERFORM app.media_caller(import_commit_request.workspace_id, 3, false);
  IF import_commit_request.mode IS NULL OR import_commit_request.mode NOT IN ('schedule', 'drafts') THEN
    RAISE EXCEPTION 'import: the mode is out of bounds' USING ERRCODE = '22023';
  END IF;
  SELECT j.state, j.mode INTO held, stored FROM app.import_jobs AS j
    WHERE j.workspace_id = import_commit_request.workspace_id AND j.id = import_commit_request.job_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'import: refused' USING ERRCODE = '42501';
  END IF;
  IF held IN ('committing', 'done') THEN
    IF stored IS DISTINCT FROM import_commit_request.mode THEN
      RAISE EXCEPTION 'import: mode_conflict' USING ERRCODE = 'SH409';
    END IF;
  ELSIF held = 'validated' THEN
    INSERT INTO app.outbox (workspace_id, type, payload)
      VALUES (import_commit_request.workspace_id, 'import.commit',
        jsonb_build_object('job_id', import_commit_request.job_id));
    UPDATE app.import_jobs AS j SET state = 'committing', mode = import_commit_request.mode,
        updated_at = clock_timestamp()
      WHERE j.workspace_id = import_commit_request.workspace_id AND j.id = import_commit_request.job_id;
    held := 'committing';
  ELSE
    RAISE EXCEPTION 'import: wrong_state' USING ERRCODE = 'SH409';
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  job_state := held;
  job_mode := import_commit_request.mode;
  RETURN NEXT;
END
$$;

-- The review edit: the cells of one row change, the row is checked again by the caller and its errors stored with the
-- new version. A time written by hand drops the proposed slot. Only a validated job takes an edit.
CREATE FUNCTION app.import_row_edit(workspace_id uuid, job_id uuid, row_no integer, expected_version integer, patch jsonb)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  held text;
  have integer;
  key text;
  piece jsonb;
  ids text;
  cells jsonb;
  total integer;
  good integer;
  next_errors jsonb := '[]'::jsonb;
  next_slot jsonb;
BEGIN
  PERFORM set_config('app.job_purpose', 'import_row_edit', true);
  PERFORM app.media_caller(import_row_edit.workspace_id, 3, false);
  IF jsonb_typeof(import_row_edit.patch) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'import: the edit is out of bounds' USING ERRCODE = '22023';
  END IF;
  SELECT j.state, j.total_rows INTO held, total FROM app.import_jobs AS j
    WHERE j.workspace_id = import_row_edit.workspace_id AND j.id = import_row_edit.job_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'import: refused' USING ERRCODE = '42501';
  END IF;
  IF held <> 'validated' THEN
    RAISE EXCEPTION 'import: wrong_state' USING ERRCODE = 'SH409';
  END IF;
  SELECT r.version, r.raw INTO have, cells FROM app.import_rows AS r
    WHERE r.workspace_id = import_row_edit.workspace_id AND r.job_id = import_row_edit.job_id
      AND r.row_no = import_row_edit.row_no FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'import: refused' USING ERRCODE = '42501';
  END IF;
  IF have IS DISTINCT FROM import_row_edit.expected_version THEN
    RAISE EXCEPTION 'import: version_conflict' USING ERRCODE = 'SH409';
  END IF;
  FOR key, piece IN SELECT p.key, p.value FROM jsonb_each(import_row_edit.patch) AS p LOOP
    IF key = 'errors' THEN
      IF jsonb_typeof(piece) IS DISTINCT FROM 'array' THEN
        RAISE EXCEPTION 'import: the edit is out of bounds' USING ERRCODE = '22023';
      END IF;
      next_errors := piece;
    ELSIF key = 'slot' THEN
      IF jsonb_typeof(piece) IS DISTINCT FROM 'object' THEN
        RAISE EXCEPTION 'import: the edit is out of bounds' USING ERRCODE = '22023';
      END IF;
      next_slot := piece;
    ELSIF key = 'media_ids' AND jsonb_typeof(piece) = 'array' THEN
      SELECT string_agg(i.value, ';') INTO ids FROM jsonb_array_elements_text(piece) AS i;
      IF EXISTS (SELECT 1 FROM jsonb_array_elements_text(piece) AS i
          WHERE NOT EXISTS (SELECT 1 FROM app.media_assets AS a
            WHERE a.workspace_id = import_row_edit.workspace_id AND a.id::text = i.value
              AND a.state IN ('uploaded', 'scanning', 'processing', 'ready'))) THEN
        RAISE EXCEPTION 'import: unknown_media' USING ERRCODE = 'SH422';
      END IF;
      cells := cells || jsonb_build_object('media_ids', coalesce(ids, ''));
    ELSIF key = 'media_urls' AND jsonb_typeof(piece) = 'string'
        AND (piece #>> '{}') IS DISTINCT FROM coalesce(cells ->> 'media_urls', '') THEN
      RAISE EXCEPTION 'import: media_urls_locked' USING ERRCODE = 'SH422';
    ELSIF jsonb_typeof(piece) = 'string' AND (key IN ('channels', 'local_date', 'local_time', 'text', 'time_zone',
        'fold', 'media_ids', 'labels', 'campaign', 'link', 'title', 'alt_text', 'first_comment', 'media_urls')
        OR key ~ '^setting\.[a-z][a-z0-9_]{0,39}$') THEN
      cells := cells || jsonb_build_object(key, piece);
    ELSE
      RAISE EXCEPTION 'import: the edit is out of bounds' USING ERRCODE = '22023';
    END IF;
  END LOOP;
  IF octet_length(cells::text) > 65536 THEN
    RAISE EXCEPTION 'import: the edit is out of bounds' USING ERRCODE = '22023';
  END IF;
  UPDATE app.import_rows AS r SET raw = cells, errors = next_errors, version = r.version + 1,
      slot_queue = CASE WHEN next_slot IS NOT NULL THEN nullif(next_slot ->> 'slot_queue', '')::uuid
        WHEN import_row_edit.patch ?| ARRAY['local_date', 'local_time'] THEN NULL ELSE r.slot_queue END,
      slot_at = CASE WHEN next_slot IS NOT NULL THEN nullif(next_slot ->> 'slot_at', '')::timestamptz
        WHEN import_row_edit.patch ?| ARRAY['local_date', 'local_time'] THEN NULL ELSE r.slot_at END,
      slot_reason = CASE WHEN next_slot IS NOT NULL THEN nullif(next_slot ->> 'slot_reason', '')
        WHEN import_row_edit.patch ?| ARRAY['local_date', 'local_time'] THEN NULL ELSE r.slot_reason END
    WHERE r.workspace_id = import_row_edit.workspace_id AND r.job_id = import_row_edit.job_id
      AND r.row_no = import_row_edit.row_no;
  SELECT count(*) INTO good FROM app.import_rows AS r
    WHERE r.workspace_id = import_row_edit.workspace_id AND r.job_id = import_row_edit.job_id
      AND r.errors = '[]'::jsonb;
  UPDATE app.import_jobs AS j SET valid_rows = good, invalid_rows = total - good, updated_at = clock_timestamp()
    WHERE j.workspace_id = import_row_edit.workspace_id AND j.id = import_row_edit.job_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN have + 1;
END
$$;

-- Deletes a job that no commit has touched, with its rows; the same file can then be uploaded again. The media its links
-- made stay in the library, and the answer is how many there are.
DROP FUNCTION app.import_cancel(uuid, uuid);
CREATE FUNCTION app.import_cancel(workspace_id uuid, job_id uuid)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  held text;
  kept integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'import_cancel', true);
  PERFORM app.media_caller(import_cancel.workspace_id, 3, false);
  SELECT j.state INTO held FROM app.import_jobs AS j
    WHERE j.workspace_id = import_cancel.workspace_id AND j.id = import_cancel.job_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'import: refused' USING ERRCODE = '42501';
  END IF;
  IF held NOT IN ('staged', 'fetching', 'validated') THEN
    RAISE EXCEPTION 'import: wrong_state' USING ERRCODE = 'SH409';
  END IF;
  SELECT count(*) INTO kept FROM app.import_media AS m
    WHERE m.workspace_id = import_cancel.workspace_id AND m.job_id = import_cancel.job_id;
  DELETE FROM app.import_jobs AS j
    WHERE j.workspace_id = import_cancel.workspace_id AND j.id = import_cancel.job_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN kept;
END
$$;

-- The scheduled sweep. A committing job with no live commit event goes back to validated with its posts kept; a job
-- in fetching past its deadline turns the rows still waiting into a row reason and queues its validate event.
CREATE FUNCTION app.import_sweep()
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  late record;
  touched integer := 0;
  moved integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'import_sweep', true);
  UPDATE app.import_jobs AS j SET state = 'validated', updated_at = clock_timestamp()
    WHERE j.state = 'committing' AND j.updated_at < clock_timestamp() - interval '5 minutes'
      AND NOT EXISTS (SELECT 1 FROM app.outbox AS o WHERE o.type = 'import.commit'
        AND o.payload ->> 'job_id' = j.id::text AND o.dispatched_at IS NULL AND o.dead_at IS NULL);
  GET DIAGNOSTICS moved = ROW_COUNT;
  touched := moved;
  FOR late IN SELECT j.workspace_id, j.id FROM app.import_jobs AS j
      WHERE j.state = 'fetching' AND j.fetch_until < clock_timestamp() AND NOT j.validate_queued
      ORDER BY j.id FOR UPDATE SKIP LOCKED LOOP
    UPDATE app.import_rows AS r SET fetched = true,
        errors = CASE WHEN r.errors = '[]'::jsonb
          THEN jsonb_build_array(jsonb_build_object('reason', 'media_fetch_failed', 'column', 'media_urls'))
          ELSE r.errors END
      WHERE r.workspace_id = late.workspace_id AND r.job_id = late.id AND NOT r.fetched;
    INSERT INTO app.outbox (workspace_id, type, payload)
      VALUES (late.workspace_id, 'import.validate', jsonb_build_object('job_id', late.id));
    UPDATE app.import_jobs AS j SET validate_queued = true, updated_at = clock_timestamp()
      WHERE j.workspace_id = late.workspace_id AND j.id = late.id;
    touched := touched + 1;
  END LOOP;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN touched;
END
$$;

-- Makes the posts of up to 50 valid rows, as the job's creator. A row that already has its post, or already failed, is
-- skipped, so a repeated or resumed commit makes each post once. Each row runs in its own subtransaction: the
-- refusals a row can meet leave the row marked and the others go on; any other error rolls the whole batch back. A row
-- with a `claim` takes the first free slot of its candidates, in the same subtransaction as its post. The queue rows are
-- held first, then the approval policy, then the job row.
CREATE OR REPLACE FUNCTION app.commit_import(workspace_id uuid, job_id uuid, rows jsonb)
RETURNS TABLE (job_state text, imported integer, failed integer)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  held text;
  creator uuid;
  held_mode text;
  new_post uuid;
  new_version uuid;
  wanted uuid[];
  kept integer;
  archived timestamptz;
  can_edit boolean;
  can_library boolean;
  item jsonb;
  stored record;
  slot jsonb;
  claimed timestamptz;
  candidate timestamptz;
  queue_zone text;
  numbered integer;
  reason text;
  said text;
  added integer := 0;
  lost integer := 0;
  rest integer;
  scheduled uuid[];
BEGIN
  PERFORM app.import_job_caller(commit_import.workspace_id, 'import_commit');
  PERFORM set_config('app.job_purpose', 'commit_import', true);
  IF jsonb_typeof(commit_import.rows) IS DISTINCT FROM 'array' OR jsonb_array_length(commit_import.rows) > 50 THEN
    RAISE EXCEPTION 'import: the batch is out of bounds' USING ERRCODE = '22023';
  END IF;
  PERFORM 1 FROM app.queues AS q
    WHERE q.workspace_id = commit_import.workspace_id AND q.id IN (
      SELECT (x -> 'claim' ->> 'queue_id')::uuid FROM jsonb_array_elements(commit_import.rows) AS x
      WHERE x -> 'claim' IS NOT NULL)
    ORDER BY q.id FOR SHARE;
  PERFORM app.approval_lock_policy(commit_import.workspace_id);
  SELECT j.state, j.created_by, j.mode INTO held, creator, held_mode FROM app.import_jobs AS j
    WHERE j.workspace_id = commit_import.workspace_id AND j.id = commit_import.job_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'import: refused' USING ERRCODE = '42501';
  END IF;
  IF held NOT IN ('committing', 'done') THEN
    RAISE EXCEPTION 'import: wrong_state' USING ERRCODE = 'SH409';
  END IF;
  can_edit := app.has_permission(commit_import.workspace_id, creator, 'posts.edit');
  can_library := app.has_permission(commit_import.workspace_id, creator, 'library.edit');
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
    reason := CASE
      WHEN NOT can_edit THEN 'posts_edit_required'
      WHEN NOT can_library AND jsonb_array_length(coalesce(item -> 'media_ids', '[]'::jsonb)) > 0
        THEN 'library_edit_required'
      ELSE item ->> 'error' END;
    IF reason IS NOT NULL THEN
      IF reason <> ALL (ARRAY['channels_required', 'unknown_channel', 'channel_not_connected',
          'duplicate_channel', 'bad_date', 'bad_time', 'bad_zone', 'invalid_zone', 'bad_fold', 'text_has_nul',
          'unknown_media', 'media_unavailable', 'mixed_media', 'unknown_label', 'too_many_labels',
          'unknown_campaign', 'campaign_archived', 'in_the_past', 'local_time_nonexistent',
          'local_time_ambiguous', 'text_too_long', 'text_empty', 'post_type_unsupported', 'media_too_many',
          'provider_unavailable', 'capability_missing', 'not_importable', 'library_edit_required',
          'posts_edit_required', 'no_free_slot', 'queue_choice_required', 'set_a_schedule_or_write_the_date',
          'settings_undeclared', 'settings_type']) THEN
        RAISE EXCEPTION 'import: the batch is out of bounds' USING ERRCODE = '22023';
      END IF;
      UPDATE app.import_rows AS r SET commit_error = reason
        WHERE r.workspace_id = commit_import.workspace_id AND r.job_id = commit_import.job_id AND r.row_no = numbered;
      lost := lost + 1;
      CONTINUE;
    END IF;
    BEGIN
      -- The post is the creator's, made as the library's own post definer makes it.
      new_post := uuidv7();
      new_version := uuidv7();
      INSERT INTO app.posts (id, workspace_id, author_kind, author_id, origin)
        VALUES (new_post, commit_import.workspace_id, 'user', creator, 'csv');
      INSERT INTO app.post_versions (id, workspace_id, post_id, version_no, kind, snapshot, snapshot_hash, created_by)
        VALUES (new_version, commit_import.workspace_id, new_post, 1, 'save', item -> 'snapshot',
          decode(item ->> 'snapshot_hash', 'hex'), creator);
      PERFORM app.post_apply_draft(commit_import.workspace_id, new_post, item -> 'snapshot' -> 'draft');
      UPDATE app.posts AS p SET current_version_id = new_version, updated_at = clock_timestamp()
        WHERE p.workspace_id = commit_import.workspace_id AND p.id = new_post;
      slot := item -> 'variants' -> 0;
      IF held_mode IS DISTINCT FROM 'drafts' THEN
        IF item -> 'claim' IS NOT NULL THEN
          SELECT q.tz INTO queue_zone FROM app.queues AS q
            WHERE q.workspace_id = commit_import.workspace_id AND q.id = (item -> 'claim' ->> 'queue_id')::uuid;
          IF NOT FOUND THEN
            RAISE EXCEPTION 'queue: refused' USING ERRCODE = '42501';
          END IF;
          claimed := NULL;
          -- A slot taken while this runs is met as a unique violation after the other transaction ends, and the next
          -- candidate is tried.
          FOR candidate IN
            SELECT c.at FROM (SELECT jsonb_array_elements_text(item -> 'claim' -> 'candidates')::timestamptz) AS c (at)
              WHERE c.at > clock_timestamp()
                AND NOT EXISTS (SELECT 1 FROM app.queue_slot_claims AS k
                  WHERE k.workspace_id = commit_import.workspace_id AND k.queue_id = (item -> 'claim' ->> 'queue_id')::uuid
                    AND k.slot_at = c.at)
              ORDER BY c.at LOOP
            BEGIN
              INSERT INTO app.queue_slot_claims (workspace_id, queue_id, slot_at, post_id)
                VALUES (commit_import.workspace_id, (item -> 'claim' ->> 'queue_id')::uuid, candidate, new_post);
              claimed := candidate;
              EXIT;
            EXCEPTION WHEN unique_violation THEN
              NULL;
            END;
          END LOOP;
          IF claimed IS NULL THEN
            RAISE EXCEPTION 'queue: no_free_slot' USING ERRCODE = 'SH422';
          END IF;
          UPDATE app.posts AS p SET queue_id = (item -> 'claim' ->> 'queue_id')::uuid, queue_slot_at = claimed
            WHERE p.workspace_id = commit_import.workspace_id AND p.id = new_post;
          scheduled := app.post_schedule_apply(commit_import.workspace_id, new_post, NULL::uuid[],
            (claimed AT TIME ZONE queue_zone)::timestamp, queue_zone, claimed, false, new_version, NULL);
        ELSE
          scheduled := app.post_schedule_apply(commit_import.workspace_id, new_post, NULL::uuid[],
            (slot ->> 'local_due')::timestamp, slot ->> 'due_tz', (slot ->> 'due_at')::timestamptz, false,
            new_version, slot ->> 'fold');
        END IF;
        PERFORM app.approval_submit(commit_import.workspace_id, new_post, new_version, 'publish', scheduled, creator);
      END IF;
      IF jsonb_array_length(coalesce(item -> 'label_ids', '[]'::jsonb)) > 0 THEN
        SELECT coalesce(array_agg(DISTINCT x::uuid ORDER BY x::uuid), '{}') INTO wanted
          FROM jsonb_array_elements_text(item -> 'label_ids') AS x;
        IF cardinality(wanted) > 10 THEN
          RAISE EXCEPTION 'label: post_label_cap' USING ERRCODE = '53400';
        END IF;
        SELECT count(*) INTO kept FROM (SELECT l.id FROM app.labels AS l
          WHERE l.workspace_id = commit_import.workspace_id AND l.id = ANY (wanted) ORDER BY l.id FOR KEY SHARE) AS locked;
        IF kept <> cardinality(wanted) THEN
          RAISE EXCEPTION 'label: refused' USING ERRCODE = '42501';
        END IF;
        INSERT INTO app.post_labels (workspace_id, post_id, label_id)
          SELECT commit_import.workspace_id, new_post, x FROM unnest(wanted) AS x;
      END IF;
      IF item ->> 'campaign_id' IS NOT NULL THEN
        SELECT c.archived_at INTO archived FROM app.campaigns AS c
          WHERE c.workspace_id = commit_import.workspace_id AND c.id = (item ->> 'campaign_id')::uuid FOR SHARE;
        IF NOT FOUND THEN
          RAISE EXCEPTION 'campaign: refused' USING ERRCODE = '42501';
        END IF;
        IF archived IS NOT NULL THEN
          RAISE EXCEPTION 'campaign: campaign_archived' USING ERRCODE = 'SH422';
        END IF;
        UPDATE app.posts AS p SET campaign_id = (item ->> 'campaign_id')::uuid
          WHERE p.workspace_id = commit_import.workspace_id AND p.id = new_post;
      END IF;
      UPDATE app.import_rows AS r SET post_id = new_post,
          slot_queue = CASE WHEN item -> 'claim' IS NOT NULL AND held_mode IS DISTINCT FROM 'drafts'
            THEN (item -> 'claim' ->> 'queue_id')::uuid ELSE r.slot_queue END,
          slot_at = CASE WHEN item -> 'claim' IS NOT NULL AND held_mode IS DISTINCT FROM 'drafts' THEN claimed
            ELSE r.slot_at END,
          slot_reason = CASE WHEN item -> 'claim' IS NOT NULL AND held_mode IS DISTINCT FROM 'drafts' THEN NULL
            ELSE r.slot_reason END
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
        WHEN 'queue: no_free_slot' THEN 'no_free_slot'
        ELSE 'not_importable'
      END;
      UPDATE app.import_rows AS r SET commit_error = reason
        WHERE r.workspace_id = commit_import.workspace_id AND r.job_id = commit_import.job_id AND r.row_no = numbered;
      lost := lost + 1;
    END;
  END LOOP;
  SELECT count(*) INTO rest FROM app.import_rows AS r
    WHERE r.workspace_id = commit_import.workspace_id AND r.job_id = commit_import.job_id
      AND r.errors = '[]'::jsonb AND r.post_id IS NULL AND r.commit_error IS NULL;
  IF held <> 'done' THEN
    UPDATE app.import_jobs AS j SET state = CASE WHEN rest = 0 THEN 'done' ELSE 'committing' END,
        imported_rows = j.imported_rows + added, failed_rows = j.failed_rows + lost, updated_at = clock_timestamp()
      WHERE j.workspace_id = commit_import.workspace_id AND j.id = commit_import.job_id;
  END IF;
  SELECT j.state, j.imported_rows, j.failed_rows INTO job_state, imported, failed FROM app.import_jobs AS j
    WHERE j.workspace_id = commit_import.workspace_id AND j.id = commit_import.job_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN NEXT;
END
$$;

-- An import's events run for as long as their work does, on their own lane: the claim gives one job at most two
-- fetch events in flight, and the readiness lag leaves them out like it leaves uploads out. The rest is the live body.
CREATE OR REPLACE FUNCTION app.outbox_claim(lim integer, only_types text[] DEFAULT NULL, skip_types text[] DEFAULT NULL)
RETURNS TABLE (id uuid, created_at text, type text, workspace_id uuid, payload jsonb, attempts integer, dead boolean)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  cap constant integer := 5;
BEGIN
  IF lim IS NULL OR lim NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'outbox_claim refuses this limit' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'outbox_claim', true);
  RETURN QUERY
    WITH picked AS (
      SELECT o.created_at, o.id, o.xid
      FROM app.outbox AS o
      WHERE o.dispatched_at IS NULL AND o.dead_at IS NULL
        AND (o.claimed_until IS NULL OR o.claimed_until < clock_timestamp())
        AND o.xid < pg_snapshot_xmin(pg_current_snapshot())
        AND (outbox_claim.only_types IS NULL OR o.type = ANY (outbox_claim.only_types))
        AND (outbox_claim.skip_types IS NULL OR o.type <> ALL (outbox_claim.skip_types))
        AND (o.type <> 'import.fetch' OR (SELECT count(*) FROM app.outbox AS f
          WHERE f.type = 'import.fetch' AND f.payload ->> 'job_id' = o.payload ->> 'job_id'
            AND f.dispatched_at IS NULL AND f.dead_at IS NULL
            AND (f.claimed_until >= clock_timestamp()
              OR (f.claimed_until IS NULL OR f.claimed_until < clock_timestamp()) AND (f.xid, f.id) < (o.xid, o.id))) < 2)
      ORDER BY o.xid, o.id LIMIT outbox_claim.lim FOR UPDATE OF o SKIP LOCKED),
    moved AS (
      UPDATE app.outbox AS o SET
        attempts = CASE WHEN o.attempts >= cap THEN o.attempts ELSE o.attempts + 1 END,
        claimed_until = CASE WHEN o.attempts >= cap THEN NULL ELSE clock_timestamp() + interval '5 minutes' END,
        dead_at = CASE WHEN o.attempts >= cap THEN clock_timestamp() END
      FROM picked WHERE o.created_at = picked.created_at AND o.id = picked.id
      RETURNING o.id, o.created_at, o.xid, o.type, o.workspace_id, o.payload, o.attempts, o.dead_at IS NOT NULL AS dead)
    SELECT m.id, to_char(m.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'), m.type, m.workspace_id,
      m.payload, m.attempts, m.dead
    FROM moved AS m ORDER BY m.xid, m.id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

CREATE OR REPLACE FUNCTION app.outbox_lag()
RETURNS double precision
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  lag double precision;
BEGIN
  PERFORM set_config('app.job_purpose', 'outbox_lag', true);
  SELECT coalesce(extract(epoch FROM clock_timestamp() - min(o.created_at)), 0)::double precision INTO lag
    FROM app.outbox AS o WHERE o.dispatched_at IS NULL AND o.dead_at IS NULL
      AND o.type <> ALL (ARRAY['media.uploaded', 'import.fetch', 'import.validate', 'import.commit']);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN lag;
END
$$;

REVOKE ALL ON FUNCTION app.import_job_caller(uuid, text), app.import_validate_request(uuid, uuid), app.import_fetch_begin(uuid, uuid, integer),
  app.import_media_register(uuid, uuid, integer, bytea, text, text, bigint, bigint),
  app.import_media_mark(uuid, uuid, uuid, bytea, bigint, text), app.import_fetch_attach(uuid, uuid, integer, bytea, uuid),
  app.import_fetch_finish(uuid, uuid, integer, text), app.import_job_read(uuid, uuid),
  app.import_rows_read(uuid, uuid, integer, integer), app.import_commit_request(uuid, uuid, text),
  app.import_row_edit(uuid, uuid, integer, integer, jsonb), app.import_cancel(uuid, uuid), app.import_sweep()
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.import_validate_request(uuid, uuid), app.import_commit_request(uuid, uuid, text),
  app.import_row_edit(uuid, uuid, integer, integer, jsonb), app.import_cancel(uuid, uuid) TO shoutory_app;
GRANT EXECUTE ON FUNCTION app.import_fetch_begin(uuid, uuid, integer),
  app.import_media_register(uuid, uuid, integer, bytea, text, text, bigint, bigint),
  app.import_media_mark(uuid, uuid, uuid, bytea, bigint, text), app.import_fetch_attach(uuid, uuid, integer, bytea, uuid),
  app.import_fetch_finish(uuid, uuid, integer, text), app.import_job_read(uuid, uuid),
  app.import_rows_read(uuid, uuid, integer, integer), app.import_sweep(), app.commit_import(uuid, uuid, jsonb),
  app.import_rows_set(uuid, uuid, jsonb) TO shoutory_worker;
REVOKE EXECUTE ON FUNCTION app.commit_import(uuid, uuid, jsonb), app.import_rows_set(uuid, uuid, jsonb) FROM shoutory_app;
RESET ROLE;

-- A job left in the state the commit step used to give is committable again.
SET ROLE shoutory_definer;
SELECT set_config('app.job_purpose', 'import_sweep', true);
UPDATE app.import_jobs SET state = 'validated' WHERE state = 'importing';
SELECT set_config('app.job_purpose', '', true);
RESET ROLE;
