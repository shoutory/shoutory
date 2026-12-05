-- shoutory:no-transaction
-- The bell reads a person's unread rows first, newest first.
CREATE INDEX CONCURRENTLY notifications_read_idx ON app.notifications (user_id, read_at NULLS FIRST, created_at DESC);
