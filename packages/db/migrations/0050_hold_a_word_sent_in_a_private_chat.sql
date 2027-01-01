-- A bot's private chat was taken as a place to publish to, where a post reaches nobody. The connect word sent there is
-- now held with its own reason, beside the one for a chat the bot may not write in.

ALTER TABLE app.connect_challenges DROP CONSTRAINT connect_challenges_wait_reason_check;
ALTER TABLE app.connect_challenges ADD CONSTRAINT connect_challenges_wait_reason_check CHECK ((wait_reason = ANY (ARRAY['bot_cannot_post'::text, 'private_chat'::text]))) NOT VALID;

SET LOCAL check_function_bodies = false;

SET ROLE shoutory_definer;

CREATE OR REPLACE FUNCTION app.connect_challenge_hold(p_workspace_id uuid, p_provider_id text, p_bot_digest bytea, p_code_hash bytea, p_reason text) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  held uuid;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'connect_challenge_poll' THEN
    RAISE EXCEPTION 'connect_challenge_hold: refused' USING ERRCODE = '42501';
  END IF;
  IF p_reason IS NULL OR p_reason NOT IN ('bot_cannot_post', 'private_chat') THEN
    RAISE EXCEPTION 'connect_challenge_hold: the reason is not one of the known ones' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'connect_challenge_hold', true);
  PERFORM 1 FROM app.bot_claims AS b
    WHERE b.bot_digest = p_bot_digest AND b.workspace_id = p_workspace_id FOR UPDATE;
  UPDATE app.connect_challenges AS c SET wait_reason = p_reason
    WHERE c.workspace_id = p_workspace_id AND c.provider_id = p_provider_id AND c.bot_digest = p_bot_digest
      AND c.code_hash = p_code_hash AND c.consumed_at IS NULL AND c.expires_at > clock_timestamp()
      AND c.matched_chat_id IS NULL AND c.ciphertext IS NOT NULL
    RETURNING c.id INTO held;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN held;
END
$$;

RESET ROLE;
