-- shoutory:baseline
-- notifications, deliveries, targets, preferences, digests and notices

SET LOCAL check_function_bodies = false;

SET ROLE shoutory_definer;
CREATE FUNCTION app.digest_claim(p_ws uuid, p_member uuid, p_start timestamp with time zone, p_end timestamp with time zone) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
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
    WHERE m.workspace_id = p_ws AND m.id = p_member AND m.status = 'active' AND NOT app.user_suspended(m.user_id);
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

ALTER FUNCTION app.digest_claim(p_ws uuid, p_member uuid, p_start timestamp with time zone, p_end timestamp with time zone) OWNER TO shoutory_definer;

CREATE FUNCTION app.digest_due(p_now timestamp with time zone, p_limit integer, p_after_due timestamp with time zone DEFAULT NULL, p_after_member uuid DEFAULT NULL) RETURNS TABLE(workspace_id uuid, member_id uuid, frequency text, local_time text, zone text, last_period_start timestamp with time zone, next_due timestamp with time zone)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM app.ledger_caller();
  IF p_now IS NULL OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 500
     OR (p_after_due IS NULL) <> (p_after_member IS NULL) THEN
    RAISE EXCEPTION 'digest_due: the time, the limit or the cursor is not valid' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'digest_due', true);
  UPDATE app.digest_runs AS r SET state = e.state, sent_at = CASE WHEN e.state = 'sent' THEN clock_timestamp() END
    FROM app.email_outbox AS e WHERE r.state = 'queued' AND r.email_outbox_id IS NOT NULL AND r.email_outbox_id = e.id
      AND e.state IN ('sent', 'failed');
  -- A member whose last period ended too recently for the next one to have ended is left out, with two hours to
  -- spare for a change of the clock; the exact cut is the caller's. A member with no digest yet comes first.
  -- A digest is off until someone turns it on, so the look starts from who has one on. Were a kind's default on,
  -- every member could have one and all are asked. Each member is read by key, the fence keeping that order.
  RETURN QUERY
    WITH turned_on AS (
      SELECT p.workspace_id, p.member_id FROM app.notification_preferences AS p
        WHERE p.channel = 'digest' AND p.enabled AND p.event_type <> 'digest_schedule'
      UNION
      SELECT x.workspace_id, x.id FROM app.workspace_members AS x
        WHERE EXISTS (SELECT 1 FROM app.notification_kind_groups AS k WHERE k.default_digest))
    SELECT d.workspace_id, d.member_id, d.frequency, d.local_time, d.zone, d.last_period_start, d.next_due FROM (
      SELECT m.workspace_id, m.id AS member_id, m.user_id, coalesce(s.digest_frequency, 'daily') AS frequency,
          to_char(coalesce(s.digest_local_time, time '08:00'), 'HH24:MI') AS local_time,
          coalesce(s.digest_tz, w.default_tz) AS zone, last.period_start AS last_period_start,
          coalesce(last.period_end + CASE WHEN s.digest_frequency = 'weekly' THEN interval '6 days 22 hours'
            ELSE interval '22 hours' END, '-infinity'::timestamptz) AS next_due
        FROM turned_on AS t
        CROSS JOIN LATERAL (SELECT x.workspace_id, x.id, x.user_id, x.status FROM app.workspace_members AS x
          WHERE x.workspace_id = t.workspace_id AND x.id = t.member_id OFFSET 0) AS m
        JOIN app.workspaces AS w ON w.id = t.workspace_id
        LEFT JOIN app.notification_preferences AS s ON s.workspace_id = m.workspace_id AND s.member_id = m.id
          AND s.event_type = 'digest_schedule' AND s.channel = 'digest'
        CROSS JOIN LATERAL (SELECT max(r.period_start) AS period_start, max(r.period_end) AS period_end
          FROM app.digest_runs AS r WHERE r.workspace_id = m.workspace_id AND r.member_id = m.id) AS last
        WHERE m.status = 'active'
        -- The fence keeps the two dearer questions below for those who are due.
        OFFSET 0
      ) AS d
      WHERE d.next_due <= p_now AND (p_after_due IS NULL OR (d.next_due, d.member_id) > (p_after_due, p_after_member))
        AND NOT app.user_suspended(d.user_id)
        AND EXISTS (SELECT 1 FROM app.notification_kind_groups AS k
          WHERE coalesce((SELECT p.enabled FROM app.notification_preferences AS p WHERE p.workspace_id = d.workspace_id
            AND p.member_id = d.member_id AND p.event_type = k.event_group AND p.channel = 'digest'), k.default_digest))
      ORDER BY d.next_due, d.member_id
      LIMIT p_limit;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.digest_due(p_now timestamp with time zone, p_limit integer, p_after_due timestamp with time zone, p_after_member uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.digest_state(p_ws uuid) RETURNS TABLE(state text, period_end timestamp with time zone)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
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

ALTER FUNCTION app.digest_state(p_ws uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.notice_candidates(p_kind text, p_limit integer) RETURNS TABLE(kind text, workspace_id uuid, subject_id uuid, level text, step integer, vars jsonb)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $_$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  target record;
  tolerance interval;
  channel_name text;
  listed integer := 0;
  batch tid[];
BEGIN
  PERFORM app.ledger_caller();
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'notice_candidates: the limit is 1 to 500' USING ERRCODE = '22023';
  END IF;
  -- One kind at a time, so that a kind that fails does not take the others with it.
  IF p_kind IS NULL OR p_kind NOT IN ('token_expiry', 'reconnect_deadline', 'channel_at_risk', 'post_published',
      'approval_reminder', 'needs_human', 'unverified', 'held_media', 'drafts_day_30', 'feed_failing') THEN
    RAISE EXCEPTION 'notice_candidates: unknown kind' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'notice_candidates', true);

  IF p_kind = 'token_expiry' THEN
  RETURN QUERY
    SELECT 'token_expiry'::text, c.workspace_id, k.id, 'g' || k.generation || ':' || w.days || 'd', 0,
        jsonb_build_object('name', coalesce(c.nickname, c.display_name), 'days', w.days, 'channel_id', c.id)
      -- From the credentials that expire soon, by a clock the index can be asked with; then each one's channel.
      FROM (SELECT x.* FROM app.channel_credentials AS x
        WHERE x.kind = 'channel_token' AND x.state = 'active' AND x.refresh_token_digest IS NULL
          AND x.access_expires_at > statement_timestamp()
          AND x.access_expires_at <= statement_timestamp() + interval '14 days'
        OFFSET 0) AS k
      CROSS JOIN LATERAL (SELECT x.* FROM app.channels AS x
        WHERE x.workspace_id = k.workspace_id AND x.id = k.channel_id OFFSET 0) AS c
      CROSS JOIN LATERAL (SELECT CASE WHEN k.access_expires_at <= clock_timestamp() + interval '1 day' THEN 1
        WHEN k.access_expires_at <= clock_timestamp() + interval '7 days' THEN 7 ELSE 14 END AS days) AS w
      WHERE c.connection_state = 'connected'
        AND NOT EXISTS (SELECT 1 FROM app.notifications AS n WHERE n.workspace_id = c.workspace_id
          AND n.kind = 'token_expiry' AND n.subject_id = k.id
          AND n.level = 'g' || k.generation || ':' || w.days || 'd')
      ORDER BY k.access_expires_at, c.id LIMIT p_limit;

  -- A connection nobody chose to end is told at once; that first step says the days really left.
  ELSIF p_kind = 'reconnect_deadline' THEN
  RETURN QUERY
    SELECT 'reconnect_deadline'::text, c.workspace_id, k.id, 'g' || k.generation || ':' || w.step || 'd', 0,
        jsonb_build_object('name', coalesce(c.nickname, c.display_name), 'days', CASE WHEN w.step = 30
          THEN ceil(extract(epoch FROM c.reconnect_deadline - clock_timestamp()) / 86400)::integer ELSE w.step END,
          'channel_id', c.id)
      -- Deadlines that passed stay for good, so the index is asked for the ones still ahead.
      FROM (SELECT x.* FROM app.channels AS x
        WHERE x.connection_state IN ('needs_reconnect', 'disconnected', 'revoked_by_provider')
          AND x.reconnect_deadline > statement_timestamp()
        OFFSET 0) AS c
      CROSS JOIN LATERAL (SELECT x.id, x.generation FROM app.channel_credentials AS x
        WHERE x.workspace_id = c.workspace_id AND x.channel_id = c.id ORDER BY x.generation DESC LIMIT 1) AS k
      CROSS JOIN LATERAL (SELECT CASE WHEN c.reconnect_deadline <= clock_timestamp() + interval '1 day' THEN 1
        WHEN c.reconnect_deadline <= clock_timestamp() + interval '7 days' THEN 7
        WHEN c.reconnect_deadline <= clock_timestamp() + interval '14 days' THEN 14 ELSE 30 END AS step) AS w
      WHERE (w.step < 30 OR c.connection_state <> 'disconnected')
        AND NOT EXISTS (SELECT 1 FROM app.notifications AS n WHERE n.workspace_id = c.workspace_id
          AND n.kind = 'reconnect_deadline' AND n.subject_id = k.id
          AND n.level = 'g' || k.generation || ':' || w.step || 'd')
      ORDER BY c.reconnect_deadline, c.id LIMIT p_limit;

  ELSIF p_kind = 'channel_at_risk' THEN
  RETURN QUERY
    SELECT 'channel_at_risk'::text, c.workspace_id, c.id, 'e' || c.health_episode, 0,
        jsonb_build_object('name', coalesce(c.nickname, c.display_name), 'channel_id', c.id)
      -- Fenced, so that the few refused ones are found by their own index also with no statistics.
      FROM (SELECT x.* FROM app.channels AS x WHERE x.health_refused OFFSET 0) AS c
      JOIN app.workspaces AS w ON w.id = c.workspace_id
      WHERE w.archived_at IS NULL AND c.connection_state = 'connected' AND c.health = 'failing'
        AND c.health_episode > 0
        AND NOT EXISTS (SELECT 1 FROM app.notifications AS n WHERE n.workspace_id = c.workspace_id
          AND n.kind = 'channel_at_risk' AND n.subject_id = c.id AND n.level = 'e' || c.health_episode)
      ORDER BY c.health_checked_at, c.id LIMIT p_limit;

  -- One notice for the variants of a post that share a time: once none but a held one is still to settle, or an hour
  -- after the last of them went out. Only what the ledger settled counts as published, and a thread whose later part
  -- never went out does not.
  -- A target holds the time it is next looked at. A look takes its batch of the earliest and moves each one it took,
  -- with the other targets of its post at that time: for good where no notice can follow, else a minute on, so that a
  -- notice that fails is tried again. Writing the notice marks them for good.
  -- Who can be told is asked once for each writer, not once for each post: for this kind notice_people reads of a post
  -- only its workspace and its writer (the author, or the agent and so its person).
  ELSIF p_kind = 'post_published' THEN
  -- Without statistics the planner expects one target and sorts all that wait; with no sort the index gives the order.
  SET LOCAL enable_sort TO off;
  -- A stable clock, so that the bounds are read from the index and not checked on every variant.
  batch := ARRAY(SELECT x.ctid FROM app.post_variants AS x
    WHERE x.schedule_state = 'settled' AND x.published_at IS NOT NULL
      AND x.notice_next_at IS DISTINCT FROM 'infinity'
      AND coalesce(x.notice_next_at, x.published_at) > statement_timestamp() - interval '24 hours'
      AND coalesce(x.notice_next_at, x.published_at) <= statement_timestamp()
    ORDER BY coalesce(x.notice_next_at, x.published_at), x.id LIMIT p_limit FOR UPDATE OF x SKIP LOCKED);
  SET LOCAL enable_sort TO DEFAULT;
  RETURN QUERY
    WITH taken AS MATERIALIZED (
    SELECT x.workspace_id AS ws, x.post_id AS post, x.due_at AS due,
        coalesce(x.notice_next_at, x.published_at) AS place
      FROM app.post_variants AS x WHERE x.ctid = ANY (batch)),
    shared AS MATERIALIZED (
    SELECT t.ws, t.post, t.due, min(t.place) AS place FROM taken AS t GROUP BY t.ws, t.post, t.due),
    -- One that another look holds is left to that look.
    held AS MATERIALIZED (
    SELECT s.ws, s.post, s.due, v.ctid AS at FROM shared AS s
      CROSS JOIN LATERAL (SELECT x.ctid FROM app.post_variants AS x
        WHERE x.workspace_id = s.ws AND x.post_id = s.post AND x.due_at IS NOT DISTINCT FROM s.due
          AND x.schedule_state = 'settled' AND x.published_at IS NOT NULL
          AND x.notice_next_at IS DISTINCT FROM 'infinity' FOR UPDATE OF x SKIP LOCKED) AS v),
    written AS MATERIALIZED (
    SELECT s.ws, s.post, s.due, p.author_kind, p.author_id, p.origin_principal,
        row_number() OVER (PARTITION BY s.ws, p.author_kind, p.author_id, p.origin_principal) AS nth
      FROM shared AS s
      JOIN app.posts AS p ON p.workspace_id = s.ws AND p.id = s.post
      JOIN app.workspaces AS w ON w.id = s.ws
      WHERE s.due IS NOT NULL AND w.archived_at IS NULL AND p.deleted_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM app.notifications AS n WHERE n.workspace_id = s.ws
          AND n.kind = 'post_published' AND n.subject_id = s.post
          AND n.level = 'd' || extract(epoch FROM s.due)::bigint)),
    asked AS MATERIALIZED (
    SELECT a.*, CASE WHEN a.nth = 1
        THEN EXISTS (SELECT 1 FROM app.notice_people(a.ws, 'post_published', a.post)) END AS answer
      FROM written AS a),
    reachable AS MATERIALIZED (
    SELECT a.ws, a.post, a.due,
        bool_or(a.answer) OVER (PARTITION BY a.ws, a.author_kind, a.author_id, a.origin_principal) AS told
      FROM asked AS a),
    judged AS MATERIALIZED (
    SELECT s.ws, s.post, s.due, s.place, g.channels, g.published, g.name,
        -- Nobody to tell, told already, archived or deleted, or gone out too long ago: nothing more to look for.
        r.told IS NOT TRUE OR g.last <= clock_timestamp() - interval '24 hours' AS done,
        g.published > 0 AND (g.settled OR g.last <= clock_timestamp() - interval '1 hour') AS ready
      FROM shared AS s
      LEFT JOIN reachable AS r ON r.ws = s.ws AND r.post = s.post AND r.due = s.due
      LEFT JOIN LATERAL (SELECT count(*) AS channels,
          count(*) FILTER (WHERE v.schedule_state = 'settled' AND v.published_at IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM app.operations AS o WHERE o.workspace_id = v.workspace_id AND o.variant_id = v.id
              AND o.kind = 'publish' AND o.part_index > 0
              AND o.state IN ('failed', 'cancelled', 'missed', 'superseded_after_unknown_outcome')
              AND NOT EXISTS (SELECT 1 FROM app.operations AS d WHERE d.workspace_id = o.workspace_id
                AND d.variant_id = o.variant_id AND d.kind = 'publish' AND d.part_index = o.part_index
                AND d.state = 'published'))) AS published,
          bool_and(v.schedule_state = 'settled' OR v.held_at IS NOT NULL OR v.restore_held_at IS NOT NULL) AS settled,
          max(v.published_at) AS last,
          nullif(left(btrim(regexp_replace((array_agg(v.text ORDER BY v.id))[1], '\s+', ' ', 'g')), 128), '') AS name
        FROM app.post_variants AS v
        WHERE r.told AND v.workspace_id = s.ws AND v.post_id = s.post AND v.due_at = s.due) AS g ON true),
    moved AS (
    UPDATE app.post_variants AS v
      SET notice_next_at = CASE WHEN j.done THEN 'infinity'::timestamptz ELSE clock_timestamp() + interval '1 minute' END
      FROM held AS h
      JOIN judged AS j ON j.ws = h.ws AND j.post = h.post AND j.due IS NOT DISTINCT FROM h.due
      WHERE v.ctid = h.at)
    SELECT 'post_published'::text, j.ws, j.post, 'd' || extract(epoch FROM j.due)::bigint, 0,
        jsonb_build_object('name', j.name, 'published', j.published, 'channels', j.channels, 'post_id', j.post)
      FROM judged AS j
      WHERE j.done IS NOT TRUE AND j.ready
      ORDER BY j.place, j.post;

  -- A request that still waits is told once more, a day before the first of its targets is due, or at half the time
  -- it had where that is under a day. Whoever decides a later step is told when that step opens.
  -- No reminder is due sooner than a day before the first target, and a target of an open request waits for approval
  -- until the request ends, so the look starts from the waiting targets of the next day and reads the rest by key.
  ELSIF p_kind = 'approval_reminder' THEN
  RETURN QUERY
    WITH soon AS MATERIALIZED (
    SELECT DISTINCT v.workspace_id AS ws, v.post_id AS post FROM app.post_variants AS v
      WHERE v.schedule_state = 'needs_approval' AND v.due_at > statement_timestamp()
        AND v.due_at <= statement_timestamp() + interval '24 hours'),
    untold AS MATERIALIZED (
    SELECT r.workspace_id AS ws, r.id AS request, r.post_id AS post, d.due
      FROM soon AS s
      -- The state is asked outside the fence: inside, an index of all open requests of the workspace can be taken.
      CROSS JOIN LATERAL (SELECT x.* FROM app.approval_requests AS x
        WHERE x.workspace_id = s.ws AND x.post_id = s.post OFFSET 0) AS r
      JOIN app.workspaces AS w ON w.id = r.workspace_id
      CROSS JOIN LATERAL (SELECT x.deleted_at FROM app.posts AS x
        WHERE x.workspace_id = s.ws AND x.id = s.post OFFSET 0) AS p
      CROSS JOIN LATERAL (SELECT min(v.due_at) AS due FROM app.post_variants AS v
        WHERE v.workspace_id = r.workspace_id AND v.post_id = r.post_id AND r.variant_fingerprints ? v.id::text
          AND v.published_at IS NULL) AS d
      WHERE r.state = 'open' AND r.kind <> 'budget' AND w.archived_at IS NULL AND p.deleted_at IS NULL
        AND d.due > clock_timestamp()
        AND clock_timestamp() >= d.due - least(interval '24 hours', (d.due - r.created_at) / 2)
        AND NOT EXISTS (SELECT 1 FROM app.notifications AS n WHERE n.workspace_id = r.workspace_id
          AND n.kind = 'approval_reminder' AND n.subject_id = r.id))
    SELECT 'approval_reminder'::text, u.ws, u.request, 'due'::text, 0, jsonb_build_object('post_id', u.post,
        'request_id', u.request)
      FROM untold AS u
      WHERE EXISTS (SELECT 1 FROM app.notice_people(u.ws, 'approval_reminder', u.request))
      ORDER BY u.due, u.request LIMIT p_limit;

  ELSIF p_kind IN ('needs_human', 'unverified') THEN
  RETURN QUERY
    SELECT o.state, o.workspace_id, o.id, 'escalation_' || s.next_step, s.next_step,
        jsonb_build_object('name', coalesce(c.nickname, c.display_name), 'post_id', (SELECT v.post_id
          FROM app.post_variants AS v WHERE v.workspace_id = o.workspace_id AND v.id = o.variant_id))
      FROM app.operations AS o
      JOIN app.channels AS c ON c.workspace_id = o.workspace_id AND c.id = o.channel_id
      CROSS JOIN LATERAL (SELECT coalesce(max(substring(n.level FROM 12)::integer) + 1, 0) AS next_step
        FROM app.notifications AS n WHERE n.workspace_id = o.workspace_id AND n.kind = o.state
          AND n.subject_id = o.id AND n.level ~ '^escalation_[0-9]{1,6}$') AS s
      -- Both states are named for the index, then the one asked for.
      WHERE o.state IN ('needs_human', 'unverified') AND o.state = p_kind AND o.next_escalation_at <= statement_timestamp()
      ORDER BY o.next_escalation_at, o.id LIMIT p_limit;

  -- The due variants are taken one at a time in the order they fall due, and the look ends at its batch: one
  -- statement over all of them reads the whole of what waits before it picks the first.
  ELSIF p_kind = 'held_media' THEN
  -- Without statistics the planner expects one due row and sorts all of them; with no sort the index gives the order.
  SET LOCAL enable_sort TO off;
  FOR target IN
    -- A stable clock, so that the bound is read from the index and not checked on every variant.
    SELECT v.workspace_id, v.id, v.post_id, v.channel_id, v.frozen_version_id, v.due_at, v.publish_now
      FROM app.post_variants AS v
      WHERE v.schedule_state = 'scheduled' AND v.due_at <= statement_timestamp() AND v.held_at IS NULL
        AND v.restore_held_at IS NULL AND v.frozen_version_id IS NOT NULL
      ORDER BY v.due_at, v.id
  LOOP
    CONTINUE WHEN EXISTS (SELECT 1 FROM app.notifications AS n WHERE n.workspace_id = target.workspace_id
      AND n.kind = 'held_media' AND n.subject_id = target.id AND n.level = 'held');
    SELECT w.lateness_tolerance, coalesce(c.nickname, c.display_name) INTO tolerance, channel_name
      FROM app.workspaces AS w
      JOIN app.posts AS p ON p.workspace_id = w.id AND p.id = target.post_id
      JOIN app.channels AS c ON c.workspace_id = w.id AND c.id = target.channel_id
      WHERE w.id = target.workspace_id AND w.archived_at IS NULL AND p.deleted_at IS NULL
        AND p.status <> 'archived'
        AND EXISTS (SELECT 1 FROM app.workspace_members AS m WHERE m.workspace_id = p.workspace_id
          AND m.user_id = app.acting_user(CASE WHEN p.author_kind = 'service' THEN p.origin_principal ELSE p.author_id END)
          AND m.status = 'active');
    CONTINUE WHEN NOT FOUND;
    -- Asked last: they cost the most.
    CONTINUE WHEN clock_timestamp() > app.ledger_window_start(target.workspace_id, target.id, target.due_at,
        target.publish_now) + tolerance
      OR NOT app.variant_held(target.workspace_id, target.id, target.frozen_version_id);
    RETURN QUERY SELECT 'held_media'::text, target.workspace_id, target.id, 'held'::text, 0,
      jsonb_build_object('name', channel_name, 'post_id', target.post_id);
    listed := listed + 1;
    EXIT WHEN listed = p_limit;
  END LOOP;
  SET LOCAL enable_sort TO DEFAULT;

  ELSIF p_kind = 'drafts_day_30' THEN
  RETURN QUERY
    SELECT 'drafts_day_30'::text, d.workspace_id, d.post_id, '30d'::text, 0,
        jsonb_build_object('name', d.name, 'days', 30, 'post_id', d.post_id)
      FROM (SELECT DISTINCT ON (v.workspace_id, v.post_id) v.workspace_id, v.post_id, o.settled_at,
          coalesce(c.nickname, c.display_name) AS name
        FROM app.channels AS c
        -- From the few channels that lost their connection to their own sends; each fence keeps that order.
        CROSS JOIN LATERAL (SELECT s.workspace_id, s.variant_id, s.settled_at FROM app.operations AS s
          WHERE s.workspace_id = c.workspace_id AND s.channel_id = c.id AND s.state = 'cancelled' AND s.last_actor = 'S'
            AND s.settled_at >= greatest(c.reconnect_deadline, now() - interval '7 days')
          OFFSET 0) AS o
        CROSS JOIN LATERAL (SELECT x.workspace_id, x.post_id FROM app.post_variants AS x
          WHERE x.workspace_id = o.workspace_id AND x.id = o.variant_id OFFSET 0) AS v
        CROSS JOIN LATERAL (SELECT y.workspace_id,
            CASE WHEN y.author_kind = 'service' THEN y.origin_principal ELSE y.author_id END AS author
          FROM app.posts AS y WHERE y.workspace_id = v.workspace_id AND y.id = v.post_id OFFSET 0) AS p
        WHERE c.connection_state <> 'connected' AND c.reconnect_deadline <= now()
          AND EXISTS (SELECT 1 FROM app.workspace_members AS m WHERE m.workspace_id = p.workspace_id
            AND m.user_id = app.acting_user(p.author) AND m.status = 'active')
          AND NOT EXISTS (SELECT 1 FROM app.notifications AS n WHERE n.workspace_id = v.workspace_id
            AND n.kind = 'drafts_day_30' AND n.subject_id = v.post_id AND n.level = '30d')
        ORDER BY v.workspace_id, v.post_id, o.settled_at) AS d
      ORDER BY d.settled_at, d.post_id LIMIT p_limit;

  ELSE
  RETURN QUERY
    SELECT 'feed_failing'::text, f.workspace_id, f.id, 's' || f.notice_streak, 0,
        jsonb_build_object('name', substring(f.url FROM '^https://([^/:?#]+)'))
      -- Fenced, and in the words of the index of the failing feeds.
      FROM (SELECT x.* FROM app.rss_feeds AS x
        WHERE (x.active AND x.failures >= 5)
          OR (NOT x.active AND x.pause_reason IN ('author_unavailable', 'channels_unavailable'))
        OFFSET 0) AS f
      JOIN app.workspaces AS w ON w.id = f.workspace_id
      WHERE w.archived_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM app.notifications AS n WHERE n.workspace_id = f.workspace_id
          AND n.kind = 'feed_failing' AND n.subject_id = f.id AND n.level = 's' || f.notice_streak)
      ORDER BY f.updated_at, f.id LIMIT p_limit;
  END IF;

  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$_$;

