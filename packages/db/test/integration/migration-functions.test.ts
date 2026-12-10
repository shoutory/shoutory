import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
// @ts-expect-error the lock-order check is plain JavaScript with no declaration file
import { functionBodies } from "../../../testkit/scripts/lock-order.mjs";
import { migrationsDir } from "../../src/migrate/runner.js";
import { cloneTemplate, readTestEnv, type TestDatabase } from "../../src/testing/template.js";

const env = readTestEnv();
let db: TestDatabase;

beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
});

afterAll(async () => {
  await db?.drop();
});

// The lock-order check reads the function bodies out of the migration files; a function it never reads would take
// locks in an order nobody checked, and a body it still reads for a function that no longer exists checks nothing.
describe("the functions the lock-order check reads", () => {
  it("are exactly the functions the migrated database holds", async () => {
    const files = readdirSync(migrationsDir)
      .filter((name) => name.endsWith(".sql"))
      .sort()
      .map((name) => readFileSync(join(migrationsDir, name), "utf8"));
    const live = await db.pool("owner").query(
      `SELECT DISTINCT proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE p.prokind = 'f' AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'pgboss')
       ORDER BY proname`,
    );
    const read = [...functionBodies(files).keys()].sort();
    expect(read).toEqual(live.rows.map((row) => row.proname as string));
  });
});
