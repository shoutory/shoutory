-- What an AI answered, kept for 30 days, and on each channel's text of a post which answers it used.

CREATE TABLE app.ai_generations (
    id uuid DEFAULT uuidv7() NOT NULL,
    workspace_id uuid NOT NULL,
    -- NULL once the person is erased.
    principal_id uuid,
    ai_call_id uuid NOT NULL,
    purpose text NOT NULL,
    client_request_id uuid NOT NULL,
    prompt_hash bytea NOT NULL,
    -- NULL until the call has answered.
    output text,
    accepted boolean DEFAULT false NOT NULL,
    accepted_by uuid,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT ai_generations_pkey PRIMARY KEY (id),
    CONSTRAINT ai_generations_request_key UNIQUE (workspace_id, principal_id, client_request_id),
    CONSTRAINT ai_generations_purpose_check CHECK ((purpose IN ('rewrite', 'translate'))),
    CONSTRAINT ai_generations_hash_check CHECK ((octet_length(prompt_hash) = 32)),
    CONSTRAINT ai_generations_output_check CHECK ((char_length(output) <= 100000))
);

ALTER TABLE app.ai_generations OWNER TO shoutory_owner;

ALTER TABLE app.ai_generations ADD CONSTRAINT ai_generations_workspace_fkey FOREIGN KEY (workspace_id) REFERENCES app.workspaces(id) NOT VALID;
ALTER TABLE app.ai_generations ADD CONSTRAINT ai_generations_principal_fkey FOREIGN KEY (principal_id) REFERENCES auth."user"(id) ON DELETE SET NULL NOT VALID;
ALTER TABLE app.ai_generations ADD CONSTRAINT ai_generations_accepted_by_fkey FOREIGN KEY (accepted_by) REFERENCES auth."user"(id) ON DELETE SET NULL NOT VALID;

-- shoutory:accepted-lock the table is new and empty
CREATE INDEX ai_generations_principal_idx ON app.ai_generations USING btree (principal_id);
-- shoutory:accepted-lock the table is new and empty
CREATE INDEX ai_generations_accepted_by_idx ON app.ai_generations USING btree (accepted_by) WHERE (accepted_by IS NOT NULL);
-- shoutory:accepted-lock the table is new and empty
CREATE INDEX ai_generations_created_idx ON app.ai_generations USING btree (created_at);

ALTER TABLE app.ai_generations ENABLE ROW LEVEL SECURITY;
ALTER TABLE ONLY app.ai_generations FORCE ROW LEVEL SECURITY;

CREATE POLICY portal_restrictive ON app.ai_generations AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'));
CREATE POLICY w_select ON app.ai_generations FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

-- No runtime role reads the table: an answer is its person's, and others learn only facts about it.
GRANT SELECT,DELETE ON TABLE app.ai_generations TO shoutory_definer;

ALTER TABLE app.post_variants ADD COLUMN ai_assisted jsonb;
ALTER TABLE app.post_variants ADD CONSTRAINT post_variants_ai_assisted_check CHECK ((jsonb_typeof(ai_assisted) = 'object')) NOT VALID;
GRANT UPDATE(ai_assisted) ON TABLE app.post_variants TO shoutory_definer;

SET ROLE shoutory_definer;

-- For whoever may edit posts of the workspace: which of the ids are kept answers, and whether every text is one of
-- those answers word for word. An answer itself is never returned.
CREATE FUNCTION app.ai_generation_facts(p_ws uuid, p_texts text[], p_ids uuid[]) RETURNS TABLE(known uuid[], every_part boolean)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  kind constant text := app.principal_kind();
  answers text[];
  ok boolean;
BEGIN
  PERFORM set_config('app.job_purpose', 'ai_generation_facts', true);
  IF kind = 'user' THEN
    ok := app.principal_id() IS NOT NULL AND app.has_permission(p_ws, app.principal_id(), 'posts.edit');
  ELSIF kind = 'service' THEN
    ok := app.service_kind() = ANY (ARRAY['api_key', 'oauth_client']) AND p_ws = ANY (app.ws_ids())
      AND CASE app.service_kind()
        WHEN 'api_key' THEN app.api_key_tier(p_ws, app.principal_id())
        ELSE app.oauth_grant_tier(p_ws, app.principal_id())
      END >= 3;
  END IF;
  IF NOT coalesce(ok, false) THEN
    RAISE EXCEPTION 'ai_generation: refused' USING ERRCODE = '42501';
  END IF;
  SELECT coalesce(array_agg(g.id ORDER BY g.id), '{}'), coalesce(array_agg(g.output), '{}') INTO known, answers
    FROM app.ai_generations AS g
    WHERE g.workspace_id = p_ws AND g.id = ANY (p_ids) AND g.output IS NOT NULL;
  every_part := cardinality(known) > 0 AND cardinality(p_texts) > 0
    AND NOT EXISTS (SELECT 1 FROM unnest(p_texts) AS t (part) WHERE coalesce(t.part <> ALL (answers), true));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN NEXT;