ALTER FUNCTION app.notice_candidates(p_kind text, p_limit integer) OWNER TO shoutory_definer;

CREATE FUNCTION app.notice_create(workspace_id uuid, user_id uuid, kind text, subject_id uuid, level text, vars jsonb) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
#variable_conflict use_column
DECLARE
  prior text := current_setting('app.job_purpose', true);
  made uuid;
  address text;
  language text;
  kept jsonb;
  grouped record;
  member uuid;
  in_app boolean;
  mail boolean;
BEGIN
  PERFORM app.ledger_caller();
  PERFORM set_config('app.job_purpose', 'notice_create', true);
  IF notice_create.kind IS NULL OR notice_create.kind NOT IN ('token_expiry', 'reconnect_deadline', 'needs_human',
      'unverified', 'held_media', 'drafts_day_30', 'feed_failing', 'target_failing', 'channel_at_risk',
      'post_published', 'approval_reminder')
     OR notice_create.level IS NULL OR char_length(notice_create.level) NOT BETWEEN 1 AND 16
     OR jsonb_typeof(notice_create.vars) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'notice_create: the kind, the level or the variables are not valid' USING ERRCODE = '22023';
  END IF;
  SELECT m.id INTO member FROM app.workspace_members AS m WHERE m.workspace_id = notice_create.workspace_id
    AND m.user_id = notice_create.user_id AND m.status = 'active';
  IF member IS NULL THEN
    RAISE EXCEPTION 'notice_create: refused' USING ERRCODE = '42501';
  END IF;
  SELECT coalesce(jsonb_object_agg(e.key, CASE WHEN jsonb_typeof(e.value) = 'string'
      THEN to_jsonb(left(e.value #>> '{}', 128)) ELSE e.value END), '{}') INTO kept
    FROM jsonb_each(notice_create.vars) AS e
    WHERE e.key IN ('name', 'days', 'post_id', 'request_id', 'published', 'channels', 'step')
      AND jsonb_typeof(e.value) IN ('string', 'number');
  SELECT g.event_group, g.default_in_app, g.default_email INTO grouped FROM app.notification_kind_groups AS g
    WHERE g.kind = notice_create.kind;
  -- A failing target is told to the Admins and never to the chat targets, which would only repeat it.
  IF notice_create.kind <> 'target_failing' THEN
    INSERT INTO app.notification_deliveries (workspace_id, target_id, kind, subject_id, level)
      SELECT notice_create.workspace_id, t.id, notice_create.kind, notice_create.subject_id, notice_create.level
        FROM app.notification_targets AS t
        WHERE t.workspace_id = notice_create.workspace_id AND grouped.event_group = ANY (t.event_groups)
          AND t.off_since IS NULL
      ON CONFLICT (workspace_id, target_id, kind, subject_id, level) WHERE source_outbox_id IS NULL DO NOTHING;
  END IF;
  in_app := coalesce((SELECT p.enabled FROM app.notification_preferences AS p
    WHERE p.workspace_id = notice_create.workspace_id AND p.member_id = member
      AND p.event_type = grouped.event_group AND p.channel = 'in_app'), grouped.default_in_app);
  mail := coalesce((SELECT p.enabled FROM app.notification_preferences AS p
    WHERE p.workspace_id = notice_create.workspace_id AND p.member_id = member
      AND p.event_type = grouped.event_group AND p.channel = 'email'), grouped.default_email);
  INSERT INTO app.notifications (workspace_id, user_id, kind, subject_id, level, vars, xid, in_app)
    VALUES (notice_create.workspace_id, notice_create.user_id, notice_create.kind, notice_create.subject_id,
      notice_create.level, kept, pg_current_xact_id(), in_app)
    ON CONFLICT DO NOTHING
    RETURNING id INTO made;
  IF made IS NULL THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN false;
  END IF;
  IF mail THEN
    SELECT u.email, coalesce(p.locale, 'en') INTO address, language FROM auth."user" AS u
      LEFT JOIN app.user_profiles AS p ON p.user_id = u.id WHERE u.id = notice_create.user_id;
    INSERT INTO app.email_outbox (id, workspace_id, recipient, template, locale, vars)
      VALUES (uuidv7(), notice_create.workspace_id, address, notice_create.kind, language,
        -- The mail alone takes the channel's id, which the sender links; the notice itself does not need it.
        kept || jsonb_strip_nulls(jsonb_build_object('level', notice_create.level,
          'channel_id', notice_create.vars ->> 'channel_id')));
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN true;
END
$$;

ALTER FUNCTION app.notice_create(workspace_id uuid, user_id uuid, kind text, subject_id uuid, level text, vars jsonb) OWNER TO shoutory_definer;

CREATE FUNCTION app.notice_escalation_advance(p_workspace_id uuid, p_operation_id uuid, p_step integer) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  written bigint;
BEGIN
  PERFORM app.ledger_caller();
  IF p_step IS NULL OR p_step NOT BETWEEN 0 AND 999999 THEN
    RAISE EXCEPTION 'notice_escalation_advance: the step is not valid' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'notice_escalation_advance', true);
  UPDATE app.operations AS o SET next_escalation_at = clock_timestamp()
      + CASE p_step WHEN 0 THEN interval '1 day' WHEN 1 THEN interval '2 days' WHEN 2 THEN interval '4 days'
        ELSE interval '7 days' END
    WHERE o.workspace_id = p_workspace_id AND o.id = p_operation_id AND o.state IN ('needs_human', 'unverified')
      AND o.next_escalation_at <= clock_timestamp();
  GET DIAGNOSTICS written = ROW_COUNT;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN written = 1;
END
$$;

ALTER FUNCTION app.notice_escalation_advance(p_workspace_id uuid, p_operation_id uuid, p_step integer) OWNER TO shoutory_definer;

-- Who a due notice goes to. The sweep asks it too, so a candidate nobody can be told of is not taken.
CREATE FUNCTION app.notice_people(workspace_id uuid, kind text, subject_id uuid) RETURNS TABLE(user_id uuid, email text, locale text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  post uuid;
  channel_known boolean := false;
  feed_creator uuid;
  creator_member boolean := false;
  approvers uuid[] := '{}';
BEGIN
  PERFORM set_config('app.job_purpose', 'notice_recipients', true);
  IF notice_people.kind IS NULL OR notice_people.kind NOT IN ('token_expiry', 'reconnect_deadline',
      'needs_human', 'unverified', 'held_media', 'drafts_day_30', 'feed_failing', 'channel_at_risk',
      'post_published', 'approval_reminder') THEN
    RAISE EXCEPTION 'notice_recipients: the kind is not known' USING ERRCODE = '22023';
  END IF;
  IF notice_people.kind IN ('token_expiry', 'reconnect_deadline') THEN
    SELECT true INTO channel_known FROM app.channel_credentials AS k
      WHERE k.workspace_id = notice_people.workspace_id AND k.id = notice_people.subject_id;
  ELSIF notice_people.kind = 'channel_at_risk' THEN
    SELECT true INTO channel_known FROM app.channels AS c
      WHERE c.workspace_id = notice_people.workspace_id AND c.id = notice_people.subject_id;
  ELSIF notice_people.kind IN ('needs_human', 'unverified') THEN
    SELECT v.post_id INTO post FROM app.operations AS o
      JOIN app.post_variants AS v ON v.workspace_id = o.workspace_id AND v.id = o.variant_id
      WHERE o.workspace_id = notice_people.workspace_id AND o.id = notice_people.subject_id;
  ELSIF notice_people.kind = 'held_media' THEN
    SELECT v.post_id INTO post FROM app.post_variants AS v
      WHERE v.workspace_id = notice_people.workspace_id AND v.id = notice_people.subject_id;
  ELSIF notice_people.kind = 'feed_failing' THEN
    SELECT f.created_by INTO feed_creator FROM app.rss_feeds AS f
      WHERE f.workspace_id = notice_people.workspace_id AND f.id = notice_people.subject_id;
    creator_member := feed_creator IS NOT NULL AND NOT app.user_suspended(feed_creator)
      AND EXISTS (SELECT 1 FROM app.workspace_members AS m WHERE m.workspace_id = notice_people.workspace_id
        AND m.user_id = feed_creator AND m.status = 'active');
  ELSIF notice_people.kind = 'approval_reminder' THEN
    -- Who approval.requested would tell for the step that waits now, less whoever has decided it.
    SELECT coalesce(array_agg(c), '{}') INTO approvers
      -- The request is read by its id alone, behind a fence, and its state asked after.
      FROM (SELECT x.* FROM app.approval_requests AS x
        WHERE x.workspace_id = notice_people.workspace_id AND x.id = notice_people.subject_id OFFSET 0) AS r
      CROSS JOIN LATERAL (SELECT app.approval_barred(r.workspace_id, r.post_id, CASE WHEN r.kind IN ('edit', 'delete')
          THEN r.requested_by ELSE (SELECT f.created_by FROM app.post_versions AS f
            WHERE f.workspace_id = r.workspace_id AND f.id = r.version_id) END, false) AS ids) AS barred
      CROSS JOIN LATERAL (SELECT e AS step FROM jsonb_array_elements(r.step_plan) AS e
        WHERE (e ->> 'step_no')::integer = r.current_step) AS s
      CROSS JOIN LATERAL unnest(app.approval_step_candidates(r.workspace_id, s.step)) AS c
      WHERE r.state = 'open' AND NOT c = ANY (barred.ids)
        AND NOT EXISTS (SELECT 1 FROM app.approval_decisions AS d WHERE d.workspace_id = r.workspace_id
          AND d.request_id = r.id AND d.step_no = r.current_step AND d.cycle = r.cycle
          AND d.decider_kind = 'member' AND d.decider_id = c
          AND d.decision IN ('approve', 'request_changes', 'reject'));
  ELSE
    post := notice_people.subject_id;
  END IF;
  RETURN QUERY
    WITH wanted AS (
      SELECT m.user_id AS who FROM app.workspace_members AS m JOIN app.roles AS r ON r.id = m.role_id
        WHERE m.workspace_id = notice_people.workspace_id AND m.status = 'active'
          AND (CASE WHEN notice_people.kind IN ('token_expiry', 'reconnect_deadline', 'channel_at_risk')
              THEN 'channels.manage' ELSE 'settings.manage' END) = ANY (r.permissions)
          AND (channel_known OR (post IS NOT NULL AND notice_people.kind IN ('needs_human', 'unverified'))
            OR (feed_creator IS NOT NULL AND NOT creator_member))
      UNION
      -- A post is its author's, or the person's an agent wrote it for.
      SELECT app.acting_user(CASE WHEN p.author_kind = 'service' THEN p.origin_principal ELSE p.author_id END)
        FROM app.posts AS p
        WHERE p.workspace_id = notice_people.workspace_id AND p.id = post
          AND notice_people.kind IN ('needs_human', 'unverified', 'held_media', 'drafts_day_30')
      UNION
      -- A published post is told to its author, or to the person an agent wrote it for, and to nobody else.
      SELECT m.user_id FROM app.posts AS p
        JOIN app.workspace_members AS m ON m.workspace_id = p.workspace_id
          AND m.user_id = CASE WHEN p.author_kind = 'user' THEN p.author_id
            ELSE app.acting_user(p.origin_principal) END
        JOIN app.roles AS r ON r.id = m.role_id
        WHERE notice_people.kind = 'post_published' AND p.workspace_id = notice_people.workspace_id
          AND p.id = post AND m.status = 'active' AND 'posts.view' = ANY (r.permissions)
      UNION
      SELECT feed_creator WHERE creator_member
      UNION
      SELECT unnest(approvers))
    SELECT u.id, u.email, coalesce(pr.locale, 'en') FROM wanted AS w
      JOIN auth."user" AS u ON u.id = w.who
      JOIN app.workspace_members AS m ON m.workspace_id = notice_people.workspace_id AND m.user_id = u.id
        AND m.status = 'active'
      LEFT JOIN app.user_profiles AS pr ON pr.user_id = u.id
      WHERE NOT app.user_suspended(u.id)
      ORDER BY u.id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.notice_people(workspace_id uuid, kind text, subject_id uuid) OWNER TO shoutory_definer;

-- The targets a published notice is about, marked in the transaction that writes it: targets are locked before
-- notices are written, and in one order.
CREATE FUNCTION app.notice_published_done(p_workspace_id uuid, p_post_id uuid, p_level text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM app.ledger_caller();
  PERFORM set_config('app.job_purpose', 'notice_published_done', true);
  UPDATE app.post_variants AS v SET notice_next_at = 'infinity'
    WHERE v.workspace_id = p_workspace_id AND v.id IN (SELECT x.id FROM app.post_variants AS x
      WHERE x.workspace_id = p_workspace_id AND x.post_id = p_post_id AND x.schedule_state = 'settled'
        AND x.published_at IS NOT NULL AND x.notice_next_at IS DISTINCT FROM 'infinity'
        AND 'd' || extract(epoch FROM x.due_at)::bigint = p_level
      ORDER BY x.id FOR UPDATE);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.notice_published_done(p_workspace_id uuid, p_post_id uuid, p_level text) OWNER TO shoutory_definer;

CREATE FUNCTION app.notice_recipients(workspace_id uuid, kind text, subject_id uuid) RETURNS TABLE(user_id uuid, email text, locale text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
BEGIN
  PERFORM app.ledger_caller();
  RETURN QUERY SELECT * FROM app.notice_people(notice_recipients.workspace_id, notice_recipients.kind,
    notice_recipients.subject_id);
END
$$;

ALTER FUNCTION app.notice_recipients(workspace_id uuid, kind text, subject_id uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.notification_delivery_claim(p_limit integer) RETURNS TABLE(id uuid, workspace_id uuid, target_id uuid, target_kind text, target_name text, event_group text, subject_id uuid, level text, attempts integer)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM app.ledger_caller();
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'notification_delivery: the limit is not valid' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'notification_delivery_claim', true);
  UPDATE app.notification_deliveries AS d SET state = 'failed', claimed_until = NULL, last_error_code = 'claim_lapsed'
    WHERE d.state = 'sending' AND d.claimed_until < clock_timestamp();
  RETURN QUERY
    WITH due AS (
      SELECT d.id, row_number() OVER (PARTITION BY d.target_id ORDER BY d.next_attempt_at, d.id) AS place
        FROM app.notification_deliveries AS d
        WHERE d.state = 'pending' AND d.next_attempt_at <= clock_timestamp()
          AND NOT EXISTS (SELECT 1 FROM app.notification_deliveries AS s WHERE s.target_id = d.target_id
            AND s.state = 'sending' AND s.claimed_until >= clock_timestamp())),
    picked AS (
      SELECT d.id FROM app.notification_deliveries AS d JOIN due ON due.id = d.id WHERE due.place <= 5
        ORDER BY d.next_attempt_at, d.id LIMIT p_limit FOR UPDATE OF d SKIP LOCKED),
    moved AS (
      UPDATE app.notification_deliveries AS d SET state = 'sending', attempts = d.attempts + 1,
          claimed_until = clock_timestamp() + interval '1 minute'
        FROM picked WHERE d.id = picked.id
        RETURNING d.id, d.workspace_id, d.target_id, d.kind, d.subject_id, d.level, d.attempts)
    SELECT m.id, m.workspace_id, m.target_id, t.kind, t.name, g.event_group, m.subject_id, m.level, m.attempts
      FROM moved AS m
      JOIN app.notification_targets AS t ON t.workspace_id = m.workspace_id AND t.id = m.target_id
      JOIN app.notification_kind_groups AS g ON g.kind = m.kind
      ORDER BY m.id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.notification_delivery_claim(p_limit integer) OWNER TO shoutory_definer;

CREATE FUNCTION app.notification_delivery_mark(p_id uuid, p_attempt integer, p_outcome text, p_cause text, p_retry_after integer) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $_$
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
$_$;

ALTER FUNCTION app.notification_delivery_mark(p_id uuid, p_attempt integer, p_outcome text, p_cause text, p_retry_after integer) OWNER TO shoutory_definer;

CREATE FUNCTION app.notification_digest_schedule_set(p_ws uuid, p_frequency text, p_local_time time without time zone, p_tz text) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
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
    RAISE EXCEPTION 'notification_preference: unknown_zone' USING ERRCODE = 'SH422';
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

ALTER FUNCTION app.notification_digest_schedule_set(p_ws uuid, p_frequency text, p_local_time time without time zone, p_tz text) OWNER TO shoutory_definer;

CREATE FUNCTION app.notification_events_after(p_ws uuid, after_xid xid8, after_id uuid, lim integer) RETURNS TABLE(xid text, id uuid, kind text, horizon text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  read_horizon xid8 := pg_snapshot_xmin(pg_current_snapshot());
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL OR p_ws IS NULL
     OR NOT (p_ws = ANY (app.ws_ids())) THEN
    RAISE EXCEPTION 'notification: refused' USING ERRCODE = '42501';
  END IF;
  IF lim IS NULL OR lim NOT BETWEEN 1 AND 500 OR after_xid IS NULL OR after_id IS NULL THEN
    RAISE EXCEPTION 'notification: the limit is 1 to 500 and the cursor is whole' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'notification_events_after', true);
  IF NOT EXISTS (SELECT 1 FROM app.workspace_members AS m WHERE m.workspace_id = p_ws AND m.user_id = caller
      AND m.status = 'active') THEN
    RAISE EXCEPTION 'notification: refused' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT n.xid::text, n.id, n.kind, NULL::text FROM app.notifications AS n
      WHERE n.workspace_id = p_ws AND n.user_id = caller AND n.xid IS NOT NULL AND n.in_app
        AND (n.xid, n.id) > (notification_events_after.after_xid, notification_events_after.after_id)
        AND n.xid < read_horizon
      ORDER BY n.xid, n.id LIMIT notification_events_after.lim;
  RETURN QUERY SELECT NULL::text, NULL::uuid, NULL::text, read_horizon::text;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.notification_events_after(p_ws uuid, after_xid xid8, after_id uuid, lim integer) OWNER TO shoutory_definer;

CREATE FUNCTION app.notification_events_since(after_xid xid8, after_id uuid, lim integer) RETURNS TABLE(xid text, id uuid, workspace_id uuid, user_id uuid, kind text, created_at timestamp with time zone, horizon text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  read_horizon xid8 := pg_snapshot_xmin(pg_current_snapshot());
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'job' OR prior IS DISTINCT FROM 'calendar_events' THEN
    RAISE EXCEPTION 'notification: refused' USING ERRCODE = '42501';
  END IF;
  IF lim IS NULL OR lim NOT BETWEEN 1 AND 500 OR after_xid IS NULL OR after_id IS NULL THEN
    RAISE EXCEPTION 'notification: the limit is 1 to 500 and the cursor is whole' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'notification_events_since', true);
  RETURN QUERY
    SELECT n.xid::text, n.id, n.workspace_id, n.user_id, n.kind, n.created_at, NULL::text
      FROM app.notifications AS n
      WHERE n.xid IS NOT NULL AND n.in_app
        AND (n.xid, n.id) > (notification_events_since.after_xid, notification_events_since.after_id)
        AND n.xid < read_horizon
      ORDER BY n.xid, n.id LIMIT notification_events_since.lim;
  RETURN QUERY SELECT NULL::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::timestamptz,
    read_horizon::text;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.notification_events_since(after_xid xid8, after_id uuid, lim integer) OWNER TO shoutory_definer;

CREATE FUNCTION app.notification_fan_out(p_type text, p_outbox_id uuid, p_ws uuid, p_payload jsonb) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $_$
#variable_conflict use_column
DECLARE
  prior text := current_setting('app.job_purpose', true);
  shape constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  code constant text := '^[a-z_]{1,64}$';
  request_id uuid := CASE WHEN p_payload ->> 'request_id' ~ shape THEN (p_payload ->> 'request_id')::uuid END;
  operation_id uuid := CASE WHEN p_payload ->> 'operation_id' ~ shape THEN (p_payload ->> 'operation_id')::uuid END;
  variant_id uuid := CASE WHEN p_payload ->> 'variant_id' ~ shape THEN (p_payload ->> 'variant_id')::uuid END;
  actor_id uuid := CASE WHEN p_payload ->> 'actor_id' ~ shape THEN (p_payload ->> 'actor_id')::uuid END;
  reason text := CASE WHEN p_payload ->> 'reason' ~ code THEN p_payload ->> 'reason' END;
  held_post uuid := CASE WHEN p_payload ->> 'post_id' ~ shape THEN (p_payload ->> 'post_id')::uuid END;
  source uuid := p_outbox_id;
  req record;
  op record;
  post uuid;
  author uuid;
  barred uuid[];
  step jsonb;
  channel_name text;
  to_author boolean := true;
  to_admins boolean := false;
  to_candidates boolean := false;
  to_owners boolean := false; -- everyone holding the admin codes, an organization admin included
  to_developers boolean := false;
  endpoint_id uuid := CASE WHEN p_payload ->> 'endpoint_id' ~ shape THEN (p_payload ->> 'endpoint_id')::uuid END;
  subject uuid;
  made_kind text;
  made_level text;
  made_vars jsonb := '{}';
  recipients uuid[] := '{}';
  fresh uuid[] := '{}';
  grouped record;
  written integer := 0;
BEGIN
  PERFORM app.ledger_caller();
  PERFORM set_config('app.job_purpose', 'notification_fan_out', true);
  IF p_type IS NULL OR p_outbox_id IS NULL OR p_ws IS NULL OR jsonb_typeof(p_payload) IS DISTINCT FROM 'object'
     OR p_type NOT IN ('approval.requested', 'approval.decided', 'approval.undone', 'approval.admission_blocked',
       'approval.grant_revoked', 'approval.invalidated', 'approval.manifest_changed', 'approval.withdrawn',
       'approval.no_eligible_approver', 'operation.failed', 'operation.late_evidence', 'operation.missed',
       'post.edit_failed', 'post.delete_failed', 'post.held_by_client', 'webhook.disabled') THEN
    RAISE EXCEPTION 'notification_fan_out: the type, the row or the payload is not valid' USING ERRCODE = '22023';
  END IF;
  IF p_type = 'webhook.disabled' THEN
    SELECT e.id INTO subject FROM app.webhook_endpoints AS e WHERE e.workspace_id = p_ws AND e.id = endpoint_id;
    IF FOUND THEN
      made_kind := 'webhook_disabled';
      made_level := 'disabled';
      to_author := false;
      to_developers := true;
    END IF;
  ELSIF p_type = 'post.held_by_client' THEN
    SELECT p.id INTO post FROM app.posts AS p WHERE p.workspace_id = p_ws AND p.id = held_post;
    IF FOUND THEN
      subject := post;
      made_kind := 'client_hold';
      made_level := 'held';
      made_vars := jsonb_build_object('post_id', post);
    END IF;
  ELSIF p_type LIKE 'operation.%' OR p_type IN ('post.edit_failed', 'post.delete_failed') THEN
    SELECT o.id, o.variant_id, v.post_id, o.kind, left(o.reason_code, 64) AS reason_code, c.display_name INTO op
      FROM app.operations AS o
      JOIN app.post_variants AS v ON v.workspace_id = o.workspace_id AND v.id = o.variant_id
      LEFT JOIN app.channels AS c ON c.workspace_id = o.workspace_id AND c.id = o.channel_id
      WHERE o.workspace_id = p_ws AND o.id = operation_id;
    -- A send that failed beside a published send of the same part failed nobody: the post is out.
    IF FOUND AND NOT (p_type = 'operation.failed' AND EXISTS (SELECT 1 FROM app.operations AS mine
        JOIN app.operations AS other ON other.workspace_id = mine.workspace_id AND other.variant_id = mine.variant_id
          AND other.part_index = mine.part_index AND other.kind = 'publish' AND other.id <> mine.id
          AND other.state = 'published'
        WHERE mine.workspace_id = p_ws AND mine.id = op.id AND mine.kind = 'publish')) THEN
      subject := op.id;
      post := op.post_id;
      -- A failed edit or delete is told as any failed operation is.
      made_level := CASE WHEN p_type LIKE 'post.%' THEN 'failed' ELSE substr(p_type, 11) END;
      made_kind := 'operation_' || made_level;
      channel_name := left(op.display_name, 128);
      made_vars := jsonb_strip_nulls(jsonb_build_object('post_id', post, 'variant_id', op.variant_id,
        'name', channel_name, 'reason', CASE WHEN op.reason_code ~ code THEN op.reason_code END,
        -- A failed edit or delete leaves the post on the channel, so it is told in other words than a send.
        'operation_kind', nullif(op.kind, 'publish'),
        'replacement_stopped', CASE WHEN p_payload -> 'replacement_stopped' = 'true'::jsonb THEN true END));
    END IF;
  ELSIF p_type IN ('approval.admission_blocked', 'approval.grant_revoked') THEN
    SELECT v.post_id INTO post FROM app.post_variants AS v WHERE v.workspace_id = p_ws AND v.id = variant_id;
    IF FOUND THEN
      subject := post;
      made_kind := CASE p_type WHEN 'approval.admission_blocked' THEN 'approval_blocked' ELSE 'approval_grant_revoked' END;
      made_level := CASE WHEN p_type = 'approval.grant_revoked' THEN left(coalesce(reason, 'revoked'), 16) ELSE 'blocked' END;
      made_vars := jsonb_build_object('post_id', post, 'variant_id', variant_id);
    END IF;
  ELSE
    SELECT x.id, x.post_id, x.version_id, x.state, x.current_step, x.cycle, x.step_plan, x.kind, x.requested_by INTO req
      FROM app.approval_requests AS x WHERE x.workspace_id = p_ws AND x.id = request_id;
    IF FOUND THEN
      subject := req.id;
      post := req.post_id;
      made_vars := jsonb_build_object('post_id', post, 'request_id', req.id);
      IF p_type = 'approval.requested'
         OR (p_type = 'approval.decided' AND p_payload ->> 'outcome' = 'recorded') THEN
        to_author := false;
        to_candidates := req.state = 'open';
        made_kind := CASE p_type WHEN 'approval.requested' THEN 'approval_requested' ELSE 'approval_progress' END;
        made_level := CASE p_type WHEN 'approval.requested' THEN 'requested' ELSE 'recorded' END;
        IF req.kind = 'budget' THEN
          to_candidates := false;
          to_owners := req.state = 'open';
          made_kind := 'agent_budget_request';
        END IF;
      ELSIF p_type = 'approval.decided' AND p_payload ->> 'outcome' IN ('approved', 'rejected', 'changes_requested') THEN
        made_kind := 'approval_' || (p_payload ->> 'outcome');
        made_level := CASE WHEN p_payload ->> 'outcome' = 'changes_requested' THEN 'changes' ELSE p_payload ->> 'outcome' END;
        made_vars := made_vars || jsonb_build_object('outcome', p_payload ->> 'outcome');
      ELSIF p_type = 'approval.no_eligible_approver' THEN
        to_author := false;
        to_admins := true;
        made_kind := 'approval_no_approver';
        made_level := 'none';
      ELSIF p_type = 'approval.withdrawn' THEN
        made_kind := 'approval_withdrawn';
        made_level := 'withdrawn';
        made_vars := made_vars || jsonb_strip_nulls(jsonb_build_object('reason', reason));
      ELSIF p_type IN ('approval.undone', 'approval.invalidated', 'approval.manifest_changed') THEN
        made_kind := 'approval_' || substr(p_type, 10);
        made_level := left(coalesce(reason, substr(p_type, 10)), 16);
        IF p_type = 'approval.undone' AND p_payload ->> 'step_no' ~ '^[0-9]{1,4}$' THEN
          made_vars := made_vars || jsonb_build_object('step_no', (p_payload ->> 'step_no')::integer);
        END IF;
      END IF;
    END IF;
  END IF;
  IF subject IS NULL OR made_kind IS NULL THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN 0;
  END IF;
  SELECT g.event_group, g.default_in_app, g.default_email INTO grouped FROM app.notification_kind_groups AS g
    WHERE g.kind = made_kind;
  -- The events one change wrote for the channels of a post name one source, so the unique keys keep one notice.
  IF p_type = 'approval.grant_revoked' AND p_payload ? 'changed_at' THEN
    source := md5(p_ws::text || post::text || (p_payload ->> 'changed_at'))::uuid;
  END IF;
  INSERT INTO app.notification_deliveries (workspace_id, target_id, source_outbox_id, kind, subject_id, level)
    SELECT p_ws, t.id, source, made_kind, subject, made_level FROM app.notification_targets AS t
      WHERE t.workspace_id = p_ws AND grouped.event_group = ANY (t.event_groups) AND t.off_since IS NULL
    ON CONFLICT (workspace_id, target_id, source_outbox_id) WHERE source_outbox_id IS NOT NULL DO NOTHING;
  -- A post is its author's, or the person's an agent wrote it for.
  SELECT app.acting_user(CASE WHEN p.author_kind = 'service' THEN p.origin_principal ELSE p.author_id END)
    INTO author FROM app.posts AS p WHERE p.workspace_id = p_ws AND p.id = post;
  -- A held post nobody is there to answer for is told to the admins.
  IF p_type IN ('approval.admission_blocked', 'post.held_by_client') THEN
    to_admins := app.user_suspended(author) OR NOT EXISTS (SELECT 1 FROM app.workspace_members AS m
      WHERE m.workspace_id = p_ws AND m.user_id = author AND m.status = 'active');
    to_author := NOT to_admins;
  END IF;
  -- For a waiting edit, a person and their agents are one: what their agent ended, they ended.
  IF p_type = 'approval.withdrawn' THEN
    IF req.kind = 'edit' THEN
      actor_id := app.acting_user(actor_id);
    END IF;
  END IF;
  IF to_author AND author IS NOT NULL AND (p_type <> 'approval.withdrawn' OR actor_id IS DISTINCT FROM author) THEN
    recipients := ARRAY[author];
  END IF;
  -- A withdrawn edit is also told to the person who asked for it, unless they or their agent ended it.
  IF p_type = 'approval.withdrawn' THEN
    IF req.kind = 'edit' AND app.acting_user(req.requested_by) IS DISTINCT FROM actor_id THEN
      recipients := recipients || app.acting_user(req.requested_by);
    END IF;
  END IF;
  IF to_admins THEN
    recipients := ARRAY(SELECT m.user_id FROM app.workspace_members AS m JOIN app.roles AS r ON r.id = m.role_id
      WHERE m.workspace_id = p_ws AND m.status = 'active'
        AND (CASE WHEN grouped.event_group = 'channel_access' THEN 'channels.manage' ELSE 'settings.manage' END)
          = ANY (r.permissions));
  ELSIF to_owners THEN
    recipients := ARRAY(SELECT m.user_id FROM app.workspace_members AS m
      WHERE m.workspace_id = p_ws AND m.status = 'active'
        AND app.admin_codes() <@ app.member_permissions(p_ws, m.user_id));
  ELSIF to_developers THEN
    recipients := ARRAY(SELECT m.user_id FROM app.workspace_members AS m
      WHERE m.workspace_id = p_ws AND m.status = 'active'
        AND 'developers.manage' = ANY (app.member_permissions(p_ws, m.user_id)));
  ELSIF to_candidates THEN
    SELECT e INTO step FROM jsonb_array_elements(req.step_plan) AS e WHERE (e ->> 'step_no')::integer = req.current_step;
    barred := app.approval_barred(p_ws, post, CASE WHEN req.kind IN ('edit', 'delete') THEN req.requested_by
      ELSE (SELECT f.created_by FROM app.post_versions AS f
        WHERE f.workspace_id = p_ws AND f.id = req.version_id) END, false);
    recipients := ARRAY(SELECT c FROM unnest(CASE WHEN step IS NULL THEN '{}'::uuid[]
        ELSE app.approval_step_candidates(p_ws, step) END) AS c
      WHERE NOT c = ANY (barred)
        AND NOT EXISTS (SELECT 1 FROM app.approval_decisions AS d WHERE d.workspace_id = p_ws
          AND d.request_id = req.id AND d.step_no = req.current_step AND d.cycle = req.cycle
          AND d.decider_kind = 'member' AND d.decider_id = c
          AND d.decision IN ('approve', 'request_changes', 'reject')));
  END IF;
  -- Whoever wrote the post, or stands behind the agent that did, is told too that it will not go out.
  IF p_type = 'approval.no_eligible_approver' THEN
    SELECT app.acting_user(CASE WHEN p.author_kind = 'service' THEN p.origin_principal ELSE p.author_id END)
      INTO author FROM app.posts AS p WHERE p.workspace_id = p_ws AND p.id = post;
    recipients := ARRAY(SELECT DISTINCT r FROM unnest(recipients || author) AS r WHERE r IS NOT NULL);
  END IF;
  WITH made AS (
    INSERT INTO app.notifications (workspace_id, user_id, kind, subject_id, level, vars, source_outbox_id, xid, in_app)
      SELECT p_ws, w.user_id, made_kind, subject, made_level, made_vars, source, pg_current_xact_id(),
          coalesce((SELECT q.enabled FROM app.notification_preferences AS q WHERE q.workspace_id = p_ws
            AND q.member_id = w.id AND q.event_type = grouped.event_group AND q.channel = 'in_app'),
            grouped.default_in_app)
        FROM app.workspace_members AS w
        WHERE w.workspace_id = p_ws AND w.user_id = ANY (recipients) AND w.status = 'active'
          AND NOT app.user_suspended(w.user_id)
      ON CONFLICT (workspace_id, user_id, source_outbox_id) WHERE source_outbox_id IS NOT NULL DO NOTHING
      RETURNING user_id)
  SELECT coalesce(array_agg(made.user_id), '{}') INTO fresh FROM made;
  written := coalesce(array_length(fresh, 1), 0);
  INSERT INTO app.email_outbox (id, workspace_id, recipient, template, locale, vars)
    SELECT uuidv7(), p_ws, u.email, made_kind, coalesce(p.locale, 'en'),
        jsonb_strip_nulls(jsonb_build_object('level', made_level, 'name', channel_name,
          'operation_kind', made_vars -> 'operation_kind', 'replacement_stopped', made_vars -> 'replacement_stopped',
          'post_id', made_vars -> 'post_id', 'request_id', made_vars -> 'request_id',
          'endpoint_id', CASE WHEN made_kind = 'webhook_disabled' THEN subject END))
      FROM unnest(fresh) AS f
      JOIN auth."user" AS u ON u.id = f
      JOIN app.workspace_members AS w ON w.workspace_id = p_ws AND w.user_id = f
      LEFT JOIN app.user_profiles AS p ON p.user_id = u.id
      WHERE coalesce((SELECT q.enabled FROM app.notification_preferences AS q WHERE q.workspace_id = p_ws
        AND q.member_id = w.id AND q.event_type = grouped.event_group AND q.channel = 'email'), grouped.default_email);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN written;
END
$_$;

ALTER FUNCTION app.notification_fan_out(p_type text, p_outbox_id uuid, p_ws uuid, p_payload jsonb) OWNER TO shoutory_definer;

CREATE FUNCTION app.notification_mark_all_read(p_ws uuid, p_up_to timestamp with time zone, p_snapshot pg_snapshot) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  changed integer;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL OR p_ws IS NULL OR p_up_to IS NULL
     OR p_snapshot IS NULL THEN
    RAISE EXCEPTION 'notification: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'notification_mark_read', true);
  IF NOT EXISTS (SELECT 1 FROM app.workspace_members AS m WHERE m.workspace_id = p_ws AND m.user_id = caller
      AND m.status = 'active') THEN
    RAISE EXCEPTION 'notification: refused' USING ERRCODE = '42501';
  END IF;
  WITH marked AS (
    UPDATE app.notifications AS n SET read_at = clock_timestamp()
      WHERE n.workspace_id = p_ws AND n.user_id = caller AND n.read_at IS NULL AND n.in_app
        AND CASE WHEN n.xid IS NULL THEN date_trunc('milliseconds', n.created_at) <= p_up_to
          ELSE pg_visible_in_snapshot(n.xid, p_snapshot) END
      RETURNING n.kind, n.subject_id)
  SELECT count(*)::integer INTO changed FROM (SELECT DISTINCT kind, subject_id FROM marked) AS items;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN changed;
END
$$;

ALTER FUNCTION app.notification_mark_all_read(p_ws uuid, p_up_to timestamp with time zone, p_snapshot pg_snapshot) OWNER TO shoutory_definer;

CREATE FUNCTION app.notification_mark_read(p_ws uuid, p_id uuid) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  changed integer;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL OR p_ws IS NULL OR p_id IS NULL THEN
    RAISE EXCEPTION 'notification: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', 'notification_mark_read', true);
  IF NOT EXISTS (SELECT 1 FROM app.workspace_members AS m WHERE m.workspace_id = p_ws AND m.user_id = caller
      AND m.status = 'active') THEN
    RAISE EXCEPTION 'notification: refused' USING ERRCODE = '42501';
  END IF;
  UPDATE app.notifications AS n SET read_at = clock_timestamp()
    FROM app.notifications AS mine
    WHERE mine.workspace_id = p_ws AND mine.user_id = caller AND mine.id = p_id AND mine.in_app
      AND n.workspace_id = p_ws AND n.user_id = caller AND n.kind = mine.kind AND n.subject_id = mine.subject_id
      AND n.created_at <= mine.created_at AND n.read_at IS NULL;
  changed := CASE WHEN FOUND THEN 1 ELSE 0 END;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN changed;
END
$$;

ALTER FUNCTION app.notification_mark_read(p_ws uuid, p_id uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.notification_preference_set(p_ws uuid, p_group text, p_channel text, p_enabled boolean) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  caller constant uuid := app.principal_id();
  member uuid;
BEGIN
  IF app.principal_kind() IS DISTINCT FROM 'user' OR caller IS NULL OR p_ws IS NULL THEN
    RAISE EXCEPTION 'notification_preference: refused' USING ERRCODE = '42501';
  END IF;
  IF p_group IS NULL OR p_group NOT IN ('approval_requests', 'approval_results', 'published', 'post_failed',
       'post_missed', 'post_held', 'needs_check', 'channel_access', 'feed_stopped', 'webhooks')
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

ALTER FUNCTION app.notification_preference_set(p_ws uuid, p_group text, p_channel text, p_enabled boolean) OWNER TO shoutory_definer;

CREATE FUNCTION app.notification_preferences_read(p_ws uuid) RETURNS TABLE(event_group text, in_app boolean, email boolean, digest boolean, default_in_app boolean, default_email boolean, default_digest boolean)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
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
      ORDER BY array_position(ARRAY['approval_requests', 'approval_results', 'published', 'post_failed', 'post_missed',
        'post_held','needs_check', 'channel_access', 'feed_stopped', 'webhooks'], g.event_group);
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.notification_preferences_read(p_ws uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.notification_target_delete(p_ws uuid, p_id uuid) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  gone integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'notification_target_delete', true);
  PERFORM app.credential_caller(p_ws, 'settings.manage');
  DELETE FROM app.notification_targets AS t WHERE t.workspace_id = p_ws AND t.id = p_id;
  GET DIAGNOSTICS gone = ROW_COUNT;
  IF gone = 0 THEN
    RAISE EXCEPTION 'notification_target: refused' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN true;
END
$$;

ALTER FUNCTION app.notification_target_delete(p_ws uuid, p_id uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.notification_target_open(workspace_id uuid, target_id uuid) RETURNS TABLE(id uuid, kind text, generation integer, secret_format_version integer, secret_key_id text, secret_iv bytea, secret_ciphertext bytea, secret_auth_tag bytea, secret_wrap_iv bytea, secret_wrap_tag bytea, secret_wrapped_dek bytea, salt bytea)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  PERFORM set_config('app.job_purpose', 'notification_target_open', true);
  PERFORM app.credential_caller(notification_target_open.workspace_id, 'settings.manage');
  RETURN QUERY
    SELECT t.id, t.kind, t.generation, t.secret_format_version, t.secret_key_id, t.secret_iv, t.secret_ciphertext,
        t.secret_auth_tag, t.secret_wrap_iv, t.secret_wrap_tag, t.secret_wrapped_dek, s.salt
      FROM app.notification_targets AS t
      LEFT JOIN app.workspace_key_salts AS s ON s.workspace_id = t.workspace_id
      WHERE t.workspace_id = notification_target_open.workspace_id AND t.id = notification_target_open.target_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.notification_target_open(workspace_id uuid, target_id uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.notification_target_save(p_ws uuid, p_id uuid, p_kind text, p_name text, p_groups text[], p_generation integer, p_format_version integer, p_key_id text, p_iv bytea, p_ciphertext bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  held record;
BEGIN
  PERFORM set_config('app.job_purpose', 'notification_target_save', true);
  PERFORM app.credential_caller(p_ws, 'settings.manage');
  IF p_id IS NULL OR p_kind IS NULL OR p_kind NOT IN ('slack', 'discord', 'telegram') OR p_name IS NULL
     OR char_length(p_name) NOT BETWEEN 1 AND 60 OR p_groups IS NULL OR p_generation IS NULL THEN
    RAISE EXCEPTION 'notification_target: the kind, the name or the groups are not valid' USING ERRCODE = '22023';
  END IF;
  PERFORM 1 FROM app.workspaces AS w WHERE w.id = p_ws FOR NO KEY UPDATE;
  SELECT t.kind, t.generation INTO held FROM app.notification_targets AS t
    WHERE t.workspace_id = p_ws AND t.id = p_id FOR UPDATE;
  IF NOT FOUND THEN
    IF p_generation <> 1 THEN
      RAISE EXCEPTION 'notification_target: version_changed' USING ERRCODE = 'SH409';
    END IF;
    IF (SELECT count(*) FROM app.notification_targets AS t WHERE t.workspace_id = p_ws) >= 10 THEN
      RAISE EXCEPTION 'notification_target: notification_target_cap' USING ERRCODE = '54000';
    END IF;
    INSERT INTO app.notification_targets (id, workspace_id, kind, name, event_groups, generation,
        secret_format_version, secret_key_id, secret_iv, secret_ciphertext, secret_auth_tag, secret_wrap_iv,
        secret_wrap_tag, secret_wrapped_dek)
      VALUES (p_id, p_ws, p_kind, p_name, p_groups, p_generation, p_format_version, p_key_id, p_iv, p_ciphertext,
        p_auth_tag, p_wrap_iv, p_wrap_tag, p_wrapped_dek);
  ELSE
    IF held.kind <> p_kind THEN
      RAISE EXCEPTION 'notification_target: target_wrong_state' USING ERRCODE = 'SH422';
    END IF;
    IF held.generation + 1 <> p_generation THEN
      RAISE EXCEPTION 'notification_target: version_changed' USING ERRCODE = 'SH409';
    END IF;
    UPDATE app.notification_targets AS t SET name = p_name, event_groups = p_groups, generation = p_generation,
        secret_format_version = p_format_version, secret_key_id = p_key_id, secret_iv = p_iv,
        secret_ciphertext = p_ciphertext, secret_auth_tag = p_auth_tag, secret_wrap_iv = p_wrap_iv,
        secret_wrap_tag = p_wrap_tag, secret_wrapped_dek = p_wrapped_dek, consecutive_failures = 0,
        failing_since = NULL, last_error_code = NULL, off_since = NULL, updated_at = clock_timestamp()
      WHERE t.workspace_id = p_ws AND t.id = p_id;
  END IF;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN p_generation;
END
$$;

ALTER FUNCTION app.notification_target_save(p_ws uuid, p_id uuid, p_kind text, p_name text, p_groups text[], p_generation integer, p_format_version integer, p_key_id text, p_iv bytea, p_ciphertext bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea) OWNER TO shoutory_definer;

CREATE FUNCTION app.notification_targets_reseal_batch(lim integer, active_key_id text, after_id uuid) RETURNS TABLE(id uuid, workspace_id uuid, generation integer, secret_format_version integer, secret_key_id text, secret_iv bytea, secret_ciphertext bytea, secret_auth_tag bytea, secret_wrap_iv bytea, secret_wrap_tag bytea, secret_wrapped_dek bytea, salt bytea)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
BEGIN
  IF lim IS NULL OR lim NOT BETWEEN 1 AND 500 OR notification_targets_reseal_batch.active_key_id IS NULL THEN
    RAISE EXCEPTION 'notification_targets_reseal_batch refuses this limit or key id' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.job_purpose', 'notification_targets_reseal_batch', true);
  RETURN QUERY
    SELECT t.id, t.workspace_id, t.generation, t.secret_format_version, t.secret_key_id, t.secret_iv,
        t.secret_ciphertext, t.secret_auth_tag, t.secret_wrap_iv, t.secret_wrap_tag, t.secret_wrapped_dek, s.salt
      FROM app.notification_targets AS t
      LEFT JOIN app.workspace_key_salts AS s ON s.workspace_id = t.workspace_id
      WHERE t.secret_key_id <> notification_targets_reseal_batch.active_key_id AND (after_id IS NULL OR t.id > after_id)
      ORDER BY t.id LIMIT lim;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

ALTER FUNCTION app.notification_targets_reseal_batch(lim integer, active_key_id text, after_id uuid) OWNER TO shoutory_definer;

CREATE FUNCTION app.notification_targets_reseal_write(p_id uuid, p_generation integer, p_ciphertext bytea, p_iv bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_key_id text, p_format_version integer) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  stored integer;
BEGIN
  PERFORM set_config('app.job_purpose', 'notification_targets_reseal_write', true);
  SELECT t.generation INTO stored FROM app.notification_targets AS t WHERE t.id = p_id FOR UPDATE;
  IF NOT FOUND OR stored <> p_generation THEN
    PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
    RETURN 'busy';
  END IF;
  UPDATE app.notification_targets AS t SET secret_ciphertext = p_ciphertext, secret_iv = p_iv,
      secret_auth_tag = p_auth_tag, secret_wrap_iv = p_wrap_iv, secret_wrap_tag = p_wrap_tag,
      secret_wrapped_dek = p_wrapped_dek, secret_key_id = p_key_id, secret_format_version = p_format_version,
      generation = p_generation + 1
    WHERE t.id = p_id;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
  RETURN 'resealed';
END
$$;

ALTER FUNCTION app.notification_targets_reseal_write(p_id uuid, p_generation integer, p_ciphertext bytea, p_iv bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_key_id text, p_format_version integer) OWNER TO shoutory_definer;

CREATE FUNCTION app.notifications_notify() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  PERFORM pg_notify('shoutory_events', '');
  RETURN NULL;
END
$$;

ALTER FUNCTION app.notifications_notify() OWNER TO shoutory_definer;

RESET ROLE;
CREATE TABLE app.digest_runs (
    id uuid DEFAULT uuidv7() NOT NULL,
    workspace_id uuid NOT NULL,
    member_id uuid NOT NULL,
    period_start timestamp with time zone NOT NULL,
    period_end timestamp with time zone NOT NULL,
    snapshot pg_snapshot NOT NULL,
    state text DEFAULT 'queued'::text NOT NULL,
    sent_at timestamp with time zone,
    email_outbox_id uuid,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT digest_runs_check CHECK ((period_end > period_start)),
    CONSTRAINT digest_runs_state_check CHECK ((state = ANY (ARRAY['queued'::text, 'sent'::text, 'failed'::text, 'empty'::text])))
);

ALTER TABLE ONLY app.digest_runs FORCE ROW LEVEL SECURITY;

ALTER TABLE app.digest_runs OWNER TO shoutory_owner;

CREATE TABLE app.notification_deliveries (
    id uuid DEFAULT uuidv7() NOT NULL,
    workspace_id uuid NOT NULL,
    target_id uuid NOT NULL,
    source_outbox_id uuid,
    kind text NOT NULL,
    subject_id uuid NOT NULL,
    level text NOT NULL,
    state text DEFAULT 'pending'::text NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    waits integer DEFAULT 0 NOT NULL,
    next_attempt_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    claimed_until timestamp with time zone,
    last_error_code text,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT notification_deliveries_attempts_check CHECK ((attempts >= 0)),
    CONSTRAINT notification_deliveries_last_error_code_check CHECK ((last_error_code ~ '^[a-z_]{1,40}$'::text)),
    CONSTRAINT notification_deliveries_level_check CHECK (((char_length(level) >= 1) AND (char_length(level) <= 16))),
    CONSTRAINT notification_deliveries_state_check CHECK ((state = ANY (ARRAY['pending'::text, 'sending'::text, 'sent'::text, 'failed'::text]))),
    CONSTRAINT notification_deliveries_waits_check CHECK ((waits >= 0))
);

ALTER TABLE ONLY app.notification_deliveries FORCE ROW LEVEL SECURITY;

ALTER TABLE app.notification_deliveries OWNER TO shoutory_owner;

CREATE TABLE app.notification_kind_groups (
    kind text NOT NULL,
    event_group text NOT NULL,
    default_in_app boolean NOT NULL,
    default_email boolean NOT NULL,
    default_digest boolean NOT NULL,
    CONSTRAINT notification_kind_groups_event_group_check CHECK ((event_group = ANY (ARRAY['approval_requests'::text, 'approval_results'::text, 'published'::text,'post_failed'::text, 'post_missed'::text, 'post_held'::text, 'needs_check'::text, 'channel_access'::text, 'feed_stopped'::text, 'webhooks'::text])))
);

ALTER TABLE ONLY app.notification_kind_groups FORCE ROW LEVEL SECURITY;

ALTER TABLE app.notification_kind_groups OWNER TO shoutory_owner;

CREATE TABLE app.notification_preferences (
    workspace_id uuid NOT NULL,
    member_id uuid NOT NULL,
    event_type text NOT NULL,
    channel text NOT NULL,
    enabled boolean NOT NULL,
    digest_frequency text,
    digest_local_time time without time zone,
    digest_tz text,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT notification_preferences_channel_check CHECK ((channel = ANY (ARRAY['in_app'::text, 'email'::text, 'digest'::text]))),
    CONSTRAINT notification_preferences_check CHECK (((event_type = 'digest_schedule'::text) = ((digest_frequency IS NOT NULL) AND (digest_local_time IS NOT NULL)))),
    CONSTRAINT notification_preferences_check1 CHECK (((event_type = 'digest_schedule'::text) OR (digest_tz IS NULL))),
    CONSTRAINT notification_preferences_check2 CHECK (((event_type <> 'digest_schedule'::text) OR (channel = 'digest'::text))),
    CONSTRAINT notification_preferences_digest_frequency_check CHECK ((digest_frequency = ANY (ARRAY['daily'::text, 'weekly'::text]))),
    CONSTRAINT notification_preferences_digest_tz_check CHECK (((char_length(digest_tz) >= 1) AND (char_length(digest_tz) <= 64))),
    CONSTRAINT notification_preferences_event_type_check CHECK ((event_type = ANY (ARRAY['approval_requests'::text, 'approval_results'::text, 'published'::text,'post_failed'::text, 'post_missed'::text, 'post_held'::text, 'needs_check'::text, 'channel_access'::text, 'feed_stopped'::text, 'webhooks'::text, 'digest_schedule'::text])))
);

ALTER TABLE ONLY app.notification_preferences FORCE ROW LEVEL SECURITY;

ALTER TABLE app.notification_preferences OWNER TO shoutory_owner;

CREATE TABLE app.notification_targets (
    id uuid DEFAULT uuidv7() NOT NULL,
    workspace_id uuid NOT NULL,
    kind text NOT NULL,
    name text NOT NULL,
    event_groups text[] NOT NULL,
    generation integer DEFAULT 1 NOT NULL,
    secret_format_version integer NOT NULL,
    secret_key_id text NOT NULL,
    secret_iv bytea NOT NULL,
    secret_ciphertext bytea NOT NULL,
    secret_auth_tag bytea NOT NULL,
    secret_wrap_iv bytea NOT NULL,
    secret_wrap_tag bytea NOT NULL,
    secret_wrapped_dek bytea NOT NULL,
    consecutive_failures integer DEFAULT 0 NOT NULL,
    failing_since timestamp with time zone,
    last_error_code text,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    -- Set by a restore that may have brought back an old address: nothing goes there until the target is saved again.
    off_since timestamp with time zone,
    CONSTRAINT notification_targets_consecutive_failures_check CHECK ((consecutive_failures >= 0)),
    CONSTRAINT notification_targets_event_groups_check CHECK ((event_groups <@ ARRAY['approval_requests'::text, 'approval_results'::text, 'post_failed'::text, 'post_missed'::text, 'post_held'::text, 'needs_check'::text, 'channel_access'::text, 'feed_stopped'::text, 'webhooks'::text])),
    CONSTRAINT notification_targets_generation_check CHECK ((generation >= 1)),
    CONSTRAINT notification_targets_kind_check CHECK ((kind = ANY (ARRAY['slack'::text, 'discord'::text, 'telegram'::text]))),
    CONSTRAINT notification_targets_last_error_code_check CHECK ((last_error_code ~ '^[a-z_]{1,40}$'::text)),
    CONSTRAINT notification_targets_name_check CHECK (((char_length(name) BETWEEN 1 AND 60) AND (name !~ '[[:cntrl:]]'::text))),
    CONSTRAINT notification_targets_secret_key_id_check CHECK ((secret_key_id ~ '^[a-z0-9-]{1,32}$'::text))
);

ALTER TABLE ONLY app.notification_targets FORCE ROW LEVEL SECURITY;

ALTER TABLE app.notification_targets OWNER TO shoutory_owner;

CREATE TABLE app.notifications (
    id uuid DEFAULT uuidv7() NOT NULL,
    workspace_id uuid NOT NULL,
    user_id uuid NOT NULL,
    kind text NOT NULL,
    subject_id uuid NOT NULL,
    level text NOT NULL,
    vars jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    read_at timestamp with time zone,
    source_outbox_id uuid,
    xid xid8,
    in_app boolean DEFAULT true NOT NULL,
    CONSTRAINT notifications_kind_check CHECK ((kind = ANY (ARRAY['token_expiry'::text, 'reconnect_deadline'::text, 'needs_human'::text, 'unverified'::text, 'held_media'::text, 'drafts_day_30'::text, 'feed_failing'::text, 'approval_requested'::text, 'agent_budget_request'::text, 'approval_progress'::text, 'approval_approved'::text, 'approval_rejected'::text, 'approval_changes_requested'::text, 'approval_undone'::text, 'approval_blocked'::text, 'approval_grant_revoked'::text, 'approval_invalidated'::text, 'approval_manifest_changed'::text, 'approval_withdrawn'::text, 'approval_no_approver'::text, 'operation_failed'::text, 'operation_late_evidence'::text, 'operation_missed'::text, 'target_failing'::text, 'webhook_disabled'::text, 'client_hold'::text, 'channel_at_risk'::text, 'post_published'::text, 'approval_reminder'::text]))),
    CONSTRAINT notifications_level_check CHECK (((char_length(level) >= 1) AND (char_length(level) <= 16))),
    CONSTRAINT notifications_vars_check CHECK (((jsonb_typeof(vars) = 'object'::text) AND (octet_length((vars)::text) <= 2048)))
);

ALTER TABLE ONLY app.notifications FORCE ROW LEVEL SECURITY;

ALTER TABLE app.notifications OWNER TO shoutory_owner;

ALTER TABLE ONLY app.digest_runs
    ADD CONSTRAINT digest_runs_period_key UNIQUE (workspace_id, member_id, period_start);

ALTER TABLE ONLY app.digest_runs
    ADD CONSTRAINT digest_runs_pkey PRIMARY KEY (id);

ALTER TABLE ONLY app.notification_deliveries
    ADD CONSTRAINT notification_deliveries_pkey PRIMARY KEY (id);

ALTER TABLE ONLY app.notification_kind_groups
    ADD CONSTRAINT notification_kind_groups_pkey PRIMARY KEY (kind);

ALTER TABLE ONLY app.notification_preferences
    ADD CONSTRAINT notification_preferences_pkey PRIMARY KEY (workspace_id, member_id, event_type, channel);

ALTER TABLE ONLY app.notification_targets
    ADD CONSTRAINT notification_targets_pkey PRIMARY KEY (id);

ALTER TABLE ONLY app.notification_targets
    ADD CONSTRAINT notification_targets_workspace_id_key UNIQUE (workspace_id, id);

ALTER TABLE ONLY app.notifications
    ADD CONSTRAINT notifications_pkey PRIMARY KEY (id);

CREATE UNIQUE INDEX notification_deliveries_outbox_key ON app.notification_deliveries USING btree (workspace_id, target_id, source_outbox_id) WHERE (source_outbox_id IS NOT NULL);

CREATE UNIQUE INDEX notification_deliveries_scan_key ON app.notification_deliveries USING btree (workspace_id, target_id, kind, subject_id, level) WHERE (source_outbox_id IS NULL);

CREATE UNIQUE INDEX notifications_outbox_key ON app.notifications USING btree (workspace_id, user_id, source_outbox_id) WHERE (source_outbox_id IS NOT NULL);

CREATE UNIQUE INDEX notifications_scan_key ON app.notifications USING btree (workspace_id, user_id, kind, subject_id, level) WHERE (source_outbox_id IS NULL);

CREATE TRIGGER notifications_notify_trigger AFTER INSERT ON app.notifications FOR EACH STATEMENT EXECUTE FUNCTION app.notifications_notify();

ALTER TABLE ONLY app.digest_runs
    ADD CONSTRAINT digest_runs_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES app.workspaces(id);

ALTER TABLE ONLY app.digest_runs
    ADD CONSTRAINT digest_runs_workspace_id_member_id_fkey FOREIGN KEY (workspace_id, member_id) REFERENCES app.workspace_members(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY app.notification_deliveries
    ADD CONSTRAINT notification_deliveries_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES app.workspaces(id);

ALTER TABLE ONLY app.notification_deliveries
    ADD CONSTRAINT notification_deliveries_workspace_id_target_id_fkey FOREIGN KEY (workspace_id, target_id) REFERENCES app.notification_targets(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY app.notification_preferences
    ADD CONSTRAINT notification_preferences_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES app.workspaces(id);

ALTER TABLE ONLY app.notification_preferences
    ADD CONSTRAINT notification_preferences_workspace_id_member_id_fkey FOREIGN KEY (workspace_id, member_id) REFERENCES app.workspace_members(workspace_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY app.notification_targets
    ADD CONSTRAINT notification_targets_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES app.workspaces(id);

ALTER TABLE ONLY app.notifications
    ADD CONSTRAINT notifications_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth."user"(id) ON DELETE CASCADE;

ALTER TABLE ONLY app.notifications
    ADD CONSTRAINT notifications_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES app.workspaces(id) ON DELETE CASCADE;

ALTER TABLE app.digest_runs ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.notification_deliveries ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.notification_kind_groups ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.notification_preferences ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.notification_targets ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.notifications ENABLE ROW LEVEL SECURITY;

CREATE POLICY notifications_own_rows ON app.notifications AS RESTRICTIVE FOR SELECT TO shoutory_app, shoutory_worker USING ((user_id = ( SELECT app.principal_id() AS principal_id)));

CREATE POLICY own_rows ON app.notification_preferences AS RESTRICTIVE FOR SELECT TO shoutory_app, shoutory_worker USING (((( SELECT app.principal_kind() AS principal_kind) <> 'user'::text) OR (member_id IN ( SELECT m.id
   FROM app.workspace_members m
  WHERE (m.user_id = ( SELECT app.principal_id() AS principal_id))))));

CREATE POLICY portal_restrictive ON app.digest_runs AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY portal_restrictive ON app.notification_deliveries AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY portal_restrictive ON app.notification_preferences AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY portal_restrictive ON app.notification_targets AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY portal_restrictive ON app.notifications AS RESTRICTIVE TO shoutory_app, shoutory_worker USING ((( SELECT app.principal_kind() AS principal_kind) <> 'portal'::text));

CREATE POLICY w_delete ON app.digest_runs FOR DELETE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_delete ON app.notification_deliveries FOR DELETE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_delete ON app.notification_preferences FOR DELETE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_delete ON app.notification_targets FOR DELETE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_insert ON app.digest_runs FOR INSERT TO shoutory_app, shoutory_worker WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_insert ON app.notification_deliveries FOR INSERT TO shoutory_app, shoutory_worker WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_insert ON app.notification_preferences FOR INSERT TO shoutory_app, shoutory_worker WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_insert ON app.notification_targets FOR INSERT TO shoutory_app, shoutory_worker WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_select ON app.digest_runs FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

CREATE POLICY w_select ON app.notification_deliveries FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

CREATE POLICY w_select ON app.notification_preferences FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

CREATE POLICY w_select ON app.notification_targets FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

CREATE POLICY w_select ON app.notifications FOR SELECT TO shoutory_app, shoutory_worker USING ((workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])));

CREATE POLICY w_update ON app.digest_runs FOR UPDATE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])))) WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_update ON app.notification_deliveries FOR UPDATE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])))) WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_update ON app.notification_preferences FOR UPDATE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])))) WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

