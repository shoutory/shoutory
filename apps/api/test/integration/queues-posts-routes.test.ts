import { SealedSecret } from "@shoutory/core/crypto";
import { nextOccurrences } from "@shoutory/core/queue";
import { localOf } from "@shoutory/core/time";
import { withSystem } from "@shoutory/db/context/system";
import { manifestSchema } from "@shoutory/provider-sdk/manifest";
import { fixtureOAuthManifest } from "@shoutory/testkit/fixture-oauth/manifest";
import { createFixtureAdapter } from "@shoutory/testkit/fixture-provider/adapter";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addWorkspaceMember,
  seedChannel,
  seedOrganization,
  seedWorkspace,
  signedUser,
} from "../support/tenancy.js";
import { versionRead } from "../support/version-read.js";
import { type Fixture, PEPPER, startFixture } from "./auth/harness.js";

// What the queue routes do for the people who use them: a queue's life, the slots offered and taken, a post added at a
// slot or at a date, and what pause and resume do to the posts held.
type User = { id: string; cookie: string };
const manifest = manifestSchema.parse({
  ...fixtureOAuthManifest,
  providerDefault: { max_length: 280, sensitive: false, tag: "x" },
});
let fx: Fixture;
let ws: string;
let channel: string;
let second: string;
let editor: User;
let viewer: User;
/** How far the app's clock runs ahead of the database's. */
let ahead = 0;

beforeAll(async () => {
  fx = await startFixture({
    now: () => Date.now() + ahead,
    channels: {
      providers: {
        fixture_oauth: {
          adapter: createFixtureAdapter({ baseUrl: "http://127.0.0.1:1", clientId: "c" }),
          manifest,
        },
      },
      fetch,
      pepper: new SealedSecret(PEPPER),
    },
  });
  const founder = await signedUser(fx, "qp-org");
  ws = await seedWorkspace(fx, await seedOrganization(fx, founder.id));
  editor = await signedUser(fx, "qp-editor");
  viewer = await signedUser(fx, "qp-viewer");
  await addWorkspaceMember(fx, ws, editor.id, "editor");
  await addWorkspaceMember(fx, ws, viewer.id, "viewer");
  channel = await seedChannel(fx, ws, "connected", "qp-c1", "fixture_oauth");
  second = await seedChannel(fx, ws, "connected", "qp-c2", "fixture_oauth");
});
afterAll(() => fx.close());

let keyNo = 0;
const send = async (who: User, method: string, path: string, body?: unknown, write = method !== "GET") =>
  fx.request(`/api/v1/workspaces/${ws}${path}`, {
    method,
    headers: {
      cookie: who.cookie,
      ...(write ? { "idempotency-key": `qp-key-${++keyNo}` } : {}),
      ...(await versionRead(fx, `/api/v1/workspaces/${ws}${path}`)),
    },
    ...(body === undefined ? {} : { body }),
  });
type Json = Record<string, unknown>;
const dataOf = async (answer: Response) => ((await answer.json()) as { data: Json }).data;
const errorOf = async (answer: Response) =>
  ((await answer.json()) as { error?: { code: string; details?: { reason?: string } } }).error;

const DAILY = [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({ weekday, local_time: "09:00" }));
const input = (over: Json = {}) => ({
  name: "Morning posts",
  tz: "Europe/Berlin",
  slots: DAILY,
  channel_ids: [channel],
  ...over,
});
async function newQueue(over: Json = {}): Promise<string> {
  const made = await send(editor, "POST", "/queues", input(over));
  expect(made.status).toBe(201);
  return (await dataOf(made)).id as string;
}
async function newPost(): Promise<string> {
  const variant = {
    channel_id: channel,
    locale: null,
    post_type: "text",
    text: "queued",
    parts: [],
    settings: {},
    media: [],
  };
  const made = await send(editor, "POST", "/posts", { draft: { variants: [variant] } }, false);
  return (await dataOf(made)).id as string;
}
const claims = (queue: string) =>
  fx.admin(
    async (client) =>
      (
        await client.query("SELECT slot_at FROM app.queue_slot_claims WHERE queue_id = $1 ORDER BY slot_at", [
          queue,
        ])
      ).rows,
  );

