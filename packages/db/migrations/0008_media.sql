-- shoutory:baseline
-- media assets, derivatives and uploads

SET LOCAL check_function_bodies = false;

SET ROLE shoutory_definer;
CREATE FUNCTION app.media_advance(workspace_id uuid, asset_id uuid, from_state text, to_state text, reject_reason text, facts jsonb) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  was text;
  jobs_only boolean;
BEGIN
  PERFORM set_config('app.job_purpose', 'media_advance', true);
  PERFORM app.media_caller(media_advance.workspace_id, 3, true);
  SELECT a.state INTO was FROM app.media_assets AS a
    WHERE a.workspace_id = media_advance.workspace_id AND a.id = media_advance.asset_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'media: refused' USING ERRCODE = '42501';
  END IF;
  SELECT m.jobs_only INTO jobs_only FROM (VALUES
    ('pending_upload', 'deleted', false), ('uploaded', 'scanning', true), ('uploaded', 'processing', true),
    ('scanning', 'processing', true), ('scanning', 'rejected', true), ('processing', 'ready', true),
    ('processing', 'rejected', true), ('ready', 'deleted', true), ('rejected', 'deleted', true),
    ('uploaded', 'deleted', true), ('scanning', 'deleted', true), ('processing', 'deleted', true)
  ) AS m (from_state, to_state, jobs_only)
    WHERE m.from_state = media_advance.from_state AND m.to_state = media_advance.to_state;
  IF NOT FOUND OR was <> media_advance.from_state THEN
    RAISE EXCEPTION 'media_advance: that move is not allowed' USING ERRCODE = 'SH409';
  END IF;
  IF jobs_only AND app.principal_kind() <> 'job' THEN
    RAISE EXCEPTION 'media: refused' USING ERRCODE = '42501';
  END IF;
  IF media_advance.to_state = 'rejected' AND media_advance.reject_reason IS NULL THEN
    RAISE EXCEPTION 'media_advance: a rejection needs its reason' USING ERRCODE = '22023';
  END IF;
  IF media_advance.facts IS NOT NULL AND (app.principal_kind() <> 'job'
     OR jsonb_typeof(media_advance.facts) <> 'object') THEN
    RAISE EXCEPTION 'media_advance: facts are the pipeline''s and an object' USING ERRCODE = '22023';
  END IF;
  BEGIN
    UPDATE app.media_assets AS a SET state = media_advance.to_state,
        reject_reason = CASE WHEN media_advance.to_state = 'rejected' THEN media_advance.reject_reason ELSE a.reject_reason END,
        deleted_at = CASE WHEN media_advance.to_state = 'deleted' THEN clock_timestamp() ELSE a.deleted_at END,
        width = coalesce((media_advance.facts ->> 'width')::integer, a.width),
        height = coalesce((media_advance.facts ->> 'height')::integer, a.height),
        duration_ms = coalesce((media_advance.facts ->> 'duration_ms')::integer, a.duration_ms),
        mime = coalesce(media_advance.facts ->> 'mime', a.mime),
        codec_facts = coalesce(media_advance.facts -> 'codec', a.codec_facts)
      WHERE a.workspace_id = media_advance.workspace_id AND a.id = media_advance.asset_id;
  EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range THEN
    RAISE EXCEPTION 'media_advance: a fact is not valid' USING ERRCODE = '22023';
  END;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.media_advance(workspace_id uuid, asset_id uuid, from_state text, to_state text, reject_reason text, facts jsonb) OWNER TO shoutory_definer;

CREATE FUNCTION app.media_caller(workspace_id uuid, min_rank integer, job_ok boolean) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  kind constant text := app.principal_kind();
  ok boolean;
BEGIN
  IF kind = 'user' THEN
    ok := app.principal_id() IS NOT NULL
      AND app.tenancy_rank(media_caller.workspace_id, app.principal_id()) >= media_caller.min_rank;
  ELSIF kind = 'job' THEN
    ok := media_caller.job_ok AND media_caller.workspace_id = ANY (app.ws_ids());
  END IF;
  IF NOT coalesce(ok, false) THEN
    RAISE EXCEPTION 'media: refused' USING ERRCODE = '42501';
  END IF;
END
$$;

ALTER FUNCTION app.media_caller(workspace_id uuid, min_rank integer, job_ok boolean) OWNER TO shoutory_definer;

