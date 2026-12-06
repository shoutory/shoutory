-- shoutory:no-transaction
-- The channels of a client that wait for a reconnect, soonest deadline first: the all-clients health list and the
-- reconnect count of the clients table read only these rows.
CREATE INDEX CONCURRENTLY channels_reconnect_idx ON app.channels (workspace_id, reconnect_deadline, id)
  WHERE connection_state IN ('needs_reconnect', 'disconnected', 'revoked_by_provider');