CREATE POLICY w_update ON app.notification_targets FOR UPDATE TO shoutory_app, shoutory_worker USING (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[])))) WITH CHECK (((workspace_id = ( SELECT app.write_ws() AS write_ws)) AND (workspace_id = ANY (( SELECT app.ws_ids() AS ws_ids)::uuid[]))));

SET ROLE shoutory_definer;
REVOKE ALL ON FUNCTION app.digest_claim(p_ws uuid, p_member uuid, p_start timestamp with time zone, p_end timestamp with time zone) FROM PUBLIC;
GRANT ALL ON FUNCTION app.digest_claim(p_ws uuid, p_member uuid, p_start timestamp with time zone, p_end timestamp with time zone) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.digest_due(p_now timestamp with time zone, p_limit integer, p_after_due timestamp with time zone, p_after_member uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.digest_due(p_now timestamp with time zone, p_limit integer, p_after_due timestamp with time zone, p_after_member uuid) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.digest_state(p_ws uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.digest_state(p_ws uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.notice_candidates(p_kind text, p_limit integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.notice_candidates(p_kind text, p_limit integer) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.notice_create(workspace_id uuid, user_id uuid, kind text, subject_id uuid, level text, vars jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION app.notice_create(workspace_id uuid, user_id uuid, kind text, subject_id uuid, level text, vars jsonb) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.notice_escalation_advance(p_workspace_id uuid, p_operation_id uuid, p_step integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.notice_escalation_advance(p_workspace_id uuid, p_operation_id uuid, p_step integer) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.notice_people(workspace_id uuid, kind text, subject_id uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.notice_published_done(p_workspace_id uuid, p_post_id uuid, p_level text) FROM PUBLIC;
GRANT ALL ON FUNCTION app.notice_published_done(p_workspace_id uuid, p_post_id uuid, p_level text) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.notice_recipients(workspace_id uuid, kind text, subject_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.notice_recipients(workspace_id uuid, kind text, subject_id uuid) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.notification_delivery_claim(p_limit integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.notification_delivery_claim(p_limit integer) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.notification_delivery_mark(p_id uuid, p_attempt integer, p_outcome text, p_cause text, p_retry_after integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.notification_delivery_mark(p_id uuid, p_attempt integer, p_outcome text, p_cause text, p_retry_after integer) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.notification_digest_schedule_set(p_ws uuid, p_frequency text, p_local_time time without time zone, p_tz text) FROM PUBLIC;
GRANT ALL ON FUNCTION app.notification_digest_schedule_set(p_ws uuid, p_frequency text, p_local_time time without time zone, p_tz text) TO shoutory_app;

REVOKE ALL ON FUNCTION app.notification_events_after(p_ws uuid, after_xid xid8, after_id uuid, lim integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.notification_events_after(p_ws uuid, after_xid xid8, after_id uuid, lim integer) TO shoutory_app;

REVOKE ALL ON FUNCTION app.notification_events_since(after_xid xid8, after_id uuid, lim integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.notification_events_since(after_xid xid8, after_id uuid, lim integer) TO shoutory_app;

REVOKE ALL ON FUNCTION app.notification_fan_out(p_type text, p_outbox_id uuid, p_ws uuid, p_payload jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION app.notification_fan_out(p_type text, p_outbox_id uuid, p_ws uuid, p_payload jsonb) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.notification_mark_all_read(p_ws uuid, p_up_to timestamp with time zone, p_snapshot pg_snapshot) FROM PUBLIC;
GRANT ALL ON FUNCTION app.notification_mark_all_read(p_ws uuid, p_up_to timestamp with time zone, p_snapshot pg_snapshot) TO shoutory_app;

REVOKE ALL ON FUNCTION app.notification_mark_read(p_ws uuid, p_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.notification_mark_read(p_ws uuid, p_id uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.notification_preference_set(p_ws uuid, p_group text, p_channel text, p_enabled boolean) FROM PUBLIC;
GRANT ALL ON FUNCTION app.notification_preference_set(p_ws uuid, p_group text, p_channel text, p_enabled boolean) TO shoutory_app;

REVOKE ALL ON FUNCTION app.notification_preferences_read(p_ws uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.notification_preferences_read(p_ws uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.notification_target_delete(p_ws uuid, p_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.notification_target_delete(p_ws uuid, p_id uuid) TO shoutory_app;

REVOKE ALL ON FUNCTION app.notification_target_open(workspace_id uuid, target_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.notification_target_open(workspace_id uuid, target_id uuid) TO shoutory_app;
GRANT ALL ON FUNCTION app.notification_target_open(workspace_id uuid, target_id uuid) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.notification_target_save(p_ws uuid, p_id uuid, p_kind text, p_name text, p_groups text[], p_generation integer, p_format_version integer, p_key_id text, p_iv bytea, p_ciphertext bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea) FROM PUBLIC;
GRANT ALL ON FUNCTION app.notification_target_save(p_ws uuid, p_id uuid, p_kind text, p_name text, p_groups text[], p_generation integer, p_format_version integer, p_key_id text, p_iv bytea, p_ciphertext bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea) TO shoutory_app;

REVOKE ALL ON FUNCTION app.notification_targets_reseal_batch(lim integer, active_key_id text, after_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION app.notification_targets_reseal_batch(lim integer, active_key_id text, after_id uuid) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.notification_targets_reseal_write(p_id uuid, p_generation integer, p_ciphertext bytea, p_iv bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_key_id text, p_format_version integer) FROM PUBLIC;
GRANT ALL ON FUNCTION app.notification_targets_reseal_write(p_id uuid, p_generation integer, p_ciphertext bytea, p_iv bytea, p_auth_tag bytea, p_wrap_iv bytea, p_wrap_tag bytea, p_wrapped_dek bytea, p_key_id text, p_format_version integer) TO shoutory_worker;

REVOKE ALL ON FUNCTION app.notifications_notify() FROM PUBLIC;

RESET ROLE;
GRANT SELECT ON TABLE app.digest_runs TO shoutory_app;
GRANT SELECT,INSERT,DELETE ON TABLE app.digest_runs TO shoutory_definer;

GRANT UPDATE(state) ON TABLE app.digest_runs TO shoutory_definer;

GRANT UPDATE(sent_at) ON TABLE app.digest_runs TO shoutory_definer;

GRANT UPDATE(email_outbox_id) ON TABLE app.digest_runs TO shoutory_definer;

GRANT SELECT ON TABLE app.notification_deliveries TO shoutory_app;
GRANT SELECT,INSERT,DELETE ON TABLE app.notification_deliveries TO shoutory_definer;

GRANT UPDATE(state) ON TABLE app.notification_deliveries TO shoutory_definer;

GRANT UPDATE(attempts) ON TABLE app.notification_deliveries TO shoutory_definer;

GRANT UPDATE(waits) ON TABLE app.notification_deliveries TO shoutory_definer;

GRANT UPDATE(next_attempt_at) ON TABLE app.notification_deliveries TO shoutory_definer;

GRANT UPDATE(claimed_until) ON TABLE app.notification_deliveries TO shoutory_definer;

GRANT UPDATE(last_error_code) ON TABLE app.notification_deliveries TO shoutory_definer;

GRANT SELECT ON TABLE app.notification_kind_groups TO shoutory_definer;

GRANT SELECT ON TABLE app.notification_preferences TO shoutory_app;
GRANT SELECT,INSERT,DELETE ON TABLE app.notification_preferences TO shoutory_definer;

GRANT UPDATE(enabled) ON TABLE app.notification_preferences TO shoutory_definer;

GRANT UPDATE(digest_frequency) ON TABLE app.notification_preferences TO shoutory_definer;

GRANT UPDATE(digest_local_time) ON TABLE app.notification_preferences TO shoutory_definer;

GRANT UPDATE(digest_tz) ON TABLE app.notification_preferences TO shoutory_definer;

GRANT UPDATE(updated_at) ON TABLE app.notification_preferences TO shoutory_definer;

GRANT SELECT,INSERT,DELETE ON TABLE app.notification_targets TO shoutory_definer;

GRANT SELECT(id) ON TABLE app.notification_targets TO shoutory_app;

GRANT SELECT(workspace_id) ON TABLE app.notification_targets TO shoutory_app;

GRANT SELECT(kind) ON TABLE app.notification_targets TO shoutory_app;

GRANT SELECT(name) ON TABLE app.notification_targets TO shoutory_app;
GRANT UPDATE(name) ON TABLE app.notification_targets TO shoutory_definer;

GRANT SELECT(event_groups) ON TABLE app.notification_targets TO shoutory_app;
GRANT UPDATE(event_groups) ON TABLE app.notification_targets TO shoutory_definer;

GRANT SELECT(generation) ON TABLE app.notification_targets TO shoutory_app;
GRANT UPDATE(generation) ON TABLE app.notification_targets TO shoutory_definer;

GRANT UPDATE(secret_format_version) ON TABLE app.notification_targets TO shoutory_definer;

GRANT UPDATE(secret_key_id) ON TABLE app.notification_targets TO shoutory_definer;

GRANT UPDATE(secret_iv) ON TABLE app.notification_targets TO shoutory_definer;

GRANT UPDATE(secret_ciphertext) ON TABLE app.notification_targets TO shoutory_definer;

GRANT UPDATE(secret_auth_tag) ON TABLE app.notification_targets TO shoutory_definer;

GRANT UPDATE(secret_wrap_iv) ON TABLE app.notification_targets TO shoutory_definer;

GRANT UPDATE(secret_wrap_tag) ON TABLE app.notification_targets TO shoutory_definer;

GRANT UPDATE(secret_wrapped_dek) ON TABLE app.notification_targets TO shoutory_definer;

GRANT SELECT(consecutive_failures) ON TABLE app.notification_targets TO shoutory_app;
GRANT UPDATE(consecutive_failures) ON TABLE app.notification_targets TO shoutory_definer;

GRANT SELECT(failing_since) ON TABLE app.notification_targets TO shoutory_app;
GRANT UPDATE(failing_since) ON TABLE app.notification_targets TO shoutory_definer;

GRANT SELECT(last_error_code) ON TABLE app.notification_targets TO shoutory_app;
GRANT UPDATE(last_error_code) ON TABLE app.notification_targets TO shoutory_definer;

GRANT SELECT(created_at) ON TABLE app.notification_targets TO shoutory_app;

GRANT SELECT(updated_at) ON TABLE app.notification_targets TO shoutory_app;
GRANT UPDATE(updated_at) ON TABLE app.notification_targets TO shoutory_definer;

GRANT UPDATE(off_since) ON TABLE app.notification_targets TO shoutory_definer;

GRANT SELECT ON TABLE app.notifications TO shoutory_app;
GRANT SELECT,INSERT,DELETE ON TABLE app.notifications TO shoutory_definer;

GRANT UPDATE(read_at) ON TABLE app.notifications TO shoutory_definer;
