-- A preview link and a client's review show the picture of each channel they show. Who may see one is decided by the
-- very function that answers the page: these two ask it first and hand the key only for a channel it named. The key
-- stays on the server.

SET LOCAL check_function_bodies = false;

SET ROLE shoutory_definer;

CREATE FUNCTION app.share_preview_picture(p_ws uuid, p_channel uuid) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  -- Refuses a link that is not live, as the page itself is refused.
  shown constant jsonb := app.share_preview(p_ws);
  kept text;
BEGIN
  IF NOT coalesce(jsonb_exists(shown -> 'channels', p_channel::text), false) THEN
    RAISE EXCEPTION 'share: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'share_session', true);
  SELECT c.picture_key INTO kept FROM app.channels AS c WHERE c.workspace_id = p_ws AND c.id = p_channel;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN kept;
END
$$;

CREATE FUNCTION app.portal_review_picture(p_ws uuid, p_request uuid, p_channel uuid) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  -- Refuses a grant that is not live and a request it does not show.
  shown constant jsonb := app.portal_review_view(p_ws, p_request);
  kept text;
BEGIN
  IF NOT coalesce(jsonb_exists(shown -> 'channels', p_channel::text), false) THEN
    RAISE EXCEPTION 'portal: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'portal_session', true);
  SELECT c.picture_key INTO kept FROM app.channels AS c WHERE c.workspace_id = p_ws AND c.id = p_channel;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN kept;
END
$$;

REVOKE ALL ON FUNCTION app.share_preview_picture(p_ws uuid, p_channel uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.share_preview_picture(p_ws uuid, p_channel uuid) TO shoutory_app;
REVOKE ALL ON FUNCTION app.portal_review_picture(p_ws uuid, p_request uuid, p_channel uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.portal_review_picture(p_ws uuid, p_request uuid, p_channel uuid) TO shoutory_app;

RESET ROLE;
