import { randomUUID } from "node:crypto";
import type { Client } from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import {
  cloneTemplate,
  readTestEnv,
  type TestDatabase,
  withAdminClient,
} from "../../src/testing/template.js";
import { seedMembers, U, WA } from "../support/members-seed.js";
import { plansOf, rowsRead } from "../support/plan-reads.js";

const env = readTestEnv();
const BUSY = randomUUID();
const RARE = randomUUID();
const LONG = 20_000;
const PAGE = 10;
let db: TestDatabase;
const admin = <T>(run: (client: Client) => Promise<T>) => withAdminClient(env, db.name, run);

// The rare caller's calls are the oldest of a long log, one of each status class.
const PLANT = `INSERT INTO app.api_request_log (at, workspace_id, principal_kind, principal_id, route, method, status,
    duration_ms, request_id)
  SELECT now() - n * interval '1 millisecond', $1::uuid, 'service',
    CASE WHEN n > $4::int THEN $3::uuid ELSE $2::uuid END, '/api/v1/posts', 'GET',
    CASE WHEN n = $4::int + 2 THEN 404 WHEN n = $4::int + 3 THEN 500 ELSE 200 END, 1, 'r' || n
  FROM generate_series(1, $4::int + 3) AS n`;

beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
  await admin(async (client) => {
    await seedMembers(client);
    await client.query("SET session_replication_role = replica");
    await client.query(PLANT, [WA, BUSY, RARE, LONG]);
    await client.query("ANALYZE app.api_request_log");
  });
}, 60_000);
afterAll(() => db.drop());

type Row = { id: string; position_at: string };

// One page as the owner reads it, under a plan made for these values or the one kept for any.
async function page(client: Client, mode: string, status: string | null, after: Row | null) {
  await client.query("BEGIN");
  await client.query(
    `SELECT set_config('app.principal_kind', 'user', true), set_config('app.principal_id', $1, true),
       set_config('app.workspace_ids', $2, true), set_config('plan_cache_mode', $3, true)`,
    [U.owner, `{${WA}}`, mode],
  );
  let answered: Row[] = [];
  const plans = await plansOf(client, async () => {
    await client.query("SET LOCAL ROLE shoutory_app");
    answered = (
      await client.query("SELECT id, position_at FROM app.request_log_list($1, $2, $3, $4, $5, $6)", [
        WA,
        RARE,
        status,
        PAGE,
        after?.position_at ?? null,
        after?.id ?? null,
      ])
    ).rows;
    await client.query("RESET ROLE");
  });
  await client.query("ROLLBACK");
  const read = Object.entries(rowsRead(plans))
    .filter(([table]) => table.startsWith("api_request_log"))
    .reduce((sum, [, rows]) => sum + rows, 0);
  return { answered, read };
}

const PAGES = [
  [null, 3],
  ["success", 1],
  ["4xx", 1],
  ["5xx", 1],
] as const;

describe.each(["force_custom_plan", "force_generic_plan"])("a rare caller's page under %s", (mode) => {
  it.each(PAGES)(
    "reads few rows of a long log with status %s, first page and next",
    async (status, calls) => {
      const first = await admin((client) => page(client, mode, status, null));
      expect(first.answered).toHaveLength(calls);
      expect(first.read).toBeLessThanOrEqual(2 * PAGE);
      const next = await admin((client) => page(client, mode, status, first.answered[0] ?? null));
      expect(next.answered).toHaveLength(calls - 1);
      expect(next.read).toBeLessThanOrEqual(2 * PAGE);
    },
  );
});
