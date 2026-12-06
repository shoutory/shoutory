-- shoutory:no-transaction
-- The posts of a client that need a person: the attention and failed counts of the clients table read only these rows.
-- Without it they read every post of each client and drop most of them.
CREATE INDEX CONCURRENTLY posts_attention_idx ON app.posts (workspace_id, status)
  WHERE deleted_at IS NULL AND status IN ('needs_attention', 'partially_published', 'failed', 'missed');
