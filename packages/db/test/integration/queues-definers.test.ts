import { randomUUID } from "node:crypto";
import { type Client, Pool, type PoolClient } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, inject, it } from "vitest";
import type { TenantCtx } from "../../src/context/with-tenant.js";
import {
  cloneTemplate,
  readTestEnv,
  type TestDatabase,
  withAdminClient,
} from "../../src/testing/template.js";
import { asUser, OA, seedMembers, U, WA, WB } from "../support/members-seed.js";
import { holdThenRace, openTx } from "../support/race.js";

// The queue definers are the only way to write a queue, a slot claim or a post's queue columns. Who may call them, what a
// foreign id does, and that no slot is ever given twice however many sessions ask at once.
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

interface Answer {
  rows: Record<string, unknown>[];
  error: { code?: string; message?: string } | undefined;
}
async function exec(ctx: TenantCtx, sql: string, params: unknown[] = [], pool?: Pool): Promise<Answer> {
  const client = await openTx(pool ?? db.pool("app"), ctx);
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

let channelA = "";
let channelA2 = "";
let channelB = "";
const channelIn = async (workspace: string) =>
  (
    await rows(
      `INSERT INTO app.channels (workspace_id, provider_id, account_kind, provider_account_id, display_name, connection_state)
       VALUES ($1, 'queue-floor', 'profile', $2, $2, 'connected') RETURNING id`,
      [workspace, randomUUID()],
    )
  )[0]?.id as string;
beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
  await admin((client) => seedMembers(client));
  channelA = await channelIn(WA);
  channelA2 = await channelIn(WA);
  channelB = await channelIn(WB);
});
afterAll(() => db.drop());
// A workspace holds at most 50 queues, which the rows of this file would reach.
afterEach(async () => {
  await rows("UPDATE app.posts SET queue_id = NULL, queue_slot_at = NULL WHERE queue_id IS NOT NULL");
  await rows("DELETE FROM app.queues");
});

interface Planted {
  post: string;
  version: string;
  variants: string[];
}
// A draft post with one variant per channel, as the schedule definer expects it.
async function plantPost(workspace: string, channels: string[]): Promise<Planted> {
  const [post] = await rows(
    "INSERT INTO app.posts (workspace_id, author_kind, author_id, status) VALUES ($1, 'user', $2, 'draft') RETURNING id",
    [workspace, U.editor],
  );
  const [version] = await rows(
    `INSERT INTO app.post_versions (workspace_id, post_id, version_no, kind, snapshot, snapshot_hash, created_by)
     VALUES ($1, $2, 1, 'save', '{"draft":{"variants":[]}}', decode(repeat('ab', 32), 'hex'), $3) RETURNING id`,
    [workspace, post?.id, U.editor],
  );
  await rows("UPDATE app.posts SET current_version_id = $2 WHERE id = $1", [post?.id, version?.id]);
  const variants: string[] = [];
  for (const channel of channels) {
    const [variant] = await rows(
      "INSERT INTO app.post_variants (workspace_id, post_id, channel_id) VALUES ($1, $2, $3) RETURNING id",
      [workspace, post?.id, channel],
    );
    variants.push(variant?.id as string);
  }
  return { post: post?.id as string, version: version?.id as string, variants };
}

const DAY = 86_400_000;
const days = (count: number): string[] =>
  Array.from({ length: count }, (_, at) =>
    new Date(Math.floor(Date.now() / 1000) * 1000 + (at + 1) * DAY).toISOString(),
  );

const SLOTS = JSON.stringify([{ weekday: 1, local_time: "09:00" }]);
const SAVE = "SELECT * FROM app.queue_save($1, $2, $3, $4, $5, $6::jsonb, $7::uuid[])";
const ALLOCATE = "SELECT * FROM app.allocate_queue_slot($1, $2, $3, 'slot', $4::timestamptz[], $5, $6, NULL)";

async function makeQueue(workspace = WA, channels = [channelA, channelA2]): Promise<string> {
  const saved = await exec(seat(workspace === WB ? U.bOwner : U.editor, workspace), SAVE, [
    workspace,
    null,
    "Morning",
    "Europe/Berlin",
    null,
    SLOTS,
    channels,
  ]);
  expect(saved.error).toBeUndefined();
  return saved.rows[0]?.queue_id as string;
}

const claimsOf = (queue: string) =>
  rows("SELECT post_id, slot_at FROM app.queue_slot_claims WHERE queue_id = $1 ORDER BY slot_at", [queue]);

describe("who may call the queue definers", () => {
  type Build = (queue: string, planted: Planted) => [string, unknown[]];
  const CALLS: [string, Build][] = [
    ["queue_save", (queue) => [SAVE, [WA, queue, "Renamed", "Europe/Berlin", 1, SLOTS, [channelA]]]],
    ["pause_queue", (queue) => ["SELECT app.pause_queue($1, $2)", [WA, queue]]],
    ["resume_queue", (queue) => ["SELECT app.resume_queue($1, $2)", [WA, queue]]],
    [
      "allocate_queue_slot",
      (queue, planted) => [ALLOCATE, [WA, queue, planted.post, days(3), 0, planted.version]],
    ],
  ];
  const REFUSED: [string, TenantCtx][] = [
    ["a viewer", VIEWER],
    ["an editor of another workspace", OUTSIDER],
    ["a portal contact", PORTAL],
  ];
  it.each(CALLS.flatMap(([name, build]) => REFUSED.map(([who, ctx]) => [name, who, ctx, build] as const)))(
    "%s refuses %s and changes nothing",
    async (_name, _who, ctx, build) => {
      const queue = await makeQueue();
      const planted = await plantPost(WA, [channelA]);
      const [sql, params] = build(queue, planted);
      const answer = await exec(ctx, sql, params);
      expect(answer.error?.code).toBe("42501");
      expect(await claimsOf(queue)).toEqual([]);
      expect((await rows("SELECT paused_at, version FROM app.queues WHERE id = $1", [queue]))[0]).toEqual({
        paused_at: null,
        version: 1,
      });
    },
  );

  it.each([
    [
      "inserts a claim",
      "INSERT INTO app.queue_slot_claims (workspace_id, queue_id, slot_at, post_id) VALUES ($1, $2, now(), $3)",
    ],
    ["inserts a queue", "INSERT INTO app.queues (workspace_id, name, tz) VALUES ($1, 'direct', 'UTC')"],
    ["deletes a slot", "DELETE FROM app.queue_slots WHERE workspace_id = $1"],
    ["moves a post into a queue", "UPDATE app.posts SET queue_id = $2 WHERE workspace_id = $1"],
  ])("the app role %s only through a definer", async (_what, sql) => {
    const queue = await makeQueue();
    const planted = await plantPost(WA, [channelA]);
    const params = sql.includes("$3") ? [WA, queue, planted.post] : sql.includes("$2") ? [WA, queue] : [WA];
    expect((await exec(EDITOR, sql, params)).error?.code).toBe("42501");
  });
});

