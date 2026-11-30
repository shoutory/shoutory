import { randomUUID } from "node:crypto";
import type { Client } from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import type { TenantCtx } from "../../src/context/with-tenant.js";
import {
  cloneTemplate,
  readTestEnv,
  type TestDatabase,
  withAdminClient,
} from "../../src/testing/template.js";
import { seedMembers, U, WA } from "../support/members-seed.js";
import { openTx } from "../support/race.js";

// Occurrences are posts like any other: the unchanged admission tick turns each one into an operation of its own at
// its time, and a target it refuses does not stop the next.
const env = readTestEnv();
let db: TestDatabase;
const admin = <T>(run: (client: Client) => Promise<T>) => withAdminClient(env, db.name, run);
const rows = (sql: string, params: unknown[] = []) =>
  admin(async (client) => (await client.query(sql, params)).rows);

const JOB: TenantCtx = { principalKind: "job", principalId: randomUUID(), jobPurpose: "maintenance" };
const LEDGER: TenantCtx = { principalKind: "job", principalId: randomUUID(), jobPurpose: "ledger" };
const PROVIDER = "recurrence-admission";
const FACTS = { [PROVIDER]: { margin_seconds: 300, lease_seconds: { publish: 60, edit: 60, delete: 60 } } };

async function run(ctx: TenantCtx, sql: string, params: unknown[] = []) {
  const client = await openTx(db.pool("worker"), ctx);
  try {
    const answer = (await client.query(sql, params)).rows;
    await client.query("COMMIT");
    return answer;
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
}

beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
  await admin((client) => seedMembers(client));
});
afterAll(() => db.drop());

async function ruleWithChannel(): Promise<{ rule: string; channel: string }> {
  const [channel] = await rows(
    `INSERT INTO app.channels (workspace_id, provider_id, account_kind, provider_account_id, display_name, connection_state)
     VALUES ($1, $2, 'profile', $3, $3, 'connected') RETURNING id`,
    [WA, PROVIDER, randomUUID()],
  );
  const [post] = await rows(
    "INSERT INTO app.posts (workspace_id, author_kind, author_id, status) VALUES ($1, 'user', $2, 'draft') RETURNING id",
    [WA, U.editor],
  );
  const snapshot = {
    draft: {
      variants: [
        { channel_id: channel?.id, post_type: "text", text: "hi", parts: [], settings: {}, media: [] },
      ],
    },
  };
  const [version] = await rows(
    `INSERT INTO app.post_versions (workspace_id, post_id, version_no, kind, snapshot, snapshot_hash, created_by)
     VALUES ($1, $2, 1, 'save', $3::jsonb, decode(repeat('ab', 32), 'hex'), $4) RETURNING id`,
    [WA, post?.id, JSON.stringify(snapshot), U.editor],
  );
  await rows("UPDATE app.posts SET current_version_id = $2 WHERE id = $1", [post?.id, version?.id]);
  await rows(
    `INSERT INTO app.post_variants (workspace_id, post_id, channel_id, "text") VALUES ($1, $2, $3, 'hi')`,
    [WA, post?.id, channel?.id],
  );
  const [rule] = await rows(
    `INSERT INTO app.recurrence_rules (workspace_id, template_post_id, name, rule, local_time, tz, starts_on, created_by)
     VALUES ($1, $2, 'Daily', 'FREQ=DAILY', '09:00', 'UTC', current_date, $3) RETURNING id`,
    [WA, post?.id, U.editor],
  );
  return { rule: rule?.id as string, channel: channel?.id as string };
}

// Creates one occurrence per offset (seconds from now) through the apply definer, with no margin of its own.
async function expandAt(rule: string, offsets: number[]): Promise<void> {
  const given = offsets.map((seconds) => {
    const due = new Date(Date.now() + seconds * 1000);
    const local = due.toISOString().slice(0, 16);
    return { occurrence_local: local, local_due: local, due_at: due.toISOString() };
  });
  const answer = await run(
    JOB,
    "SELECT * FROM app.recurrence_expand_apply($1, $2, 1, NULL, NULL, 0, $3::jsonb, false)",
    [WA, rule, JSON.stringify(given)],
  );
  expect(answer[0]?.created).toBe(offsets.length);
}

const admit = () =>
  run(LEDGER, "SELECT * FROM app.admit_due_targets(500, $1::jsonb)", [JSON.stringify(FACTS)]);
const operationsOf = (rule: string) =>
  rows(
    `SELECT o.state, o.kind, p.origin, o.variant_id FROM app.operations o
     JOIN app.post_variants v ON v.workspace_id = o.workspace_id AND v.id = o.variant_id
     JOIN app.posts p ON p.workspace_id = v.workspace_id AND p.id = v.post_id
     WHERE p.recurrence_rule_id = $1 ORDER BY o.created_at`,
    [rule],
  );

describe("occurrences of a rule reach admission one operation each", () => {
  it("admits each due occurrence as its own operation, none before its time, and a refused one does not stop the next", async () => {
    const healthy = await ruleWithChannel();
    const refused = await ruleWithChannel();
    await expandAt(healthy.rule, [100, 200, 86_400]);
    await expandAt(refused.rule, [100]);
    await rows("UPDATE app.channels SET connection_state = 'needs_reconnect' WHERE id = $1", [
      refused.channel,
    ]);
    await admit();
    await admit();
    const admitted = await operationsOf(healthy.rule);
    expect(admitted.map((op) => [op.kind, op.state, op.origin])).toEqual([
      ["publish", "pending", "recurrence"],
      ["publish", "pending", "recurrence"],
    ]);
    expect(new Set(admitted.map((op) => op.variant_id)).size).toBe(2);
    expect((await operationsOf(refused.rule)).filter((op) => op.state === "pending")).toEqual([]);
  });
});
