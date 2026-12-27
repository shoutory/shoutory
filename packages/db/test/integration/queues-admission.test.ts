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
import { asUser, OA, seedMembers, U, WA } from "../support/members-seed.js";
import { openTx } from "../support/race.js";

// A paused queue holds the first admission of its posts and nothing else; resuming never publishes late.
const env = readTestEnv();

let db: TestDatabase;
const admin = <T>(run: (client: Client) => Promise<T>) => withAdminClient(env, db.name, run);
const rows = (sql: string, params: unknown[] = []) =>
  admin(async (client) => (await client.query(sql, params)).rows);

const LEDGER: TenantCtx = { principalKind: "job", principalId: randomUUID(), jobPurpose: "ledger" };
const EDITOR: TenantCtx = {
  ...asUser(U.editor),
  organizationId: OA,
  workspaceIds: [WA],
  writeWorkspaceId: WA,
};
async function run(pool: "app" | "worker", ctx: TenantCtx, sql: string, params: unknown[] = []) {
  const client = await openTx(db.pool(pool), ctx);
  try {
    const answer = (await client.query(sql, params)).rows;
    await client.query("COMMIT");
    return answer;
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
}

const PROVIDER = "queue-admission";
let channel = "";
beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
  await admin((client) => seedMembers(client));
  channel = (
    await rows(
      `INSERT INTO app.channels (workspace_id, provider_id, account_kind, provider_account_id, display_name, connection_state)
       VALUES ($1, $2, 'profile', $2, $2, 'connected') RETURNING id`,
      [WA, PROVIDER],
    )
  )[0]?.id as string;
});
afterAll(() => db.drop());

const FACTS = { [PROVIDER]: { margin_seconds: 300, lease_seconds: { publish: 60, edit: 60, delete: 60 } } };
const admit = () =>
  run("worker", LEDGER, "SELECT * FROM app.admit_due_targets(500, $1::jsonb)", [JSON.stringify(FACTS)]);
const operationsOf = (variant: string) =>
  rows("SELECT state, kind, part_index FROM app.operations WHERE variant_id = $1 ORDER BY part_index", [
    variant,
  ]);

async function makeQueue(paused: boolean): Promise<string> {
  const [queue] = await rows(
    "INSERT INTO app.queues (workspace_id, name, tz, paused_at) VALUES ($1, 'Held', 'UTC', CASE WHEN $2 THEN now() END) RETURNING id",
    [WA, paused],
  );
  return queue?.id as string;
}

// A scheduled variant of a post in the queue, due `dueIn` seconds from now (negative: in the past).
async function planted(queue: string | null, dueIn: number): Promise<string> {
  const [post] = await rows(
    "INSERT INTO app.posts (workspace_id, author_kind, author_id, status, queue_id) VALUES ($1, 'user', $2, 'scheduled', $3) RETURNING id",
    [WA, U.editor, queue],
  );
  const [variant] = await rows(
    `INSERT INTO app.post_variants (workspace_id, post_id, channel_id, schedule_state, due_at)
     VALUES ($1, $2, $3, 'scheduled', now() + make_interval(secs => $4::float8)) RETURNING id`,
    [WA, post?.id, channel, dueIn],
  );
  if (queue !== null)
    await rows(
      "UPDATE app.posts SET queue_slot_at = (SELECT due_at FROM app.post_variants WHERE id = $2) WHERE id = $1",
      [post?.id, variant?.id],
    );
  return variant?.id as string;
}

describe("a paused queue holds the first admission of its posts", () => {
  it("skips a due variant while paused, and sends it on resume while it is within the lateness window", async () => {
    const queue = await makeQueue(true);
    const variant = await planted(queue, -5);
    await admit();
    expect(await operationsOf(variant)).toEqual([]);
    await run("app", EDITOR, "SELECT app.resume_queue($1, $2)", [WA, queue]);
    await admit();
    expect((await operationsOf(variant)).map((op) => [op.kind, op.state])).toEqual([["publish", "pending"]]);
  });

  it("makes a variant past the lateness window missed on resume, never sent late", async () => {
    const queue = await makeQueue(true);
    const variant = await planted(queue, -3 * 3600);
    await admit();
    expect(await operationsOf(variant)).toEqual([]);
    await run("app", EDITOR, "SELECT app.resume_queue($1, $2)", [WA, queue]);
    await admit();
    expect((await operationsOf(variant)).map((op) => op.state)).toEqual(["missed"]);
  });

  it("deleting the paused queue frees its held posts: one inside the lateness window is sent, one past it is missed", async () => {
    const queue = await makeQueue(true);
    const [recent, stale] = [await planted(queue, -5), await planted(queue, -3 * 3600)];
    await admit();
    expect(await operationsOf(recent)).toEqual([]);
    await run("app", EDITOR, "SELECT * FROM app.queue_delete($1, $2, 1)", [WA, queue]);
    await admit();
    expect((await operationsOf(recent)).map((op) => op.state)).toEqual(["pending"]);
    expect((await operationsOf(stale)).map((op) => op.state)).toEqual(["missed"]);
  });

  it("does not hold a post of a running queue or of no queue", async () => {
    const running = await makeQueue(false);
    const [inQueue, alone] = [await planted(running, -5), await planted(null, -5)];
    await admit();
    expect((await operationsOf(inQueue)).length).toBe(1);
    expect((await operationsOf(alone)).length).toBe(1);
  });
});

