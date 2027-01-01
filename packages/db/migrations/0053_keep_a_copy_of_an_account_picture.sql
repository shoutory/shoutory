-- A network names an account's picture by an address of its own, which no page of ours may load. The server now keeps a
-- small copy with the channel and serves that. The copy lies under its workspace, so a purge takes it with the rest.

ALTER TABLE app.channels ADD COLUMN picture_key text;
ALTER TABLE app.channels ADD CONSTRAINT channels_picture_key_check
  CHECK (picture_key ~~ (('ws/'::text || (workspace_id)::text) || '/%'::text)) NOT VALID;
GRANT UPDATE(picture_key) ON TABLE app.channels TO shoutory_definer;

INSERT INTO app.definer_purposes (table_name, command, purpose, check_allowed) VALUES
  ('channels', 'select', 'channel_picture_read', false),
  ('channels', 'select', 'channel_picture_set', false),
  ('channels', 'update', 'channel_picture_set', true),
  ('workspaces', 'select', 'channel_picture_set', false),
  ('organizations', 'select', 'channel_picture_set', false)
  ON CONFLICT ON CONSTRAINT definer_purposes_pkey DO NOTHING;

CALL app.rebuild_definer_policies('channels');
CALL app.rebuild_definer_policies('workspaces');
CALL app.rebuild_definer_policies('organizations');

SET LOCAL check_function_bodies = false;

SET ROLE shoutory_definer;

-- What the server fetches a channel's picture from and holds of it, for the server's own work alone.
CREATE FUNCTION app.channel_picture_read(p_ws uuid, p_channel uuid) RETURNS TABLE(address text, picture_key text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR NOT coalesce(p_ws = ANY (app.ws_ids()), false) THEN
    RAISE EXCEPTION 'channel_picture_read: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'channel_picture_read', true);
  RETURN QUERY SELECT c.avatar, c.picture_key FROM app.channels AS c WHERE c.workspace_id = p_ws AND c.id = p_channel;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- Keeps or clears a channel's picture and answers the object that is no longer kept, for the caller to delete. A channel
-- that is gone, or one of a workspace that is archived or being deleted, takes none: the answer is then the new key, so
-- a picture fetched while a purge ran is not left behind.
CREATE FUNCTION app.channel_picture_set(p_ws uuid, p_channel uuid, p_key text) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  old text;
  takes boolean;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR NOT coalesce(p_ws = ANY (app.ws_ids()), false) THEN
    RAISE EXCEPTION 'channel_picture_set: refused' USING ERRCODE = '42501';
  END IF;
  IF p_key IS NOT NULL
     AND NOT coalesce(p_key ~~ ('ws/' || p_ws::text || '/channels/' || p_channel::text || '/%'), false) THEN
    RAISE EXCEPTION 'channel_picture_set: the key is not one of this channel' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'channel_picture_set', true);
  SELECT c.picture_key INTO old FROM app.channels AS c
    WHERE c.workspace_id = p_ws AND c.id = p_channel FOR UPDATE;
  takes := FOUND AND EXISTS (SELECT 1 FROM app.workspaces AS w
    JOIN app.organizations AS o ON o.id = w.organization_id
    WHERE w.id = p_ws AND w.archived_at IS NULL AND w.deletion_requested_at IS NULL
      AND o.deletion_requested_at IS NULL);
  IF takes THEN
    UPDATE app.channels AS c SET picture_key = p_key WHERE c.workspace_id = p_ws AND c.id = p_channel;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN CASE WHEN takes THEN old ELSE p_key END;
END
$$;

REVOKE ALL ON FUNCTION app.channel_picture_read(p_ws uuid, p_channel uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.channel_picture_read(p_ws uuid, p_channel uuid) TO shoutory_app;
GRANT ALL ON FUNCTION app.channel_picture_read(p_ws uuid, p_channel uuid) TO shoutory_worker;
REVOKE ALL ON FUNCTION app.channel_picture_set(p_ws uuid, p_channel uuid, p_key text) FROM PUBLIC;
GRANT ALL ON FUNCTION app.channel_picture_set(p_ws uuid, p_channel uuid, p_key text) TO shoutory_app;
GRANT ALL ON FUNCTION app.channel_picture_set(p_ws uuid, p_channel uuid, p_key text) TO shoutory_worker;

RESET ROLE;
