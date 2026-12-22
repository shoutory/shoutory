import { randomUUID } from "node:crypto";
import { type Client, Pool } from "pg";
import { afterAll, beforeAll, inject } from "vitest";
import type { TenantCtx } from "../../src/context/with-tenant.js";
import {
  cloneTemplate,
  readTestEnv,
  type TestDatabase,
  withAdminClient,
  withDatabase,
} from "../../src/testing/template.js";
import { seedMembers } from "./members-seed.js";
import { openTx } from "./race.js";

export interface Answer {
  rows: Record<string, unknown>[];
  error: { code?: string; message?: string } | undefined;
}

export type Pools = "app" | "worker" | "auth";

// One migrated clone of the template for a test file, with the superuser helpers the approval tests share.
export function approvalDb() {
  const env = readTestEnv();
  let db: TestDatabase | undefined;
  let adminPool: Pool | undefined;
  const need = <T>(value: T | undefined): T => {
    if (value === undefined) throw new Error("the database is not ready");
    return value;
  };
  beforeAll(async () => {
    db = await cloneTemplate(env, inject("shoutoryTemplate"));
    adminPool = new Pool({ connectionString: withDatabase(env.adminUrl, db.name), max: 4 });
    await withAdminClient(env, db.name, (client) => seedMembers(client));
  });
  afterAll(async () => {
    await adminPool?.end();
    await db?.drop();
  });
  const admin = <T>(run: (client: Client) => Promise<T>) => withAdminClient(env, need(db).name, run);
  const rows = (sql: string, params: unknown[] = []) =>
    admin(async (client) => (await client.query(sql, params)).rows);
  // Runs one statement as the role and context a caller would have, and answers its rows or its error.
  async function exec(ctx: TenantCtx | null, sql: string, params: unknown[] = [], pool: Pools = "app") {
    const client = await openTx(need(db).pool(pool), ctx);
    const answer: Answer = { rows: [], error: undefined };
    try {
      answer.rows = (await client.query(sql, params)).rows;
      await client.query("COMMIT");
    } catch (error) {
      answer.error = error as Answer["error"];
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
    return answer;
  }
  // One admission run, as the ledger job does it.
  const admit = () => exec(LEDGER, "SELECT * FROM app.admit_due_targets(500, $1::jsonb)", [FACTS], "worker");
  return {
    admin,
    admit,
    rows,
    exec,
    pool: (name: Pools) => need(db).pool(name),
    adminPool: () => need(adminPool),
  };
}

export const IP = Buffer.alloc(32, 1);
// A far due time, and the schedule of the chosen targets (all when null) for it.
export const AT = "'2099-07-01 10:00', 'UTC', '2099-07-01T10:00:00Z', false";
export const SCHEDULE = `SELECT * FROM app.post_schedule($1, $2, $3::uuid[], ${AT}, $4, NULL)`;
// The provider facts a route reads from the registry and passes to admission and to a decision.
export const FACTS = JSON.stringify({
  "approval-floor": { margin_seconds: 300, lease_seconds: { publish: 60, edit: 60, delete: 60 } },
});
export const requestId = () => `req-${randomUUID()}`;
export const LEDGER: TenantCtx = { principalKind: "job", principalId: randomUUID(), jobPurpose: "ledger" };
