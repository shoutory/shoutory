import type { Client } from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import {
  cloneTemplate,
  readTestEnv,
  type TestDatabase,
  withAdminClient,
} from "../../src/testing/template.js";
import { seedMembers, WA } from "../support/members-seed.js";
import { plantSent, type Sent } from "../support/pile-seed.js";
import { forgetStatistics, plansOf, rowsRead } from "../support/plan-reads.js";

const env = readTestEnv();
const PILE = 5000;
const TABLES = [
  "app.posts",
  "app.post_variants",
  "app.operations",
  "app.operation_attempts",
  "app.operation_resolutions",
];

let db: TestDatabase;
let sent: Sent[];
const admin = <T>(run: (client: Client) => Promise<T>) => withAdminClient(env, db.name, run);

beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
  await admin(async (client) => {
    await seedMembers(client);
    await forgetStatistics(client, TABLES);
    sent = await plantSent(client, WA, PILE);
  });
}, 60_000);
afterAll(() => db.drop());

// Every table a removal empties, that names a workspace and has no index that leads with it. An index of only the rows
// that name a workspace serves a removal too.
const UNLED = `SELECT c.table_name FROM app.tenant_data_catalog AS c
  CROSS JOIN LATERAL to_regclass(CASE WHEN c.table_name LIKE '%.%' THEN c.table_name ELSE 'app.' || c.table_name END)
    AS t (oid)
  JOIN pg_attribute AS w ON w.attrelid = t.oid AND w.attname = 'workspace_id' AND NOT w.attisdropped
  WHERE c.purged AND NOT EXISTS (SELECT 1 FROM pg_index AS i
    WHERE i.indrelid = t.oid AND i.indkey[0] = w.attnum
      AND (i.indpred IS NULL OR pg_get_expr(i.indpred, i.indrelid) = '(workspace_id IS NOT NULL)'))
  ORDER BY c.table_name`;

describe("what the removal of a workspace relies on", () => {
  it("has an index that leads with the workspace on every table it empties", async () => {
    const unled = await admin(async (client) => (await client.query(UNLED)).rows);
    expect(unled.map((row) => row.table_name as string)).toEqual([]);
  });
});

// The outcomes of a few named targets, as the removal counts them before it deletes them.
async function outcomes(client: Client, variants: string[]) {
  let answered: string[] = [];
  const plans = await plansOf(client, async () => {
    const answer = await client.query(
      "SELECT variant_id, outcome FROM app.target_outcomes('-infinity', 'infinity', $1, NULL, $2)",
      [WA, variants],
    );
    answered = answer.rows.map((row) => `${row.variant_id} ${row.outcome}`).sort();
  });
  return { answered, read: rowsRead(plans) };
}

describe.each(["without statistics", "with fresh statistics"])(
  "the outcomes of a few targets of a workspace with many operations, %s",
  (statistics) => {
    beforeAll(async () => {
      if (statistics === "with fresh statistics")
        await admin(async (client) => {
          for (const table of TABLES) await client.query(`ANALYZE ${table}`);
        });
    });

    it("answers each and takes their operations and attempts by their own keys", async () => {
      const few = sent.slice(0, 5).map((one) => one.variant);
      const { answered, read } = await admin((client) => outcomes(client, few));
      expect(answered).toEqual(few.map((variant) => `${variant} published`).sort());
      const most = Math.max(read.operations ?? 0, read.operation_attempts ?? 0);
      expect(most, JSON.stringify(read)).toBeLessThanOrEqual(10 * few.length);
    });
  },
);
