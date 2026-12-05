-- shoutory:no-transaction
-- A stream that reconnects asks for the notifications of one person after its cursor.
CREATE INDEX CONCURRENTLY notifications_replay_idx ON app.notifications (user_id, xid, id) WHERE xid IS NOT NULL;
