import { randomUUID } from "node:crypto";
import { createAppPool } from "@shoutory/db/pool";
import { cloneTemplate, readTestEnv, type TestDatabase, withAdminClient } from "@shoutory/db/testing";
import { afterAll, afterEach, beforeAll, describe, expect, inject, it } from "vitest";
import { fillPools } from "../../src/jobs/evergreen-fill.js";
import { createLogger } from "../../src/logging/logger.js";
import { seedWorkspace } from "../support/ledger-seed.js";

// What the job adds to the definers: it pages the pools, plans each in core with the duplicate windows and margins of
// the providers, and applies the plan. Times are planted relative to the real clock, because the definer judges the
// slot against it.
const env = readTestEnv();
let db: TestDatabase;
let ws = "";
let author = "";
let channel = "";
const lines: string[] = [];
const CANARY = "evergreen-canary-value-0001";
const logger = createLogger({ secrets: [CANARY], stream: { write: (line) => void lines.push(line) } });
const admin = <T>(run: Parameters<typeof withAdminClient<T>>[2]) => withAdminClient(env, db.name, run);
const rows = (sql: string, params: unknown[] = []) =>
  admin(async (client) => (await client.query(sql, params)).rows);
const PROVIDER = "evergreen-job";
const NO_LIMITS = { windows: {}, margins: {} };
const pool = () => createAppPool(db.url("worker"), () => undefined);

beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
  ws = await admin((client) => seedWorkspace(client));
  author = (await rows("SELECT user_id FROM app.workspace_members WHERE workspace_id = $1", [ws]))[0]
    ?.user_id as string;
  channel = (
    await rows(
      `INSERT INTO app.channels (workspace_id, provider_id, account_kind, provider_account_id, display_name, connection_state)
       VALUES ($1, $2, 'profile', $3, $3, 'connected') RETURNING id`,
      [ws, PROVIDER, randomUUID()],
    )
  )[0]?.id as string;
});
afterAll(() => db.drop());
afterEach(async () => {
  lines.length = 0;
  await rows("DELETE FROM app.evergreen_items");
  await rows("DELETE FROM app.evergreen_pools");
  await rows(
    "DELETE FROM app.post_variants WHERE post_id IN (SELECT id FROM app.posts WHERE origin IN ('evergreen', 'ui'))",
  );
  await rows("UPDATE app.posts SET current_version_id = NULL WHERE origin IN ('evergreen', 'ui')");
  await rows(
    "DELETE FROM app.post_versions WHERE post_id IN (SELECT id FROM app.posts WHERE origin IN ('evergreen', 'ui'))",
  );
  await rows("DELETE FROM app.posts WHERE origin IN ('evergreen', 'ui')");
  await rows("DELETE FROM app.queues");
  await rows("UPDATE app.channels SET connection_state = 'connected'");
  await rows("UPDATE app.workspace_members SET status = 'active'");
  await rows("DELETE FROM app.media_assets WHERE file_name = 'gone.png'");
});

// A queue with a slot every day at 09:00 UTC, so the week ahead always holds seven free slots.
async function plantQueue(): Promise<string> {
  const [queue] = await rows(
    "INSERT INTO app.queues (workspace_id, name, tz) VALUES ($1, 'job-queue', 'UTC') RETURNING id",
    [ws],
  );
  await rows("INSERT INTO app.queue_channels (workspace_id, queue_id, channel_id) VALUES ($1, $2, $3)", [
    ws,
    queue?.id,
    channel,
  ]);
  await rows(
    `INSERT INTO app.queue_slots (workspace_id, queue_id, weekday, local_time)
     SELECT $1, $2, d, '09:00' FROM generate_series(1, 7) AS d`,
    [ws, queue?.id],
  );
  return queue?.id as string;
}

