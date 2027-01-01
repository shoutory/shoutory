-- A network may answer one Authorize twice. The second answer found the state spent and said that nothing was saved,
-- though the first had connected the channel. A member's flow now keeps the channel it connected, and the same member
-- answering that state again is told which. Only a channel of the flow's own workspace is recorded.

ALTER TABLE app.oauth_flows ADD COLUMN connected_channel_id uuid;
GRANT UPDATE(connected_channel_id) ON TABLE app.oauth_flows TO shoutory_definer;

INSERT INTO app.definer_purposes (table_name, command, purpose, check_allowed) VALUES
  ('channels', 'select', 'oauth_flow_take', false)
  ON CONFLICT ON CONSTRAINT definer_purposes_pkey DO NOTHING;

CALL app.rebuild_definer_policies('channels');

SET LOCAL check_function_bodies = false;

SET ROLE shoutory_definer;

CREATE FUNCTION app.oauth_flow_connected(p_flow uuid, p_channel uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL THEN
    RAISE EXCEPTION 'oauth_flow_connected: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'oauth_flow_take', true);
  UPDATE app.oauth_flows AS f SET connected_channel_id = p_channel
    WHERE f.id = p_flow AND f.user_id = caller AND f.consumed_at IS NOT NULL
      AND EXISTS (SELECT 1 FROM app.channels AS c WHERE c.workspace_id = f.workspace_id AND c.id = p_channel);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

REVOKE ALL ON FUNCTION app.oauth_flow_connected(p_flow uuid, p_channel uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.oauth_flow_connected(p_flow uuid, p_channel uuid) TO shoutory_app;

CREATE OR REPLACE FUNCTION app.oauth_flow_take(state_digest bytea, want_provider text, want_host text, request_id text, ip_hmac bytea) RETURNS TABLE(outcome text, flow_id uuid, workspace_id uuid, user_id uuid, channel_id uuid, instance_host text, request_uri text, format_version integer, key_id text, iv bytea, ciphertext bytea, auth_tag bytea, wrap_iv bytea, wrap_tag bytea, wrapped_dek bytea)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  hit record;
  seen record;
  kind text;
  audit_ws uuid;
  audit_flow uuid;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL THEN
    RAISE EXCEPTION 'oauth_flow_take: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'oauth_flow_take', true);
  WITH spent AS (
    UPDATE app.oauth_flows AS f SET consumed_at = clock_timestamp()
      WHERE f.state_hash = oauth_flow_take.state_digest AND f.consumed_at IS NULL AND f.share_link_id IS NULL
      RETURNING f.*),
  counted AS (SELECT count(*)::integer AS n FROM spent)
  SELECT counted.n, s.* INTO hit FROM counted LEFT JOIN spent AS s ON true LIMIT 1;
  IF hit.n = 0 THEN
    SELECT count(*)::integer AS n, count(*) FILTER (WHERE f.share_link_id IS NOT NULL)::integer AS links,
        (array_agg(f.workspace_id))[1] AS ws, (array_agg(f.id))[1] AS flow, (array_agg(f.user_id))[1] AS maker,
        (array_agg(f.connected_channel_id))[1] AS connected INTO seen
      FROM app.oauth_flows AS f WHERE f.state_hash = oauth_flow_take.state_digest;
    kind := CASE WHEN seen.n = 0 THEN 'unknown_state' WHEN seen.links = seen.n THEN 'link_flow' ELSE 'consumed' END;
    IF seen.n = 1 THEN audit_ws := seen.ws; audit_flow := seen.flow; END IF;
    -- Nothing is refused here: the member is led to what their own sign-in connected.
    IF kind = 'consumed' AND seen.n = 1 AND seen.maker = caller AND seen.connected IS NOT NULL THEN
      PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
      RETURN QUERY SELECT 'connected'::text, NULL::uuid, seen.ws, NULL::uuid, seen.connected, NULL::text, NULL::text,
        NULL::integer, NULL::text, NULL::bytea, NULL::bytea, NULL::bytea, NULL::bytea, NULL::bytea, NULL::bytea;
      RETURN;
    END IF;
  ELSIF hit.n > 1 THEN
    kind := 'ambiguous';
  ELSE
    audit_ws := hit.workspace_id;
    audit_flow := hit.id;
    kind := CASE
      WHEN hit.expires_at <= clock_timestamp() THEN 'expired'
      WHEN hit.provider_id <> oauth_flow_take.want_provider THEN 'wrong_provider'
      WHEN hit.instance_host IS DISTINCT FROM oauth_flow_take.want_host THEN 'wrong_instance_host'
      WHEN hit.user_id IS DISTINCT FROM caller THEN 'wrong_user'
      WHEN NOT app.has_permission(hit.workspace_id, caller, 'channels.manage') THEN 'not_admin'
      WHEN EXISTS (SELECT 1 FROM app.workspaces AS w WHERE w.id = hit.workspace_id AND w.archived_at IS NOT NULL)
        THEN 'workspace_archived'
      ELSE 'ok' END;
  END IF;
  IF kind = 'ok' THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN QUERY SELECT kind, hit.id, hit.workspace_id, hit.user_id, hit.channel_id, hit.instance_host,
      hit.request_uri, hit.format_version, hit.key_id, hit.iv, hit.ciphertext, hit.auth_tag, hit.wrap_iv, hit.wrap_tag,
      hit.wrapped_dek;
    RETURN;
  END IF;
  IF kind <> 'link_flow' THEN
    PERFORM app.audit_append(audit_ws, (SELECT w.organization_id FROM app.workspaces AS w WHERE w.id = audit_ws),
      'user', caller::text, 'channel.connect_refused', 'oauth_flow', coalesce(audit_flow::text, 'unknown'),
      oauth_flow_take.request_id, oauth_flow_take.ip_hmac, jsonb_build_object('outcome', kind));
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN QUERY SELECT kind, NULL::uuid, NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::integer,
    NULL::text, NULL::bytea, NULL::bytea, NULL::bytea, NULL::bytea, NULL::bytea, NULL::bytea;
END
$$;

RESET ROLE;
