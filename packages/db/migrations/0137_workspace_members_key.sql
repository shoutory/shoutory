-- shoutory:no-transaction
-- A table that points at a member keeps its workspace in the key, so a member of another workspace can never be named.
CREATE UNIQUE INDEX CONCURRENTLY workspace_members_workspace_id_key_idx ON app.workspace_members (workspace_id, id);
