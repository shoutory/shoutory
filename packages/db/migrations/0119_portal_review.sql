-- What a client reviewer sees and does with a review link: the lists, one request, the comments and the media of a
-- covered post, the decision without reject, the undo, and the comment with its anchor. A portal session reaches the
-- review rows only through these functions, each of which refuses every caller that is not a live review session.

-- A portal session reaches the two review tables only inside a definer, which no runtime-role policy applies to; a
-- direct query of the runtime role in a portal context sees nothing, as on every other tenant table.
DROP POLICY portal_restrictive ON app.client_review_items;
CREATE POLICY portal_restrictive ON app.client_review_items AS RESTRICTIVE FOR ALL TO shoutory_app, shoutory_worker
  USING ((SELECT app.principal_kind()) <> 'portal');

DROP POLICY portal_restrictive ON app.content_comments;
CREATE POLICY portal_restrictive ON app.content_comments AS RESTRICTIVE FOR ALL TO shoutory_app, shoutory_worker
  USING ((SELECT app.principal_kind()) <> 'portal');

-- What a portal session reads besides the rows it already reads: the decisions and the approval grants of a request,
-- the targets, the channels a post goes to and the derivatives of a covered medium.
GRANT SELECT ON app.approval_decisions, app.approval_grants, app.post_variants, app.channels,
  app.portal_contact_identities, app.media_assets, app.media_derivatives, app.content_comments TO shoutory_definer;
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['approval_decisions', 'approval_grants', 'post_variants', 'channels',
      'portal_contact_identities', 'media_assets', 'media_derivatives', 'content_comments'] LOOP
    CALL app.grant_purposes(t, 'SELECT', ARRAY['portal_session']);
  END LOOP;
END
$$;

-- shoutory:accepted-lock a constant default is a catalog-only change; the check is validated by the next migration
ALTER TABLE app.workspaces ADD COLUMN portal_default_locale text NOT NULL DEFAULT 'en';
-- shoutory:accepted-lock the check is added NOT VALID and validated by the next migration
ALTER TABLE app.workspaces ADD CONSTRAINT workspaces_portal_default_locale_check
  CHECK (portal_default_locale IN ('en', 'ar')) NOT VALID;
GRANT UPDATE (portal_default_locale) ON app.workspaces TO shoutory_app;

SET ROLE shoutory_definer;

-- The window an approver has to take an approval back; the member view, the portal view and the undo all read it here.
CREATE FUNCTION app.approval_undo_until(p_decided timestamptz)
RETURNS timestamptz
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT p_decided + interval '10 minutes'
$$;

-- The decider takes an approval back within the window and until admission has consumed a grant of the request. The
-- request opens again at its first step in the next cycle, so every approver decides again. The caller holds the policy
-- row (and a portal caller its grant) already; this writes the undone row, which keeps the grant and the claimed
-- identity of the decision it takes back, and audits nothing: each caller records it under its own actor.
CREATE FUNCTION app.approval_undo(p_ws uuid, p_request uuid, p_kind text, p_decider uuid, p_grant uuid)
RETURNS TABLE (undone_step integer, undone_post uuid, undone_identity uuid)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  req record;
  mine record;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  PERFORM 1 FROM app.approval_policies AS x WHERE x.workspace_id = p_ws AND x.active FOR SHARE;
  SELECT x.* INTO req FROM app.approval_requests AS x WHERE x.workspace_id = p_ws AND x.id = p_request FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'approval: refused' USING ERRCODE = '42501';
  END IF;
  SELECT d.step_no, d.created_at, d.claimed_identity_id INTO mine FROM app.approval_decisions AS d
    WHERE d.workspace_id = p_ws AND d.request_id = p_request AND d.cycle = req.cycle AND d.decider_kind = p_kind
      AND d.decider_id = p_decider AND d.decision = 'approve' AND (p_grant IS NULL OR d.portal_grant_id = p_grant)
    ORDER BY d.created_at DESC, d.id DESC LIMIT 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'approval: not_decider' USING ERRCODE = 'SH403';
  ELSIF req.state NOT IN ('open', 'approved') THEN
    RAISE EXCEPTION 'approval: request_not_open' USING ERRCODE = 'SH409';
  ELSIF clock_timestamp() > app.approval_undo_until(mine.created_at) THEN
    RAISE EXCEPTION 'approval: undo_window_closed' USING ERRCODE = 'SH409';
  END IF;
  PERFORM 1 FROM app.posts AS p WHERE p.workspace_id = p_ws AND p.id = req.post_id FOR NO KEY UPDATE;
  PERFORM 1 FROM app.post_variants AS v WHERE v.workspace_id = p_ws
    AND v.id IN (SELECT k::uuid FROM jsonb_object_keys(req.variant_fingerprints) AS k) ORDER BY v.id FOR NO KEY UPDATE;
  PERFORM 1 FROM app.approval_grants AS g WHERE g.workspace_id = p_ws AND g.request_id = p_request ORDER BY g.id
    FOR UPDATE;
  IF EXISTS (SELECT 1 FROM app.approval_grants AS g WHERE g.workspace_id = p_ws AND g.request_id = p_request
      AND g.consumed_at IS NOT NULL) THEN
    RAISE EXCEPTION 'approval: grant_consumed' USING ERRCODE = 'SH409';
  END IF;
  INSERT INTO app.approval_decisions (workspace_id, request_id, step_no, decider_kind, decider_id, decision, cycle,
      claimed_identity_id, portal_grant_id)
    VALUES (p_ws, p_request, mine.step_no, p_kind, p_decider, 'undone', req.cycle, mine.claimed_identity_id, p_grant);
  UPDATE app.approval_grants AS g SET revoked_at = clock_timestamp(), revoke_reason = 'decision_undone'
    WHERE g.workspace_id = p_ws AND g.request_id = p_request AND g.consumed_at IS NULL AND g.revoked_at IS NULL;
  IF req.kind = 'publish' THEN
    UPDATE app.post_variants AS v SET schedule_state = 'needs_approval', updated_at = clock_timestamp()
      WHERE v.workspace_id = p_ws AND v.schedule_state = 'scheduled'
        AND v.id IN (SELECT k::uuid FROM jsonb_object_keys(req.variant_fingerprints) AS k);
    UPDATE app.posts AS p SET status = 'in_review', updated_at = clock_timestamp()
      WHERE p.workspace_id = p_ws AND p.id = req.post_id AND p.status = 'scheduled';
  END IF;
  UPDATE app.approval_requests AS x SET state = 'open', current_step = 1, cycle = req.cycle + 1,
      updated_at = clock_timestamp() WHERE x.workspace_id = p_ws AND x.id = p_request;
  PERFORM app.approval_scope_rows(p_ws, req.post_id, req.version_id,
    (SELECT e FROM jsonb_array_elements(req.step_plan) AS e WHERE (e ->> 'step_no')::integer = 1));
  INSERT INTO app.outbox (workspace_id, type, payload)
    VALUES (p_ws, 'approval.undone', jsonb_build_object('request_id', p_request, 'post_id', req.post_id,
      'step_no', mine.step_no));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN QUERY SELECT mine.step_no, req.post_id, mine.claimed_identity_id;
