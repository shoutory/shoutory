import type { Client } from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import {
  cloneTemplate,
  readTestEnv,
  type TestDatabase,
  withAdminClient,
} from "../../src/testing/template.js";
import { forgetStatistics, plansOf, rowsRead } from "../support/plan-reads.js";

const env = readTestEnv();
const PILE = 5000;
const LIMIT = 10;

let db: TestDatabase;
let little: string[];
const admin = <T>(run: (client: Client) => Promise<T>) => withAdminClient(env, db.name, run);

// Waiting events of one type, in the order they are to be claimed in.
async function plant(client: Client, type: string, count: number): Promise<string[]> {
  const made = await client.query(
    `WITH made AS (INSERT INTO app.outbox (type, payload) SELECT $1, '{}' FROM generate_series(1, $2::int)
       RETURNING id) SELECT id FROM made ORDER BY id`,
    [type, count],
  );
  return made.rows.map((row) => row.id as string);
}

beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
  await admin(async (client) => {
    await forgetStatistics(client, ["app.outbox"]);
    await client.query("SET session_replication_role = replica");
    await plant(client, "pile.waiting", PILE);
    little = await plant(client, "little.waiting", 3);
  });
}, 60_000);
afterAll(() => db.drop());

interface Lane {
  only: string[] | null;
  skip: string[] | null;
}

// One claim of a lane, rolled back, so that the same events wait for the next row.
async function claim(client: Client, lane: Lane) {
  let claimed: string[] = [];
  await client.query("BEGIN");
  const plans = await plansOf(client, async () => {
    const answer = await client.query("SELECT id FROM app.outbox_claim($1, $2, $3)", [
      LIMIT,
      lane.only,
      lane.skip,
    ]);
    claimed = answer.rows.map((row) => row.id as string);
  });
  await client.query("ROLLBACK");
  const read = Object.entries(rowsRead(plans)).filter(([table]) => table.startsWith("outbox"));
  return { claimed, read: read.reduce((sum, [, rows]) => sum + rows, 0) };
}

describe.each(["without statistics", "with fresh statistics"])(
  "a claim of one lane behind a large pile of another, %s",
  (statistics) => {
    beforeAll(async () => {
      if (statistics === "with fresh statistics") await admin((client) => client.query("ANALYZE app.outbox"));
    });

    it.each([
      ["a lane with no work", { only: ["quiet.waiting"], skip: null }, 0],
      ["a lane with little work, asked by its type", { only: ["little.waiting"], skip: null }, 3],
      // A type that no lane lists still has to be claimed, by the lane that takes all but the listed ones.
      ["the lane of every other type", { only: null, skip: ["pile.waiting"] }, 3],
    ] as [string, Lane, number][])("%s takes few rows of the outbox", async (_name, lane, count) => {
      const { claimed, read } = await admin((client) => claim(client, lane));
      expect(claimed).toEqual(little.slice(0, count));
      // The rows it claims, each read again by the update that marks them.
      expect(read).toBeLessThanOrEqual(5 * LIMIT);
    });
  },
);

// Events of a waiting pile, and many workspaces that each have an endpoint.
async function manyListeners(client: Client): Promise<void> {
  await client.query("BEGIN");
  await client.query("SET LOCAL session_replication_role = replica");
  await plant(client, "many.waiting", 200_000);
  await client.query(
    `INSERT INTO app.webhook_endpoints (workspace_id, url, event_types, secret_format_version, secret_key_id,
       secret_iv, secret_ciphertext, secret_auth_tag, secret_wrap_iv, secret_wrap_tag, secret_wrapped_dek)
     SELECT uuidv7(), 'https://example.test/hook', '{post.published}', 1, 'k1', '', '', '', '', '', ''
       FROM generate_series(1, 5000)`,
  );
  await client.query("COMMIT");
  await client.query("ANALYZE app.webhook_endpoints, app.outbox");
}

// The question as the worker asks it, on a generic plan, with the rows each table gave; rolled back.
async function askedOf(client: Client, workspaces: string[]) {
  let found = 0;
  await client.query("BEGIN");
  await client.query(
    `SELECT set_config('app.principal_kind', 'job', true), set_config('app.job_purpose', 'ledger', true)`,
  );
  await client.query("SET LOCAL plan_cache_mode = force_generic_plan");
  const plans = await plansOf(client, async () => {
    await client.query("SET LOCAL ROLE shoutory_worker");
    const answer = await client.query("SELECT * FROM app.webhook_listened($1, $2)", [
      workspaces,
      workspaces.map(() => "post.published"),
    ]);
    found = answer.rowCount ?? 0;
    await client.query("RESET ROLE");
  });
  await client.query("ROLLBACK");
  return { found, read: rowsRead(plans) };
}

// The relay's one question a round: which events an endpoint takes. It reads endpoints, never the events.
describe("the question of which events a round's endpoints take", () => {
  it("reads the asked workspaces' endpoints alone, among thousands of endpoints and 200,000 events", async () => {
    const { found, read } = await admin(async (client) => {
      await manyListeners(client);
      const { rows } = await client.query("SELECT workspace_id FROM app.webhook_endpoints LIMIT 2");
      return askedOf(
        client,
        rows.map((row) => row.workspace_id as string),
      );
    });
    expect(found).toBe(2);
    expect(Object.keys(read)).toEqual(["webhook_endpoints"]);
    expect(read.webhook_endpoints).toBeLessThanOrEqual(4);
  }, 300_000);
});
