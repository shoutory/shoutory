-- The matrix of a member's preferences also gives each group's own default beside the member's value, so a screen can
-- say what a switch was before it was changed. The caller check and the stored-override rule are the ones of the
-- function it replaces; only the three default columns are new. The return type changes, so the function is dropped
-- and created again with the same grants.
SET ROLE shoutory_definer;

DROP FUNCTION app.notification_preferences_read(uuid);
CREATE FUNCTION app.notification_preferences_read(p_ws uuid)
RETURNS TABLE (event_group text, in_app boolean, email boolean, digest boolean, default_in_app boolean,
  default_email boolean, default_digest boolean)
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
          AND p.member_id = member AND p.event_type = g.event_group AND p.channel = 'digest'), g.d_digest),
        g.d_in_app, g.d_email, g.d_digest
      FROM (SELECT k.event_group, bool_and(k.default_in_app) AS d_in_app, bool_and(k.default_email) AS d_email,
          bool_and(k.default_digest) AS d_digest FROM app.notification_kind_groups AS k GROUP BY k.event_group) AS g
      ORDER BY array_position(ARRAY['approval_requests', 'approval_results', 'post_failed', 'post_missed',
        'post_held', 'needs_check', 'channel_access', 'feed_stopped'], g.event_group);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

REVOKE ALL ON FUNCTION app.notification_preferences_read(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.notification_preferences_read(uuid) TO shoutory_app;
RESET ROLE;
