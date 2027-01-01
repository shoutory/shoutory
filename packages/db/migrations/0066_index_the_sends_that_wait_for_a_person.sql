-- shoutory:no-transaction
CREATE INDEX CONCURRENTLY operations_waiting_person_idx ON app.operations (workspace_id, channel_id)
  WHERE kind = 'publish' AND (state = 'needs_human' OR (state = 'missed' AND part_index > 0));