describe("what each queue definer does for the person it serves", () => {
  it("an editor saves a queue with its slots and channels, replaces them on the next version and is refused a stale one", async () => {
    const queue = await makeQueue();
    const stored = await rows(
      `SELECT q.version, q.tz, (SELECT count(*) FROM app.queue_slots s WHERE s.queue_id = q.id)::int AS slots,
         (SELECT count(*) FROM app.queue_channels c WHERE c.queue_id = q.id)::int AS channels
       FROM app.queues q WHERE q.id = $1`,
      [queue],
    );
    expect(stored[0]).toEqual({ version: 1, tz: "Europe/Berlin", slots: 1, channels: 2 });
    const replaced = await exec(EDITOR, SAVE, [
      WA,
      queue,
      "Evenings",
      "Africa/Cairo",
      1,
      JSON.stringify([
        { weekday: 2, local_time: "18:30" },
        { weekday: 4, local_time: "18:30" },
      ]),
      [channelA],
    ]);
    expect(replaced.error).toBeUndefined();
    expect(replaced.rows[0]?.version).toBe(2);
    const after = await rows("SELECT weekday FROM app.queue_slots WHERE queue_id = $1 ORDER BY weekday", [
      queue,
    ]);
    expect(after.map((row) => row.weekday)).toEqual([2, 4]);
    const stale = await exec(EDITOR, SAVE, [WA, queue, "Evenings", "Africa/Cairo", 1, SLOTS, [channelA]]);
    expect(stale.error?.code).toBe("SH409");
  });

  it("pause sets paused_at and resume clears it, each moving the version", async () => {
    const queue = await makeQueue();
    expect((await exec(EDITOR, "SELECT app.pause_queue($1, $2)", [WA, queue])).error).toBeUndefined();
    const paused = (await rows("SELECT paused_at, version FROM app.queues WHERE id = $1", [queue]))[0];
    expect(paused?.paused_at).toBeInstanceOf(Date);
    expect((await exec(EDITOR, "SELECT app.resume_queue($1, $2)", [WA, queue])).error).toBeUndefined();
    const resumed = (await rows("SELECT paused_at, version FROM app.queues WHERE id = $1", [queue]))[0];
    expect(resumed?.paused_at).toBeNull();
    expect(Number(resumed?.version)).toBeGreaterThan(Number(paused?.version));
  });
});

const save = (over: Record<string, unknown>) => {
  // The foreign channel exists only once the database is seeded, so the row names it and it is resolved here.
  const channels = JSON.stringify(over.channels) === '["foreign"]' ? { channels: [channelB] } : {};
  const given = {
    name: "Mornings",
    tz: "Europe/Berlin",
    slots: SLOTS,
    channels: [channelA],
    ...over,
    ...channels,
  };
  return exec(EDITOR, SAVE, [WA, null, given.name, given.tz, null, given.slots, given.channels]);
};
const manySlots = (count: number) =>
  JSON.stringify(
    Array.from({ length: count }, (_, at) => ({
      weekday: (at % 7) + 1,
      local_time: `${String(at % 24).padStart(2, "0")}:${at < 24 ? "00" : "30"}`,
    })),
  );

describe("queue_save refuses what is over the caps or does not belong", () => {
  it.each([
    ["a name over 80 characters", { name: "n".repeat(81) }, "22023"],
    ["an empty name", { name: "  " }, "22023"],
    ["51 slots", { slots: manySlots(51) }, "22023"],
    [
      "a slot twice",
      {
        slots: JSON.stringify([
          { weekday: 1, local_time: "09:00" },
          { weekday: 1, local_time: "09:00" },
        ]),
      },
      "22023",
    ],
    ["a weekday of 8", { slots: JSON.stringify([{ weekday: 8, local_time: "09:00" }]) }, "22023"],
    [
      "a local time with seconds",
      { slots: JSON.stringify([{ weekday: 1, local_time: "09:00:30" }]) },
      "22023",
    ],
    ["a channel of another workspace", { channels: ["foreign"] }, "22023"],
  ])("%s is refused and no queue is made", async (_what, over, code) => {
    const before = (await rows("SELECT count(*)::int AS n FROM app.queues WHERE workspace_id = $1", [WA]))[0]
      ?.n;
    expect((await save(over)).error?.code).toBe(code);
    expect(
      (await rows("SELECT count(*)::int AS n FROM app.queues WHERE workspace_id = $1", [WA]))[0]?.n,
    ).toBe(before);
  });

  it("51 channels are refused, the 50th is accepted", async () => {
    const made = await Promise.all(Array.from({ length: 51 }, () => channelIn(WA)));
    expect((await save({ channels: made.slice(0, 50) })).error).toBeUndefined();
    expect((await save({ channels: made })).error?.code).toBe("22023");
  });

  it("the 51st queue of a workspace is refused with limit_reached", async () => {
    const own = seat(U.admin2, WA);
    await rows(
      `INSERT INTO app.queues (workspace_id, name, tz)
       SELECT $1, 'filler ' || n, 'UTC' FROM generate_series(1, 50 - (SELECT count(*)::int FROM app.queues WHERE workspace_id = $1)) AS n`,
      [WA],
    );
    try {
      const refused = await exec(own, SAVE, [WA, null, "One too many", "UTC", null, "[]", []]);
      expect(refused.error?.code).toBe("53400");
    } finally {
      await rows("DELETE FROM app.queues WHERE workspace_id = $1 AND name LIKE 'filler %'", [WA]);
    }
  });
});