END
$$;

-- A member takes an approval back: the caller must be a signed-in user of the workspace, and the undo is audited under
-- their id.
CREATE OR REPLACE FUNCTION app.undo_approval_decision(p_ws uuid, p_request uuid, p_request_id text, p_ip bytea)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  done record;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL OR NOT (p_ws = ANY (app.ws_ids())) THEN
    RAISE EXCEPTION 'approval: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM app.approval_lock_policy(p_ws);
  SELECT u.* INTO done FROM app.approval_undo(p_ws, p_request, 'member', caller, NULL) AS u;
  PERFORM app.audit_insert('approval.undone', 'approval_request', p_request::text, p_request_id, p_ip,
    jsonb_build_object('step_no', done.undone_step, 'post_id', done.undone_post));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- A contact takes back their own approval, made with this grant: the grant is held shared after the policy row, and
-- the request lock comes last, as in a portal decision.
CREATE FUNCTION app.portal_undo(p_ws uuid, p_request uuid, p_request_id text, p_ip bytea)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  mine constant uuid := app.portal_grant_id();
  contact uuid;
  org uuid;
  req record;
  done record;
BEGIN
  PERFORM set_config('app.job_purpose', 'portal_session', true);
  IF app.principal_kind() IS DISTINCT FROM 'portal' OR app.portal_link_kind() IS DISTINCT FROM 'review'
     OR mine IS NULL OR NOT (p_ws = ANY (app.ws_ids())) OR NOT EXISTS (SELECT 1 FROM app.portal_grants AS g
       WHERE g.workspace_id = p_ws AND g.id = mine AND g.revoked_at IS NULL AND g.expires_at > clock_timestamp()) THEN
    RAISE EXCEPTION 'portal: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM app.approval_lock_policy(p_ws);
  contact := app.portal_lock_grant(p_ws);
  IF p_request IS NULL OR octet_length(p_ip) IS DISTINCT FROM 32 THEN
    RAISE EXCEPTION 'portal: invalid undo' USING ERRCODE = '22023';
  END IF;
  SELECT x.post_id, x.version_id INTO req FROM app.approval_requests AS x
    WHERE x.workspace_id = p_ws AND x.id = p_request;
  IF NOT FOUND OR NOT EXISTS (SELECT 1 FROM app.client_review_items AS i
      WHERE i.workspace_id = p_ws AND i.grant_id = mine AND i.post_id = req.post_id
        AND i.version_id = req.version_id AND i.revoked_at IS NULL AND i.expires_at > clock_timestamp()) THEN
    RAISE EXCEPTION 'portal: refused' USING ERRCODE = '42501';
  END IF;
  SELECT u.* INTO done FROM app.approval_undo(p_ws, p_request, 'portal', contact, mine) AS u;
  SELECT w.organization_id INTO org FROM app.workspaces AS w WHERE w.id = p_ws;
  PERFORM app.audit_append(p_ws, org, 'portal', contact::text, 'approval.undone', 'approval_request',
    p_request::text, p_request_id, p_ip, jsonb_build_object('step_no', done.undone_step, 'post_id', done.undone_post,
      'portal_grant_id', mine, 'claimed_identity_id', done.undone_identity));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN 'open';
END
$$;

