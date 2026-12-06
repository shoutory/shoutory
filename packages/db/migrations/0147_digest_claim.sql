-- The digest of a member: one mail for a workspace and a period with the notifications that member has not been
-- told about by an earlier digest. The run keeps the snapshot it read, so the next period takes the rows that were not
-- visible in it and a row that commits late lands in the next digest. The worker cuts each period in the member's own
-- zone and passes its bounds, so no zone arithmetic lives here. An empty period is recorded as empty and sends no mail.
CALL app.grant_purposes('email_outbox', 'INSERT', ARRAY['digest_claim']);
CALL app.grant_purposes('email_outbox', 'SELECT', ARRAY['digest_due', 'digest_state']);
CALL app.grant_purposes('workspace_members', 'SELECT', ARRAY['digest_state', 'digest_due', 'digest_claim']);
CALL app.grant_purposes('notifications', 'SELECT', ARRAY['digest_claim']);
CALL app.grant_purposes('workspaces', 'SELECT', ARRAY['digest_due']);
CALL app.grant_purposes('user_profiles', 'SELECT', ARRAY['digest_claim']);
CALL app.grant_purposes('notification_preferences', 'SELECT', ARRAY['digest_due']);
CALL app.grant_purposes('notification_kind_groups', 'SELECT', ARRAY['digest_due']);
CALL app.grant_purposes('digest_runs', 'SELECT', ARRAY['digest_due']);
CALL app.grant_purposes('digest_runs', 'UPDATE', ARRAY['digest_due']);

SET ROLE shoutory_definer;

-- The members whose digest may be due, with the schedule the worker cuts a period from: the stored cadence, else daily at
-- 08:00 in the workspace's zone. A run follows its mail: once the mail row ended, the run keeps the outcome after the
-- row is purged. The members with the oldest last period come first, so a bound never starves one.
CREATE FUNCTION app.digest_due(p_limit integer)
RETURNS TABLE (workspace_id uuid, member_id uuid, frequency text, local_time text, zone text,
  last_period_start timestamptz)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM app.ledger_caller();
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'digest_due: the limit is not valid' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'digest_due', true);
  UPDATE app.digest_runs AS r SET state = e.state, sent_at = CASE WHEN e.state = 'sent' THEN clock_timestamp() END
    FROM app.email_outbox AS e WHERE r.state = 'queued' AND r.email_outbox_id = e.id AND e.state IN ('sent', 'failed');
  RETURN QUERY
    SELECT m.workspace_id, m.id, coalesce(s.digest_frequency, 'daily'),
        to_char(coalesce(s.digest_local_time, time '08:00'), 'HH24:MI'), coalesce(s.digest_tz, w.default_tz),
        (SELECT max(r.period_start) FROM app.digest_runs AS r WHERE r.workspace_id = m.workspace_id
          AND r.member_id = m.id)
      FROM app.workspace_members AS m
      JOIN app.workspaces AS w ON w.id = m.workspace_id
      LEFT JOIN app.notification_preferences AS s ON s.workspace_id = m.workspace_id AND s.member_id = m.id
        AND s.event_type = 'digest_schedule' AND s.channel = 'digest'
      WHERE m.status = 'active' AND EXISTS (SELECT 1 FROM app.notification_kind_groups AS k
        WHERE coalesce((SELECT p.enabled FROM app.notification_preferences AS p WHERE p.workspace_id = m.workspace_id
          AND p.member_id = m.id AND p.event_type = k.event_group AND p.channel = 'digest'), k.default_digest))
      ORDER BY 6 NULLS FIRST, m.id
      LIMIT p_limit;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

-- One period of one member, with the bounds the worker computed. True when this call made the run; false when the member
-- is not active or has no digest group, or the period was made already (two concurrent callers make it once).
CREATE FUNCTION app.digest_claim(p_ws uuid, p_member uuid, p_start timestamptz, p_end timestamptz)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  who record;
  prev record;
  snap pg_snapshot;
  counts jsonb;
  total integer;
  run uuid;
  mail uuid;
