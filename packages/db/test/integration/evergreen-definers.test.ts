import { randomUUID } from "node:crypto";
import type { Client } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, inject, it } from "vitest";
import type { TenantCtx } from "../../src/context/with-tenant.js";
import {
  cloneTemplate,
  readTestEnv,
  type TestDatabase,
  withAdminClient,
} from "../../src/testing/template.js";
import {
  coverWorkspace,
  markAsked,
  markNeedsApproval,
  plantPolicy,
  uncoverWorkspace,
} from "../support/approval-seed.js";
import { asUser, OA, seedMembers, U, WA, WB } from "../support/members-seed.js";
import { holdThenRace, openTx } from "../support/race.js";

// An evergreen pool is two tables written only through definers. This file holds the security floor: who may call each
// definer, what a joined post is pinned to, what a refused join leaves behind, and that a fill plan applied twice or by
// two fillers at once makes one post and one claim per slot.
const env = readTestEnv();

let db: TestDatabase;
const admin = <T>(run: (client: Client) => Promise<T>) => withAdminClient(env, db.name, run);
const rows = (sql: string, params: unknown[] = []) =>
  admin(async (client) => (await client.query(sql, params)).rows);

const seat = (user: string, workspace: string): TenantCtx => ({
  ...asUser(user),
  organizationId: OA,
  workspaceIds: [workspace],
  writeWorkspaceId: workspace,
});
const EDITOR = seat(U.editor, WA);
const VIEWER = seat(U.viewer, WA);
const OUTSIDER = seat(U.bOwner, WB);
const PORTAL: TenantCtx = { principalKind: "portal", portalGrantId: randomUUID(), workspaceIds: [WA] };
const SERVICE: TenantCtx = {
  principalKind: "service",
  serviceKind: "api_key",
  principalId: randomUUID(),
  workspaceIds: [WA],
  writeWorkspaceId: WA,
};
const JOB: TenantCtx = { principalKind: "job", principalId: randomUUID(), jobPurpose: "maintenance" };

