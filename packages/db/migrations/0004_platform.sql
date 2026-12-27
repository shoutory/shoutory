-- shoutory:baseline
-- flags, instance settings, retention, rate buckets, worker liveness, mail and the outbox

SET LOCAL check_function_bodies = false;

SET ROLE shoutory_definer;
CREATE FUNCTION app.admin_codes() RETURNS text[]
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  found text[];
BEGIN
  PERFORM set_config('app.job_purpose', 'admin_codes', true);
  SELECT coalesce(array_agg(p.code ORDER BY p.code), ARRAY[]::text[]) INTO found
    FROM app.permission_codes AS p WHERE NOT p.owner_only;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN found;
END
$$;

ALTER FUNCTION app.admin_codes() OWNER TO shoutory_definer;

CREATE FUNCTION app.bucket_limits(scope text) RETURNS TABLE(capacity integer, refill_seconds integer)
    LANGUAGE sql IMMUTABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  SELECT l.capacity, l.refill_seconds FROM (VALUES
    ('login_account', 100, 86400),
    ('login_known', 10, 8640),
    ('login_ip', 60, 900),
    ('verification_resend', 5, 3600),
    ('signup_invited', 5, 3600),
    ('two_factor', 10, 900),
    ('password_reset', 5, 3600),
    ('email_change', 5, 3600),
    ('totp_code', 1, 90),
    ('link_confirm', 20, 900),
    ('invite', 20, 3600),
    ('invite_accept', 10, 900),
    ('invite_peek', 60, 900),
    ('invite_join', 20, 900),
    ('unsubscribe', 20, 900),
    ('tenant_create', 10, 86400),
    ('connect_start', 10, 600),
    ('connect_callback', 20, 600),
    ('post_autosave', 120, 60),
    ('mention_lookup', 60, 300),
    ('link_card', 30, 600),
    ('shortener_test', 10, 300),
    ('magic_link_send_email', 5, 3600),
    ('magic_link_send_ip', 20, 3600),
    ('magic_link_guess_ip', 10, 900),
    ('portal_ip', 10, 900),
    ('portal_link', 5, 3600),
    ('portal_new_link', 3, 3600),
    ('portal_lock_notice', 1, 86400),
    ('portal_mail', 20, 3600),
    ('portal_read', 120, 3600),
    ('portal_decide', 60, 3600),
    ('portal_comment', 30, 3600),
    ('share_ip', 10, 900),
    ('share_link', 5, 3600),
    ('share_comment', 30, 3600),
    ('connect_link_ip', 30, 3600),
    ('connect_link', 10, 3600),
    ('connect_link_callback', 20, 600),
    ('target_test_message', 10, 300),
    ('sso_discover_ip', 60, 900),
    ('sso_start_ip', 30, 900),
    ('branding_check', 10, 600),
    ('api_key', 600, 60),
    ('api_user', 1200, 60),
    ('session_user', 1200, 60),
    ('ip', 300, 60),
    ('api_validate', 60, 60),
    ('cimd_fetch_ip', 5, 60),
    ('cimd_fetch_host', 10, 60),
    ('cimd_fetch_global', 100, 60),
    ('oauth_register_ip', 10, 3600),
    ('oauth_register_global', 200, 3600),
    ('webhook_test', 10, 300),
    ('webhook_workspace', 60, 300),
    ('oauth_token_ip', 60, 60),
    ('device_code_ip', 10, 600),
    ('device_guess_user', 5, 1800),
    ('device_guess_ip', 20, 1800),
    ('oauth_revoke_ip', 30, 60),
    ('oauth_refused_ip', 1, 3600),
    ('oauth_refused_global', 60, 3600),
    ('oauth_authorize_user', 60, 60),
    ('oauth_authorize_ip', 300, 60)
  ) AS l (name, capacity, refill_seconds) WHERE l.name = scope
$$;

ALTER FUNCTION app.bucket_limits(scope text) OWNER TO shoutory_definer;

CREATE FUNCTION app.bucket_pause(p_key text, p_scope text, p_until timestamp with time zone, p_reason text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $_$
BEGIN
  PERFORM app.ledger_caller();
  PERFORM set_config('app.job_purpose', 'bucket_pause', true);
  IF NOT coalesce(p_scope IN ('account', 'chat', 'webhook', 'instance', 'app') AND p_key ~ '^[0-9a-f]{64}$'
      AND p_until <= clock_timestamp() + interval '24 hours' AND char_length(p_reason) BETWEEN 1 AND 64, false) THEN
    RAISE EXCEPTION 'bucket_pause refuses this scope, key, end or reason' USING ERRCODE = '22023';
  END IF;
  INSERT INTO app.rate_buckets (scope, key, tokens, paused_until, pause_reason)
    VALUES (p_scope, p_key, 'Infinity'::double precision, p_until, p_reason)
    ON CONFLICT ON CONSTRAINT rate_buckets_pkey DO UPDATE SET
      pause_reason = CASE WHEN rate_buckets.paused_until IS NULL OR EXCLUDED.paused_until >= rate_buckets.paused_until
        THEN EXCLUDED.pause_reason ELSE rate_buckets.pause_reason END,
      paused_until = greatest(coalesce(rate_buckets.paused_until, EXCLUDED.paused_until), EXCLUDED.paused_until);
  PERFORM set_config('app.job_purpose', 'ledger', true);
END
$_$;

ALTER FUNCTION app.bucket_pause(p_key text, p_scope text, p_until timestamp with time zone, p_reason text) OWNER TO shoutory_definer;

CREATE FUNCTION app.bucket_policy(scope text) RETURNS TABLE(capacity integer, refill_seconds integer)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
BEGIN
  SELECT l.capacity, l.refill_seconds INTO bucket_policy.capacity, bucket_policy.refill_seconds
    FROM app.bucket_limits(bucket_policy.scope) AS l;
  IF bucket_policy.capacity IS NULL THEN
    RAISE EXCEPTION 'bucket_policy refuses this scope' USING ERRCODE = '22023';
  END IF;
  RETURN NEXT;
END
$$;

ALTER FUNCTION app.bucket_policy(scope text) OWNER TO shoutory_definer;

CREATE FUNCTION app.bucket_take(key text, scope text, cost integer DEFAULT 1) RETURNS TABLE(allowed boolean, remaining integer, retry_after_seconds integer)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $_$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  cap integer;
  span integer;
  have double precision;
  found_row boolean;
BEGIN
  PERFORM set_config('app.job_purpose', 'bucket_take', true);
  SELECT l.capacity, l.refill_seconds INTO cap, span FROM app.bucket_limits(bucket_take.scope) AS l;
  IF cap IS NULL OR bucket_take.key !~ '^[0-9a-f]{64}$'
     OR NOT (bucket_take.cost = 1 OR bucket_take.cost BETWEEN -cap AND -1) THEN
    RAISE EXCEPTION 'bucket_take refuses this scope, key or cost' USING ERRCODE = '22023';
  END IF;
  IF bucket_take.cost = 1 THEN
    INSERT INTO app.rate_buckets (scope, key, tokens) VALUES (bucket_take.scope, bucket_take.key, cap)
      ON CONFLICT ON CONSTRAINT rate_buckets_pkey DO NOTHING;
  END IF;
  SELECT least(cap, b.tokens + greatest(0, extract(epoch FROM clock_timestamp() - b.refilled_at)) * cap / span), true
    INTO have, found_row
    FROM app.rate_buckets AS b
    WHERE b.scope = bucket_take.scope AND b.key = bucket_take.key
    FOR UPDATE;
  IF NOT coalesce(found_row, false) THEN
    allowed := true; remaining := cap; retry_after_seconds := 0;
  ELSE
    allowed := have >= 1 OR bucket_take.cost < 0;
    IF allowed THEN have := least(cap, have - bucket_take.cost); END IF;
    UPDATE app.rate_buckets AS b SET tokens = have, refilled_at = clock_timestamp()
      WHERE b.scope = bucket_take.scope AND b.key = bucket_take.key;
    remaining := floor(have)::integer;
    retry_after_seconds := CASE WHEN allowed THEN 0 ELSE ceil((1 - have) * span / cap)::integer END;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN NEXT;
END
$_$;

ALTER FUNCTION app.bucket_take(key text, scope text, cost integer) OWNER TO shoutory_definer;

CREATE FUNCTION app.bucket_take_scoped(p_key text, p_scope text, p_capacity integer, p_window_seconds integer, p_cost integer DEFAULT 1) RETURNS TABLE(allowed boolean, remaining integer, retry_after_seconds integer)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $_$
DECLARE
  have double precision;
  found_row boolean;
  paused timestamptz;
BEGIN
  PERFORM app.ledger_caller();
  PERFORM set_config('app.job_purpose', 'bucket_take_scoped', true);
  IF NOT coalesce(p_scope IN ('account', 'chat', 'webhook', 'instance', 'app') AND p_key ~ '^[0-9a-f]{64}$'
      AND p_capacity BETWEEN 1 AND 10000 AND p_window_seconds BETWEEN 1 AND 86400
      AND (p_cost = 1 OR p_cost BETWEEN -p_capacity AND -1), false) THEN
    RAISE EXCEPTION 'bucket_take_scoped refuses this scope, key, capacity, window or cost' USING ERRCODE = '22023';
  END IF;
  IF p_cost = 1 THEN
    INSERT INTO app.rate_buckets (scope, key, tokens) VALUES (p_scope, p_key, p_capacity)
      ON CONFLICT ON CONSTRAINT rate_buckets_pkey DO NOTHING;
  END IF;
  SELECT least(p_capacity, b.tokens + greatest(0, extract(epoch FROM clock_timestamp() - b.refilled_at)) * p_capacity / p_window_seconds),
      true, b.paused_until
    INTO have, found_row, paused
    FROM app.rate_buckets AS b WHERE b.scope = p_scope AND b.key = p_key FOR UPDATE;
  IF NOT coalesce(found_row, false) THEN
    allowed := true; remaining := p_capacity; retry_after_seconds := 0;
  ELSIF p_cost = 1 AND paused > clock_timestamp() THEN
    allowed := false; remaining := floor(have)::integer;
    retry_after_seconds := ceil(extract(epoch FROM paused - clock_timestamp()))::integer;
  ELSE
    allowed := have >= 1 OR p_cost < 0;
    IF allowed THEN have := least(p_capacity, have - p_cost); END IF;
    UPDATE app.rate_buckets AS b SET tokens = have, refilled_at = clock_timestamp()
      WHERE b.scope = p_scope AND b.key = p_key;
    remaining := floor(have)::integer;
    retry_after_seconds := CASE WHEN allowed THEN 0
      ELSE ceil((1 - have) * p_window_seconds / p_capacity)::integer END;
  END IF;
  PERFORM set_config('app.job_purpose', 'ledger', true);
  RETURN NEXT;
END
$_$;

ALTER FUNCTION app.bucket_take_scoped(p_key text, p_scope text, p_capacity integer, p_window_seconds integer, p_cost integer) OWNER TO shoutory_definer;

CREATE FUNCTION app.email_outbox_claim(lim integer) RETURNS TABLE(id uuid, workspace_id uuid, recipient text, template text, locale text, vars jsonb, link_ciphertext bytea, link_iv bytea, link_auth_tag bytea, link_wrap_iv bytea, link_wrap_tag bytea, link_wrapped_dek bytea, link_key_id text, link_format_version integer, link_generation integer, link_digest text, attempts integer)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF lim IS NULL OR lim NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'email_outbox_claim refuses this limit' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'email_outbox_claim', true);
  -- A lapsed lease on the last attempt is not claimed again: the mail ends as failed and loses its sealed link.
  UPDATE app.email_outbox AS e SET state = 'failed', claimed_until = NULL, link_ciphertext = NULL, link_iv = NULL,
      link_auth_tag = NULL, link_wrap_iv = NULL, link_wrap_tag = NULL, link_wrapped_dek = NULL, link_key_id = NULL,
      link_format_version = NULL, link_generation = NULL
    WHERE e.state = 'sending' AND e.claimed_until < clock_timestamp() AND e.attempts >= e.max_attempts;
  RETURN QUERY
    WITH fresh AS (
      SELECT e.id, e.priority, e.next_attempt_at AS due_at FROM app.email_outbox AS e
      WHERE e.state = 'pending' AND e.next_attempt_at <= clock_timestamp()
      ORDER BY e.priority, e.next_attempt_at, e.id LIMIT email_outbox_claim.lim FOR UPDATE SKIP LOCKED),
    lapsed AS (
      SELECT e.id, e.priority, e.claimed_until AS due_at FROM app.email_outbox AS e
      WHERE e.state = 'sending' AND e.claimed_until < clock_timestamp()
      ORDER BY e.priority, e.claimed_until, e.id LIMIT email_outbox_claim.lim FOR UPDATE SKIP LOCKED),
    due AS (
      SELECT d.id FROM (SELECT f.id, f.priority, f.due_at FROM fresh AS f
        UNION ALL SELECT l.id, l.priority, l.due_at FROM lapsed AS l) AS d
      ORDER BY d.priority, d.due_at, d.id LIMIT email_outbox_claim.lim),
    moved AS (
      UPDATE app.email_outbox AS e SET state = 'sending', claimed_until = clock_timestamp() + interval '5 minutes',
        attempts = e.attempts + 1
      FROM due WHERE e.id = due.id
      RETURNING e.id, e.workspace_id, e.recipient, e.template, e.locale, e.vars, e.link_ciphertext, e.link_iv,
        e.link_auth_tag, e.link_wrap_iv, e.link_wrap_tag, e.link_wrapped_dek, e.link_key_id, e.link_format_version,
        e.link_generation, e.link_digest, e.attempts, e.priority, e.next_attempt_at)
    SELECT m.id, m.workspace_id, m.recipient, m.template, m.locale, m.vars, m.link_ciphertext, m.link_iv,
      m.link_auth_tag, m.link_wrap_iv, m.link_wrap_tag, m.link_wrapped_dek, m.link_key_id, m.link_format_version,
      m.link_generation, m.link_digest, m.attempts
    FROM moved AS m ORDER BY m.priority, m.next_attempt_at, m.id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.email_outbox_claim(lim integer) OWNER TO shoutory_definer;

CREATE FUNCTION app.email_outbox_enqueue(id uuid, workspace_id uuid, recipient text, template text, locale text, vars jsonb, link_ciphertext bytea, link_iv bytea, link_auth_tag bytea, link_wrap_iv bytea, link_wrap_tag bytea, link_wrapped_dek bytea, link_key_id text, link_format_version integer, link_digest text, priority smallint DEFAULT 0, max_attempts smallint DEFAULT 5) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF email_outbox_enqueue.priority IS NULL OR email_outbox_enqueue.priority NOT BETWEEN 0 AND 9
     OR email_outbox_enqueue.max_attempts IS NULL OR email_outbox_enqueue.max_attempts NOT BETWEEN 1 AND 5 THEN
    RAISE EXCEPTION 'email_outbox_enqueue: the priority is 0 to 9 and the attempts 1 to 5' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'email_outbox_enqueue', true);
  INSERT INTO app.email_outbox (id, workspace_id, recipient, template, locale, vars, link_ciphertext, link_iv,
      link_auth_tag, link_wrap_iv, link_wrap_tag, link_wrapped_dek, link_key_id, link_format_version,
      link_generation, link_digest, priority, max_attempts)
    VALUES (email_outbox_enqueue.id, email_outbox_enqueue.workspace_id, email_outbox_enqueue.recipient,
      email_outbox_enqueue.template, email_outbox_enqueue.locale, email_outbox_enqueue.vars,
      email_outbox_enqueue.link_ciphertext, email_outbox_enqueue.link_iv, email_outbox_enqueue.link_auth_tag,
      email_outbox_enqueue.link_wrap_iv, email_outbox_enqueue.link_wrap_tag, email_outbox_enqueue.link_wrapped_dek,
      email_outbox_enqueue.link_key_id, email_outbox_enqueue.link_format_version,
      CASE WHEN email_outbox_enqueue.link_ciphertext IS NULL THEN NULL ELSE 0 END,
      email_outbox_enqueue.link_digest, email_outbox_enqueue.priority, email_outbox_enqueue.max_attempts);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.email_outbox_enqueue(id uuid, workspace_id uuid, recipient text, template text, locale text, vars jsonb, link_ciphertext bytea, link_iv bytea, link_auth_tag bytea, link_wrap_iv bytea, link_wrap_tag bytea, link_wrapped_dek bytea, link_key_id text, link_format_version integer, link_digest text, priority smallint, max_attempts smallint) OWNER TO shoutory_definer;

