-- The definers of the team-chat targets and of their deliveries. A save takes the workspace row first, so two saves
-- that would pass the cap together run one after the other. A delivery is claimed with a lease; a claim that lapsed
-- after its request may have started ends failed and is never sent again. The mark of a delivery takes the target,
-- then the delivery, then writes the notice, so a target that keeps failing tells the Admins once per episode.
CALL app.grant_purposes('notification_kind_groups', 'SELECT', ARRAY['notification_delivery_claim']);

SET ROLE shoutory_definer;

-- A new target is generation 1 and counts against the cap of 10; a rotation moves the generation by one, keeps the
-- kind and clears the failure count, because a new address starts a new episode.
CREATE FUNCTION app.notification_target_save(
  p_ws uuid, p_id uuid, p_kind text, p_name text, p_groups text[], p_generation integer,
  p_format_version integer, p_key_id text, p_iv bytea, p_ciphertext bytea, p_auth_tag bytea, p_wrap_iv bytea,
  p_wrap_tag bytea, p_wrapped_dek bytea)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  held record;
BEGIN
  PERFORM set_config('app.job_purpose', 'notification_target_save', true);
  PERFORM app.credential_caller(p_ws);
  IF p_id IS NULL OR p_kind IS NULL OR p_kind NOT IN ('slack', 'discord', 'telegram') OR p_name IS NULL
     OR char_length(p_name) NOT BETWEEN 1 AND 60 OR p_groups IS NULL OR p_generation IS NULL THEN
    RAISE EXCEPTION 'notification_target: the kind, the name or the groups are not valid' USING ERRCODE = '22023';
  END IF;
  PERFORM 1 FROM app.workspaces AS w WHERE w.id = p_ws FOR NO KEY UPDATE;
  SELECT t.kind, t.generation INTO held FROM app.notification_targets AS t
    WHERE t.workspace_id = p_ws AND t.id = p_id FOR UPDATE;
  IF NOT FOUND THEN
    IF p_generation <> 1 THEN
      RAISE EXCEPTION 'notification_target: version_changed' USING ERRCODE = 'SH409';
    END IF;
    IF (SELECT count(*) FROM app.notification_targets AS t WHERE t.workspace_id = p_ws) >= 10 THEN
      RAISE EXCEPTION 'notification_target: this workspace holds the most targets it may' USING ERRCODE = '54000';
    END IF;
    INSERT INTO app.notification_targets (id, workspace_id, kind, name, event_groups, generation,
        secret_format_version, secret_key_id, secret_iv, secret_ciphertext, secret_auth_tag, secret_wrap_iv,
        secret_wrap_tag, secret_wrapped_dek)
      VALUES (p_id, p_ws, p_kind, p_name, p_groups, p_generation, p_format_version, p_key_id, p_iv, p_ciphertext,
        p_auth_tag, p_wrap_iv, p_wrap_tag, p_wrapped_dek);
  ELSE
    IF held.kind <> p_kind THEN
      RAISE EXCEPTION 'notification_target: wrong_state' USING ERRCODE = 'SH422';
    END IF;
    IF held.generation + 1 <> p_generation THEN
      RAISE EXCEPTION 'notification_target: version_changed' USING ERRCODE = 'SH409';
    END IF;
    UPDATE app.notification_targets AS t SET name = p_name, event_groups = p_groups, generation = p_generation,
        secret_format_version = p_format_version, secret_key_id = p_key_id, secret_iv = p_iv,
        secret_ciphertext = p_ciphertext, secret_auth_tag = p_auth_tag, secret_wrap_iv = p_wrap_iv,
        secret_wrap_tag = p_wrap_tag, secret_wrapped_dek = p_wrapped_dek, consecutive_failures = 0,
        failing_since = NULL, last_error_code = NULL, updated_at = clock_timestamp()
      WHERE t.workspace_id = p_ws AND t.id = p_id;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN p_generation;
END
$$;

CREATE FUNCTION app.notification_target_delete(p_ws uuid, p_id uuid)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  gone integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'notification_target_delete', true);
  PERFORM app.credential_caller(p_ws);
  DELETE FROM app.notification_targets AS t WHERE t.workspace_id = p_ws AND t.id = p_id;
  GET DIAGNOSTICS gone = ROW_COUNT;
  IF gone = 0 THEN
    RAISE EXCEPTION 'notification_target: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN true;
