-- Every call to a model is counted here before it leaves and settled once: the calls, the day's counter, the settings of
-- a workspace and the profiles that price a model. Nothing writes these tables but the functions below.

CREATE TABLE app.ai_model_profiles (
    id uuid DEFAULT uuidv7() NOT NULL,
    provider_kind text NOT NULL,
    -- NULL is the profile of a model of this provider that has none of its own.
    model text,
    input_weight bigint NOT NULL,
    output_weight bigint NOT NULL,
    max_output_tokens integer NOT NULL,
    price_source text NOT NULL,
    as_of date NOT NULL,
    CONSTRAINT ai_model_profiles_pkey PRIMARY KEY (id),
    CONSTRAINT ai_model_profiles_model_key UNIQUE NULLS NOT DISTINCT (provider_kind, model),
    CONSTRAINT ai_model_profiles_provider_kind_check CHECK ((provider_kind IN ('openai', 'anthropic', 'groq', 'deepseek', 'openai_compatible'))),
    CONSTRAINT ai_model_profiles_model_check CHECK ((char_length(model) BETWEEN 1 AND 200)),
    CONSTRAINT ai_model_profiles_weight_check CHECK ((input_weight >= 0 AND output_weight >= 0)),
    CONSTRAINT ai_model_profiles_max_output_check CHECK ((max_output_tokens >= 1))
);

ALTER TABLE app.ai_model_profiles OWNER TO shoutory_owner;

CREATE TABLE app.workspace_ai_settings (
    workspace_id uuid NOT NULL,
    ai_enabled boolean DEFAULT true NOT NULL,
    daily_credit_cap bigint DEFAULT 5000000 NOT NULL,
    max_concurrent_streams integer DEFAULT 2 NOT NULL,
    -- The provider, its server and the model a call uses; unset until somebody chooses them.
    provider_kind text,
    host_entry_id uuid,
    model text,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT workspace_ai_settings_pkey PRIMARY KEY (workspace_id),
    CONSTRAINT workspace_ai_settings_cap_check CHECK ((daily_credit_cap BETWEEN 1000000 AND 10000000000)),
    CONSTRAINT workspace_ai_settings_streams_check CHECK ((max_concurrent_streams >= 1)),
    CONSTRAINT workspace_ai_settings_provider_kind_check CHECK ((provider_kind IN ('openai', 'anthropic', 'groq', 'deepseek', 'openai_compatible'))),
    CONSTRAINT workspace_ai_settings_model_check CHECK ((char_length(model) BETWEEN 1 AND 200))
);

ALTER TABLE app.workspace_ai_settings OWNER TO shoutory_owner;

CREATE TABLE app.ai_workspace_counters (
    workspace_id uuid NOT NULL,
    day date NOT NULL,
    credits_used bigint DEFAULT 0 NOT NULL,
    CONSTRAINT ai_workspace_counters_pkey PRIMARY KEY (workspace_id, day),
    CONSTRAINT ai_workspace_counters_used_check CHECK ((credits_used >= 0))
);

ALTER TABLE app.ai_workspace_counters OWNER TO shoutory_owner;

CREATE TABLE app.ai_calls (
    id uuid NOT NULL,
    organization_id uuid NOT NULL,
    workspace_id uuid NOT NULL,
    credential_id uuid,
    key_source text NOT NULL,
    -- NULL once the person is erased; the usage stays.
    principal_id uuid,
    purpose text NOT NULL,
    provider_kind text NOT NULL,
    model text NOT NULL,
    profile_id uuid,
    -- The date of the workspace's zone at the start: a booking after midnight moves the same day.
    day date NOT NULL,
    state text DEFAULT 'open' NOT NULL,
    reserved_credits bigint NOT NULL,
    booked_credits bigint,
    overage_credits bigint DEFAULT 0 NOT NULL,
    input_tokens integer,
    output_tokens integer,
    provider_response_id text,
    error_class text,
    lease_until timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    finished_at timestamp with time zone,
    CONSTRAINT ai_calls_pkey PRIMARY KEY (id),
    CONSTRAINT ai_calls_key_source_check CHECK ((key_source IN ('workspace', 'org', 'managed'))),
    CONSTRAINT ai_calls_purpose_check CHECK ((purpose IN ('rewrite', 'translate'))),
    CONSTRAINT ai_calls_model_check CHECK ((char_length(model) BETWEEN 1 AND 200)),
    CONSTRAINT ai_calls_state_check CHECK ((state IN ('open', 'booked', 'released', 'expired_booked'))),
    CONSTRAINT ai_calls_reserved_check CHECK ((reserved_credits >= 0)),
    CONSTRAINT ai_calls_booked_check CHECK ((booked_credits >= 0)),
    CONSTRAINT ai_calls_overage_check CHECK ((overage_credits >= 0)),
    CONSTRAINT ai_calls_tokens_check CHECK ((input_tokens BETWEEN 0 AND 10000000 AND output_tokens BETWEEN 0 AND 10000000)),
    CONSTRAINT ai_calls_response_id_check CHECK ((char_length(provider_response_id) <= 200)),
    CONSTRAINT ai_calls_error_class_check CHECK ((error_class ~ '^[a-z_]{1,40}$'))
);

ALTER TABLE app.ai_calls OWNER TO shoutory_owner;