CREATE FUNCTION app.email_outbox_mark(id uuid, attempt integer, ok boolean) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  written bigint;
BEGIN
  PERFORM set_config('app.job_purpose', 'email_outbox_mark', true);
  UPDATE app.email_outbox AS e SET
      state = CASE WHEN email_outbox_mark.ok THEN 'sent' WHEN e.attempts >= e.max_attempts THEN 'failed'
        ELSE 'pending' END,
      next_attempt_at = CASE WHEN NOT email_outbox_mark.ok AND e.attempts < e.max_attempts
        THEN clock_timestamp() + interval '1 minute' * power(2, e.attempts - 1) ELSE e.next_attempt_at END,
      claimed_until = NULL,
      link_ciphertext = CASE WHEN email_outbox_mark.ok OR e.attempts >= e.max_attempts THEN NULL
        ELSE e.link_ciphertext END,
      link_iv = CASE WHEN email_outbox_mark.ok OR e.attempts >= e.max_attempts THEN NULL ELSE e.link_iv END,
      link_auth_tag = CASE WHEN email_outbox_mark.ok OR e.attempts >= e.max_attempts THEN NULL
        ELSE e.link_auth_tag END,
      link_wrap_iv = CASE WHEN email_outbox_mark.ok OR e.attempts >= e.max_attempts THEN NULL ELSE e.link_wrap_iv END,
      link_wrap_tag = CASE WHEN email_outbox_mark.ok OR e.attempts >= e.max_attempts THEN NULL
        ELSE e.link_wrap_tag END,
      link_wrapped_dek = CASE WHEN email_outbox_mark.ok OR e.attempts >= e.max_attempts THEN NULL
        ELSE e.link_wrapped_dek END,
      link_key_id = CASE WHEN email_outbox_mark.ok OR e.attempts >= e.max_attempts THEN NULL ELSE e.link_key_id END,
      link_format_version = CASE WHEN email_outbox_mark.ok OR e.attempts >= e.max_attempts THEN NULL
        ELSE e.link_format_version END,
      link_generation = CASE WHEN email_outbox_mark.ok OR e.attempts >= e.max_attempts THEN NULL
        ELSE e.link_generation END
    WHERE e.id = email_outbox_mark.id AND e.attempts = email_outbox_mark.attempt AND e.state = 'sending';
  GET DIAGNOSTICS written = ROW_COUNT;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN written = 1;
END
$$;

ALTER FUNCTION app.email_outbox_mark(id uuid, attempt integer, ok boolean) OWNER TO shoutory_definer;

CREATE FUNCTION app.email_outbox_reseal_batch(lim integer, active_key_id text, after_id uuid) RETURNS TABLE(id uuid, workspace_id uuid, link_ciphertext bytea, link_iv bytea, link_auth_tag bytea, link_wrap_iv bytea, link_wrap_tag bytea, link_wrapped_dek bytea, link_key_id text, link_format_version integer, link_generation integer)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF lim IS NULL OR lim NOT BETWEEN 1 AND 500 OR email_outbox_reseal_batch.active_key_id IS NULL THEN
    RAISE EXCEPTION 'email_outbox_reseal_batch refuses this limit or key id' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'email_outbox_reseal_batch', true);
  RETURN QUERY
    SELECT e.id, e.workspace_id, e.link_ciphertext, e.link_iv, e.link_auth_tag, e.link_wrap_iv, e.link_wrap_tag,
        e.link_wrapped_dek, e.link_key_id, e.link_format_version, e.link_generation
      FROM app.email_outbox AS e
      WHERE e.link_ciphertext IS NOT NULL AND e.link_key_id <> email_outbox_reseal_batch.active_key_id
        AND (after_id IS NULL OR e.id > after_id)
      ORDER BY e.id LIMIT lim;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.email_outbox_reseal_batch(lim integer, active_key_id text, after_id uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.email_outbox_reseal_write(id uuid, expected_generation integer, link_ciphertext bytea, link_iv bytea, link_auth_tag bytea, link_wrap_iv bytea, link_wrap_tag bytea, link_wrapped_dek bytea, link_key_id text, link_format_version integer) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  written bigint;
BEGIN
  PERFORM set_config('app.job_purpose', 'email_outbox_reseal_write', true);
  UPDATE app.email_outbox AS e SET
      link_ciphertext = email_outbox_reseal_write.link_ciphertext, link_iv = email_outbox_reseal_write.link_iv,
      link_auth_tag = email_outbox_reseal_write.link_auth_tag, link_wrap_iv = email_outbox_reseal_write.link_wrap_iv,
      link_wrap_tag = email_outbox_reseal_write.link_wrap_tag,
      link_wrapped_dek = email_outbox_reseal_write.link_wrapped_dek,
      link_key_id = email_outbox_reseal_write.link_key_id,
      link_format_version = email_outbox_reseal_write.link_format_version,
      link_generation = email_outbox_reseal_write.expected_generation + 1
    WHERE e.id = email_outbox_reseal_write.id AND e.link_generation = email_outbox_reseal_write.expected_generation
      AND e.link_ciphertext IS NOT NULL;
  GET DIAGNOSTICS written = ROW_COUNT;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN written = 1;
END
$$;

ALTER FUNCTION app.email_outbox_reseal_write(id uuid, expected_generation integer, link_ciphertext bytea, link_iv bytea, link_auth_tag bytea, link_wrap_iv bytea, link_wrap_tag bytea, link_wrapped_dek bytea, link_key_id text, link_format_version integer) OWNER TO shoutory_definer;

CREATE FUNCTION app.email_suppression_add(email_digest text, reason text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'email_suppression_add', true);
  INSERT INTO app.email_suppressions (email_digest, reason)
    VALUES (email_suppression_add.email_digest, email_suppression_add.reason)
    ON CONFLICT ON CONSTRAINT email_suppressions_pkey DO NOTHING;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.email_suppression_add(email_digest text, reason text) OWNER TO shoutory_definer;

CREATE FUNCTION app.ensure_partitions() RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  c record;
  first_period timestamp;
  period timestamp;
  step interval;
  leaf text;
  made integer := 0;
BEGIN
  PERFORM set_config('app.job_purpose', 'ensure_partitions', true);
  SET LOCAL lock_timeout = '2s';
  FOR c IN SELECT k.table_name, k.partition_unit FROM app.retention_classes AS k WHERE k.kind = 'partition' LOOP
    step := CASE c.partition_unit WHEN 'day' THEN interval '1 day' ELSE interval '1 month' END;
    first_period := date_trunc(c.partition_unit, clock_timestamp() AT TIME ZONE 'UTC');
    FOR n IN 0..3 LOOP
      period := first_period + n * step;
      leaf := format('%s_%s', split_part(c.table_name, '.', 2),
        to_char(period, CASE c.partition_unit WHEN 'day' THEN 'YYYYMMDD' ELSE 'YYYY_MM' END));
      CONTINUE WHEN to_regclass(format('app.%I', leaf)) IS NOT NULL;
      EXECUTE format('CREATE TABLE app.%I PARTITION OF %s FOR VALUES FROM (%L) TO (%L)', leaf, c.table_name::regclass,
        (period AT TIME ZONE 'UTC')::text, ((period + step) AT TIME ZONE 'UTC')::text);
      EXECUTE format('ALTER TABLE app.%I ENABLE ROW LEVEL SECURITY', leaf);
      EXECUTE format('ALTER TABLE app.%I FORCE ROW LEVEL SECURITY', leaf);
      IF c.table_name = 'app.audit_logs' THEN
        EXECUTE format(
          'CREATE TRIGGER audit_logs_no_truncate BEFORE TRUNCATE ON app.%I FOR EACH STATEMENT EXECUTE FUNCTION app.audit_immutable()',
          leaf);
        EXECUTE format('ALTER TABLE app.%I ENABLE ALWAYS TRIGGER audit_logs_immutable', leaf);
        EXECUTE format('ALTER TABLE app.%I ENABLE ALWAYS TRIGGER audit_logs_no_truncate', leaf);
      END IF;
      made := made + 1;
    END LOOP;
  END LOOP;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN made;
END
$$;

ALTER FUNCTION app.ensure_partitions() OWNER TO shoutory_definer;

CREATE FUNCTION app.feature_flag_override_set(flag_key text, enabled boolean, request_id text, ip_hmac bytea) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
BEGIN
  PERFORM set_config('app.job_purpose', 'feature_flag_override_set', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user'
     OR NOT EXISTS (SELECT 1 FROM app.instance_admins AS a WHERE a.user_id = caller) THEN
    RAISE EXCEPTION 'feature_flag_override_set refuses this caller' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM app.feature_flags AS f
    WHERE f.key = feature_flag_override_set.flag_key AND f.remove_by >= (now() AT TIME ZONE 'UTC')::date) THEN
    RAISE EXCEPTION 'feature_flag_override_set: flag_unknown' USING ERRCODE = 'SH422';
  END IF;
  IF feature_flag_override_set.enabled IS NULL THEN
    DELETE FROM app.feature_flag_overrides AS o
      WHERE o.flag_key = feature_flag_override_set.flag_key AND o.scope = 'instance';
  ELSE
    INSERT INTO app.feature_flag_overrides (flag_key, scope, scope_id, "on")
      VALUES (feature_flag_override_set.flag_key, 'instance', NULL, feature_flag_override_set.enabled)
      ON CONFLICT ON CONSTRAINT feature_flag_overrides_scope_key DO UPDATE SET "on" = EXCLUDED."on";
  END IF;
  PERFORM app.audit_append(NULL, NULL, 'user', caller::text, 'flag.override_set', 'feature_flag',
    feature_flag_override_set.flag_key, feature_flag_override_set.request_id, feature_flag_override_set.ip_hmac,
    jsonb_build_object('on', feature_flag_override_set.enabled));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.feature_flag_override_set(flag_key text, enabled boolean, request_id text, ip_hmac bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.flags_read() RETURNS TABLE(flag_key text, description text, owner text, remove_by date, default_on boolean, scope text, scope_id uuid, override_on boolean)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'flags_read', true);
  RETURN QUERY
    SELECT f.key, f.description, f.owner, f.remove_by, f.default_on, o.scope, o.scope_id, o."on"
    FROM app.feature_flags AS f
    LEFT JOIN app.feature_flag_overrides AS o ON o.flag_key = f.key AND (
      o.scope = 'instance'
      OR (o.scope = 'organization' AND o.scope_id = app.org())
      OR (o.scope = 'workspace' AND o.scope_id = ANY (app.ws_ids())))
    ORDER BY f.key, o.scope;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.flags_read() OWNER TO shoutory_definer;

CREATE FUNCTION app.heartbeat(p_id uuid, p_token bigint, p_owner text, p_extend_seconds integer) RETURNS TABLE(outcome text, lease_expires_at timestamp with time zone)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
BEGIN
  PERFORM app.ledger_caller();
  PERFORM set_config('app.job_purpose', 'ledger_heartbeat', true);
  IF p_extend_seconds IS NULL OR p_extend_seconds NOT BETWEEN 1 AND 3600 OR p_owner IS NULL
     OR char_length(p_owner) NOT BETWEEN 1 AND 128 THEN
    RAISE EXCEPTION 'heartbeat: the extension is 1 to 3600 seconds and the owner is named' USING ERRCODE = '22023';
  END IF;
  UPDATE app.operations AS o SET lease_expires_at = clock_timestamp() + make_interval(secs => p_extend_seconds),
      heartbeat_at = clock_timestamp()
    WHERE o.id = p_id AND o.fencing_token = p_token AND o.lease_owner = p_owner AND o.lease_expires_at > clock_timestamp()
    RETURNING o.lease_expires_at INTO lease_expires_at;
  outcome := CASE WHEN FOUND THEN 'ok' ELSE 'lost' END;
  PERFORM set_config('app.job_purpose', 'ledger', true);
  RETURN NEXT;
END
$$;

ALTER FUNCTION app.heartbeat(p_id uuid, p_token bigint, p_owner text, p_extend_seconds integer) OWNER TO shoutory_definer;

CREATE FUNCTION app.instance_admin_check() RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  is_admin boolean;
BEGIN
  PERFORM set_config('app.job_purpose', 'instance_admin_check', true);
  is_admin := caller IS NOT NULL AND app.principal_kind() IS NOT DISTINCT FROM 'user'
    AND EXISTS (SELECT 1 FROM app.instance_admins AS a WHERE a.user_id = caller);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN is_admin;
END
$$;

ALTER FUNCTION app.instance_admin_check() OWNER TO shoutory_definer;

CREATE FUNCTION app.instance_admin_exists() RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  found_one boolean;
BEGIN
  PERFORM set_config('app.job_purpose', 'instance_admin_exists', true);
  found_one := EXISTS (SELECT 1 FROM app.instance_admins AS a);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN found_one;
END
$$;

ALTER FUNCTION app.instance_admin_exists() OWNER TO shoutory_definer;

-- A link printed by the server's command is the only way a person becomes an instance admin. A newer link voids the
-- older ones of its kind. With an address the link is bound to that account, and the answer says why none was made.
CREATE FUNCTION app.admin_link_create(p_digest text, p_email text, p_held_as text, p_request_id text) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  bound uuid;
  suspended timestamptz;
BEGIN
  IF p_email IS NOT NULL THEN
    SELECT u.id, u.suspended_at INTO bound, suspended FROM auth."user" AS u WHERE u.email = p_email;
    IF bound IS NULL THEN RETURN 'unknown'; END IF;
    IF suspended IS NOT NULL THEN RETURN 'suspended'; END IF;
    IF app.sso_enforced(p_held_as) THEN RETURN 'sso'; END IF;
  END IF;
  PERFORM set_config('app.job_purpose', 'admin_link_create', true);
  DELETE FROM app.admin_links AS l WHERE l.kind = 'admin';
  INSERT INTO app.admin_links (token_digest, user_id, expires_at)
    VALUES (p_digest, bound, clock_timestamp() + interval '1 hour');
  PERFORM app.audit_insert_instance('auth.admin_link_printed', 'system', 'cli', p_request_id, NULL, '{}'::jsonb);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN 'ok';
END
$$;

ALTER FUNCTION app.admin_link_create(p_digest text, p_email text, p_held_as text, p_request_id text) OWNER TO shoutory_definer;

-- Holds the link for one use, so that no account is made for a link another request is using. A claim lapses, so a
-- process that died does not keep the link.
-- A password link is only as good as its maker: it stops with their admin right or their suspension.
CREATE FUNCTION app.admin_link_claim(p_digest text) RETURNS TABLE(bound_user uuid)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'admin_link_claim', true);
  RETURN QUERY UPDATE app.admin_links AS l SET claimed_until = clock_timestamp() + interval '2 minutes'
    WHERE l.token_digest = p_digest AND l.expires_at > clock_timestamp()
      AND (l.claimed_until IS NULL OR l.claimed_until <= clock_timestamp())
      AND NOT EXISTS (SELECT 1 FROM auth."user" AS u WHERE u.id = l.user_id AND u.suspended_at IS NOT NULL)
      AND (l.kind = 'admin' OR EXISTS (SELECT 1 FROM app.instance_admins AS a
        JOIN auth."user" AS m ON m.id = a.user_id AND m.suspended_at IS NULL WHERE a.user_id = l.made_by))
    RETURNING l.user_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.admin_link_claim(p_digest text) OWNER TO shoutory_definer;

CREATE FUNCTION app.admin_link_release(p_digest text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'admin_link_release', true);
  UPDATE app.admin_links AS l SET claimed_until = NULL WHERE l.token_digest = p_digest;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.admin_link_release(p_digest text) OWNER TO shoutory_definer;

-- Consumes the link. An admin link verifies the account and makes it an admin in the same transaction; a password
-- link does neither. A link bound to an account also writes that account's password and ends its sessions, so a
-- recovery is done whole or not at all. False when the link or the account can no longer be used.
CREATE FUNCTION app.admin_link_spend(p_digest text, p_user uuid, p_password_hash text, p_request_id text, p_ip_hmac bytea) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  bound uuid;
  held record;
  changed bigint;
