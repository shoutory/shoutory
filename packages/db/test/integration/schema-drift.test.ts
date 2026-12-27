import { is } from "drizzle-orm";
import { getTableConfig, integer, PgTable, pgSchema, text } from "drizzle-orm/pg-core";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import * as schema from "../../src/schema.js";
import { cloneTemplate, readTestEnv, type TestDatabase } from "../../src/testing/template.js";

const env = readTestEnv();

// drizzle-kit has no read-only live diff at the pin, so the catalog is read here.
const declared: PgTable[] = [];
for (const value of Object.values(schema)) if (is(value, PgTable)) declared.push(value as PgTable);
const nameOf = (table: PgTable): string => `${getTableConfig(table).schema}.${getTableConfig(table).name}`;

async function drift(pool: Pool, table: PgTable): Promise<string[]> {
  const config = getTableConfig(table);
  const found = await pool.query(
    `SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS not_null
     FROM pg_attribute a WHERE a.attrelid = to_regclass($1) AND a.attnum > 0 AND NOT a.attisdropped`,
    [`${config.schema ?? "public"}.${config.name}`],
  );
  const catalog = new Map(found.rows.map((row) => [row.name as string, row]));
  const problems: string[] = [];
  for (const column of config.columns) {
    const actual = catalog.get(column.name);
    if (!actual) problems.push(`${column.name}: not in the catalog`);
    else if (actual.type !== column.getSQLType()) problems.push(`${column.name}: type ${actual.type}`);
    else if (actual.not_null !== column.notNull) problems.push(`${column.name}: nullability`);
    catalog.delete(column.name);
  }
  for (const name of catalog.keys()) problems.push(`${name}: not declared`);
  return [...problems, ...(await primaryKeyDrift(pool, table))];
}

async function primaryKeyDrift(pool: Pool, table: PgTable): Promise<string[]> {
  const config = getTableConfig(table);
  const found = await pool.query(
    `SELECT a.attname AS name FROM pg_index i
     JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k (attnum, ord) ON true
     JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
     WHERE i.indrelid = to_regclass($1) AND i.indisprimary ORDER BY k.ord`,
    [`${config.schema ?? "public"}.${config.name}`],
  );
  const actual = found.rows.map((row) => row.name as string);
  const declaredKey = config.primaryKeys.length
    ? (config.primaryKeys[0]?.columns.map((column) => column.name) ?? [])
    : config.columns.filter((column) => column.primary).map((column) => column.name);
  return actual.join(",") === declaredKey.join(",")
    ? []
    : [`primary key: catalog (${actual.join(",")}), declared (${declaredKey.join(",")})`];
}

// The tables the sign-in library is given; the application's own tables are reached by SQL and are not declared.
const DECLARED_TABLES = [
  "auth.account",
  "auth.device_code",
  "auth.oauth_access_token",
  "auth.oauth_client",
  "auth.oauth_client_resource",
  "auth.oauth_consent",
  "auth.oauth_refresh_token",
  "auth.oauth_resource",
  "auth.session",
  "auth.two_factor",
  "auth.user",
  "auth.verification",
];

describe("Drizzle metadata equals the migrated catalog", () => {
  let db: TestDatabase;
  beforeAll(async () => {
    db = await cloneTemplate(env, inject("shoutoryTemplate"));
  });
  afterAll(() => db.drop());

  it("declares the sign-in library's tables and no other", () => {
    expect(declared.map(nameOf).sort()).toEqual(DECLARED_TABLES);
  });

  it.each(declared.map((table) => [nameOf(table), table] as const))(
    "%s has no drift",
    async (_name, table) => {
      expect(await drift(db.pool("owner"), table)).toEqual([]);
    },
  );

  it("a column with another type, another nullability or a missing declaration is reported", async () => {
    const fixture = pgSchema("app").table("schema_migrations", {
      name: integer("name"),
      checksum: text("checksum"),
    });
    expect(await drift(db.pool("owner"), fixture)).toEqual([
      "name: type text",
      "checksum: nullability",
      "applied_at: not declared",
      "primary key: catalog (name), declared ()",
    ]);
  });
});
