-- the key of the brand kit checked against the rows that are already there

ALTER TABLE app.brand_kits VALIDATE CONSTRAINT brand_kits_workspace_fkey;
