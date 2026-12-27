import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { plantTarget } from "../support/calendar-plant.js";
import {
  addWorkspaceMember,
  seedChannel,
  seedOrganization,
  seedWorkspace,
  signedUser,
} from "../support/tenancy.js";
import { type Fixture, startFixture } from "./auth/harness.js";

// The two post lists of the workspace home: who reads them, and which targets each one holds, in which order.
type User = { id: string; cookie: string };
type Row = {
  post_id: string;
  channel_id: string;
  channel_name: string;
  state: string;
  excerpt: string;
  unscheduled_change?: boolean;
  at: string;
  zone: string;
  hold_reason: string | null;
};
type Space = { ws: string; channel: string; owner: User };
let fx: Fixture;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

beforeAll(async () => {
  fx = await startFixture();
}, 60_000);
afterAll(() => fx.close());

async function space(label: string): Promise<Space> {
  const owner = await signedUser(fx, `today-${label}`);
  const ws = await seedWorkspace(fx, await seedOrganization(fx, owner.id));
  await addWorkspaceMember(fx, ws, owner.id, "owner");
  const channel = await seedChannel(fx, ws, "connected", `today-${label}-channel`, "fixture_oauth");
  return { ws, channel, owner };
}

interface Target {
  dueInMs: number;
  text: string;
  scheduleState?: string;
  opState?: string;
  effect?: string;
  publishedAgoMs?: number;
}

async function plant(at: Space, target: Target) {
  const planted = await plantTarget(fx, at.ws, at.channel, at.owner.id, {
    opState: "pending",
    effect: "none",
    ...target,
  });
  await fx.admin((client) =>
    client.query(
      `UPDATE app.post_variants SET text = $2,
         published_at = CASE WHEN $3::bigint IS NULL THEN NULL ELSE now() - ($3 || ' milliseconds')::interval END
       WHERE id = $1`,
      [planted.variant, target.text, target.publishedAgoMs ?? null],
    ),
  );
  return planted;
}

const ask = (cookie: string | undefined, ws: string, list: string) =>
  fx.request(`/api/v1/workspaces/${ws}/today/posts?list=${list}`, {
    headers: cookie === undefined ? {} : { cookie },
  });
async function read(at: Space, list: "next" | "recent"): Promise<Row[]> {
  const answer = await ask(at.owner.cookie, at.ws, list);
  expect(answer.status).toBe(200);
  return ((await answer.json()) as { data: { items: Row[] } }).data.items;
}

describe("who reads the post lists of the home", () => {
  let mine: Space;
  let theirs: Space;
  const users: Record<string, User | undefined> = {};

  beforeAll(async () => {
    mine = await space("mine");
    theirs = await space("theirs");
    for (const role of ["editor", "viewer"]) {
      const who = await signedUser(fx, `today-${role}`);
      await addWorkspaceMember(fx, mine.ws, who.id, role);
      users[role] = who;
    }
    users.owner = mine.owner;
    users.outsider = theirs.owner;
    for (const at of [mine, theirs]) {
      const text = at === mine ? "my words" : "their words";
      await plant(at, { dueInMs: DAY, text });
      await plant(at, {
        dueInMs: -DAY,
        text,
        scheduleState: "settled",
        opState: "published",
        effect: "confirmed",
        publishedAgoMs: DAY,
      });
    }
  }, 60_000);

  it.each(["next", "recent"] as const)("%s holds the workspace's rows and only them", async (list) => {
    for (const role of ["owner", "editor", "viewer"]) {
      const answer = await ask(users[role]?.cookie, mine.ws, list);
      expect([role, answer.status]).toEqual([role, 200]);
      const text = await answer.text();
      expect(text).toContain("my words");
      expect(text).toContain("today-mine-channel");
      expect(text).not.toContain("their words");
      expect(text).not.toContain("today-theirs-channel");
    }
  });

  it.each([
    ["a member of another workspace", "outsider", "next", 404],
    ["a member of another workspace", "outsider", "recent", 404],
    ["nobody signed in", "nobody", "next", 401],
    ["a list that does not exist", "owner", "everything", 400],
  ])("%s asking for %s gets %s", async (_who, name, list, status) => {
    const answer = await ask(users[name]?.cookie, mine.ws, list);
    expect(answer.status).toBe(status);
    expect(await answer.text()).not.toContain("my words");
  });
});

