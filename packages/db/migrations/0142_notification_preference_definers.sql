-- A notification the member switched off in the app is written with `in_app` false: the list, the count, the marks and
-- the stream skip it, and the digest and the chat targets still use it.
ALTER TABLE app.notifications ADD COLUMN in_app boolean NOT NULL DEFAULT true;

-- The caller of a preference definer is an active member of the workspace; the definer finds their member row itself.
CALL app.grant_purposes('workspace_members', 'SELECT', ARRAY['notification_preferences_read',
  'notification_preference_set']);

SET ROLE shoutory_definer;

-- The member's matrix of event groups by channel: the stored override where there is one, else the default of the
-- kind groups. A group has one default for all its kinds, so the smallest of them is the group's.
CREATE FUNCTION app.notification_preferences_read(p_ws uuid)
RETURNS TABLE (event_group text, in_app boolean, email boolean, digest boolean)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  member uuid;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL OR p_ws IS NULL THEN
    RAISE EXCEPTION 'notification_preference: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'notification_preferences_read', true);
  SELECT m.id INTO member FROM app.workspace_members AS m
    WHERE m.workspace_id = p_ws AND m.user_id = caller AND m.status = 'active';
  IF member IS NULL THEN
    RAISE EXCEPTION 'notification_preference: refused' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT g.event_group,
        coalesce((SELECT p.enabled FROM app.notification_preferences AS p WHERE p.workspace_id = p_ws
          AND p.member_id = member AND p.event_type = g.event_group AND p.channel = 'in_app'), g.d_in_app),
        coalesce((SELECT p.enabled FROM app.notification_preferences AS p WHERE p.workspace_id = p_ws
          AND p.member_id = member AND p.event_type = g.event_group AND p.channel = 'email'), g.d_email),
        coalesce((SELECT p.enabled FROM app.notification_preferences AS p WHERE p.workspace_id = p_ws
          AND p.member_id = member AND p.event_type = g.event_group AND p.channel = 'digest'), g.d_digest)
      FROM (SELECT k.event_group, bool_and(k.default_in_app) AS d_in_app, bool_and(k.default_email) AS d_email,
          bool_and(k.default_digest) AS d_digest FROM app.notification_kind_groups AS k GROUP BY k.event_group) AS g
      ORDER BY array_position(ARRAY['approval_requests', 'approval_results', 'post_failed', 'post_missed',
        'post_held', 'needs_check', 'channel_access', 'feed_stopped'], g.event_group);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- One switch: stored as an override of the default, whichever way it is set.
CREATE FUNCTION app.notification_preference_set(p_ws uuid, p_group text, p_channel text, p_enabled boolean)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  member uuid;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL OR p_ws IS NULL THEN
    RAISE EXCEPTION 'notification_preference: refused' USING ERRCODE = '42501';
  END IF;
  IF p_group IS NULL OR p_group NOT IN ('approval_requests', 'approval_results', 'post_failed', 'post_missed',
       'post_held', 'needs_check', 'channel_access', 'feed_stopped')
     OR p_channel IS NULL OR p_channel NOT IN ('in_app', 'email', 'digest') OR p_enabled IS NULL THEN
    RAISE EXCEPTION 'notification_preference: the group, the channel or the switch is not valid'
      USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'notification_preference_set', true);
  SELECT m.id INTO member FROM app.workspace_members AS m
    WHERE m.workspace_id = p_ws AND m.user_id = caller AND m.status = 'active';
  IF member IS NULL THEN
    RAISE EXCEPTION 'notification_preference: refused' USING ERRCODE = '42501';
  END IF;
  INSERT INTO app.notification_preferences (workspace_id, member_id, event_type, channel, enabled)
    VALUES (p_ws, member, p_group, p_channel, p_enabled)
    ON CONFLICT (workspace_id, member_id, event_type, channel)
    DO UPDATE SET enabled = excluded.enabled, updated_at = clock_timestamp();
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN p_enabled;
END
$$;

-- The member's digest: how often, at what local time and in which zone (null: the workspace's default zone).
CREATE FUNCTION app.notification_digest_schedule_set(p_ws uuid, p_frequency text, p_local_time time, p_tz text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  member uuid;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL OR p_ws IS NULL THEN
    RAISE EXCEPTION 'notification_preference: refused' USING ERRCODE = '42501';
  END IF;
  IF p_frequency IS NULL OR p_frequency NOT IN ('daily', 'weekly') OR p_local_time IS NULL
     OR (p_tz IS NOT NULL AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_timezone_names AS z WHERE z.name = p_tz)) THEN
    RAISE EXCEPTION 'notification_preference: the cadence, the time or the zone is not valid'
      USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'notification_preference_set', true);
  SELECT m.id INTO member FROM app.workspace_members AS m
    WHERE m.workspace_id = p_ws AND m.user_id = caller AND m.status = 'active';
  IF member IS NULL THEN
    RAISE EXCEPTION 'notification_preference: refused' USING ERRCODE = '42501';
  END IF;
  INSERT INTO app.notification_preferences (workspace_id, member_id, event_type, channel, enabled, digest_frequency,
      digest_local_time, digest_tz)
    VALUES (p_ws, member, 'digest_schedule', 'digest', true, p_frequency, p_local_time, p_tz)
    ON CONFLICT (workspace_id, member_id, event_type, channel)
    DO UPDATE SET digest_frequency = excluded.digest_frequency, digest_local_time = excluded.digest_local_time,
      digest_tz = excluded.digest_tz, updated_at = clock_timestamp();
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN true;
END
$$;

REVOKE ALL ON FUNCTION app.notification_preferences_read(uuid), app.notification_preference_set(uuid, text, text, boolean),
  app.notification_digest_schedule_set(uuid, text, time, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.notification_preferences_read(uuid), app.notification_preference_set(uuid, text, text, boolean),
  app.notification_digest_schedule_set(uuid, text, time, text) TO shoutory_app;
RESET ROLE;
