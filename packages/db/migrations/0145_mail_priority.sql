-- A mail has a priority and its own number of attempts. The claim takes the lowest priority number first and then the
-- mail due first, so a burst of digests never waits in front of a sign-in, portal or step-up mail; an ordinary mail has
-- priority 0 and 5 attempts, a digest priority 5 and 3 attempts. The definers check the two numbers, and the mark and
-- the claim read the column where they used to hold the number 5.
ALTER TABLE app.email_outbox ADD COLUMN priority smallint NOT NULL DEFAULT 0;
ALTER TABLE app.email_outbox ADD COLUMN max_attempts smallint NOT NULL DEFAULT 5;

SET ROLE shoutory_definer;

DROP FUNCTION app.email_outbox_enqueue(uuid, uuid, text, text, text, jsonb, bytea, bytea, bytea, bytea, bytea, bytea,
  text, integer, text);

CREATE FUNCTION app.email_outbox_enqueue(
  id uuid, workspace_id uuid, recipient text, template text, locale text, vars jsonb,
  link_ciphertext bytea, link_iv bytea, link_auth_tag bytea, link_wrap_iv bytea, link_wrap_tag bytea,
  link_wrapped_dek bytea, link_key_id text, link_format_version integer, link_digest text,
  priority smallint DEFAULT 0, max_attempts smallint DEFAULT 5)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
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

CREATE OR REPLACE FUNCTION app.email_outbox_claim(lim integer)
RETURNS TABLE (
  id uuid, workspace_id uuid, recipient text, template text, locale text, vars jsonb, link_ciphertext bytea,
  link_iv bytea, link_auth_tag bytea, link_wrap_iv bytea, link_wrap_tag bytea, link_wrapped_dek bytea,
  link_key_id text, link_format_version integer, link_generation integer, link_digest text, attempts integer)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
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

CREATE OR REPLACE FUNCTION app.email_outbox_mark(id uuid, attempt integer, ok boolean)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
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

REVOKE ALL ON FUNCTION app.email_outbox_enqueue(uuid, uuid, text, text, text, jsonb, bytea, bytea, bytea, bytea,
  bytea, bytea, text, integer, text, smallint, smallint), app.email_outbox_claim(integer),
  app.email_outbox_mark(uuid, integer, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.email_outbox_enqueue(uuid, uuid, text, text, text, jsonb, bytea, bytea, bytea, bytea,
  bytea, bytea, text, integer, text, smallint, smallint) TO shoutory_auth, shoutory_app;
GRANT EXECUTE ON FUNCTION app.email_outbox_claim(integer), app.email_outbox_mark(uuid, integer, boolean)
  TO shoutory_worker;
RESET ROLE;
