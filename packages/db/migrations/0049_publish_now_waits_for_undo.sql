-- "Publish now" offers Undo, and the next tick of the worker could take the post a second after the press or half a
-- minute after it. Admission now passes over its targets for six seconds, and the same transaction writes an event
-- from which the worker wakes admission for that moment. A later change of the time ends the wait as it did before.

SET LOCAL check_function_bodies = false;

SET ROLE shoutory_definer;

CREATE OR REPLACE FUNCTION app.post_publish_now(workspace_id uuid, post_id uuid, chosen_variants uuid[], expected_version uuid, ask boolean DEFAULT false) RETURNS TABLE(variant_ids uuid[], outcome text, request_id uuid)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'app', 'pg_temp'
    AS $$
DECLARE
  prior text := current_setting('app.job_purpose', true);
  zone text;
  moment constant timestamptz := clock_timestamp();
  -- Until here the person may still take the post back with nothing sent.
  sends constant timestamptz := moment + interval '6 seconds';
  answered record;
BEGIN
  PERFORM set_config('app.job_purpose', 'post_schedule', true);
  SELECT w.default_tz INTO zone FROM app.workspaces AS w WHERE w.id = post_publish_now.workspace_id;
  FOR answered IN SELECT s.variant_ids, s.outcome, s.request_id FROM app.post_schedule(post_publish_now.workspace_id,
      post_publish_now.post_id, post_publish_now.chosen_variants,
      (moment AT TIME ZONE coalesce(zone, 'UTC'))::timestamp, coalesce(zone, 'UTC'), moment, true,
      post_publish_now.expected_version, NULL, post_publish_now.ask) AS s
  LOOP
    -- A post that waits for approval goes when it is decided, where there is no Undo to wait for.
    IF answered.outcome = 'scheduled' THEN
      UPDATE app.post_variants AS v SET admit_skip_until = sends
        WHERE v.workspace_id = post_publish_now.workspace_id AND v.id = ANY (answered.variant_ids)
          AND v.schedule_state = 'scheduled';
      -- The purpose the events of a post are written under.
      PERFORM set_config('app.job_purpose', 'post_events', true);
      INSERT INTO app.outbox (workspace_id, type, payload)
        VALUES (post_publish_now.workspace_id, 'post.send_waiting',
          jsonb_build_object('post_id', post_publish_now.post_id, 'due', sends));
      PERFORM set_config('app.job_purpose', 'post_schedule', true);
    END IF;
    variant_ids := answered.variant_ids;
    outcome := answered.outcome;
    request_id := answered.request_id;
    RETURN NEXT;
  END LOOP;
  PERFORM set_config('app.job_purpose', coalesce(prior, ''), true);
END
$$;

RESET ROLE;