describe("adding a post to a queue", () => {
  it("allocate claims the first free candidate, schedules every variant there and sets the post's queue columns", async () => {
    const queue = await makeQueue();
    const planted = await plantPost(WA, [channelA, channelA2]);
    const [first, second] = days(2);
    const answer = await exec(EDITOR, ALLOCATE, [
      WA,
      queue,
      planted.post,
      [first, second],
      0,
      planted.version,
    ]);
    expect(answer.error).toBeUndefined();
    expect(new Date(String(answer.rows[0]?.slot_at)).toISOString()).toBe(first);
    const variants = await rows(
      "SELECT schedule_state, due_at, due_disambiguation FROM app.post_variants WHERE post_id = $1",
      [planted.post],
    );
    expect(
      variants.map((row) => [
        row.schedule_state,
        new Date(String(row.due_at)).toISOString(),
        row.due_disambiguation,
      ]),
    ).toEqual([
      ["scheduled", first, null],
      ["scheduled", first, null],
    ]);
    const post = (
      await rows("SELECT queue_id, queue_slot_at FROM app.posts WHERE id = $1", [planted.post])
    )[0];
    expect([post?.queue_id, new Date(String(post?.queue_slot_at)).toISOString()]).toEqual([queue, first]);
    expect((await claimsOf(queue)).map((claim) => claim.post_id)).toEqual([planted.post]);
  });
});

const at = (offsetMs: number): string =>
  new Date(Math.floor(Date.now() / 1000) * 1000 + offsetMs).toISOString();
const HOUR = 3_600_000;

describe("the candidates a slot may be taken from", () => {
  async function ask(candidates: string[], lead: number, queue?: string) {
    const target = queue ?? (await makeQueue());
    const planted = await plantPost(WA, [channelA]);
    const answer = await exec(EDITOR, ALLOCATE, [
      WA,
      target,
      planted.post,
      candidates,
      lead,
      planted.version,
    ]);
    return { answer, target, planted };
  }

  it("candidates inside now plus the lead are skipped", async () => {
    const [inside, outside, far] = [at(HOUR), at(3 * HOUR), at(30 * HOUR)];
    const { answer } = await ask([inside as string, outside as string, far as string], 7_200);
    expect(answer.error).toBeUndefined();
    expect(slotOf(answer)).toBe(outside);
  });

  it.each([
    ["more than 100 candidates", () => Array.from({ length: 101 }, (_, n) => at((n + 2) * HOUR)), 0],
    ["a candidate beyond 60 days", () => [at(61 * 24 * HOUR)], 0],
    ["candidates that do not ascend", () => [at(5 * HOUR), at(3 * HOUR)], 0],
    ["the same candidate twice", () => [at(3 * HOUR), at(3 * HOUR)], 0],
    ["no candidate", () => [], 0],
    ["a lead below 0", () => [at(3 * HOUR)], -1],
    ["a lead above 86400", () => [at(3 * HOUR)], 86_401],
  ])("%s is refused and claims nothing", async (_what, build, lead) => {
    const { answer, target } = await ask(build(), lead);
    expect(answer.error?.code).toBe("22023");
    expect(await claimsOf(target)).toEqual([]);
  });

  it("every candidate inside the lead answers no_free_slot", async () => {
    const { answer, target } = await ask([at(HOUR)], 7_200);
    expect([answer.error?.code, answer.error?.message]).toEqual(["SH422", "queue: no_free_slot"]);
    expect(await claimsOf(target)).toEqual([]);
  });

  it("a variant on a channel outside the queue is refused and claims nothing", async () => {
    const queue = await makeQueue(WA, [channelA]);
    const planted = await plantPost(WA, [channelA, channelA2]);
    const answer = await exec(EDITOR, ALLOCATE, [WA, queue, planted.post, days(2), 0, planted.version]);
    expect([answer.error?.code, answer.error?.message]).toEqual(["SH422", "queue: channel_not_in_queue"]);
    expect(await claimsOf(queue)).toEqual([]);
  });
});