CREATE FUNCTION app.media_delete(workspace_id uuid, asset_id uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  was text;
BEGIN
  PERFORM set_config('app.job_purpose', 'media_delete', true);
  PERFORM app.media_caller(media_delete.workspace_id, 3, false);
  SELECT a.state INTO was FROM app.media_assets AS a
    WHERE a.workspace_id = media_delete.workspace_id AND a.id = media_delete.asset_id FOR UPDATE;
  IF NOT FOUND OR was = 'deleted' THEN
    RAISE EXCEPTION 'media: refused' USING ERRCODE = '42501';
  END IF;
  IF was NOT IN ('ready', 'rejected') THEN
    RAISE EXCEPTION 'media_delete: not_deletable' USING ERRCODE = 'SH409';
  END IF;
  UPDATE app.media_assets AS a SET in_library = false
    WHERE a.workspace_id = media_delete.workspace_id AND a.id = media_delete.asset_id;
  IF NOT EXISTS (SELECT 1 FROM app.media_unused(ARRAY[media_delete.workspace_id], media_delete.asset_id)) THEN
    RAISE EXCEPTION 'media_delete: in_use' USING ERRCODE = 'SH409';
  END IF;
  UPDATE app.media_assets AS a SET state = 'deleted', deleted_at = clock_timestamp()
    WHERE a.workspace_id = media_delete.workspace_id AND a.id = media_delete.asset_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.media_delete(workspace_id uuid, asset_id uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.media_derivative_put(workspace_id uuid, asset_id uuid, profile text, state text, digest bytea, byte_size bigint, error text) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $_$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  made uuid;
  was text;
BEGIN
  PERFORM set_config('app.job_purpose', 'media_derivative_put', true);
  PERFORM app.media_caller(media_derivative_put.workspace_id, 6, true);
  SELECT a.state INTO was FROM app.media_assets AS a
    WHERE a.workspace_id = media_derivative_put.workspace_id AND a.id = media_derivative_put.asset_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'media: refused' USING ERRCODE = '42501';
  END IF;
  -- `original` is the key of the original itself, so it cannot be a profile.
  IF media_derivative_put.state NOT IN ('pending', 'ready', 'failed')
     OR media_derivative_put.profile !~ '^[a-z0-9][a-z0-9_.-]{0,63}$' OR media_derivative_put.profile = 'original'
     OR (media_derivative_put.state = 'ready' AND (octet_length(media_derivative_put.digest) IS DISTINCT FROM 32
       OR coalesce(media_derivative_put.byte_size, 0) <= 0))
     OR (media_derivative_put.state = 'failed' AND media_derivative_put.error IS NULL) THEN
    RAISE EXCEPTION 'media_derivative_put: the profile, the state or its facts are not valid' USING ERRCODE = '22023';
  END IF;
  IF was NOT IN ('processing', 'ready') THEN
    RAISE EXCEPTION 'media_derivative_put: the asset is not being processed' USING ERRCODE = 'SH409';
  END IF;
  IF media_derivative_put.state = 'pending' THEN
    BEGIN
      INSERT INTO app.media_derivatives (workspace_id, media_id, profile, object_key)
        VALUES (media_derivative_put.workspace_id, media_derivative_put.asset_id, media_derivative_put.profile,
          'ws/' || media_derivative_put.workspace_id::text || '/' || media_derivative_put.asset_id::text || '/1/'
          || media_derivative_put.profile)
        RETURNING id INTO made;
    EXCEPTION WHEN unique_violation THEN
      RAISE EXCEPTION 'media_derivative_put: that derivative already exists' USING ERRCODE = 'SH409';
    END;
  ELSE
    UPDATE app.media_derivatives AS d SET state = media_derivative_put.state, sha256 = media_derivative_put.digest,
        byte_size = media_derivative_put.byte_size, error = media_derivative_put.error
      WHERE d.workspace_id = media_derivative_put.workspace_id AND d.media_id = media_derivative_put.asset_id
        AND d.profile = media_derivative_put.profile AND d.state = 'pending'
      RETURNING d.id INTO made;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'media_derivative_put: there is no pending derivative to move' USING ERRCODE = 'SH409';
    END IF;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN made;
END
$_$;

ALTER FUNCTION app.media_derivative_put(workspace_id uuid, asset_id uuid, profile text, state text, digest bytea, byte_size bigint, error text) OWNER TO shoutory_definer;

CREATE FUNCTION app.media_gc_candidates(lim integer, after_asset uuid DEFAULT NULL::uuid) RETURNS TABLE(workspace_id uuid, asset_id uuid, object_key text, arm text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' THEN
    RAISE EXCEPTION 'media: refused' USING ERRCODE = '42501';
  END IF;
  IF media_gc_candidates.lim IS NULL OR media_gc_candidates.lim NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'media_gc_candidates: the limit is 1 to 500' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'media_gc_candidates', true);
  RETURN QUERY
    SELECT d.workspace_id, d.asset_id, d.object_key, d.arm
      FROM app.media_gc_due(CASE WHEN cardinality(app.ws_ids()) = 0 THEN NULL ELSE app.ws_ids() END, NULL) AS d
      WHERE media_gc_candidates.after_asset IS NULL OR d.asset_id > media_gc_candidates.after_asset
      ORDER BY d.asset_id LIMIT media_gc_candidates.lim;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.media_gc_candidates(lim integer, after_asset uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.media_gc_due(workspaces uuid[], only_asset uuid) RETURNS TABLE(workspace_id uuid, asset_id uuid, object_key text, arm text)
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  SELECT a.workspace_id, a.id, a.object_key, 'pending_upload'::text
    FROM app.media_assets AS a
    WHERE (media_gc_due.workspaces IS NULL OR a.workspace_id = ANY (media_gc_due.workspaces))
      AND (media_gc_due.only_asset IS NULL OR a.id = media_gc_due.only_asset)
      AND a.state = 'pending_upload' AND a.created_at <= clock_timestamp() - interval '24 hours'
  UNION ALL
  SELECT u.workspace_id, u.asset_id, u.object_key,
      CASE u.state WHEN 'ready' THEN 'unreferenced' ELSE u.state END
    FROM app.media_unused(media_gc_due.workspaces, media_gc_due.only_asset) AS u
    WHERE (u.state = 'rejected' AND u.created_at <= clock_timestamp() - interval '30 days')
      OR (u.state = 'ready' AND u.unreferenced_since <= clock_timestamp() - interval '30 days')
      OR (u.state = 'deleted' AND u.object_removed_at IS NULL
        AND u.deleted_at <= clock_timestamp() - interval '30 days')
$$;

ALTER FUNCTION app.media_gc_due(workspaces uuid[], only_asset uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.media_gc_take(workspace_id uuid, asset_id uuid, arm text) RETURNS TABLE(object_key text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  was text;
  due boolean;
BEGIN
  PERFORM set_config('app.job_purpose', 'media_gc_take', true);
  PERFORM app.media_caller(media_gc_take.workspace_id, 6, true);
  IF media_gc_take.arm IS NULL OR media_gc_take.arm NOT IN ('pending_upload', 'unreferenced', 'rejected', 'deleted') THEN
    RAISE EXCEPTION 'media_gc_take: the arm is not known' USING ERRCODE = '22023';
  END IF;
  SELECT a.state INTO was FROM app.media_assets AS a
    WHERE a.workspace_id = media_gc_take.workspace_id AND a.id = media_gc_take.asset_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'media: refused' USING ERRCODE = '42501';
  END IF;
  SELECT EXISTS (
    SELECT 1 FROM app.media_gc_due(ARRAY[media_gc_take.workspace_id], media_gc_take.asset_id) AS d
      WHERE d.arm = media_gc_take.arm) INTO due;
  IF due AND media_gc_take.arm <> 'deleted' THEN
    PERFORM app.media_advance(media_gc_take.workspace_id, media_gc_take.asset_id, was, 'deleted', NULL, NULL);
  END IF;
  IF due THEN
    RETURN QUERY
      SELECT k.object_key FROM (
        SELECT a.object_key, 0 AS ord, ''::text AS profile FROM app.media_assets AS a
          WHERE a.workspace_id = media_gc_take.workspace_id AND a.id = media_gc_take.asset_id
        UNION ALL
        SELECT d.object_key, 1, d.profile FROM app.media_derivatives AS d
          WHERE d.workspace_id = media_gc_take.workspace_id AND d.media_id = media_gc_take.asset_id
      ) AS k ORDER BY k.ord, k.profile;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.media_gc_take(workspace_id uuid, asset_id uuid, arm text) OWNER TO shoutory_definer;

CREATE FUNCTION app.media_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF (NEW.sha256 IS DISTINCT FROM OLD.sha256 OR NEW.object_key IS DISTINCT FROM OLD.object_key)
     AND OLD.state <> (CASE TG_TABLE_NAME WHEN 'media_assets' THEN 'pending_upload' ELSE 'pending' END) THEN
    RAISE EXCEPTION 'media: an original is immutable' USING ERRCODE = 'SH409';
  END IF;
  RETURN NEW;
END
$$;

ALTER FUNCTION app.media_guard() OWNER TO shoutory_definer;

CREATE FUNCTION app.media_held(p_ws uuid, p_version uuid) RETURNS boolean
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $_$
  SELECT EXISTS (
    SELECT 1 FROM app.post_versions AS pv
      CROSS JOIN LATERAL jsonb_object_keys(CASE WHEN jsonb_typeof(pv.snapshot -> 'resolved' -> 'media') = 'object'
        THEN pv.snapshot -> 'resolved' -> 'media' ELSE '{}'::jsonb END) AS m (media_id)
      LEFT JOIN app.media_assets AS a ON a.workspace_id = p_ws
        AND a.id = CASE WHEN m.media_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
          THEN m.media_id::uuid END
      WHERE pv.workspace_id = p_ws AND pv.id = p_version AND a.state IS DISTINCT FROM 'ready')
$_$;

ALTER FUNCTION app.media_held(p_ws uuid, p_version uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.media_mark_unreferenced(lim integer) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  ws uuid[];
  changed integer;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' THEN
    RAISE EXCEPTION 'media: refused' USING ERRCODE = '42501';
  END IF;
  IF media_mark_unreferenced.lim IS NULL OR media_mark_unreferenced.lim NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'media_mark_unreferenced: the limit is 1 to 500' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'media_mark_unreferenced', true);
  ws := CASE WHEN cardinality(app.ws_ids()) = 0 THEN NULL ELSE app.ws_ids() END;
  WITH unused AS (
    SELECT u.workspace_id, u.asset_id FROM app.media_unused(ws, NULL) AS u WHERE u.state = 'ready'
  ), due AS (
    SELECT a.workspace_id, a.id, a.unreferenced_since IS NULL AS starts FROM app.media_assets AS a
      WHERE (ws IS NULL OR a.workspace_id = ANY (ws)) AND a.state = 'ready'
        AND (a.unreferenced_since IS NULL) = EXISTS (
          SELECT 1 FROM unused AS u WHERE u.workspace_id = a.workspace_id AND u.asset_id = a.id)
      ORDER BY a.id LIMIT media_mark_unreferenced.lim
      FOR UPDATE OF a SKIP LOCKED
  )
  UPDATE app.media_assets AS a SET unreferenced_since = CASE WHEN d.starts THEN clock_timestamp() END
    FROM due AS d WHERE a.workspace_id = d.workspace_id AND a.id = d.id;
  GET DIAGNOSTICS changed = ROW_COUNT;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN changed;
END
$$;

ALTER FUNCTION app.media_mark_unreferenced(lim integer) OWNER TO shoutory_definer;

CREATE FUNCTION app.media_mark_uploaded(workspace_id uuid, asset_id uuid, digest bytea, byte_size bigint, mime text) RETURNS TABLE(outcome text, live_id uuid)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  was text;
  existing uuid;
  declared bigint;
BEGIN
  PERFORM set_config('app.job_purpose', 'media_mark_uploaded', true);
  PERFORM app.media_caller(media_mark_uploaded.workspace_id, 3, false);
  SELECT a.state INTO was FROM app.media_assets AS a
    WHERE a.workspace_id = media_mark_uploaded.workspace_id AND a.id = media_mark_uploaded.asset_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'media: refused' USING ERRCODE = '42501';
  END IF;
  IF was <> 'pending_upload' THEN
    RAISE EXCEPTION 'media_mark_uploaded: the asset is not a pending upload' USING ERRCODE = 'SH409';
  END IF;
  IF media_mark_uploaded.digest IS NULL OR octet_length(media_mark_uploaded.digest) <> 32 THEN
    RAISE EXCEPTION 'media_mark_uploaded: the hash must be 32 bytes' USING ERRCODE = '22023';
  END IF;
  SELECT u.declared_size INTO declared FROM app.media_uploads AS u
    WHERE u.workspace_id = media_mark_uploaded.workspace_id AND u.media_id = media_mark_uploaded.asset_id
      AND u.completed_at IS NULL;
  IF media_mark_uploaded.byte_size > declared THEN
    RAISE EXCEPTION 'media_mark_uploaded: too_large' USING ERRCODE = 'SH422';
  END IF;
  BEGIN
    UPDATE app.media_assets AS a SET sha256 = media_mark_uploaded.digest, byte_size = media_mark_uploaded.byte_size,
        mime = media_mark_uploaded.mime, state = 'uploaded'
      WHERE a.workspace_id = media_mark_uploaded.workspace_id AND a.id = media_mark_uploaded.asset_id;
    existing := media_mark_uploaded.asset_id;
    outcome := 'ok';
  EXCEPTION WHEN unique_violation THEN
    SELECT a.id INTO existing FROM app.media_assets AS a
      WHERE a.workspace_id = media_mark_uploaded.workspace_id AND a.sha256 = media_mark_uploaded.digest
        AND a.state IN ('uploaded', 'scanning', 'processing', 'ready') ORDER BY a.created_at LIMIT 1;
    -- The live asset was deleted between the violation and this read: the caller retries.
    IF NOT FOUND THEN
      RAISE EXCEPTION 'media_mark_uploaded: the live asset is gone, try again' USING ERRCODE = 'SH409';
    END IF;
    UPDATE app.media_assets AS a SET state = 'deleted', deleted_at = clock_timestamp()
      WHERE a.workspace_id = media_mark_uploaded.workspace_id AND a.id = media_mark_uploaded.asset_id;
    outcome := 'duplicate';
  END;
  UPDATE app.media_uploads AS u SET completed_at = clock_timestamp()
    WHERE u.workspace_id = media_mark_uploaded.workspace_id AND u.media_id = media_mark_uploaded.asset_id
      AND u.completed_at IS NULL;
  IF outcome = 'ok' THEN
    INSERT INTO app.outbox (workspace_id, type, payload)
      VALUES (media_mark_uploaded.workspace_id, 'media.uploaded',
        jsonb_build_object('media_id', media_mark_uploaded.asset_id));
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  live_id := existing;
  RETURN NEXT;
END
$$;

ALTER FUNCTION app.media_mark_uploaded(workspace_id uuid, asset_id uuid, digest bytea, byte_size bigint, mime text) OWNER TO shoutory_definer;

CREATE FUNCTION app.media_object_removed(workspace_id uuid, asset_id uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  was text;
BEGIN
  PERFORM set_config('app.job_purpose', 'media_object_removed', true);
  PERFORM app.media_caller(media_object_removed.workspace_id, 6, true);
  SELECT a.state INTO was FROM app.media_assets AS a
    WHERE a.workspace_id = media_object_removed.workspace_id AND a.id = media_object_removed.asset_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'media: refused' USING ERRCODE = '42501';
  END IF;
  IF was <> 'deleted' THEN
    RAISE EXCEPTION 'media_object_removed: only a deleted asset has its object removed' USING ERRCODE = 'SH409';
  END IF;
  UPDATE app.media_assets AS a SET object_removed_at = coalesce(a.object_removed_at, clock_timestamp())
    WHERE a.workspace_id = media_object_removed.workspace_id AND a.id = media_object_removed.asset_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.media_object_removed(workspace_id uuid, asset_id uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.media_register(workspace_id uuid, file_name text, mime text, source text, source_ref text, multipart_upload_id text, part_size integer, declared_size bigint, workspace_max_bytes bigint) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  new_id constant uuid := uuidv7();
  ws constant uuid := media_register.workspace_id;
BEGIN
  PERFORM set_config('app.job_purpose', 'media_register', true);
  PERFORM app.media_caller(ws, 3, false);
  IF media_register.declared_size IS NULL OR media_register.declared_size NOT BETWEEN 1 AND 5368709120 THEN
    RAISE EXCEPTION 'media_register: a size of 1 byte to 5 GiB is required' USING ERRCODE = '22023';
  END IF;
  -- The workspace row lock orders concurrent registers, so each count sees the bytes the one before it promised.
  PERFORM 1 FROM app.workspaces AS w WHERE w.id = ws FOR NO KEY UPDATE;
  IF (SELECT count(*) FROM app.media_assets AS a WHERE a.workspace_id = ws AND a.state = 'pending_upload') >= 100 THEN
    RAISE EXCEPTION 'media_register: at most 100 pending uploads' USING ERRCODE = '53400';
  END IF;
  IF media_register.workspace_max_bytes IS NOT NULL
     -- A deleted duplicate keeps its object on disk with no stored size, so its declared size stands in.
     AND (SELECT coalesce(sum(coalesce(a.byte_size, (SELECT max(u.declared_size) FROM app.media_uploads AS u
            WHERE u.workspace_id = ws AND u.media_id = a.id))), 0) FROM app.media_assets AS a
          WHERE a.workspace_id = ws AND (a.state IN ('uploaded', 'scanning', 'processing', 'ready')
            OR (a.state = 'deleted' AND a.object_removed_at IS NULL)))
       + (SELECT coalesce(sum(d.byte_size), 0) FROM app.media_derivatives AS d
          WHERE d.workspace_id = ws AND d.state = 'ready')
       + (SELECT coalesce(sum(u.declared_size), 0) FROM app.media_uploads AS u
          JOIN app.media_assets AS a ON a.workspace_id = u.workspace_id AND a.id = u.media_id
          WHERE u.workspace_id = ws AND a.state = 'pending_upload')
       + media_register.declared_size > media_register.workspace_max_bytes THEN
    RAISE EXCEPTION 'media_register: storage_full' USING ERRCODE = 'SH422';
  END IF;
  INSERT INTO app.media_assets (id, workspace_id, object_key, file_name, mime, source, source_ref, created_by)
    VALUES (new_id, ws, 'ws/' || ws::text || '/' || new_id::text || '/1/original', media_register.file_name,
      media_register.mime, media_register.source, media_register.source_ref, app.principal_id());
  INSERT INTO app.media_uploads (workspace_id, media_id, multipart_upload_id, part_size, declared_size, expires_at)
    VALUES (ws, new_id, media_register.multipart_upload_id, media_register.part_size, media_register.declared_size,
      clock_timestamp() + interval '24 hours');
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN new_id;
END
$$;

ALTER FUNCTION app.media_register(workspace_id uuid, file_name text, mime text, source text, source_ref text, multipart_upload_id text, part_size integer, declared_size bigint, workspace_max_bytes bigint) OWNER TO shoutory_definer;

CREATE FUNCTION app.media_set_metadata(workspace_id uuid, asset_id uuid, file_name text, tags text[], in_library boolean) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  was text;
BEGIN
  PERFORM set_config('app.job_purpose', 'media_set_metadata', true);
  PERFORM app.media_caller(media_set_metadata.workspace_id, 3, false);
  SELECT a.state INTO was FROM app.media_assets AS a
    WHERE a.workspace_id = media_set_metadata.workspace_id AND a.id = media_set_metadata.asset_id FOR UPDATE;
  IF NOT FOUND OR was = 'deleted' THEN
    RAISE EXCEPTION 'media: refused' USING ERRCODE = '42501';
  END IF;
  IF was = 'rejected' AND media_set_metadata.in_library THEN
    RAISE EXCEPTION 'media_set_metadata: not_ready' USING ERRCODE = 'SH409';
  END IF;
  UPDATE app.media_assets AS a SET file_name = coalesce(media_set_metadata.file_name, a.file_name),
      tags = coalesce(media_set_metadata.tags, a.tags), in_library = coalesce(media_set_metadata.in_library, a.in_library),
      unreferenced_since = CASE WHEN media_set_metadata.in_library THEN NULL ELSE a.unreferenced_since END
    WHERE a.workspace_id = media_set_metadata.workspace_id AND a.id = media_set_metadata.asset_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.media_set_metadata(workspace_id uuid, asset_id uuid, file_name text, tags text[], in_library boolean) OWNER TO shoutory_definer;

CREATE FUNCTION app.media_set_multipart(workspace_id uuid, asset_id uuid, upload_id text, digest bytea, byte_size bigint) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  was text;
  have record;
BEGIN
  PERFORM set_config('app.job_purpose', 'media_set_multipart', true);
  PERFORM app.media_caller(media_set_multipart.workspace_id, 3, false);
  IF media_set_multipart.upload_id IS NULL OR char_length(media_set_multipart.upload_id) NOT BETWEEN 1 AND 1024
     OR media_set_multipart.digest IS NULL OR octet_length(media_set_multipart.digest) <> 32
     OR media_set_multipart.byte_size IS NULL OR media_set_multipart.byte_size NOT BETWEEN 1 AND 5368709120 THEN
    RAISE EXCEPTION 'media_set_multipart: the upload id, a 32-byte digest and a size of 1 byte to 5 GiB are required'
      USING ERRCODE = '22023';
  END IF;
  SELECT a.state INTO was FROM app.media_assets AS a
    WHERE a.workspace_id = media_set_multipart.workspace_id AND a.id = media_set_multipart.asset_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'media: refused' USING ERRCODE = '42501';
  END IF;
  IF was <> 'pending_upload' THEN
    RAISE EXCEPTION 'media_set_multipart: the asset is not a pending upload' USING ERRCODE = 'SH409';
  END IF;
  SELECT u.multipart_upload_id, u.declared_sha256, u.declared_size INTO have FROM app.media_uploads AS u
    WHERE u.workspace_id = media_set_multipart.workspace_id AND u.media_id = media_set_multipart.asset_id
      AND u.completed_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'media_set_multipart: there is no open upload session' USING ERRCODE = 'SH409';
  END IF;
  IF have.multipart_upload_id IS NULL THEN
    UPDATE app.media_uploads AS u SET multipart_upload_id = media_set_multipart.upload_id,
        declared_sha256 = media_set_multipart.digest, declared_size = media_set_multipart.byte_size
      WHERE u.workspace_id = media_set_multipart.workspace_id AND u.media_id = media_set_multipart.asset_id;
  ELSIF have.multipart_upload_id <> media_set_multipart.upload_id
     OR have.declared_sha256 IS DISTINCT FROM media_set_multipart.digest
     OR have.declared_size IS DISTINCT FROM media_set_multipart.byte_size THEN
    RAISE EXCEPTION 'media_set_multipart: the upload is already recorded with other values' USING ERRCODE = 'SH409';
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN media_set_multipart.upload_id;
END
$$;

ALTER FUNCTION app.media_set_multipart(workspace_id uuid, asset_id uuid, upload_id text, digest bytea, byte_size bigint) OWNER TO shoutory_definer;

CREATE FUNCTION app.media_unused(workspaces uuid[], only_asset uuid) RETURNS TABLE(workspace_id uuid, asset_id uuid, object_key text, state text, created_at timestamp with time zone, deleted_at timestamp with time zone, object_removed_at timestamp with time zone, unreferenced_since timestamp with time zone)
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  WITH pinned AS (
    SELECT m.workspace_id, m.media_id FROM app.operation_media AS m
      JOIN app.operations AS o ON o.workspace_id = m.workspace_id AND o.id = m.operation_id
      WHERE (media_unused.workspaces IS NULL OR m.workspace_id = ANY (media_unused.workspaces))
        AND (media_unused.only_asset IS NULL OR m.media_id = media_unused.only_asset)
        AND (o.state NOT IN ('published', 'failed', 'cancelled', 'missed', 'superseded_after_unknown_outcome')
          OR (o.state = 'superseded_after_unknown_outcome'
            AND (o.unverified_until IS NULL OR o.unverified_until > clock_timestamp())))
  )
  SELECT a.workspace_id, a.id, a.object_key, a.state, a.created_at, a.deleted_at, a.object_removed_at,
      a.unreferenced_since
    FROM app.media_assets AS a
    WHERE (media_unused.workspaces IS NULL OR a.workspace_id = ANY (media_unused.workspaces))
      AND (media_unused.only_asset IS NULL OR a.id = media_unused.only_asset)
      AND NOT a.in_library
      AND NOT EXISTS (SELECT 1 FROM app.post_media AS pm WHERE pm.workspace_id = a.workspace_id AND pm.media_id = a.id)
      AND NOT EXISTS (SELECT 1 FROM pinned AS p WHERE p.workspace_id = a.workspace_id AND p.media_id = a.id)
      AND NOT EXISTS (SELECT 1 FROM app.workspaces AS w WHERE w.id = a.workspace_id AND w.avatar = a.id)
      AND NOT EXISTS (SELECT 1 FROM app.organization_branding AS ob
        WHERE ob.logo_workspace_id = a.workspace_id AND ob.logo_media_id = a.id)
      AND NOT EXISTS (SELECT 1 FROM app.workspace_branding AS wb
        WHERE wb.workspace_id = a.workspace_id AND wb.logo_media_id = a.id)
$$;

ALTER FUNCTION app.media_unused(workspaces uuid[], only_asset uuid) OWNER TO shoutory_definer;

RESET ROLE;
CREATE TABLE app.media_assets (
    id uuid DEFAULT uuidv7() NOT NULL,
    workspace_id uuid NOT NULL,
    object_key text NOT NULL,
    file_name text NOT NULL,
    mime text,
    byte_size bigint,
    width integer,
    height integer,
    duration_ms integer,
    codec_facts jsonb,
    sha256 bytea,
    state text DEFAULT 'pending_upload'::text NOT NULL,
    reject_reason text,
    in_library boolean DEFAULT false NOT NULL,
    tags text[] DEFAULT '{}'::text[] NOT NULL,
    source text NOT NULL,
    source_ref text,
    created_by uuid NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    deleted_at timestamp with time zone,
    object_removed_at timestamp with time zone,
    unreferenced_since timestamp with time zone,
    CONSTRAINT media_assets_byte_size_check CHECK ((byte_size > 0)),
    CONSTRAINT media_assets_codec_facts_check CHECK ((octet_length((codec_facts)::text) <= 16384)),
    CONSTRAINT media_assets_duration_ms_check CHECK ((duration_ms > 0)),
    CONSTRAINT media_assets_file_name_check CHECK (((char_length(file_name) >= 1) AND (char_length(file_name) <= 255))),
    CONSTRAINT media_assets_height_check CHECK ((height > 0)),
    CONSTRAINT media_assets_key_prefix_check CHECK ((object_key ~~ (('ws/'::text || (workspace_id)::text) || '/%'::text))),
    CONSTRAINT media_assets_live_hash_check CHECK (((state <> ALL (ARRAY['uploaded'::text, 'scanning'::text, 'processing'::text, 'ready'::text])) OR (sha256 IS NOT NULL))),
    CONSTRAINT media_assets_mime_check CHECK (((char_length(mime) >= 1) AND (char_length(mime) <= 255))),
    CONSTRAINT media_assets_object_key_check CHECK ((char_length(object_key) <= 512)),
    CONSTRAINT media_assets_reject_reason_check CHECK ((char_length(reject_reason) <= 200)),
    CONSTRAINT media_assets_sha256_check CHECK ((octet_length(sha256) = 32)),
    CONSTRAINT media_assets_source_check CHECK ((source = ANY (ARRAY['upload'::text, 'url_import'::text, 'ai'::text, 'editor'::text]))),
    CONSTRAINT media_assets_source_ref_check CHECK (((char_length(source_ref) >= 1) AND (char_length(source_ref) <= 256))),
    CONSTRAINT media_assets_state_check CHECK ((state = ANY (ARRAY['pending_upload'::text, 'uploaded'::text, 'scanning'::text, 'processing'::text, 'ready'::text, 'rejected'::text, 'deleted'::text]))),
    CONSTRAINT media_assets_tags_check CHECK (((cardinality(tags) <= 32) AND (array_position(tags, ''::text) IS NULL) AND (array_position(tags, NULL::text) IS NULL) AND (array_to_string(tags, ''::text) ~ '^[^]{0,64}([^]{0,64}){0,31}$'::text))),
    CONSTRAINT media_assets_width_check CHECK ((width > 0))
);

ALTER TABLE ONLY app.media_assets FORCE ROW LEVEL SECURITY;

ALTER TABLE app.media_assets OWNER TO shoutory_owner;

CREATE TABLE app.media_derivatives (
    id uuid DEFAULT uuidv7() NOT NULL,
    workspace_id uuid NOT NULL,
    media_id uuid NOT NULL,
    profile text NOT NULL,
    object_key text NOT NULL,
    state text DEFAULT 'pending'::text NOT NULL,
    sha256 bytea,
    byte_size bigint,
    error text,
    CONSTRAINT media_derivatives_byte_size_check CHECK ((byte_size > 0)),
    CONSTRAINT media_derivatives_error_check CHECK ((char_length(error) <= 500)),
    CONSTRAINT media_derivatives_key_prefix_check CHECK ((object_key ~~ (('ws/'::text || (workspace_id)::text) || '/%'::text))),
    CONSTRAINT media_derivatives_object_key_check CHECK ((char_length(object_key) <= 512)),
    CONSTRAINT media_derivatives_profile_check CHECK (((char_length(profile) >= 1) AND (char_length(profile) <= 64))),
    CONSTRAINT media_derivatives_sha256_check CHECK ((octet_length(sha256) = 32)),
    CONSTRAINT media_derivatives_state_check CHECK ((state = ANY (ARRAY['pending'::text, 'ready'::text, 'failed'::text])))
);

ALTER TABLE ONLY app.media_derivatives FORCE ROW LEVEL SECURITY;

ALTER TABLE app.media_derivatives OWNER TO shoutory_owner;

CREATE TABLE app.media_uploads (
    id uuid DEFAULT uuidv7() NOT NULL,
    workspace_id uuid NOT NULL,
    media_id uuid NOT NULL,
    multipart_upload_id text,
    part_size integer,
    expires_at timestamp with time zone NOT NULL,
    completed_at timestamp with time zone,
    declared_sha256 bytea,
    declared_size bigint,
    CONSTRAINT media_uploads_multipart_upload_id_check CHECK (((char_length(multipart_upload_id) >= 1) AND (char_length(multipart_upload_id) <= 1024))),
    CONSTRAINT media_uploads_part_size_check CHECK ((part_size > 0))
);

ALTER TABLE ONLY app.media_uploads FORCE ROW LEVEL SECURITY;

ALTER TABLE app.media_uploads OWNER TO shoutory_owner;

ALTER TABLE ONLY app.media_assets
    ADD CONSTRAINT media_assets_object_key_key UNIQUE (workspace_id, object_key);

ALTER TABLE ONLY app.media_assets
    ADD CONSTRAINT media_assets_pkey PRIMARY KEY (id);

ALTER TABLE ONLY app.media_assets
    ADD CONSTRAINT media_assets_workspace_id_key UNIQUE (workspace_id, id);

ALTER TABLE ONLY app.media_derivatives
    ADD CONSTRAINT media_derivatives_object_key_key UNIQUE (workspace_id, object_key);

ALTER TABLE ONLY app.media_derivatives
    ADD CONSTRAINT media_derivatives_pkey PRIMARY KEY (id);

ALTER TABLE ONLY app.media_derivatives
    ADD CONSTRAINT media_derivatives_profile_key UNIQUE (workspace_id, media_id, profile);

ALTER TABLE ONLY app.media_derivatives
    ADD CONSTRAINT media_derivatives_workspace_id_key UNIQUE (workspace_id, id);

ALTER TABLE ONLY app.media_uploads
    ADD CONSTRAINT media_uploads_pkey PRIMARY KEY (id);

CREATE UNIQUE INDEX media_assets_live_hash_key ON app.media_assets USING btree (workspace_id, sha256) WHERE (state = ANY (ARRAY['uploaded'::text, 'scanning'::text, 'processing'::text, 'ready'::text]));

CREATE TRIGGER media_assets_guard BEFORE UPDATE OF sha256, object_key ON app.media_assets FOR EACH ROW EXECUTE FUNCTION app.media_guard();

CREATE TRIGGER media_derivatives_guard BEFORE UPDATE OF sha256, object_key ON app.media_derivatives FOR EACH ROW EXECUTE FUNCTION app.media_guard();

ALTER TABLE ONLY app.media_assets
    ADD CONSTRAINT media_assets_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES app.workspaces(id);

ALTER TABLE ONLY app.media_derivatives
    ADD CONSTRAINT media_derivatives_workspace_id_media_id_fkey FOREIGN KEY (workspace_id, media_id) REFERENCES app.media_assets(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY app.media_uploads
    ADD CONSTRAINT media_uploads_workspace_id_media_id_fkey FOREIGN KEY (workspace_id, media_id) REFERENCES app.media_assets(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY app.workspaces
    ADD CONSTRAINT workspaces_avatar_fkey FOREIGN KEY (id, avatar) REFERENCES app.media_assets(workspace_id, id);

CREATE POLICY admit_due_targets_select ON app.media_assets FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'admit_due_targets'::text));

CREATE POLICY evergreen_pool_preview_select ON app.media_assets FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'evergreen_pool_preview'::text));

CREATE POLICY evergreen_pools_page_select ON app.media_assets FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'evergreen_pools_page'::text));

CREATE POLICY export_run_select ON app.media_assets FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'export_run'::text));

CREATE POLICY import_media_mark_select ON app.media_assets FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'import_media_mark'::text));