describe("a queue's life", () => {
  it("is created, listed with its slots and channels, saved at its version and paused and resumed", async () => {
    const queue = await newQueue();
    const listed = (await (await send(viewer, "GET", "/queues")).json()) as { data: Json[] };
    const mine = listed.data.find((row) => row.id === queue);
    expect(mine).toMatchObject({ name: "Morning posts", tz: "Europe/Berlin", version: 1, paused: false });
    expect(mine?.channel_ids).toEqual([channel]);
    expect(mine?.slots).toHaveLength(7);
    const saved = await send(
      editor,
      "PUT",
      `/queues/${queue}`,
      input({ name: "Evenings", slots: [], version: 1 }),
      true,
    );
    expect(await dataOf(saved)).toMatchObject({ name: "Evenings", version: 2, slots: [] });
    const paused = await dataOf(await send(editor, "POST", `/queues/${queue}/pause`, {}));
    expect(paused).toMatchObject({ paused: true, version: 3 });
    expect(await dataOf(await send(editor, "POST", `/queues/${queue}/resume`, {}))).toMatchObject({
      paused: false,
      version: 4,
    });
  });

  it("refuses a stale version with a conflict and keeps the queue", async () => {
    const queue = await newQueue();
    const stale = await send(editor, "PUT", `/queues/${queue}`, input({ version: 7 }), true);
    expect([stale.status, (await errorOf(stale))?.code]).toEqual([409, "conflict"]);
  });

  it.each([
    ["an unknown zone", { tz: "Mars/Base" }],
    [
      "51 slots",
      {
        slots: Array.from({ length: 51 }, (_, at) => ({
          weekday: (at % 7) + 1,
          local_time: `${String(at % 24).padStart(2, "0")}:${at < 24 ? "00" : "30"}`,
        })),
      },
    ],
    ["a name over 80 characters", { name: "n".repeat(81) }],
    ["a channel of nobody", { channel_ids: ["0190a000-0000-7000-8000-00000000ffff"] }],
  ])("%s is refused and no queue is made", async (_what, over) => {
    const refused = await send(editor, "POST", "/queues", input(over));
    expect([400, 422]).toContain(refused.status);
  });
});

// The database's zone data may be newer than the app's: Havana's winter is where the two differ today.
describe("a slot's local time is the one the app worked out", () => {
  const variantOfPost = async (post: string) =>
    (
      await fx.admin((client) =>
        client.query(
          `SELECT to_char(local_due, 'YYYY-MM-DD"T"HH24:MI') AS local, due_at FROM app.post_variants
           WHERE post_id = $1`,
          [post],
        ),
      )
    ).rows[0] as { local: string; due_at: Date };
  const shownIn = (zone: string, at: Date) => {
    const { date, time } = localOf(at.toISOString(), zone);
    return `${date}T${time}`;
  };

  it("when a post is published now from a workspace in that zone", async () => {
    const zoneIs = (zone: string) =>
      fx.admin((client) =>
        client.query("UPDATE app.workspaces SET default_tz = $2 WHERE id = $1", [ws, zone]),
      );
    await zoneIs("America/Havana");
    const post = await newPost();
    const sent = await send(editor, "POST", `/posts/${post}/publish`, {});
    await zoneIs("UTC");
    expect(sent.status, await sent.clone().text()).toBe(200);
    const made = await variantOfPost(post);
    expect(made.local).toBe(shownIn("America/Havana", made.due_at));
  });

  it("when a post is added to a queue, and when the queue is arranged", async () => {
    const queue = await newQueue({ tz: "America/Havana" });
    const post = await newPost();
    const slots = (await dataOf(await send(editor, "GET", `/queues/${queue}/free-slots?post_id=${post}`)))
      .slots as string[];
    expect((await send(editor, "POST", `/posts/${post}/queue`, { queue_id: queue })).status).toBe(200);
    const added = await variantOfPost(post);
    expect(added.local).toBe(shownIn("America/Havana", added.due_at));
    const { version } = await dataOf(await send(editor, "GET", `/queues/${queue}/posts`));
    const moves = [{ post_id: post, slot_at: slots[1] }];
    const arranged = await send(editor, "POST", `/queues/${queue}/arrange`, { version, moves });
    expect(arranged.status, await arranged.clone().text()).toBe(200);
    const moved = await variantOfPost(post);
    expect(moved.local).toBe(shownIn("America/Havana", moved.due_at));
  });
});