BEGIN
  -- The person before the link's row, as a hand-over and a suspension take them.
  PERFORM 1 FROM auth."user" AS u WHERE u.id = p_user FOR NO KEY UPDATE;
  PERFORM set_config('app.job_purpose', 'admin_link_spend', true);
  DELETE FROM app.admin_links AS l WHERE l.token_digest = p_digest AND (l.user_id IS NULL OR l.user_id = p_user)
    RETURNING l.user_id, l.kind, l.made_by INTO held;
  GET DIAGNOSTICS changed = ROW_COUNT;
  bound := held.user_id;
  IF changed = 1 AND held.kind = 'password' AND (
       EXISTS (SELECT 1 FROM app.instance_admins AS a WHERE a.user_id = p_user)
       OR NOT EXISTS (SELECT 1 FROM app.instance_admins AS a
         JOIN auth."user" AS m ON m.id = a.user_id AND m.suspended_at IS NULL WHERE a.user_id = held.made_by)) THEN
    changed := 0;
  END IF;
  -- Such a link confirms the address it is bound to, so an account nobody confirmed is taken over first: every way in
  -- its maker set up ends. It changes nothing on a confirmed account.
  IF changed = 1 AND held.kind = 'admin' AND bound IS NOT NULL THEN
    PERFORM app.account_handover(p_user, p_password_hash, 'admin_link', p_request_id, p_ip_hmac);
  END IF;
  IF changed = 1 THEN
    UPDATE auth."user" AS u SET email_verified = u.email_verified OR held.kind = 'admin', updated_at = now()
      WHERE u.id = p_user AND u.suspended_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM app.erasure_requests AS e WHERE e.subject_kind = 'user'
          AND e.subject_id = p_user AND e.state IN ('queued', 'applied', 'grace'));
    GET DIAGNOSTICS changed = ROW_COUNT;
  END IF;
  IF changed = 1 THEN
    IF held.kind = 'admin' THEN
      INSERT INTO app.instance_admins (user_id) VALUES (p_user) ON CONFLICT DO NOTHING;
    END IF;
    IF bound IS NOT NULL THEN
      UPDATE auth.account AS a SET password = p_password_hash, updated_at = now()
        WHERE a.user_id = p_user AND a.provider_id = 'credential';
      IF NOT FOUND THEN
        INSERT INTO auth.account (account_id, provider_id, user_id, password)
          VALUES (p_user::text, 'credential', p_user, p_password_hash);
      END IF;
      DELETE FROM auth.session AS s WHERE s.user_id = p_user;
    END IF;
    PERFORM app.audit_insert_instance(
      CASE held.kind WHEN 'admin' THEN 'auth.admin_link_used' ELSE 'auth.password_link_used' END,
      'user', p_user::text, p_request_id, p_ip_hmac, '{}'::jsonb);
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN changed = 1;
END
$$;

ALTER FUNCTION app.admin_link_spend(p_digest text, p_user uuid, p_password_hash text, p_request_id text, p_ip_hmac bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.instance_admin_enter(fname text) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
BEGIN
  PERFORM set_config('app.job_purpose', 'instance_admin', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user'
     OR NOT EXISTS (SELECT 1 FROM app.instance_admins AS a WHERE a.user_id = caller) THEN
    RAISE EXCEPTION '%: refused', fname USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN caller;
END
$$;

ALTER FUNCTION app.instance_admin_enter(fname text) OWNER TO shoutory_definer;

CREATE FUNCTION app.instance_setting_set(key text, value jsonb, request_id text, ip_hmac bytea) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
BEGIN
  PERFORM set_config('app.job_purpose', 'instance_setting_set', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user'
     OR NOT EXISTS (SELECT 1 FROM app.instance_admins AS a WHERE a.user_id = caller) THEN
    RAISE EXCEPTION 'instance_setting_set refuses this caller' USING ERRCODE = '42501';
  END IF;
  IF instance_setting_set.key IS DISTINCT FROM 'signup_enabled'
     OR jsonb_typeof(instance_setting_set.value) IS DISTINCT FROM 'boolean' THEN
    RAISE EXCEPTION 'instance_setting_set refuses this key or value' USING ERRCODE = '22023';
  END IF;
  INSERT INTO app.instance_settings (key, value, updated_by)
    VALUES (instance_setting_set.key, instance_setting_set.value, caller)
    ON CONFLICT ON CONSTRAINT instance_settings_pkey
    DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = clock_timestamp();
  PERFORM app.audit_append(NULL, NULL, 'user', caller::text, 'instance.setting_set', 'instance_setting',
    instance_setting_set.key, instance_setting_set.request_id, instance_setting_set.ip_hmac,
    jsonb_build_object('value', instance_setting_set.value));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.instance_setting_set(key text, value jsonb, request_id text, ip_hmac bytea) OWNER TO shoutory_definer;

-- The one notice everyone signed in sees, with the time it ends. An empty text takes it down. The audit row names the
-- act alone, never the words.
CREATE FUNCTION app.instance_notice_set(p_text text, p_ends_at timestamp with time zone, p_request_id text, p_ip_hmac bytea) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.instance_admin_enter('instance_notice_set');
  started constant timestamptz := clock_timestamp();
BEGIN
  IF p_text IS NULL OR char_length(p_text) > 500 OR (p_text <> '' AND (p_ends_at IS NULL OR p_ends_at <= started
      OR p_ends_at > started + interval '30 days')) THEN
    RAISE EXCEPTION 'instance_notice_set: out_of_bounds' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'instance_notice_set', true);
  IF p_text = '' THEN
    DELETE FROM app.instance_settings AS s WHERE s.key = 'notice';
  ELSE
    INSERT INTO app.instance_settings (key, value, updated_by)
      VALUES ('notice', jsonb_build_object('text', p_text, 'ends_at', p_ends_at), caller)
      ON CONFLICT ON CONSTRAINT instance_settings_pkey
      DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = clock_timestamp();
  END IF;
  PERFORM app.audit_append(NULL, NULL, 'user', caller::text,
    CASE WHEN p_text = '' THEN 'instance.notice_cleared' ELSE 'instance.notice_set' END, 'instance_setting',
    'notice', p_request_id, p_ip_hmac, '{}'::jsonb);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.instance_notice_set(p_text text, p_ends_at timestamp with time zone, p_request_id text, p_ip_hmac bytea) OWNER TO shoutory_definer;

-- The notice as long as it has not ended: its words and its end, and never who wrote it.
CREATE FUNCTION app.instance_notice_read() RETURNS TABLE(text text, ends_at timestamp with time zone)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'user' OR app.principal_id() IS NULL THEN
    RAISE EXCEPTION 'instance_notice_read: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'instance_notice_read', true);
  RETURN QUERY SELECT s.value ->> 'text', (s.value ->> 'ends_at')::timestamptz FROM app.instance_settings AS s
    WHERE s.key = 'notice' AND (s.value ->> 'ends_at')::timestamptz > clock_timestamp();
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.instance_notice_read() OWNER TO shoutory_definer;

CREATE FUNCTION app.instance_settings_read() RETURNS TABLE(key text, value jsonb)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $_$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
BEGIN
  PERFORM set_config('app.job_purpose', 'instance_settings_read', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user'
     OR NOT EXISTS (SELECT 1 FROM app.instance_admins AS a WHERE a.user_id = caller) THEN
    RAISE EXCEPTION 'instance_settings_read refuses a caller who is not an instance admin' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY SELECT s.key, s.value FROM app.instance_settings AS s
    WHERE s.key !~ '_client_secret$|^job_' ORDER BY s.key;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$_$;

ALTER FUNCTION app.instance_settings_read() OWNER TO shoutory_definer;

-- What a job leaves behind it: for its own next run, or for the status page. The table's check names the keys.
CREATE FUNCTION app.job_note_write(p_key text, p_value jsonb) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR left(p_key, 4) IS DISTINCT FROM 'job_' THEN
    RAISE EXCEPTION 'job_note_write: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'job_note_write', true);
  INSERT INTO app.instance_settings (key, value) VALUES (p_key, p_value)
    ON CONFLICT ON CONSTRAINT instance_settings_pkey
    DO UPDATE SET value = EXCLUDED.value, updated_at = clock_timestamp();
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.job_note_write(p_key text, p_value jsonb) OWNER TO shoutory_definer;

CREATE FUNCTION app.job_note_read(p_key text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  found jsonb;
BEGIN
  IF left(p_key, 4) IS DISTINCT FROM 'job_' THEN
    RAISE EXCEPTION 'job_note_read: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'job_note_read', true);
  SELECT s.value INTO found FROM app.instance_settings AS s WHERE s.key = p_key;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN found;
END
$$;

ALTER FUNCTION app.job_note_read(p_key text) OWNER TO shoutory_definer;

CREATE FUNCTION app.instance_settings_reseal_batch(lim integer, active_key_id text, after_id text) RETURNS TABLE(id text, generation integer, format_version integer, key_id text, iv bytea, ciphertext bytea, auth_tag bytea, wrap_iv bytea, wrap_tag bytea, wrapped_dek bytea)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $_$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF lim IS NULL OR lim NOT BETWEEN 1 AND 500 OR instance_settings_reseal_batch.active_key_id IS NULL THEN
    RAISE EXCEPTION 'instance_settings_reseal_batch refuses this limit or key id' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'instance_settings_reseal_batch', true);
  RETURN QUERY
    SELECT s.key, (s.value ->> 'generation')::integer, (s.value ->> 'formatVersion')::integer,
        s.value ->> 'keyId', decode(s.value ->> 'iv', 'base64'), decode(s.value ->> 'ciphertext', 'base64'),
        decode(s.value ->> 'tag', 'base64'), decode(s.value ->> 'wrapIv', 'base64'),
        decode(s.value ->> 'wrapTag', 'base64'), decode(s.value ->> 'wrappedDek', 'base64')
      FROM app.instance_settings AS s
      WHERE s.key ~ '_client_secret$' AND s.value ->> 'keyId' <> instance_settings_reseal_batch.active_key_id
        AND (after_id IS NULL OR s.key > after_id)
      ORDER BY s.key LIMIT lim;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$_$;

ALTER FUNCTION app.instance_settings_reseal_batch(lim integer, active_key_id text, after_id text) OWNER TO shoutory_definer;

CREATE FUNCTION app.instance_settings_reseal_write(p_id text, p_generation integer, p_ciphertext bytea, p_iv bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_key_id text, p_format_version integer) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $_$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  written integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'instance_settings_reseal_write', true);
  UPDATE app.instance_settings AS s SET value = jsonb_build_object(
      'formatVersion', p_format_version, 'keyId', p_key_id, 'iv', encode(p_iv, 'base64'),
      'ciphertext', encode(p_ciphertext, 'base64'), 'tag', encode(p_auth_tag, 'base64'),
      'wrapIv', encode(p_wrap_iv, 'base64'), 'wrapTag', encode(p_wrap_tag, 'base64'),
      'wrappedDek', encode(p_wrapped_dek, 'base64'), 'generation', p_generation + 1),
      updated_at = clock_timestamp()
    WHERE s.key = p_id AND s.key ~ '_client_secret$' AND (s.value ->> 'generation')::integer = p_generation;
  GET DIAGNOSTICS written = ROW_COUNT;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN written = 1;
END
$_$;

ALTER FUNCTION app.instance_settings_reseal_write(p_id text, p_generation integer, p_ciphertext bytea, p_iv bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_key_id text, p_format_version integer) OWNER TO shoutory_definer;

CREATE FUNCTION app.instance_user_list(p_after uuid, p_limit integer) RETURNS TABLE(id uuid, name text, email text, created_at timestamp with time zone, last_sign_in_at timestamp with time zone, suspended_at timestamp with time zone)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM app.instance_admin_enter('instance_user_list');
  PERFORM set_config('app.job_purpose', 'instance_admin', true);
  RETURN QUERY SELECT u.id, u.name, u.email, u.created_at, u.last_sign_in_at, u.suspended_at FROM auth."user" AS u
    WHERE p_after IS NULL OR u.id > p_after ORDER BY u.id LIMIT least(greatest(coalesce(p_limit, 50), 1), 500);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.instance_user_list(p_after uuid, p_limit integer) OWNER TO shoutory_definer;

CREATE FUNCTION app.instance_user_suspend(p_user uuid, p_suspended boolean, p_request_id text, p_ip_hmac bytea) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.instance_admin_enter('instance_user_suspend');
  member_of uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'instance_admin', true);
  IF p_user = caller THEN RAISE EXCEPTION 'instance_user_suspend: self' USING ERRCODE = 'SH409'; END IF;
  -- An admin on the way out cannot take the others with them: the instance would be left with nobody to run it.
  IF p_suspended AND EXISTS (SELECT 1 FROM app.erasure_requests AS e WHERE e.subject_kind = 'user'
      AND e.subject_id = caller AND e.state IN ('queued', 'applied', 'grace')) THEN
    RAISE EXCEPTION 'instance_user_suspend: refused' USING ERRCODE = '42501';
  END IF;
  UPDATE auth."user" AS u SET suspended_at = CASE WHEN p_suspended THEN clock_timestamp() END WHERE u.id = p_user;
  IF NOT FOUND THEN RAISE EXCEPTION 'instance_user_suspend: refused' USING ERRCODE = '42501'; END IF;
  IF p_suspended THEN
    DELETE FROM auth.session AS s WHERE s.user_id = p_user;
    -- A request that only this person could still decide ends, as when they leave the workspace.
    FOR member_of IN SELECT w.id FROM app.workspaces AS w
      WHERE EXISTS (SELECT 1 FROM app.workspace_members AS m WHERE m.workspace_id = w.id AND m.user_id = p_user)
      ORDER BY w.id FOR NO KEY UPDATE OF w LOOP
      PERFORM app.approval_recheck_deciders(member_of);
    END LOOP;
  END IF;
  PERFORM app.audit_append(NULL, NULL, 'user', caller::text,
    CASE WHEN p_suspended THEN 'user.suspended' ELSE 'user.reinstated' END, 'user', p_user::text, p_request_id,
    p_ip_hmac, '{}'::jsonb);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.instance_user_suspend(p_user uuid, p_suspended boolean, p_request_id text, p_ip_hmac bytea) OWNER TO shoutory_definer;

-- Where no mail is set, an admin copies a person who lost the password a link that sets a new one. It gives no right
-- and confirms nothing. One per person: a newer one replaces it.
CREATE FUNCTION app.password_link_create(p_user uuid, p_digest text, p_request_id text, p_ip_hmac bytea) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.instance_admin_enter('password_link_create');
  -- Answered to the page, which tells the admin how long the link works.
  lifetime constant interval := '1 hour';
  person record;
BEGIN
  PERFORM set_config('app.job_purpose', 'password_link_create', true);
  IF p_user = caller THEN RAISE EXCEPTION 'password_link_create: self' USING ERRCODE = 'SH409'; END IF;
  SELECT u.email, u.suspended_at INTO person FROM auth."user" AS u WHERE u.id = p_user FOR NO KEY UPDATE;
  IF NOT FOUND OR EXISTS (SELECT 1 FROM app.erasure_requests AS e WHERE e.subject_kind = 'user'
       AND e.subject_id = p_user AND e.state IN ('queued', 'applied', 'grace')) THEN
    RAISE EXCEPTION 'password_link_create: refused' USING ERRCODE = '42501';
  END IF;
  -- Another admin's way back is the server's own command.
  IF EXISTS (SELECT 1 FROM app.instance_admins AS a WHERE a.user_id = p_user) THEN
    RAISE EXCEPTION 'password_link_create: admin' USING ERRCODE = 'SH409';
  END IF;
  IF person.suspended_at IS NOT NULL THEN
    RAISE EXCEPTION 'password_link_create: suspended' USING ERRCODE = 'SH409';
  END IF;
  IF app.sso_enforced(person.email) THEN
    RAISE EXCEPTION 'password_link_create: sso' USING ERRCODE = 'SH409';
  END IF;
  INSERT INTO app.admin_links (token_digest, user_id, expires_at, kind, made_by)
    VALUES (p_digest, p_user, clock_timestamp() + lifetime, 'password', caller)
    ON CONFLICT (user_id) WHERE kind = 'password'
    DO UPDATE SET token_digest = EXCLUDED.token_digest, expires_at = EXCLUDED.expires_at,
      made_by = EXCLUDED.made_by, claimed_until = NULL;
  PERFORM app.audit_append(NULL, NULL, 'user', caller::text, 'user.password_link_created', 'user', p_user::text,
    p_request_id, p_ip_hmac, '{}'::jsonb);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN extract(epoch FROM lifetime)::integer;
END
$$;

ALTER FUNCTION app.password_link_create(p_user uuid, p_digest text, p_request_id text, p_ip_hmac bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.instance_workspace_list(p_after uuid, p_limit integer) RETURNS TABLE(workspace_id uuid, organization_id uuid, name text, member_count bigint, post_count bigint, deletion_requested_at timestamp with time zone, purge_due_at timestamp with time zone, archived_at timestamp with time zone, held_by_operations boolean, channels bigint, stored_bytes bigint, published_30d bigint, last_published_at timestamp with time zone)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM app.instance_admin_enter('instance_workspace_list');
  PERFORM set_config('app.job_purpose', 'instance_admin', true);
  RETURN QUERY SELECT w.id, w.organization_id, w.name,
      (SELECT count(*) FROM app.workspace_members AS m WHERE m.workspace_id = w.id),
      (SELECT count(*) FROM app.posts AS p WHERE p.workspace_id = w.id),
      w.deletion_requested_at, w.deletion_requested_at + interval '30 days', w.archived_at,
      -- Past its grace, and an operation that may have had an effect has not ended: the purge waits for it.
      (w.deletion_requested_at + interval '30 days' < clock_timestamp() AND EXISTS (
        SELECT 1 FROM app.operations AS o WHERE o.workspace_id = w.id AND o.effect <> 'none'
          AND o.state NOT IN ('published', 'failed', 'cancelled', 'missed', 'superseded_after_unknown_outcome'))),
      (SELECT count(*) FROM app.channels AS c WHERE c.workspace_id = w.id
        AND c.connection_state NOT IN ('disconnected', 'pending_confirmation')),
      app.stored_bytes(w.id),
      recent.total,
      -- Older than thirty days: one seek for the newest publish of the workspace, never its whole history.
      coalesce(recent.last, (SELECT o.settled_at FROM app.operations AS o
        WHERE o.workspace_id = w.id AND o.kind = 'publish' AND o.state = 'published' AND o.settled_at IS NOT NULL
        ORDER BY o.settled_at DESC LIMIT 1))
    -- The page is cut first, so that the sizes are read for its rows and for no other workspace.
    FROM (SELECT * FROM app.workspaces AS x WHERE p_after IS NULL OR x.id > p_after ORDER BY x.id
      LIMIT least(greatest(coalesce(p_limit, 50), 1), 500)) AS w
    CROSS JOIN LATERAL (SELECT count(*) FILTER (WHERE t.outcome = 'published') AS total, max(t.ended_at) AS last
      FROM app.target_outcomes(now() - interval '30 days', now(), w.id) AS t
      WHERE t.outcome IN ('published', 'partly_published', 'recorded')) AS recent
    ORDER BY w.id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.instance_workspace_list(p_after uuid, p_limit integer) OWNER TO shoutory_definer;

CREATE FUNCTION app.instance_workspace_restore(p_workspace uuid, p_now timestamp with time zone, p_request_id text, p_ip_hmac bytea) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  caller constant uuid := app.instance_admin_enter('instance_workspace_restore');
BEGIN
  PERFORM app.restore_workspace_rows(p_workspace, caller::text, p_now, p_request_id, p_ip_hmac);
END
$$;

ALTER FUNCTION app.instance_workspace_restore(p_workspace uuid, p_now timestamp with time zone, p_request_id text, p_ip_hmac bytea) OWNER TO shoutory_definer;

-- The queues named are upkeep that may wait: their jobs are no lag.
CREATE FUNCTION app.job_lag(p_leave_out text[]) RETURNS TABLE(installed boolean, lag_seconds double precision)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
BEGIN
  IF to_regclass('pgboss.job') IS NULL THEN
    RETURN QUERY SELECT false, NULL::double precision;
    RETURN;
  END IF;
  RETURN QUERY EXECUTE
    'SELECT true, coalesce(extract(epoch FROM clock_timestamp() - min(j.start_after)), 0)::double precision
     FROM pgboss.job AS j WHERE j.state IN (''created'', ''retry'') AND j.start_after <= clock_timestamp()
       AND NOT (j.name = ANY ($1))'
    USING p_leave_out;
END
$$;

ALTER FUNCTION app.job_lag(p_leave_out text[]) OWNER TO shoutory_definer;

-- How many jobs are due and waiting, the upkeep named apart; null before the queue library's schema is installed.
CREATE FUNCTION app.jobs_waiting(p_leave_out text[]) RETURNS bigint
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  waiting bigint;
BEGIN
  IF to_regclass('pgboss.job') IS NULL THEN
    RETURN NULL;
  END IF;
  EXECUTE 'SELECT count(*) FROM pgboss.job AS j WHERE j.state IN (''created'', ''retry'')
      AND j.start_after <= clock_timestamp() AND NOT (j.name = ANY ($1))'
    INTO waiting USING p_leave_out;
  RETURN waiting;
END
$$;

ALTER FUNCTION app.jobs_waiting(p_leave_out text[]) OWNER TO shoutory_definer;

-- The requests every copy reported over the last hour and day, and the fullest memory of the last three minutes.
-- Each is null when no copy reported in that time, never a zero.
CREATE FUNCTION app.request_figures(p_now timestamptz) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  answer jsonb;
BEGIN
  PERFORM set_config('app.job_purpose', 'request_figures', true);
  WITH recent AS MATERIALIZED (
    SELECT * FROM app.copy_minutes AS m WHERE m.minute > p_now - interval '24 hours' AND m.minute <= p_now
  ), spans AS (
    SELECT w.span, sum(m.total) AS total, sum(m.failed) AS failed, sum(m.refused) AS refused,
        (SELECT jsonb_agg(b.total ORDER BY b.band) FROM (
          SELECT u.band, sum(u.requests) AS total FROM recent AS r
            CROSS JOIN LATERAL unnest(r.bands) WITH ORDINALITY AS u (requests, band)
            WHERE r.minute > p_now - w.width GROUP BY u.band) AS b) AS bands
      FROM (VALUES ('last_hour', interval '60 minutes'), ('last_day', interval '24 hours')) AS w (span, width)
      JOIN recent AS m ON m.minute > p_now - w.width
      GROUP BY w.span, w.width
  )
  SELECT jsonb_build_object(
      'last_hour', (SELECT to_jsonb(s) - 'span' FROM spans AS s WHERE s.span = 'last_hour'),
      'last_day', (SELECT to_jsonb(s) - 'span' FROM spans AS s WHERE s.span = 'last_day'),
      'memory', (SELECT max(m.mem_peak::double precision / nullif(coalesce(m.mem_limit, m.mem_machine), 0))
        FROM recent AS m WHERE m.minute > p_now - interval '3 minutes'),
      'kills_day', (SELECT sum(m.new_kills) FROM recent AS m))
    INTO answer;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN answer;
END
$$;

ALTER FUNCTION app.request_figures(p_now timestamptz) OWNER TO shoutory_definer;

-- Mail, webhooks and media that wait now or failed in the last day, and the channels that need reconnecting. A mail
-- and a file have no time of failure, so the day is the one they were made in.
CREATE FUNCTION app.work_figures(p_now timestamptz) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  day timestamptz := p_now - interval '24 hours';
  answer jsonb;
BEGIN
  PERFORM set_config('app.job_purpose', 'work_figures', true);
  SELECT jsonb_build_object(
      'mail', jsonb_build_object(
        'waiting', (SELECT count(*) FROM app.email_outbox WHERE state = 'pending')
          + (SELECT count(*) FROM app.email_outbox WHERE state = 'sending'),
        'failed', (SELECT count(*) FROM app.email_outbox
          WHERE state = 'failed' AND created_at > day)),
      'webhooks', jsonb_build_object(
        'waiting', (SELECT count(*) FROM app.webhook_deliveries WHERE status = 'pending'),
        'failed', (SELECT count(*) FROM app.webhook_deliveries WHERE status = 'failed' AND attempted_at > day)),
      'media', jsonb_build_object(
        'waiting', (SELECT count(*) FROM app.media_assets WHERE state IN ('uploaded', 'scanning', 'processing')),
        'failed', (SELECT count(*) FROM app.media_assets WHERE state = 'rejected' AND created_at > day)),
      'channels_to_reconnect', (SELECT coalesce(jsonb_agg(to_jsonb(c) ORDER BY c.provider_id), '[]') FROM (
        SELECT provider_id, count(*) AS total FROM app.channels
          WHERE connection_state IN ('needs_reconnect', 'revoked_by_provider') GROUP BY provider_id) AS c))
    INTO answer;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN answer;
END
$$;

ALTER FUNCTION app.work_figures(p_now timestamptz) OWNER TO shoutory_definer;

-- What the database says of itself: totals only, never a query, a user or an address of another session. Without
-- pg_read_all_stats the sessions of others show only their database, so the count is approximate and the longest
-- transaction, the standbys and whose the sessions are stay unknown. Shoutory's own are named `shoutory-...`.
CREATE FUNCTION app.database_figures()
    RETURNS TABLE(name text, version text, size_bytes bigint, connections_used bigint, connections_own bigint,
      connections_other bigint, connections_about boolean, connections_max integer,
      longest_transaction_seconds double precision, standbys jsonb)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  sees boolean := pg_has_role('pg_read_all_stats', 'USAGE');
BEGIN
  name := current_database();
  version := current_setting('server_version');
  BEGIN
    size_bytes := pg_database_size(current_database());
  EXCEPTION WHEN insufficient_privilege THEN
    size_bytes := NULL;
  END;
  connections_about := NOT sees;
  connections_max := current_setting('max_connections')::integer
    - current_setting('superuser_reserved_connections')::integer - current_setting('reserved_connections')::integer;
  SELECT count(*) INTO connections_used FROM pg_stat_activity AS a
    WHERE CASE WHEN sees THEN a.backend_type = 'client backend' ELSE a.datid IS NOT NULL END;
  IF sees THEN
    SELECT count(*) FILTER (WHERE a.application_name LIKE 'shoutory-%'),
        count(*) FILTER (WHERE a.application_name NOT LIKE 'shoutory-%')
      INTO connections_own, connections_other FROM pg_stat_activity AS a WHERE a.backend_type = 'client backend';
    SELECT coalesce(extract(epoch FROM clock_timestamp() - min(a.xact_start)), 0) INTO longest_transaction_seconds
      FROM pg_stat_activity AS a WHERE a.backend_type = 'client backend' AND a.pid <> pg_backend_pid();
    -- A standby that has caught up with nothing being written has no lag to measure, as one still catching up may
    -- have none yet, so whether it streams is said too. A backup being taken is no standby.
    SELECT coalesce(jsonb_agg(jsonb_build_object('delay_seconds', extract(epoch FROM r.replay_lag),
          'streaming', r.state = 'streaming')), '[]')
      INTO standbys FROM pg_stat_replication AS r WHERE r.state <> 'backup';
  END IF;
  RETURN NEXT;
END
$$;

ALTER FUNCTION app.database_figures() OWNER TO shoutory_definer;

-- One copy works the causes out at most once a minute for all of them: the first to move the claim's time wins it.
CREATE FUNCTION app.causes_claim(p_now timestamptz) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  won boolean;
BEGIN
  PERFORM set_config('app.job_purpose', 'causes_claim', true);
  UPDATE app.status_causes AS s SET claimed_at = p_now
    WHERE s.only_row AND (s.claimed_at IS NULL OR s.claimed_at <= p_now - interval '1 minute');
  won := FOUND;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN won;
END
$$;

ALTER FUNCTION app.causes_claim(p_now timestamptz) OWNER TO shoutory_definer;

-- An answer older than the stored one, from a copy that was slow, is dropped: no row. Else the row holds what was
-- replaced, so that a change is named by the one that stored it, however the evaluations overlapped.
CREATE FUNCTION app.causes_store(p_now timestamptz, p_causes jsonb) RETURNS TABLE(replaced jsonb)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'causes_store', true);
  RETURN QUERY UPDATE app.status_causes AS s SET causes = p_causes, evaluated_at = p_now
    WHERE s.only_row AND (s.evaluated_at IS NULL OR s.evaluated_at < p_now)
    RETURNING old.causes;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.causes_store(p_now timestamptz, p_causes jsonb) OWNER TO shoutory_definer;

CREATE FUNCTION app.causes_read() RETURNS TABLE(causes jsonb, evaluated_at timestamptz)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'causes_read', true);
  RETURN QUERY SELECT s.causes, s.evaluated_at FROM app.status_causes AS s;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.causes_read() OWNER TO shoutory_definer;