END
$$;
ALTER FUNCTION app.ai_generation_facts(p_ws uuid, p_texts text[], p_ids uuid[]) OWNER TO shoutory_definer;

CREATE OR REPLACE FUNCTION app.post_variant_body(element jsonb) RETURNS jsonb
    LANGUAGE sql IMMUTABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  SELECT jsonb_build_object('post_type', coalesce(element ->> 'post_type', 'text'),
    'text', coalesce(element ->> 'text', ''), 'parts', coalesce(nullif(element -> 'parts', 'null'), '[]'),
    'settings', coalesce(nullif(element -> 'settings', 'null'), '{}'),
    'media', coalesce((SELECT jsonb_agg(jsonb_build_object('media_id', (m.value ->> 'media_id')::uuid,
        'alt_text', m.value ->> 'alt_text', 'crop', m.value -> 'crop') ORDER BY m.ord)
      FROM jsonb_array_elements(coalesce(nullif(element -> 'media', 'null'), '[]')) WITH ORDINALITY AS m (value, ord)), '[]'))
    -- Only where there is one, so a variant without a card reads as it did before cards.
    || CASE WHEN jsonb_typeof(element -> 'card') = 'object' THEN jsonb_build_object('card', element -> 'card')
      ELSE '{}'::jsonb END
    -- Likewise, so a variant no AI wrote reads as it did before the mark.
    || CASE WHEN jsonb_typeof(element -> 'ai_assisted') = 'object'
      THEN jsonb_build_object('ai_assisted', element -> 'ai_assisted') ELSE '{}'::jsonb END
$$;

CREATE OR REPLACE FUNCTION app.post_variant_stored(workspace_id uuid, variant_id uuid) RETURNS jsonb
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  SELECT app.post_variant_body(jsonb_build_object('post_type', v.post_type, 'text', v."text", 'parts', v.parts,
    'settings', v.settings, 'card', v.card, 'ai_assisted', v.ai_assisted, 'media', coalesce((SELECT jsonb_agg(jsonb_build_object(
        'media_id', m.media_id, 'alt_text', m.alt_text, 'crop', m.crop) ORDER BY m.position)
      FROM app.post_media AS m
      WHERE m.workspace_id = v.workspace_id AND m.variant_id = v.id AND m.role = 'attachment'), '[]')))
  FROM app.post_variants AS v
  WHERE v.workspace_id = post_variant_stored.workspace_id AND v.id = post_variant_stored.variant_id
$$;

CREATE OR REPLACE FUNCTION app.post_apply_draft(workspace_id uuid, post_id uuid, draft jsonb) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  r record;
  vid uuid;
  gone uuid;
  kept uuid[] := '{}';
  freed uuid[] := '{}';
  named uuid[];
