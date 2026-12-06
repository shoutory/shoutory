-- An organization invitation is kept for 30 days after it ends (accepted, revoked or expired), like a workspace one.
CREATE POLICY retention_seed_insert ON app.retention_classes FOR INSERT TO shoutory_owner WITH CHECK (true);
INSERT INTO app.retention_classes (class, table_name, kind, event_column, retain, partition_unit) VALUES
  ('app.organization_invitations', 'app.organization_invitations', 'window',
    'LEAST(accepted_at, revoked_at, expires_at)', interval '30 days', NULL);
DROP POLICY retention_seed_insert ON app.retention_classes;

GRANT DELETE ON app.organization_invitations TO shoutory_definer;
CALL app.grant_purposes('organization_invitations', 'SELECT', ARRAY['purge_expired']);
CALL app.grant_purposes('organization_invitations', 'DELETE', ARRAY['purge_expired']);