describe("the claim a post holds", () => {
  it("asking again returns the same slot and leaves one claim", async () => {
    const queue = await makeQueue();
    const planted = await plantPost(WA, [channelA]);
    const candidates = days(3);
    const params = [WA, queue, planted.post, candidates, 0, planted.version];
    const first = await exec(EDITOR, ALLOCATE, params);
    const again = await exec(EDITOR, ALLOCATE, params);
    expect([slotOf(first), slotOf(again)]).toEqual([candidates[0], candidates[0]]);
    expect((await claimsOf(queue)).length).toBe(1);
  });

  it("a claim now inside the lead is dropped and the next candidate is taken", async () => {
    const queue = await makeQueue();
    const planted = await plantPost(WA, [channelA]);
    const [near, far] = [at(2 * HOUR), at(30 * HOUR)];
    const first = await exec(EDITOR, ALLOCATE, [WA, queue, planted.post, [near, far], 0, planted.version]);
    expect(slotOf(first)).toBe(near);
    const later = await exec(EDITOR, ALLOCATE, [
      WA,
      queue,
      planted.post,
      [near, far],
      7_200,
      planted.version,
    ]);
    expect(slotOf(later)).toBe(far);
    expect((await claimsOf(queue)).map((claim) => new Date(String(claim.slot_at)).toISOString())).toEqual([
      far,
    ]);
  });

  it("adding the post to another queue releases its claim in the first", async () => {
    const [first, second] = [await makeQueue(), await makeQueue()];
    const planted = await plantPost(WA, [channelA]);
    expect(
      (await exec(EDITOR, ALLOCATE, [WA, first, planted.post, days(2), 0, planted.version])).error,
    ).toBeUndefined();
    expect(
      (await exec(EDITOR, ALLOCATE, [WA, second, planted.post, days(2), 0, planted.version])).error,
    ).toBeUndefined();
    expect(await claimsOf(first)).toEqual([]);
    expect((await claimsOf(second)).length).toBe(1);
    const post = (await rows("SELECT queue_id FROM app.posts WHERE id = $1", [planted.post]))[0];
    expect(post?.queue_id).toBe(second);
  });
});

const UNSCHEDULE = "SELECT app.post_unschedule($1, $2, $3::uuid[]) AS ids";
const SCHEDULE =
  "SELECT variant_ids AS ids FROM app.post_schedule($1, $2, $3::uuid[], $4, 'UTC', $5, false, $6, NULL)";
const PUBLISH_NOW = "SELECT variant_ids AS ids FROM app.post_publish_now($1, $2, NULL, $3)";
const columnsOf = async (post: string) =>
  (await rows("SELECT queue_id, queue_slot_at FROM app.posts WHERE id = $1", [post]))[0];

async function queued(channels = [channelA]) {
  const queue = await makeQueue();
  const planted = await plantPost(WA, channels);
  const candidates = days(3);
  const added = await exec(EDITOR, ALLOCATE, [WA, queue, planted.post, candidates, 0, planted.version]);
  expect(added.error).toBeUndefined();
  return { queue, planted, candidates };
}
async function nextCallerSlot(queue: string, candidates: string[]): Promise<string> {
  const other = await plantPost(WA, [channelA]);
  return slotOf(await exec(EDITOR, ALLOCATE, [WA, queue, other.post, candidates, 0, other.version]));
}
const elsewhere = () => at(40 * HOUR);
const rescheduleTo = (planted: Planted, variants: string[] | null, date: string) =>
  exec(EDITOR, SCHEDULE, [WA, planted.post, variants, date.slice(0, 16), date, planted.version]);

describe("a slot freed by unschedule goes to the next caller", () => {
  it("unschedule releases the claim and the next caller gets the slot", async () => {
    const { queue, planted, candidates } = await queued();
    expect((await exec(EDITOR, UNSCHEDULE, [WA, planted.post, null])).error).toBeUndefined();
    expect(await claimsOf(queue)).toEqual([]);
    expect(await columnsOf(planted.post)).toEqual({ queue_id: null, queue_slot_at: null });
    expect(await nextCallerSlot(queue, candidates)).toBe(candidates[0]);
  });

  it("a partial unschedule keeps the claim while a variant is still scheduled there, and the last one frees it", async () => {
    const { queue, planted, candidates } = await queued([channelA, channelA2]);
    const [one, two] = planted.variants;
    expect((await exec(EDITOR, UNSCHEDULE, [WA, planted.post, [one]])).error).toBeUndefined();
    expect((await claimsOf(queue)).length).toBe(1);
    expect((await columnsOf(planted.post))?.queue_id).toBe(queue);
    expect((await exec(EDITOR, UNSCHEDULE, [WA, planted.post, [two]])).error).toBeUndefined();
    expect(await claimsOf(queue)).toEqual([]);
    expect(await columnsOf(planted.post)).toEqual({ queue_id: null, queue_slot_at: null });
    expect(await nextCallerSlot(queue, candidates)).toBe(candidates[0]);
  });

  it("a post added at a date of its own leaves the queue when it is unscheduled", async () => {
    const queue = await makeQueue();
    const planted = await plantPost(WA, [channelA]);
    const date = days(10)[9] as string;
    const DATE =
      "SELECT * FROM app.allocate_queue_slot($1, $2, $3, 'date', $4::timestamptz[], 0, $5, NULL, $6, 'UTC', NULL)";
    const params = [WA, queue, planted.post, [date], planted.version, date.slice(0, 16)];
    expect((await exec(EDITOR, DATE, params)).error).toBeUndefined();
    expect((await exec(EDITOR, UNSCHEDULE, [WA, planted.post, null])).error).toBeUndefined();
    expect(await columnsOf(planted.post)).toEqual({ queue_id: null, queue_slot_at: null });
  });
});

describe("a slot freed by reschedule or publish now goes to the next caller", () => {
  it("a composer reschedule to another time leaves the queue and frees the slot", async () => {
    const { queue, planted, candidates } = await queued();
    const done = await rescheduleTo(planted, null, elsewhere());
    expect(done.error).toBeUndefined();
    expect(await claimsOf(queue)).toEqual([]);
    expect(await columnsOf(planted.post)).toEqual({ queue_id: null, queue_slot_at: null });
    expect(await nextCallerSlot(queue, candidates)).toBe(candidates[0]);
  });

  it("publish now leaves the queue and frees the slot", async () => {
    const { queue, planted, candidates } = await queued();
    expect((await exec(EDITOR, PUBLISH_NOW, [WA, planted.post, planted.version])).error).toBeUndefined();
    expect(await claimsOf(queue)).toEqual([]);
    expect(await nextCallerSlot(queue, candidates)).toBe(candidates[0]);
  });

  it("scheduling again at the slot itself keeps the claim", async () => {
    const { queue, planted, candidates } = await queued();
    const done = await rescheduleTo(planted, null, candidates[0] as string);
    expect(done.error).toBeUndefined();
    expect((await claimsOf(queue)).length).toBe(1);
    expect((await columnsOf(planted.post))?.queue_id).toBe(queue);
  });

  it("a partial reschedule keeps the claim and the queue while another variant stays at the slot", async () => {
    const { queue, planted } = await queued([channelA, channelA2]);
    const done = await rescheduleTo(planted, [planted.variants[0] as string], elsewhere());
    expect(done.error).toBeUndefined();
    expect((await claimsOf(queue)).length).toBe(1);
    expect((await columnsOf(planted.post))?.queue_id).toBe(queue);
  });
});