CREATE POLICY import_media_mark_select ON app.media_uploads FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'import_media_mark'::text));

CREATE POLICY import_media_mark_update ON app.media_assets FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'import_media_mark'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'import_media_mark'::text));

CREATE POLICY import_media_mark_update ON app.media_uploads FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'import_media_mark'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'import_media_mark'::text));

CREATE POLICY import_media_register_insert ON app.media_assets FOR INSERT TO shoutory_definer WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'import_media_register'::text));

CREATE POLICY import_media_register_insert ON app.media_uploads FOR INSERT TO shoutory_definer WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'import_media_register'::text));

CREATE POLICY import_media_register_select ON app.media_assets FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'import_media_register'::text));

CREATE POLICY import_media_register_select ON app.media_derivatives FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'import_media_register'::text));

CREATE POLICY import_media_register_select ON app.media_uploads FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'import_media_register'::text));

CREATE POLICY import_row_edit_select ON app.media_assets FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'import_row_edit'::text));

CREATE POLICY mail_branding_select ON app.media_assets FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'mail_branding'::text));

CREATE POLICY mail_branding_select ON app.media_derivatives FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'mail_branding'::text));

CREATE POLICY media_advance_select ON app.media_assets FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'media_advance'::text));

CREATE POLICY media_advance_update ON app.media_assets FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'media_advance'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'media_advance'::text));