BEGIN
  PERFORM app.ledger_caller();
  IF p_ws IS NULL OR p_member IS NULL OR p_start IS NULL OR p_end IS NULL OR p_end <= p_start THEN
    RAISE EXCEPTION 'digest_claim: the member or the period is not valid' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'digest_claim', true);
  SELECT m.user_id, u.email, coalesce(pr.locale, 'en') AS locale INTO who
    FROM app.workspace_members AS m
    JOIN auth."user" AS u ON u.id = m.user_id
    LEFT JOIN app.user_profiles AS pr ON pr.user_id = m.user_id
    WHERE m.workspace_id = p_ws AND m.id = p_member AND m.status = 'active';
  IF NOT FOUND THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN false;
  END IF;
  -- The member's latest run, whichever period it was for, is the one whose snapshot the rows are told apart by.
  SELECT r.snapshot, r.period_end INTO prev FROM app.digest_runs AS r
    WHERE r.workspace_id = p_ws AND r.member_id = p_member
    ORDER BY r.created_at DESC LIMIT 1;
  -- The snapshot and the rows are read by one statement, so the snapshot says exactly what the rows could see.
  SELECT (SELECT pg_current_snapshot()), coalesce(jsonb_object_agg(c.event_group, c.n), '{}'::jsonb),
      coalesce(sum(c.n), 0)::integer
    INTO snap, counts, total
    FROM (SELECT g.event_group, count(*) AS n FROM app.notifications AS n
        JOIN app.notification_kind_groups AS g ON g.kind = n.kind
        WHERE n.workspace_id = p_ws AND n.user_id = who.user_id
          AND coalesce((SELECT p.enabled FROM app.notification_preferences AS p
            WHERE p.workspace_id = p_ws AND p.member_id = p_member
              AND p.event_type = g.event_group AND p.channel = 'digest'), g.default_digest)
          AND CASE WHEN n.xid IS NULL THEN n.created_at >= coalesce(prev.period_end, p_start) AND n.created_at < p_end
            WHEN prev.snapshot IS NULL THEN n.created_at >= p_start
            ELSE NOT pg_visible_in_snapshot(n.xid, prev.snapshot) END
        GROUP BY g.event_group) AS c;
  mail := CASE WHEN total > 0 THEN uuidv7() END;
  INSERT INTO app.digest_runs (workspace_id, member_id, period_start, period_end, snapshot, state, email_outbox_id)
    VALUES (p_ws, p_member, p_start, p_end, snap, CASE WHEN total > 0 THEN 'queued' ELSE 'empty' END, mail)
    ON CONFLICT ON CONSTRAINT digest_runs_period_key DO NOTHING RETURNING id INTO run;
  IF run IS NOT NULL AND total > 0 THEN
    INSERT INTO app.email_outbox (id, workspace_id, recipient, template, locale, vars, priority, max_attempts)
      VALUES (mail, p_ws, who.email, 'digest', who.locale, jsonb_build_object('total', total, 'groups', counts), 5, 3);
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN run IS NOT NULL;
END
$$;

-- What T-05 shows of the member's last digest: its state and nothing of the mail. The mail row is the freshest source
-- while it exists; after it is purged the run holds the state.
CREATE FUNCTION app.digest_state(p_ws uuid)
RETURNS TABLE (state text, period_end timestamptz)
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
  PERFORM set_config('app.job_purpose', 'digest_state', true);
  SELECT m.id INTO member FROM app.workspace_members AS m
    WHERE m.workspace_id = p_ws AND m.user_id = caller AND m.status = 'active';
  IF member IS NULL THEN
    RAISE EXCEPTION 'notification_preference: refused' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT CASE WHEN e.state IN ('sent', 'failed') THEN e.state WHEN e.id IS NOT NULL THEN 'queued' ELSE r.state END,
        r.period_end
      FROM app.digest_runs AS r LEFT JOIN app.email_outbox AS e ON e.id = r.email_outbox_id
      WHERE r.workspace_id = p_ws AND r.member_id = member AND r.email_outbox_id IS NOT NULL
      ORDER BY r.period_start DESC LIMIT 1;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

REVOKE ALL ON FUNCTION app.digest_due(integer), app.digest_claim(uuid, uuid, timestamptz, timestamptz),
  app.digest_state(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.digest_due(integer), app.digest_claim(uuid, uuid, timestamptz, timestamptz)
  TO shoutory_worker;
GRANT EXECUTE ON FUNCTION app.digest_state(uuid) TO shoutory_app;
RESET ROLE;
