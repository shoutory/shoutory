-- shoutory:no-transaction
-- The key of the notices the scan job writes, now only for rows with no outbox row, so a repeated approval event is never
-- swallowed by it. Built without blocking writes, before the old constraint goes.
CREATE UNIQUE INDEX CONCURRENTLY notifications_scan_key ON app.notifications (workspace_id, user_id, kind, subject_id, level) WHERE source_outbox_id IS NULL;