describe("a thread with only its first part out", () => {
  it("is never listed as published in Recent while a part is still to go", async () => {
    const at = await space("thread");
    const planted = await plant(at, {
      dueInMs: -HOUR,
      text: "first of two",
      scheduleState: "in_progress",
      opState: "published",
      effect: "confirmed",
      publishedAgoMs: HOUR,
    });
    await fx.admin(async (client) => {
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      await client.query(
        `INSERT INTO app.operations (workspace_id, variant_id, channel_id, provider_id, queue, kind, part_index, state,
           effect, fencing_token, last_actor, due_at, next_attempt_at, lateness_deadline, idempotency_marker,
           requested_by, lease_seconds)
         SELECT workspace_id, variant_id, channel_id, provider_id, queue, kind, 1, 'pending', 'none', 1, 'S', due_at,
           now(), now() + interval '2 hours', idempotency_marker || '-2', requested_by, lease_seconds
         FROM app.operations WHERE variant_id = $1 AND part_index = 0`,
        [planted.variant],
      );
      await client.query("COMMIT");
    });
    const states = (await read(at, "recent")).map((row) => row.state);
    expect(states).toEqual(["in_progress"]);
  });
});

describe("what each list holds", () => {
  it("next gives the five soonest scheduled targets due after now, however far the fifth is", async () => {
    const at = await space("next");
    for (const days of [3, 1, 80, 2, 70, 4]) await plant(at, { dueInMs: days * DAY, text: `day ${days}` });
    await plant(at, { dueInMs: -HOUR, text: "past due" });
    await plant(at, {
      dueInMs: HOUR,
      text: "not scheduled",
      scheduleState: "approved",
      opState: "cancelled",
    });
    const rows = await read(at, "next");
    expect(rows.map((one) => one.excerpt)).toEqual(["day 1", "day 2", "day 3", "day 4", "day 70"]);
    expect(rows.every((one) => one.state === "scheduled" && one.zone === "UTC")).toBe(true);
  });
});

describe("what the recent list holds", () => {
  it("recent gives the five newest published, failed and missed targets and no other state", async () => {
    const at = await space("recent");
    const done = (text: string, opState: string, effect: string, dueHours: number) =>
      plant(at, { dueInMs: -dueHours * HOUR, text, scheduleState: "settled", opState, effect });
    // Planted out of order; "published late" was due long ago, so only its publish time can put it first.
    const published = (text: string, agoHours: number, dueHours = agoHours) =>
      plant(at, {
        dueInMs: -dueHours * HOUR,
        text,
        scheduleState: "settled",
        opState: "published",
        effect: "confirmed",
        publishedAgoMs: agoHours * HOUR,
      });
    await published("published four", 4);
    await published("published late", 1, 100);
    await published("published six", 6);
    await published("published five", 5);
    await done("failed two", "failed", "none", 2);
    await done("missed three", "missed", "none", 3);
    for (const [state, effect] of [
      ["cancelled", "none"],
      ["needs_human", "possible"],
      ["unverified", "possible"],
      ["unknown_external_state", "possible"],
    ] as const)
      await done(`still ${state}`, state, effect, 0.5);
    await plant(at, { dueInMs: DAY, text: "scheduled" });
    const rows = await read(at, "recent");
    expect(rows.map((one) => [one.excerpt, one.state])).toEqual([
      ["published late", "published"],
      ["failed two", "failed"],
      ["missed three", "missed"],
      ["published four", "published"],
      ["published five", "published"],
    ]);
    const hoursAgo = rows.map((one) => Math.round((Date.now() - Date.parse(one.at)) / HOUR));
    expect(hoursAgo).toEqual([1, 2, 3, 4, 5]);
  });
});

