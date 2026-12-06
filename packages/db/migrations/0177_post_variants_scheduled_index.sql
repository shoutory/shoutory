-- shoutory:no-transaction
-- The scheduled targets of a client by time: the next scheduled post of the clients table reads only these rows. Without it
-- it reads every target of each client and drops those that are not scheduled.
CREATE INDEX CONCURRENTLY post_variants_scheduled_idx ON app.post_variants (workspace_id, due_at)
  WHERE schedule_state = 'scheduled';