END
$$;

-- Claims up to p_limit due deliveries, at most 5 for one target, each with a lease of one minute (a request lasts at
-- most ten seconds). A claim that lapsed ends failed, and does not count toward the failures of its target.
CREATE FUNCTION app.notification_delivery_claim(p_limit integer)
RETURNS TABLE (id uuid, workspace_id uuid, target_id uuid, target_kind text, target_name text, event_group text,
  subject_id uuid, level text, attempts integer)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM app.ledger_caller();
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'notification_delivery: the limit is not valid' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'notification_delivery_claim', true);
  UPDATE app.notification_deliveries AS d SET state = 'failed', claimed_until = NULL, last_error_code = 'claim_lapsed'
    WHERE d.state = 'sending' AND d.claimed_until < clock_timestamp();
  RETURN QUERY
    WITH due AS (
      SELECT d.id, row_number() OVER (PARTITION BY d.target_id ORDER BY d.next_attempt_at, d.id) AS place
        FROM app.notification_deliveries AS d
        WHERE d.state = 'pending' AND d.next_attempt_at <= clock_timestamp()
          AND NOT EXISTS (SELECT 1 FROM app.notification_deliveries AS s WHERE s.target_id = d.target_id
            AND s.state = 'sending' AND s.claimed_until >= clock_timestamp())),
    picked AS (
      SELECT d.id FROM app.notification_deliveries AS d JOIN due ON due.id = d.id WHERE due.place <= 5
        ORDER BY d.next_attempt_at, d.id LIMIT p_limit FOR UPDATE OF d SKIP LOCKED),
    moved AS (
      UPDATE app.notification_deliveries AS d SET state = 'sending', attempts = d.attempts + 1,
          claimed_until = clock_timestamp() + interval '1 minute'
        FROM picked WHERE d.id = picked.id
        RETURNING d.id, d.workspace_id, d.target_id, d.kind, d.subject_id, d.level, d.attempts)
    SELECT m.id, m.workspace_id, m.target_id, t.kind, t.name, g.event_group, m.subject_id, m.level, m.attempts
      FROM moved AS m
      JOIN app.notification_targets AS t ON t.workspace_id = m.workspace_id AND t.id = m.target_id
      JOIN app.notification_kind_groups AS g ON g.kind = m.kind
      ORDER BY m.id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- The outcome of one attempt. `sent` clears the failure count of the target; `rate_limited` waits the time the target
-- asked (at most 10 minutes) and does not count as an attempt; `retry` tries again after 1 and then 5 minutes and ends
-- failed on the third attempt; `failed` ends at once. A delivery that ends failed adds to the count of its target, and
-- the fifth in a row opens an episode: the Owners and Admins are told once, whatever the target does after.
CREATE FUNCTION app.notification_delivery_mark(
  p_id uuid, p_attempt integer, p_outcome text, p_cause text, p_retry_after integer)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  held record;
  ended boolean;
  failing timestamptz;
  waited integer;
  admins uuid[];
  who uuid;
  shown text;
