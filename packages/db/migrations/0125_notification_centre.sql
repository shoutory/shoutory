-- The notification centre: a notification can come from an outbox row, and every notification a person may be told
-- about carries the transaction that wrote it, so the live stream can carry it. Both columns are nullable with no
-- default, so nothing is rewritten and older rows are never streamed. The new kinds and the narrower kinds of a post
-- version are added unvalidated and validated in the last file of this set.
ALTER TABLE app.notifications ADD COLUMN source_outbox_id uuid;
ALTER TABLE app.notifications ADD COLUMN xid xid8;

ALTER TABLE app.notifications DROP CONSTRAINT notifications_kind_check;
ALTER TABLE app.notifications ADD CONSTRAINT notifications_kind_check CHECK (kind IN ('token_expiry',
  'reconnect_deadline', 'needs_human', 'unverified', 'held_media', 'drafts_day_30', 'feed_failing',
  'approval_requested', 'approval_progress', 'approval_approved', 'approval_rejected', 'approval_changes_requested',
  'approval_undone', 'approval_blocked', 'approval_grant_revoked', 'approval_invalidated',
  'approval_manifest_changed', 'approval_withdrawn', 'approval_no_approver', 'operation_failed',
  'operation_late_evidence', 'operation_missed')) NOT VALID;

-- No version has the kind `published`: nothing writes it.
ALTER TABLE app.post_versions DROP CONSTRAINT post_versions_kind_check;
ALTER TABLE app.post_versions ADD CONSTRAINT post_versions_kind_check CHECK (kind IN ('autosave', 'save',
  'submitted', 'scheduled')) NOT VALID;
