-- shoutory:no-transaction
-- The open requests of a client, oldest first: the all-clients approvals queue and the waiting count of the clients
-- table read only these rows.
CREATE INDEX CONCURRENTLY approval_requests_open_idx ON app.approval_requests (workspace_id, created_at, id)
  WHERE state = 'open';
