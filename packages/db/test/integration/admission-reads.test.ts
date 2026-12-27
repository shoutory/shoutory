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
import { plantSent } from "../support/pile-seed.js";
import { forgetStatistics, plansOf, rowsRead } from "../support/plan-reads.js";

const env = readTestEnv();
const PILE = 5000;
const DUE = 5;
const TABLES = ["app.posts", "app.post_variants", "app.operations", "app.channels", "app.workspaces"];
const PROVIDERS = JSON.stringify({ "pile-net": { margin_seconds: 300, lease_seconds: { publish: 60 } } });

let db: TestDatabase;
const admin = <T>(run: (client: Client) => Promise<T>) => withAdminClient(env, db.name, run);

const TARGETS = `WITH g AS (SELECT uuidv7() AS post FROM generate_series(1, $3::int)),
  p AS (INSERT INTO app.posts (id, workspace_id, author_kind, author_id, status)
    SELECT post, $1, 'user', $2, 'scheduled' FROM g)
  INSERT INTO app.post_variants (workspace_id, post_id, channel_id, schedule_state, due_at)
  SELECT $1, post, $4, 'scheduled', now() + make_interval(secs => $5::float8) FROM g`;
const PAST = -30;
// Later than any provider's margin reaches: a pile of these must not be read at all.
const AHEAD = 2 * 24 * 3600;

beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
  await admin(async (client) => {
    await seedMembers(client);
    await forgetStatistics(client, TABLES);
    await plantSent(client, WA, PILE);
    const account = randomUUID();
    const channel = await client.query(
      `INSERT INTO app.channels (workspace_id, provider_id, account_kind, provider_account_id, display_name,
         connection_state) VALUES ($1, 'pile-net', 'profile', $2, $2, 'connected') RETURNING id`,
      [WA, account],
    );
    await client.query(TARGETS, [WA, U.editor, DUE, channel.rows[0].id, PAST]);
    await client.query(TARGETS, [WA, U.editor, PILE, channel.rows[0].id, AHEAD]);
  });
}, 60_000);
afterAll(() => db.drop());

// One admission, rolled back, so that the targets are due again for the next look.
async function admission(client: Client) {
  let admitted = 0;
  await client.query("BEGIN");
  await client.query(
    "SELECT set_config('app.principal_kind', 'job', true), set_config('app.job_purpose', 'ledger', true)",
  );
  const plans = await plansOf(client, async () => {
    await client.query("SET LOCAL ROLE shoutory_worker");
    admitted =
      (await client.query("SELECT * FROM app.admit_due_targets(100, $1::jsonb)", [PROVIDERS])).rowCount ?? 0;
    await client.query("RESET ROLE");
  });
  await client.query("ROLLBACK");
  return { admitted, read: rowsRead(plans) };
}

describe.each(["without statistics", "with fresh statistics"])(
  "an admission of few targets in a workspace of many posts, %s",
  (statistics) => {
    beforeAll(async () => {
      if (statistics === "with fresh statistics")
        await admin(async (client) => {
          for (const table of TABLES) await client.query(`ANALYZE ${table}`);
        });
    });

    it("admits them and takes rows of the workspace by the batch, not by the pile", async () => {
      const { admitted, read } = await admin(admission);
      expect(admitted).toBe(DUE);
      // Each of the statements of one admission may read the batch's own rows again.
      const most = Math.max(read.posts ?? 0, read.post_variants ?? 0, read.operations ?? 0);
      expect(most, JSON.stringify(read)).toBeLessThanOrEqual(20 * DUE);
    });
  },
);