BEGIN
  IF jsonb_typeof(post_apply_draft.draft) IS DISTINCT FROM 'object'
     OR jsonb_typeof(post_apply_draft.draft -> 'variants') IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'post: the snapshot needs a draft object with a variants array' USING ERRCODE = '22023';
  END IF;
  IF jsonb_array_length(post_apply_draft.draft -> 'variants') > 100 THEN
    RAISE EXCEPTION 'post: a draft holds at most 100 variants' USING ERRCODE = '23514';
  END IF;
  PERFORM 1 FROM app.posts AS p
    WHERE p.workspace_id = post_apply_draft.workspace_id AND p.id = post_apply_draft.post_id FOR UPDATE;
  PERFORM 1 FROM app.post_variants AS v
    WHERE v.workspace_id = post_apply_draft.workspace_id AND v.post_id = post_apply_draft.post_id ORDER BY v.id FOR UPDATE;
  PERFORM app.approval_lock_grants(post_apply_draft.workspace_id, post_apply_draft.post_id);
  SELECT coalesce(array_agg(DISTINCT (m.value ->> 'media_id')::uuid), '{}') INTO named
    FROM jsonb_array_elements(post_apply_draft.draft -> 'variants') AS e (value),
      jsonb_array_elements(app.sent_media(e.value)) AS m (value);
  PERFORM set_config('app.job_purpose', 'post_apply_draft', true);
  PERFORM 1 FROM app.media_assets AS a
    WHERE a.workspace_id = post_apply_draft.workspace_id AND a.id = ANY (named) ORDER BY a.id FOR UPDATE;
  UPDATE app.media_assets AS a SET unreferenced_since = NULL
    WHERE a.workspace_id = post_apply_draft.workspace_id AND a.id = ANY (named) AND a.unreferenced_since IS NOT NULL;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  FOR r IN
    SELECT e.value AS element, x.* FROM jsonb_array_elements(post_apply_draft.draft -> 'variants') AS e (value),
      jsonb_to_record(e.value) AS x (channel_id uuid, locale text, post_type text, "text" text, parts jsonb,
        settings jsonb, media jsonb)
  LOOP
    SELECT v.id INTO vid FROM app.post_variants AS v
      WHERE v.workspace_id = post_apply_draft.workspace_id AND v.post_id = post_apply_draft.post_id
        AND v.channel_id = r.channel_id AND v.locale IS NOT DISTINCT FROM r.locale;
    IF vid IS NOT NULL AND vid = ANY (kept) THEN
      RAISE EXCEPTION 'post: two variants of one channel and locale' USING ERRCODE = '23505';
    ELSIF vid IS NOT NULL AND app.post_variant_body(r.element)
        IS NOT DISTINCT FROM app.post_variant_stored(post_apply_draft.workspace_id, vid) THEN
      kept := kept || vid;
      vid := NULL;
      CONTINUE;
    ELSIF vid IS NOT NULL THEN
      IF app.post_guard_variant(post_apply_draft.workspace_id, vid, false) THEN
        freed := freed || vid;
      END IF;
      UPDATE app.post_variants SET post_type = coalesce(r.post_type, 'text'), "text" = coalesce(r."text", ''),
        parts = coalesce(r.parts, '[]'), settings = coalesce(r.settings, '{}'), card = r.element -> 'card',
        ai_assisted = r.element -> 'ai_assisted', updated_at = clock_timestamp()
        WHERE id = vid;
    ELSE
      INSERT INTO app.post_variants (workspace_id, post_id, channel_id, locale, post_type, "text", parts, settings, card,
          ai_assisted)
        VALUES (post_apply_draft.workspace_id, post_apply_draft.post_id, r.channel_id, r.locale,
          coalesce(r.post_type, 'text'), coalesce(r."text", ''), coalesce(r.parts, '[]'), coalesce(r.settings, '{}'),
          r.element -> 'card', r.element -> 'ai_assisted')
        RETURNING id INTO vid;
    END IF;
    kept := kept || vid;
    DELETE FROM app.post_media AS m WHERE m.workspace_id = post_apply_draft.workspace_id AND m.variant_id = vid;
    INSERT INTO app.post_media (workspace_id, variant_id, position, media_id, alt_text, crop, role)
      SELECT post_apply_draft.workspace_id, vid, (m.ord - 1)::integer, (m.value ->> 'media_id')::uuid,
        m.value ->> 'alt_text', m.value -> 'crop',
        CASE WHEN r.element ? 'card' THEN 'card' ELSE 'attachment' END
      FROM jsonb_array_elements(app.sent_media(r.element)) WITH ORDINALITY AS m (value, ord);
    vid := NULL;
  END LOOP;
  FOR gone IN SELECT v.id FROM app.post_variants AS v
    WHERE v.workspace_id = post_apply_draft.workspace_id AND v.post_id = post_apply_draft.post_id AND v.id <> ALL (kept)
    ORDER BY v.id
  LOOP
    PERFORM app.post_guard_variant(post_apply_draft.workspace_id, gone, true);
  END LOOP;
  DELETE FROM app.post_variants AS v
    WHERE v.workspace_id = post_apply_draft.workspace_id AND v.post_id = post_apply_draft.post_id AND v.id <> ALL (kept);
  FOREACH gone IN ARRAY freed LOOP
    PERFORM app.ledger_rollup(post_apply_draft.workspace_id, gone, NULL);
  END LOOP;
END
$$;