describe("a paused queue and a variant sent away from its slot", () => {
  it("holds only what is still due at the slot: a variant sent now goes, the one at the slot waits", async () => {
    const waiting = await planted(await makeQueue(true), -5);
    await rows(
      `UPDATE app.posts AS p SET queue_slot_at = v.due_at FROM app.post_variants AS v
       WHERE v.id = $1 AND p.id = v.post_id`,
      [waiting],
    );
    const [sentNow] = await rows(
      `INSERT INTO app.post_variants (workspace_id, post_id, channel_id, locale, schedule_state, due_at)
       SELECT workspace_id, post_id, channel_id, 'ar', 'scheduled', now() - interval '1 second'
       FROM app.post_variants WHERE id = $1 RETURNING id`,
      [waiting],
    );
    await admit();
    expect((await operationsOf(sentNow?.id as string)).map((op) => op.state)).toEqual(["pending"]);
    expect(await operationsOf(waiting)).toEqual([]);
  });
});

describe("a paused queue and a thread that already started", () => {
  it("does not hold the follow-up parts of a thread that already started", async () => {
    const queue = await makeQueue(true);
    const variant = await plantStartedThread(queue);
    await admit();
    expect((await operationsOf(variant)).map((op) => [op.part_index, op.state])).toEqual([
      [0, "published"],
      [1, "pending"],
    ]);
  });
});

describe("a queued variant is admitted once, at its time", () => {
  it("is left alone before its due time and admitted exactly once after it", async () => {
    const queue = await makeQueue(false);
    const early = await planted(queue, 1_800);
    const soon = await planted(queue, 100);
    await admit();
    await admit();
    expect(await operationsOf(early)).toEqual([]);
    expect((await operationsOf(soon)).length).toBe(1);
  });
});

async function plantStartedThread(queue: string): Promise<string> {
  const [post] = await rows(
    "INSERT INTO app.posts (workspace_id, author_kind, author_id, status, queue_id) VALUES ($1, 'user', $2, 'scheduled', $3) RETURNING id",
    [WA, U.editor, queue],
  );
  const snapshot = {
    version: 1,
    draft: {
      variants: [
        {
          channel_id: channel,
          locale: null,
          post_type: "text",
          text: "root",
          parts: [{ kind: "thread_reply", text: "part 1" }],
          settings: {},
          media: [],
        },
      ],
    },
    resolved: {
      variants: [{ channel_id: channel, locale: null, settings: {} }],
      media: {},
      manifestDigest: {},
    },
  };
  const [version] = await rows(
    `INSERT INTO app.post_versions (workspace_id, post_id, version_no, kind, snapshot, snapshot_hash, created_by)
     VALUES ($1, $2, 1, 'scheduled', $3::jsonb, decode(repeat('ab', 32), 'hex'), $4) RETURNING id`,
    [WA, post?.id, JSON.stringify(snapshot), U.editor],
  );
  const [variant] = await rows(
    `INSERT INTO app.post_variants (workspace_id, post_id, channel_id, schedule_state, frozen_version_id, published_at,
       external_id, due_at)
     VALUES ($1, $2, $3, 'in_progress', $4, now(), 'remote-0', now() - interval '2 minutes') RETURNING id`,
    [WA, post?.id, channel, version?.id],
  );
  await admin(async (client) => {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query(
      `INSERT INTO app.operations (workspace_id, variant_id, channel_id, provider_id, queue, kind, part_index, state,
         effect, fencing_token, last_actor, idempotency_marker, requested_by, lease_seconds, frozen_version_id,
         frozen_snapshot_hash, due_at, next_attempt_at, lateness_deadline, external_id, settled_at)
       VALUES ($1, $2, $3, $4, $5, 'publish', 0, 'published', 'confirmed', 1, 'S', $6, $7, 60, $8,
         decode(repeat('ab', 32), 'hex'), now() - interval '2 minutes', now() - interval '1 minute',
         now() + interval '2 hours', 'remote-0', now())`,
      [
        WA,
        variant?.id,
        channel,
        PROVIDER,
        `publish.${PROVIDER}`,
        `plant-${randomUUID()}`,
        U.editor,
        version?.id,
      ],
    );
    await client.query("COMMIT");
  });
  return variant?.id as string;
}