ALTER TABLE app.media_assets ENABLE ROW LEVEL SECURITY;

CREATE POLICY media_delete_select ON app.media_assets FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'media_delete'::text));

CREATE POLICY media_delete_update ON app.media_assets FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'media_delete'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'media_delete'::text));

CREATE POLICY media_derivative_put_insert ON app.media_derivatives FOR INSERT TO shoutory_definer WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'media_derivative_put'::text));

CREATE POLICY media_derivative_put_select ON app.media_assets FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'media_derivative_put'::text));

CREATE POLICY media_derivative_put_select ON app.media_derivatives FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'media_derivative_put'::text));

CREATE POLICY media_derivative_put_update ON app.media_assets FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'media_derivative_put'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'media_derivative_put'::text));

CREATE POLICY media_derivative_put_update ON app.media_derivatives FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'media_derivative_put'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'media_derivative_put'::text));

ALTER TABLE app.media_derivatives ENABLE ROW LEVEL SECURITY;

CREATE POLICY media_gc_candidates_select ON app.media_assets FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'media_gc_candidates'::text));

CREATE POLICY media_gc_take_select ON app.media_assets FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'media_gc_take'::text));

CREATE POLICY media_gc_take_select ON app.media_derivatives FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'media_gc_take'::text));

CREATE POLICY media_gc_take_update ON app.media_assets FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'media_gc_take'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'media_gc_take'::text));