CREATE OR REPLACE FUNCTION app.post_edit_apply_variant(p_ws uuid, p_variant uuid, p_element jsonb) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'post_edit', true);
  UPDATE app.post_variants AS v SET post_type = coalesce(p_element ->> 'post_type', 'text'),
      "text" = coalesce(p_element ->> 'text', ''), parts = coalesce(nullif(p_element -> 'parts', 'null'), '[]'),
      settings = coalesce(nullif(p_element -> 'settings', 'null'), '{}'), card = p_element -> 'card',
      ai_assisted = p_element -> 'ai_assisted', updated_at = clock_timestamp()
    WHERE v.workspace_id = p_ws AND v.id = p_variant;
  DELETE FROM app.post_media AS m WHERE m.workspace_id = p_ws AND m.variant_id = p_variant;
  INSERT INTO app.post_media (workspace_id, variant_id, position, media_id, alt_text, crop, role)
    SELECT p_ws, p_variant, (m.ord - 1)::integer, (m.value ->> 'media_id')::uuid, m.value ->> 'alt_text',
      m.value -> 'crop', CASE WHEN p_element ? 'card' THEN 'card' ELSE 'attachment' END
    FROM jsonb_array_elements(app.sent_media(p_element)) WITH ORDINALITY AS m (value, ord);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

CREATE OR REPLACE FUNCTION app.variant_sent_body(p_ws uuid, p_variant uuid) RETURNS jsonb
    LANGUAGE plpgsql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    SET plan_cache_mode TO 'force_generic_plan'
    AS $$
BEGIN
  RETURN (
    WITH target AS (
      SELECT v.channel_id, v.locale, p.current_version_id AS now_id, CASE WHEN v.published_at IS NULL
          THEN v.frozen_version_id
          ELSE coalesce((SELECT o.frozen_version_id FROM app.operations AS o
              WHERE o.workspace_id = v.workspace_id AND o.variant_id = v.id AND o.kind IN ('publish', 'edit')
                AND o.state = 'published'
              ORDER BY o.created_at DESC, o.id DESC LIMIT 1), v.frozen_version_id) END AS sent_id
        FROM app.post_variants AS v
        JOIN app.posts AS p ON p.workspace_id = v.workspace_id AND p.id = v.post_id
        WHERE v.workspace_id = p_ws AND v.id = p_variant),
    said AS (
      -- The AI mark is not sent to a network, so it is no difference in what is sent.
      SELECT f.id = t.sent_id AS sent, app.post_variant_body(e.value) - 'ai_assisted' AS body
        FROM target AS t
        JOIN app.post_versions AS f ON f.workspace_id = p_ws AND f.id IN (t.sent_id, t.now_id)
        CROSS JOIN LATERAL jsonb_array_elements(f.snapshot -> 'draft' -> 'variants') AS e (value)
        WHERE t.sent_id IS DISTINCT FROM t.now_id AND lower(e.value ->> 'channel_id') = t.channel_id::text
          AND e.value ->> 'locale' IS NOT DISTINCT FROM t.locale)
    SELECT s.body FROM said AS s
      WHERE s.sent AND s.body IS DISTINCT FROM (SELECT n.body FROM said AS n WHERE NOT n.sent LIMIT 1)
      LIMIT 1);
END
$$;

CREATE OR REPLACE FUNCTION app.post_edit(workspace_id uuid, post_id uuid, expected_version uuid, snapshot jsonb, snapshot_hash bytea, providers jsonb, request_id text, ip_hmac bytea) RETURNS TABLE(outcome text, version_id uuid, operation_ids uuid[], approval_request_id uuid)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  current_id uuid;
  post_status text;
  new_version constant uuid := uuidv7();
  who constant uuid := app.principal_id();
  r record;
  secs integer;
  window_secs integer;
  made uuid;
  matched integer := 0;
  locked uuid[];
  covered boolean;
  changed uuid[] := '{}';
  differing jsonb;
  unsent text[] := '{}';
