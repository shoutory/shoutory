-- Searching the audit log by person or by action, and reading the entries written for an organization itself. A plain
-- CREATE INDEX on the partitioned table builds one on every leaf and gives each later leaf its own at creation;
-- CONCURRENTLY is not available on a partitioned table
-- (https://www.postgresql.org/docs/18/sql-createindex.html, accessed 2026-12-06).
SET ROLE shoutory_definer;

-- shoutory:accepted-lock the log is built into by one install and none is public before launch; the build recurses to every leaf
CREATE INDEX audit_logs_actor_idx ON app.audit_logs (workspace_id, actor_ref, at DESC);
-- shoutory:accepted-lock the log is built into by one install and none is public before launch; the build recurses to every leaf
CREATE INDEX audit_logs_action_idx ON app.audit_logs (workspace_id, action, at DESC);
-- shoutory:accepted-lock the log is built into by one install and none is public before launch; the build recurses to every leaf
CREATE INDEX audit_logs_org_rows_idx ON app.audit_logs (organization_id, at DESC) WHERE workspace_id IS NULL;

RESET ROLE;