CREATE FUNCTION app.mail_branding(p_ws uuid) RETURNS TABLE(sender_address text, sender_name text, product_name text, accent text, logo_key text, logo_mime text, logo_size bigint)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' THEN
    RAISE EXCEPTION 'mail_branding: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'mail_branding', true);
  RETURN QUERY
    SELECT CASE WHEN b.sender_verified_at IS NOT NULL THEN b.sender_address END,
        CASE WHEN b.sender_verified_at IS NOT NULL THEN b.sender_name END,
        r.product_name, r.primary_light, d.object_key, a.mime, d.byte_size
      FROM app.workspaces AS w
      LEFT JOIN app.organization_branding AS b ON b.organization_id = w.organization_id
      CROSS JOIN LATERAL app.branding_resolved(w.id) AS r
      LEFT JOIN app.media_assets AS a ON a.workspace_id = r.logo_workspace_id AND a.id = r.logo_media_id
        AND a.state = 'ready'
      LEFT JOIN app.media_derivatives AS d ON d.workspace_id = a.workspace_id AND d.media_id = a.id
        AND d.profile = 'stripped' AND d.state = 'ready'
      WHERE w.id = p_ws;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.mail_branding(p_ws uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.mail_sender_refused(p_ws uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  org uuid;
  changed integer;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' THEN
    RAISE EXCEPTION 'mail_sender_refused: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'mail_sender_refused', true);
  SELECT w.organization_id INTO org FROM app.workspaces AS w WHERE w.id = p_ws;
  UPDATE app.organization_branding AS b SET sender_verified_at = NULL
    WHERE b.organization_id = org AND b.sender_verified_at IS NOT NULL;
  GET DIAGNOSTICS changed = ROW_COUNT;
  IF changed = 1 THEN
    PERFORM app.audit_append(NULL, org, 'job', 'mail_sender', 'branding.sender_checked', 'organization', org::text,
      NULL, NULL, jsonb_build_object('verified', false));
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.mail_sender_refused(p_ws uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.outbox_claim(lim integer, only_types text[] DEFAULT NULL::text[], skip_types text[] DEFAULT NULL::text[]) RETURNS TABLE(id uuid, created_at text, type text, workspace_id uuid, payload jsonb, attempts integer, dead boolean)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  cap constant integer := 5;
BEGIN
  IF lim IS NULL OR lim NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'outbox_claim refuses this limit' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'outbox_claim', true);
  -- Each type is read by itself, so that the events of one lane are never looked through to find those of another. A lane
  -- with no list of its own walks the types that wait, one step a type. A read locks every row it returns, those the
  -- batch does not keep too: they are free again when the claim commits.
  RETURN QUERY
    WITH RECURSIVE waiting(name) AS (
      (SELECT o.type FROM app.outbox AS o
        WHERE outbox_claim.only_types IS NULL AND o.dispatched_at IS NULL AND o.dead_at IS NULL
        ORDER BY o.type LIMIT 1)
      UNION ALL
      SELECT n.type FROM waiting AS w CROSS JOIN LATERAL (SELECT o.type FROM app.outbox AS o
        WHERE o.dispatched_at IS NULL AND o.dead_at IS NULL AND o.type > w.name ORDER BY o.type LIMIT 1) AS n),
    wanted AS (
      SELECT w.name FROM waiting AS w
      UNION ALL
      SELECT DISTINCT listed.name FROM unnest(outbox_claim.only_types) AS listed(name)),
    picked AS (
      SELECT p.created_at, p.id, p.xid
      FROM wanted AS t
      CROSS JOIN LATERAL (
        SELECT o.created_at, o.id, o.xid
        FROM app.outbox AS o
        WHERE o.type = t.name AND o.dispatched_at IS NULL AND o.dead_at IS NULL
          AND (o.claimed_until IS NULL OR o.claimed_until < clock_timestamp())
          AND o.xid < pg_snapshot_xmin(pg_current_snapshot())
          AND (o.type <> 'import.fetch' OR (SELECT count(*) FROM app.outbox AS f
            WHERE f.type = 'import.fetch' AND f.payload ->> 'job_id' = o.payload ->> 'job_id'
              AND f.dispatched_at IS NULL AND f.dead_at IS NULL
              AND (f.claimed_until >= clock_timestamp()
                OR (f.claimed_until IS NULL OR f.claimed_until < clock_timestamp()) AND (f.xid, f.id) < (o.xid, o.id))) < 2)
        ORDER BY o.xid, o.id LIMIT outbox_claim.lim FOR UPDATE OF o SKIP LOCKED) AS p
      WHERE outbox_claim.skip_types IS NULL OR t.name <> ALL (outbox_claim.skip_types)
      ORDER BY p.xid, p.id LIMIT outbox_claim.lim),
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

ALTER FUNCTION app.outbox_claim(lim integer, only_types text[], skip_types text[]) OWNER TO shoutory_definer;

CREATE FUNCTION app.outbox_fail(id uuid, created_at text, attempt integer, final boolean) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  written bigint;
  cap constant integer := 5;
BEGIN
  PERFORM set_config('app.job_purpose', 'outbox_fail', true);
  UPDATE app.outbox AS o SET dead_at = CASE WHEN outbox_fail.final OR o.attempts >= cap THEN clock_timestamp() END,
      claimed_until = CASE WHEN outbox_fail.final OR o.attempts >= cap THEN NULL ELSE o.claimed_until END
    WHERE o.created_at = outbox_fail.created_at::timestamptz AND o.id = outbox_fail.id
      AND o.attempts = outbox_fail.attempt AND o.dispatched_at IS NULL AND o.dead_at IS NULL;
  GET DIAGNOSTICS written = ROW_COUNT;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN written = 1;
END
$$;

ALTER FUNCTION app.outbox_fail(id uuid, created_at text, attempt integer, final boolean) OWNER TO shoutory_definer;

CREATE FUNCTION app.outbox_heartbeat(id uuid, created_at text, attempt integer) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  written bigint;
BEGIN
  PERFORM set_config('app.job_purpose', 'outbox_heartbeat', true);
  UPDATE app.outbox AS o SET claimed_until = clock_timestamp() + interval '5 minutes'
    WHERE o.created_at = outbox_heartbeat.created_at::timestamptz AND o.id = outbox_heartbeat.id
      AND o.attempts = outbox_heartbeat.attempt AND o.dispatched_at IS NULL
      AND o.claimed_until >= clock_timestamp();
  GET DIAGNOSTICS written = ROW_COUNT;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN written = 1;
END
$$;

ALTER FUNCTION app.outbox_heartbeat(id uuid, created_at text, attempt integer) OWNER TO shoutory_definer;

CREATE FUNCTION app.outbox_lag() RETURNS double precision
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  lag double precision;
BEGIN
  PERFORM set_config('app.job_purpose', 'outbox_lag', true);
  SELECT coalesce(extract(epoch FROM clock_timestamp() - min(o.created_at)), 0)::double precision INTO lag
    FROM app.outbox AS o WHERE o.dispatched_at IS NULL AND o.dead_at IS NULL
      AND o.type <> ALL (ARRAY['media.uploaded', 'media.fit', 'import.fetch', 'import.validate', 'import.commit']);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN lag;
END
$$;

ALTER FUNCTION app.outbox_lag() OWNER TO shoutory_definer;

CREATE FUNCTION app.outbox_mark(id uuid, created_at text, attempt integer) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  written bigint;
BEGIN
  PERFORM set_config('app.job_purpose', 'outbox_mark', true);
  UPDATE app.outbox AS o SET dispatched_at = clock_timestamp(), claimed_until = NULL
    WHERE o.created_at = outbox_mark.created_at::timestamptz AND o.id = outbox_mark.id
      AND o.attempts = outbox_mark.attempt AND o.dispatched_at IS NULL;
  GET DIAGNOSTICS written = ROW_COUNT;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN written = 1;
END
$$;

ALTER FUNCTION app.outbox_mark(id uuid, created_at text, attempt integer) OWNER TO shoutory_definer;

-- outbox_mark for the events of a round that had nothing to do, under the same claim check: the ids it marked.
CREATE FUNCTION app.outbox_mark_set(ids uuid[], created_ats text[], attempts integer[]) RETURNS SETOF uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  one record;
BEGIN
  IF cardinality(ids) > 500 THEN
    RAISE EXCEPTION 'outbox_mark_set refuses this many' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'outbox_mark', true);
  -- One event at a time by its key: a join over the arrays reads every waiting event when statistics are behind.
  FOR one IN SELECT * FROM unnest(ids, created_ats, attempts) AS t (id, created_at, attempt) LOOP
    UPDATE app.outbox AS o SET dispatched_at = clock_timestamp(), claimed_until = NULL
      WHERE o.created_at = one.created_at::timestamptz AND o.id = one.id AND o.attempts = one.attempt
        AND o.dispatched_at IS NULL;
    IF FOUND THEN
      RETURN NEXT one.id;
    END IF;
  END LOOP;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.outbox_mark_set(ids uuid[], created_ats text[], attempts integer[]) OWNER TO shoutory_definer;

-- Gives back a row that was claimed and never begun: the try with it, the lease cleared. A row another claim holds, or
-- held and gave back since (no lease), is left.
CREATE FUNCTION app.outbox_release(id uuid, created_at text, attempt integer) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  written bigint;
BEGIN
  PERFORM set_config('app.job_purpose', 'outbox_release', true);
  UPDATE app.outbox AS o SET attempts = o.attempts - 1, claimed_until = NULL
    WHERE o.created_at = outbox_release.created_at::timestamptz AND o.id = outbox_release.id
      AND o.attempts = outbox_release.attempt AND o.claimed_until IS NOT NULL
      AND o.dispatched_at IS NULL AND o.dead_at IS NULL;
  GET DIAGNOSTICS written = ROW_COUNT;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN written = 1;
END
$$;

ALTER FUNCTION app.outbox_release(id uuid, created_at text, attempt integer) OWNER TO shoutory_definer;

CREATE FUNCTION app.outbox_notify() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  PERFORM pg_notify('shoutory_events', '');
  RETURN NULL;
END
$$;

ALTER FUNCTION app.outbox_notify() OWNER TO shoutory_definer;

CREATE FUNCTION app.purge_expired(class text) RETURNS TABLE(removed bigint, skipped text[], dropped jsonb)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $_$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  r app.retention_classes;
  leaf record;
  open_events boolean;
  batch_key text;
  window_of interval;
  gone jsonb;
  cutoff timestamptz;
BEGIN
  removed := 0;
  skipped := ARRAY[]::text[];
  dropped := '[]'::jsonb;
  PERFORM set_config('app.job_purpose', 'purge_expired', true);
  SELECT k.* INTO r FROM app.retention_classes AS k WHERE k.class = purge_expired.class;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'unknown retention class' USING ERRCODE = '22023';
  END IF;
  window_of := CASE WHEN r.table_name = 'app.audit_logs' THEN app.audit_longest_window() ELSE r.retain END;
  IF r.kind = 'window' THEN
    batch_key := CASE WHEN has_table_privilege(r.table_name::regclass, 'SELECT') THEN 'ctid' ELSE 'id' END;
    -- The batch is collected into an array first: a join against the subquery is planned from a guessed row count, and
    -- the planner then picks a nested loop that compares every pair of the 5000 rows.
    -- The cutoff is one value of this call: compared with a clock read per row, no index can bound the scan. The scan
    -- filter is the part of the rule an index holds; the event column decides.
    cutoff := clock_timestamp() - r.retain;
    EXECUTE format(
      'DELETE FROM %1$s WHERE %2$s = ANY (ARRAY(SELECT %2$s FROM %1$s WHERE (%4$s) AND (%3$s) < $1 LIMIT 5000))',
      r.table_name::regclass, batch_key, r.event_column, r.scan_filter) USING cutoff;
    GET DIAGNOSTICS removed = ROW_COUNT;
  ELSE
    SET LOCAL lock_timeout = '2s';
    FOR leaf IN
      SELECT format('%I.%I', ns.nspname, child.relname) AS name,
        substring(pg_get_expr(child.relpartbound, child.oid) FROM 'FROM \(''([^'']+)''')::timestamptz AS lower_bound,
        substring(pg_get_expr(child.relpartbound, child.oid) FROM 'TO \(''([^'']+)''')::timestamptz AS upper_bound
      FROM pg_inherits AS i JOIN pg_class AS child ON child.oid = i.inhrelid
        JOIN pg_namespace AS ns ON ns.oid = child.relnamespace
      WHERE i.inhparent = r.table_name::regclass ORDER BY 1
    LOOP
      CONTINUE WHEN leaf.upper_bound IS NULL OR leaf.upper_bound >= clock_timestamp() - window_of;
      IF r.table_name = 'app.outbox' THEN
        SELECT EXISTS (SELECT 1 FROM app.outbox AS o WHERE o.created_at >= leaf.lower_bound
          AND o.created_at < leaf.upper_bound AND o.dispatched_at IS NULL AND o.dead_at IS NULL) INTO open_events;
        IF open_events THEN
          skipped := skipped || leaf.name;
          CONTINUE;
        END IF;
      END IF;
      EXECUTE format('DROP TABLE %s', leaf.name);
      IF r.table_name = 'app.audit_logs' THEN
        WITH heads AS (
          DELETE FROM app.audit_heads AS h WHERE h.day >= (leaf.lower_bound AT TIME ZONE 'UTC')::date
            AND h.day < (leaf.upper_bound AT TIME ZONE 'UTC')::date
          RETURNING h.workspace_id, h.day)
        SELECT coalesce(jsonb_agg(jsonb_build_object('workspace_id', g.workspace_id, 'day', g.day)), '[]'::jsonb)
          INTO gone FROM heads AS g;
        dropped := dropped || gone;
      END IF;
      removed := removed + 1;
    END LOOP;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN NEXT;
END
$_$;

ALTER FUNCTION app.purge_expired(class text) OWNER TO shoutory_definer;

CREATE FUNCTION app.purge_probe(p_kind text, p_subject uuid, p_now timestamp with time zone, p_limit integer DEFAULT 2000) RETURNS TABLE(workspace_id uuid, outcome text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  ws uuid;
  ids uuid[];
  org_due timestamptz;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'purge' THEN
    RAISE EXCEPTION 'purge_probe: refused' USING ERRCODE = '42501';
  END IF;
  IF p_kind = 'workspace' THEN
    workspace_id := p_subject;
    outcome := app.purge_workspace_rows(p_subject, p_now, false, true, p_limit);
    RETURN NEXT;
  ELSIF p_kind = 'organization' THEN
    PERFORM set_config('app.job_purpose', 'purge_rows', true);
    SELECT o.deletion_requested_at INTO org_due FROM app.organizations AS o WHERE o.id = p_subject;
    SELECT coalesce(array_agg(x.id ORDER BY x.id), ARRAY[]::uuid[]) INTO ids
      FROM app.workspaces AS x WHERE x.organization_id = p_subject;
    PERFORM set_config('app.job_purpose', 'purge', true);
    IF org_due IS NULL OR p_now < org_due + interval '30 days' THEN
      RETURN;
    END IF;
    FOREACH ws IN ARRAY ids LOOP
      workspace_id := ws;
      outcome := app.purge_workspace_rows(ws, p_now, false, true, p_limit);
      RETURN NEXT;
      -- One batch of one workspace a call: the rest are probed once this one has no more to end.
      EXIT WHEN outcome = 'more';
    END LOOP;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.purge_probe(p_kind text, p_subject uuid, p_now timestamp with time zone, p_limit integer) OWNER TO shoutory_definer;

CREATE FUNCTION app.sealed_key_ids() RETURNS TABLE(key_id text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $_$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'sealed_key_ids', true);
  RETURN QUERY
    SELECT e.link_key_id FROM app.email_outbox AS e WHERE e.link_ciphertext IS NOT NULL
    UNION
    SELECT k.key_id FROM app.channel_credentials AS k WHERE k.state <> 'destroyed'
    UNION
    SELECT f.key_id FROM app.oauth_flows AS f
    UNION
    SELECT c.key_id FROM app.connect_challenges AS c WHERE c.key_id IS NOT NULL
    UNION
    SELECT a.secret_key_id FROM app.provider_instance_apps AS a
    UNION
    SELECT p.secret_key_id FROM app.provider_apps AS p
    UNION
    SELECT l.key_key_id FROM app.link_shortener_configs AS l
    UNION
    SELECT n.secret_key_id FROM app.notification_targets AS n
    UNION
    SELECT w.secret_key_id FROM app.webhook_endpoints AS w
    UNION
    SELECT w.previous_secret_key_id FROM app.webhook_endpoints AS w WHERE w.previous_secret_key_id IS NOT NULL
    UNION
    SELECT sp.secret_key_id FROM app.sso_providers AS sp
    UNION
    SELECT st.secret_key_id FROM app.sso_session_tokens AS st WHERE st.secret_key_id IS NOT NULL
    UNION
    SELECT t.value ->> 'keyId' FROM app.instance_settings AS t WHERE t.key ~ '_client_secret$';
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$_$;

ALTER FUNCTION app.sealed_key_ids() OWNER TO shoutory_definer;

RESET ROLE;
CREATE FUNCTION app.service_kind() RETURNS text
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  SELECT CASE WHEN v IN ('api_key', 'oauth_client', 'agent_runner') THEN v END
  FROM (SELECT current_setting('app.service_kind', true) AS v) AS setting
$$;

ALTER FUNCTION app.service_kind() OWNER TO shoutory_owner;

SET ROLE shoutory_definer;
CREATE FUNCTION app.social_provider_set(p_provider text, p_client_id text, p_secret jsonb, request_id text, ip_hmac bytea) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  id_key constant text := 'social_' || p_provider || '_client_id';
  secret_key constant text := 'social_' || p_provider || '_client_secret';
  saving constant boolean := p_client_id IS NOT NULL;
BEGIN
  PERFORM set_config('app.job_purpose', 'social_provider_set', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user'
     OR NOT EXISTS (SELECT 1 FROM app.instance_admins AS a WHERE a.user_id = caller) THEN
    RAISE EXCEPTION 'social_provider_set refuses this caller' USING ERRCODE = '42501';
  END IF;
  IF p_provider IS NULL OR p_provider NOT IN ('google', 'github') OR (p_client_id IS NULL) <> (p_secret IS NULL) THEN
    RAISE EXCEPTION 'social_provider_set refuses this provider or pair' USING ERRCODE = '22023';
  END IF;
  IF saving THEN
    INSERT INTO app.instance_settings (key, value, updated_by) VALUES
        (id_key, to_jsonb(p_client_id), caller), (secret_key, p_secret, caller)
      ON CONFLICT ON CONSTRAINT instance_settings_pkey
      DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = clock_timestamp();
  ELSE
    DELETE FROM app.instance_settings AS s WHERE s.key IN (id_key, secret_key);
  END IF;
  PERFORM app.audit_append(NULL, NULL, 'user', caller::text, 'instance.social_provider_set', 'instance_setting',
    k, social_provider_set.request_id, social_provider_set.ip_hmac,
    jsonb_build_object('key', k, 'configured', saving))
    FROM unnest(ARRAY[id_key, secret_key]) AS k;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN saving;
END
$$;

ALTER FUNCTION app.social_provider_set(p_provider text, p_client_id text, p_secret jsonb, request_id text, ip_hmac bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.social_providers_runtime() RETURNS TABLE(provider text, client_id text, secret jsonb)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'social_providers_runtime', true);
  RETURN QUERY
    SELECT p.name, i.value #>> '{}', s.value
      FROM unnest(ARRAY['google', 'github']) AS p (name)
      JOIN app.instance_settings AS i ON i.key = 'social_' || p.name || '_client_id'
      JOIN app.instance_settings AS s ON s.key = 'social_' || p.name || '_client_secret'
      ORDER BY p.name;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.social_providers_runtime() OWNER TO shoutory_definer;

CREATE FUNCTION app.social_secret_generation(p_provider text) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  found integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'social_secret_generation', true);
  IF caller IS NULL OR app.principal_kind() IS DISTINCT FROM 'user'
     OR NOT EXISTS (SELECT 1 FROM app.instance_admins AS a WHERE a.user_id = caller) THEN
    RAISE EXCEPTION 'social_secret_generation refuses this caller' USING ERRCODE = '42501';
  END IF;
  IF p_provider IS NULL OR p_provider NOT IN ('google', 'github') THEN
    RAISE EXCEPTION 'social_secret_generation refuses this provider' USING ERRCODE = '22023';
  END IF;
  SELECT (s.value ->> 'generation')::integer INTO found FROM app.instance_settings AS s
    WHERE s.key = 'social_' || p_provider || '_client_secret' FOR UPDATE;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN coalesce(found, 0) + 1;
END
$$;

ALTER FUNCTION app.social_secret_generation(p_provider text) OWNER TO shoutory_definer;

-- One call writes one row: without a minute the copy's own, with one the figures of that minute. A minute's figures are
-- its totals so far, so a report sent twice adds nothing, and one that is behind changes nothing. The answer is the
-- database's clock, which labels the minutes.
CREATE FUNCTION app.copy_report(p_copy text, p_role text, p_name text, p_version text, p_stopped boolean, p_minute timestamp with time zone, p_figures jsonb) RETURNS timestamp with time zone
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'copy_report', true);
  IF p_minute IS NULL THEN
    INSERT INTO app.worker_heartbeats AS w (worker_id, role, name, version, stopped_at)
      VALUES (p_copy, p_role, p_name, p_version, CASE WHEN p_stopped THEN clock_timestamp() END)
      ON CONFLICT ON CONSTRAINT worker_heartbeats_pkey
      DO UPDATE SET seen_at = clock_timestamp(), role = EXCLUDED.role, name = EXCLUDED.name,
        version = EXCLUDED.version, stopped_at = coalesce(w.stopped_at, EXCLUDED.stopped_at), dismissed_at = NULL;
  ELSIF p_minute > clock_timestamp() OR p_minute < clock_timestamp() - interval '24 hours' THEN
    RAISE EXCEPTION 'copy_report: the minute is out of range' USING ERRCODE = '22023';
  ELSE
    INSERT INTO app.copy_minutes AS m (copy_id, minute, total, failed, refused, bands, cpu_used, cpu_allowed,
        mem_peak, mem_limit, mem_machine, new_kills, storage_free, storage_total, ffmpeg)
      SELECT p_copy, p_minute, f.* FROM jsonb_to_record(p_figures) AS f(total integer, failed integer,
        refused integer, bands integer[], cpu_used double precision, cpu_allowed double precision, mem_peak bigint,
        mem_limit bigint, mem_machine bigint, new_kills integer, storage_free bigint, storage_total bigint, ffmpeg text)
      ON CONFLICT ON CONSTRAINT copy_minutes_pkey
      DO UPDATE SET total = EXCLUDED.total, failed = EXCLUDED.failed, refused = EXCLUDED.refused,
        bands = EXCLUDED.bands, cpu_used = EXCLUDED.cpu_used, cpu_allowed = EXCLUDED.cpu_allowed,
        mem_peak = greatest(m.mem_peak, EXCLUDED.mem_peak), mem_limit = EXCLUDED.mem_limit,
        mem_machine = EXCLUDED.mem_machine, new_kills = EXCLUDED.new_kills, storage_free = EXCLUDED.storage_free,
        storage_total = EXCLUDED.storage_total, ffmpeg = EXCLUDED.ffmpeg
      WHERE EXCLUDED.total >= m.total AND EXCLUDED.failed >= m.failed AND EXCLUDED.refused >= m.refused;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN clock_timestamp();
END
$$;

ALTER FUNCTION app.copy_report(p_copy text, p_role text, p_name text, p_version text, p_stopped boolean, p_minute timestamp with time zone, p_figures jsonb) OWNER TO shoutory_definer;

-- Every copy heard of, newest first, each with its newest minute, the requests of its last hour and the memory kills
-- of its last day; the hour and the kills are null where it reported no minute in that time. `recent_minutes` holds,
-- for each minute of the last quarter of an hour, the share of its processors the copy used and its answer times.
-- Bounded: a copy that keeps restarting makes a row each time.
CREATE FUNCTION app.copy_status() RETURNS TABLE(copy_id text, role text, name text, version text, started_at timestamp with time zone, seen_at timestamp with time zone, stopped_at timestamp with time zone, dismissed_at timestamp with time zone, minute timestamp with time zone, figures jsonb, hour jsonb, kills_day bigint, recent_minutes jsonb)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  read_at constant timestamptz := clock_timestamp();
BEGIN
  PERFORM set_config('app.job_purpose', 'copy_status', true);
  RETURN QUERY
    SELECT w.worker_id, w.role, w.name, w.version, w.started_at, w.seen_at, w.stopped_at, w.dismissed_at, n.minute,
      n.figures, h.hour, k.kills, q.minutes
    FROM app.worker_heartbeats AS w
    LEFT JOIN LATERAL (SELECT m.minute, to_jsonb(m) - 'copy_id' - 'minute' AS figures FROM app.copy_minutes AS m
      WHERE m.copy_id = w.worker_id ORDER BY m.minute DESC LIMIT 1) AS n ON true
    LEFT JOIN LATERAL (
      SELECT jsonb_build_object('total', sum(m.total), 'failed', sum(m.failed), 'refused', sum(m.refused)) AS hour
        FROM app.copy_minutes AS m
        WHERE m.copy_id = w.worker_id AND m.minute > read_at - interval '60 minutes'
        HAVING count(*) > 0
    ) AS h ON true
    CROSS JOIN LATERAL (SELECT sum(m.new_kills) AS kills FROM app.copy_minutes AS m
      WHERE m.copy_id = w.worker_id AND m.minute > read_at - interval '24 hours') AS k
    CROSS JOIN LATERAL (SELECT jsonb_agg(jsonb_build_object('minute', m.minute,
          'cpu', m.cpu_used / nullif(m.cpu_allowed, 0), 'bands', m.bands)) AS minutes
      FROM app.copy_minutes AS m
      WHERE m.copy_id = w.worker_id AND m.minute > read_at - interval '15 minutes') AS q
    ORDER BY w.seen_at DESC LIMIT 200;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.copy_status() OWNER TO shoutory_definer;

-- Only a copy that no longer reports is dismissed; a later report of it brings it back. False: no such copy.
CREATE FUNCTION app.copy_dismiss(p_copy text, p_request_id text, p_ip_hmac bytea) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.instance_admin_enter('copy_dismiss');
  held record;
BEGIN
  PERFORM set_config('app.job_purpose', 'copy_dismiss', true);
  SELECT w.seen_at, w.stopped_at, w.dismissed_at INTO held FROM app.worker_heartbeats AS w
    WHERE w.worker_id = p_copy FOR UPDATE;
  IF NOT FOUND THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN false;
  END IF;
  IF held.stopped_at IS NULL AND held.seen_at >= clock_timestamp() - interval '90 seconds' THEN
    RAISE EXCEPTION 'copy_dismiss: copy_still_reporting' USING ERRCODE = 'SH409';
  END IF;
  IF held.dismissed_at IS NULL THEN
    UPDATE app.worker_heartbeats AS w SET dismissed_at = clock_timestamp() WHERE w.worker_id = p_copy;
    PERFORM app.audit_append(NULL, NULL, 'user', caller::text, 'instance.copy_dismissed', 'copy', p_copy,
      p_request_id, p_ip_hmac, '{}'::jsonb);
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN true;
END
$$;

ALTER FUNCTION app.copy_dismiss(p_copy text, p_request_id text, p_ip_hmac bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.worker_status() RETURNS TABLE(worker_id text, role text, started_at timestamp with time zone, seen_at timestamp with time zone, stale boolean)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'worker_status', true);
  -- A copy that signed off is listed too, for when it was last heard, and is stale: it is not running.
  RETURN QUERY
    SELECT w.worker_id, w.role, w.started_at, w.seen_at,
      w.stopped_at IS NOT NULL OR w.seen_at < clock_timestamp() - interval '90 seconds'
    FROM app.worker_heartbeats AS w WHERE w.role <> 'api' ORDER BY w.worker_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.worker_status() OWNER TO shoutory_definer;

-- A restore puts back an older database. The number only grows and each value is also kept in the ledger storage, so a
-- database that holds a smaller one than the storage is a restored copy. The one row is locked alone, in a transaction
-- of its own.
CREATE FUNCTION app.restore_state_read() RETURNS TABLE(mark bigint, holding boolean, stored boolean)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'restore_state_read', true);
  RETURN QUERY SELECT s.mark, s.holding, s.stored FROM app.restore_state AS s;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.restore_state_read() OWNER TO shoutory_definer;

