-- shoutory:no-transaction
-- The posts of a queue, for the held list of a paused queue, which filters on the queue of the post.
CREATE INDEX CONCURRENTLY posts_queue_idx ON app.posts (workspace_id, queue_id) WHERE queue_id IS NOT NULL;