ALTER TABLE app.workspace_ai_settings ADD CONSTRAINT workspace_ai_settings_workspace_fkey FOREIGN KEY (workspace_id) REFERENCES app.workspaces(id) NOT VALID;
ALTER TABLE app.ai_workspace_counters ADD CONSTRAINT ai_workspace_counters_workspace_fkey FOREIGN KEY (workspace_id) REFERENCES app.workspaces(id) NOT VALID;
ALTER TABLE app.ai_calls ADD CONSTRAINT ai_calls_workspace_fkey FOREIGN KEY (organization_id, workspace_id) REFERENCES app.workspaces(organization_id, id) NOT VALID;
ALTER TABLE app.ai_calls ADD CONSTRAINT ai_calls_credential_fkey FOREIGN KEY (organization_id, credential_id) REFERENCES app.ai_credentials(organization_id, id) NOT VALID;
ALTER TABLE app.ai_calls ADD CONSTRAINT ai_calls_profile_fkey FOREIGN KEY (profile_id) REFERENCES app.ai_model_profiles(id) NOT VALID;
ALTER TABLE app.ai_calls ADD CONSTRAINT ai_calls_principal_fkey FOREIGN KEY (principal_id) REFERENCES auth."user"(id) ON DELETE SET NULL NOT VALID;

-- shoutory:accepted-lock the table is new and empty
CREATE INDEX ai_calls_workspace_idx ON app.ai_calls USING btree (workspace_id, organization_id);
-- shoutory:accepted-lock the table is new and empty
CREATE INDEX ai_calls_open_of_person_idx ON app.ai_calls USING btree (workspace_id, principal_id) WHERE (state = 'open');
-- shoutory:accepted-lock the table is new and empty
CREATE INDEX ai_calls_open_lease_idx ON app.ai_calls USING btree (lease_until) WHERE (state = 'open');
-- shoutory:accepted-lock the table is new and empty
CREATE INDEX ai_calls_credential_idx ON app.ai_calls USING btree (organization_id, credential_id);
-- shoutory:accepted-lock the table is new and empty
CREATE INDEX ai_calls_profile_idx ON app.ai_calls USING btree (profile_id) WHERE (profile_id IS NOT NULL);
-- shoutory:accepted-lock the table is new and empty
CREATE INDEX ai_calls_principal_idx ON app.ai_calls USING btree (principal_id);
-- shoutory:accepted-lock the table is new and empty
CREATE INDEX ai_calls_created_idx ON app.ai_calls USING btree (created_at);
-- shoutory:accepted-lock the table is new and empty
CREATE INDEX ai_workspace_counters_day_idx ON app.ai_workspace_counters USING btree (day);

ALTER TABLE app.ai_credentials ADD COLUMN last_used_at timestamp with time zone;

ALTER TABLE app.ai_model_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE ONLY app.ai_model_profiles FORCE ROW LEVEL SECURITY;
ALTER TABLE app.workspace_ai_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE ONLY app.workspace_ai_settings FORCE ROW LEVEL SECURITY;
ALTER TABLE app.ai_workspace_counters ENABLE ROW LEVEL SECURITY;
ALTER TABLE ONLY app.ai_workspace_counters FORCE ROW LEVEL SECURITY;
ALTER TABLE app.ai_calls ENABLE ROW LEVEL SECURITY;
ALTER TABLE ONLY app.ai_calls FORCE ROW LEVEL SECURITY;

-- A price list, the same for every workspace.
CREATE POLICY all_select ON app.ai_model_profiles FOR SELECT TO shoutory_app, shoutory_worker USING (true);

CREATE POLICY portal_restrictive ON app.workspace_ai_settings AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'));
CREATE POLICY portal_restrictive ON app.ai_workspace_counters AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'));
CREATE POLICY portal_restrictive ON app.ai_calls AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'));
CREATE POLICY w_select ON app.workspace_ai_settings FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));
CREATE POLICY w_select ON app.ai_workspace_counters FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));
CREATE POLICY w_select ON app.ai_calls FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

GRANT SELECT ON TABLE app.ai_model_profiles TO shoutory_app;
GRANT SELECT ON TABLE app.workspace_ai_settings TO shoutory_app;
GRANT SELECT ON TABLE app.ai_workspace_counters TO shoutory_app;
GRANT SELECT ON TABLE app.ai_calls TO shoutory_app;
GRANT SELECT,INSERT,DELETE ON TABLE app.workspace_ai_settings TO shoutory_definer;
GRANT UPDATE(ai_enabled, daily_credit_cap, provider_kind, host_entry_id, model, updated_at) ON TABLE app.workspace_ai_settings TO shoutory_definer;
GRANT SELECT,INSERT,DELETE ON TABLE app.ai_workspace_counters TO shoutory_definer;
GRANT UPDATE(credits_used) ON TABLE app.ai_workspace_counters TO shoutory_definer;
GRANT SELECT,INSERT,DELETE ON TABLE app.ai_calls TO shoutory_definer;
GRANT UPDATE(state, booked_credits, overage_credits, input_tokens, output_tokens, provider_response_id, error_class, finished_at) ON TABLE app.ai_calls TO shoutory_definer;
GRANT UPDATE(last_used_at) ON TABLE app.ai_credentials TO shoutory_definer;

SET ROLE shoutory_definer;

-- A person who manages the settings of the workspace; answers who.
CREATE FUNCTION app.ai_settings_caller(p_ws uuid) RETURNS uuid
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  caller constant uuid := app.principal_id();
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL
     OR NOT app.has_permission(p_ws, caller, 'settings.manage') THEN
    RAISE EXCEPTION 'ai_settings: refused' USING ERRCODE = '42501';
  END IF;
  RETURN caller;