// A post that went out `daysAgo` days ago, which is where its gap clock starts.
async function plantPublished(daysAgo: number, text = "evergreen", media?: string): Promise<string> {
  const [post] = await rows(
    `INSERT INTO app.posts (workspace_id, author_kind, author_id, status, published_at)
     VALUES ($1, 'user', $2, 'published', now() - make_interval(days => $3)) RETURNING id`,
    [ws, author, daysAgo],
  );
  const snapshot = {
    draft: {
      variants: [
        {
          channel_id: channel,
          post_type: "text",
          text,
          parts: [],
          settings: {},
          media: media === undefined ? [] : [{ media_id: media }],
        },
      ],
    },
  };
  const [version] = await rows(
    `INSERT INTO app.post_versions (workspace_id, post_id, version_no, kind, snapshot, snapshot_hash, created_by)
     VALUES ($1, $2, 1, 'published', $3::jsonb, decode(repeat('ab', 32), 'hex'), $4) RETURNING id`,
    [ws, post?.id, JSON.stringify(snapshot), author],
  );
  await rows("UPDATE app.posts SET current_version_id = $2 WHERE id = $1", [post?.id, version?.id]);
  await rows(
    `INSERT INTO app.post_variants (workspace_id, post_id, channel_id, "text", schedule_state, due_at, local_due, due_tz,
       frozen_version_id, published_at)
     VALUES ($1, $2, $3, $4, 'settled', now() - make_interval(days => $5), now()::timestamp, 'UTC', $6,
       now() - make_interval(days => $5))`,
    [ws, post?.id, channel, text, daysAgo, version?.id],
  );
  return post?.id as string;
}

// A pool of one item per published post, each last used `daysAgo` days ago.
async function plantPool(queue: string, posts: string[], minGap = 30): Promise<string> {
  const [made] = await rows(
    "INSERT INTO app.evergreen_pools (workspace_id, queue_id, min_gap_days, created_by) VALUES ($1, $2, $3, $4) RETURNING id",
    [ws, queue, minGap, author],
  );
  for (const post of posts) {
    await rows(
      `INSERT INTO app.evergreen_items (workspace_id, pool_id, post_id, source_version_id, last_used_at)
       SELECT $1, $2, p.id, p.current_version_id, v.published_at FROM app.posts p
         JOIN app.post_variants v ON v.post_id = p.id WHERE p.id = $3`,
      [ws, made?.id, post],
    );
  }
  return made?.id as string;
}

const run = async (limits = NO_LIMITS, workers = 1) => {
  const handles = Array.from({ length: workers }, () => pool());
  try {
    await Promise.all(
      handles.map((handle) => fillPools({ pool: handle, logger, limits, now: () => new Date() })),
    );
  } finally {
    await Promise.all(handles.map((handle) => handle.end()));
  }
};
const madeBy = (poolId: string) =>
  rows(
    `SELECT p.origin, p.status, p.queue_slot_at, i.post_id AS source, v.schedule_state, v.due_at, c.slot_at AS claim
     FROM app.posts p
       JOIN app.evergreen_items i ON i.id = p.evergreen_item_id AND i.pool_id = $1
       JOIN app.post_variants v ON v.post_id = p.id
       LEFT JOIN app.queue_slot_claims c ON c.post_id = p.id
     ORDER BY p.queue_slot_at`,
    [poolId],
  );
const statusOf = async (poolId: string) =>
  (await rows("SELECT last_fill_status FROM app.evergreen_pools WHERE id = $1", [poolId]))[0]
    ?.last_fill_status;

describe("the fill job makes what the plan says in the week ahead", () => {
  it("makes a scheduled post with its claim for each item it plans, and a second run adds nothing", async () => {
    const queue = await plantQueue();
    const posts = [await plantPublished(60), await plantPublished(50)];
    const evergreen = await plantPool(queue, posts);
    await run();
    const made = await madeBy(evergreen);
    expect(made).toHaveLength(2);
    expect(made.map((post) => post.source).sort()).toEqual([...posts].sort());
    expect(made[0]).toMatchObject({ origin: "evergreen", status: "scheduled", schedule_state: "scheduled" });
    expect(made.every((post) => String(post.claim) === String(post.due_at))).toBe(true);
    await run();
    expect(await madeBy(evergreen)).toHaveLength(2);
  });

  it("two workers at once make one post per slot", async () => {
    const queue = await plantQueue();
    const evergreen = await plantPool(queue, [await plantPublished(60), await plantPublished(50)]);
    await run(NO_LIMITS, 2);
    expect(await madeBy(evergreen)).toHaveLength(2);
  });

  it("a duplicate window of a provider longer than the gap keeps an item out of its slots", async () => {
    const queue = await plantQueue();
    const evergreen = await plantPool(queue, [await plantPublished(60)]);
    await run({ windows: { [PROVIDER]: 90 }, margins: {} });
    expect(await madeBy(evergreen)).toEqual([]);
    expect(await statusOf(evergreen)).toBe("within_gap");
  });
});