-- A contact decides a step: the grant must show the request's version, and the shared core does the rest. The identity
-- is what the decider typed; nobody checked it, so the decision records the contact, the grant and that claim. A portal
-- decision is an approval or a request for changes, never a refusal.
CREATE OR REPLACE FUNCTION app.portal_decide(
  p_ws uuid, p_request uuid, p_decision text, p_note text, p_providers jsonb, p_request_id text, p_ip bytea,
  p_ip_raw inet, p_claimed_name text, p_claimed_email text)
RETURNS TABLE (outcome text, request_state text)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  mine constant uuid := app.portal_grant_id();
  note constant text := nullif(btrim(p_note), '');
  name constant text := btrim(p_claimed_name);
  email constant text := btrim(p_claimed_email);
  contact uuid;
  org uuid;
  identity uuid;
  req record;
  done record;
BEGIN
  PERFORM set_config('app.job_purpose', 'portal_session', true);
  IF p_ws IS NULL THEN
    RAISE EXCEPTION 'portal: invalid decision' USING ERRCODE = '22023';
  END IF;
  -- A caller that is not a live review session is refused before any lock; the policy row is taken before the grant.
  IF app.principal_kind() IS DISTINCT FROM 'portal' OR app.portal_link_kind() IS DISTINCT FROM 'review'
     OR mine IS NULL OR NOT (p_ws = ANY (app.ws_ids())) OR NOT EXISTS (SELECT 1 FROM app.portal_grants AS g
       WHERE g.workspace_id = p_ws AND g.id = mine AND g.revoked_at IS NULL AND g.expires_at > clock_timestamp()) THEN
    RAISE EXCEPTION 'portal: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM app.approval_lock_policy(p_ws);
  contact := app.portal_lock_grant(p_ws);
  IF p_request IS NULL OR p_decision IS NULL OR p_decision NOT IN ('approve', 'request_changes')
     OR (p_decision = 'request_changes' AND note IS NULL) OR p_providers IS NULL
     OR coalesce(char_length(name), 0) NOT BETWEEN 1 AND 200 OR coalesce(char_length(email), 0) NOT BETWEEN 3 AND 320
     OR p_ip_raw IS NULL OR octet_length(p_ip) IS DISTINCT FROM 32 THEN
    RAISE EXCEPTION 'portal: invalid decision' USING ERRCODE = '22023';
  END IF;
  SELECT x.post_id, x.version_id INTO req FROM app.approval_requests AS x
    WHERE x.workspace_id = p_ws AND x.id = p_request;
  IF NOT FOUND OR NOT EXISTS (SELECT 1 FROM app.client_review_items AS i
      WHERE i.workspace_id = p_ws AND i.grant_id = mine AND i.post_id = req.post_id
        AND i.version_id = req.version_id AND i.revoked_at IS NULL AND i.expires_at > clock_timestamp()) THEN
    RAISE EXCEPTION 'portal: refused' USING ERRCODE = '42501';
  END IF;
  SELECT d.* INTO done FROM app.approval_decide(p_ws, p_request, 'portal', contact, mine, name, email, p_decision,
    note, p_providers) AS d;
  IF done.outcome <> 'stale_version' THEN
    SELECT x.claimed_identity_id INTO identity FROM app.approval_decisions AS x
      WHERE x.workspace_id = p_ws AND x.id = done.decided_id;
    SELECT w.organization_id INTO org FROM app.workspaces AS w WHERE w.id = p_ws;
    PERFORM app.audit_append(p_ws, org, 'portal', contact::text, 'approval.decided', 'approval_request',
      p_request::text, p_request_id, p_ip, jsonb_build_object('decision', p_decision, 'step_no', done.decided_step,
        'outcome', done.outcome, 'post_id', done.decided_post, 'portal_grant_id', mine,
        'claimed_identity_id', identity));
    INSERT INTO app.portal_decision_ips (decision_id, workspace_id, ip, ip_hmac)
      VALUES (done.decided_id, p_ws, substring(inet_send(p_ip_raw) FROM 5), p_ip);
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN QUERY SELECT done.outcome, done.request_state;
END
$$;

-- A client comment on a version the grant names, on a range of its text when the anchor says so; the author is the
-- contact of the grant.
DROP FUNCTION app.portal_comment(uuid, uuid, uuid, text);
CREATE FUNCTION app.portal_comment(
  p_ws uuid, p_post uuid, p_version uuid, p_anchor jsonb, p_body text, p_request_id text, p_ip bytea)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  made constant uuid := uuidv7();
  note constant text := nullif(btrim(p_body), '');
  mine constant uuid := app.portal_grant_id();
  contact uuid;
  org uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'portal_session', true);
  contact := app.portal_lock_grant(p_ws);
  PERFORM 1 FROM app.client_review_items AS i
    WHERE i.workspace_id = p_ws AND i.grant_id = mine AND i.post_id = p_post AND i.version_id = p_version
      AND i.revoked_at IS NULL AND i.expires_at > clock_timestamp();
  IF NOT FOUND THEN
    RAISE EXCEPTION 'portal: refused' USING ERRCODE = '42501';
  ELSIF note IS NULL OR char_length(note) > 2000 OR octet_length(p_ip) IS DISTINCT FROM 32
     OR (p_anchor IS NOT NULL AND jsonb_typeof(p_anchor) IS DISTINCT FROM 'object') THEN
    RAISE EXCEPTION 'portal: invalid comment' USING ERRCODE = '22023';
  END IF;
  INSERT INTO app.content_comments (id, workspace_id, post_id, version_id, anchor, visibility, author_kind, author_id,
      body)
    VALUES (made, p_ws, p_post, p_version, p_anchor, 'client', 'portal', contact, note);
  SELECT w.organization_id INTO org FROM app.workspaces AS w WHERE w.id = p_ws;
  PERFORM app.audit_append(p_ws, org, 'portal', contact::text, 'portal.comment_created', 'comment', made::text,
    p_request_id, p_ip, jsonb_build_object('post_id', p_post, 'version_id', p_version, 'portal_grant_id', mine));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN made;