END
$$;
ALTER FUNCTION app.ai_settings_caller(p_ws uuid) OWNER TO shoutory_definer;

-- The settings row of a workspace, made if it has none, and held until the transaction ends.
CREATE FUNCTION app.ai_settings_held(p_ws uuid) RETURNS app.workspace_ai_settings
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  held app.workspace_ai_settings;
BEGIN
  INSERT INTO app.workspace_ai_settings (workspace_id) VALUES (p_ws)
    ON CONFLICT ON CONSTRAINT workspace_ai_settings_pkey DO NOTHING;
  SELECT s.* INTO held FROM app.workspace_ai_settings AS s WHERE s.workspace_id = p_ws FOR NO KEY UPDATE;
  RETURN held;
END
$$;
ALTER FUNCTION app.ai_settings_held(p_ws uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.ai_workspace_open(p_ws uuid) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  held record;
BEGIN
  SELECT w.archived_at, coalesce(w.deletion_requested_at, o.deletion_requested_at) AS deleting INTO held
    FROM app.workspaces AS w JOIN app.organizations AS o ON o.id = w.organization_id WHERE w.id = p_ws;
  IF held.deleting IS NOT NULL THEN
    RAISE EXCEPTION 'ai_workspace: workspace_deletion_pending' USING ERRCODE = 'SH409';
  END IF;
  IF held.archived_at IS NOT NULL THEN
    RAISE EXCEPTION 'ai_workspace: workspace_archived' USING ERRCODE = 'SH409';
  END IF;
END
$$;
ALTER FUNCTION app.ai_workspace_open(p_ws uuid) OWNER TO shoutory_definer;

-- A provider, its server and a model are chosen together. What a save does not name stays as it is, so a save of the
-- cap and a save of the choice never undo each other.
CREATE FUNCTION app.ai_settings_save(p_ws uuid, p_provider_kind text, p_host_entry uuid, p_model text, p_daily_cap bigint, p_request_id text, p_ip bytea) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller uuid;
  org uuid;
  held app.workspace_ai_settings;
BEGIN
  PERFORM set_config('app.job_purpose', 'ai_settings_write', true);
  caller := app.ai_settings_caller(p_ws);
  PERFORM app.ai_workspace_open(p_ws);
  IF (p_provider_kind IS NULL) <> (p_model IS NULL)
     OR (p_host_entry IS NOT NULL) <> (p_provider_kind IS NOT DISTINCT FROM 'openai_compatible')
     OR (p_daily_cap IS NOT NULL AND p_daily_cap NOT BETWEEN 1000000 AND 10000000000) THEN
    RAISE EXCEPTION 'ai_settings: bad_value' USING ERRCODE = '22023';
  END IF;
  SELECT w.organization_id INTO org FROM app.workspaces AS w WHERE w.id = p_ws;
  IF p_host_entry IS NOT NULL THEN
    PERFORM 1 FROM app.ai_host_allowlist AS h
      WHERE h.id = p_host_entry AND h.organization_id = org AND h.state = 'active' FOR SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'ai_settings: refused' USING ERRCODE = '42501';
    END IF;
  END IF;
  held := app.ai_settings_held(p_ws);
  IF p_provider_kind IS NOT NULL THEN
    held.provider_kind := p_provider_kind;
    held.host_entry_id := p_host_entry;
    held.model := p_model;
  END IF;
  held.daily_credit_cap := coalesce(p_daily_cap, held.daily_credit_cap);
  UPDATE app.workspace_ai_settings AS s SET provider_kind = held.provider_kind, host_entry_id = held.host_entry_id,
      model = held.model, daily_credit_cap = held.daily_credit_cap, updated_at = clock_timestamp()
    WHERE s.workspace_id = p_ws;
  PERFORM app.audit_append(p_ws, org, 'user', caller::text, 'ai_settings.saved', 'workspace', p_ws::text,
    p_request_id, p_ip, jsonb_build_object('provider', held.provider_kind, 'model', held.model,
      'daily_credit_cap', held.daily_credit_cap));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;
ALTER FUNCTION app.ai_settings_save(p_ws uuid, p_provider_kind text, p_host_entry uuid, p_model text, p_daily_cap bigint, p_request_id text, p_ip bytea) OWNER TO shoutory_definer;

-- Off for whoever manages the settings; on again for the workspace's Owner alone.
CREATE FUNCTION app.ai_settings_switch(p_ws uuid, p_enabled boolean, p_request_id text, p_ip bytea) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller uuid;
  held app.workspace_ai_settings;
BEGIN
  PERFORM set_config('app.job_purpose', 'ai_settings_write', true);
  caller := app.ai_settings_caller(p_ws);
  IF p_enabled IS NULL THEN
    RAISE EXCEPTION 'ai_settings: bad_value' USING ERRCODE = '22023';
  END IF;
  IF p_enabled AND NOT app.has_permission(p_ws, caller, 'workspace.danger') THEN
    RAISE EXCEPTION 'ai_settings: rank_too_low' USING ERRCODE = 'SH403';
  END IF;
  PERFORM app.ai_workspace_open(p_ws);
  held := app.ai_settings_held(p_ws);
  IF held.ai_enabled <> p_enabled THEN
    UPDATE app.workspace_ai_settings AS s SET ai_enabled = p_enabled, updated_at = clock_timestamp()
      WHERE s.workspace_id = p_ws;
    PERFORM app.audit_append(p_ws, (SELECT w.organization_id FROM app.workspaces AS w WHERE w.id = p_ws), 'user',
      caller::text, 'ai_settings.switched', 'workspace', p_ws::text, p_request_id, p_ip,
      jsonb_build_object('enabled', p_enabled));
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;
ALTER FUNCTION app.ai_settings_switch(p_ws uuid, p_enabled boolean, p_request_id text, p_ip bytea) OWNER TO shoutory_definer;

-- The key a call starts on: still live, of the same generation, of this workspace or granted to it. Held until the
-- transaction ends, so a revoke or a removed grant waits for the call, or the call finds it gone.
CREATE FUNCTION app.ai_call_key(p_ws uuid, p_key uuid, p_generation integer) RETURNS app.ai_credentials
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  -- Read on its own, so the lock below takes the key row alone.
  org constant uuid := (SELECT w.organization_id FROM app.workspaces AS w WHERE w.id = p_ws);
  held app.ai_credentials;
BEGIN
  SELECT c.* INTO held FROM app.ai_credentials AS c
    WHERE c.id = p_key AND c.generation = p_generation AND c.revoked_at IS NULL
      AND (c.workspace_id = p_ws OR c.workspace_id IS NULL) AND c.organization_id = org
    FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ai_call: ai_key_gone' USING ERRCODE = 'SH409';
  END IF;
  IF held.workspace_id IS NULL THEN
    PERFORM 1 FROM app.ai_credential_workspaces AS g
      WHERE g.credential_id = p_key AND g.workspace_id = p_ws FOR SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'ai_call: ai_key_not_granted' USING ERRCODE = 'SH409';
    END IF;
  END IF;
  UPDATE app.ai_credentials AS c SET last_used_at = clock_timestamp() WHERE c.id = p_key;
  RETURN held;
END
$$;
ALTER FUNCTION app.ai_call_key(p_ws uuid, p_key uuid, p_generation integer) OWNER TO shoutory_definer;

-- Which provider, server and model a call of this workspace would use, for whoever may make one. No row: none saved.
CREATE FUNCTION app.ai_choice(p_ws uuid) RETURNS TABLE(provider_kind text, host_entry_id uuid, model text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
#variable_conflict use_column
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
BEGIN
  PERFORM set_config('app.job_purpose', 'ai_call_start', true);
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL
     OR NOT app.has_permission(p_ws, caller, 'posts.edit') THEN
    RAISE EXCEPTION 'ai_call: refused' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT s.provider_kind, s.host_entry_id, s.model FROM app.workspace_ai_settings AS s WHERE s.workspace_id = p_ws;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;
ALTER FUNCTION app.ai_choice(p_ws uuid) OWNER TO shoutory_definer;

-- The one road to a call: the key, then the settings row, then the person's open calls, the call and the day's counter.
-- The lock of the settings row holds the count and the "off" switch true until the call is committed.
CREATE FUNCTION app.ai_call_start(p_call uuid, p_ws uuid, p_key uuid, p_generation integer, p_provider_kind text, p_host_entry uuid, p_model text, p_purpose text, p_profile uuid, p_reserve bigint) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  key app.ai_credentials;
  held app.workspace_ai_settings;
  today date;
BEGIN
  PERFORM set_config('app.job_purpose', 'ai_call_start', true);
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL
     OR NOT app.has_permission(p_ws, caller, 'posts.edit') THEN
    RAISE EXCEPTION 'ai_call: refused' USING ERRCODE = '42501';
  END IF;
  IF p_reserve IS NULL OR p_reserve < 1 THEN
    RAISE EXCEPTION 'ai_call: bad_reserve' USING ERRCODE = '22023';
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
ALTER FUNCTION app.ai_call_start(p_call uuid, p_ws uuid, p_key uuid, p_generation integer, p_provider_kind text, p_host_entry uuid, p_model text, p_purpose text, p_profile uuid, p_reserve bigint) OWNER TO shoutory_definer;

-- The caller's own call, held; no right is asked again, so a person removed in the middle still settles it.
CREATE FUNCTION app.ai_call_own(p_call uuid) RETURNS app.ai_calls
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  held app.ai_calls;
BEGIN
  SELECT c.* INTO held FROM app.ai_calls AS c
    WHERE c.id = p_call AND c.principal_id = app.principal_id() AND app.principal_kind() = 'user'
    FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ai_call: refused' USING ERRCODE = '42501';
  END IF;
  RETURN held;
END
$$;
ALTER FUNCTION app.ai_call_own(p_call uuid) OWNER TO shoutory_definer;

-- Books what a call measured in place of what it reserved. False: it was settled before, and nothing changes.
CREATE FUNCTION app.ai_call_book(p_call uuid, p_booked bigint, p_input integer, p_output integer, p_response_id text) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  held app.ai_calls;
BEGIN
  PERFORM set_config('app.job_purpose', 'ai_call_settle', true);
  held := app.ai_call_own(p_call);
  IF p_booked IS NULL OR p_booked < 0 THEN
    RAISE EXCEPTION 'ai_call: bad_credits' USING ERRCODE = '22023';
  END IF;
  IF held.state = 'open' THEN
    UPDATE app.ai_calls AS c SET state = 'booked', booked_credits = p_booked,
        overage_credits = greatest(p_booked - c.reserved_credits, 0),
        input_tokens = CASE WHEN p_input BETWEEN 0 AND 10000000 THEN p_input END,
        output_tokens = CASE WHEN p_output BETWEEN 0 AND 10000000 THEN p_output END,
        provider_response_id = left(p_response_id, 200), finished_at = clock_timestamp()
      WHERE c.id = p_call;
    UPDATE app.ai_workspace_counters AS n
      SET credits_used = greatest(n.credits_used + (p_booked - held.reserved_credits), 0)
      WHERE n.workspace_id = held.workspace_id AND n.day = held.day;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN held.state = 'open';
END
$$;
ALTER FUNCTION app.ai_call_book(p_call uuid, p_booked bigint, p_input integer, p_output integer, p_response_id text) OWNER TO shoutory_definer;

-- Gives back what a call reserved when nothing was billed. False: it was settled before.
CREATE FUNCTION app.ai_call_release(p_call uuid, p_error_class text) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  held app.ai_calls;
BEGIN
  PERFORM set_config('app.job_purpose', 'ai_call_settle', true);
  held := app.ai_call_own(p_call);
  IF held.state = 'open' THEN
    UPDATE app.ai_calls AS c SET state = 'released', booked_credits = 0, error_class = p_error_class,
        finished_at = clock_timestamp()
      WHERE c.id = p_call;
    UPDATE app.ai_workspace_counters AS n SET credits_used = greatest(n.credits_used - held.reserved_credits, 0)
      WHERE n.workspace_id = held.workspace_id AND n.day = held.day;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN held.state = 'open';
END
$$;
ALTER FUNCTION app.ai_call_release(p_call uuid, p_error_class text) OWNER TO shoutory_definer;

-- One open call past its lease, booked at what it reserved, which the counter already holds. No row: none is due.
CREATE FUNCTION app.ai_call_expire(p_now timestamp with time zone) RETURNS TABLE(call_id uuid, workspace_id uuid)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
#variable_conflict use_column
DECLARE
  prior text := current_setting('app.job_purpose', true);
  due uuid;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'ai_call_sweep' THEN
    RAISE EXCEPTION 'ai_call: refused' USING ERRCODE = '42501';
  END IF;
  SELECT c.id INTO due FROM app.ai_calls AS c WHERE c.state = 'open' AND c.lease_until <= p_now
    ORDER BY c.lease_until LIMIT 1 FOR NO KEY UPDATE SKIP LOCKED;
  RETURN QUERY
    UPDATE app.ai_calls AS c SET state = 'expired_booked', booked_credits = c.reserved_credits,
        finished_at = clock_timestamp()
      WHERE c.id = due AND c.state = 'open'
      RETURNING c.id, c.workspace_id;
END
$$;
ALTER FUNCTION app.ai_call_expire(p_now timestamp with time zone) OWNER TO shoutory_definer;

-- What the screen of usage and limits shows: the settings (their defaults while none are saved), today's credits and
-- each provider and server a key of this workspace serves, with whose key that is.
CREATE FUNCTION app.ai_settings_view(p_ws uuid) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  zone text;
  today date;
  seen jsonb;
BEGIN
  PERFORM set_config('app.job_purpose', 'ai_settings_view', true);
  PERFORM app.ai_settings_caller(p_ws);
  SELECT w.default_tz INTO zone FROM app.workspaces AS w WHERE w.id = p_ws;
  today := (clock_timestamp() AT TIME ZONE zone)::date;
  SELECT jsonb_build_object(
    'ai_enabled', coalesce(s.ai_enabled, true), 'daily_credit_cap', coalesce(s.daily_credit_cap, 5000000),
    'provider_kind', s.provider_kind, 'host_entry_id', s.host_entry_id, 'model', s.model, 'day', today, 'zone', zone,
    -- The chosen server's address, also once no key serves it.
    'server', (SELECT jsonb_build_object('scheme', h.scheme, 'host', h.host, 'port', h.port, 'base_path', h.base_path)
      FROM app.ai_host_allowlist AS h WHERE h.id = s.host_entry_id),
    'used_credits',coalesce((SELECT n.credits_used FROM app.ai_workspace_counters AS n
      WHERE n.workspace_id = p_ws AND n.day = today), 0),
    'providers', coalesce((SELECT jsonb_agg(jsonb_build_object('provider_kind', k.provider_kind,
          'host_entry_id', k.host_entry_id, 'source', k.source, 'server', CASE WHEN h.id IS NOT NULL THEN
            jsonb_build_object('scheme', h.scheme, 'host', h.host, 'port', h.port, 'base_path', h.base_path) END)
          ORDER BY k.provider_kind, h.host, k.host_entry_id)
      FROM (SELECT c.provider_kind, c.host_entry_id,
              CASE WHEN bool_or(c.workspace_id = p_ws) THEN 'workspace' ELSE 'org' END AS source
            FROM app.ai_credentials AS c
            JOIN app.workspaces AS w ON w.id = p_ws AND w.organization_id = c.organization_id
            WHERE c.revoked_at IS NULL AND (c.workspace_id = p_ws OR (c.workspace_id IS NULL AND EXISTS (
              SELECT 1 FROM app.ai_credential_workspaces AS g WHERE g.credential_id = c.id AND g.workspace_id = p_ws)))
            GROUP BY c.provider_kind, c.host_entry_id) AS k
      LEFT JOIN app.ai_host_allowlist AS h ON h.id = k.host_entry_id
      WHERE h.id IS NULL OR h.state = 'active'), '[]'::jsonb))
    INTO seen
    FROM (SELECT p_ws AS id) AS asked LEFT JOIN app.workspace_ai_settings AS s ON s.workspace_id = asked.id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN seen;
END
$$;
ALTER FUNCTION app.ai_settings_view(p_ws uuid) OWNER TO shoutory_definer;

-- The one key that serves a provider and its server here: the workspace's own, else an organization key granted to it.
CREATE FUNCTION app.ai_key_serving(p_ws uuid, p_provider_kind text, p_host_entry uuid) RETURNS TABLE(id uuid, scope text, organization_id uuid, workspace_id uuid, generation integer, provider_kind text, host_entry_id uuid, scheme text, host text, port integer, base_path text, salt bytea, key_format_version integer, key_key_id text, key_iv bytea, key_ciphertext bytea, key_auth_tag bytea, key_wrap_iv bytea, key_wrap_tag bytea, key_wrapped_dek bytea)
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  SELECT c.id, c.scope, c.organization_id, c.workspace_id, c.generation, c.provider_kind, c.host_entry_id, h.scheme,
      h.host, h.port, h.base_path, coalesce(ws.salt, os.salt), c.key_format_version, c.key_key_id, c.key_iv,
      c.key_ciphertext, c.key_auth_tag, c.key_wrap_iv, c.key_wrap_tag, c.key_wrapped_dek
    FROM app.ai_credentials AS c
    JOIN app.workspaces AS w ON w.id = p_ws AND w.organization_id = c.organization_id
    LEFT JOIN app.ai_host_allowlist AS h ON h.id = c.host_entry_id
    LEFT JOIN app.workspace_key_salts AS ws ON ws.workspace_id = c.workspace_id
    LEFT JOIN app.organization_key_salts AS os ON c.workspace_id IS NULL AND os.organization_id = c.organization_id
    WHERE c.revoked_at IS NULL AND c.provider_kind = p_provider_kind
      AND c.host_entry_id IS NOT DISTINCT FROM p_host_entry AND (h.id IS NULL OR h.state = 'active')
      AND (c.workspace_id = p_ws OR (c.workspace_id IS NULL AND EXISTS (SELECT 1 FROM app.ai_credential_workspaces AS g
        WHERE g.credential_id = c.id AND g.workspace_id = p_ws)))
    ORDER BY (c.workspace_id IS NULL) LIMIT 1
$$;
ALTER FUNCTION app.ai_key_serving(p_ws uuid, p_provider_kind text, p_host_entry uuid) OWNER TO shoutory_definer;

CREATE OR REPLACE FUNCTION app.ai_key_for_use(p_ws uuid, p_provider_kind text, p_host_entry uuid) RETURNS TABLE(id uuid, scope text, organization_id uuid, workspace_id uuid, generation integer, provider_kind text, host_entry_id uuid, scheme text, host text, port integer, base_path text, salt bytea, key_format_version integer, key_key_id text, key_iv bytea, key_ciphertext bytea, key_auth_tag bytea, key_wrap_iv bytea, key_wrap_tag bytea, key_wrapped_dek bytea)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
#variable_conflict use_column
DECLARE
  prior text := current_setting('app.job_purpose', true);
  kind constant text := app.principal_kind();
  ok boolean;
BEGIN
  PERFORM set_config('app.job_purpose', 'ai_key_open', true);
  IF kind = 'user' THEN
    ok := app.member_permissions(p_ws, app.principal_id()) @> ARRAY['posts.edit'];
  ELSIF kind = 'job' THEN
    ok := p_ws = ANY (app.ws_ids());
  END IF;
  IF NOT coalesce(ok, false) THEN
    RAISE EXCEPTION 'ai_key: refused' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY SELECT * FROM app.ai_key_serving(p_ws, p_provider_kind, p_host_entry);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- The same key, to list a provider's models for whoever manages the settings.
CREATE FUNCTION app.ai_key_for_models(p_ws uuid, p_provider_kind text, p_host_entry uuid) RETURNS TABLE(id uuid, scope text, organization_id uuid, workspace_id uuid, generation integer, provider_kind text, host_entry_id uuid, scheme text, host text, port integer, base_path text, salt bytea, key_format_version integer, key_key_id text, key_iv bytea, key_ciphertext bytea, key_auth_tag bytea, key_wrap_iv bytea, key_wrap_tag bytea, key_wrapped_dek bytea)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
#variable_conflict use_column
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'ai_key_open', true);
  PERFORM app.ai_settings_caller(p_ws);
  RETURN QUERY SELECT * FROM app.ai_key_serving(p_ws, p_provider_kind, p_host_entry);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;
ALTER FUNCTION app.ai_key_for_models(p_ws uuid, p_provider_kind text, p_host_entry uuid) OWNER TO shoutory_definer;

REVOKE ALL ON FUNCTION app.ai_settings_view(p_ws uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.ai_settings_view(p_ws uuid) TO shoutory_app;
REVOKE ALL ON FUNCTION app.ai_key_serving(p_ws uuid, p_provider_kind text, p_host_entry uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.ai_key_for_models(p_ws uuid, p_provider_kind text, p_host_entry uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.ai_key_for_models(p_ws uuid, p_provider_kind text, p_host_entry uuid) TO shoutory_app;
REVOKE ALL ON FUNCTION app.ai_choice(p_ws uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.ai_choice(p_ws uuid) TO shoutory_app;
REVOKE ALL ON FUNCTION app.ai_settings_caller(p_ws uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.ai_settings_held(p_ws uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.ai_workspace_open(p_ws uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.ai_call_key(p_ws uuid, p_key uuid, p_generation integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.ai_call_own(p_call uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.ai_settings_save(p_ws uuid, p_provider_kind text, p_host_entry uuid, p_model text, p_daily_cap bigint, p_request_id text, p_ip bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.ai_settings_save(p_ws uuid, p_provider_kind text, p_host_entry uuid, p_model text, p_daily_cap bigint, p_request_id text, p_ip bytea) TO shoutory_app;
REVOKE ALL ON FUNCTION app.ai_settings_switch(p_ws uuid, p_enabled boolean, p_request_id text, p_ip bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.ai_settings_switch(p_ws uuid, p_enabled boolean, p_request_id text, p_ip bytea) TO shoutory_app;
REVOKE ALL ON FUNCTION app.ai_call_start(p_call uuid, p_ws uuid, p_key uuid, p_generation integer, p_provider_kind text, p_host_entry uuid, p_model text, p_purpose text, p_profile uuid, p_reserve bigint) FROM PUBLIC;
GRANT ALL ON FUNCTION app.ai_call_start(p_call uuid, p_ws uuid, p_key uuid, p_generation integer, p_provider_kind text, p_host_entry uuid, p_model text, p_purpose text, p_profile uuid, p_reserve bigint) TO shoutory_app;
REVOKE ALL ON FUNCTION app.ai_call_book(p_call uuid, p_booked bigint, p_input integer, p_output integer, p_response_id text) FROM PUBLIC;
GRANT ALL ON FUNCTION app.ai_call_book(p_call uuid, p_booked bigint, p_input integer, p_output integer, p_response_id text) TO shoutory_app;
REVOKE ALL ON FUNCTION app.ai_call_release(p_call uuid, p_error_class text) FROM PUBLIC;
GRANT ALL ON FUNCTION app.ai_call_release(p_call uuid, p_error_class text) TO shoutory_app;
REVOKE ALL ON FUNCTION app.ai_call_expire(p_now timestamp with time zone) FROM PUBLIC;
GRANT ALL ON FUNCTION app.ai_call_expire(p_now timestamp with time zone) TO shoutory_worker;

RESET ROLE;

-- List prices in US dollars for a million tokens, times 1,000, as read on the day named. A kind's row without a model
-- is its dearest; a customer's own server has no price, so its row is our own figure.
ALTER TABLE ONLY app.ai_model_profiles NO FORCE ROW LEVEL SECURITY;

INSERT INTO app.ai_model_profiles (provider_kind, model, input_weight, output_weight, max_output_tokens, price_source, as_of)
  SELECT p.kind, p.model, p.input, p.output, p.most, s.url, DATE '2026-12-30'
    FROM (VALUES
      ('openai', NULL, 8000, 40000, 128000),
      ('openai', 'gpt-6.3-astra', 8000, 40000, 128000),
      ('openai', 'gpt-6.2-astra', 8000, 40000, 128000),
      ('openai', 'gpt-6.2-sol', 2000, 10000, 128000),
      ('openai', 'gpt-6.1-terra', 1000, 5000, 128000),
      ('openai', 'gpt-6-luna', 100, 500, 128000),
      ('openai', 'gpt-5.6-terra', 2000, 12000, 128000),
      ('openai', 'gpt-5.5', 5000, 30000, 128000),
      ('openai', 'gpt-5.4', 2500, 15000, 128000),
      ('openai', 'gpt-5.4-mini', 750, 4500, 128000),
      ('openai', 'gpt-5.2', 1750, 14000, 128000),
      ('openai', 'gpt-4.1', 2000, 8000, 32768),
      ('openai', 'gpt-4o-mini', 150, 600, 16384),
      ('anthropic', NULL, 8000, 40000, 128000),
      ('anthropic', 'claude-fable-5-2', 8000, 40000, 128000),
      ('anthropic', 'claude-opus-5-6', 4000, 20000, 128000),
      ('anthropic', 'claude-sonnet-5-6', 2000, 10000, 128000),
      ('anthropic', 'claude-haiku-5-5', 100, 500, 128000),
      ('anthropic', 'claude-haiku-4-5', 1000, 5000, 64000),
      ('groq', NULL, 800, 4000, 16384),
      ('groq', 'openai/gpt-oss-120b', 330, 710, 65536),
      ('groq', 'openai/gpt-oss-20b', 170, 360, 65536),
      ('groq', 'qwen/qwen3.8-27b', 800, 4000, 16384),
      -- The peak price of the day.
      ('deepseek', NULL, 1320, 3960, 393216),
      ('deepseek', 'deepseek-flash', 300, 1200, 393216),
      ('deepseek', 'deepseek-v4-pro', 1320, 3960, 393216),
      ('openai_compatible', NULL, 1000, 5000, 4000)
    ) AS p (kind, model, input, output, most)
    JOIN (VALUES
      ('openai', 'https://developers.openai.com/api/docs/pricing'),
      ('anthropic', 'https://platform.claude.com/docs/en/about-claude/pricing'),
      ('groq', 'https://console.groq.com/docs/models'),
      ('deepseek', 'https://api-docs.deepseek.com/quick_start/pricing'),
      ('openai_compatible', 'none: a figure of our own')
    ) AS s (kind, url) ON s.kind = p.kind;

ALTER TABLE ONLY app.ai_model_profiles FORCE ROW LEVEL SECURITY;

ALTER TABLE ONLY app.audit_access_actions NO FORCE ROW LEVEL SECURITY;

INSERT INTO app.audit_access_actions (action, answer) VALUES
  ('ai_settings.saved', 'none'), ('ai_settings.switched', 'none');

ALTER TABLE ONLY app.audit_access_actions FORCE ROW LEVEL SECURITY;

ALTER TABLE ONLY app.retention_classes NO FORCE ROW LEVEL SECURITY;

INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, scan_filter) VALUES
  ('app.ai_calls', 'app.ai_calls', 'window', 'created_at', '13 months', 'created_at < $1'),
  ('app.ai_workspace_counters', 'app.ai_workspace_counters', 'window', 'day', '90 days', 'day <= ($1)::date');

ALTER TABLE ONLY app.retention_classes FORCE ROW LEVEL SECURITY;

ALTER TABLE ONLY app.tenant_data_catalog NO FORCE ROW LEVEL SECURITY;

INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('ai_calls', 'workspace', true, true, NULL, '{id,organization_id,workspace_id,credential_id,key_source,principal_id,purpose,provider_kind,model,day,state,reserved_credits,booked_credits,overage_credits,input_tokens,output_tokens,provider_response_id,error_class,created_at,finished_at}', 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('ai_workspace_counters', 'workspace', false, true, NULL, NULL, 0);
INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('workspace_ai_settings', 'workspace', true, true, NULL, '{workspace_id,ai_enabled,daily_credit_cap,max_concurrent_streams,provider_kind,host_entry_id,model,updated_at}', 0);

ALTER TABLE ONLY app.tenant_data_catalog FORCE ROW LEVEL SECURITY;

INSERT INTO app.definer_purposes (table_name, command, purpose, check_allowed)
  SELECT t.name, 'select', p.name, false
    FROM unnest(ARRAY['organizations', 'organization_members', 'workspaces', 'workspace_members', 'roles']) AS t (name)
    CROSS JOIN unnest(ARRAY['ai_call_start', 'ai_settings_write', 'ai_settings_view']) AS p (name);

INSERT INTO app.definer_purposes (table_name, command, purpose, check_allowed) VALUES
  ('ai_credentials', 'select', 'ai_call_start', false),
  ('ai_credentials', 'update', 'ai_call_start', true),
  ('ai_credential_workspaces', 'select', 'ai_call_start', false),
  -- A row lock needs the update policy; this one changes nothing.
  ('ai_credential_workspaces', 'update', 'ai_call_start', false),
  ('ai_host_allowlist', 'select', 'ai_settings_write', false),
  ('ai_host_allowlist', 'update', 'ai_settings_write', false),
  ('workspace_ai_settings', 'select', 'ai_call_start', false),
  ('workspace_ai_settings', 'insert', 'ai_call_start', false),
  ('workspace_ai_settings', 'update', 'ai_call_start', false),
  ('workspace_ai_settings', 'select', 'ai_settings_write', false),
  ('workspace_ai_settings', 'insert', 'ai_settings_write', false),
  ('workspace_ai_settings', 'update', 'ai_settings_write', true),
  ('workspace_ai_settings', 'select', 'export_run', false),
  ('workspace_ai_settings', 'select', 'purge_rows', false),
  ('workspace_ai_settings', 'delete', 'purge_rows', false),
  ('ai_workspace_counters', 'select', 'ai_call_start', false),
  ('ai_workspace_counters', 'insert', 'ai_call_start', false),
  ('ai_workspace_counters', 'update', 'ai_call_start', true),
  ('ai_workspace_counters', 'select', 'ai_call_settle', false),
  ('ai_workspace_counters', 'update', 'ai_call_settle', true),
  ('ai_workspace_counters', 'select', 'purge_rows', false),
  ('ai_workspace_counters', 'delete', 'purge_rows', false),
  ('ai_workspace_counters', 'select', 'purge_expired', false),
  ('ai_workspace_counters', 'delete', 'purge_expired', false),
  ('ai_calls', 'select', 'ai_call_start', false),
  ('ai_calls', 'insert', 'ai_call_start', false),
  ('ai_calls', 'select', 'ai_call_settle', false),
  ('ai_calls', 'update', 'ai_call_settle', true),
  ('ai_calls', 'select', 'ai_call_sweep', false),
  ('ai_calls', 'update', 'ai_call_sweep', true),
  ('ai_calls', 'select', 'export_run', false),
  ('ai_calls', 'select', 'purge_rows', false),
  ('ai_calls', 'delete', 'purge_rows', false),
  ('ai_calls', 'select', 'purge_expired', false),
  ('ai_calls', 'delete', 'purge_expired', false),
  ('workspace_ai_settings', 'select', 'ai_settings_view', false),
  ('ai_workspace_counters', 'select', 'ai_settings_view', false),
  ('ai_credentials', 'select', 'ai_settings_view', false),
  ('ai_credential_workspaces', 'select', 'ai_settings_view', false),
  ('ai_host_allowlist', 'select', 'ai_settings_view', false);

CALL app.rebuild_definer_policies('organizations');
CALL app.rebuild_definer_policies('organization_members');
CALL app.rebuild_definer_policies('workspaces');
CALL app.rebuild_definer_policies('workspace_members');
CALL app.rebuild_definer_policies('roles');
CALL app.rebuild_definer_policies('ai_credentials');
CALL app.rebuild_definer_policies('ai_credential_workspaces');
CALL app.rebuild_definer_policies('ai_host_allowlist');
CALL app.rebuild_definer_policies('workspace_ai_settings');
CALL app.rebuild_definer_policies('ai_workspace_counters');
CALL app.rebuild_definer_policies('ai_calls');
