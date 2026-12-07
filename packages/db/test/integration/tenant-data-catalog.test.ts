import { describe, expect, it } from "vitest";
import { approvalDb } from "../support/approval-db.js";
import { readCatalog } from "../support/erasure-seed.js";

const t = approvalDb();

// Every table of the app schema that holds a workspace or an organization column, as the database lists them.
const TENANT_TABLES = `
  SELECT c.table_name AS name, CASE WHEN bool_or(c.column_name = 'workspace_id') THEN 'workspace' ELSE 'organization' END AS scope
  FROM information_schema.columns c
  JOIN information_schema.tables tb ON tb.table_schema = c.table_schema AND tb.table_name = c.table_name
  WHERE c.table_schema = 'app' AND c.column_name IN ('workspace_id', 'organization_id') AND tb.table_type = 'BASE TABLE'
    AND NOT EXISTS (SELECT 1 FROM pg_inherits i WHERE i.inhrelid = ('app.' || c.table_name)::regclass)
  GROUP BY c.table_name ORDER BY c.table_name`;

async function unregistered(
  admin: <T>(run: (client: import("pg").Client) => Promise<T>) => Promise<T>,
): Promise<string[]> {
  return admin(async (client) => {
    const listed = new Set((await readCatalog(client)).map((row) => row.table_name));
    const tables = (await client.query<{ name: string }>(TENANT_TABLES)).rows.map((row) => row.name);
    return tables.filter((name) => !listed.has(name));
  });
}

describe("the tenant data catalog", () => {
  it("lists every table with a workspace or organization column, each purged, exported or exempt with a reason", async () => {
    expect(await unregistered(t.admin)).toEqual([]);
    const rows = await t.admin(readCatalog);
    expect(rows.length).toBeGreaterThan(50);
    expect(rows.filter((row) => !row.purged && !row.exported && !row.exempt_reason)).toEqual([]);
    expect(rows.filter((row) => row.exempt_reason !== null && (row.purged || row.exported))).toEqual([]);
  });

  it("names no table that does not exist and gives each a scope that matches its columns", async () => {
    const found = await t.admin(async (client) => {
      const real = new Map(
        (await client.query<{ name: string; scope: string }>(TENANT_TABLES)).rows.map((row) => [
          row.name,
          row.scope,
        ]),
      );
      return (await readCatalog(client))
        .filter((row) => real.get(row.table_name) !== row.scope)
        .map((row) => row.table_name);
    });
    expect(found).toEqual([]);
  });

  it("finds a table added without a registration", async () => {
    await t.admin((client) =>
      client.query("CREATE TABLE app.catalog_fixture_unregistered (workspace_id uuid NOT NULL, note text)"),
    );
    try {
      expect(await unregistered(t.admin)).toEqual(["catalog_fixture_unregistered"]);
    } finally {
      await t.admin((client) => client.query("DROP TABLE app.catalog_fixture_unregistered"));
    }
  });

  it("exempts the audit log, whose end audit retention owns, and exports the secret-free tables only by column", async () => {
    const rows = await t.admin(readCatalog);
    const audit = rows.find((row) => row.table_name === "audit_logs");
    expect(audit?.exempt_reason).toMatch(/audit retention/i);
    const exported = rows.filter((row) => row.exported);
    expect(exported.length).toBeGreaterThan(10);
    const columns = await t.rows(
      "SELECT table_name, export_columns FROM app.tenant_data_catalog WHERE exported AND coalesce(cardinality(export_columns), 0) = 0",
    );
    expect(columns).toEqual([]);
  });
});