describe("why a scheduled row will not go out", () => {
  it("gives a target of a paused queue with its reason, and no reason to the others", async () => {
    const at = await space("held");
    const held = await plant(at, { dueInMs: HOUR, text: "held" });
    await plant(at, { dueInMs: DAY, text: "free" });
    await fx.admin((client) =>
      client.query(
        `WITH made AS (INSERT INTO app.queues (workspace_id, name, tz, paused_at)
           VALUES ($1, 'paused-queue', 'UTC', now()) RETURNING id)
         UPDATE app.posts SET queue_id = made.id, queue_slot_at = (SELECT v.due_at FROM app.post_variants AS v
           WHERE v.post_id = app.posts.id) FROM made WHERE app.posts.id = $2`,
        [at.ws, held.post],
      ),
    );
    const rows = await read(at, "next");
    expect(rows.map((one) => [one.excerpt, one.hold_reason])).toEqual([
      ["held", "held_queue_paused"],
      ["free", null],
    ]);
  });

  it("gives a post a client holds with that reason", async () => {
    const at = await space("client-held");
    const held = await plant(at, { dueInMs: HOUR, text: "held" });
    await fx.admin((client) =>
      client.query("UPDATE app.post_variants SET held_at = now() WHERE id = $1", [held.variant]),
    );
    expect((await read(at, "next")).map((one) => one.hold_reason)).toEqual(["held_client"]);
  });
});

describe("a row whose post changed after it was scheduled", () => {
  it("shows the text that goes out and says a newer one is not scheduled", async () => {
    const at = await space("edited");
    const planted = await plant(at, { dueInMs: DAY, text: "scheduled words" });
    await fx.admin(async (client) => {
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      const version = async (no: number, text: string) => {
        const snapshot = { version: 1, draft: { variants: [{ channel_id: at.channel, text }] } };
        const made = await client.query(
          `INSERT INTO app.post_versions (workspace_id, post_id, version_no, kind, snapshot, snapshot_hash, created_by)
           VALUES ($1, $2, $3, 'save', $4::jsonb, decode(repeat('ab', 32), 'hex'), $5) RETURNING id`,
          [at.ws, planted.post, no, JSON.stringify(snapshot), at.owner.id],
        );
        return made.rows[0].id as string;
      };
      await client.query("UPDATE app.post_variants SET frozen_version_id = $2 WHERE id = $1", [
        planted.variant,
        await version(1, "scheduled words"),
      ]);
      await client.query("UPDATE app.posts SET current_version_id = $2 WHERE id = $1", [
        planted.post,
        await version(2, "newer words"),
      ]);
      await client.query("COMMIT");
    });
    const [row] = await read(at, "next");
    expect([row?.excerpt, row?.unscheduled_change]).toEqual(["scheduled words", true]);
  });
});

describe("what a row holds", () => {
  it("gives a post on two channels two rows, each with its own channel's first 140 characters", async () => {
    const at = await space("two");
    const long = "a".repeat(150);
    const planted = await plant(at, { dueInMs: DAY, text: long });
    const second = await seedChannel(fx, at.ws, "connected", "today-two-second", "fixture_oauth");
    await fx.admin((client) =>
      client.query(
        `INSERT INTO app.post_variants (workspace_id, post_id, channel_id, text, schedule_state, due_at, local_due, due_tz)
         VALUES ($1, $2, $3, 'second words', 'scheduled', now() + interval '2 days', now(), 'Africa/Cairo')`,
        [at.ws, planted.post, second],
      ),
    );
    const rows = await read(at, "next");
    expect(rows.map((one) => [one.post_id, one.channel_id, one.channel_name, one.excerpt, one.zone])).toEqual(
      [
        [planted.post, at.channel, "today-two-channel", "a".repeat(140), "UTC"],
        [planted.post, second, "today-two-second", "second words", "Africa/Cairo"],
      ],
    );
  });
});