BEGIN
  PERFORM app.ledger_caller();
  IF p_outcome IS NULL OR p_outcome NOT IN ('sent', 'rate_limited', 'retry', 'failed')
     OR (p_outcome IN ('retry', 'failed') AND (p_cause IS NULL OR p_cause !~ '^[a-z_]{1,40}$')) THEN
    RAISE EXCEPTION 'notification_delivery: the outcome or the cause is not valid' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'notification_delivery_mark', true);
  SELECT d.workspace_id, d.target_id INTO held FROM app.notification_deliveries AS d WHERE d.id = p_id;
  IF NOT FOUND THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN false;
  END IF;
  PERFORM 1 FROM app.notification_targets AS t WHERE t.workspace_id = held.workspace_id AND t.id = held.target_id
    FOR UPDATE;
  SELECT d.waits INTO waited FROM app.notification_deliveries AS d WHERE d.id = p_id AND d.state = 'sending'
    AND d.attempts = p_attempt FOR UPDATE;
  IF NOT FOUND THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN false;
  END IF;
  -- The tenth rate limited round in a row ends the delivery, like any other that gave up.
  IF p_outcome = 'rate_limited' AND waited + 1 >= 10 THEN
    p_outcome := 'failed';
    p_cause := 'rate_limited';
  END IF;
  IF p_outcome = 'sent' THEN
    UPDATE app.notification_deliveries AS d SET state = 'sent', claimed_until = NULL, last_error_code = NULL,
        waits = 0
      WHERE d.id = p_id;
    UPDATE app.notification_targets AS t SET consecutive_failures = 0, failing_since = NULL, last_error_code = NULL
      WHERE t.workspace_id = held.workspace_id AND t.id = held.target_id AND t.consecutive_failures <> 0;
  ELSIF p_outcome = 'rate_limited' THEN
    UPDATE app.notification_deliveries AS d SET state = 'pending', claimed_until = NULL, attempts = d.attempts - 1,
        waits = d.waits + 1, next_attempt_at = clock_timestamp() + make_interval(secs => least(greatest(coalesce(p_retry_after, 1), 1), 600))
      WHERE d.id = p_id;
  ELSE
    UPDATE app.notification_deliveries AS d SET claimed_until = NULL, last_error_code = p_cause, waits = 0,
        state = CASE WHEN p_outcome = 'retry' AND d.attempts < 3 THEN 'pending' ELSE 'failed' END,
        next_attempt_at = CASE WHEN p_outcome = 'retry' AND d.attempts < 3
          THEN clock_timestamp() + CASE d.attempts WHEN 1 THEN interval '1 minute' ELSE interval '5 minutes' END
          ELSE d.next_attempt_at END
      WHERE d.id = p_id RETURNING d.state = 'failed' INTO ended;
    IF ended THEN
      UPDATE app.notification_targets AS t SET consecutive_failures = t.consecutive_failures + 1,
          last_error_code = p_cause,
          failing_since = CASE WHEN t.consecutive_failures + 1 >= 5 THEN coalesce(t.failing_since, clock_timestamp())
            ELSE t.failing_since END
        WHERE t.workspace_id = held.workspace_id AND t.id = held.target_id
        RETURNING t.failing_since INTO failing;
      IF failing IS NOT NULL AND (SELECT t.consecutive_failures FROM app.notification_targets AS t
          WHERE t.workspace_id = held.workspace_id AND t.id = held.target_id) = 5 THEN
        SELECT coalesce(array_agg(m.user_id), ARRAY[]::uuid[]) INTO admins
          FROM app.workspace_members AS m JOIN app.roles AS r ON r.id = m.role_id
          WHERE m.workspace_id = held.workspace_id AND m.status = 'active' AND r.workspace_id IS NULL
            AND r.key IN ('owner', 'admin');
        SELECT t.name INTO shown FROM app.notification_targets AS t
          WHERE t.workspace_id = held.workspace_id AND t.id = held.target_id;
        -- The notice checks the caller's own purpose, so it is called under the one the caller set.
        PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
        FOREACH who IN ARRAY admins LOOP
          PERFORM app.notice_create(held.workspace_id, who, 'target_failing', held.target_id,
            'e' || (floor(extract(epoch FROM failing) * 1000))::bigint::text, jsonb_build_object('name', shown));
        END LOOP;
        PERFORM set_config('app.job_purpose', 'notification_delivery_mark', true);
      END IF;
    END IF;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN true;
END
$$;

REVOKE ALL ON FUNCTION app.notification_target_save(uuid, uuid, text, text, text[], integer, integer, text, bytea,
    bytea, bytea, bytea, bytea, bytea), app.notification_target_delete(uuid, uuid),
  app.notification_delivery_claim(integer), app.notification_delivery_mark(uuid, integer, text, text, integer)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.notification_target_save(uuid, uuid, text, text, text[], integer, integer, text, bytea,
    bytea, bytea, bytea, bytea, bytea), app.notification_target_delete(uuid, uuid) TO shoutory_app;
GRANT EXECUTE ON FUNCTION app.notification_delivery_claim(integer),
  app.notification_delivery_mark(uuid, integer, text, text, integer) TO shoutory_worker;
RESET ROLE;
