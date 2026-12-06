-- The one source of which event group each kind of notification belongs to and what a member gets by default. The
-- definers that write a notification read it, and the preference screen is served from it, so no copy of it lives in
-- code. A group has the same defaults for every kind in it, because the screen shows one switch for a group.
CREATE TABLE app.notification_kind_groups (
  kind text PRIMARY KEY,
  event_group text NOT NULL CHECK (event_group IN ('approval_requests', 'approval_results', 'post_failed',
    'post_missed', 'post_held', 'needs_check', 'channel_access', 'feed_stopped')),
  default_in_app boolean NOT NULL,
  default_email boolean NOT NULL,
  default_digest boolean NOT NULL
);

-- Seeded by the migration owner, read only by the definers that name this purpose.
ALTER TABLE app.notification_kind_groups ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.notification_kind_groups FORCE ROW LEVEL SECURITY;
CREATE POLICY seed_insert ON app.notification_kind_groups FOR INSERT TO shoutory_owner WITH CHECK (true);
INSERT INTO app.notification_kind_groups (kind, event_group, default_in_app, default_email, default_digest)
SELECT k.kind, k.event_group, true, k.event_group <> 'feed_stopped', false FROM (VALUES
  ('approval_requested', 'approval_requests'), ('approval_progress', 'approval_requests'),
  ('approval_no_approver', 'approval_requests'),
  ('approval_approved', 'approval_results'), ('approval_rejected', 'approval_results'),
  ('approval_changes_requested', 'approval_results'), ('approval_undone', 'approval_results'),
  ('approval_blocked', 'approval_results'), ('approval_grant_revoked', 'approval_results'),
  ('approval_invalidated', 'approval_results'), ('approval_manifest_changed', 'approval_results'),
  ('approval_withdrawn', 'approval_results'),
  ('operation_failed', 'post_failed'), ('operation_late_evidence', 'post_failed'),
  ('operation_missed', 'post_missed'),
  ('held_media', 'post_held'), ('drafts_day_30', 'post_held'),
  ('needs_human', 'needs_check'), ('unverified', 'needs_check'),
  ('token_expiry', 'channel_access'), ('reconnect_deadline', 'channel_access'),
  ('feed_failing', 'feed_stopped')
) AS k (kind, event_group);
DROP POLICY seed_insert ON app.notification_kind_groups;

GRANT SELECT ON app.notification_kind_groups TO shoutory_definer;
CALL app.grant_purposes('notification_kind_groups', 'SELECT', ARRAY['notification_fan_out', 'notice_create',
  'notification_preferences_read', 'digest_claim']);