END
$$;

-- The requests that wait on this contact, or the requests this grant has decided, in pages of 50 by request id; the
-- next page names the last request id of this one. Every row carries what a card shows: the channels by display name
-- only, and how many comments on this version are still open for this contact. A request this contact already decided
-- at its current step and cycle, under any of their grants, no longer waits; the history lists only this grant's own
-- decisions.
CREATE FUNCTION app.portal_review_list(p_ws uuid, p_decided boolean, p_after jsonb)
RETURNS TABLE (request_id uuid, post_id uuid, version_id uuid, kind text, due_at timestamptz, preview text,
  channels jsonb, thumb_media_id uuid, decision text, decided_at timestamptz, open_comments integer)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  mine constant uuid := app.portal_grant_id();
  contact uuid;
  after_id uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'portal_session', true);
  contact := app.portal_lock_grant(p_ws);
  IF p_decided IS NULL OR (p_after IS NOT NULL AND (jsonb_typeof(p_after) IS DISTINCT FROM 'object'
      OR p_after ->> 'request_id' !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')) THEN
    RAISE EXCEPTION 'portal: invalid list' USING ERRCODE = '22023';
  END IF;
  after_id := (p_after ->> 'request_id')::uuid;
  RETURN QUERY
    SELECT s.id, s.post_id, s.version_id, s.kind,
        (SELECT min(v.due_at) FROM app.post_variants AS v WHERE v.workspace_id = p_ws
          AND v.id IN (SELECT k::uuid FROM jsonb_object_keys(s.variant_fingerprints) AS k)),
        left(f.snapshot -> 'draft' -> 'variants' -> 0 ->> 'text', 140),
        (SELECT coalesce(jsonb_agg(c.display_name ORDER BY c.display_name), '[]'::jsonb) FROM app.channels AS c
          WHERE c.workspace_id = p_ws AND c.id IN (SELECT (e ->> 'channel_id')::uuid
            FROM jsonb_array_elements(f.snapshot -> 'draft' -> 'variants') AS e)),
        (SELECT (m ->> 'media_id')::uuid FROM jsonb_array_elements(f.snapshot -> 'draft' -> 'variants' -> 0 -> 'media')
          AS m LIMIT 1),
        s.decision, s.decided_at,
        (SELECT count(*)::integer FROM app.content_comments AS k WHERE k.workspace_id = p_ws
          AND k.post_id = s.post_id AND k.version_id = s.version_id AND k.visibility = 'client'
          AND k.resolved_at IS NULL AND (k.author_kind = 'member' OR (k.author_kind = 'portal' AND k.author_id = contact)))
      FROM (
        SELECT x.*, last.decision, last.created_at AS decided_at
          FROM app.approval_requests AS x
          LEFT JOIN LATERAL (SELECT d.decision, d.created_at FROM app.approval_decisions AS d
            WHERE d.workspace_id = p_ws AND d.request_id = x.id AND d.cycle = x.cycle AND d.portal_grant_id = mine
              AND d.decision IN ('approve', 'request_changes') ORDER BY d.created_at DESC, d.id DESC LIMIT 1) AS last
            ON true
          WHERE x.workspace_id = p_ws AND (after_id IS NULL OR x.id > after_id)
            AND EXISTS (SELECT 1 FROM app.posts AS p WHERE p.workspace_id = p_ws AND p.id = x.post_id
              AND p.deleted_at IS NULL)
            AND CASE WHEN p_decided THEN last.decision IS NOT NULL
              ELSE last.decision IS NULL AND x.state = 'open'
                AND NOT EXISTS (SELECT 1 FROM app.approval_decisions AS d WHERE d.workspace_id = p_ws
                  AND d.request_id = x.id AND d.step_no = x.current_step AND d.cycle = x.cycle
                  AND d.decider_kind = 'portal' AND d.decider_id = contact
                  AND d.decision IN ('approve', 'request_changes'))
                AND EXISTS (SELECT 1 FROM app.client_review_items AS i
                  WHERE i.workspace_id = p_ws AND i.grant_id = mine AND i.post_id = x.post_id
                    AND i.version_id = x.version_id AND i.revoked_at IS NULL AND i.expires_at > clock_timestamp())
                AND EXISTS (SELECT 1 FROM jsonb_array_elements(x.step_plan) AS e
                  WHERE (e ->> 'step_no')::integer = x.current_step AND e ->> 'kind' = 'portal'
                    AND e -> 'contacts' @> to_jsonb(contact::text)) END
          ORDER BY x.id LIMIT 50
      ) AS s
      JOIN app.post_versions AS f ON f.workspace_id = p_ws AND f.id = s.version_id
      ORDER BY s.id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- One request for the client page: what waits, what this contact may do now, how long the approval can be taken back,
-- this grant's own decisions, and the frozen content with the facts of its channels for the server to turn into the page.
CREATE FUNCTION app.portal_review_view(p_ws uuid, p_request uuid)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  mine constant uuid := app.portal_grant_id();
  contact uuid;
  req record;
  step jsonb;
  is_stale boolean;
  in_step boolean;
  decided boolean;
  reason text;
  approved_at timestamptz;
  undo timestamptz;
  vno integer;
  snap jsonb;
  targets jsonb;
  channel_facts jsonb;
  mine_decisions jsonb;
  due timestamptz;
BEGIN
  PERFORM set_config('app.job_purpose', 'portal_session', true);
  contact := app.portal_lock_grant(p_ws);
  IF p_request IS NULL THEN
    RAISE EXCEPTION 'portal: invalid request' USING ERRCODE = '22023';
  END IF;
  SELECT x.* INTO req FROM app.approval_requests AS x WHERE x.workspace_id = p_ws AND x.id = p_request;
  IF NOT FOUND OR NOT EXISTS (SELECT 1 FROM app.client_review_items AS i
      WHERE i.workspace_id = p_ws AND i.grant_id = mine AND i.post_id = req.post_id
        AND i.version_id = req.version_id AND i.revoked_at IS NULL AND i.expires_at > clock_timestamp()) THEN
    RAISE EXCEPTION 'portal: refused' USING ERRCODE = '42501';
  END IF;
  SELECT f.version_no, f.snapshot INTO vno, snap FROM app.post_versions AS f
    WHERE f.workspace_id = p_ws AND f.id = req.version_id;
  is_stale := req.state = 'open'
    AND app.approval_is_stale(p_ws, req.kind, req.version_id, req.variant_fingerprints);
  SELECT e INTO step FROM jsonb_array_elements(req.step_plan) AS e WHERE (e ->> 'step_no')::integer = req.current_step;
  in_step := step ->> 'kind' = 'portal' AND step -> 'contacts' @> to_jsonb(contact::text);
  decided := EXISTS (SELECT 1 FROM app.approval_decisions AS d WHERE d.workspace_id = p_ws AND d.request_id = req.id
    AND d.step_no = req.current_step AND d.cycle = req.cycle AND d.decider_kind = 'portal' AND d.decider_id = contact
    AND d.decision IN ('approve', 'request_changes'));
  reason := CASE
    WHEN req.state IN ('approved', 'changes_requested') THEN 'already_decided'
    WHEN req.state <> 'open' THEN 'request_not_open'
    WHEN NOT in_step THEN 'not_in_step'
    WHEN NOT (contact = ANY (app.approval_step_candidates(p_ws, step))) THEN 'role_lost'
    WHEN decided THEN 'already_decided'
    WHEN is_stale THEN 'stale'
  END;
  SELECT d.created_at INTO approved_at FROM app.approval_decisions AS d WHERE d.workspace_id = p_ws
    AND d.request_id = req.id AND d.cycle = req.cycle AND d.decider_kind = 'portal' AND d.decider_id = contact
    AND d.portal_grant_id = mine AND d.decision = 'approve' ORDER BY d.created_at DESC, d.id DESC LIMIT 1;
  IF req.state IN ('open', 'approved') AND approved_at IS NOT NULL
     AND clock_timestamp() <= app.approval_undo_until(approved_at)
     AND NOT EXISTS (SELECT 1 FROM app.approval_grants AS g WHERE g.workspace_id = p_ws AND g.request_id = req.id
       AND g.consumed_at IS NOT NULL) THEN
    undo := app.approval_undo_until(approved_at);
  END IF;
  SELECT coalesce(jsonb_agg(jsonb_build_object('decision', d.decision, 'comment', d.comment,
      'decided_at', d.created_at, 'claimed_name', i.claimed_name) ORDER BY d.created_at, d.id), '[]'::jsonb)
    INTO mine_decisions FROM app.approval_decisions AS d
    LEFT JOIN app.portal_contact_identities AS i ON i.workspace_id = d.workspace_id AND i.id = d.claimed_identity_id
    WHERE d.workspace_id = p_ws AND d.request_id = req.id AND d.cycle = req.cycle AND d.portal_grant_id = mine
      AND d.decision IN ('approve', 'request_changes');
  SELECT coalesce(jsonb_agg(jsonb_build_object('variant_id', v.id, 'channel_id', v.channel_id, 'locale', v.locale,
      'post_type', v.post_type, 'local_due', to_char(v.local_due, 'YYYY-MM-DD"T"HH24:MI:SS'), 'due_tz', v.due_tz,
      'due_at', v.due_at) ORDER BY v.id), '[]'::jsonb), min(v.due_at)
    INTO targets, due FROM app.post_variants AS v
    WHERE v.workspace_id = p_ws AND v.id IN (SELECT k::uuid FROM jsonb_object_keys(req.variant_fingerprints) AS k);
  SELECT coalesce(jsonb_object_agg(c.id::text, jsonb_build_object('display_name', c.display_name,
      'handle', c.handle)), '{}'::jsonb) INTO channel_facts FROM app.channels AS c
    WHERE c.workspace_id = p_ws AND c.id IN (SELECT (t ->> 'channel_id')::uuid FROM jsonb_array_elements(targets) AS t);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN jsonb_build_object(
    'request_id', req.id, 'post_id', req.post_id, 'version_id', req.version_id, 'version_no', vno,
    'kind', req.kind, 'state', req.state, 'closed_reason', req.closed_reason, 'current_step', req.current_step,
    'cycle', req.cycle, 'stale', is_stale,
    'replaced', req.state = 'withdrawn' AND req.closed_reason = 'superseded_by_new_version',
    'can_decide', reason IS NULL, 'decide_reason', reason, 'undo_until', undo, 'decisions', mine_decisions,
    'due_at', due, 'targets', targets, 'channels', channel_facts, 'snapshot', snap);
END
$$;

-- What the client page needs before any list: the contact's name, the workspace name, the language to show and when
-- the link ends. A contact whose language is neither English nor Arabic gets the workspace's default.
CREATE FUNCTION app.portal_shell(p_ws uuid)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  mine constant uuid := app.portal_grant_id();
  contact uuid;
  shown jsonb;
BEGIN
  PERFORM set_config('app.job_purpose', 'portal_session', true);
  contact := app.portal_lock_grant(p_ws);
  SELECT jsonb_build_object('contact_name', coalesce(c.display_name, ''), 'workspace_name', w.name,
      'locale', CASE WHEN c.locale IN ('en', 'ar') THEN c.locale ELSE w.portal_default_locale END,
      'expires_at', g.expires_at)
    INTO shown FROM app.portal_grants AS g
    JOIN app.portal_contacts AS c ON c.workspace_id = g.workspace_id AND c.id = g.portal_contact_id
    JOIN app.workspaces AS w ON w.id = g.workspace_id
    WHERE g.workspace_id = p_ws AND g.id = mine AND c.id = contact;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN shown;
END
$$;

-- The comments a client sees on a covered version: their own, and the replies the team marked for the client. Never
-- an author id, another contact's comment or a team note.
CREATE FUNCTION app.portal_comments(p_ws uuid, p_post uuid, p_version uuid)
RETURNS TABLE (id uuid, body text, anchor jsonb, resolved boolean, created_at timestamptz, mine boolean,
  from_team boolean)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  mine constant uuid := app.portal_grant_id();
  contact uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'portal_session', true);
  contact := app.portal_lock_grant(p_ws);
  IF p_post IS NULL OR p_version IS NULL THEN
    RAISE EXCEPTION 'portal: invalid comments' USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM app.client_review_items AS i
      WHERE i.workspace_id = p_ws AND i.grant_id = mine AND i.post_id = p_post AND i.version_id = p_version
        AND i.revoked_at IS NULL AND i.expires_at > clock_timestamp()) THEN
    RAISE EXCEPTION 'portal: refused' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT k.id, k.body, k.anchor, k.resolved_at IS NOT NULL, k.created_at,
        k.author_kind = 'portal', k.author_kind = 'member'
      FROM app.content_comments AS k
      WHERE k.workspace_id = p_ws AND k.post_id = p_post AND k.version_id = p_version AND k.visibility = 'client'
        AND (k.author_kind = 'member' OR (k.author_kind = 'portal' AND k.author_id = contact))
      ORDER BY k.created_at, k.id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- A thumbnail or a stripped copy of a medium that a covered version of this grant uses, and nothing else; every other