BEGIN
  PERFORM set_config('app.job_purpose', 'post_edit', true);
  PERFORM app.media_caller(post_edit.workspace_id, 3, false);
  PERFORM app.agent_policy_hold(post_edit.workspace_id);
  IF jsonb_typeof(post_edit.providers) IS DISTINCT FROM 'object'
     OR jsonb_typeof(post_edit.snapshot -> 'draft' -> 'variants') IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'post: the edit needs a draft with variants and the provider facts' USING ERRCODE = '22023';
  END IF;
  locked := app.approval_lock_open(post_edit.workspace_id, post_edit.post_id);
  SELECT p.current_version_id, p.status INTO current_id, post_status FROM app.posts AS p
    WHERE p.workspace_id = post_edit.workspace_id AND p.id = post_edit.post_id AND p.deleted_at IS NULL
    FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'post: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM app.approval_require_locked(post_edit.workspace_id, post_edit.post_id, locked);
  IF current_id IS DISTINCT FROM post_edit.expected_version THEN
    outcome := 'stale'; version_id := current_id; operation_ids := '{}'; approval_request_id := NULL;
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN NEXT;
    RETURN;
  END IF;
  IF post_status = 'archived' THEN
    RAISE EXCEPTION 'post: post_archived' USING ERRCODE = 'SH409';
  END IF;
  covered := app.approval_coverage(post_edit.workspace_id, post_edit.post_id, 'edit', who) <> 'none';
  SELECT coalesce(jsonb_agg(to_jsonb(d)), '[]') INTO differing FROM app.post_changed_targets(post_edit.workspace_id,
    post_edit.post_id, post_edit.expected_version, post_edit.snapshot) AS d;
  INSERT INTO app.post_versions (id, workspace_id, post_id, version_no, kind, snapshot, snapshot_hash, created_by)
    SELECT new_version, post_edit.workspace_id, post_edit.post_id, coalesce(max(v.version_no), 0) + 1, 'save',
      post_edit.snapshot, post_edit.snapshot_hash, who
    FROM app.post_versions AS v WHERE v.workspace_id = post_edit.workspace_id AND v.post_id = post_edit.post_id;
  outcome := 'ok'; version_id := new_version; operation_ids := '{}'; approval_request_id := NULL;
  FOR r IN
    SELECT v.id, v.channel_id, c.provider_id, v.published_at, v.schedule_state, v.presence, e.value AS element,
        EXISTS (SELECT 1 FROM app.operations AS o WHERE o.workspace_id = v.workspace_id AND o.variant_id = v.id
          AND o.state NOT IN ('published', 'failed', 'cancelled', 'missed', 'superseded_after_unknown_outcome')) AS busy,
        differing @> jsonb_build_array(jsonb_build_object('channel_id', v.channel_id, 'locale', v.locale)) AS changed
      FROM jsonb_array_elements(post_edit.snapshot -> 'draft' -> 'variants') AS e (value)
      JOIN app.post_variants AS v ON v.workspace_id = post_edit.workspace_id AND v.post_id = post_edit.post_id
        AND v.channel_id = (e.value ->> 'channel_id')::uuid AND v.locale IS NOT DISTINCT FROM (e.value ->> 'locale')
      JOIN app.channels AS c ON c.workspace_id = v.workspace_id AND c.id = v.channel_id
      ORDER BY v.id
  LOOP
    matched := matched + 1;
    IF r.busy OR r.schedule_state IN ('held', 'in_progress') THEN
      RAISE EXCEPTION 'post: post_in_flight' USING ERRCODE = 'SH409';
    ELSIF NOT r.changed THEN
      CONTINUE;
    ELSIF r.published_at IS NULL OR r.presence <> 'present' THEN
      RAISE EXCEPTION 'post: not_published' USING ERRCODE = 'SH409';
    END IF;
    -- A change of the AI mark alone sends nothing, so the network's rules about editing do not apply to it.
    IF app.post_variant_body(r.element) - 'ai_assisted'
        IS NOT DISTINCT FROM app.post_variant_stored(post_edit.workspace_id, r.id) - 'ai_assisted' THEN
      changed := changed || r.id;
      IF NOT covered THEN
        PERFORM app.post_edit_apply_variant(post_edit.workspace_id, r.id, r.element);
      END IF;
      CONTINUE;
    END IF;
    secs := (post_edit.providers -> r.provider_id -> 'lease_seconds' ->> 'edit')::integer;
    IF secs IS NULL THEN
      RAISE EXCEPTION 'post: capability_missing' USING ERRCODE = 'SH422';
    END IF;
    window_secs := (post_edit.providers -> r.provider_id ->> 'edit_window_seconds')::integer;
    IF window_secs IS NOT NULL AND clock_timestamp() > r.published_at + make_interval(secs => window_secs) THEN
      RAISE EXCEPTION 'post: edit_window_closed' USING ERRCODE = 'SH409';
    END IF;
    changed := changed || r.id;
    unsent := unsent || app.post_edit_unsent(post_edit.workspace_id, r.id, r.element,
      post_edit.providers -> r.provider_id -> 'edit_settings');
    IF NOT covered THEN
      PERFORM app.post_edit_apply_variant(post_edit.workspace_id, r.id, r.element);
      SELECT f.new_operation INTO made FROM app.ledger_admit_target(post_edit.workspace_id, r.id, r.channel_id,
        r.provider_id, 'edit', 0, NULL, clock_timestamp(), false, who, secs, new_version, 'edit-' || uuidv7()::text,
        true, false, 'post.edit_requested', post_edit.request_id, post_edit.ip_hmac, NULL) AS f;
      operation_ids := operation_ids || made;
    END IF;
  END LOOP;
  IF matched <> jsonb_array_length(post_edit.snapshot -> 'draft' -> 'variants') THEN
    RAISE EXCEPTION 'post: edit_target_unknown' USING ERRCODE = 'SH422';
  END IF;
  IF cardinality(changed) = 0 THEN
    RAISE EXCEPTION 'post: nothing_changed' USING ERRCODE = 'SH422';
  END IF;
  IF cardinality(unsent) > 0 THEN
    RAISE EXCEPTION 'post: not_editable_after_publish' USING ERRCODE = 'SH409',
      DETAIL = (SELECT jsonb_agg(DISTINCT u.field ORDER BY u.field) FROM unnest(unsent) AS u (field))::text;
  END IF;
  IF covered THEN
    PERFORM app.approval_edit_supersede(post_edit.workspace_id, post_edit.post_id, locked);
    PERFORM app.approval_revoke_live(post_edit.workspace_id, changed, 'edit', 'resubmitted');
    approval_request_id := app.approval_submit(post_edit.workspace_id, post_edit.post_id, new_version, 'edit',
      changed, who);
    outcome := 'needs_approval';
  ELSE
    -- A change that applies at once ends any waiting edit, whoever asked: approving it would send older text.
    PERFORM app.approval_supersede(post_edit.workspace_id, post_edit.post_id, locked, 'superseded_by_new_version',
      'edit');
    UPDATE app.posts AS p SET current_version_id = new_version, updated_at = clock_timestamp()
      WHERE p.workspace_id = post_edit.workspace_id AND p.id = post_edit.post_id;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN NEXT;