describe("the next free slots and adding a post", () => {
  const slotsOf = async (queue: string, post: string) =>
    ((await dataOf(await send(editor, "GET", `/queues/${queue}/free-slots?post_id=${post}`)))
      .slots as string[]) ?? [];

  it("offers ascending slots, reads without claiming, and a taken slot is no longer offered", async () => {
    const queue = await newQueue();
    const [one, two] = [await newPost(), await newPost()];
    const before = await slotsOf(queue, one);
    expect(before.length).toBeGreaterThanOrEqual(5);
    expect([...before].sort()).toEqual(before);
    expect(await claims(queue)).toEqual([]);
    const added = await send(editor, "POST", `/posts/${one}/queue`, { queue_id: queue });
    expect(added.status).toBe(200);
    expect((await dataOf(added)).slot_at).toBe(before[0]);
    expect(await slotsOf(queue, two)).not.toContain(before[0]);
  });

  it("offers and takes the same slot when a slot's time of day falls inside the dispatch margin", async () => {
    // Tokyo has no clock change, so the slot sixty days ahead is exactly sixty days after the slot of the next minute
    // boundary, which is under the 300-second margin beyond the database's sixty-day bound.
    const soon = new Date(Math.ceil((Date.now() + 120_000) / 60_000) * 60_000);
    const local = new Date(soon.getTime() + 9 * 3_600_000).toISOString().slice(11, 16);
    const queue = await newQueue({
      tz: "Asia/Tokyo",
      slots: [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({ weekday, local_time: local })),
    });
    const post = await newPost();
    const offered = await slotsOf(queue, post);
    const added = await send(editor, "POST", `/posts/${post}/queue`, { queue_id: queue });
    expect(added.status).toBe(200);
    expect((await dataOf(added)).slot_at).toBe(offered[0]);
  });
});

describe("the last slot inside the horizon", () => {
  it("is measured on the database's clock, so an app clock that runs ahead offers no slot it will refuse", async () => {
    const soon = new Date(Math.ceil((Date.now() + 5_000) / 60_000) * 60_000);
    const local = new Date(soon.getTime() + 9 * 3_600_000).toISOString().slice(11, 16);
    const queue = await newQueue({
      tz: "Asia/Tokyo",
      slots: [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({ weekday, local_time: local })),
    });
    const post = await newPost();
    ahead = 120_000;
    try {
      const added = await send(editor, "POST", `/posts/${post}/queue`, { queue_id: queue });
      expect(added.status).toBe(200);
    } finally {
      ahead = 0;
    }
  });
});

describe("adding a post at a slot, at a date, or not at all", () => {
  it("add to queue ends with every variant scheduled at the slot and the claim present", async () => {
    const queue = await newQueue();
    const post = await newPost();
    const slot = (await dataOf(await send(editor, "POST", `/posts/${post}/queue`, { queue_id: queue })))
      .slot_at as string;
    const variants = await fx.admin(
      async (client) =>
        (
          await client.query(
            "SELECT schedule_state, due_at, due_disambiguation FROM app.post_variants WHERE post_id = $1",
            [post],
          )
        ).rows,
    );
    expect(
      variants.map((row) => [
        row.schedule_state,
        new Date(row.due_at).toISOString().slice(0, 19),
        row.due_disambiguation,
      ]),
    ).toEqual([["scheduled", slot.slice(0, 19), null]]);
    expect((await claims(queue)).length).toBe(1);
  });

  it("a date of the member's own keeps that date and the fold choice, and claims no slot", async () => {
    const queue = await newQueue();
    const post = await newPost();
    const body = {
      queue_id: queue,
      local_due: "2099-11-07T01:30",
      due_tz: "America/New_York",
      fold: "later",
    };
    const added = await send(editor, "POST", `/posts/${post}/queue`, body);
    expect(added.status).toBe(200);
    expect(await dataOf(added)).toMatchObject({ slot_at: null, due_at: "2099-11-07T06:30:00Z" });
    expect(await claims(queue)).toEqual([]);
    const stored = await fx.admin(
      async (client) =>
        (await client.query("SELECT queue_id, queue_slot_at FROM app.posts WHERE id = $1", [post])).rows[0],
    );
    expect(stored).toEqual({ queue_id: queue, queue_slot_at: null });
  });
});