-- id, profile or state is the same refusal.
CREATE FUNCTION app.portal_media(p_ws uuid, p_media uuid, p_profile text)
RETURNS TABLE (object_key text, mime text, byte_size bigint, sha256 text)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  mine constant uuid := app.portal_grant_id();
BEGIN
  PERFORM set_config('app.job_purpose', 'portal_session', true);
  PERFORM app.portal_lock_grant(p_ws);
  IF p_media IS NULL OR p_profile IS NULL THEN
    RAISE EXCEPTION 'portal: invalid media' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
    SELECT d.object_key, a.mime, d.byte_size, encode(d.sha256, 'hex')
      FROM app.media_derivatives AS d
      JOIN app.media_assets AS a ON a.workspace_id = d.workspace_id AND a.id = d.media_id AND a.state = 'ready'
      WHERE d.workspace_id = p_ws AND d.media_id = p_media AND d.profile = p_profile
        AND p_profile IN ('thumb', 'stripped') AND d.state = 'ready'
        AND EXISTS (SELECT 1 FROM app.client_review_items AS i
          JOIN app.post_versions AS f ON f.workspace_id = i.workspace_id AND f.post_id = i.post_id
            AND f.id = i.version_id
          WHERE i.workspace_id = p_ws AND i.grant_id = mine AND i.revoked_at IS NULL
            AND i.expires_at > clock_timestamp()
            AND jsonb_path_exists(f.snapshot, '$.draft.variants[*].media[*] ? (@.media_id == $m)',
              jsonb_build_object('m', p_media::text)));
  IF NOT FOUND THEN
    RAISE EXCEPTION 'portal: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- The reads and the writes of the review pages replace the first, narrower pair.