END
$$;

CREATE OR REPLACE FUNCTION app.approval_finalize(p_ws uuid, p_request uuid, p_providers jsonb) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  req record;
  r record;
  element jsonb;
  secs integer;
  window_secs integer;
  held uuid;
  top record;
  -- Channels of an edit that changes nothing but the AI mark: nothing is sent for them, so they get no grant.
  mark_only uuid[] := '{}';
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  -- The caller holds these locks; taking them again in rank order keeps the order checkable from this function alone.
  SELECT x.* INTO req FROM app.approval_requests AS x WHERE x.workspace_id = p_ws AND x.id = p_request FOR UPDATE;
  IF req.kind = 'budget' THEN
    req.kind := 'publish';
  END IF;
  IF req.kind <> 'publish' AND jsonb_typeof(p_providers) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'approval: refused' USING ERRCODE = '22023';
  END IF;
  PERFORM 1 FROM app.posts AS p WHERE p.workspace_id = p_ws AND p.id = req.post_id FOR NO KEY UPDATE;
  PERFORM 1 FROM app.post_variants AS v WHERE v.workspace_id = p_ws
    AND v.id IN (SELECT k::uuid FROM jsonb_object_keys(req.variant_fingerprints) AS k) ORDER BY v.id FOR NO KEY UPDATE;
  IF req.kind = 'publish' THEN
    PERFORM app.approval_finalize_publish(p_ws, p_request);
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN;
  END IF;
  FOR r IN
    SELECT v.id, v.channel_id, v.locale, v.published_at, v.schedule_state, v.presence, c.provider_id,
        EXISTS (SELECT 1 FROM app.operations AS o WHERE o.workspace_id = v.workspace_id AND o.variant_id = v.id
          AND o.state NOT IN ('published', 'failed', 'cancelled', 'missed', 'superseded_after_unknown_outcome')) AS busy
      FROM jsonb_object_keys(req.variant_fingerprints) AS k
      JOIN app.post_variants AS v ON v.workspace_id = p_ws AND v.id = k::uuid
      JOIN app.channels AS c ON c.workspace_id = v.workspace_id AND c.id = v.channel_id
      WHERE req.kind <> 'publish' ORDER BY v.id
  LOOP
    IF r.busy OR r.schedule_state IN ('held', 'in_progress') THEN
      RAISE EXCEPTION 'post: post_in_flight' USING ERRCODE = 'SH409';
    ELSIF r.published_at IS NULL OR r.presence <> 'present' THEN
      RAISE EXCEPTION 'post: not_published' USING ERRCODE = 'SH409';
    END IF;
    IF req.kind = 'edit' THEN
      SELECT e.value INTO element FROM app.post_versions AS pv,
          jsonb_array_elements(pv.snapshot -> 'draft' -> 'variants') AS e (value)
        WHERE pv.workspace_id = p_ws AND pv.id = req.version_id AND (e.value ->> 'channel_id')::uuid = r.channel_id
          AND r.locale IS NOT DISTINCT FROM (e.value ->> 'locale');
      IF NOT FOUND THEN
        RAISE EXCEPTION 'approval: refused' USING ERRCODE = '22023';
      END IF;
      IF app.post_variant_body(element) - 'ai_assisted'
          IS NOT DISTINCT FROM app.post_variant_stored(p_ws, r.id) - 'ai_assisted' THEN
        mark_only := mark_only || r.id;
        PERFORM app.post_edit_apply_variant(p_ws, r.id, element);
        CONTINUE;
      END IF;
    END IF;
    secs := (p_providers -> r.provider_id -> 'lease_seconds' ->> req.kind)::integer;
    IF secs IS NULL THEN
      RAISE EXCEPTION 'post: capability_missing' USING ERRCODE = 'SH422';
    END IF;
    window_secs := (p_providers -> r.provider_id ->> (req.kind || '_window_seconds'))::integer;
    IF window_secs IS NOT NULL AND clock_timestamp() > r.published_at + make_interval(secs => window_secs) THEN
      RAISE EXCEPTION 'post: %', req.kind || '_window_closed' USING ERRCODE = 'SH409';
    END IF;
    IF req.kind = 'edit' THEN
      PERFORM app.post_edit_apply_variant(p_ws, r.id, element);
    END IF;
  END LOOP;
  UPDATE app.approval_grants AS g SET revoked_at = clock_timestamp(), revoke_reason = 'superseded'
    WHERE g.workspace_id = p_ws AND g.kind = req.kind AND g.consumed_at IS NULL AND g.revoked_at IS NULL
      AND g.variant_id IN (SELECT k::uuid FROM jsonb_object_keys(req.variant_fingerprints) AS k);
  INSERT INTO app.approval_grants (workspace_id, variant_id, request_id, kind, fingerprint, manifest_digest)
    SELECT p_ws, v.id, p_request, req.kind,
        CASE WHEN req.kind = 'edit' THEN app.approval_fingerprint_for(p_ws, v.id, 'edit', req.version_id)
          ELSE f.value END,
        coalesce(pv.snapshot -> 'resolved' -> 'manifestDigest' ->> v.channel_id::text, 'unrecorded')
      FROM jsonb_each_text(req.variant_fingerprints) AS f
      JOIN app.post_variants AS v ON v.workspace_id = p_ws AND v.id = f.key::uuid AND v.id <> ALL (mark_only)
      JOIN app.post_versions AS pv ON pv.workspace_id = p_ws
        AND pv.id = CASE WHEN req.kind = 'edit' THEN req.version_id ELSE v.frozen_version_id END;
  FOR r IN
    SELECT v.id, v.channel_id, c.provider_id FROM jsonb_object_keys(req.variant_fingerprints) AS k
      JOIN app.post_variants AS v ON v.workspace_id = p_ws AND v.id = k::uuid AND v.id <> ALL (mark_only)
      JOIN app.channels AS c ON c.workspace_id = v.workspace_id AND c.id = v.channel_id ORDER BY v.id
  LOOP
    secs := (p_providers -> r.provider_id -> 'lease_seconds' ->> req.kind)::integer;
    SELECT g.id INTO held FROM app.approval_grants AS g WHERE g.workspace_id = p_ws AND g.request_id = p_request
      AND g.variant_id = r.id AND g.kind = req.kind AND g.consumed_at IS NULL AND g.revoked_at IS NULL;
    IF req.kind = 'edit' THEN
      PERFORM app.ledger_admit_target(p_ws, r.id, r.channel_id, r.provider_id, 'edit', 0, NULL, clock_timestamp(),
        false, req.requested_by, secs, req.version_id, 'edit-' || uuidv7()::text, true, false, NULL, NULL, NULL,
        held);
    ELSE
      SELECT o.part_index, o.frozen_version_id INTO top FROM app.operations AS o
        WHERE o.workspace_id = p_ws AND o.variant_id = r.id AND o.kind = 'publish' AND o.state = 'published'
        ORDER BY o.part_index DESC LIMIT 1;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'post: not_published' USING ERRCODE = 'SH409';
      END IF;
      PERFORM app.ledger_admit_target(p_ws, r.id, r.channel_id, r.provider_id, 'delete', top.part_index, NULL,
        clock_timestamp(), false, req.requested_by, secs, top.frozen_version_id,
        'delete-' || uuidv7()::text || '-' || top.part_index, false, false, NULL, NULL, NULL, held);
    END IF;
  END LOOP;
  IF req.kind = 'edit' THEN
    UPDATE app.posts AS p SET current_version_id = req.version_id, updated_at = clock_timestamp()
      WHERE p.workspace_id = p_ws AND p.id = req.post_id AND (SELECT cv.version_no FROM app.post_versions AS cv
        WHERE cv.workspace_id = p_ws AND cv.id = p.current_version_id) < (SELECT nv.version_no
        FROM app.post_versions AS nv WHERE nv.workspace_id = p_ws AND nv.id = req.version_id);
  END IF;
  UPDATE app.approval_requests AS x SET state = 'approved', updated_at = clock_timestamp()
    WHERE x.workspace_id = p_ws AND x.id = p_request;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