const PARTIAL =
  "SELECT * FROM app.allocate_queue_slot($1, $2, $3, 'slot', $4::timestamptz[], $5, $6, $7::uuid[])";
const PARTIAL_DATE =
  "SELECT * FROM app.allocate_queue_slot($1, $2, $3, 'date', $4::timestamptz[], 0, $5, $6::uuid[], $7, 'UTC', NULL)";
const dueAts = async (post: string) =>
  (await rows("SELECT due_at FROM app.post_variants WHERE post_id = $1 ORDER BY id", [post])).map((row) =>
    row.due_at instanceof Date ? row.due_at.toISOString() : null,
  );

describe("a post whose variants share a slot keeps it for all of them", () => {
  const refusedAndKept = async (answer: Answer, queue: string, planted: Planted, candidates: string[]) => {
    expect([answer.error?.code, answer.error?.message]).toEqual(["SH409", "queue: queue_slot_shared"]);
    expect((await claimsOf(queue)).map((claim) => new Date(String(claim.slot_at)).toISOString())).toEqual([
      candidates[0],
    ]);
    expect((await dueAts(planted.post)).every((due) => due === candidates[0])).toBe(true);
    expect(await nextCallerSlot(queue, candidates)).toBe(candidates[1]);
  };

  it("a partial request in date mode is refused and the claim survives", async () => {
    const { queue, planted, candidates } = await queued([channelA, channelA2]);
    const date = days(10)[9] as string;
    const params = [
      WA,
      queue,
      planted.post,
      [date],
      planted.version,
      [planted.variants[0]],
      date.slice(0, 16),
    ];
    await refusedAndKept(await exec(EDITOR, PARTIAL_DATE, params), queue, planted, candidates);
  });

  it("a partial request on a second queue is refused and the claim survives", async () => {
    const { queue, planted, candidates } = await queued([channelA, channelA2]);
    const other = await makeQueue();
    const params = [WA, other, planted.post, days(3), 0, planted.version, [planted.variants[0]]];
    await refusedAndKept(await exec(EDITOR, PARTIAL, params), queue, planted, candidates);
    expect(await claimsOf(other)).toEqual([]);
  });

  it("a partial request while the held slot is inside the lead is refused and the claim survives", async () => {
    const queue = await makeQueue();
    const planted = await plantPost(WA, [channelA, channelA2]);
    const [near, far] = [at(2 * HOUR), at(30 * HOUR)];
    const first = await exec(EDITOR, ALLOCATE, [WA, queue, planted.post, [near, far], 0, planted.version]);
    expect(first.error).toBeUndefined();
    const params = [WA, queue, planted.post, [near, far], 7_200, planted.version, [planted.variants[0]]];
    await refusedAndKept(await exec(EDITOR, PARTIAL, params), queue, planted, [near, far]);
  });
});

describe("a request for a whole post meets the claim it holds", () => {
  it("a request for the whole post at another named slot moves the claim", async () => {
    const { queue, planted, candidates } = await queued([channelA, channelA2]);
    const moved = await exec(EDITOR, ALLOCATE, [
      WA,
      queue,
      planted.post,
      [candidates[1]],
      0,
      planted.version,
    ]);
    expect(slotOf(moved)).toBe(candidates[1]);
    expect((await claimsOf(queue)).map((claim) => new Date(String(claim.slot_at)).toISOString())).toEqual([
      candidates[1],
    ]);
    expect(await nextCallerSlot(queue, candidates)).toBe(candidates[0]);
  });

  it("asking again schedules the variants that left the slot and keeps the claim", async () => {
    const { queue, planted, candidates } = await queued([channelA, channelA2]);
    await exec(EDITOR, UNSCHEDULE, [WA, planted.post, [planted.variants[0]]]);
    const again = await exec(EDITOR, ALLOCATE, [WA, queue, planted.post, candidates, 0, planted.version]);
    expect(slotOf(again)).toBe(candidates[0]);
    const picked = again.rows[0]?.picked as string[];
    expect(picked.slice().sort()).toEqual(planted.variants.slice().sort());
    expect((await dueAts(planted.post)).every((due) => due === candidates[0])).toBe(true);
    expect((await claimsOf(queue)).length).toBe(1);
  });
});

describe("adding a post at a date of its own", () => {
  const DATE =
    "SELECT * FROM app.allocate_queue_slot($1, $2, $3, 'date', $4::timestamptz[], 0, $5, NULL, $6, $7, $8)";
  it("keeps that date and the fold choice, claims no slot and puts the post in the queue", async () => {
    const queue = await makeQueue();
    const planted = await plantPost(WA, [channelA]);
    const date = days(10)[9] as string;
    const answer = await exec(EDITOR, DATE, [
      WA,
      queue,
      planted.post,
      [date],
      planted.version,
      date.slice(0, 16),
      "UTC",
      "later",
    ]);
    expect(answer.error).toBeUndefined();
    expect(answer.rows[0]?.slot_at).toBeNull();
    const variant = (
      await rows(
        "SELECT due_at, due_tz, due_disambiguation, schedule_state FROM app.post_variants WHERE post_id = $1",
        [planted.post],
      )
    )[0];
    expect([
      new Date(String(variant?.due_at)).toISOString(),
      variant?.due_tz,
      variant?.due_disambiguation,
      variant?.schedule_state,
    ]).toEqual([date, "UTC", "later", "scheduled"]);
    const post = (
      await rows("SELECT queue_id, queue_slot_at FROM app.posts WHERE id = $1", [planted.post])
    )[0];
    expect([post?.queue_id, post?.queue_slot_at]).toEqual([queue, null]);
    expect(await claimsOf(queue)).toEqual([]);
  });
});