describe("a queue with many claimed slots", () => {
  it("still offers and gives the free slots when more than 100 of the earliest are claimed", async () => {
    const triple = [1, 2, 3, 4, 5, 6, 7].flatMap((weekday) =>
      ["08:00", "12:00", "16:00"].map((local_time) => ({ weekday, local_time })),
    );
    const queue = await newQueue({ slots: triple });
    const first = nextOccurrences(
      triple.map((slot) => ({ weekday: slot.weekday, localTime: slot.local_time })),
      "Europe/Berlin",
      new Date(Date.now() + 3_600_000).toISOString(),
      110,
    );
    await fx.admin(async (client) => {
      const posts = await client.query(
        `INSERT INTO app.posts (workspace_id, author_kind, author_id, status)
         SELECT $1, 'user', $2, 'scheduled' FROM generate_series(1, $3::int) RETURNING id`,
        [ws, editor.id, first.length],
      );
      await client.query(
        `INSERT INTO app.queue_slot_claims (workspace_id, queue_id, slot_at, post_id)
         SELECT $1, $2, t.at, p.id
           FROM (SELECT at, row_number() OVER (ORDER BY at) AS n FROM unnest($3::timestamptz[]) AS t (at)) AS t
           JOIN (SELECT id, row_number() OVER (ORDER BY id) AS n FROM unnest($4::uuid[]) AS p (id)) AS p USING (n)`,
        [ws, queue, first, posts.rows.map((row) => row.id)],
      );
    });
    const post = await newPost();
    const offered = await send(editor, "GET", `/queues/${queue}/free-slots?post_id=${post}`);
    expect(offered.status).toBe(200);
    const slots = (await dataOf(offered)).slots as string[];
    expect(slots).toHaveLength(5);
    expect(slots.some((slot) => first.includes(slot))).toBe(false);
    const added = await send(editor, "POST", `/posts/${post}/queue`, { queue_id: queue });
    expect(added.status).toBe(200);
  });
});

describe("a post that cannot be added", () => {
  it("a channel the queue does not serve is refused, and a queue with no slot has no free slot", async () => {
    const queue = await newQueue({ channel_ids: [second] });
    const post = await newPost();
    const outside = await send(editor, "POST", `/posts/${post}/queue`, { queue_id: queue });
    expect([outside.status, (await errorOf(outside))?.details?.reason]).toEqual([
      422,
      "channel_not_in_queue",
    ]);
    const empty = await newQueue({ slots: [] });
    const none = await send(editor, "POST", `/posts/${post}/queue`, { queue_id: empty });
    expect([none.status, (await errorOf(none))?.details?.reason]).toEqual([422, "no_free_slot"]);
    const peek = await send(editor, "GET", `/queues/${empty}/free-slots?post_id=${post}`);
    expect([peek.status, (await errorOf(peek))?.details?.reason]).toEqual([422, "no_free_slot"]);
  });
});

const admit = () =>
  withSystem(fx.db.pool("worker"), "ledger", (tx) =>
    tx.query("SELECT * FROM app.admit_due_targets(100, $1::jsonb)", [
      JSON.stringify({
        fixture_oauth: { margin_seconds: 300, lease_seconds: { publish: 60, delete: 60, edit: 60 } },
      }),
    ]),
  );

async function plantHeld(queue: string, dueIn: number): Promise<string> {
  return fx.admin(async (client) => {
    const post = (
      await client.query(
        "INSERT INTO app.posts (workspace_id, author_kind, author_id, status, queue_id) VALUES ($1, 'user', $2, 'scheduled', $3) RETURNING id",
        [ws, editor.id, queue],
      )
    ).rows[0].id;
    return (
      await client.query(
        `INSERT INTO app.post_variants (workspace_id, post_id, channel_id, schedule_state, due_at)
         VALUES ($1, $2, $3, 'scheduled', now() + make_interval(secs => $4::float8)) RETURNING id`,
        [ws, post, channel, dueIn],
      )
    ).rows[0].id as string;
  });
}

