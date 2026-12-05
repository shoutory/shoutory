-- shoutory:no-transaction
-- The count and the list take the newest row of each item of one reader in one workspace: this order lets them walk the
-- index and stop at each item's first row, instead of sorting the reader's whole history.
CREATE INDEX CONCURRENTLY notifications_item_idx ON app.notifications (workspace_id, user_id, kind, subject_id, created_at DESC, id DESC);
