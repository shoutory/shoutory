-- shoutory:no-transaction
-- The posts an item made, for the list of a pool and the removal of an item, which both filter on the item of the post.
CREATE INDEX CONCURRENTLY posts_evergreen_item_idx ON app.posts (workspace_id, evergreen_item_id)
  WHERE evergreen_item_id IS NOT NULL;