DROP FUNCTION app.portal_list_items(uuid, uuid);
DROP FUNCTION app.portal_read_item(uuid, uuid, uuid);

-- The member view reads the undo window from the same helper as the undo itself.
CREATE OR REPLACE FUNCTION app.approval_request_view(p_ws uuid, p_request uuid)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  req record;
  author uuid;
  editor uuid;
  step jsonb;
  is_stale boolean;
  in_step boolean;
  decided boolean;
  reason text;
  my_role text;
  mine timestamptz;
  undo timestamptz;
  successor uuid;
  steps jsonb;
  decisions jsonb;
  targets jsonb;
  vno integer;
  may_override boolean;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL OR NOT (p_ws = ANY (app.ws_ids())) THEN
    RAISE EXCEPTION 'approval: refused' USING ERRCODE = '42501';
  END IF;
  SELECT x.* INTO req FROM app.approval_requests AS x WHERE x.workspace_id = p_ws AND x.id = p_request;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'approval: refused' USING ERRCODE = '42501';
  END IF;
  SELECT p.author_id INTO author FROM app.posts AS p WHERE p.workspace_id = p_ws AND p.id = req.post_id;
  SELECT f.created_by, f.version_no INTO editor, vno FROM app.post_versions AS f
    WHERE f.workspace_id = p_ws AND f.id = req.version_id;
  SELECT ro.key INTO my_role FROM app.workspace_members AS wm JOIN app.roles AS ro ON ro.id = wm.role_id
    WHERE wm.workspace_id = p_ws AND wm.user_id = caller AND wm.status = 'active' AND ro.workspace_id IS NULL;
  is_stale := req.state = 'open'
    AND app.approval_is_stale(p_ws, req.kind, req.version_id, req.variant_fingerprints);

  SELECT e INTO step FROM jsonb_array_elements(req.step_plan) AS e WHERE (e ->> 'step_no')::integer = req.current_step;
  in_step := CASE WHEN step ->> 'kind' = 'members' THEN step -> 'approvers' @> to_jsonb(caller::text)
    ELSE my_role IS NOT DISTINCT FROM step ->> 'role_key' END;
  decided := EXISTS (SELECT 1 FROM app.approval_decisions AS d WHERE d.workspace_id = p_ws AND d.request_id = req.id
    AND d.step_no = req.current_step AND d.cycle = req.cycle AND d.decider_kind = 'member' AND d.decider_id = caller
    AND d.decision IN ('approve', 'request_changes', 'reject'));
  reason := CASE
    WHEN req.state IN ('approved', 'changes_requested') THEN 'already_decided'
    WHEN req.state <> 'open' THEN 'request_not_open'
    WHEN caller IS NOT DISTINCT FROM author OR caller IS NOT DISTINCT FROM editor THEN 'own_post'
    WHEN NOT in_step THEN 'not_in_step'
    WHEN NOT (caller = ANY (app.approval_step_candidates(p_ws, step))) THEN 'role_lost'
    WHEN decided THEN 'already_decided'
    WHEN is_stale THEN 'stale'
  END;

  SELECT d.created_at INTO mine FROM app.approval_decisions AS d WHERE d.workspace_id = p_ws AND d.request_id = req.id
    AND d.cycle = req.cycle AND d.decider_kind = 'member' AND d.decider_id = caller AND d.decision = 'approve'
    ORDER BY d.created_at DESC, d.id DESC LIMIT 1;
  IF req.state IN ('open', 'approved') AND mine IS NOT NULL AND clock_timestamp() <= app.approval_undo_until(mine)
     AND NOT EXISTS (SELECT 1 FROM app.approval_grants AS g WHERE g.workspace_id = p_ws AND g.request_id = req.id
       AND g.consumed_at IS NOT NULL) THEN
    undo := app.approval_undo_until(mine);
  END IF;

  IF req.state = 'withdrawn' AND req.closed_reason = 'superseded_by_new_version' THEN
    SELECT n.id INTO successor FROM app.approval_requests AS n WHERE n.workspace_id = p_ws AND n.post_id = req.post_id
      AND n.kind = req.kind AND n.state = 'open' AND n.id <> req.id ORDER BY n.created_at DESC, n.id DESC LIMIT 1;
  END IF;

  SELECT coalesce(jsonb_agg(jsonb_build_object(
      'step_no', (e.value ->> 'step_no')::integer, 'kind', e.value ->> 'kind', 'role_key', e.value ->> 'role_key',
      'role_label', (SELECT ro.name FROM app.roles AS ro WHERE ro.workspace_id IS NULL AND ro.key = e.value ->> 'role_key'),
      'min_approvals', (e.value ->> 'min_approvals')::integer,
      'approvals', (SELECT count(*) FROM app.approval_decisions AS d WHERE d.workspace_id = p_ws AND d.request_id = req.id
        AND d.step_no = (e.value ->> 'step_no')::integer AND d.cycle = req.cycle AND d.decision = 'approve'),
      'approvers', coalesce((SELECT jsonb_agg(jsonb_build_object(
          'name', CASE WHEN m.status = 'active' THEN u.name END,
          'former_member', m.user_id IS NULL OR m.status <> 'active') ORDER BY a.ord)
        FROM jsonb_array_elements_text(e.value -> 'approvers') WITH ORDINALITY AS a (id, ord)
        LEFT JOIN app.workspace_members AS m ON m.workspace_id = p_ws AND m.user_id = a.id::uuid
        LEFT JOIN auth."user" AS u ON u.id = m.user_id), '[]'::jsonb)) ORDER BY (e.value ->> 'step_no')::integer), '[]'::jsonb)
    INTO steps FROM jsonb_array_elements(req.step_plan) AS e;

  SELECT coalesce(jsonb_agg(jsonb_build_object('step_no', d.step_no, 'decision', d.decision, 'comment', d.comment,
      'decided_at', d.created_at, 'name', CASE WHEN m.status = 'active' THEN u.name END,
      'former_member', m.user_id IS NULL OR m.status <> 'active') ORDER BY d.created_at, d.id), '[]'::jsonb)
    INTO decisions FROM app.approval_decisions AS d
    LEFT JOIN app.workspace_members AS m ON m.workspace_id = p_ws AND m.user_id = d.decider_id AND d.decider_kind = 'member'
    LEFT JOIN auth."user" AS u ON u.id = m.user_id
    WHERE d.workspace_id = p_ws AND d.request_id = req.id AND d.cycle = req.cycle AND d.decision <> 'undone';

  SELECT coalesce(jsonb_agg(jsonb_build_object('variant_id', v.id, 'channel_id', v.channel_id, 'locale', v.locale,
      'post_type', v.post_type, 'local_due', to_char(v.local_due, 'YYYY-MM-DD"T"HH24:MI:SS'), 'due_tz', v.due_tz,
      'due_at', v.due_at) ORDER BY v.id), '[]'::jsonb)
    INTO targets FROM app.post_variants AS v
    WHERE v.workspace_id = p_ws AND v.id IN (SELECT k::uuid FROM jsonb_object_keys(req.variant_fingerprints) AS k);

  may_override := req.state = 'open' AND my_role = 'owner' AND EXISTS (SELECT 1 FROM app.approval_policies AS y
    WHERE y.workspace_id = p_ws AND y.active AND y.allow_owner_override);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN jsonb_build_object(
    'request_id', req.id, 'post_id', req.post_id, 'kind', req.kind, 'state', req.state,
    'closed_reason', req.closed_reason, 'version_id', req.version_id, 'version_no', vno,
    'current_step', req.current_step, 'cycle', req.cycle, 'created_at', req.created_at,
    'stale', is_stale, 'successor_request_id', successor, 'steps', steps, 'decisions', decisions, 'targets', targets,
    'can_decide', reason IS NULL, 'decide_reason', reason, 'undo_until', undo,
    'can_withdraw', req.state IN ('open', 'changes_requested')
      AND (caller IS NOT DISTINCT FROM req.requested_by OR my_role IN ('owner', 'admin')),
    'can_override', may_override);