interface Answer {
  rows: Record<string, unknown>[];
  error: { code?: string; message?: string } | undefined;
}
async function exec(ctx: TenantCtx, sql: string, params: unknown[] = [], pool = "app"): Promise<Answer> {
  const client = await openTx(db.pool(pool as "app"), ctx);
  try {
    const answer = (await client.query(sql, params)).rows;
    await client.query("COMMIT");
    return { rows: answer, error: undefined };
  } catch (error) {
    return { rows: [], error: error as Answer["error"] };
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
}
async function mustRun(ctx: TenantCtx, sql: string, params: unknown[] = [], pool = "app") {
  const answer = await exec(ctx, sql, params, pool);
  if (answer.error) throw answer.error;
  return answer.rows;
}
const asWorker = (sql: string, params: unknown[] = [], ctx: TenantCtx = JOB) =>
  exec(ctx, sql, params, "worker");

const POOL_SAVE = "SELECT * FROM app.evergreen_pool_save($1, $2, $3, $4, $5)";
const POOL_DELETE = "SELECT app.evergreen_pool_delete($1, $2) AS gone";
const ITEM_ADD = "SELECT app.evergreen_item_add($1, $2, $3) AS id";
const ITEM_REMOVE = "SELECT app.evergreen_item_remove($1, $2) AS gone";
const WINDOW = 864_000;
const PAGE = `SELECT * FROM app.evergreen_pools_page(10, ${WINDOW})`;
const APPLY = "SELECT * FROM app.evergreen_fill_apply($1, $2, $3, $4::jsonb, $5)";

const DAY_MS = 86_400_000;
const daysFromNow = (days: number): string => new Date(Date.now() + days * DAY_MS).toISOString();
// The slot and last-use instants of a plan, in the form the worker reads them, to the millisecond.
const MILLIS = `to_char(last_used_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

let channelA = "";
let channelB = "";
let channelOther = "";
const channelIn = async (workspace: string) =>
  (
    await rows(
      `INSERT INTO app.channels (workspace_id, provider_id, account_kind, provider_account_id, display_name, connection_state)
       VALUES ($1, 'evergreen-floor', 'profile', $2, $2, 'connected') RETURNING id`,
      [workspace, randomUUID()],
    )
  )[0]?.id as string;

beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
  await admin((client) => seedMembers(client));
  channelA = await channelIn(WA);
  channelB = await channelIn(WA);
  channelOther = await channelIn(WB);
});
afterAll(() => db.drop());
afterEach(async () => {
  await rows("DELETE FROM app.evergreen_items");
  await rows("DELETE FROM app.evergreen_pools");
  await rows(
    `DELETE FROM app.approval_requests WHERE post_id IN (SELECT id FROM app.posts WHERE origin IN ('evergreen', 'ui'))`,
  );
  await rows("DELETE FROM app.operations");
  await rows(
    `DELETE FROM app.post_variants WHERE post_id IN (SELECT id FROM app.posts WHERE origin IN ('evergreen', 'ui'))`,
  );
  await rows("UPDATE app.posts SET current_version_id = NULL WHERE origin IN ('evergreen', 'ui')");
  await rows(
    "DELETE FROM app.post_versions WHERE post_id IN (SELECT id FROM app.posts WHERE origin IN ('evergreen', 'ui'))",
  );
  await rows("DELETE FROM app.posts WHERE origin IN ('evergreen', 'ui')");
  await rows("DELETE FROM app.queues");
  await rows("UPDATE app.channels SET connection_state = 'connected'");
  await rows("DELETE FROM app.media_assets WHERE file_name = 'gone.png'");
});

// A queue of the given channels, in Berlin, with one weekly slot; the fill gets its slots from the caller's plan.
async function plantQueue(workspace = WA, channels: string[] = [channelA, channelB]): Promise<string> {
  const [queue] = await rows(
    "INSERT INTO app.queues (workspace_id, name, tz) VALUES ($1, 'evergreen-queue', 'Europe/Berlin') RETURNING id",
    [workspace],
  );
  for (const channel of channels) {
    await rows("INSERT INTO app.queue_channels (workspace_id, queue_id, channel_id) VALUES ($1, $2, $3)", [
      workspace,
      queue?.id,
      channel,
    ]);
  }
  await rows(
    "INSERT INTO app.queue_slots (workspace_id, queue_id, weekday, local_time) VALUES ($1, $2, 1, '09:00')",
    [workspace, queue?.id],
  );
  return queue?.id as string;
}

interface Published {
  channel: string;
  daysAgo: number;
  /** The snapshot version the variant was frozen at, 1-based; each version names the channels of the post. */
  version: number;
}
// A post that went out: one version per number used, a variant per publication, frozen at its version.
async function plantPublished(
  published: Published[],
  options: { workspace?: string; origin?: string; text?: string; media?: string; postType?: string } = {},
): Promise<{ post: string; versions: string[] }> {
  const workspace = options.workspace ?? WA;
  const [post] = await rows(
    `INSERT INTO app.posts (workspace_id, author_kind, author_id, status, origin, published_at)
     VALUES ($1, 'user', $2, 'published', $3, now() - interval '1 day') RETURNING id`,
    [workspace, U.editor, options.origin ?? "ui"],
  );
  const versions: string[] = [];
  const top = Math.max(...published.map((one) => one.version));
  for (let number = 1; number <= top; number++) {
    const channels = [...new Set(published.filter((one) => one.version <= number).map((one) => one.channel))];
    const snapshot = {
      draft: {
        variants: channels.map((channel_id) => ({
          channel_id,
          post_type: options.postType ?? "text",
          text: options.text ?? `evergreen v${number}`,
          parts: [],
          settings: {},
          media: options.media === undefined ? [] : [{ media_id: options.media }],
        })),
      },
    };
    const [version] = await rows(
      `INSERT INTO app.post_versions (workspace_id, post_id, version_no, kind, snapshot, snapshot_hash, created_by)
       VALUES ($1, $2, $3, 'scheduled', $4::jsonb, decode(repeat('ab', 32), 'hex'), $5) RETURNING id`,
      [workspace, post?.id, number, JSON.stringify(snapshot), U.editor],
    );
    versions.push(version?.id as string);
  }
  await rows("UPDATE app.posts SET current_version_id = $2 WHERE id = $1", [post?.id, versions.at(-1)]);
  for (const one of published) {
    await rows(
      `INSERT INTO app.post_variants (workspace_id, post_id, channel_id, "text", schedule_state, due_at, local_due, due_tz,
         frozen_version_id, published_at)
       VALUES ($1, $2, $3, 'evergreen', 'settled', now() - make_interval(days => $4), now()::timestamp, 'UTC', $5,
         now() - make_interval(days => $4))`,
      [workspace, post?.id, one.channel, one.daysAgo, versions[one.version - 1]],
    );
  }
  return { post: post?.id as string, versions };
}

async function plantDraft(): Promise<string> {
  const [post] = await rows(
    "INSERT INTO app.posts (workspace_id, author_kind, author_id, status) VALUES ($1, 'user', $2, 'draft') RETURNING id",
    [WA, U.editor],
  );
  await rows(
    `INSERT INTO app.post_variants (workspace_id, post_id, channel_id, "text") VALUES ($1, $2, $3, 'never published')`,
    [WA, post?.id, channelA],
  );
  return post?.id as string;
}

const newPool = async (queue: string, minGap = 30) =>
  (await mustRun(EDITOR, POOL_SAVE, [WA, null, queue, minGap, null]))[0]?.pool_id as string;
const joined = async (pool: string, post: string) =>
  (await mustRun(EDITOR, ITEM_ADD, [WA, pool, post]))[0]?.id as string;
const itemOf = async (item: string) =>
  (
    await rows(
      `SELECT source_version_id, uses, last_used_at, ${MILLIS} AS last_ms FROM app.evergreen_items WHERE id = $1`,
      [item],
    )
  )[0] as { source_version_id: string; uses: number; last_used_at: Date; last_ms: string };
const poolRowOf = async (pool: string) =>
  (
    await rows("SELECT version, last_fill_status, last_fill_at FROM app.evergreen_pools WHERE id = $1", [
      pool,
    ])
  )[0];

describe("who may call the evergreen definers", () => {
  const APP_CALLS: [
    string,
    (pool: string, item: string, post: string, queue: string) => [string, unknown[]],
  ][] = [
    ["evergreen_pool_save", (_pool, _item, _post, queue) => [POOL_SAVE, [WA, null, queue, 30, null]]],
    ["evergreen_pool_delete", (pool) => [POOL_DELETE, [WA, pool]]],
    ["evergreen_item_add", (pool, _item, post) => [ITEM_ADD, [WA, pool, post]]],
    ["evergreen_item_remove", (_pool, item) => [ITEM_REMOVE, [WA, item]]],
  ];
  const REFUSED: [string, TenantCtx, string][] = [
    ["a viewer", VIEWER, "app"],
    ["an editor of another workspace", OUTSIDER, "app"],
    ["a portal contact", PORTAL, "app"],
    ["a service principal", SERVICE, "app"],
    ["the worker role", JOB, "worker"],
  ];
  it.each(
    APP_CALLS.flatMap(([name, build]) =>
      REFUSED.map(([who, ctx, pool]) => [name, who, ctx, pool, build] as const),
    ),
  )("%s refuses %s and changes nothing", async (_name, _who, ctx, pool, build) => {
    const queue = await plantQueue();
    const post = (await plantPublished([{ channel: channelA, daysAgo: 40, version: 1 }])).post;
    const evergreen = await newPool(queue);
    const item = await joined(evergreen, post);
    const [sql, params] = build(evergreen, item, post, queue);
    const answer = await exec(ctx, sql, params, pool);
    expect(answer.error?.code).toBe("42501");
    expect(await rows("SELECT version FROM app.evergreen_pools")).toEqual([{ version: 1 }]);
    expect(await rows("SELECT id FROM app.evergreen_items")).toHaveLength(1);
  });
});

describe("the worker-only definers and the direct writes", () => {
  it.each([
    ["evergreen_pools_page", PAGE, []],
    ["evergreen_fill_apply", APPLY, [WA, randomUUID(), 1, "[]", "ok"]],
  ])("%s is refused to the app role and to a worker that is not a job", async (_name, sql, params) => {
    expect((await exec(EDITOR, sql, params)).error?.code).toBe("42501");
    expect((await asWorker(sql, params, EDITOR)).error?.code).toBe("42501");
  });

  it.each([
    [
      "pools",
      "INSERT INTO app.evergreen_pools (workspace_id, queue_id, min_gap_days, created_by) VALUES ($1, $2, 30, $3)",
    ],
    [
      "pools",
      "UPDATE app.evergreen_pools SET min_gap_days = 1 WHERE workspace_id = $1 AND id <> $2 AND created_by <> $3",
    ],
    ["pools", "DELETE FROM app.evergreen_pools WHERE workspace_id = $1 AND id <> $2 AND created_by <> $3"],
    [
      "items",
      "UPDATE app.evergreen_items SET uses = 0 WHERE workspace_id = $1 AND id <> $2 AND post_id <> $3",
    ],
    ["items", "DELETE FROM app.evergreen_items WHERE workspace_id = $1 AND id <> $2 AND post_id <> $3"],
  ])("the app role writes the %s table only through a definer (%s)", async (_table, sql) => {
    const answer = await exec(EDITOR, sql, [WA, randomUUID(), randomUUID()]);
    expect(answer.error?.code).toBe("42501");
  });
});

describe("what a joined post is pinned to", () => {
  it("pins the version of the published variant that went out last, and starts the gap clock at that time", async () => {
    const queue = await plantQueue();
    const { post, versions } = await plantPublished([
      { channel: channelA, daysAgo: 50, version: 1 },
      { channel: channelB, daysAgo: 10, version: 2 },
    ]);
    const item = await joined(await newPool(queue), post);
    const stored = await itemOf(item);
    expect(stored.source_version_id).toBe(versions[1]);
    expect(stored.uses).toBe(0);
    const [same] = await rows(
      `SELECT i.last_used_at = v.published_at AS same FROM app.evergreen_items i
         JOIN app.post_variants v ON v.post_id = i.post_id AND v.channel_id = $2 WHERE i.id = $1`,
      [item, channelB],
    );
    expect(same?.same).toBe(true);
  });

  it("keeps the pinned version when the source is edited afterwards", async () => {
    const queue = await plantQueue();
    const { post, versions } = await plantPublished([{ channel: channelA, daysAgo: 40, version: 1 }]);
    const item = await joined(await newPool(queue), post);
    const [edit] = await rows(
      `INSERT INTO app.post_versions (workspace_id, post_id, version_no, kind, snapshot, snapshot_hash, created_by)
       VALUES ($1, $2, 2, 'save', '{"draft":{"variants":[]}}', decode(repeat('cd', 32), 'hex'), $3) RETURNING id`,
      [WA, post, U.editor],
    );
    await rows("UPDATE app.posts SET current_version_id = $2 WHERE id = $1", [post, edit?.id]);
    expect((await itemOf(item)).source_version_id).toBe(versions[0]);
  });

  it("re-adding a post that is in the pool pins again and keeps its last use and its count", async () => {
    const queue = await plantQueue();
    const { post } = await plantPublished([{ channel: channelA, daysAgo: 40, version: 1 }]);
    const evergreen = await newPool(queue);
    const item = await joined(evergreen, post);
    await rows(
      "UPDATE app.evergreen_items SET last_used_at = now() - interval '3 days', uses = 4 WHERE id = $1",
      [item],
    );
    const [newer] = await rows(
      `INSERT INTO app.post_versions (workspace_id, post_id, version_no, kind, snapshot, snapshot_hash, created_by)
       VALUES ($1, $2, 2, 'scheduled', '{"draft":{"variants":[]}}', decode(repeat('cd', 32), 'hex'), $3) RETURNING id`,
      [WA, post, U.editor],
    );
    await rows(
      "UPDATE app.post_variants SET frozen_version_id = $2, published_at = now() - interval '1 day' WHERE post_id = $1",
      [post, newer?.id],
    );
    expect(await joined(evergreen, post)).toBe(item);
    const stored = await itemOf(item);
    expect(stored.source_version_id).toBe(newer?.id);
    expect(stored.uses).toBe(4);
    expect(Date.now() - stored.last_used_at.getTime()).toBeGreaterThan(2.9 * DAY_MS);
  });
});

describe("what a join refuses", () => {
  it("refuses a post that was never published, and one from another workspace, and leaves no item", async () => {
    const queue = await plantQueue();
    const evergreen = await newPool(queue);
    const foreign = await plantPublished([{ channel: channelOther, daysAgo: 40, version: 1 }], {
      workspace: WB,
    });
    const never = await exec(EDITOR, ITEM_ADD, [WA, evergreen, await plantDraft()]);
    expect([never.error?.code, never.error?.message]).toEqual(["SH409", "evergreen: not_published"]);
    const other = await exec(EDITOR, ITEM_ADD, [WA, evergreen, foreign.post]);
    expect(other.error?.code).toBe("42501");
    expect(await rows("SELECT id FROM app.evergreen_items")).toEqual([]);
  });

  it("refuses a post that sits in another pool, naming the reason, and leaves it where it is", async () => {
    const first = await newPool(await plantQueue());
    const second = await newPool(await plantQueue());
    const { post } = await plantPublished([{ channel: channelA, daysAgo: 40, version: 1 }]);
    const item = await joined(first, post);
    const answer = await exec(EDITOR, ITEM_ADD, [WA, second, post]);
    expect([answer.error?.code, answer.error?.message]).toEqual(["SH409", "evergreen: already_in_pool"]);
    expect(await rows("SELECT id, pool_id FROM app.evergreen_items")).toEqual([{ id: item, pool_id: first }]);
  });

  it("refuses a post one of whose pinned channels is not in the queue", async () => {
    const queue = await plantQueue(WA, [channelA]);
    const { post } = await plantPublished([
      { channel: channelA, daysAgo: 40, version: 1 },
      { channel: channelB, daysAgo: 40, version: 1 },
    ]);
    const answer = await exec(EDITOR, ITEM_ADD, [WA, await newPool(queue), post]);
    expect([answer.error?.code, answer.error?.message]).toEqual(["SH422", "evergreen: channel_not_in_queue"]);
  });

  it("refuses a post that an evergreen pool made itself", async () => {
    const queue = await plantQueue();
    const { post } = await plantPublished([{ channel: channelA, daysAgo: 40, version: 1 }], {
      origin: "evergreen",
    });
    const answer = await exec(EDITOR, ITEM_ADD, [WA, await newPool(queue), post]);
    expect(answer.error?.code).toBe("SH422");
  });
});

describe("a join of a post that not every channel got and still has", () => {
  it.each([
    [
      "one channel of the kept version never got",
      "UPDATE app.post_variants SET published_at = NULL WHERE post_id = $1 AND channel_id = $2",
    ],
    [
      "was removed from one of its channels",
      "UPDATE app.post_variants SET presence = 'removed_at_provider' WHERE post_id = $1 AND channel_id = $2",
    ],
  ])("refuses a post that %s", async (_what, damage) => {
    const { post } = await plantPublished([
      { channel: channelA, daysAgo: 40, version: 1 },
      { channel: channelB, daysAgo: 40, version: 1 },
    ]);
    await rows(damage, [post, channelB]);
    const answer = await exec(EDITOR, ITEM_ADD, [WA, await newPool(await plantQueue()), post]);
    expect(answer.error?.message).toMatch(/^evergreen: /);
    expect(await rows("SELECT id FROM app.evergreen_items")).toEqual([]);
  });
});

describe("the pools of a queue", () => {
  it("allows one pool for a queue", async () => {
    const queue = await plantQueue();
    await newPool(queue);
    const answer = await exec(EDITOR, POOL_SAVE, [WA, null, queue, 10, null]);
    expect([answer.error?.code, answer.error?.message]).toEqual(["SH409", "evergreen: pool_exists"]);
  });
});

interface Fill {
  pool: string;
  queue: string;
  item: string;
  post: string;
}
async function plantFill(daysAgo = 60): Promise<Fill> {
  const queue = await plantQueue();
  const { post } = await plantPublished([{ channel: channelA, daysAgo, version: 1 }]);
  const pool = await newPool(queue, 30);
  return { pool, queue, item: await joined(pool, post), post };
}
async function picksFor(fill: Fill, slots: string[]): Promise<string> {
  const used = await itemOf(fill.item);
  let uses = used.uses;
  let last = used.last_ms;
  const picks = slots.map((slot) => {
    const pick = { slot, item_id: fill.item, last_used_at: last, uses };
    last = slot;
    uses += 1;
    return pick;
  });
  return JSON.stringify(picks);
}
const apply = (fill: Fill, version: number, picks: string, status = "ok") =>
  mustRun(JOB, APPLY, [WA, fill.pool, version, picks, status], "worker");
const madeOf = async (fill: Fill) =>
  rows(
    `SELECT p.id, p.origin, p.status, p.author_id, p.queue_id, p.queue_slot_at, p.evergreen_item_id, c.slot_at AS claim_slot,
       (SELECT count(*)::int FROM app.post_variants v WHERE v.post_id = p.id AND v.schedule_state = 'scheduled'
         AND v.due_at = p.queue_slot_at) AS scheduled
     FROM app.posts p LEFT JOIN app.queue_slot_claims c ON c.post_id = p.id AND c.queue_id = $1
     WHERE p.evergreen_item_id = $2 ORDER BY p.queue_slot_at`,
    [fill.queue, fill.item],
  );

describe("a copy of an evergreen source answers for who saved the version it copies", () => {
  it.each([
    { saver: "a marked person", marked: true, state: "needs_approval" },
    { saver: "an unmarked person", marked: false, state: "scheduled" },
    {
      saver: "an unmarked person, from a post sent for approval",
      marked: false,
      asked: true,
      state: "scheduled",
    },
  ])("saved by $saver, the copy is $state", async ({ marked, asked, state }) => {
    const fill = await plantFill();
    await rows("UPDATE app.post_versions SET created_by = $2 WHERE post_id = $1", [fill.post, U.approver]);
    if (asked) await admin((client) => markAsked(client, fill.post, U.editor));
    await admin((client) => coverWorkspace(client, WA));
    await admin((client) => markNeedsApproval(client, WA, ...(marked ? [U.approver] : [])));
    try {
      await apply(fill, 1, await picksFor(fill, [daysFromNow(1)]));
      const copies = await rows(
        `SELECT v.schedule_state FROM app.post_variants v JOIN app.posts p ON p.id = v.post_id
         WHERE p.evergreen_item_id = $1`,
        [fill.item],
      );
      expect(copies.map((row) => row.schedule_state)).toEqual([state]);
    } finally {
      await rows("UPDATE app.workspace_members SET needs_approval = false WHERE workspace_id = $1", [WA]);
      await admin((client) => uncoverWorkspace(client, WA));
    }
  });
});

describe("applying a fill plan", () => {
  it("makes nothing from a pool named with another workspace", async () => {
    const fill = await plantFill();
    const picks = await picksFor(fill, [daysFromNow(1)]);
    await asWorker(APPLY, [WB, fill.pool, 1, picks, "ok"]);
    expect(await madeOf(fill)).toEqual([]);
    expect(await poolRowOf(fill.pool)).toMatchObject({ last_fill_at: null });
  });

  it("makes a scheduled post for each pick, holding its slot, and moves the item's last use and count", async () => {
    const fill = await plantFill();
    const slots = [daysFromNow(1), daysFromNow(40)];
    expect((await apply(fill, 1, await picksFor(fill, slots)))[0]?.created).toBe(2);
    const made = await madeOf(fill);
    expect(made).toHaveLength(2);
    for (const [at, post] of made.entries()) {
      expect(post).toMatchObject({
        origin: "evergreen",
        status: "scheduled",
        author_id: U.editor,
        queue_id: fill.queue,
        evergreen_item_id: fill.item,
        scheduled: 1,
      });
      expect(new Date(post.queue_slot_at).toISOString()).toBe(slots[at]);
      expect(new Date(post.claim_slot).toISOString()).toBe(slots[at]);
    }
    expect((await itemOf(fill.item)).uses).toBe(2);
    expect((await poolRowOf(fill.pool))?.last_fill_status).toBe("ok");
  });

  it.each(["removal_pending", "removal_unknown", "removed_at_provider", "removal_reported"])(
    "makes no copy of a source with the presence %s",
    async (presence) => {
      const fill = await plantFill();
      await rows("UPDATE app.post_variants SET presence = $2 WHERE post_id = $1", [fill.post, presence]);
      const answer = await apply(fill, 1, await picksFor(fill, [daysFromNow(1)]));
      expect(answer[0]?.created).toBe(0);
      expect(await madeOf(fill)).toEqual([]);
    },
  );

  it("writes nothing for a plan read at another version of the pool", async () => {
    const fill = await plantFill();
    const answer = await apply(fill, 2, await picksFor(fill, [daysFromNow(1)]), "ok");
    expect(answer[0]?.created).toBe(0);
    expect(await madeOf(fill)).toEqual([]);
    expect((await itemOf(fill.item)).uses).toBe(0);
  });
});

describe("a fill under a covering policy", () => {
  it("opens a request for the post of each pick and leaves its target waiting for approval", async () => {
    await admin((client) => coverWorkspace(client, WA, U.editor));
    try {
      const fill = await plantFill();
      expect((await apply(fill, 1, await picksFor(fill, [daysFromNow(1)])))[0]?.created).toBe(1);
      const [made] = await madeOf(fill);
      const [stored] = await rows(
        `SELECT p.status, v.schedule_state,
           (SELECT count(*)::int FROM app.approval_requests r WHERE r.post_id = p.id AND r.state = 'open') AS open
         FROM app.posts p JOIN app.post_variants v ON v.post_id = p.id WHERE p.id = $1`,
        [made?.id],
      );
      expect(stored).toEqual({ status: "in_review", schedule_state: "needs_approval", open: 1 });
    } finally {
      await admin((client) => uncoverWorkspace(client, WA));
    }
  });
});

describe("a fill when the only approver wrote the pool", () => {
  it("records no_eligible_approver as the pool's status and creates no post", async () => {
    await admin(async (client) => {
      await plantPolicy(client, WA, {
        steps: [{ step_no: 1, kind: "members", min_approvals: 1, approvers: [U.editor] }],
      });
      await markNeedsApproval(client, WA, U.editor);
    });
    try {
      const fill = await plantFill();
      expect((await apply(fill, 1, await picksFor(fill, [daysFromNow(1)])))[0]?.created).toBe(0);
      expect(await madeOf(fill)).toEqual([]);
      expect(
        (await rows("SELECT last_fill_status FROM app.evergreen_pools WHERE id = $1", [fill.pool]))[0],
      ).toEqual({ last_fill_status: "no_eligible_approver" });
    } finally {
      await admin((client) => uncoverWorkspace(client, WA));
    }
  });
});

describe("what a fill plan leaves unwritten", () => {
  it("skips a pick whose item was used since the plan was read, and the later ones with it", async () => {
    const fill = await plantFill();
    const stale = await picksFor(fill, [daysFromNow(1), daysFromNow(40)]);
    await rows("UPDATE app.evergreen_items SET uses = uses + 1 WHERE id = $1", [fill.item]);
    expect((await apply(fill, 1, stale))[0]?.created).toBe(0);
    expect(await madeOf(fill)).toEqual([]);
  });

  it("writes nothing into a paused queue", async () => {
    const fill = await plantFill();
    await rows("UPDATE app.queues SET paused_at = now() WHERE id = $1", [fill.queue]);
    expect((await apply(fill, 1, await picksFor(fill, [daysFromNow(1)])))[0]?.created).toBe(0);
    expect(await madeOf(fill)).toEqual([]);
  });

  it("leaves a slot that a member's post already holds to that post", async () => {
    const fill = await plantFill();
    const slot = daysFromNow(1);
    const held = await plantDraft();
    await rows(
      "INSERT INTO app.queue_slot_claims (workspace_id, queue_id, slot_at, post_id) VALUES ($1, $2, $3, $4)",
      [WA, fill.queue, slot, held],
    );
    expect((await apply(fill, 1, await picksFor(fill, [slot])))[0]?.created).toBe(0);
    expect(await madeOf(fill)).toEqual([]);
    expect(await rows("SELECT post_id FROM app.queue_slot_claims")).toEqual([{ post_id: held }]);
  });

  it("two fillers with the same plan make one post and one claim per slot, whoever commits first", async () => {
    const fill = await plantFill();
    const slots = [daysFromNow(1), daysFromNow(40)];
    const picks = await picksFor(fill, slots);
    const first = await openTx(db.pool("worker"), JOB);
    const second = await openTx(db.pool("worker"), JOB);
    const outcome = await holdThenRace(rows, first, second, (client) =>
      client.query(APPLY, [WA, fill.pool, 1, picks, "ok"]),
    );
    expect(outcome.secondError).toBeUndefined();
    const made = await madeOf(fill);
    expect(made.map((post) => new Date(post.queue_slot_at).toISOString())).toEqual(slots);
    expect(made.every((post) => post.claim_slot !== null)).toBe(true);
    expect(
      await rows("SELECT slot_at FROM app.queue_slot_claims WHERE queue_id = $1", [fill.queue]),
    ).toHaveLength(2);
    expect((await itemOf(fill.item)).uses).toBe(2);
  });
});

describe("the bounds of a pool", () => {
  it("a workspace holds at most 20 pools", async () => {
    for (let made = 0; made < 20; made++) await newPool(await plantQueue());
    const answer = await exec(EDITOR, POOL_SAVE, [WA, null, await plantQueue(), 30, null]);
    expect([answer.error?.code, answer.error?.message]).toEqual(["SH429", "evergreen: pool_cap"]);
  });

  it("a pool holds at most 500 items", async () => {
    const pool = await newPool(await plantQueue());
    await rows(
      `WITH p AS (
         INSERT INTO app.posts (workspace_id, author_kind, author_id, status)
           SELECT $1, 'user', $2, 'published' FROM generate_series(1, 500) RETURNING id),
       v AS (
         INSERT INTO app.post_versions (workspace_id, post_id, version_no, kind, snapshot, snapshot_hash, created_by)
           SELECT $1, p.id, 1, 'scheduled', '{"draft":{"variants":[]}}', decode(repeat('ab', 32), 'hex'), $2 FROM p
           RETURNING id, post_id)
       INSERT INTO app.evergreen_items (workspace_id, pool_id, post_id, source_version_id, last_used_at)
         SELECT $1, $3, v.post_id, v.id, now() FROM v`,
      [WA, U.editor, pool],
    );
    const { post } = await plantPublished([{ channel: channelA, daysAgo: 40, version: 1 }]);
    const answer = await exec(EDITOR, ITEM_ADD, [WA, pool, post]);
    expect([answer.error?.code, answer.error?.message]).toEqual(["SH429", "evergreen: item_cap"]);
  });
});

const brokenMedium = async (): Promise<string> =>
  (
    await rows(
      `INSERT INTO app.media_assets (workspace_id, object_key, file_name, source, created_by, state)
       VALUES ($1, $2, 'gone.png', 'upload', $3, 'pending_upload') RETURNING id`,
      [WA, `ws/${WA}/${randomUUID()}/1/original`, U.editor],
    )
  )[0]?.id as string;

const readyMedium = async (): Promise<string> =>
  (
    await rows(
      `INSERT INTO app.media_assets (workspace_id, object_key, file_name, source, created_by, state, sha256)
       VALUES ($1, $2, 'gone.png', 'upload', $3, 'ready', decode(repeat('cd', 32), 'hex')) RETURNING id`,
      [WA, `ws/${WA}/${randomUUID()}/1/original`, U.editor],
    )
  )[0]?.id as string;

describe("a fill whose item carries a ready medium", () => {
  it("makes the post and attaches the same medium to its variants", async () => {
    const queue = await plantQueue();
    const pool = await newPool(queue);
    const medium = await readyMedium();
    const item = await joined(
      pool,
      (await plantPublished([{ channel: channelA, daysAgo: 60, version: 1 }], { media: medium })).post,
    );
    const planned = [
      { slot: daysFromNow(1), item_id: item, last_used_at: (await itemOf(item)).last_ms, uses: 0 },
    ];
    const answer = await mustRun(JOB, APPLY, [WA, pool, 1, JSON.stringify(planned), "ok"], "worker");
    expect(answer[0]?.created).toBe(1);
    const attached = await rows(
      `SELECT m.media_id FROM app.post_media m JOIN app.post_variants v ON v.id = m.variant_id
       JOIN app.posts p ON p.id = v.post_id WHERE p.origin = 'evergreen'`,
    );
    expect(attached.map((row) => row.media_id)).toEqual([medium]);
  });
});

describe("a fill that cannot be made", () => {
  it("makes nothing for a pool whose author can no longer write, and records why", async () => {
    const fill = await plantFill();
    const picks = await picksFor(fill, [daysFromNow(1)]);
    await rows(
      "UPDATE app.workspace_members SET status = 'suspended' WHERE workspace_id = $1 AND user_id = $2",
      [WA, U.editor],
    );
    try {
      expect((await apply(fill, 1, picks))[0]?.created).toBe(0);
    } finally {
      await rows(
        "UPDATE app.workspace_members SET status = 'active' WHERE workspace_id = $1 AND user_id = $2",
        [WA, U.editor],
      );
    }
    expect(await madeOf(fill)).toEqual([]);
    expect((await poolRowOf(fill.pool))?.last_fill_status).toBe("author_unavailable");
  });
});

describe("a fill for a pool whose author the server admin suspended", () => {
  it("makes nothing and records why", async () => {
    const fill = await plantFill();
    const picks = await picksFor(fill, [daysFromNow(1)]);
    await rows('UPDATE auth."user" SET suspended_at = now() WHERE id = $1', [U.editor]);
    try {
      expect((await apply(fill, 1, picks))[0]?.created).toBe(0);
    } finally {
      await rows('UPDATE auth."user" SET suspended_at = NULL WHERE id = $1', [U.editor]);
    }
    expect(await madeOf(fill)).toEqual([]);
    expect((await poolRowOf(fill.pool))?.last_fill_status).toBe("author_unavailable");
  });
});

describe("a fill that stops part way", () => {
  it("stops at an item whose medium is gone, rolls its post back and records media_unavailable", async () => {
    const queue = await plantQueue();
    const pool = await newPool(queue);
    const broken = await joined(
      pool,
      (
        await plantPublished([{ channel: channelA, daysAgo: 60, version: 1 }], {
          media: await brokenMedium(),
        })
      ).post,
    );
    const sound = await joined(
      pool,
      (await plantPublished([{ channel: channelA, daysAgo: 50, version: 1 }])).post,
    );
    const planned = [broken, sound].map(async (item, at) => ({
      slot: daysFromNow(1 + at * 40),
      item_id: item,
      last_used_at: (await itemOf(item)).last_ms,
      uses: 0,
    }));
    const answer = await mustRun(
      JOB,
      APPLY,
      [WA, pool, 1, JSON.stringify(await Promise.all(planned)), "ok"],
      "worker",
    );
    expect(answer[0]?.created).toBe(0);
    expect(await rows("SELECT id FROM app.posts WHERE origin = 'evergreen'")).toEqual([]);
    expect(await rows("SELECT slot_at FROM app.queue_slot_claims")).toEqual([]);
    expect((await poolRowOf(pool))?.last_fill_status).toBe("media_unavailable");
    expect((await itemOf(broken)).uses + (await itemOf(sound)).uses).toBe(0);
  });
});

describe("a fill with an item that cannot be copied", () => {
  it("keeps the posts made before it, stops there and records item_unusable", async () => {
    const pool = await newPool(await plantQueue());
    const sound = await joined(
      pool,
      (await plantPublished([{ channel: channelA, daysAgo: 60, version: 1 }])).post,
    );
    const bad = await joined(
      pool,
      (await plantPublished([{ channel: channelA, daysAgo: 50, version: 1 }], { postType: "no-such-type" }))
        .post,
    );
    const planned = await Promise.all(
      [sound, bad].map(async (item, at) => ({
        slot: daysFromNow(1 + at * 40),
        item_id: item,
        last_used_at: (await itemOf(item)).last_ms,
        uses: 0,
      })),
    );
    const answer = await mustRun(JOB, APPLY, [WA, pool, 1, JSON.stringify(planned), "ok"], "worker");
    expect(answer[0]?.created).toBe(1);
    expect((await itemOf(sound)).uses).toBe(1);
    expect((await itemOf(bad)).uses).toBe(0);
    expect((await poolRowOf(pool))?.last_fill_status).toBe("item_unusable");
  });
});

describe("a fill from a source that is gone", () => {
  it("makes nothing from an item whose source post was deleted", async () => {
    const fill = await plantFill();
    const picks = await picksFor(fill, [daysFromNow(1)]);
    await rows("UPDATE app.posts SET deleted_at = now() WHERE id = $1", [fill.post]);
    expect((await apply(fill, 1, picks))[0]?.created).toBe(0);
    expect(await madeOf(fill)).toEqual([]);
  });
});

const itemsOf = async () => (await mustRun(JOB, PAGE, [], "worker"))[0]?.items as Record<string, unknown>[];
// Removed, being removed, or a removal nobody can confirm; a removal that failed leaves the post present.
const GONE = ["removal_pending", "removal_unknown", "removed_at_provider", "removal_reported"];

// A removal that a worker had taken and that then ended with nothing removed.
async function failRemoval(post: string): Promise<void> {
  const [variant] = await rows(
    "SELECT id, channel_id, frozen_version_id FROM app.post_variants WHERE post_id = $1",
    [post],
  );
  const marker = `removal-${randomUUID()}`;
  await admin(async (client) => {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query(
      `INSERT INTO app.operations (workspace_id, variant_id, channel_id, provider_id, queue, kind, state, effect,
         fencing_token, last_actor, idempotency_marker, requested_by, due_at, lateness_deadline)
       VALUES ($1, $2, $3, 'evergreen-floor', 'publish.evergreen-floor', 'delete', 'dispatching', 'none', 1, 'W', $4,
         $5, now(), now() + interval '2 hours')`,
      [WA, variant?.id, variant?.channel_id, marker, U.editor],
    );
    await client.query("UPDATE app.post_variants SET presence = 'removal_pending' WHERE id = $1", [
      variant?.id,
    ]);
    await client.query("COMMIT");
  });
  await rows("UPDATE app.operations SET state = 'failed', settled_at = now() WHERE idempotency_marker = $1", [
    marker,
  ]);
}

describe("what the page says about an item", () => {
  const BLOCKS: [string, string, string][] = [
    [
      "a source post that was deleted",
      "UPDATE app.posts SET deleted_at = now() WHERE id = $1",
      "source_deleted",
    ],
    [
      "a channel that is not connected",
      "UPDATE app.channels SET connection_state = 'needs_reconnect' WHERE id IN (SELECT channel_id FROM app.post_variants WHERE post_id = $1)",
      "channel_not_connected",
    ],
    [
      "a channel that left the queue",
      "DELETE FROM app.queue_channels WHERE channel_id IN (SELECT channel_id FROM app.post_variants WHERE post_id = $1)",
      "channel_not_in_queue",
    ],
    [
      "a card picture that is gone",
      `UPDATE app.post_versions SET snapshot = jsonb_set(snapshot, '{draft,variants,0,card}',
         '{"image":{"media_id":"00000000-0000-4000-8000-0000000000fe"}}') WHERE post_id = $1`,
      "media_unavailable",
    ],
    ...GONE.map((presence): [string, string, string] => [
      `a post with the presence ${presence} on a channel`,
      `UPDATE app.post_variants SET presence = '${presence}' WHERE post_id = $1`,
      "source_deleted",
    ]),
  ];
  it("lists an item that can be used with its providers and no block", async () => {
    await plantFill();
    expect(await itemsOf()).toMatchObject([{ blocked: null, uses: 0, provider_ids: ["evergreen-floor"] }]);
  });

  it("goes on with an item whose removal failed, in the facts and in the fill", async () => {
    const fill = await plantFill();
    await failRemoval(fill.post);
    expect(await rows("SELECT presence FROM app.post_variants WHERE post_id = $1", [fill.post])).toEqual([
      { presence: "present" },
    ]);
    expect(await itemsOf()).toMatchObject([{ blocked: null }]);
    expect((await apply(fill, 1, await picksFor(fill, [daysFromNow(1)])))[0]?.created).toBe(1);
  });

  it.each(BLOCKS)("blocks an item for %s", async (_what, damage, blocked) => {
    const fill = await plantFill();
    await rows(damage, [fill.post]);
    expect(await itemsOf()).toMatchObject([{ blocked }]);
  });
});

describe("what the page says about a medium", () => {
  it("blocks an item whose medium is no longer ready", async () => {
    const pool = await newPool(await plantQueue());
    const post = (
      await plantPublished([{ channel: channelA, daysAgo: 40, version: 1 }], { media: await brokenMedium() })
    ).post;
    await joined(pool, post);
    expect(await itemsOf()).toMatchObject([{ blocked: "media_unavailable" }]);
  });
});

describe("the pools the worker is given", () => {
  it("are the ten checked longest ago, never-checked first, and stamping one sends it to the back", async () => {
    const pools: string[] = [];
    for (let made = 0; made < 11; made++) pools.push(await newPool(await plantQueue()));
    await rows("UPDATE app.evergreen_pools SET last_fill_at = now() - interval '1 hour' WHERE id = $1", [
      pools[0],
    ]);
    const first = await mustRun(JOB, PAGE, [], "worker");
    expect(first).toHaveLength(10);
    expect(first.map((row) => row.pool_id)).not.toContain(pools[0]);
    await rows("UPDATE app.evergreen_pools SET last_fill_at = now() WHERE id = $1", [first[0]?.pool_id]);
    const second = await mustRun(JOB, PAGE, [], "worker");
    expect(second.map((row) => row.pool_id)).toContain(pools[0]);
    expect(second.map((row) => row.pool_id)).not.toContain(first[0]?.pool_id);
  });
});

describe("the held slots a read returns", () => {
  it("are only those inside the window the caller asks for", async () => {
    const fill = await plantFill();
    for (const days of [2, 20]) {
      await rows(
        "INSERT INTO app.queue_slot_claims (workspace_id, queue_id, slot_at, post_id) VALUES ($1, $2, $3, $4)",
        [WA, fill.queue, daysFromNow(days), await plantDraft()],
      );
    }
    const near = await mustRun(JOB, "SELECT * FROM app.evergreen_pools_page(10, 259200)", [], "worker");
    expect(near[0]?.held).toHaveLength(1);
    const far = await mustRun(EDITOR, "SELECT * FROM app.evergreen_pool_preview($1, $2, 2592000)", [
      WA,
      fill.pool,
    ]);
    expect(far[0]?.held).toHaveLength(2);
  });
});

describe("the preview of a pool", () => {
  const PREVIEW = `SELECT * FROM app.evergreen_pool_preview($1, $2, ${WINDOW})`;
  it("gives any member who may see posts the facts the worker plans from, and writes nothing", async () => {
    const fill = await plantFill();
    const asViewer = await exec(VIEWER, PREVIEW, [WA, fill.pool]);
    const page = await mustRun(JOB, PAGE, [], "worker");
    expect(asViewer.error).toBeUndefined();
    expect(asViewer.rows).toEqual(page);
    expect(await poolRowOf(fill.pool)).toMatchObject({ version: 1, last_fill_at: null });
  });

  it.each([
    ["an editor of another workspace", OUTSIDER, "app"],
    ["a portal contact", PORTAL, "app"],
    ["a service principal", SERVICE, "app"],
    ["the worker role", JOB, "worker"],
  ] as const)("is refused to %s", async (_who, ctx, pool) => {
    const fill = await plantFill();
    expect((await exec(ctx, PREVIEW, [WA, fill.pool], pool)).error?.code).toBe("42501");
  });

  it("answers nothing for a pool of another workspace", async () => {
    const fill = await plantFill();
    expect((await exec(EDITOR, PREVIEW, [WA, randomUUID()])).rows).toEqual([]);
    expect(fill.pool).toBeDefined();
  });
});

describe("a repeated create", () => {
  it("by the member who made the pool answers that pool, and by another member is a conflict", async () => {
    const queue = await plantQueue();
    const first = await newPool(queue, 30);
    expect(await newPool(queue, 30)).toBe(first);
    const other = await exec(seat(U.admin, WA), POOL_SAVE, [WA, null, queue, 30, null]);
    expect([other.error?.code, other.error?.message]).toEqual(["SH409", "evergreen: pool_exists"]);
    expect(await rows("SELECT id FROM app.evergreen_pools")).toHaveLength(1);
  });
});

describe("what a pool leaves behind", () => {
  const REMOVALS: [string, (fill: Fill) => Promise<unknown>][] = [
    ["a pool is deleted", (fill) => mustRun(EDITOR, POOL_DELETE, [WA, fill.pool])],
    ["an item is removed", (fill) => mustRun(EDITOR, ITEM_REMOVE, [WA, fill.item])],
    ["its source post is purged", (fill) => rows("DELETE FROM app.posts WHERE id = $1", [fill.post])],
  ];
  it.each(REMOVALS)("a post it made stays scheduled in its slot when %s", async (_what, remove) => {
    const fill = await plantFill();
    await apply(fill, 1, await picksFor(fill, [daysFromNow(1)]));
    const [made] = await madeOf(fill);
    await remove(fill);
    const [kept] = await rows(
      `SELECT p.status, p.evergreen_item_id, p.queue_slot_at, c.slot_at AS claim_slot,
         (SELECT count(*)::int FROM app.post_variants v WHERE v.post_id = p.id AND v.schedule_state = 'scheduled') AS scheduled
       FROM app.posts p LEFT JOIN app.queue_slot_claims c ON c.post_id = p.id WHERE p.id = $1`,
      [made?.id],
    );
    expect(kept).toMatchObject({ status: "scheduled", evergreen_item_id: null, scheduled: 1 });
    expect(kept?.claim_slot).toEqual(kept?.queue_slot_at);
    expect(await rows("SELECT id FROM app.evergreen_items WHERE id = $1", [fill.item])).toEqual([]);
  });
});
