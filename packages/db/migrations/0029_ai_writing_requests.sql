-- One writing request is one row, one paid call and one kept answer: what takes that row, gives it its answer and
-- marks it used, the start of a call refusing a request another call now holds, and the limits of the price question
-- and of a run.

GRANT INSERT ON TABLE app.ai_generations TO shoutory_definer;
GRANT UPDATE(ai_call_id, output, finish_reason, accepted, accepted_by) ON TABLE app.ai_generations TO shoutory_definer;

SET ROLE shoutory_definer;

-- The caller's row of one request id, taken for the call named. 'claimed': no call ran or its credits were given back,
-- so that call may start. Every other outcome starts nothing.
CREATE FUNCTION app.ai_generation_claim(p_ws uuid, p_request uuid, p_call uuid, p_purpose text, p_hash bytea) RETURNS TABLE(outcome text, id uuid, output text, finish_reason text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
#variable_conflict use_column
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  held app.ai_generations;
  call_state text;
BEGIN
  PERFORM set_config('app.job_purpose', 'ai_generation_claim', true);
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL
     OR NOT app.has_permission(p_ws, caller, 'posts.edit') THEN
    RAISE EXCEPTION 'ai_generation: refused' USING ERRCODE = '42501';
  END IF;
  INSERT INTO app.ai_generations (workspace_id, principal_id, ai_call_id, purpose, client_request_id, prompt_hash)
    VALUES (p_ws, caller, p_call, p_purpose, p_request, p_hash)
    ON CONFLICT ON CONSTRAINT ai_generations_request_key DO NOTHING;
  -- Held to the end of the transaction: a start of the call that holds the row is waited for.
  SELECT g.* INTO held FROM app.ai_generations AS g
    WHERE g.workspace_id = p_ws AND g.principal_id = caller AND g.client_request_id = p_request
    FOR NO KEY UPDATE;
  IF held.prompt_hash IS DISTINCT FROM p_hash THEN
    outcome := 'reused';
  ELSIF held.output IS NOT NULL THEN
    outcome := 'answered';
    id := held.id;
    output := held.output;
    finish_reason := held.finish_reason;
  ELSIF held.ai_call_id = p_call THEN
    outcome := 'claimed';
    id := held.id;
  ELSE
    SELECT c.state INTO call_state FROM app.ai_calls AS c WHERE c.id = held.ai_call_id;
    IF call_state IS NULL OR call_state = 'released' THEN
      UPDATE app.ai_generations AS g SET ai_call_id = p_call WHERE g.id = held.id;
      outcome := 'claimed';
      id := held.id;
    ELSE
      outcome := CASE call_state WHEN 'open' THEN 'running' ELSE 'lost' END;
    END IF;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN NEXT;
END
$$;
ALTER FUNCTION app.ai_generation_claim(p_ws uuid, p_request uuid, p_call uuid, p_purpose text, p_hash bytea) OWNER TO shoutory_definer;

-- The answer of the caller's own request, written in the transaction that books its call. No right is asked again, so a
-- person removed in the middle still settles it. The same answer written again holds, so a write whose reply was lost
-- is not taken for one that never happened. False: the request no longer names that call, or holds another answer.
CREATE FUNCTION app.ai_generation_settle(p_ws uuid, p_request uuid, p_call uuid, p_output text, p_finish text) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  written boolean;
BEGIN
  PERFORM set_config('app.job_purpose', 'ai_generation_settle', true);
  UPDATE app.ai_generations AS g SET output = p_output, finish_reason = left(p_finish, 40)
    WHERE g.workspace_id = p_ws AND g.client_request_id = p_request AND g.ai_call_id = p_call
      AND g.principal_id = app.principal_id() AND app.principal_kind() = 'user'
      AND (g.output IS NULL OR g.output = p_output);
  written := FOUND;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN written;
END
$$;
ALTER FUNCTION app.ai_generation_settle(p_ws uuid, p_request uuid, p_call uuid, p_output text, p_finish text) OWNER TO shoutory_definer;

-- The person used their own answer. False: there is no such answer of theirs.
CREATE FUNCTION app.ai_generation_accept(p_ws uuid, p_id uuid) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  marked boolean;
BEGIN
  PERFORM set_config('app.job_purpose', 'ai_generation_accept', true);
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL
     OR NOT app.has_permission(p_ws, caller, 'posts.edit') THEN
    RAISE EXCEPTION 'ai_generation: refused' USING ERRCODE = '42501';
  END IF;
  UPDATE app.ai_generations AS g SET accepted = true, accepted_by = caller
    WHERE g.workspace_id = p_ws AND g.id = p_id AND g.principal_id = caller AND g.output IS NOT NULL;
  marked := FOUND;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN marked;
END
$$;
ALTER FUNCTION app.ai_generation_accept(p_ws uuid, p_id uuid) OWNER TO shoutory_definer;

-- A start now also takes the request it is for, before anything else: the signature grows, so the old one goes.
DROP FUNCTION app.ai_call_start(uuid, uuid, uuid, integer, text, uuid, text, text, uuid, bigint);

CREATE FUNCTION app.ai_call_start(p_call uuid, p_ws uuid, p_key uuid, p_generation integer, p_provider_kind text, p_host_entry uuid, p_model text, p_purpose text, p_profile uuid, p_reserve bigint, p_request uuid DEFAULT NULL) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  key app.ai_credentials;
  held app.workspace_ai_settings;
  today date;
  claimed uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'ai_call_start', true);
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL
     OR NOT app.has_permission(p_ws, caller, 'posts.edit') THEN
    RAISE EXCEPTION 'ai_call: refused' USING ERRCODE = '42501';
  END IF;
  IF p_reserve IS NULL OR p_reserve < 1 THEN
    RAISE EXCEPTION 'ai_call: bad_reserve' USING ERRCODE = '22023';
  END IF;
  IF p_request IS NOT NULL THEN
    SELECT g.ai_call_id INTO claimed FROM app.ai_generations AS g
      WHERE g.workspace_id = p_ws AND g.principal_id = caller AND g.client_request_id = p_request
      FOR NO KEY UPDATE;
    IF claimed IS DISTINCT FROM p_call THEN
      RAISE EXCEPTION 'ai_call: ai_still_running' USING ERRCODE = 'SH409';
    END IF;
  END IF;
  key := app.ai_call_key(p_ws, p_key, p_generation);
  held := app.ai_settings_held(p_ws);
  IF NOT held.ai_enabled THEN
    RAISE EXCEPTION 'ai_call: ai_off' USING ERRCODE = 'SH409';
  END IF;
  PERFORM app.ai_workspace_open(p_ws);
  IF held.model IS NULL OR (held.provider_kind, held.host_entry_id, held.model)
       IS DISTINCT FROM (p_provider_kind, p_host_entry, p_model)
     OR (key.provider_kind, key.host_entry_id) IS DISTINCT FROM (p_provider_kind, p_host_entry) THEN
    RAISE EXCEPTION 'ai_call: ai_not_chosen' USING ERRCODE = 'SH409';
  END IF;
  -- A call past its lease no longer holds a place, whether or not the sweeper has booked it.
  IF (SELECT count(*) FROM app.ai_calls AS c WHERE c.workspace_id = p_ws AND c.principal_id = caller
        AND c.state = 'open' AND c.lease_until > clock_timestamp()) >= held.max_concurrent_streams THEN
    RAISE EXCEPTION 'ai_call: ai_busy' USING ERRCODE = 'SH429';
  END IF;
  SELECT (clock_timestamp() AT TIME ZONE w.default_tz)::date INTO today FROM app.workspaces AS w WHERE w.id = p_ws;
  INSERT INTO app.ai_calls (id, organization_id, workspace_id, credential_id, key_source, principal_id, purpose,
      provider_kind, model, profile_id, day, reserved_credits, lease_until)
    VALUES (p_call, key.organization_id, p_ws, p_key, key.scope, caller, p_purpose, p_provider_kind, p_model,
      p_profile, today, p_reserve, clock_timestamp() + interval '15 minutes');
  INSERT INTO app.ai_workspace_counters (workspace_id, day) VALUES (p_ws, today)
    ON CONFLICT ON CONSTRAINT ai_workspace_counters_pkey DO NOTHING;
  UPDATE app.ai_workspace_counters AS n SET credits_used = n.credits_used + p_reserve
    WHERE n.workspace_id = p_ws AND n.day = today AND n.credits_used <= held.daily_credit_cap - p_reserve;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ai_call: ai_credit_cap_reached' USING ERRCODE = '53400';
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;
ALTER FUNCTION app.ai_call_start(p_call uuid, p_ws uuid, p_key uuid, p_generation integer, p_provider_kind text, p_host_entry uuid, p_model text, p_purpose text, p_profile uuid, p_reserve bigint, p_request uuid) OWNER TO shoutory_definer;