CREATE POLICY media_mark_unreferenced_select ON app.media_assets FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'media_mark_unreferenced'::text));

CREATE POLICY media_mark_unreferenced_update ON app.media_assets FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'media_mark_unreferenced'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'media_mark_unreferenced'::text));

CREATE POLICY media_mark_uploaded_select ON app.media_assets FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'media_mark_uploaded'::text));

CREATE POLICY media_mark_uploaded_select ON app.media_uploads FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'media_mark_uploaded'::text));

CREATE POLICY media_mark_uploaded_update ON app.media_assets FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'media_mark_uploaded'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'media_mark_uploaded'::text));

CREATE POLICY media_mark_uploaded_update ON app.media_uploads FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'media_mark_uploaded'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'media_mark_uploaded'::text));

CREATE POLICY media_object_removed_select ON app.media_assets FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'media_object_removed'::text));

CREATE POLICY media_object_removed_update ON app.media_assets FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'media_object_removed'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'media_object_removed'::text));

CREATE POLICY media_register_insert ON app.media_assets FOR INSERT TO shoutory_definer WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'media_register'::text));

CREATE POLICY media_register_insert ON app.media_uploads FOR INSERT TO shoutory_definer WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'media_register'::text));

CREATE POLICY media_register_select ON app.media_assets FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'media_register'::text));

