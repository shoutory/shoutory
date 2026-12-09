import { randomUUID } from "node:crypto";
import type { Client } from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import {
  cloneTemplate,
  readTestEnv,
  type TestDatabase,
  withAdminClient,
} from "../../src/testing/template.js";

const env = readTestEnv();
let db: TestDatabase;
beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
}, 60_000);
afterAll(() => db.drop());
const admin = <T>(run: (client: Client) => Promise<T>) => withAdminClient(env, db.name, run);

// The day a leaf covers, as an offset from today in UTC, so the test sets the clock the retention reads by choosing
// which days hold rows: the thirty days are counted back from the day the purge runs.
const LEAF = (table: string, ago: number) => `${table}_${ago}_days_ago`;
const BOUNDS = (ago: number) =>
  `FROM ((date_trunc('day', now() AT TIME ZONE 'UTC') - interval '${ago} days') AT TIME ZONE 'UTC')
   TO ((date_trunc('day', now() AT TIME ZONE 'UTC') - interval '${ago - 1} days') AT TIME ZONE 'UTC')`;

const CLASSES = [
  ["app.api_request_log", "api_request_log"],
  ["app.api_request_log_instance", "api_request_log_instance"],
] as const;

async function leafWithRow(a: Client, table: string, ago: number): Promise<void> {
  await a.query("SET ROLE shoutory_definer");
  await a.query(`CREATE TABLE ${LEAF(table, ago)} PARTITION OF ${table} FOR VALUES ${BOUNDS(ago)}`);
  await a.query("RESET ROLE");
  const stamp = `(date_trunc('day', now() AT TIME ZONE 'UTC') - interval '${ago} days' + interval '12 hours') AT TIME ZONE 'UTC'`;
  const owner =
    table === "app.api_request_log"
      ? `INSERT INTO ${table} (at, workspace_id, principal_kind, principal_id, route, method, status, duration_ms, request_id)
           VALUES (${stamp}, '${randomUUID()}', 'user', '${randomUUID()}', '/api/v1/old', 'GET', 200, 1, 'old-${ago}')`
      : `INSERT INTO ${table} (at, route, method, status, duration_ms, request_id)
           VALUES (${stamp}, '/api/v1/old', 'GET', 401, 1, 'old-${ago}')`;
  await a.query(owner);
}

describe("the request log leaves", () => {
  it.each(CLASSES)("%s is kept thirty days by a daily partition class", async (table, klass) => {
    const found = await admin(
      async (a) =>
        (
          await a.query(
            "SELECT kind, retain::text AS retain, partition_unit FROM app.retention_classes WHERE class = $1 AND table_name = $2",
            [klass, table],
          )
        ).rows,
    );
    expect(found).toEqual([{ kind: "partition", retain: "30 days", partition_unit: "day" }]);
  });

  it.each(CLASSES)(
    "purge_expired drops %s leaves older than thirty days and keeps the day before the limit",
    async (table, klass) => {
      await admin(async (a) => {
        await leafWithRow(a, table, 45);
        await leafWithRow(a, table, 29);
      });
      const purged = await db.pool("worker").query("SELECT * FROM app.purge_expired($1)", [klass]);
      expect(purged.rows[0]).toMatchObject({ removed: "1", skipped: [] });
      const left = await admin(
        async (a) =>
          (
            await a.query(
              `SELECT to_regclass('${LEAF(table, 45)}') IS NULL AS dropped, to_regclass('${LEAF(table, 29)}') IS NOT NULL AS kept,
                 (SELECT count(*)::int FROM ${table} WHERE request_id = 'old-29') AS rows_kept`,
            )
          ).rows,
      );
      expect(left).toEqual([{ dropped: true, kept: true, rows_kept: 1 }]);
    },
  );
});