END
$$;

-- The limits of the review pages: a decision or an undo is 60 an hour for a grant, a comment 30 an hour for a grant
-- and 30 for an address.
CREATE OR REPLACE FUNCTION app.bucket_limits(scope text)
RETURNS TABLE (capacity integer, refill_seconds integer)
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT l.capacity, l.refill_seconds FROM (VALUES
    ('login_account', 100, 86400),
    ('login_ip', 60, 900),
    ('verification_resend', 5, 3600),
    ('two_factor', 10, 900),
    ('password_reset', 5, 3600),
    ('totp_code', 1, 90),
    ('link_confirm', 20, 900),
    ('invite', 20, 3600),
    ('invite_accept', 10, 900),
    ('unsubscribe', 20, 900),
    ('tenant_create', 10, 86400),
    ('connect_start', 10, 600),
    ('connect_callback', 20, 600),
    ('post_autosave', 120, 60),
    ('mention_lookup', 60, 300),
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
    ('portal_comment', 30, 3600)
  ) AS l (name, capacity, refill_seconds) WHERE l.name = scope
$$;

REVOKE ALL ON FUNCTION app.approval_undo_until(timestamptz), app.approval_undo(uuid, uuid, text, uuid, uuid),
  app.portal_undo(uuid, uuid, text, bytea), app.portal_comment(uuid, uuid, uuid, jsonb, text, text, bytea),
  app.portal_review_list(uuid, boolean, jsonb), app.portal_review_view(uuid, uuid), app.portal_shell(uuid),
  app.portal_comments(uuid, uuid, uuid), app.portal_media(uuid, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.portal_undo(uuid, uuid, text, bytea),
  app.portal_comment(uuid, uuid, uuid, jsonb, text, text, bytea), app.portal_review_list(uuid, boolean, jsonb),
  app.portal_review_view(uuid, uuid), app.portal_shell(uuid), app.portal_comments(uuid, uuid, uuid),
  app.portal_media(uuid, uuid, text) TO shoutory_app;
RESET ROLE;

-- The scope check is last, so its lock on the throttle table is held only until the commit.
-- shoutory:accepted-lock the throttle table is small and its rows expire
ALTER TABLE app.rate_buckets DROP CONSTRAINT rate_buckets_scope_check;
-- shoutory:accepted-lock same small table, same transaction
ALTER TABLE app.rate_buckets ADD CONSTRAINT rate_buckets_scope_check CHECK (scope IN (
  'login_account', 'login_ip', 'verification_resend', 'invite', 'invite_accept', 'unsubscribe',
  'two_factor', 'password_reset', 'totp_code', 'link_confirm', 'tenant_create', 'connect_start', 'connect_callback',
  'post_autosave', 'account', 'chat', 'webhook', 'instance', 'app', 'api_principal', 'mention_lookup',
  'shortener_test', 'magic_link_send_email', 'magic_link_send_ip', 'magic_link_guess_ip',
  'portal_ip', 'portal_link', 'portal_new_link', 'portal_lock_notice', 'portal_mail',
  'portal_read', 'portal_decide', 'portal_comment')) NOT VALID;