CREATE POLICY media_register_select ON app.media_derivatives FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'media_register'::text));

CREATE POLICY media_register_select ON app.media_uploads FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'media_register'::text));

CREATE POLICY media_set_metadata_select ON app.media_assets FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'media_set_metadata'::text));

CREATE POLICY media_set_metadata_update ON app.media_assets FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'media_set_metadata'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'media_set_metadata'::text));

CREATE POLICY media_set_multipart_select ON app.media_assets FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'media_set_multipart'::text));

CREATE POLICY media_set_multipart_select ON app.media_uploads FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'media_set_multipart'::text));

CREATE POLICY media_set_multipart_update ON app.media_assets FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'media_set_multipart'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'media_set_multipart'::text));

CREATE POLICY media_set_multipart_update ON app.media_uploads FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'media_set_multipart'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'media_set_multipart'::text));

ALTER TABLE app.media_uploads ENABLE ROW LEVEL SECURITY;

CREATE POLICY notice_candidates_select ON app.media_assets FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'notice_candidates'::text));

CREATE POLICY operation_media_lock_select ON app.media_assets FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'operation_media_lock'::text));

CREATE POLICY operation_media_lock_select ON app.media_derivatives FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'operation_media_lock'::text));

CREATE POLICY operation_media_lock_update ON app.media_assets FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'operation_media_lock'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'operation_media_lock'::text));

