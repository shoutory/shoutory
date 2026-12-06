-- A member's choices of which event reaches them by bell, mail and digest, and the digests that were built. A stored
-- preference overrides the default of the kind groups; the one reserved row of a member (event type
-- `digest_schedule`, channel `digest`) holds the cadence, the local time and the zone of their digest, a null zone
-- meaning the workspace's default zone. No runtime role writes either table: every write is a definer.
ALTER TABLE app.workspace_members ADD CONSTRAINT workspace_members_workspace_id_key
  UNIQUE USING INDEX workspace_members_workspace_id_key_idx;

CREATE TABLE app.notification_preferences (
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  member_id uuid NOT NULL,
  FOREIGN KEY (workspace_id, member_id) REFERENCES app.workspace_members (workspace_id, id) ON DELETE CASCADE,
  event_type text NOT NULL CHECK (event_type IN ('approval_requests', 'approval_results', 'post_failed',
    'post_missed', 'post_held', 'needs_check', 'channel_access', 'feed_stopped', 'digest_schedule')),
  channel text NOT NULL CHECK (channel IN ('in_app', 'email', 'digest')),
  enabled boolean NOT NULL,
  digest_frequency text CHECK (digest_frequency IN ('daily', 'weekly')),
  digest_local_time time,
  digest_tz text CHECK (char_length(digest_tz) BETWEEN 1 AND 64),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (workspace_id, member_id, event_type, channel),
  CHECK ((event_type = 'digest_schedule') = (digest_frequency IS NOT NULL AND digest_local_time IS NOT NULL)),
  CHECK (event_type = 'digest_schedule' OR digest_tz IS NULL),
  CHECK (event_type <> 'digest_schedule' OR channel = 'digest')
);
SELECT app.apply_rls_template('app.notification_preferences'::regclass, 'W');
-- A member reads only their own rows, an Admin included: the policy is restrictive, so it narrows the template's.
CREATE POLICY own_rows ON app.notification_preferences AS RESTRICTIVE FOR SELECT TO shoutory_app, shoutory_worker
  USING ((SELECT app.principal_kind()) <> 'user' OR member_id IN
    (SELECT m.id FROM app.workspace_members AS m WHERE m.user_id = (SELECT app.principal_id())));

-- One digest for a member and a workspace and a period. The snapshot is what the run could see, so the next period
-- takes the rows that were not visible in it and a late commit lands in the next digest. The state follows the mail:
-- queued until the mail row ends, then sent or failed, and it is kept after the mail row is purged.
CREATE TABLE app.digest_runs (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  member_id uuid NOT NULL,
  FOREIGN KEY (workspace_id, member_id) REFERENCES app.workspace_members (workspace_id, id) ON DELETE CASCADE,
  period_start timestamptz NOT NULL,
  period_end timestamptz NOT NULL CHECK (period_end > period_start),
  snapshot pg_snapshot NOT NULL,
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'sent', 'failed', 'empty')),
  sent_at timestamptz,
  email_outbox_id uuid,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT digest_runs_period_key UNIQUE (workspace_id, member_id, period_start)
);
SELECT app.apply_rls_template('app.digest_runs'::regclass, 'W');

GRANT SELECT ON app.notification_preferences, app.digest_runs TO shoutory_app;
GRANT SELECT, INSERT ON app.notification_preferences TO shoutory_definer;
GRANT UPDATE (enabled, digest_frequency, digest_local_time, digest_tz, updated_at)
  ON app.notification_preferences TO shoutory_definer;
GRANT SELECT, INSERT, DELETE ON app.digest_runs TO shoutory_definer;
GRANT UPDATE (state, sent_at, email_outbox_id) ON app.digest_runs TO shoutory_definer;

CALL app.grant_purposes('notification_preferences', 'SELECT', ARRAY['notification_fan_out', 'notice_create',
  'notification_preferences_read', 'notification_preference_set', 'digest_claim']);
CALL app.grant_purposes('notification_preferences', 'INSERT', ARRAY['notification_preference_set']);
CALL app.grant_purposes('notification_preferences', 'UPDATE', ARRAY['notification_preference_set']);
CALL app.grant_purposes('digest_runs', 'SELECT', ARRAY['digest_claim', 'digest_state', 'purge_expired']);
CALL app.grant_purposes('digest_runs', 'INSERT', ARRAY['digest_claim']);
CALL app.grant_purposes('digest_runs', 'UPDATE', ARRAY['digest_claim']);
CALL app.grant_purposes('digest_runs', 'DELETE', ARRAY['purge_expired']);

CREATE POLICY retention_seed_insert ON app.retention_classes FOR INSERT TO shoutory_owner WITH CHECK (true);
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, partition_unit) VALUES
  ('app.digest_runs', 'app.digest_runs', 'window', 'created_at', interval '90 days', NULL);
DROP POLICY retention_seed_insert ON app.retention_classes;
