-- shoutory:no-transaction
-- The claim reads pending mail by priority and then by due time.
CREATE INDEX CONCURRENTLY IF NOT EXISTS email_outbox_claim_idx ON app.email_outbox (priority, next_attempt_at)
  WHERE state = 'pending';