describe("a queue and its claims never cross a workspace", () => {
  it("a claim of another workspace's post is refused by the composite foreign key", async () => {
    const queue = await makeQueue();
    const foreign = await plantPost(WB, [channelB]);
    const planted = await admin(async (client) => {
      try {
        await client.query(
          "INSERT INTO app.queue_slot_claims (workspace_id, queue_id, slot_at, post_id) VALUES ($1, $2, now() + interval '1 day', $3)",
          [WA, queue, foreign.post],
        );
        return undefined;
      } catch (error) {
        return error as { code?: string };
      }
    });
    expect(planted?.code).toBe("23503");
  });

  it("naming another workspace's post or queue through your own workspace is refused", async () => {
    const queue = await makeQueue();
    const foreign = await plantPost(WB, [channelB]);
    const foreignQueue = await makeQueue(WB, [channelB]);
    const post = await exec(EDITOR, ALLOCATE, [WA, queue, foreign.post, days(2), 0, foreign.version]);
    const own = await plantPost(WA, [channelA]);
    const other = await exec(EDITOR, ALLOCATE, [WA, foreignQueue, own.post, days(2), 0, own.version]);
    expect([post.error?.code, other.error?.code]).toEqual(["42501", "42501"]);
    expect(await claimsOf(queue)).toEqual([]);
    expect(await claimsOf(foreignQueue)).toEqual([]);
  });
});

const slotOf = (answer: Answer) => new Date(String(answer.rows[0]?.slot_at)).toISOString();

describe("no slot is given twice", () => {
  it("two sessions on two posts: one wins the first slot, the other waits and takes the next", async () => {
    const queue = await makeQueue();
    const posts = [await plantPost(WA, [channelA]), await plantPost(WA, [channelA])];
    const candidates = days(3);
    const [first, second] = [await openTx(db.pool("app"), EDITOR), await openTx(db.pool("app"), EDITOR)];
    const slots: string[] = [];
    const outcome = await holdThenRace(rows, first, second, async (client: PoolClient, n) => {
      const planted = posts[n - 1] as Planted;
      const answer = await client.query(ALLOCATE, [WA, queue, planted.post, candidates, 0, planted.version]);
      slots.push(new Date(String(answer.rows[0]?.slot_at)).toISOString());
    });
    expect(outcome.secondError).toBeUndefined();
    expect(slots).toEqual([candidates[0], candidates[1]]);
    expect((await claimsOf(queue)).length).toBe(2);
  });

  it("the same post asked twice at once keeps one claim and gets its slot back", async () => {
    const queue = await makeQueue();
    const planted = await plantPost(WA, [channelA, channelA2]);
    const candidates = days(3);
    const [first, second] = [await openTx(db.pool("app"), EDITOR), await openTx(db.pool("app"), EDITOR)];
    const slots: string[] = [];
    const outcome = await holdThenRace(rows, first, second, async (client: PoolClient) => {
      const answer = await client.query(ALLOCATE, [WA, queue, planted.post, candidates, 0, planted.version]);
      slots.push(new Date(String(answer.rows[0]?.slot_at)).toISOString());
    });
    expect(outcome.secondError).toBeUndefined();
    expect(slots).toEqual([candidates[0], candidates[0]]);
    expect((await claimsOf(queue)).length).toBe(1);
  });
});

// Every post asks at the same moment, each in its own open transaction on its own connection.
async function askTogether(queue: string, asking: Planted[], candidates: string[]): Promise<string[]> {
  const pool = new Pool({ connectionString: db.url("app"), max: asking.length });
  try {
    const clients = await Promise.all(asking.map(() => openTx(pool, EDITOR)));
    return await Promise.all(
      clients.map(async (client, at) => {
        const planted = asking[at] as Planted;
        try {
          const params = [WA, queue, planted.post, candidates, 0, planted.version];
          const answer = await client.query(ALLOCATE, params);
          await client.query("COMMIT");
          return slotOf({ rows: answer.rows, error: undefined });
        } finally {
          await client.query("ROLLBACK");
          client.release();
        }
      }),
    );
  } finally {
    await pool.end();
  }
}

describe("20 sessions ask for a slot at once", () => {
  it("20 sessions on 20 posts get 20 distinct slots, no error and no hole", async () => {
    const queue = await makeQueue();
    const posts = await Promise.all(Array.from({ length: 20 }, () => plantPost(WA, [channelA])));
    const candidates = days(30);
    const answers = await askTogether(queue, posts, candidates);
    expect([...answers].sort()).toEqual(candidates.slice(0, 20));
    expect((await claimsOf(queue)).length).toBe(20);
  });

  it("20 sessions on the same post and the same candidates leave exactly one claim", async () => {
    const queue = await makeQueue();
    const planted = await plantPost(WA, [channelA, channelA2]);
    const candidates = days(5);
    const answers = await askTogether(
      queue,
      Array.from({ length: 20 }, () => planted),
      candidates,
    );
    expect(new Set(answers)).toEqual(new Set([candidates[0]]));
    expect((await claimsOf(queue)).length).toBe(1);
  });
});

