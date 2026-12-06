-- The portal, share-link, comment, operation and notice definers check the code their route declares, not a rank or a
-- built-in role name: portal.manage and share.manage for the portal and the links, settings.manage for what only a
-- manager of the workspace does to another member's comment, and publish.resolve for resolving, cancelling,
-- rescheduling and withdrawing what somebody else started (the author and the requester keep their own reach). A
-- notice for a channel goes to the members who manage channels, any other admin notice to those who manage settings.
SET ROLE shoutory_definer;

CREATE OR REPLACE FUNCTION app.add_portal_contact(p_ws uuid, p_email text, p_name text, p_locale text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'app', 'pg_temp'
AS $function$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  made constant uuid := uuidv7();
BEGIN
  PERFORM set_config('app.job_purpose', 'portal_contact_add', true);
  IF p_ws IS NULL OR p_email IS NULL OR char_length(p_email) NOT BETWEEN 3 AND 320 OR p_locale IS NULL
     OR char_length(p_locale) NOT BETWEEN 2 AND 35 OR char_length(p_name) > 200 THEN
    RAISE EXCEPTION 'portal: invalid contact' USING ERRCODE = '22023';
  END IF;
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL OR NOT (p_ws = ANY (app.ws_ids()))
     OR NOT app.has_permission(p_ws, caller, 'portal.manage') THEN
    RAISE EXCEPTION 'portal: refused' USING ERRCODE = '42501';
  END IF;
  IF (SELECT count(*) FROM app.portal_contacts AS c WHERE c.workspace_id = p_ws) >= 500 THEN
    RAISE EXCEPTION 'portal: contact_cap' USING ERRCODE = '53400';
  END IF;
  BEGIN
    INSERT INTO app.portal_contacts (id, workspace_id, email, display_name, locale)
      VALUES (made, p_ws, p_email, p_name, p_locale);
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'portal: contact_exists' USING ERRCODE = 'SH409';
  END;
  PERFORM app.audit_insert('portal.contact_added', 'portal_contact', made::text, NULL, NULL,
    jsonb_build_object('locale', p_locale));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN made;
END
$function$;

CREATE OR REPLACE FUNCTION app.issue_portal_grant(p_ws uuid, p_contact uuid, p_scope text, p_items jsonb, p_token_hash bytea, p_expires timestamp with time zone)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'app', 'pg_temp'
AS $function$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  stamp constant timestamptz := clock_timestamp();
  made uuid;
BEGIN
  PERFORM set_config('app.job_purpose', 'portal_grant_admin', true);
  IF p_ws IS NULL OR p_contact IS NULL OR p_scope IS NULL OR p_token_hash IS NULL OR p_expires IS NULL THEN
    RAISE EXCEPTION 'portal: invalid grant' USING ERRCODE = '22023';
  END IF;
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL OR NOT (p_ws = ANY (app.ws_ids()))
     OR NOT app.has_permission(p_ws, caller, 'portal.manage') THEN
    RAISE EXCEPTION 'portal: refused' USING ERRCODE = '42501';
  END IF;
  IF p_scope NOT IN ('items', 'workspace_review_scope') OR p_expires <= stamp
     OR p_expires > stamp + interval '90 days'
     OR (p_scope = 'items' AND (jsonb_typeof(p_items) IS DISTINCT FROM 'array'
       OR jsonb_array_length(p_items) NOT BETWEEN 1 AND 100))
     OR (p_scope <> 'items' AND p_items IS NOT NULL) THEN
    RAISE EXCEPTION 'portal: invalid grant' USING ERRCODE = '22023';
  END IF;
  IF p_scope = 'items' AND EXISTS (SELECT 1 FROM jsonb_array_elements(p_items) AS e
      WHERE jsonb_typeof(e) IS DISTINCT FROM 'object'
        OR NOT coalesce(e ->> 'post_id' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$', false)
        OR NOT coalesce(e ->> 'version_id' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$', false))
  THEN
    RAISE EXCEPTION 'portal: invalid grant' USING ERRCODE = '22023';
  END IF;
  made := app.portal_swap_grant(p_ws, p_contact, p_scope, p_items, p_token_hash, p_expires, caller, NULL);
  IF made IS NULL THEN
    RAISE EXCEPTION 'portal: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM app.audit_insert('portal.grant_issued', 'portal_grant', made::text, NULL, NULL,
    jsonb_build_object('portal_contact_id', p_contact, 'scope', p_scope, 'expires_at', p_expires));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN made;
END
$function$;

CREATE OR REPLACE FUNCTION app.revoke_portal_grant(p_ws uuid, p_grant uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'app', 'pg_temp'
AS $function$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  stamp constant timestamptz := clock_timestamp();
  held record;
  ended timestamptz;
BEGIN
  PERFORM set_config('app.job_purpose', 'portal_grant_admin', true);
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL OR NOT (p_ws = ANY (app.ws_ids()))
     OR NOT app.has_permission(p_ws, caller, 'portal.manage') THEN
    RAISE EXCEPTION 'portal: refused' USING ERRCODE = '42501';
  END IF;
  SELECT g.scope, g.portal_contact_id INTO held FROM app.portal_grants AS g
    WHERE g.workspace_id = p_ws AND g.id = p_grant;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'portal: refused' USING ERRCODE = '42501';
  END IF;
  IF held.scope = 'workspace_review_scope' THEN
    PERFORM 1 FROM app.approval_policies AS x WHERE x.workspace_id = p_ws AND x.active FOR UPDATE;
  END IF;
  PERFORM 1 FROM app.portal_contacts AS c WHERE c.workspace_id = p_ws AND c.id = held.portal_contact_id FOR UPDATE;
  SELECT g.revoked_at INTO ended FROM app.portal_grants AS g WHERE g.workspace_id = p_ws AND g.id = p_grant FOR UPDATE;
  IF ended IS NULL THEN
    UPDATE app.portal_grants AS g SET revoked_at = stamp WHERE g.workspace_id = p_ws AND g.id = p_grant;
    UPDATE app.client_review_items AS i SET revoked_at = stamp
      WHERE i.workspace_id = p_ws AND i.grant_id = p_grant AND i.revoked_at IS NULL;
    PERFORM app.audit_insert('portal.grant_revoked', 'portal_grant', p_grant::text, NULL, NULL,
      jsonb_build_object('portal_contact_id', held.portal_contact_id, 'scope', held.scope));
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$function$;

CREATE OR REPLACE FUNCTION app.create_share_link(p_ws uuid, p_kind text, p_post uuid, p_expires timestamp with time zone, p_token_hash bytea, p_provider text DEFAULT NULL::text, p_host text DEFAULT NULL::text, p_expected text DEFAULT NULL::text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'app', 'pg_temp'
AS $function$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  made constant uuid := uuidv7();
  stamp constant timestamptz := clock_timestamp();
  pinned uuid;
  violated text;
BEGIN
  PERFORM set_config('app.job_purpose', 'share_admin', true);
  IF p_ws IS NULL OR p_kind IS NULL OR p_expires IS NULL OR p_token_hash IS NULL
     OR octet_length(p_token_hash) <> 32 OR p_kind NOT IN ('calendar', 'preview', 'connect')
     OR (p_kind = 'preview') <> (p_post IS NOT NULL) OR (p_kind = 'connect') <> (p_provider IS NOT NULL)
     OR (p_kind <> 'connect' AND (p_host IS NOT NULL OR p_expected IS NOT NULL))
     OR p_expires <= stamp OR p_expires > stamp + interval '90 days' THEN
    RAISE EXCEPTION 'share: invalid link' USING ERRCODE = '22023';
  END IF;
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL OR NOT (p_ws = ANY (app.ws_ids()))
     OR NOT app.has_permission(p_ws, caller, 'share.manage') THEN
    RAISE EXCEPTION 'share: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM app.workspaces AS w WHERE w.id = p_ws AND w.archived_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'share: refused' USING ERRCODE = '42501';
  END IF;
  IF p_kind = 'preview' THEN
    SELECT p.current_version_id INTO pinned
      FROM app.posts AS p WHERE p.workspace_id = p_ws AND p.id = p_post AND p.deleted_at IS NULL;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'share: refused' USING ERRCODE = '42501';
    ELSIF pinned IS NULL THEN
      RAISE EXCEPTION 'share: invalid link' USING ERRCODE = '22023';
    END IF;
  END IF;
  IF (SELECT count(*) FROM app.share_links AS l
      WHERE l.workspace_id = p_ws AND l.revoked_at IS NULL AND l.expires_at > stamp) >= 200 THEN
    RAISE EXCEPTION 'share: too many links' USING ERRCODE = '53400';
  END IF;
  BEGIN
    INSERT INTO app.share_links (id, workspace_id, kind, token_hash, expires_at, created_by)
      VALUES (made, p_ws, p_kind, p_token_hash, p_expires, caller);
  EXCEPTION WHEN unique_violation THEN
    GET STACKED DIAGNOSTICS violated = CONSTRAINT_NAME;
    IF violated IS DISTINCT FROM 'share_links_token_key' THEN
      RAISE;
    END IF;
    RAISE EXCEPTION 'share: token_reused' USING ERRCODE = 'SH409';
  END;
  IF p_kind = 'preview' THEN
    INSERT INTO app.share_link_items (workspace_id, link_id, post_id, version_id) VALUES (p_ws, made, p_post, pinned);
  ELSIF p_kind = 'connect' THEN
    INSERT INTO app.share_link_connect (workspace_id, link_id, provider_id, instance_host, expected_account)
      VALUES (p_ws, made, p_provider, p_host, p_expected);
  END IF;
  PERFORM app.audit_insert('share.created', 'share_link', made::text, NULL, NULL,
    jsonb_build_object('kind', p_kind, 'expires_at', p_expires));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN made;
END
$function$;

CREATE OR REPLACE FUNCTION app.revoke_share_link(p_ws uuid, p_link uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'app', 'pg_temp'
AS $function$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  ended timestamptz;
  found_kind text;
BEGIN
  PERFORM set_config('app.job_purpose', 'share_admin', true);
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL OR p_ws IS NULL OR p_link IS NULL
     OR NOT (p_ws = ANY (app.ws_ids())) OR NOT app.has_permission(p_ws, caller, 'share.manage') THEN
    RAISE EXCEPTION 'share: refused' USING ERRCODE = '42501';
  END IF;
  SELECT l.revoked_at, l.kind INTO ended, found_kind FROM app.share_links AS l
    WHERE l.workspace_id = p_ws AND l.id = p_link FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'share: refused' USING ERRCODE = '42501';
  END IF;
  IF ended IS NULL THEN
    UPDATE app.share_links AS l SET revoked_at = clock_timestamp() WHERE l.workspace_id = p_ws AND l.id = p_link;
    PERFORM app.audit_insert('share.revoked', 'share_link', p_link::text, NULL, NULL,
      jsonb_build_object('kind', found_kind));
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$function$;

CREATE OR REPLACE FUNCTION app.share_lock_link(p_ws uuid, p_kind text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'app', 'pg_temp'
AS $function$
DECLARE
  mine constant uuid := app.portal_grant_id();
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'portal' OR app.portal_link_kind() IS DISTINCT FROM p_kind
     OR mine IS NULL OR p_ws IS NULL OR NOT (p_ws = ANY (app.ws_ids())) THEN
    RAISE EXCEPTION 'share: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM app.share_links AS l JOIN app.workspaces AS w ON w.id = l.workspace_id AND w.archived_at IS NULL
    WHERE l.workspace_id = p_ws AND l.id = mine AND l.kind = p_kind AND l.revoked_at IS NULL
      AND l.expires_at > clock_timestamp()
      AND (p_kind <> 'connect' OR app.has_permission(p_ws, l.created_by, 'share.manage')) FOR SHARE OF l;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'share: refused' USING ERRCODE = '42501';
  END IF;
END
$function$;

CREATE OR REPLACE FUNCTION app.comment_create(p_ws uuid, p_post uuid, p_version uuid, p_anchor jsonb, p_visibility text, p_body text, p_suggestion jsonb)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'app', 'pg_temp'
AS $function$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  made constant uuid := uuidv7();
BEGIN
  PERFORM set_config('app.job_purpose', 'comment_create', true);
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL OR NOT (p_ws = ANY (app.ws_ids()))
     OR app.tenancy_rank(p_ws, caller) < 1 THEN
    RAISE EXCEPTION 'comment: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM app.posts AS p WHERE p.workspace_id = p_ws AND p.id = p_post AND p.deleted_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'comment: refused' USING ERRCODE = '42501';
  END IF;
  INSERT INTO app.content_comments (id, workspace_id, post_id, version_id, anchor, visibility, author_kind, author_id,
    body, suggestion)
    VALUES (made, p_ws, p_post, p_version, p_anchor, p_visibility, 'member', caller, p_body, p_suggestion);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN made;
END
$function$;

CREATE OR REPLACE FUNCTION app.comment_set_visibility(p_ws uuid, p_comment uuid, p_visibility text, p_request_id text, p_ip bytea)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'app', 'pg_temp'
AS $function$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  stored record;
BEGIN
  PERFORM set_config('app.job_purpose', 'comment_visibility', true);
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL OR NOT (p_ws = ANY (app.ws_ids()))
     OR app.tenancy_rank(p_ws, caller) < 1 THEN
    RAISE EXCEPTION 'comment: refused' USING ERRCODE = '42501';
  END IF;
  IF p_visibility IS NULL THEN
    RAISE EXCEPTION 'comment: visibility required' USING ERRCODE = '22023';
  END IF;
  SELECT c.* INTO stored FROM app.content_comments AS c WHERE c.workspace_id = p_ws AND c.id = p_comment FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'comment: refused' USING ERRCODE = '42501';
  ELSIF NOT (stored.author_kind = 'member' AND stored.author_id = caller)
     AND NOT app.has_permission(p_ws, caller, 'settings.manage') THEN
    RAISE EXCEPTION 'comment: not_author' USING ERRCODE = 'SH403';
  END IF;
  IF stored.visibility <> p_visibility THEN
    UPDATE app.content_comments AS c SET visibility = p_visibility WHERE c.workspace_id = p_ws AND c.id = p_comment;
    PERFORM app.audit_insert('comment.visibility_changed', 'comment', p_comment::text, p_request_id, p_ip,
      jsonb_build_object('post_id', stored.post_id, 'comment_id', p_comment, 'from', stored.visibility,
        'to', p_visibility));
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$function$;

CREATE OR REPLACE FUNCTION app.comment_resolve(p_ws uuid, p_comment uuid, p_resolved boolean)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'app', 'pg_temp'
AS $function$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
BEGIN
  PERFORM set_config('app.job_purpose', 'comment_resolve', true);
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL OR NOT (p_ws = ANY (app.ws_ids()))
     OR app.tenancy_rank(p_ws, caller) < 1 THEN
    RAISE EXCEPTION 'comment: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM app.content_comments AS c WHERE c.workspace_id = p_ws AND c.id = p_comment FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'comment: refused' USING ERRCODE = '42501';
  END IF;
  UPDATE app.content_comments AS c
    SET resolved_at = CASE WHEN p_resolved THEN coalesce(c.resolved_at, clock_timestamp()) END
    WHERE c.workspace_id = p_ws AND c.id = p_comment;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$function$;

CREATE OR REPLACE FUNCTION app.approval_unschedule_hold(p_ws uuid, p_locked uuid[])
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'app', 'pg_temp'
AS $function$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  may constant boolean := app.has_permission(p_ws, caller, 'publish.resolve');
  r record;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  FOR r IN
    SELECT x.id, x.post_id, x.requested_by, x.state FROM app.approval_requests AS x
      WHERE x.workspace_id = p_ws AND x.id = ANY (p_locked) AND x.state IN ('open', 'changes_requested')
      ORDER BY x.id
  LOOP
    IF NOT may AND caller IS DISTINCT FROM r.requested_by THEN
      RAISE EXCEPTION 'approval: not_requester' USING ERRCODE = 'SH403';
    END IF;
    IF r.state = 'changes_requested' THEN
      UPDATE app.approval_requests AS x SET state = 'withdrawn', closed_reason = 'unscheduled',
          updated_at = clock_timestamp() WHERE x.workspace_id = p_ws AND x.id = r.id;
      INSERT INTO app.outbox (workspace_id, type, payload)
        VALUES (p_ws, 'approval.withdrawn',
          jsonb_build_object('request_id', r.id, 'post_id', r.post_id, 'reason', 'unscheduled', 'actor_id', caller));
    END IF;
  END LOOP;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$function$;

CREATE OR REPLACE FUNCTION app.withdraw_approval_request(p_ws uuid, p_request uuid, p_request_id text, p_ip bytea)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'app', 'pg_temp'
AS $function$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  req record;
BEGIN
  PERFORM set_config('app.job_purpose', 'approval_core', true);
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL OR NOT (p_ws = ANY (app.ws_ids())) THEN
    RAISE EXCEPTION 'approval: refused' USING ERRCODE = '42501';
  END IF;
  SELECT x.* INTO req FROM app.approval_requests AS x WHERE x.workspace_id = p_ws AND x.id = p_request FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'approval: refused' USING ERRCODE = '42501';
  ELSIF caller IS DISTINCT FROM req.requested_by AND NOT app.has_permission(p_ws, caller, 'publish.resolve') THEN
    RAISE EXCEPTION 'approval: not_requester' USING ERRCODE = 'SH403';
  ELSIF req.state NOT IN ('open', 'changes_requested') THEN
    RAISE EXCEPTION 'approval: request_not_open' USING ERRCODE = 'SH409';
  END IF;
  UPDATE app.approval_requests AS x SET state = 'withdrawn', closed_reason = 'withdrawn', updated_at = clock_timestamp()
    WHERE x.workspace_id = p_ws AND x.id = p_request;
  INSERT INTO app.outbox (workspace_id, type, payload)
    VALUES (p_ws, 'approval.withdrawn',
      jsonb_build_object('request_id', p_request, 'post_id', req.post_id, 'reason', 'withdrawn',
        'actor_id', caller));
  PERFORM app.audit_insert('approval.withdrawn', 'approval_request', p_request::text, p_request_id, p_ip,
    jsonb_build_object('post_id', req.post_id));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$function$;

CREATE OR REPLACE FUNCTION app.operation_cancel(workspace_id uuid, operation_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'app', 'pg_temp'
AS $function$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  seen record;
BEGIN
  PERFORM set_config('app.job_purpose', 'operation_cancel', true);
  PERFORM app.media_caller(operation_cancel.workspace_id, 3, false);
  PERFORM app.ledger_prelock(operation_cancel.workspace_id, operation_cancel.operation_id);
  SELECT o.state, o.effect, p.author_kind, p.author_id INTO seen FROM app.operations AS o
    JOIN app.post_variants AS v ON v.workspace_id = o.workspace_id AND v.id = o.variant_id
    JOIN app.posts AS p ON p.workspace_id = v.workspace_id AND p.id = v.post_id
    WHERE o.workspace_id = operation_cancel.workspace_id AND o.id = operation_cancel.operation_id;
  IF NOT FOUND OR (NOT app.has_permission(operation_cancel.workspace_id, app.principal_id(), 'publish.resolve')
      AND NOT (seen.author_kind = 'user' AND seen.author_id = app.principal_id())) THEN
    RAISE EXCEPTION 'operation_cancel: refused' USING ERRCODE = '42501';
  END IF;
  IF seen.effect <> 'none' OR seen.state NOT IN ('pending', 'claimed', 'processing', 'retry_wait', 'paused',
      'blocked_reconnect') THEN
    RAISE EXCEPTION 'operation_cancel: the operation cannot be cancelled' USING ERRCODE = 'SH409';
  END IF;
  UPDATE app.operations AS o SET state = 'cancelled', last_actor = 'U', reason_code = NULL, blocked_since = NULL,
      lease_owner = NULL, lease_expires_at = NULL, heartbeat_at = NULL, processing_deadline = NULL, poll_deadline = NULL
    WHERE o.workspace_id = operation_cancel.workspace_id AND o.id = operation_cancel.operation_id
      AND o.state = seen.state AND o.effect = 'none';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'operation_cancel: the operation changed, try again' USING ERRCODE = 'SH409';
  END IF;
  INSERT INTO app.outbox (workspace_id, type, payload)
    VALUES (operation_cancel.workspace_id, 'operation.cancelled',
      jsonb_build_object('operation_id', operation_cancel.operation_id, 'from', seen.state, 'to', 'cancelled'));
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$function$;

CREATE OR REPLACE FUNCTION app.resolve_operation_core(p_ws uuid, p_op uuid, p_kind text, p_args jsonb DEFAULT '{}'::jsonb)
 RETURNS TABLE(new_operation_id uuid)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'app', 'pg_temp'
AS $function$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  who constant uuid := app.principal_id();
  seen record;
  st text;
  eff text;
  ch text;
  into_state text;
  tol interval;
  org uuid;
  made uuid;
  absent_ok boolean;
  ack text := nullif(btrim(p_args ->> 'ack_text'), '');
  stepped constant boolean := p_kind IN ('attest_published', 'attest_not_executed', 'supersede', 'confirm_removed');
  sends constant boolean := p_kind IN ('attest_not_executed', 'publish_late', 'supersede');
BEGIN
  PERFORM set_config('app.job_purpose', 'resolve_operation', true);
  PERFORM app.media_caller(p_ws, 3, false);
  IF p_kind IS NULL OR p_kind NOT IN ('attest_published', 'attest_not_executed', 'supersede', 'confirm_removed',
        'publish_late', 'reschedule', 'drop', 'dismiss')
     OR jsonb_typeof(p_args) IS DISTINCT FROM 'object'
     OR EXISTS (SELECT 1 FROM jsonb_object_keys(p_args) AS k
       WHERE k <> ALL (ARRAY['ack_text', 'note', 'permalink', 'absence_evidence_id', 'local_due', 'due_tz', 'due_at',
         'due_disambiguation']))
     OR (p_kind IN ('attest_not_executed', 'supersede') AND ack IS NULL)
     OR (jsonb_exists(p_args, 'permalink')
       AND NOT coalesce((p_args ->> 'permalink') ~ '^https?://' AND char_length(p_args ->> 'permalink') <= 2048, false))
     OR (p_kind = 'reschedule'
       AND NOT (jsonb_typeof(p_args -> 'local_due') = 'string' AND jsonb_typeof(p_args -> 'due_tz') = 'string'
         AND jsonb_typeof(p_args -> 'due_at') = 'string'))
     OR (p_kind <> 'reschedule'
       AND (jsonb_exists(p_args, 'local_due') OR jsonb_exists(p_args, 'due_tz') OR jsonb_exists(p_args, 'due_at')
         OR jsonb_exists(p_args, 'due_disambiguation'))) THEN
    RAISE EXCEPTION 'resolve_operation: the kind or its arguments are not valid' USING ERRCODE = '22023';
  END IF;
  PERFORM app.ledger_prelock(p_ws, p_op);
  SELECT o.created_at, o.kind, o.channel_id, o.variant_id, o.provider_id, o.part_index, o.lease_seconds, o.frozen_version_id,
      o.frozen_snapshot_hash, p.id AS post_id, p.author_kind, p.author_id INTO seen
    FROM app.operations AS o
    JOIN app.post_variants AS v ON v.workspace_id = o.workspace_id AND v.id = o.variant_id
    JOIN app.posts AS p ON p.workspace_id = v.workspace_id AND p.id = v.post_id
    WHERE o.workspace_id = p_ws AND o.id = p_op;
  IF NOT FOUND OR (NOT app.has_permission(p_ws, who, 'publish.resolve') AND NOT (seen.author_kind = 'user' AND seen.author_id = who)) THEN
    RAISE EXCEPTION 'resolve_operation: refused' USING ERRCODE = '42501';
  END IF;
  IF (p_kind = 'reschedule' AND (seen.kind <> 'publish' OR seen.part_index <> 0))
     OR (p_kind IN ('attest_published', 'attest_not_executed', 'supersede') AND seen.kind = 'delete') THEN
    RAISE EXCEPTION 'resolve_operation: % is not allowed for this operation', p_kind USING ERRCODE = 'SH409';
  END IF;
  absent_ok := jsonb_exists(p_args, 'absence_evidence_id') AND EXISTS (SELECT 1 FROM app.operation_evidence AS e
    WHERE e.workspace_id = p_ws AND e.operation_id = p_op AND e.id = (p_args ->> 'absence_evidence_id')::uuid
      AND e.kind = 'absent' AND e.observed_at > coalesce((SELECT a.started_at FROM app.operation_attempts AS a
        WHERE a.workspace_id = p_ws AND a.operation_id = p_op ORDER BY a.attempt_no DESC LIMIT 1), '-infinity'));
  IF p_kind = 'reschedule' THEN
    PERFORM app.release_queue_slot(p_ws, seen.post_id, ARRAY[seen.variant_id], true);
    PERFORM app.approval_lock_grants(p_ws, seen.post_id);
  END IF;
  IF p_kind <> 'reschedule' THEN
    IF sends THEN
      SELECT c.connection_state INTO ch FROM app.channels AS c WHERE c.workspace_id = p_ws AND c.id = seen.channel_id FOR SHARE;
      IF ch IS DISTINCT FROM 'connected' THEN
        RAISE EXCEPTION 'resolve_operation: the channel is not connected, reconnect it first' USING ERRCODE = 'SH409';
      END IF;
    END IF;
    SELECT o.state, o.effect INTO st, eff FROM app.operations AS o
      WHERE o.workspace_id = p_ws AND o.id = p_op FOR NO KEY UPDATE;
    into_state := CASE p_kind
      WHEN 'attest_published' THEN CASE WHEN st IN ('needs_human', 'unverified') THEN 'published' END
      WHEN 'attest_not_executed' THEN CASE WHEN st = 'needs_human' THEN 'retry_wait' END
      WHEN 'publish_late' THEN CASE WHEN eff = 'none' AND st = 'needs_human' THEN 'retry_wait'
        WHEN eff = 'none' AND st = 'missed' THEN 'missed' END
      WHEN 'drop' THEN CASE WHEN (eff = 'none' OR absent_ok) AND st = 'needs_human' THEN 'cancelled' END
      WHEN 'dismiss' THEN CASE WHEN st = 'needs_human' THEN 'unverified' END
      WHEN 'supersede' THEN CASE WHEN st IN ('needs_human', 'unverified') THEN 'superseded_after_unknown_outcome' END
      WHEN 'confirm_removed' THEN CASE WHEN st = 'needs_human' AND seen.kind = 'delete' THEN 'published' END END;
    IF into_state IS NULL THEN
      RAISE EXCEPTION 'resolve_operation: % is not allowed from this state', p_kind USING ERRCODE = 'SH409';
    END IF;
    SELECT w.lateness_tolerance, w.organization_id INTO tol, org FROM app.workspaces AS w WHERE w.id = p_ws;
    IF p_kind = 'supersede' OR (p_kind = 'publish_late' AND st = 'missed') THEN
      PERFORM app.operation_media_lock(p_ws, seen.frozen_version_id, p_op);
    END IF;
    IF p_kind IN ('attest_published', 'attest_not_executed', 'confirm_removed') THEN
      INSERT INTO app.operation_evidence (workspace_id, operation_id, part_index, kind, level, outcome_kind, permalink, source)
        VALUES (p_ws, p_op, seen.part_index, CASE p_kind WHEN 'confirm_removed' THEN 'removed' ELSE 'human_confirmed' END,
          'human', CASE WHEN p_kind = 'attest_published' THEN 'post' END, p_args ->> 'permalink', 'resolver');
    END IF;
    IF into_state <> st THEN
      UPDATE app.operations AS o SET state = into_state, last_actor = 'U', reason_code = NULL, blocked_since = NULL,
          lease_owner = NULL, lease_expires_at = NULL, heartbeat_at = NULL, processing_deadline = NULL, poll_deadline = NULL,
          effect = CASE WHEN p_kind IN ('attest_not_executed', 'drop') THEN 'none' ELSE o.effect END,
          queue = CASE WHEN into_state = 'retry_wait' THEN 'publish.' || o.provider_id ELSE o.queue END,
          next_attempt_at = CASE WHEN into_state = 'retry_wait' THEN clock_timestamp() ELSE o.next_attempt_at END,
          lateness_deadline = CASE WHEN p_kind = 'publish_late' THEN clock_timestamp() + tol ELSE o.lateness_deadline END
        WHERE o.workspace_id = p_ws AND o.id = p_op AND o.state = st;
      INSERT INTO app.outbox (workspace_id, type, payload)
        VALUES (p_ws, 'operation.' || into_state, jsonb_build_object('operation_id', p_op, 'from', st, 'to', into_state));
    END IF;
    INSERT INTO app.operation_resolutions (workspace_id, operation_id, kind, actor, ack_text, step_up_at, absence_evidence_id,
        note)
      VALUES (p_ws, p_op, p_kind, who, ack, CASE WHEN stepped THEN clock_timestamp() END,
        (p_args ->> 'absence_evidence_id')::uuid, p_args ->> 'note');
    IF p_kind = 'supersede' OR (p_kind = 'publish_late' AND st = 'missed') THEN
      made := app.operation_insert(p_ws, jsonb_strip_nulls(jsonb_build_object(
        'variant_id', seen.variant_id, 'channel_id', seen.channel_id, 'provider_id', seen.provider_id,
        'queue', 'publish.' || seen.provider_id, 'kind', seen.kind, 'part_index', seen.part_index, 'state', 'pending',
        'due_at', clock_timestamp(), 'lateness_deadline', clock_timestamp() + tol, 'next_attempt_at', clock_timestamp(),
        'idempotency_marker', 'resolve-' || uuidv7()::text, 'requested_by', who, 'lease_seconds', seen.lease_seconds,
        'supersedes_operation_id', p_op, 'frozen_version_id', seen.frozen_version_id,
        'frozen_snapshot_hash', encode(seen.frozen_snapshot_hash, 'hex'))), 'U');
      PERFORM app.operation_media_pin(p_ws, made, seen.frozen_version_id);
      INSERT INTO app.usage_reservations (workspace_id, organization_id, operation_id, key, amount)
        VALUES (p_ws, org, made, 'posts_per_month', 1);
      IF p_kind = 'supersede' THEN
        UPDATE app.operations AS o SET superseded_by_operation_id = made WHERE o.workspace_id = p_ws AND o.id = p_op;
      END IF;
      INSERT INTO app.outbox (workspace_id, type, payload)
        VALUES (p_ws, 'operation.admitted', jsonb_build_object('operation_id', made, 'state', 'pending'));
      PERFORM app.ledger_rollup(p_ws, seen.variant_id, 'pending');
    ELSIF p_kind = 'confirm_removed' AND seen.part_index = 0 THEN
      UPDATE app.post_variants AS v SET presence = 'removal_reported', updated_at = clock_timestamp()
        WHERE v.workspace_id = p_ws AND v.id = seen.variant_id;
    END IF;
  ELSE
    PERFORM app.reschedule_target(p_ws, seen.variant_id, jsonb_strip_nulls(jsonb_build_object(
      'local_due', p_args -> 'local_due', 'due_tz', p_args -> 'due_tz', 'due_at', p_args -> 'due_at',
      'due_disambiguation', p_args -> 'due_disambiguation', 'operation_id', p_op)), absent_ok);
    INSERT INTO app.operation_resolutions (workspace_id, operation_id, kind, actor, ack_text, step_up_at,
        absence_evidence_id, note)
      VALUES (p_ws, p_op, p_kind, who, ack, NULL, (p_args ->> 'absence_evidence_id')::uuid, p_args ->> 'note');
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  new_operation_id := made;
  RETURN NEXT;
END
$function$;

CREATE OR REPLACE FUNCTION app.reschedule_target(p_ws uuid, p_variant uuid, p_args jsonb, p_absence_ok boolean)
 RETURNS void
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  who constant uuid := app.principal_id();
  pid uuid;
  post_state text;
  by_kind text;
  by_id uuid;
  vstate text;
  vdue timestamptz;
  root record;
  cancels boolean := false;
  shown text;
BEGIN
  IF jsonb_typeof(p_args) IS DISTINCT FROM 'object'
     OR EXISTS (SELECT 1 FROM jsonb_object_keys(p_args) AS k WHERE k <> ALL (ARRAY['variant_id', 'local_due', 'due_tz',
       'due_at', 'expected_due_at', 'due_disambiguation', 'operation_id', 'post_id']))
     OR NOT (jsonb_typeof(p_args -> 'local_due') = 'string' AND jsonb_typeof(p_args -> 'due_tz') = 'string'
       AND jsonb_typeof(p_args -> 'due_at') = 'string')
     OR (jsonb_exists(p_args, 'variant_id') AND p_args ->> 'variant_id' IS DISTINCT FROM p_variant::text)
     OR coalesce(p_args ->> 'due_disambiguation' NOT IN ('earlier', 'later'), false) THEN
    RAISE EXCEPTION 'post: refused' USING ERRCODE = '22023';
  END IF;
  SELECT v.post_id INTO pid FROM app.post_variants AS v WHERE v.workspace_id = p_ws AND v.id = p_variant;
  IF NOT FOUND OR (jsonb_exists(p_args, 'post_id') AND p_args ->> 'post_id' IS DISTINCT FROM pid::text) THEN
    RAISE EXCEPTION 'post: refused' USING ERRCODE = '42501';
  END IF;
  SELECT p.status, p.author_kind, p.author_id INTO post_state, by_kind, by_id FROM app.posts AS p
    WHERE p.workspace_id = p_ws AND p.id = pid AND p.deleted_at IS NULL FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'post: refused' USING ERRCODE = '42501';
  END IF;
  SELECT v.schedule_state, v.due_at INTO vstate, vdue FROM app.post_variants AS v
    WHERE v.workspace_id = p_ws AND v.id = p_variant FOR NO KEY UPDATE;
  IF post_state = 'archived' THEN
    RAISE EXCEPTION 'post: post_archived' USING ERRCODE = 'SH409';
  END IF;
  IF jsonb_exists(p_args, 'expected_due_at')
     AND date_trunc('milliseconds', vdue) IS DISTINCT FROM date_trunc('milliseconds', (p_args ->> 'expected_due_at')::timestamptz) THEN
    RAISE EXCEPTION 'post: version_changed' USING ERRCODE = 'SH409';
  END IF;
  IF vstate NOT IN ('scheduled', 'needs_approval') THEN
    SELECT o.id, o.state, o.effect INTO root FROM app.operations AS o
      WHERE o.workspace_id = p_ws AND o.variant_id = p_variant AND o.kind = 'publish' AND o.part_index = 0
      ORDER BY o.created_at DESC, o.id DESC LIMIT 1;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'post: post_not_scheduled' USING ERRCODE = 'SH409';
    END IF;
    IF NOT app.has_permission(p_ws, who, 'publish.resolve') AND NOT (by_kind = 'user' AND by_id = who) THEN
      RAISE EXCEPTION 'post: refused' USING ERRCODE = '42501';
    END IF;
    IF jsonb_exists(p_args, 'operation_id') AND p_args ->> 'operation_id' IS DISTINCT FROM root.id::text THEN
      RAISE EXCEPTION 'post: version_changed' USING ERRCODE = 'SH409';
    END IF;
    IF root.state = 'published' THEN
      RAISE EXCEPTION 'post: use_edit' USING ERRCODE = 'SH409';
    ELSIF root.state IN ('unknown_external_state', 'unverified', 'superseded_after_unknown_outcome') THEN
      RAISE EXCEPTION 'post: post_unknown_state' USING ERRCODE = 'SH409';
    ELSIF root.state IN ('failed', 'cancelled') THEN
      RAISE EXCEPTION 'post: post_not_scheduled' USING ERRCODE = 'SH409';
    ELSIF root.state NOT IN ('pending', 'retry_wait', 'paused', 'blocked_reconnect', 'needs_human', 'missed')
        OR (root.effect <> 'none' AND NOT (root.state = 'needs_human' AND p_absence_ok)) THEN
      RAISE EXCEPTION 'post: post_in_flight' USING ERRCODE = 'SH409';
    END IF;
    cancels := root.state <> 'missed';
  ELSIF jsonb_exists(p_args, 'operation_id') THEN
    RAISE EXCEPTION 'post: version_changed' USING ERRCODE = 'SH409';
  END IF;
  IF (p_args ->> 'due_at')::timestamptz <= clock_timestamp() THEN
    RAISE EXCEPTION 'post: in_the_past' USING ERRCODE = 'SH422';
  END IF;
  PERFORM app.release_queue_slot(p_ws, pid, ARRAY[p_variant], true);
  PERFORM app.approval_revoke_live(p_ws, ARRAY[p_variant], NULL, 'schedule_changed');
  IF cancels THEN
    UPDATE app.operations AS o SET state = 'cancelled', last_actor = 'U', reason_code = NULL, blocked_since = NULL,
        lease_owner = NULL, lease_expires_at = NULL, heartbeat_at = NULL, processing_deadline = NULL, poll_deadline = NULL,
        effect = 'none'
      WHERE o.workspace_id = p_ws AND o.id = root.id AND o.state = root.state AND o.effect = root.effect;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'post: version_changed' USING ERRCODE = 'SH409';
    END IF;
    INSERT INTO app.outbox (workspace_id, type, payload)
      VALUES (p_ws, 'operation.cancelled', jsonb_build_object('operation_id', root.id, 'from', root.state, 'to', 'cancelled'));
  END IF;
  UPDATE app.post_variants AS v SET schedule_state = 'scheduled', local_due = (p_args ->> 'local_due')::timestamp,
      due_tz = p_args ->> 'due_tz', due_at = (p_args ->> 'due_at')::timestamptz,
      due_disambiguation = p_args ->> 'due_disambiguation', publish_now = false, admit_skip_until = NULL,
      updated_at = clock_timestamp()
    WHERE v.workspace_id = p_ws AND v.id = p_variant;
  shown := CASE WHEN EXISTS (SELECT 1 FROM app.post_variants AS s
    WHERE s.workspace_id = p_ws AND s.post_id = pid AND s.schedule_state = 'held') THEN 'needs_attention'
    ELSE 'scheduled' END;
  UPDATE app.posts AS p SET status = shown, updated_at = clock_timestamp()
    WHERE p.workspace_id = p_ws AND p.id = pid AND p.status <> 'archived' AND p.status IS DISTINCT FROM shown;
  INSERT INTO app.outbox (workspace_id, type, payload)
    VALUES (p_ws, 'post.rescheduled', jsonb_build_object('variant_id', p_variant));
END
$function$;

CREATE OR REPLACE FUNCTION app.notice_recipients(workspace_id uuid, kind text, subject_id uuid)
 RETURNS TABLE(user_id uuid, email text, locale text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'app', 'pg_temp'
AS $function$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  post uuid;
  channel_known boolean := false;
  feed_creator uuid;
  creator_member boolean := false;
BEGIN
  PERFORM app.ledger_caller();
  PERFORM set_config('app.job_purpose', 'notice_recipients', true);
  IF notice_recipients.kind IS NULL OR notice_recipients.kind NOT IN ('token_expiry', 'reconnect_deadline',
      'needs_human', 'unverified', 'held_media', 'drafts_day_30', 'feed_failing') THEN
    RAISE EXCEPTION 'notice_recipients: the kind is not known' USING ERRCODE = '22023';
  END IF;
  IF notice_recipients.kind IN ('token_expiry', 'reconnect_deadline') THEN
    SELECT true INTO channel_known FROM app.channel_credentials AS k
      WHERE k.workspace_id = notice_recipients.workspace_id AND k.id = notice_recipients.subject_id;
  ELSIF notice_recipients.kind IN ('needs_human', 'unverified') THEN
    SELECT v.post_id INTO post FROM app.operations AS o
      JOIN app.post_variants AS v ON v.workspace_id = o.workspace_id AND v.id = o.variant_id
      WHERE o.workspace_id = notice_recipients.workspace_id AND o.id = notice_recipients.subject_id;
  ELSIF notice_recipients.kind = 'held_media' THEN
    SELECT v.post_id INTO post FROM app.post_variants AS v
      WHERE v.workspace_id = notice_recipients.workspace_id AND v.id = notice_recipients.subject_id;
  ELSIF notice_recipients.kind = 'feed_failing' THEN
    SELECT f.created_by INTO feed_creator FROM app.rss_feeds AS f
      WHERE f.workspace_id = notice_recipients.workspace_id AND f.id = notice_recipients.subject_id;
    creator_member := feed_creator IS NOT NULL AND EXISTS (SELECT 1 FROM app.workspace_members AS m
      WHERE m.workspace_id = notice_recipients.workspace_id AND m.user_id = feed_creator AND m.status = 'active');
  ELSE
    post := notice_recipients.subject_id;
  END IF;
  RETURN QUERY
    WITH wanted AS (
      SELECT m.user_id AS who FROM app.workspace_members AS m JOIN app.roles AS r ON r.id = m.role_id
        WHERE m.workspace_id = notice_recipients.workspace_id AND m.status = 'active'
          AND (CASE WHEN notice_recipients.kind IN ('token_expiry', 'reconnect_deadline') THEN 'channels.manage'
              ELSE 'settings.manage' END) = ANY (r.permissions)
          AND (channel_known OR (post IS NOT NULL AND notice_recipients.kind IN ('needs_human', 'unverified'))
            OR (feed_creator IS NOT NULL AND NOT creator_member))
      UNION
      SELECT p.author_id FROM app.posts AS p
        WHERE p.workspace_id = notice_recipients.workspace_id AND p.id = post AND p.author_kind = 'user'
          AND notice_recipients.kind IN ('needs_human', 'unverified', 'held_media', 'drafts_day_30')
      UNION
      SELECT feed_creator WHERE creator_member)
    SELECT u.id, u.email, coalesce(pr.locale, 'en') FROM wanted AS w
      JOIN auth."user" AS u ON u.id = w.who
      JOIN app.workspace_members AS m ON m.workspace_id = notice_recipients.workspace_id AND m.user_id = u.id
        AND m.status = 'active'
      LEFT JOIN app.user_profiles AS pr ON pr.user_id = u.id
      ORDER BY u.id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$function$;

CREATE OR REPLACE FUNCTION app.notification_delivery_mark(p_id uuid, p_attempt integer, p_outcome text, p_cause text, p_retry_after integer)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'app', 'pg_temp'
AS $function$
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
          WHERE m.workspace_id = held.workspace_id AND m.status = 'active'
            AND 'settings.manage' = ANY (r.permissions);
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
$function$;

CREATE OR REPLACE FUNCTION app.channels_expiring_unrefreshable()
 RETURNS TABLE(workspace_id uuid, channel_id uuid, access_expires_at timestamp with time zone)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'app', 'pg_temp'
AS $function$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'channels_expiring_unrefreshable', true);
  IF app.principal_kind() IS DISTINCT FROM 'user' OR app.principal_id() IS NULL THEN
    RAISE EXCEPTION 'channels_expiring_unrefreshable: refused' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT k.workspace_id, k.channel_id, k.access_expires_at
      FROM app.channel_credentials AS k
      JOIN app.channels AS c ON c.workspace_id = k.workspace_id AND c.id = k.channel_id
      WHERE k.workspace_id IN (SELECT a.workspace_id FROM app.resolve_workspace_access() AS a
          WHERE 'channels.view' = ANY (a.permissions))
        AND k.workspace_id = ANY (app.ws_ids()) AND k.kind = 'channel_token' AND k.state = 'active'
        AND k.refresh_token_digest IS NULL AND c.connection_state = 'connected'
        AND k.access_expires_at > clock_timestamp() AND k.access_expires_at <= clock_timestamp() + interval '7 days'
      ORDER BY k.access_expires_at, k.channel_id
      LIMIT 501;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$function$;

RESET ROLE;
