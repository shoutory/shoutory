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

const env = readTestEnv();

let db: TestDatabase;
const admin = <T>(run: (client: Client) => Promise<T>) => withAdminClient(env, db.name, run);
const rows = (sql: string, params: unknown[] = []) =>
  admin(async (client) => (await client.query(sql, params)).rows);
beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
  await admin((client) => seedMembers(client));
});
afterAll(() => db.drop());

const LEDGER: TenantCtx = { principalKind: "job", principalId: randomUUID(), jobPurpose: "ledger" };
const ADMIT = "SELECT * FROM app.admit_due_targets(100, $1::jsonb)";
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface Thread {
  provider: string;
  map: string;
  post: string;
  variant: string;
}
interface Op {
  kind: "publish" | "delete";
  part: number;
  state: string;
}
const snapshotOf = (channel: unknown, parts: number) => ({
  version: 1,
  draft: {
    variants: [
      {
        channel_id: channel,
        locale: null,
        post_type: "text",
        text: "root",
        parts: Array.from({ length: parts - 1 }, (_, i) => ({
          kind: "thread_reply",
          text: `part ${i + 1}`,
        })),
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
});

// A thread of `parts` published parts, in the state a follow-up admission acts on.
async function thread(parts: number, removing: boolean): Promise<Thread> {
  const provider = `lock-order-${randomUUID().slice(0, 8)}`;
  const [channel] = await rows(
    `INSERT INTO app.channels (workspace_id, provider_id, account_kind, provider_account_id, display_name, connection_state)
     VALUES ($1, $2, 'profile', $2, $2, 'connected') RETURNING id`,
    [WA, provider],
  );
  const [post] = await rows(
    "INSERT INTO app.posts (workspace_id, author_kind, author_id, status) VALUES ($1, 'user', $2, 'scheduled') RETURNING id",
    [WA, U.editor],
  );
  const snapshot = snapshotOf(channel?.id, parts);
  const [version] = await rows(
    `INSERT INTO app.post_versions (workspace_id, post_id, version_no, kind, snapshot, snapshot_hash, created_by)
     VALUES ($1, $2, 1, 'scheduled', $3::jsonb, decode(repeat('ab', 32), 'hex'), $4) RETURNING id`,
    [WA, post?.id, JSON.stringify(snapshot), U.editor],
  );
  const [variant] = await rows(
    `INSERT INTO app.post_variants (workspace_id, post_id, channel_id, schedule_state, frozen_version_id, presence, published_at, external_id)
     VALUES ($1, $2, $3, $4, $5, $6, now(), 'remote-0') RETURNING id`,
    [
      WA,
      post?.id,
      channel?.id,
      removing ? "settled" : "in_progress",
      version?.id,
      removing ? "removal_pending" : "present",
    ],
  );
  const t: Thread = {
    provider,
    map: JSON.stringify({
      [provider]: { margin_seconds: 300, lease_seconds: { publish: 60, edit: 60, delete: 60 } },
    }),
    post: String(post?.id),
    variant: String(variant?.id),
  };
  const published: Op[] = Array.from({ length: removing ? parts : 1 }, (_, part) => ({
    kind: "publish",
    part,
    state: "published",
  }));
  const root: Op = { kind: "delete", part: parts - 1, state: "published" };
  for (const op of removing ? [...published, root] : published) {
    await plantOp(t, String(channel?.id), String(version?.id), op);
  }
  return t;
}

async function plantOp(t: Thread, channel: string, version: string, o: Op): Promise<void> {
  await admin(async (client) => {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query(
      `INSERT INTO app.operations (workspace_id, variant_id, channel_id, provider_id, queue, kind, part_index, state,
         effect, fencing_token, last_actor, idempotency_marker, requested_by, lease_seconds, frozen_version_id,
         frozen_snapshot_hash, due_at, next_attempt_at, lateness_deadline, external_id, settled_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'confirmed', 1, 'S', $9, $10, 60, $11, decode(repeat('ab', 32), 'hex'),
         now() - interval '2 minutes', now() - interval '1 minute', now() + interval '2 hours', $12, now())`,
      [
        WA,
        t.variant,
        channel,
        t.provider,
        `publish.${t.provider}`,
        o.kind,
        o.part,
        o.state,
        `plant-${randomUUID()}`,
        U.editor,
        version,
        `remote-${o.part}`,
      ],
    );
    await client.query("COMMIT");
  });
}

// A scheduled root that is due and has no operation yet.
async function dueTarget(): Promise<Thread> {
  const t = await thread(1, false);
  await admin(async (client) => {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query("DELETE FROM app.operations WHERE variant_id = $1", [t.variant]);
    await client.query(
      `UPDATE app.post_variants SET schedule_state = 'scheduled', published_at = NULL, external_id = NULL,
         local_due = '2099-01-05 09:00', due_tz = 'UTC', due_at = now() - interval '1 minute' WHERE id = $1`,
      [t.variant],
    );
    await client.query("COMMIT");
  });
  return t;
}

// What a follow-up admission leaves to a writer that takes locks in the order of the ending definers (post, then
// variant), and the other way round.
// The root's variant is locked before its post, as for every due target, so only the skip itself is asked of it.
describe("admission of a due root whose post another session holds", () => {
  it("skips it without waiting and admits it the next time", async () => {
    const t = await dueTarget();
    const seen = await admin(async (holder) => {
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM app.posts WHERE workspace_id = $1 AND id = $2 FOR NO KEY UPDATE", [
        WA,
        t.post,
      ]);
      const other = await openTx(db.pool("worker"), LEDGER);
      try {
        const admitted = other.query(ADMIT, [t.map]).then((answer) => answer.rows.length);
        const first = await Promise.race([admitted, sleep(1500).then(() => "waiting" as const)]);
        await holder.query("COMMIT");
        await admitted;
        return first;
      } finally {
        await other.query("ROLLBACK");
        other.release();
      }
    });
    expect(seen).toBe(0);
    const late = await openTx(db.pool("worker"), LEDGER);
    try {
      const answer = (await late.query(ADMIT, [t.map])).rows;
      expect(answer.filter((row) => row.variant_id === t.variant)).toHaveLength(1);
    } finally {
      await late.query("ROLLBACK");
      late.release();
    }
  }, 30_000);
});

const ARMS: [string, () => Promise<Thread>][] = [
  ["a delete of the next lower part", () => thread(2, true)],
  ["the next part of a thread", () => thread(2, false)],
];
describe("a follow-up admission and a writer that locks the post first", () => {
  it.each(ARMS)(
    "%s skips a target whose post another session holds, waits for nothing and leaves its variant unlocked",
    async (_what, plant) => {
      const t = await plant();
      const seen = await admin(async (holder) => {
        await holder.query("BEGIN");
        await holder.query("SET LOCAL lock_timeout = '4s'");
        await holder.query("SELECT 1 FROM app.posts WHERE workspace_id = $1 AND id = $2 FOR NO KEY UPDATE", [
          WA,
          t.post,
        ]);
        const other = await openTx(db.pool("worker"), LEDGER);
        let holderError: unknown;
        try {
          const admitted = other.query(ADMIT, [t.map]).then(
            (answer) => ({ rows: answer.rows.filter((row) => row.variant_id === t.variant) }),
            (error: unknown) => ({ error }),
          );
          const first = await Promise.race([admitted, sleep(1500).then(() => "waiting" as const)]);
          try {
            await holder.query(
              "SELECT 1 FROM app.post_variants WHERE workspace_id = $1 AND id = $2 FOR NO KEY UPDATE",
              [WA, t.variant],
            );
          } catch (error) {
            holderError = error;
            await holder.query("ROLLBACK");
          }
          await holder.query("COMMIT").catch(() => undefined);
          const done = await admitted;
          return { first, holderError, done };
        } finally {
          await other.query("ROLLBACK");
          other.release();
        }
      });
      expect(seen.first).not.toBe("waiting");
      expect(seen.first).toEqual({ rows: [] });
      expect(seen.holderError).toBeUndefined();
      expect(seen.done).toEqual({ rows: [] });
      const late = await openTx(db.pool("worker"), LEDGER);
      try {
        const answer = (await late.query(ADMIT, [t.map])).rows;
        expect(answer.filter((row) => row.variant_id === t.variant)).toHaveLength(1);
      } finally {
        await late.query("ROLLBACK");
        late.release();
      }
    },
    30_000,
  );
});