const DELETE_QUEUE = "SELECT * FROM app.queue_delete($1, $2, $3)";
const POOL_SAVE = "SELECT * FROM app.evergreen_pool_save($1, $2, $3, $4, $5)";
const queueCount = async () => Number((await rows("SELECT count(*) AS n FROM app.queues"))[0]?.n);
// The state guards refuse a status move no endpoint makes, so the plant turns them off for one statement.
async function plantRaw(sql: string, params: unknown[]): Promise<void> {
  await admin(async (client) => {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query(sql, params);
    await client.query("COMMIT");
  });
}
// What a delete must leave alone on a post: its variants, its version and the operations that name it.
const untouchedOf = async (post: string) =>
  (
    await rows(
      `SELECT p.current_version_id, p.status, p.updated_at,
         (SELECT jsonb_agg(jsonb_build_array(v.id, v.schedule_state, v.due_at, v.updated_at) ORDER BY v.id)
            FROM app.post_variants v WHERE v.post_id = p.id) AS variants,
         (SELECT count(*) FROM app.operations o JOIN app.post_variants v ON v.id = o.variant_id
            WHERE v.post_id = p.id)::int AS operations
       FROM app.posts p WHERE p.id = $1`,
      [post],
    )
  )[0];
const PLACEMENTS: [string, (queue: string, planted: Planted) => Promise<void>][] = [
  [
    "slot",
    async (queue, planted) => {
      expect(
        (await exec(EDITOR, ALLOCATE, [WA, queue, planted.post, days(3), 0, planted.version])).error,
      ).toBeUndefined();
    },
  ],
  [
    "date-mode",
    async (queue, planted) => {
      await rows("UPDATE app.posts SET queue_id = $2 WHERE id = $1", [planted.post, queue]);
    },
  ],
  [
    "moved",
    async (queue, planted) => {
      await rows("UPDATE app.posts SET queue_id = $2, queue_slot_at = $3 WHERE id = $1", [
        planted.post,
        queue,
        days(1)[0],
      ]);
    },
  ],
  [
    "claimed in-flight",
    async (queue, planted) => {
      expect(
        (await exec(EDITOR, ALLOCATE, [WA, queue, planted.post, days(3), 0, planted.version])).error,
      ).toBeUndefined();
      await plantRaw("UPDATE app.post_variants SET schedule_state = 'in_progress' WHERE post_id = $1", [
        planted.post,
      ]);
    },
  ],
  [
    "published",
    async (queue, planted) => {
      await plantRaw("UPDATE app.posts SET queue_id = $2, status = 'published' WHERE id = $1", [
        planted.post,
        queue,
      ]);
      await plantRaw("UPDATE app.post_variants SET schedule_state = 'settled' WHERE post_id = $1", [
        planted.post,
      ]);
    },
  ],
];

describe("deleting a queue", () => {
  it.each(PLACEMENTS)("keeps a %s post as an ordinary post", async (_what, place) => {
    const queue = await makeQueue();
    const planted = await plantPost(WA, [channelA]);
    await place(queue, planted);
    const before = await untouchedOf(planted.post);
    const answer = await exec(EDITOR, DELETE_QUEUE, [WA, queue, 1]);
    expect(answer.error).toBeUndefined();
    expect(answer.rows[0]).toMatchObject({ unlinked: 1 });
    expect(await untouchedOf(planted.post)).toEqual(before);
    const [post] = await rows("SELECT queue_id, queue_slot_at FROM app.posts WHERE id = $1", [planted.post]);
    expect(post).toEqual({ queue_id: null, queue_slot_at: null });
    expect(await queueCount()).toBe(0);
    expect(await claimsOf(queue)).toEqual([]);
    expect(await rows("SELECT 1 FROM app.queue_slots WHERE queue_id = $1", [queue])).toEqual([]);
    expect(await rows("SELECT 1 FROM app.queue_channels WHERE queue_id = $1", [queue])).toEqual([]);
  });

  it("leaves another queue, its post and its claim alone", async () => {
    const doomed = await makeQueue();
    const kept = await makeQueue();
    const mine = await plantPost(WA, [channelA]);
    const theirs = await plantPost(WA, [channelA]);
    await exec(EDITOR, ALLOCATE, [WA, doomed, mine.post, days(3), 0, mine.version]);
    await exec(EDITOR, ALLOCATE, [WA, kept, theirs.post, days(3), 0, theirs.version]);
    expect((await exec(EDITOR, DELETE_QUEUE, [WA, doomed, 1])).error).toBeUndefined();
    expect((await rows("SELECT id FROM app.queues")).map((row) => row.id)).toEqual([kept]);
    expect((await claimsOf(kept)).map((claim) => claim.post_id)).toEqual([theirs.post]);
    expect((await rows("SELECT queue_id FROM app.posts WHERE id = $1", [theirs.post]))[0]?.queue_id).toBe(
      kept,
    );
  });
});

describe("who may delete a queue", () => {
  it.each([
    ["a viewer", VIEWER, WA],
    ["a portal contact", PORTAL, WA],
    ["an editor of another workspace", OUTSIDER, WA],
    ["an editor of another workspace naming its own workspace", OUTSIDER, WB],
  ])("refuses %s and changes nothing", async (_who, ctx, workspace) => {
    const queue = await makeQueue();
    const planted = await plantPost(WA, [channelA]);
    await exec(EDITOR, ALLOCATE, [WA, queue, planted.post, days(3), 0, planted.version]);
    const answer = await exec(ctx, DELETE_QUEUE, [workspace, queue, 1]);
    expect(answer.error?.code).toBe("42501");
    expect(await queueCount()).toBe(1);
    expect((await claimsOf(queue)).length).toBe(1);
  });
});