CREATE POLICY operation_media_pin_select ON app.media_assets FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'operation_media_pin'::text));

CREATE POLICY operation_media_pin_select ON app.media_derivatives FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'operation_media_pin'::text));

CREATE POLICY organization_branding_save_select ON app.media_assets FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'organization_branding_save'::text));

CREATE POLICY organization_branding_save_select ON app.media_derivatives FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'organization_branding_save'::text));

CREATE POLICY organization_branding_save_update ON app.media_assets FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'organization_branding_save'::text)) WITH CHECK (false);

CREATE POLICY portal_restrictive ON app.media_assets AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY portal_restrictive ON app.media_derivatives AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY portal_restrictive ON app.media_uploads AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY portal_session_select ON app.media_assets FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'portal_session'::text));

CREATE POLICY portal_session_select ON app.media_derivatives FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'portal_session'::text));

CREATE POLICY post_apply_draft_select ON app.media_assets FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'post_apply_draft'::text));

CREATE POLICY post_apply_draft_update ON app.media_assets FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'post_apply_draft'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'post_apply_draft'::text));

CREATE POLICY post_media_guard_select ON app.media_assets FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'post_media_guard'::text));

CREATE POLICY post_media_guard_update ON app.media_assets FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'post_media_guard'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'post_media_guard'::text));

CREATE POLICY purge_expired_delete ON app.media_uploads FOR DELETE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'purge_expired'::text));

CREATE POLICY purge_expired_select ON app.media_uploads FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'purge_expired'::text));

CREATE POLICY purge_rows_delete ON app.media_assets FOR DELETE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'purge_rows'::text));

CREATE POLICY purge_rows_delete ON app.media_derivatives FOR DELETE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'purge_rows'::text));

CREATE POLICY purge_rows_delete ON app.media_uploads FOR DELETE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'purge_rows'::text));

CREATE POLICY purge_rows_select ON app.media_assets FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'purge_rows'::text));

CREATE POLICY purge_rows_select ON app.media_derivatives FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'purge_rows'::text));

CREATE POLICY purge_rows_select ON app.media_uploads FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'purge_rows'::text));

CREATE POLICY share_branding_select ON app.media_assets FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'share_branding'::text));

CREATE POLICY share_branding_select ON app.media_derivatives FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'share_branding'::text));

CREATE POLICY share_session_select ON app.media_assets FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'share_session'::text));

CREATE POLICY share_session_select ON app.media_derivatives FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'share_session'::text));

CREATE POLICY w_delete ON app.media_assets FOR DELETE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_delete ON app.media_derivatives FOR DELETE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_delete ON app.media_uploads FOR DELETE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_insert ON app.media_assets FOR INSERT TO shoutory_app, shoutory_worker WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_insert ON app.media_derivatives FOR INSERT TO shoutory_app, shoutory_worker WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_insert ON app.media_uploads FOR INSERT TO shoutory_app, shoutory_worker WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_select ON app.media_assets FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

CREATE POLICY w_select ON app.media_derivatives FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

CREATE POLICY w_select ON app.media_uploads FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

CREATE POLICY w_update ON app.media_assets FOR UPDATE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])))) WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_update ON app.media_derivatives FOR UPDATE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])))) WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_update ON app.media_uploads FOR UPDATE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])))) WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY workspace_avatar_set_select ON app.media_assets FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'workspace_avatar_set'::text));

CREATE POLICY workspace_avatar_set_update ON app.media_assets FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'workspace_avatar_set'::text)) WITH CHECK ((( SELECT app.job_purpose() AS job_purpose) = 'workspace_avatar_set'::text));

CREATE POLICY workspace_branding_save_select ON app.media_assets FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'workspace_branding_save'::text));

CREATE POLICY workspace_branding_save_select ON app.media_derivatives FOR SELECT TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'workspace_branding_save'::text));

CREATE POLICY workspace_branding_save_update ON app.media_assets FOR UPDATE TO shoutory_definer USING ((( SELECT app.job_purpose() AS job_purpose) = 'workspace_branding_save'::text)) WITH CHECK (false);