describe("how many pools a tick looks at", () => {
  const checked = async () =>
    (await rows("SELECT id FROM app.evergreen_pools WHERE last_fill_at IS NOT NULL")).length;
  // Eleven queues with a slot a day and an empty pool each, in one statement.
  const plantEleven = () =>
    rows(
      `WITH queues AS (
         INSERT INTO app.queues (workspace_id, name, tz)
         SELECT $1, 'job-queue', 'UTC' FROM generate_series(1, 11) RETURNING id
       ), linked AS (
         INSERT INTO app.queue_channels (workspace_id, queue_id, channel_id) SELECT $1, id, $2 FROM queues
       ), slots AS (
         INSERT INTO app.queue_slots (workspace_id, queue_id, weekday, local_time)
         SELECT $1, id, d, '09:00' FROM queues, generate_series(1, 7) AS d
       )
       INSERT INTO app.evergreen_pools (workspace_id, queue_id, min_gap_days, created_by)
       SELECT $1, id, 30, $3 FROM queues`,
      [ws, channel, author],
    );
  it("looks at ten and leaves the eleventh for the next tick, which looks at the one left", async () => {
    await plantEleven();
    await run();
    expect(await checked()).toBe(10);
    await run();
    expect(await checked()).toBe(11);
  });

  it("stamps a pool it can make nothing for, so it comes round in turn", async () => {
    const evergreen = await plantPool(await plantQueue(), []);
    await run();
    expect(await checked()).toBe(1);
    expect(await statusOf(evergreen)).toBe("pool_empty");
  });
});

describe("what the job records when it can make nothing", () => {
  const medium = async () =>
    (
      await rows(
        `INSERT INTO app.media_assets (workspace_id, object_key, file_name, source, created_by, state)
         VALUES ($1, $2, 'gone.png', 'upload', $3, 'pending_upload') RETURNING id`,
        [ws, `ws/${ws}/${randomUUID()}/1/original`, author],
      )
    )[0]?.id as string;
  const DAMAGE: [string, (queue: string, post: string) => Promise<unknown>, string][] = [
    [
      "a paused queue",
      (queue) => rows("UPDATE app.queues SET paused_at = now() WHERE id = $1", [queue]),
      "queue_paused",
    ],
    [
      "a channel that is not connected",
      () => rows("UPDATE app.channels SET connection_state = 'needs_reconnect'"),
      "channel_not_connected",
    ],
    [
      "an author who can no longer write",
      () => rows("UPDATE app.evergreen_pools SET created_by = $1", [randomUUID()]),
      "author_unavailable",
    ],
    [
      "a source post that was deleted",
      (_queue, post) => rows("UPDATE app.posts SET deleted_at = now() WHERE id = $1", [post]),
      "source_deleted",
    ],
  ];
  it.each(DAMAGE)("%s leaves the slots free and says why", async (_what, damage, status) => {
    const queue = await plantQueue();
    const post = await plantPublished(60);
    const evergreen = await plantPool(queue, [post]);
    await damage(queue, post);
    await run();
    expect(await madeBy(evergreen)).toEqual([]);
    expect(await statusOf(evergreen)).toBe(status);
  });

  it("a medium that is gone leaves the slots free and says so", async () => {
    const queue = await plantQueue();
    const evergreen = await plantPool(queue, [await plantPublished(60, "evergreen", await medium())]);
    await run();
    expect(await madeBy(evergreen)).toEqual([]);
    expect(await statusOf(evergreen)).toBe("media_unavailable");
  });
});

describe("what a log never holds", () => {
  const FORMS = [
    CANARY,
    encodeURIComponent(CANARY),
    Buffer.from(CANARY).toString("hex"),
    Buffer.from(CANARY).toString("base64"),
    JSON.stringify(CANARY).slice(1, -1),
  ];
  it("the text of a recycled post appears in no log line, whatever the form", async () => {
    const queue = await plantQueue();
    const evergreen = await plantPool(queue, [await plantPublished(60, CANARY)]);
    await run();
    expect((await madeBy(evergreen)).length).toBeGreaterThan(0);
    const everything = lines.join("\n");
    for (const form of FORMS) expect(everything).not.toContain(form);
  });
});