describe("what a queue delete refuses and what it frees", () => {
  it("a stale version is SH409 and nothing changes", async () => {
    const queue = await makeQueue();
    const answer = await exec(EDITOR, DELETE_QUEUE, [WA, queue, 9]);
    expect(answer.error?.code).toBe("SH409");
    expect(await queueCount()).toBe(1);
  });

  it("a second delete of the same queue is refused as gone", async () => {
    const queue = await makeQueue();
    expect((await exec(EDITOR, DELETE_QUEUE, [WA, queue, 1])).error).toBeUndefined();
    expect((await exec(EDITOR, DELETE_QUEUE, [WA, queue, 1])).error?.code).toBe("42501");
  });

  it("a queue with an evergreen pool is refused as has_pool and the pool stays", async () => {
    const queue = await makeQueue();
    await rows(
      "INSERT INTO app.evergreen_pools (workspace_id, queue_id, min_gap_days, created_by) VALUES ($1, $2, 30, $3)",
      [WA, queue, U.editor],
    );
    const answer = await exec(EDITOR, DELETE_QUEUE, [WA, queue, 1]);
    expect([answer.error?.code, answer.error?.message]).toEqual(["SH409", "queue: has_pool"]);
    expect(await queueCount()).toBe(1);
    expect(await rows("SELECT 1 FROM app.evergreen_pools")).toHaveLength(1);
  });

  it("the 51st queue saves after one is deleted", async () => {
    await rows(
      `INSERT INTO app.queues (workspace_id, name, tz)
       SELECT $1, 'filler ' || n, 'UTC' FROM generate_series(1, 50) AS n`,
      [WA],
    );
    const over = [WA, null, "One more", "UTC", null, "[]", []];
    expect((await exec(EDITOR, SAVE, over)).error?.code).toBe("53400");
    const [victim] = await rows("SELECT id FROM app.queues LIMIT 1");
    expect((await exec(EDITOR, DELETE_QUEUE, [WA, victim?.id, 1])).error).toBeUndefined();
    expect((await exec(EDITOR, SAVE, over)).error).toBeUndefined();
  });

  it("a stale pick after the delete answers not found", async () => {
    const queue = await makeQueue();
    const planted = await plantPost(WA, [channelA]);
    expect((await exec(EDITOR, DELETE_QUEUE, [WA, queue, 1])).error).toBeUndefined();
    const late = await exec(EDITOR, ALLOCATE, [WA, queue, planted.post, days(3), 0, planted.version]);
    expect(late.error?.code).toBe("42501");
  });
});

describe("a delete behind a post another session holds", () => {
  it("answers busy within the lock timeout and leaves the queue and the placed post as they were", async () => {
    const queue = await makeQueue();
    const planted = await plantPost(WA, [channelA]);
    expect((await exec(EDITOR, ALLOCATE, [WA, queue, planted.post, days(3), 0, planted.version])).error).toBe(
      undefined,
    );
    const placed = () =>
      rows("SELECT queue_id, queue_slot_at, updated_at FROM app.posts WHERE id = $1", [planted.post]);
    const placedBefore = await placed();
    const answer = await admin(async (holder) => {
      await holder.query("BEGIN");
      try {
        await holder.query("SELECT id FROM app.posts WHERE id = $1 FOR UPDATE", [planted.post]);
        return await exec(EDITOR, DELETE_QUEUE, [WA, queue, 1]);
      } finally {
        await holder.query("ROLLBACK");
      }
    });
    expect([answer.error?.code, answer.error?.message]).toEqual(["SH409", "queue: busy"]);
    expect(await queueCount()).toBe(1);
    expect(await placed()).toEqual(placedBefore);
  });
});

describe("a delete racing the writers of its queue", () => {
  it("an allocation that waits behind the delete answers not found and never deadlocks", async () => {
    const queue = await makeQueue();
    const planted = await plantPost(WA, [channelA]);
    const [first, second] = [await openTx(db.pool("app"), EDITOR), await openTx(db.pool("app"), EDITOR)];
    const outcome = await holdThenRace(
      rows,
      first,
      second,
      async (client: PoolClient, n) => {
        if (n === 1) await client.query(DELETE_QUEUE, [WA, queue, 1]);
        else await client.query(ALLOCATE, [WA, queue, planted.post, days(3), 0, planted.version]);
      },
      3_000,
    );
    expect((outcome.secondError as { code?: string }).code).toBe("42501");
    expect(await queueCount()).toBe(0);
    expect(
      (await rows("SELECT queue_id FROM app.posts WHERE id = $1", [planted.post]))[0]?.queue_id,
    ).toBeNull();
  });

  it("a delete that waits behind an allocation unlinks the post it placed, with no deadlock", async () => {
    const queue = await makeQueue();
    const planted = await plantPost(WA, [channelA]);
    const [first, second] = [await openTx(db.pool("app"), EDITOR), await openTx(db.pool("app"), EDITOR)];
    const outcome = await holdThenRace(
      rows,
      first,
      second,
      async (client: PoolClient, n) => {
        if (n === 1) await client.query(ALLOCATE, [WA, queue, planted.post, days(3), 0, planted.version]);
        else await client.query(DELETE_QUEUE, [WA, queue, 1]);
      },
      3_000,
    );
    expect(outcome.secondError).toBeUndefined();
    expect(await queueCount()).toBe(0);
    expect(
      (await rows("SELECT queue_id FROM app.posts WHERE id = $1", [planted.post]))[0]?.queue_id,
    ).toBeNull();
  });
});

describe("a delete racing the pool save of its queue", () => {
  it("a pool save that waits behind the delete answers not found, never a raw foreign-key error", async () => {
    const queue = await makeQueue();
    const [first, second] = [await openTx(db.pool("app"), EDITOR), await openTx(db.pool("app"), EDITOR)];
    const outcome = await holdThenRace(
      rows,
      first,
      second,
      async (client: PoolClient, n) => {
        if (n === 1) await client.query(DELETE_QUEUE, [WA, queue, 1]);
        else await client.query(POOL_SAVE, [WA, null, queue, 30, null]);
      },
      3_000,
    );
    expect((outcome.secondError as { code?: string }).code).toBe("42501");
    expect(await rows("SELECT 1 FROM app.evergreen_pools")).toEqual([]);
  });
});
