-- The Owner and the Admin may read, search, export and verify the audit trail; no other built-in role may. The
-- permission matrix of the core package holds the same lists and a test compares them.
-- Row security is forced on the table, so the migration owner gets a policy for this one statement only.
CREATE POLICY roles_builtin_permission_backfill ON app.roles FOR ALL TO CURRENT_USER
  USING (workspace_id IS NULL) WITH CHECK (workspace_id IS NULL);

DO $$
DECLARE
  changed integer;
BEGIN
  UPDATE app.roles
  SET permissions = array_append(permissions, 'audit.read')
  WHERE workspace_id IS NULL AND key IN ('owner', 'admin') AND NOT ('audit.read' = ANY (permissions));
  GET DIAGNOSTICS changed = ROW_COUNT;
  IF changed <> 2 THEN
    RAISE EXCEPTION 'expected to grant audit.read to 2 built-in roles, changed %', changed;
  END IF;
END
$$;

DROP POLICY roles_builtin_permission_backfill ON app.roles;