CREATE FUNCTION app.restore_mark_raise() RETURNS bigint
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  raised bigint;
BEGIN
  PERFORM set_config('app.job_purpose', 'restore_mark_raise', true);
  UPDATE app.restore_state AS s SET mark = s.mark + 1 WHERE s.only_row RETURNING s.mark INTO raised;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN raised;
END
$$;

ALTER FUNCTION app.restore_mark_raise() OWNER TO shoutory_definer;

-- Once one number has reached the storage, a storage that holds none has lost them.
CREATE FUNCTION app.restore_mark_stored() RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'restore_mark_stored', true);
  UPDATE app.restore_state AS s SET stored = true WHERE s.only_row AND NOT s.stored;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.restore_mark_stored() OWNER TO shoutory_definer;

CREATE FUNCTION app.restore_begin() RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'restore_begin', true);
  UPDATE app.restore_state AS s SET holding = true WHERE s.only_row;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.restore_begin() OWNER TO shoutory_definer;

CREATE FUNCTION app.restore_finish(p_mark bigint) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'restore_finish', true);
  UPDATE app.restore_state AS s SET holding = false, mark = greatest(s.mark, p_mark) WHERE s.only_row;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.restore_finish(p_mark bigint) OWNER TO shoutory_definer;

RESET ROLE;
CREATE TABLE app.email_outbox (
    id uuid NOT NULL,
    workspace_id uuid,
    recipient text NOT NULL,
    template text NOT NULL,
    locale text NOT NULL,
    vars jsonb NOT NULL,
    state text DEFAULT 'pending'::text NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    next_attempt_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    link_ciphertext bytea,
    link_iv bytea,
    link_auth_tag bytea,
    link_wrap_iv bytea,
    link_wrap_tag bytea,
    link_wrapped_dek bytea,
    link_key_id text,
    link_format_version integer,
    link_generation integer,
    link_digest text,
    claimed_until timestamp with time zone,
    priority smallint DEFAULT 0 NOT NULL,
    max_attempts smallint DEFAULT 5 NOT NULL,
    CONSTRAINT email_outbox_link_digest_check CHECK ((link_digest ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT email_outbox_link_key_id_check CHECK ((link_key_id ~ '^[a-z0-9-]{1,32}$'::text)),
    CONSTRAINT email_outbox_link_whole CHECK ((num_nonnulls(link_ciphertext, link_iv, link_auth_tag, link_wrap_iv, link_wrap_tag, link_wrapped_dek, link_key_id, link_format_version, link_generation) = ANY (ARRAY[0, 9]))),
    CONSTRAINT email_outbox_state_check CHECK ((state = ANY (ARRAY['pending'::text, 'sending'::text, 'sent'::text, 'failed'::text])))
);

ALTER TABLE ONLY app.email_outbox FORCE ROW LEVEL SECURITY;

ALTER TABLE app.email_outbox OWNER TO shoutory_owner;

CREATE TABLE app.email_suppressions (
    email_digest text NOT NULL,
    pepper_version text DEFAULT nullif(current_setting('app.pepper_version', true), '')
      CONSTRAINT email_suppressions_pepper_version_check CHECK (pepper_version ~ '^[0-9a-f]{8}$'),
    reason text NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT email_suppressions_email_digest_check CHECK ((email_digest ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT email_suppressions_reason_check CHECK ((reason = ANY (ARRAY['hard_bounce'::text, 'complaint'::text, 'unsubscribe'::text])))
);

ALTER TABLE ONLY app.email_suppressions FORCE ROW LEVEL SECURITY;

ALTER TABLE app.email_suppressions OWNER TO shoutory_owner;

CREATE TABLE app.feature_flag_overrides (
    id uuid DEFAULT uuidv7() NOT NULL,
    flag_key text NOT NULL,
    scope text NOT NULL,
    scope_id uuid,
    "on" boolean NOT NULL,
    CONSTRAINT feature_flag_overrides_scope_check CHECK ((scope = ANY (ARRAY['instance'::text, 'organization'::text, 'workspace'::text]))),
    CONSTRAINT feature_flag_overrides_scope_id_check CHECK (((scope = 'instance'::text) = (scope_id IS NULL)))
);

ALTER TABLE ONLY app.feature_flag_overrides FORCE ROW LEVEL SECURITY;

ALTER TABLE app.feature_flag_overrides OWNER TO shoutory_owner;

CREATE TABLE app.feature_flags (
    key text NOT NULL,
    description text NOT NULL,
    owner text NOT NULL,
    remove_by date NOT NULL,
    default_on boolean DEFAULT false NOT NULL,
    CONSTRAINT feature_flags_description_check CHECK (((char_length(description) >= 1) AND (char_length(description) <= 500))),
    CONSTRAINT feature_flags_key_check CHECK (((key ~ '^[a-z][a-z0-9_-]*$'::text) AND (char_length(key) <= 64))),
    CONSTRAINT feature_flags_owner_check CHECK (((char_length(owner) >= 1) AND (char_length(owner) <= 128)))
);

ALTER TABLE ONLY app.feature_flags FORCE ROW LEVEL SECURITY;

ALTER TABLE app.feature_flags OWNER TO shoutory_owner;

CREATE TABLE app.idempotency_keys (
    workspace_id uuid NOT NULL,
    principal_kind text NOT NULL,
    principal_id uuid NOT NULL,
    key text NOT NULL,
    request_hash bytea NOT NULL,
    state text DEFAULT 'in_flight'::text NOT NULL,
    in_flight_until timestamp with time zone DEFAULT (clock_timestamp() + '00:02:00'::interval) NOT NULL,
    holder uuid DEFAULT gen_random_uuid() NOT NULL,
    response_status integer,
    response_body jsonb,
    response_headers jsonb DEFAULT '{}'::jsonb NOT NULL,
    expires_at timestamp with time zone DEFAULT (clock_timestamp() + '24:00:00'::interval) NOT NULL,
    CONSTRAINT idempotency_keys_key_check CHECK (((char_length(key) >= 1) AND (char_length(key) <= 255))),
    CONSTRAINT idempotency_keys_principal_kind_check CHECK ((principal_kind = ANY (ARRAY['user'::text, 'service'::text]))),
    CONSTRAINT idempotency_keys_request_hash_check CHECK ((octet_length(request_hash) = 32)),
    CONSTRAINT idempotency_keys_response_headers_check CHECK (((jsonb_typeof(response_headers) = 'object'::text) AND (response_headers - ARRAY['etag'::text, 'location'::text, 'content-type'::text] = '{}'::jsonb))),
    CONSTRAINT idempotency_keys_response_body_check CHECK (((octet_length((response_body)::text) + octet_length((response_headers)::text)) <= 65536)),
    CONSTRAINT idempotency_keys_response_status_check CHECK (((response_status >= 100) AND (response_status <= 599))),
    CONSTRAINT idempotency_keys_state_check CHECK ((state = ANY (ARRAY['in_flight'::text, 'done'::text])))
);

ALTER TABLE ONLY app.idempotency_keys FORCE ROW LEVEL SECURITY;

ALTER TABLE app.idempotency_keys OWNER TO shoutory_owner;

CREATE TABLE app.instance_admins (
    user_id uuid NOT NULL,
    granted_by uuid
);

ALTER TABLE ONLY app.instance_admins FORCE ROW LEVEL SECURITY;

ALTER TABLE app.instance_admins OWNER TO shoutory_owner;

CREATE TABLE app.instance_settings (
    key text NOT NULL,
    value jsonb NOT NULL,
    updated_by uuid,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT instance_settings_key_check CHECK (((key = 'signup_enabled'::text) OR ((key = ANY (ARRAY['social_google_client_id'::text, 'social_github_client_id'::text])) AND (jsonb_typeof(value) = 'string'::text) AND ((char_length((value #>> '{}'::text[])) >= 1) AND (char_length((value #>> '{}'::text[])) <= 512))) OR ((key = ANY (ARRAY['social_google_client_secret'::text, 'social_github_client_secret'::text])) AND (jsonb_typeof(value) = 'object'::text) AND (value ?& ARRAY['formatVersion'::text, 'keyId'::text, 'iv'::text, 'ciphertext'::text, 'tag'::text, 'wrapIv'::text, 'wrapTag'::text, 'wrappedDek'::text, 'generation'::text]) AND (jsonb_typeof((value -> 'generation'::text)) = 'number'::text) AND (jsonb_typeof((value -> 'keyId'::text)) = 'string'::text)) OR ((key = 'job_retention_next'::text) AND (jsonb_typeof(value) = 'string'::text)) OR ((key = 'notice'::text) AND (jsonb_typeof(value) = 'object'::text) AND (value ?& ARRAY['text'::text, 'ends_at'::text]) AND (jsonb_typeof((value -> 'text'::text)) = 'string'::text) AND ((char_length((value ->> 'text'::text)) >= 1) AND (char_length((value ->> 'text'::text)) <= 500)) AND (jsonb_typeof((value -> 'ends_at'::text)) = 'string'::text))))
);

ALTER TABLE ONLY app.instance_settings FORCE ROW LEVEL SECURITY;

ALTER TABLE app.instance_settings OWNER TO shoutory_owner;

SET ROLE shoutory_definer;
CREATE TABLE app.outbox (
    id uuid DEFAULT uuidv7() NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    xid xid8 DEFAULT pg_current_xact_id() NOT NULL,
    workspace_id uuid,
    type text NOT NULL,
    payload jsonb DEFAULT '{}'::jsonb NOT NULL,
    dispatched_at timestamp with time zone,
    claimed_until timestamp with time zone,
    attempts integer DEFAULT 0 NOT NULL,
    dead_at timestamp with time zone,
    CONSTRAINT outbox_payload_check CHECK ((octet_length((payload)::text) <= 16384)),
    CONSTRAINT outbox_type_check CHECK (((type ~ '^[a-z]+(\.[a-z_]+)+$'::text) AND (char_length(type) <= 64)))
)
PARTITION BY RANGE (created_at);

ALTER TABLE ONLY app.outbox FORCE ROW LEVEL SECURITY;

ALTER TABLE app.outbox OWNER TO shoutory_definer;

RESET ROLE;
CREATE TABLE app.rate_buckets (
    scope text NOT NULL,
    key text NOT NULL,
    tokens double precision NOT NULL,
    refilled_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    paused_until timestamp with time zone,
    pause_reason text,
    CONSTRAINT rate_buckets_key_check CHECK ((key ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT rate_buckets_pause_reason_check CHECK (((pause_reason IS NULL) OR ((char_length(pause_reason) >= 1) AND (char_length(pause_reason) <= 64)))),
    CONSTRAINT rate_buckets_scope_check CHECK ((scope = ANY (ARRAY['login_account'::text, 'login_known'::text,'login_ip'::text, 'verification_resend'::text, 'signup_invited'::text, 'invite'::text, 'invite_accept'::text, 'invite_peek'::text, 'invite_join'::text, 'unsubscribe'::text,'two_factor'::text, 'password_reset'::text, 'email_change'::text, 'totp_code'::text, 'link_confirm'::text, 'tenant_create'::text, 'connect_start'::text, 'connect_callback'::text, 'post_autosave'::text, 'account'::text, 'chat'::text, 'webhook'::text, 'instance'::text, 'app'::text, 'mention_lookup'::text, 'link_card'::text, 'shortener_test'::text, 'magic_link_send_email'::text, 'magic_link_send_ip'::text, 'magic_link_guess_ip'::text, 'portal_ip'::text, 'portal_link'::text, 'portal_new_link'::text, 'portal_lock_notice'::text, 'portal_mail'::text, 'portal_read'::text, 'portal_decide'::text, 'portal_comment'::text, 'share_ip'::text, 'share_link'::text, 'share_comment'::text, 'connect_link_ip'::text, 'connect_link'::text, 'connect_link_callback'::text, 'target_test_message'::text, 'sso_discover_ip'::text, 'sso_start_ip'::text, 'branding_check'::text, 'api_key'::text, 'api_user'::text, 'session_user'::text, 'ip'::text,'api_validate'::text, 'cimd_fetch_ip'::text, 'cimd_fetch_host'::text, 'cimd_fetch_global'::text, 'oauth_register_ip'::text, 'oauth_register_global'::text, 'webhook_test'::text, 'webhook_workspace'::text,'oauth_token_ip'::text, 'device_code_ip'::text, 'device_guess_user'::text, 'device_guess_ip'::text, 'oauth_revoke_ip'::text, 'oauth_refused_ip'::text, 'oauth_refused_global'::text, 'oauth_authorize_user'::text, 'oauth_authorize_ip'::text])))
);

ALTER TABLE ONLY app.rate_buckets FORCE ROW LEVEL SECURITY;

ALTER TABLE app.rate_buckets OWNER TO shoutory_owner;

CREATE TABLE app.retention_classes (
    class text NOT NULL,
    table_name text NOT NULL,
    kind text NOT NULL,
    event_column text,
    retain interval NOT NULL,
    partition_unit text,
    scan_filter text,
    CONSTRAINT retention_classes_class_check CHECK ((class ~ '^[a-z_.]+$'::text)),
    CONSTRAINT retention_classes_kind_check CHECK ((kind = ANY (ARRAY['window'::text, 'partition'::text]))),
    CONSTRAINT retention_classes_partition_unit_check CHECK ((partition_unit = ANY (ARRAY['day'::text, 'month'::text]))),
    CONSTRAINT retention_classes_retain_check CHECK ((retain > '00:00:00'::interval)),
    CONSTRAINT retention_classes_shape_check CHECK ((((kind = 'window'::text) AND (event_column IS NOT NULL) AND (scan_filter IS NOT NULL) AND (partition_unit IS NULL)) OR ((kind = 'partition'::text) AND (event_column IS NULL) AND (scan_filter IS NULL) AND (partition_unit IS NOT NULL))))
);

ALTER TABLE ONLY app.retention_classes FORCE ROW LEVEL SECURITY;

ALTER TABLE app.retention_classes OWNER TO shoutory_owner;

CREATE TABLE app.worker_heartbeats (
    worker_id text NOT NULL,
    role text NOT NULL,
    started_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    seen_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    name text,
    version text,
    stopped_at timestamp with time zone,
    dismissed_at timestamp with time zone,
    CONSTRAINT worker_heartbeats_role_check CHECK ((role = ANY (ARRAY['api'::text, 'worker'::text, 'all'::text]))),
    CONSTRAINT worker_heartbeats_worker_id_check CHECK (((char_length(worker_id) >= 1) AND (char_length(worker_id) <= 128))),
    CONSTRAINT worker_heartbeats_name_check CHECK (((char_length(name) >= 1) AND (char_length(name) <= 128))),
    CONSTRAINT worker_heartbeats_version_check CHECK (((char_length(version) >= 1) AND (char_length(version) <= 64)))
);

ALTER TABLE ONLY app.worker_heartbeats FORCE ROW LEVEL SECURITY;

ALTER TABLE app.worker_heartbeats OWNER TO shoutory_owner;

-- One row for each copy and minute. An empty figure is one that could not be read; an empty limit, no limit of its own.
CREATE TABLE app.copy_minutes (
    copy_id text NOT NULL,
    minute timestamp with time zone NOT NULL,
    total integer NOT NULL,
    failed integer NOT NULL,
    refused integer NOT NULL,
    bands integer[] NOT NULL,
    cpu_used double precision,
    cpu_allowed double precision,
    mem_peak bigint,
    mem_limit bigint,
    mem_machine bigint,
    new_kills integer,
    storage_free bigint,
    storage_total bigint,
    ffmpeg text,
    CONSTRAINT copy_minutes_copy_id_check CHECK (((char_length(copy_id) >= 1) AND (char_length(copy_id) <= 128))),
    CONSTRAINT copy_minutes_minute_check CHECK ((minute = date_trunc('minute'::text, minute, 'UTC'::text))),
    CONSTRAINT copy_minutes_requests_check CHECK (((total >= 0) AND (failed >= 0) AND (refused >= 0) AND ((failed + refused) <= total))),
    CONSTRAINT copy_minutes_bands_check CHECK (((cardinality(bands) = 11) AND (array_position(bands, NULL::integer) IS NULL) AND (0 <= ALL (bands)))),
    CONSTRAINT copy_minutes_figures_check CHECK (((cpu_used >= (0)::double precision) AND (cpu_allowed >= (0)::double precision) AND (mem_peak >= 0) AND (mem_limit >= 0) AND (mem_machine >= 0) AND (new_kills >= 0) AND (storage_free >= 0) AND (storage_total >= 0))),
    CONSTRAINT copy_minutes_ffmpeg_check CHECK ((char_length(ffmpeg) <= 64))
);

ALTER TABLE ONLY app.copy_minutes FORCE ROW LEVEL SECURITY;

ALTER TABLE app.copy_minutes OWNER TO shoutory_owner;

-- What is wrong with the installation, as one copy last worked it out for all of them.
CREATE TABLE app.status_causes (
    only_row boolean DEFAULT true NOT NULL,
    causes jsonb,
    evaluated_at timestamp with time zone,
    claimed_at timestamp with time zone,
    CONSTRAINT status_causes_only_row_check CHECK (only_row),
    CONSTRAINT status_causes_causes_check CHECK (((jsonb_typeof(causes) = 'object'::text) AND (octet_length((causes)::text) <= 16384)))
);

ALTER TABLE ONLY app.status_causes FORCE ROW LEVEL SECURITY;

ALTER TABLE app.status_causes OWNER TO shoutory_owner;

CREATE TABLE app.restore_state (
    only_row boolean DEFAULT true NOT NULL,
    mark bigint DEFAULT 0 NOT NULL,
    holding boolean DEFAULT false NOT NULL,
    stored boolean DEFAULT false NOT NULL,
    CONSTRAINT restore_state_only_row_check CHECK (only_row),
    CONSTRAINT restore_state_mark_check CHECK ((mark >= 0))
);

ALTER TABLE ONLY app.restore_state FORCE ROW LEVEL SECURITY;

ALTER TABLE app.restore_state OWNER TO shoutory_owner;

ALTER TABLE ONLY app.email_outbox
    ADD CONSTRAINT email_outbox_pkey PRIMARY KEY (id);

ALTER TABLE ONLY app.email_suppressions
    ADD CONSTRAINT email_suppressions_pkey PRIMARY KEY (email_digest);

ALTER TABLE ONLY app.feature_flag_overrides
    ADD CONSTRAINT feature_flag_overrides_pkey PRIMARY KEY (id);

ALTER TABLE ONLY app.feature_flag_overrides
    ADD CONSTRAINT feature_flag_overrides_scope_key UNIQUE NULLS NOT DISTINCT (flag_key, scope, scope_id);

ALTER TABLE ONLY app.feature_flags
    ADD CONSTRAINT feature_flags_pkey PRIMARY KEY (key);

ALTER TABLE ONLY app.idempotency_keys
    ADD CONSTRAINT idempotency_keys_pkey PRIMARY KEY (workspace_id, principal_kind, principal_id, key);

ALTER TABLE ONLY app.instance_admins
    ADD CONSTRAINT instance_admins_pkey PRIMARY KEY (user_id);

ALTER TABLE ONLY app.instance_settings
    ADD CONSTRAINT instance_settings_pkey PRIMARY KEY (key);

SET ROLE shoutory_definer;
ALTER TABLE ONLY app.outbox
    ADD CONSTRAINT outbox_pkey PRIMARY KEY (created_at, id);

RESET ROLE;
ALTER TABLE ONLY app.rate_buckets
    ADD CONSTRAINT rate_buckets_pkey PRIMARY KEY (scope, key);

ALTER TABLE ONLY app.retention_classes
    ADD CONSTRAINT retention_classes_pkey PRIMARY KEY (class);

ALTER TABLE ONLY app.worker_heartbeats
    ADD CONSTRAINT worker_heartbeats_pkey PRIMARY KEY (worker_id);

ALTER TABLE ONLY app.copy_minutes
    ADD CONSTRAINT copy_minutes_pkey PRIMARY KEY (copy_id, minute);

ALTER TABLE ONLY app.restore_state
    ADD CONSTRAINT restore_state_pkey PRIMARY KEY (only_row);

ALTER TABLE ONLY app.status_causes
    ADD CONSTRAINT status_causes_pkey PRIMARY KEY (only_row);


CREATE TABLE app.admin_links (
    token_digest text NOT NULL,
    user_id uuid,
    expires_at timestamp with time zone NOT NULL,
    claimed_until timestamp with time zone,
    kind text DEFAULT 'admin'::text NOT NULL,
    made_by uuid,
    CONSTRAINT admin_links_pkey PRIMARY KEY (token_digest),
    CONSTRAINT admin_links_token_digest_check CHECK ((token_digest ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT admin_links_kind_check CHECK ((kind = ANY (ARRAY['admin'::text, 'password'::text]))),
    CONSTRAINT admin_links_password_check CHECK (((kind <> 'password'::text) OR ((user_id IS NOT NULL) AND (made_by IS NOT NULL)))),
    CONSTRAINT admin_links_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth."user"(id) ON DELETE CASCADE,
    CONSTRAINT admin_links_made_by_fkey FOREIGN KEY (made_by) REFERENCES auth."user"(id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX admin_links_password_user_key ON app.admin_links USING btree (user_id) WHERE (kind = 'password'::text);

ALTER TABLE app.admin_links OWNER TO shoutory_owner;
ALTER TABLE app.admin_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE ONLY app.admin_links FORCE ROW LEVEL SECURITY;

SET ROLE shoutory_definer;
CREATE TRIGGER outbox_notify_trigger AFTER INSERT ON app.outbox FOR EACH STATEMENT EXECUTE FUNCTION app.outbox_notify();

RESET ROLE;
ALTER TABLE ONLY app.feature_flag_overrides
    ADD CONSTRAINT feature_flag_overrides_flag_key_fkey FOREIGN KEY (flag_key) REFERENCES app.feature_flags(key) ON DELETE CASCADE;

ALTER TABLE ONLY app.instance_admins
    ADD CONSTRAINT instance_admins_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth."user"(id) ON DELETE CASCADE;

ALTER TABLE app.email_outbox ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.email_suppressions ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.feature_flag_overrides ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.feature_flags ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.idempotency_keys ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.instance_admins ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.instance_settings ENABLE ROW LEVEL SECURITY;

SET ROLE shoutory_definer;
ALTER TABLE app.outbox ENABLE ROW LEVEL SECURITY;

RESET ROLE;
CREATE POLICY portal_restrictive ON app.idempotency_keys AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

ALTER TABLE app.rate_buckets ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.retention_classes ENABLE ROW LEVEL SECURITY;

CREATE POLICY w_delete ON app.idempotency_keys FOR DELETE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_insert ON app.idempotency_keys FOR INSERT TO shoutory_app, shoutory_worker WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_select ON app.idempotency_keys FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

CREATE POLICY w_update ON app.idempotency_keys FOR UPDATE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])))) WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

ALTER TABLE app.worker_heartbeats ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.copy_minutes ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.restore_state ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.status_causes ENABLE ROW LEVEL SECURITY;

SET ROLE shoutory_definer;
REVOKE ALL ON FUNCTION app.admin_codes() FROM PUBLIC;

REVOKE ALL ON FUNCTION app.bucket_limits(scope text) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.bucket_pause(p_key text, p_scope text, p_until timestamp with time zone, p_reason text) FROM PUBLIC;
GRANT ALL ON FUNCTION app.bucket_pause(p_key text, p_scope text, p_until timestamp with time zone, p_reason text) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.bucket_policy(scope text) FROM PUBLIC;
GRANT ALL ON FUNCTION app.bucket_policy(scope text) TO shoutory_auth;

REVOKE ALL ON FUNCTION app.bucket_take(key text, scope text, cost integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.bucket_take(key text, scope text, cost integer) TO shoutory_auth;
GRANT ALL ON FUNCTION app.bucket_take(key text, scope text, cost integer) TO shoutory_app;
GRANT ALL ON FUNCTION app.bucket_take(key text, scope text, cost integer) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.bucket_take_scoped(p_key text, p_scope text, p_capacity integer, p_window_seconds integer, p_cost integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.bucket_take_scoped(p_key text, p_scope text, p_capacity integer, p_window_seconds integer, p_cost integer) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.email_outbox_claim(lim integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.email_outbox_claim(lim integer) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.email_outbox_enqueue(id uuid, workspace_id uuid, recipient text, template text, locale text, vars jsonb, link_ciphertext bytea, link_iv bytea, link_auth_tag bytea, link_wrap_iv bytea, link_wrap_tag bytea, link_wrapped_dek bytea, link_key_id text, link_format_version integer, link_digest text, priority smallint, max_attempts smallint) FROM PUBLIC;
GRANT ALL ON FUNCTION app.email_outbox_enqueue(id uuid, workspace_id uuid, recipient text, template text, locale text, vars jsonb, link_ciphertext bytea, link_iv bytea, link_auth_tag bytea, link_wrap_iv bytea, link_wrap_tag bytea, link_wrapped_dek bytea, link_key_id text, link_format_version integer, link_digest text, priority smallint, max_attempts smallint) TO shoutory_auth;
GRANT ALL ON FUNCTION app.email_outbox_enqueue(id uuid, workspace_id uuid, recipient text, template text, locale text, vars jsonb, link_ciphertext bytea, link_iv bytea, link_auth_tag bytea, link_wrap_iv bytea, link_wrap_tag bytea, link_wrapped_dek bytea, link_key_id text, link_format_version integer, link_digest text, priority smallint, max_attempts smallint) TO shoutory_app;

REVOKE ALL ON FUNCTION app.email_outbox_mark(id uuid, attempt integer, ok boolean) FROM PUBLIC;
GRANT ALL ON FUNCTION app.email_outbox_mark(id uuid, attempt integer, ok boolean) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.email_outbox_reseal_batch(lim integer, active_key_id text, after_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.email_outbox_reseal_batch(lim integer, active_key_id text, after_id uuid) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.email_outbox_reseal_write(id uuid, expected_generation integer, link_ciphertext bytea, link_iv bytea, link_auth_tag bytea, link_wrap_iv bytea, link_wrap_tag bytea, link_wrapped_dek bytea, link_key_id text, link_format_version integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.email_outbox_reseal_write(id uuid, expected_generation integer, link_ciphertext bytea, link_iv bytea, link_auth_tag bytea, link_wrap_iv bytea, link_wrap_tag bytea, link_wrapped_dek bytea, link_key_id text, link_format_version integer) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.email_suppression_add(email_digest text, reason text) FROM PUBLIC;
GRANT ALL ON FUNCTION app.email_suppression_add(email_digest text, reason text) TO shoutory_worker;
GRANT ALL ON FUNCTION app.email_suppression_add(email_digest text, reason text) TO shoutory_app;

REVOKE ALL ON FUNCTION app.ensure_partitions() FROM PUBLIC;
GRANT ALL ON FUNCTION app.ensure_partitions() TO shoutory_worker;

REVOKE ALL ON FUNCTION app.feature_flag_override_set(flag_key text, enabled boolean, request_id text, ip_hmac bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.feature_flag_override_set(flag_key text, enabled boolean, request_id text, ip_hmac bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.flags_read() FROM PUBLIC;
GRANT ALL ON FUNCTION app.flags_read() TO shoutory_app;
GRANT ALL ON FUNCTION app.flags_read() TO shoutory_worker;

REVOKE ALL ON FUNCTION app.heartbeat(p_id uuid, p_token bigint, p_owner text, p_extend_seconds integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.heartbeat(p_id uuid, p_token bigint, p_owner text, p_extend_seconds integer) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.instance_admin_check() FROM PUBLIC;
GRANT ALL ON FUNCTION app.instance_admin_check() TO shoutory_app;

REVOKE ALL ON FUNCTION app.instance_admin_exists() FROM PUBLIC;
GRANT ALL ON FUNCTION app.instance_admin_exists() TO shoutory_app;

REVOKE ALL ON FUNCTION app.admin_link_create(p_digest text, p_email text, p_held_as text, p_request_id text) FROM PUBLIC;
GRANT ALL ON FUNCTION app.admin_link_create(p_digest text, p_email text, p_held_as text, p_request_id text) TO shoutory_auth;

REVOKE ALL ON FUNCTION app.admin_link_claim(p_digest text) FROM PUBLIC;
GRANT ALL ON FUNCTION app.admin_link_claim(p_digest text) TO shoutory_auth;

REVOKE ALL ON FUNCTION app.admin_link_release(p_digest text) FROM PUBLIC;
GRANT ALL ON FUNCTION app.admin_link_release(p_digest text) TO shoutory_auth;

REVOKE ALL ON FUNCTION app.admin_link_spend(p_digest text, p_user uuid, p_password_hash text, p_request_id text, p_ip_hmac bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.admin_link_spend(p_digest text, p_user uuid, p_password_hash text, p_request_id text, p_ip_hmac bytea) TO shoutory_auth;

REVOKE ALL ON FUNCTION app.instance_admin_enter(fname text) FROM PUBLIC;

REVOKE ALL ON FUNCTION app.instance_setting_set(key text, value jsonb, request_id text, ip_hmac bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.instance_setting_set(key text, value jsonb, request_id text, ip_hmac bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.instance_settings_read() FROM PUBLIC;
GRANT ALL ON FUNCTION app.instance_settings_read() TO shoutory_app;

REVOKE ALL ON FUNCTION app.instance_notice_set(p_text text, p_ends_at timestamp with time zone, p_request_id text, p_ip_hmac bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.instance_notice_set(p_text text, p_ends_at timestamp with time zone, p_request_id text, p_ip_hmac bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.instance_notice_read() FROM PUBLIC;
GRANT ALL ON FUNCTION app.instance_notice_read() TO shoutory_app;

REVOKE ALL ON FUNCTION app.job_note_write(p_key text, p_value jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION app.job_note_write(p_key text, p_value jsonb) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.job_note_read(p_key text) FROM PUBLIC;
GRANT ALL ON FUNCTION app.job_note_read(p_key text) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.instance_settings_reseal_batch(lim integer, active_key_id text, after_id text) FROM PUBLIC;
GRANT ALL ON FUNCTION app.instance_settings_reseal_batch(lim integer, active_key_id text, after_id text) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.instance_settings_reseal_write(p_id text, p_generation integer, p_ciphertext bytea, p_iv bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_key_id text, p_format_version integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.instance_settings_reseal_write(p_id text, p_generation integer, p_ciphertext bytea, p_iv bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_key_id text, p_format_version integer) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.instance_user_list(p_after uuid, p_limit integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.instance_user_list(p_after uuid, p_limit integer) TO shoutory_app;

REVOKE ALL ON FUNCTION app.instance_user_suspend(p_user uuid, p_suspended boolean, p_request_id text, p_ip_hmac bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.instance_user_suspend(p_user uuid, p_suspended boolean, p_request_id text, p_ip_hmac bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.password_link_create(p_user uuid, p_digest text, p_request_id text, p_ip_hmac bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.password_link_create(p_user uuid, p_digest text, p_request_id text, p_ip_hmac bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.instance_workspace_list(p_after uuid, p_limit integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.instance_workspace_list(p_after uuid, p_limit integer) TO shoutory_app;

REVOKE ALL ON FUNCTION app.instance_workspace_restore(p_workspace uuid, p_now timestamp with time zone, p_request_id text, p_ip_hmac bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.instance_workspace_restore(p_workspace uuid, p_now timestamp with time zone, p_request_id text, p_ip_hmac bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.job_lag(p_leave_out text[]) FROM PUBLIC;
GRANT ALL ON FUNCTION app.job_lag(p_leave_out text[]) TO shoutory_app, shoutory_worker;

REVOKE ALL ON FUNCTION app.causes_claim(p_now timestamptz) FROM PUBLIC;
GRANT ALL ON FUNCTION app.causes_claim(p_now timestamptz) TO shoutory_app, shoutory_worker;

REVOKE ALL ON FUNCTION app.causes_store(p_now timestamptz, p_causes jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION app.causes_store(p_now timestamptz, p_causes jsonb) TO shoutory_app, shoutory_worker;

REVOKE ALL ON FUNCTION app.causes_read() FROM PUBLIC;
GRANT ALL ON FUNCTION app.causes_read() TO shoutory_app, shoutory_worker;

REVOKE ALL ON FUNCTION app.jobs_waiting(p_leave_out text[]) FROM PUBLIC;
GRANT ALL ON FUNCTION app.jobs_waiting(p_leave_out text[]) TO shoutory_app;

REVOKE ALL ON FUNCTION app.request_figures(p_now timestamptz) FROM PUBLIC;
GRANT ALL ON FUNCTION app.request_figures(p_now timestamptz) TO shoutory_app;
GRANT ALL ON FUNCTION app.request_figures(p_now timestamptz) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.work_figures(p_now timestamptz) FROM PUBLIC;
GRANT ALL ON FUNCTION app.work_figures(p_now timestamptz) TO shoutory_app;

REVOKE ALL ON FUNCTION app.database_figures() FROM PUBLIC;
GRANT ALL ON FUNCTION app.database_figures() TO shoutory_app;
GRANT ALL ON FUNCTION app.database_figures() TO shoutory_worker;

REVOKE ALL ON FUNCTION app.mail_branding(p_ws uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.mail_branding(p_ws uuid) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.mail_sender_refused(p_ws uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.mail_sender_refused(p_ws uuid) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.outbox_claim(lim integer, only_types text[], skip_types text[]) FROM PUBLIC;
GRANT ALL ON FUNCTION app.outbox_claim(lim integer, only_types text[], skip_types text[]) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.outbox_fail(id uuid, created_at text, attempt integer, final boolean) FROM PUBLIC;
GRANT ALL ON FUNCTION app.outbox_fail(id uuid, created_at text, attempt integer, final boolean) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.outbox_heartbeat(id uuid, created_at text, attempt integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.outbox_heartbeat(id uuid, created_at text, attempt integer) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.outbox_lag() FROM PUBLIC;
GRANT ALL ON FUNCTION app.outbox_lag() TO shoutory_app, shoutory_worker;

REVOKE ALL ON FUNCTION app.outbox_mark(id uuid, created_at text, attempt integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.outbox_mark(id uuid, created_at text, attempt integer) TO shoutory_worker;
REVOKE ALL ON FUNCTION app.outbox_mark_set(ids uuid[], created_ats text[], attempts integer[]) FROM PUBLIC;
GRANT ALL ON FUNCTION app.outbox_mark_set(ids uuid[], created_ats text[], attempts integer[]) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.outbox_release(id uuid, created_at text, attempt integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.outbox_release(id uuid, created_at text, attempt integer) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.outbox_notify() FROM PUBLIC;

REVOKE ALL ON FUNCTION app.purge_expired(class text) FROM PUBLIC;
GRANT ALL ON FUNCTION app.purge_expired(class text) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.purge_probe(p_kind text, p_subject uuid, p_now timestamp with time zone, p_limit integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.purge_probe(p_kind text, p_subject uuid, p_now timestamp with time zone, p_limit integer) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.sealed_key_ids() FROM PUBLIC;
GRANT ALL ON FUNCTION app.sealed_key_ids() TO shoutory_app;
GRANT ALL ON FUNCTION app.sealed_key_ids() TO shoutory_worker;

RESET ROLE;
REVOKE ALL ON FUNCTION app.service_kind() FROM PUBLIC;
GRANT ALL ON FUNCTION app.service_kind() TO shoutory_app;
GRANT ALL ON FUNCTION app.service_kind() TO shoutory_worker;
GRANT ALL ON FUNCTION app.service_kind() TO shoutory_definer;

SET ROLE shoutory_definer;
REVOKE ALL ON FUNCTION app.social_provider_set(p_provider text, p_client_id text, p_secret jsonb, request_id text, ip_hmac bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.social_provider_set(p_provider text, p_client_id text, p_secret jsonb, request_id text, ip_hmac bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.social_providers_runtime() FROM PUBLIC;
GRANT ALL ON FUNCTION app.social_providers_runtime() TO shoutory_auth;

REVOKE ALL ON FUNCTION app.social_secret_generation(p_provider text) FROM PUBLIC;
GRANT ALL ON FUNCTION app.social_secret_generation(p_provider text) TO shoutory_app;

REVOKE ALL ON FUNCTION app.copy_report(p_copy text, p_role text, p_name text, p_version text, p_stopped boolean, p_minute timestamp with time zone, p_figures jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION app.copy_report(p_copy text, p_role text, p_name text, p_version text, p_stopped boolean, p_minute timestamp with time zone, p_figures jsonb) TO shoutory_app, shoutory_worker;

REVOKE ALL ON FUNCTION app.copy_status() FROM PUBLIC;
GRANT ALL ON FUNCTION app.copy_status() TO shoutory_app, shoutory_worker;

REVOKE ALL ON FUNCTION app.copy_dismiss(p_copy text, p_request_id text, p_ip_hmac bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.copy_dismiss(p_copy text, p_request_id text, p_ip_hmac bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.worker_status() FROM PUBLIC;
GRANT ALL ON FUNCTION app.worker_status() TO shoutory_app, shoutory_worker;

REVOKE ALL ON FUNCTION app.restore_state_read() FROM PUBLIC;
GRANT ALL ON FUNCTION app.restore_state_read() TO shoutory_app, shoutory_worker;

REVOKE ALL ON FUNCTION app.restore_mark_raise() FROM PUBLIC;
GRANT ALL ON FUNCTION app.restore_mark_raise() TO shoutory_worker;

REVOKE ALL ON FUNCTION app.restore_mark_stored() FROM PUBLIC;
GRANT ALL ON FUNCTION app.restore_mark_stored() TO shoutory_worker;

REVOKE ALL ON FUNCTION app.restore_begin() FROM PUBLIC;
GRANT ALL ON FUNCTION app.restore_begin() TO shoutory_worker;

REVOKE ALL ON FUNCTION app.restore_finish(p_mark bigint) FROM PUBLIC;
GRANT ALL ON FUNCTION app.restore_finish(p_mark bigint) TO shoutory_worker;

RESET ROLE;
GRANT SELECT,UPDATE ON TABLE app.restore_state TO shoutory_definer;
GRANT SELECT,UPDATE ON TABLE app.status_causes TO shoutory_definer;
GRANT SELECT,INSERT,DELETE ON TABLE app.email_outbox TO shoutory_definer;

GRANT UPDATE(state) ON TABLE app.email_outbox TO shoutory_definer;

GRANT UPDATE(attempts) ON TABLE app.email_outbox TO shoutory_definer;

GRANT UPDATE(next_attempt_at) ON TABLE app.email_outbox TO shoutory_definer;

GRANT UPDATE(link_ciphertext) ON TABLE app.email_outbox TO shoutory_definer;

GRANT UPDATE(link_iv) ON TABLE app.email_outbox TO shoutory_definer;

GRANT UPDATE(link_auth_tag) ON TABLE app.email_outbox TO shoutory_definer;

GRANT UPDATE(link_wrap_iv) ON TABLE app.email_outbox TO shoutory_definer;

GRANT UPDATE(link_wrap_tag) ON TABLE app.email_outbox TO shoutory_definer;

GRANT UPDATE(link_wrapped_dek) ON TABLE app.email_outbox TO shoutory_definer;

GRANT UPDATE(link_key_id) ON TABLE app.email_outbox TO shoutory_definer;

GRANT UPDATE(link_format_version) ON TABLE app.email_outbox TO shoutory_definer;

GRANT UPDATE(link_generation) ON TABLE app.email_outbox TO shoutory_definer;

GRANT UPDATE(claimed_until) ON TABLE app.email_outbox TO shoutory_definer;

GRANT SELECT,INSERT ON TABLE app.email_suppressions TO shoutory_definer;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE app.feature_flag_overrides TO shoutory_definer;

GRANT SELECT ON TABLE app.feature_flags TO shoutory_definer;

GRANT SELECT,INSERT,DELETE ON TABLE app.idempotency_keys TO shoutory_definer;

GRANT UPDATE(request_hash) ON TABLE app.idempotency_keys TO shoutory_definer;

GRANT UPDATE(state) ON TABLE app.idempotency_keys TO shoutory_definer;

GRANT UPDATE(in_flight_until) ON TABLE app.idempotency_keys TO shoutory_definer;

GRANT UPDATE(response_status) ON TABLE app.idempotency_keys TO shoutory_definer;

GRANT UPDATE(response_body) ON TABLE app.idempotency_keys TO shoutory_definer;

GRANT UPDATE(response_headers) ON TABLE app.idempotency_keys TO shoutory_definer;

GRANT UPDATE(holder) ON TABLE app.idempotency_keys TO shoutory_definer;

GRANT UPDATE(expires_at) ON TABLE app.idempotency_keys TO shoutory_definer;

GRANT SELECT,INSERT ON TABLE app.instance_admins TO shoutory_definer;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE app.admin_links TO shoutory_definer;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE app.instance_settings TO shoutory_definer;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE app.rate_buckets TO shoutory_definer;

GRANT SELECT ON TABLE app.retention_classes TO shoutory_definer;

GRANT SELECT ON TABLE app.schema_migrations TO shoutory_app;
GRANT SELECT ON TABLE app.schema_migrations TO shoutory_worker;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE app.worker_heartbeats TO shoutory_definer;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE app.copy_minutes TO shoutory_definer;