REVOKE ALL ON FUNCTION app.ai_generation_facts(p_ws uuid, p_texts text[], p_ids uuid[]) FROM PUBLIC;
GRANT ALL ON FUNCTION app.ai_generation_facts(p_ws uuid, p_texts text[], p_ids uuid[]) TO shoutory_app;

RESET ROLE;

ALTER TABLE ONLY app.retention_classes NO FORCE ROW LEVEL SECURITY;

INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, scan_filter) VALUES
  ('app.ai_generations', 'app.ai_generations', 'window', 'created_at', '30 days', 'created_at < $1');

ALTER TABLE ONLY app.retention_classes FORCE ROW LEVEL SECURITY;

ALTER TABLE ONLY app.tenant_data_catalog NO FORCE ROW LEVEL SECURITY;

INSERT INTO app.tenant_data_catalog (table_name, scope, exported, purged, exempt_reason, export_columns, purge_rank) VALUES ('ai_generations', 'workspace', true, true, NULL, '{id,workspace_id,principal_id,ai_call_id,purpose,client_request_id,prompt_hash,output,accepted,accepted_by,created_at}', 0);
UPDATE app.tenant_data_catalog SET export_columns = array_append(export_columns, 'ai_assisted')
  WHERE table_name = 'post_variants';

ALTER TABLE ONLY app.tenant_data_catalog FORCE ROW LEVEL SECURITY;

INSERT INTO app.definer_purposes (table_name, command, purpose, check_allowed)
  SELECT t.name, 'select', 'ai_generation_facts', false
    FROM unnest(ARRAY['organizations', 'organization_members', 'workspaces', 'workspace_members', 'roles']) AS t (name);

INSERT INTO app.definer_purposes (table_name, command, purpose, check_allowed) VALUES
  ('ai_generations', 'select', 'ai_generation_facts', false),
  ('ai_generations', 'select', 'export_run', false),
  ('ai_generations', 'select', 'purge_rows', false),
  ('ai_generations', 'delete', 'purge_rows', false),
  ('ai_generations', 'select', 'purge_expired', false),
  ('ai_generations', 'delete', 'purge_expired', false),
  -- An approved edit reads the stored files to tell a change of the mark from a change of what is sent.
  ('post_media', 'select', 'approval_core', false);

CALL app.rebuild_definer_policies('organizations');
CALL app.rebuild_definer_policies('organization_members');
CALL app.rebuild_definer_policies('workspaces');
CALL app.rebuild_definer_policies('workspace_members');
CALL app.rebuild_definer_policies('roles');
CALL app.rebuild_definer_policies('ai_generations');
CALL app.rebuild_definer_policies('post_media');
