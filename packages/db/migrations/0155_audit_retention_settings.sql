-- How long a workspace keeps its audit trail (1 to 7 years, 2 by default) and the shortest window an organization
-- allows any of its workspaces. The window in force is the greater of the two. The bounds are checked after the
-- columns exist (the next file).
ALTER TABLE app.workspaces ADD COLUMN audit_retention_months integer NOT NULL DEFAULT 24;
ALTER TABLE app.workspaces ADD CONSTRAINT workspaces_audit_retention_bounds
  CHECK (audit_retention_months BETWEEN 12 AND 84) NOT VALID;

ALTER TABLE app.organizations ADD COLUMN audit_retention_floor_months integer NOT NULL DEFAULT 12;
ALTER TABLE app.organizations ADD CONSTRAINT organizations_audit_retention_floor_bounds
  CHECK (audit_retention_floor_months BETWEEN 12 AND 84) NOT VALID;
