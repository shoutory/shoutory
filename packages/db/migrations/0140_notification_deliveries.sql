-- One row for each target and each event, inserted in the fan-out's own transaction before anything is sent, so a
-- retry or a replay of the event never sends twice. An outbox event is keyed by its outbox row, a scan notice by its
-- kind, subject and level, as the notifications are. A claim that lapsed after its request started ends `failed` and
-- is never sent again.
CREATE TABLE app.notification_deliveries (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  target_id uuid NOT NULL,
  source_outbox_id uuid,
  kind text NOT NULL,
  subject_id uuid NOT NULL,
  level text NOT NULL CHECK (char_length(level) BETWEEN 1 AND 16),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'sending', 'sent', 'failed')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  -- The rate limited rounds in a row; a delivery that was held ten times ends failed.
  waits integer NOT NULL DEFAULT 0 CHECK (waits >= 0),
  next_attempt_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  claimed_until timestamptz,
  last_error_code text CHECK (last_error_code ~ '^[a-z_]{1,40}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (workspace_id, target_id) REFERENCES app.notification_targets (workspace_id, id) ON DELETE CASCADE
);
-- shoutory:accepted-lock new empty table in this file
CREATE UNIQUE INDEX notification_deliveries_outbox_key ON app.notification_deliveries (workspace_id, target_id,
  source_outbox_id) WHERE source_outbox_id IS NOT NULL;
-- shoutory:accepted-lock new empty table in this file
CREATE UNIQUE INDEX notification_deliveries_scan_key ON app.notification_deliveries (workspace_id, target_id, kind,
  subject_id, level) WHERE source_outbox_id IS NULL;
-- shoutory:accepted-lock new empty table in this file
CREATE INDEX notification_deliveries_claim_idx ON app.notification_deliveries (target_id, next_attempt_at)
  WHERE state IN ('pending', 'sending');
SELECT app.apply_rls_template('app.notification_deliveries'::regclass, 'W');

GRANT SELECT ON app.notification_deliveries TO shoutory_app;
GRANT SELECT, INSERT, DELETE ON app.notification_deliveries TO shoutory_definer;
GRANT UPDATE (state, attempts, waits, next_attempt_at, claimed_until, last_error_code) ON app.notification_deliveries
  TO shoutory_definer;

CALL app.grant_purposes('notification_deliveries', 'SELECT', ARRAY['notification_delivery_claim',
  'notification_delivery_mark', 'purge_expired']);
CALL app.grant_purposes('notification_deliveries', 'INSERT', ARRAY['notification_fan_out', 'notice_create']);
CALL app.grant_purposes('notification_deliveries', 'UPDATE', ARRAY['notification_delivery_claim',
  'notification_delivery_mark']);
CALL app.grant_purposes('notification_deliveries', 'DELETE', ARRAY['purge_expired']);

CREATE POLICY retention_seed_insert ON app.retention_classes FOR INSERT TO shoutory_owner WITH CHECK (true);
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, partition_unit) VALUES
  ('app.notification_deliveries', 'app.notification_deliveries', 'window', 'created_at', interval '90 days', NULL);
DROP POLICY retention_seed_insert ON app.retention_classes;