CREATE OR REPLACE FUNCTION app.bucket_limits(scope text) RETURNS TABLE(capacity integer, refill_seconds integer)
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
    ('ai_key_test', 3, 60),
    ('ai_writing_estimate', 60, 60),
    -- Above the 100 requests that fitting every channel of a post can send.
    ('ai_writing_run', 120, 60),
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

REVOKE ALL ON FUNCTION app.ai_generation_claim(p_ws uuid, p_request uuid, p_call uuid, p_purpose text, p_hash bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.ai_generation_claim(p_ws uuid, p_request uuid, p_call uuid, p_purpose text, p_hash bytea) TO shoutory_app;
REVOKE ALL ON FUNCTION app.ai_generation_settle(p_ws uuid, p_request uuid, p_call uuid, p_output text, p_finish text) FROM PUBLIC;
GRANT ALL ON FUNCTION app.ai_generation_settle(p_ws uuid, p_request uuid, p_call uuid, p_output text, p_finish text) TO shoutory_app;
REVOKE ALL ON FUNCTION app.ai_generation_accept(p_ws uuid, p_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.ai_generation_accept(p_ws uuid, p_id uuid) TO shoutory_app;
REVOKE ALL ON FUNCTION app.ai_call_start(p_call uuid, p_ws uuid, p_key uuid, p_generation integer, p_provider_kind text, p_host_entry uuid, p_model text, p_purpose text, p_profile uuid, p_reserve bigint, p_request uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.ai_call_start(p_call uuid, p_ws uuid, p_key uuid, p_generation integer, p_provider_kind text, p_host_entry uuid, p_model text, p_purpose text, p_profile uuid, p_reserve bigint, p_request uuid) TO shoutory_app;

RESET ROLE;

ALTER TABLE app.rate_buckets DROP CONSTRAINT rate_buckets_scope_check;
ALTER TABLE app.rate_buckets ADD CONSTRAINT rate_buckets_scope_check CHECK ((scope = ANY (ARRAY['login_account', 'login_known', 'login_ip', 'verification_resend', 'signup_invited', 'invite', 'invite_accept', 'invite_peek', 'invite_join', 'unsubscribe', 'two_factor', 'password_reset', 'email_change', 'totp_code', 'link_confirm', 'tenant_create', 'connect_start', 'connect_callback', 'post_autosave', 'account', 'chat', 'webhook', 'instance', 'app', 'mention_lookup', 'link_card', 'shortener_test', 'ai_key_test', 'ai_writing_estimate', 'ai_writing_run','magic_link_send_email', 'magic_link_send_ip', 'magic_link_guess_ip', 'portal_ip', 'portal_link', 'portal_new_link', 'portal_lock_notice', 'portal_mail', 'portal_read', 'portal_decide', 'portal_comment', 'share_ip', 'share_link', 'share_comment', 'connect_link_ip', 'connect_link', 'connect_link_callback', 'target_test_message', 'sso_discover_ip', 'sso_start_ip', 'branding_check', 'api_key', 'api_user', 'session_user', 'ip', 'api_validate', 'cimd_fetch_ip', 'cimd_fetch_host', 'cimd_fetch_global', 'oauth_register_ip', 'oauth_register_global', 'webhook_test', 'webhook_workspace', 'oauth_token_ip', 'device_code_ip', 'device_guess_user', 'device_guess_ip', 'oauth_revoke_ip', 'oauth_refused_ip', 'oauth_refused_global', 'oauth_authorize_user', 'oauth_authorize_ip']))) NOT VALID;

INSERT INTO app.definer_purposes (table_name, command, purpose, check_allowed)
  SELECT t.name, 'select', p.name, false
    FROM unnest(ARRAY['organizations', 'organization_members', 'workspaces', 'workspace_members', 'roles']) AS t (name)
    CROSS JOIN unnest(ARRAY['ai_generation_claim', 'ai_generation_accept']) AS p (name);

INSERT INTO app.definer_purposes (table_name, command, purpose, check_allowed) VALUES
  ('ai_generations', 'select', 'ai_generation_claim', false),
  ('ai_generations', 'insert', 'ai_generation_claim', false),
  ('ai_generations', 'update', 'ai_generation_claim', true),
  ('ai_calls', 'select', 'ai_generation_claim', false),
  ('ai_generations', 'select', 'ai_generation_settle', false),
  ('ai_generations', 'update', 'ai_generation_settle', true),
  ('ai_generations', 'select', 'ai_generation_accept', false),
  ('ai_generations', 'update', 'ai_generation_accept', true),
  ('ai_generations', 'select', 'ai_call_start', false),
  -- A row lock needs the update policy; this one changes nothing.
  ('ai_generations', 'update', 'ai_call_start', false);

CALL app.rebuild_definer_policies('organizations');
CALL app.rebuild_definer_policies('organization_members');
CALL app.rebuild_definer_policies('workspaces');
CALL app.rebuild_definer_policies('workspace_members');
CALL app.rebuild_definer_policies('roles');
CALL app.rebuild_definer_policies('ai_calls');
CALL app.rebuild_definer_policies('ai_generations');
