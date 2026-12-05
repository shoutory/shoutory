-- shoutory:no-transaction
-- The one reader of a process follows every new notification by its cursor.
CREATE INDEX CONCURRENTLY notifications_live_idx ON app.notifications (xid, id) WHERE xid IS NOT NULL;
