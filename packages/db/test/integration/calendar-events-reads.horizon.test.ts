import type { Client } from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import {
  cloneTemplate,
  readTestEnv,
  type TestDatabase,
  withAdminClient,
} from "../../src/testing/template.js";
import { seedMembers, U, WA, WB } from "../support/members-seed.js";
import { plantSent, type Sent } from "../support/pile-seed.js";
import { forgetStatistics, plansOf, rowsRead } from "../support/plan-reads.js";

const env = readTestEnv();
const NIL = "00000000-0000-0000-0000-000000000000";
const PILE = 5000;
const TABLES = ["app.posts", "app.post_variants", "app.operations", "app.outbox"];

let db: TestDatabase;
let mine: Sent[];
let theirs: Sent[];
const admin = <T>(run: (client: Client) => Promise<T>) => withAdminClient(env, db.name, run);

async function announce(client: Client, workspace: string, type: string, key: string, value: string) {
  await client.query(
    "INSERT INTO app.outbox (workspace_id, type, payload) VALUES ($1, $2, jsonb_build_object($3::text, $4::text))",
    [workspace, type, key, value],
  );
}

beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
  await admin(async (client) => {
    await seedMembers(client);
    await forgetStatistics(client, TABLES);
    mine = await plantSent(client, WA, PILE);
    theirs = await plantSent(client, WB, 1);
    await client.query("SET session_replication_role = replica");
    await announce(client, WA, "operation.state_changed", "operation_id", String(mine[0]?.operation));
    await announce(client, WA, "post.rescheduled", "variant_id", String(mine[1]?.variant));
    // Names another workspace's operation and target: neither may be answered.
    await announce(client, WA, "operation.state_changed", "operation_id", String(theirs[0]?.operation));
    await announce(client, WA, "post.rescheduled", "variant_id", String(theirs[0]?.variant));
    await announce(client, WA, "operation.state_changed", "operation_id", String(mine[2]?.operation));
  });
}, 60_000);
afterAll(() => db.drop());

interface Reader {
  settings: Record<string, string>;
  sql: string;
}
const READERS: [string, Reader][] = [
  [
    "the central reader",
    {
      settings: { "app.principal_kind": "job", "app.job_purpose": "calendar_events" },
      sql: `SELECT variant_id FROM app.calendar_events_since('0', '${NIL}', 100) WHERE id IS NOT NULL`,
    },
  ],
  [
    "a member's replay",
    {
      settings: {
        "app.principal_kind": "user",
        "app.principal_id": U.editor,
        "app.workspace_ids": `{${WA}}`,
      },
      sql: `SELECT variant_id FROM app.calendar_events_after('${WA}', $1, '${NIL}', 100) WHERE id IS NOT NULL`,
    },
  ],
];

async function page(client: Client, reader: Reader) {
  let variants: string[] = [];
  // The member's replay starts from a cursor no older than the oldest event.
  const oldest = (await client.query("SELECT min(xid)::text AS xid FROM app.outbox")).rows[0].xid;
  const values = reader.sql.includes("$1") ? [oldest] : [];
  await client.query("BEGIN");
  for (const [name, value] of Object.entries(reader.settings))
    await client.query("SELECT set_config($1, $2, true)", [name, value]);
  const plans = await plansOf(client, async () => {
    await client.query("SET LOCAL ROLE shoutory_app");
    variants = (await client.query(reader.sql, values)).rows.map((row) => row.variant_id as string);
    await client.query("RESET ROLE");
  });
  await client.query("ROLLBACK");
  return { variants, read: rowsRead(plans) };
}

describe.each(["without statistics", "with fresh statistics"])(
  "a page of calendar events in a workspace of many targets, %s",
  (statistics) => {
    beforeAll(async () => {
      if (statistics === "with fresh statistics")
        await admin(async (client) => {
          for (const table of TABLES) await client.query(`ANALYZE ${table}`);
        });
    });

    it.each(READERS)("for %s, takes few rows and shows no other workspace's target", async (_who, reader) => {
      const { variants, read } = await admin((client) => page(client, reader));
      expect(variants).toEqual([mine[0]?.variant, mine[1]?.variant, mine[2]?.variant]);
      // Five events: a few rows of each table for each, whatever the workspace holds.
      const most = Math.max(read.post_variants ?? 0, read.posts ?? 0, read.operations ?? 0);
      expect(most, JSON.stringify(read)).toBeLessThanOrEqual(30);
    });
  },
);
