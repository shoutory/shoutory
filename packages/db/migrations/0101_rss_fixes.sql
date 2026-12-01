-- The fencing token of a claim is read by definers only: the app role reads the other columns of a feed, one by one.
REVOKE SELECT ON app.rss_feeds FROM shoutory_app;
GRANT SELECT (id, workspace_id, url, mode, interval_minutes, etag, last_modified, failures, next_fetch_at, claimed_until,
  last_fetched_at, last_status, last_counts, active, pause_reason, notice_streak, created_by, version, created_at,
  updated_at) ON app.rss_feeds TO shoutory_app;
GRANT UPDATE (created_by) ON app.rss_feeds TO shoutory_definer;

SET ROLE shoutory_definer;

-- A member who resumes a feed the system stopped because its author could no longer write becomes its author, so the
-- drafts of the next run are made under someone who can. Every other resume keeps the author.
CREATE OR REPLACE FUNCTION app.rss_feed_resume(workspace_id uuid, feed_id uuid, expected_version integer)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  held app.rss_feeds%ROWTYPE;
  next_version integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'rss_feed_resume', true);
  PERFORM app.media_caller(rss_feed_resume.workspace_id, 3, false);
  SELECT x.* INTO held FROM app.rss_feeds AS x
    WHERE x.workspace_id = rss_feed_resume.workspace_id AND x.id = rss_feed_resume.feed_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'rss: refused' USING ERRCODE = '42501';
  END IF;
  IF held.version IS DISTINCT FROM rss_feed_resume.expected_version THEN
    RAISE EXCEPTION 'rss: stale' USING ERRCODE = 'SH409';
  END IF;
  UPDATE app.rss_feeds AS x SET active = true, pause_reason = NULL, failures = 0, next_fetch_at = clock_timestamp(),
      claimed_until = NULL, claim_token = NULL,
      created_by = CASE WHEN held.pause_reason = 'author_unavailable' THEN app.principal_id() ELSE x.created_by END,
      notice_streak = x.notice_streak + CASE WHEN held.pause_reason IN ('author_unavailable', 'channels_unavailable')
        OR held.failures >= 5 THEN 1 ELSE 0 END,
      version = x.version + 1, updated_at = clock_timestamp()
    WHERE x.workspace_id = held.workspace_id AND x.id = held.id
    RETURNING x.version INTO next_version;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN next_version;
END
$$;

RESET ROLE;
