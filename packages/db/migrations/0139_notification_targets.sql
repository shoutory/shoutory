-- The team-chat targets of a workspace. The address of a Slack or Discord webhook, or the token and chat id of a
-- Telegram bot, is sealed in the secret columns (ADR kind `notification_target`, with the target id and the generation
-- in its AAD); no runtime role may read those columns, and the worker and the test route open them through a definer.
-- A target carries the event groups it receives and the count of its failed deliveries in a row.
CREATE TABLE app.notification_targets (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  kind text NOT NULL CHECK (kind IN ('slack', 'discord', 'telegram')),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 60 AND name !~ '[[:cntrl:]]'),
  event_groups text[] NOT NULL CHECK (event_groups <@ ARRAY['approval_requests', 'approval_results', 'post_failed',
    'post_missed', 'post_held', 'needs_check', 'channel_access', 'feed_stopped']),
  generation integer NOT NULL DEFAULT 1 CHECK (generation >= 1),
  secret_format_version integer NOT NULL,
  secret_key_id text NOT NULL CHECK (secret_key_id ~ '^[a-z0-9-]{1,32}$'),
  secret_iv bytea NOT NULL,
  secret_ciphertext bytea NOT NULL,
  secret_auth_tag bytea NOT NULL,
  secret_wrap_iv bytea NOT NULL,
  secret_wrap_tag bytea NOT NULL,
  secret_wrapped_dek bytea NOT NULL,
  consecutive_failures integer NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
  failing_since timestamptz,
  last_error_code text CHECK (last_error_code ~ '^[a-z_]{1,40}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT notification_targets_workspace_id_key UNIQUE (workspace_id, id)
);
-- shoutory:accepted-lock new empty table in this file
CREATE INDEX notification_targets_workspace_idx ON app.notification_targets (workspace_id);
SELECT app.apply_rls_template('app.notification_targets'::regclass, 'W');

-- Everything but the secret columns.
GRANT SELECT (id, workspace_id, kind, name, event_groups, generation, consecutive_failures, failing_since,
  last_error_code, created_at, updated_at) ON app.notification_targets TO shoutory_app;
GRANT SELECT, INSERT, DELETE ON app.notification_targets TO shoutory_definer;
GRANT UPDATE (name, event_groups, generation, secret_format_version, secret_key_id, secret_iv, secret_ciphertext,
  secret_auth_tag, secret_wrap_iv, secret_wrap_tag, secret_wrapped_dek, consecutive_failures, failing_since,
  last_error_code, updated_at) ON app.notification_targets TO shoutory_definer;

-- The principal check reads the tenancy tables under the purpose of the definer that calls it.
DO $$
DECLARE
  t text;
  purposes constant text[] := ARRAY['notification_target_save', 'notification_target_delete',
    'notification_target_open', 'notification_delivery_claim', 'notification_delivery_mark'];
BEGIN
  FOREACH t IN ARRAY ARRAY['workspaces', 'workspace_members', 'organization_members', 'roles'] LOOP
    CALL app.grant_purposes(t, 'SELECT', purposes);
  END LOOP;
END
$$;
-- The workspace row lock that serialises the cap passes the lock policy and refuses every real update.
CALL app.grant_purposes('workspaces', 'UPDATE', ARRAY['notification_target_save']);

CALL app.grant_purposes('notification_targets', 'SELECT', ARRAY['notification_target_save',
  'notification_target_delete', 'notification_target_open', 'notification_fan_out', 'notice_create',
  'notification_delivery_claim', 'notification_delivery_mark', 'sealed_key_ids', 'notification_targets_reseal_batch',
  'notification_targets_reseal_write']);
CALL app.grant_purposes('notification_targets', 'INSERT', ARRAY['notification_target_save']);
CALL app.grant_purposes('notification_targets', 'UPDATE', ARRAY['notification_target_save',
  'notification_delivery_mark', 'notification_targets_reseal_write']);
CALL app.grant_purposes('notification_targets', 'DELETE', ARRAY['notification_target_delete']);
CALL app.grant_purposes('workspace_key_salts', 'SELECT', ARRAY['notification_target_open',
  'notification_targets_reseal_batch']);