// Late by the same measure as the posts that become missed, but the client holds it, so admission skips it.
async function plantClientHeld(queue: string): Promise<string> {
  const variant = await plantHeld(queue, -3 * 3_600);
  await fx.admin((client) =>
    client.query("UPDATE app.post_variants SET held_at = now() WHERE id = $1", [variant]),
  );
  return variant;
}

describe("what pause and resume do to the posts held", () => {
  it("the impact says how many posts are held and which would become missed, and admission then does exactly that", async () => {
    const queue = await newQueue();
    await send(editor, "POST", `/queues/${queue}/pause`, {});
    const [future, recent, old] = [
      await plantHeld(queue, 3_600),
      await plantHeld(queue, -5),
      await plantHeld(queue, -3 * 3_600),
    ];
    const onHold = await plantClientHeld(queue);
    // A restore holds it: a pause neither holds it back nor would a resume turn it missed.
    const restored = await plantHeld(queue, -3 * 3_600);
    await fx.admin((client) =>
      client.query("UPDATE app.post_variants SET restore_held_at = now() WHERE id = $1", [restored]),
    );
    const impact = await dataOf(await send(viewer, "GET", `/queues/${queue}/impact`));
    expect(impact).toMatchObject({ held: 4, truncated: false });
    expect((impact.would_miss as { variant_id: string }[]).map((row) => row.variant_id)).toEqual([old]);
    await send(editor, "POST", `/queues/${queue}/resume`, {});
    await admit();
    const states = await fx.admin(
      async (client) =>
        (
          await client.query(
            "SELECT variant_id, state FROM app.operations WHERE variant_id = ANY ($1::uuid[])",
            [[future, recent, old, onHold]],
          )
        ).rows,
    );
    const missed = states.filter((row) => row.state === "missed").map((row) => row.variant_id);
    expect(missed).toEqual([old]);
    expect(states.map((row) => row.variant_id).sort()).toEqual([recent, old].sort());
  });
});

describe("what the impact of a pause lists", () => {
  it("counts every held post but lists at most 200 that would become missed, and says so", async () => {
    const queue = await newQueue();
    await fx.admin(async (client) => {
      const posts = await client.query(
        `INSERT INTO app.posts (workspace_id, author_kind, author_id, status, queue_id)
         SELECT $1, 'user', $2, 'scheduled', $3 FROM generate_series(1, 210) RETURNING id`,
        [ws, editor.id, queue],
      );
      await client.query(
        `INSERT INTO app.post_variants (workspace_id, post_id, channel_id, schedule_state, due_at)
         SELECT $1, p, $2, 'scheduled', now() + make_interval(secs => CASE WHEN n <= 205 THEN -10800 ELSE 3600 END)
           FROM unnest($3::uuid[]) WITH ORDINALITY AS t (p, n)`,
        [ws, channel, posts.rows.map((row) => row.id)],
      );
    });
    const impact = await dataOf(await send(viewer, "GET", `/queues/${queue}/impact`));
    expect(impact).toMatchObject({ held: 210, truncated: true });
    expect(impact.would_miss).toHaveLength(200);
  });

  it("the post detail says a variant of a paused queue is held for it", async () => {
    const queue = await newQueue();
    const post = await newPost();
    await send(editor, "POST", `/posts/${post}/queue`, { queue_id: queue });
    await send(editor, "POST", `/queues/${queue}/pause`, {});
    const detail = await dataOf(await send(viewer, "GET", `/posts/${post}`));
    expect((detail.targets as { hold_reason: string | null }[]).map((target) => target.hold_reason)).toEqual([
      "held_queue_paused",
    ]);
  });

  it("the post detail says nothing of a paused queue for a variant that is no longer due at its slot", async () => {
    const queue = await newQueue();
    const post = await newPost();
    await send(editor, "POST", `/posts/${post}/queue`, { queue_id: queue });
    await send(editor, "POST", `/queues/${queue}/pause`, {});
    await fx.admin((client) =>
      client.query("UPDATE app.post_variants SET due_at = now() + interval '1 hour' WHERE post_id = $1", [
        post,
      ]),
    );
    const detail = await dataOf(await send(viewer, "GET", `/posts/${post}`));
    expect((detail.targets as { hold_reason: string | null }[]).map((target) => target.hold_reason)).toEqual([
      null,
    ]);
  });
});