SET ROLE shoutory_definer;
REVOKE ALL ON FUNCTION app.media_advance(workspace_id uuid, asset_id uuid, from_state text, to_state text, reject_reason text, facts jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION app.media_advance(workspace_id uuid, asset_id uuid, from_state text, to_state text, reject_reason text, facts jsonb) TO shoutory_app;
GRANT ALL ON FUNCTION app.media_advance(workspace_id uuid, asset_id uuid, from_state text, to_state text, reject_reason text, facts jsonb) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.media_caller(workspace_id uuid, min_rank integer, job_ok boolean) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.media_delete(workspace_id uuid, asset_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.media_delete(workspace_id uuid, asset_id uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.media_derivative_put(workspace_id uuid, asset_id uuid, profile text, state text, digest bytea, byte_size bigint, error text) FROM PUBLIC;
GRANT ALL ON FUNCTION app.media_derivative_put(workspace_id uuid, asset_id uuid, profile text, state text, digest bytea, byte_size bigint, error text) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.media_gc_candidates(lim integer, after_asset uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.media_gc_candidates(lim integer, after_asset uuid) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.media_gc_due(workspaces uuid[], only_asset uuid) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.media_gc_take(workspace_id uuid, asset_id uuid, arm text) FROM PUBLIC;
GRANT ALL ON FUNCTION app.media_gc_take(workspace_id uuid, asset_id uuid, arm text) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.media_guard() FROM PUBLIC;

REVOKE ALL ON FUNCTION app.media_held(p_ws uuid, p_version uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.media_held(p_ws uuid, p_version uuid) TO shoutory_app;
GRANT ALL ON FUNCTION app.media_held(p_ws uuid, p_version uuid) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.media_mark_unreferenced(lim integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.media_mark_unreferenced(lim integer) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.media_mark_uploaded(workspace_id uuid, asset_id uuid, digest bytea, byte_size bigint, mime text) FROM PUBLIC;
GRANT ALL ON FUNCTION app.media_mark_uploaded(workspace_id uuid, asset_id uuid, digest bytea, byte_size bigint, mime text) TO shoutory_app;

REVOKE ALL ON FUNCTION app.media_object_removed(workspace_id uuid, asset_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.media_object_removed(workspace_id uuid, asset_id uuid) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.media_register(workspace_id uuid, file_name text, mime text, source text, source_ref text, multipart_upload_id text, part_size integer, declared_size bigint, workspace_max_bytes bigint) FROM PUBLIC;
GRANT ALL ON FUNCTION app.media_register(workspace_id uuid, file_name text, mime text, source text, source_ref text, multipart_upload_id text, part_size integer, declared_size bigint, workspace_max_bytes bigint) TO shoutory_app;

REVOKE ALL ON FUNCTION app.media_set_metadata(workspace_id uuid, asset_id uuid, file_name text, tags text[], in_library boolean) FROM PUBLIC;
GRANT ALL ON FUNCTION app.media_set_metadata(workspace_id uuid, asset_id uuid, file_name text, tags text[], in_library boolean) TO shoutory_app;

REVOKE ALL ON FUNCTION app.media_set_multipart(workspace_id uuid, asset_id uuid, upload_id text, digest bytea, byte_size bigint) FROM PUBLIC;
GRANT ALL ON FUNCTION app.media_set_multipart(workspace_id uuid, asset_id uuid, upload_id text, digest bytea, byte_size bigint) TO shoutory_app;

REVOKE ALL ON FUNCTION app.media_unused(workspaces uuid[], only_asset uuid) FROM PUBLIC;

RESET ROLE;
GRANT SELECT ON TABLE app.media_assets TO shoutory_app;
GRANT SELECT ON TABLE app.media_assets TO shoutory_worker;
GRANT SELECT,INSERT,DELETE ON TABLE app.media_assets TO shoutory_definer;

GRANT SELECT(id) ON TABLE app.media_assets TO shoutory_worker;

GRANT SELECT(workspace_id) ON TABLE app.media_assets TO shoutory_worker;

GRANT UPDATE(file_name) ON TABLE app.media_assets TO shoutory_definer;

GRANT UPDATE(mime) ON TABLE app.media_assets TO shoutory_definer;
GRANT SELECT(mime) ON TABLE app.media_assets TO shoutory_worker;

GRANT UPDATE(byte_size) ON TABLE app.media_assets TO shoutory_definer;

GRANT UPDATE(width) ON TABLE app.media_assets TO shoutory_definer;
GRANT SELECT(width) ON TABLE app.media_assets TO shoutory_worker;

GRANT UPDATE(height) ON TABLE app.media_assets TO shoutory_definer;
GRANT SELECT(height) ON TABLE app.media_assets TO shoutory_worker;

GRANT UPDATE(duration_ms) ON TABLE app.media_assets TO shoutory_definer;
GRANT SELECT(duration_ms) ON TABLE app.media_assets TO shoutory_worker;

GRANT UPDATE(codec_facts) ON TABLE app.media_assets TO shoutory_definer;

GRANT UPDATE(sha256) ON TABLE app.media_assets TO shoutory_definer;
GRANT SELECT(sha256) ON TABLE app.media_assets TO shoutory_worker;

GRANT UPDATE(state) ON TABLE app.media_assets TO shoutory_definer;
GRANT SELECT(state) ON TABLE app.media_assets TO shoutory_worker;

GRANT UPDATE(reject_reason) ON TABLE app.media_assets TO shoutory_definer;

GRANT UPDATE(in_library) ON TABLE app.media_assets TO shoutory_definer;

GRANT UPDATE(tags) ON TABLE app.media_assets TO shoutory_definer;

GRANT UPDATE(deleted_at) ON TABLE app.media_assets TO shoutory_definer;

GRANT UPDATE(object_removed_at) ON TABLE app.media_assets TO shoutory_definer;

GRANT UPDATE(unreferenced_since) ON TABLE app.media_assets TO shoutory_definer;

GRANT SELECT ON TABLE app.media_derivatives TO shoutory_app;
GRANT SELECT ON TABLE app.media_derivatives TO shoutory_worker;
GRANT SELECT,INSERT,DELETE ON TABLE app.media_derivatives TO shoutory_definer;

GRANT SELECT(workspace_id) ON TABLE app.media_derivatives TO shoutory_worker;

GRANT SELECT(media_id) ON TABLE app.media_derivatives TO shoutory_worker;

GRANT SELECT(profile) ON TABLE app.media_derivatives TO shoutory_worker;

GRANT UPDATE(state) ON TABLE app.media_derivatives TO shoutory_definer;
GRANT SELECT(state) ON TABLE app.media_derivatives TO shoutory_worker;

GRANT UPDATE(sha256) ON TABLE app.media_derivatives TO shoutory_definer;

GRANT UPDATE(byte_size) ON TABLE app.media_derivatives TO shoutory_definer;
GRANT SELECT(byte_size) ON TABLE app.media_derivatives TO shoutory_worker;

GRANT UPDATE(error) ON TABLE app.media_derivatives TO shoutory_definer;

GRANT SELECT ON TABLE app.media_uploads TO shoutory_app;
GRANT SELECT ON TABLE app.media_uploads TO shoutory_worker;
GRANT SELECT,INSERT,DELETE ON TABLE app.media_uploads TO shoutory_definer;

GRANT UPDATE(multipart_upload_id) ON TABLE app.media_uploads TO shoutory_definer;

GRANT UPDATE(completed_at) ON TABLE app.media_uploads TO shoutory_definer;

GRANT UPDATE(declared_sha256) ON TABLE app.media_uploads TO shoutory_definer;

GRANT UPDATE(declared_size) ON TABLE app.media_uploads TO shoutory_definer;
