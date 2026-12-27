import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { Refusal } from "../../src/errors/refusal.js";
import type { StreamEvent, Subscription } from "../../src/realtime/hub.js";
import { emitEvent, emitEvents, plantMany, plantTarget } from "../support/calendar-plant.js";
import { openStream, type Stream } from "../support/sse.js";
import {
  addWorkspaceMember,
  seedChannel,
  seedOrganization,
  seedWorkspace,
  signedUser,
} from "../support/tenancy.js";
import { type Fixture, startFixture } from "./auth/harness.js";

// The limits and the life of the live-update stream: the hour it lives, the caps of the hub, the stalled consumer that is
// cut off alone, the database error that closes only the stream it hit, the connection that listens for wake-ups and the
// stop that ends every stream. The safety read is a minute here, so an event that arrives was woken by a notification.
let fx: Fixture;
let ws: string;
let channel: string;
let owner = "";
let viewer = { id: "", cookie: "" };
let skew = 0;
const open: Stream[] = [];
const path = () => `/api/v1/workspaces/${ws}/events`;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
// Where the reader starts is of no matter to the caps.
const ANY = 1n;
// A stream that starts now, as the route opens one.
const joined = async () => {
  const from = await fx.admin(async (client) =>
    BigInt((await client.query("SELECT pg_snapshot_xmin(pg_current_snapshot())::text AS h")).rows[0].h),
  );
  return hub().subscribe(ws, randomUUID(), from);
};
const hub = () => {
  if (!fx.hub) throw new Error("the fixture has no hub");
  return fx.hub;
};
const connect = async (): Promise<Stream> => {
  const stream = await openStream(fx, path(), { cookie: viewer.cookie });
  open.push(stream);
  return stream;
};
async function until(done: () => boolean | Promise<boolean>, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await done()) return true;
    await sleep(25);
  }
  return done();
}
const listeners = (): Promise<number[]> =>
  fx.admin(async (client) =>
    (
      await client.query(
        "SELECT pid FROM pg_stat_activity WHERE datname = $1 AND query LIKE 'LISTEN shoutory_events%'",
        [fx.db.name],
      )
    ).rows.map((row) => Number(row.pid)),
  );
beforeAll(async () => {
  fx = await startFixture({
    now: () => Date.now() + skew,
    events: { tickMs: 150, safetyReadMs: 60_000, lagLogMs: 200, writeTimeoutMs: 400 },
  });
  const founder = await signedUser(fx, "bounds-org");
  owner = founder.id;
  ws = await seedWorkspace(fx, await seedOrganization(fx, founder.id));
  viewer = await signedUser(fx, "bounds-viewer");
  await addWorkspaceMember(fx, ws, viewer.id, "viewer");
  channel = await seedChannel(fx, ws, "connected", "bounds-c1", "fixture_oauth");
  expect(await until(async () => (await listeners()).length === 1, 5_000)).toBe(true);
});
afterAll(() => fx.close());
afterEach(async () => {
  skew = 0;
  for (const stream of open.splice(0)) stream.close();
  await until(() => hub().streams() === 0, 3_000);
});

describe("the hour a stream lives", () => {
  it("ends with a retry: line once the hour has passed, so the client connects and signs in again", async () => {
    const stream = await connect();
    expect(stream.status).toBe(200);
    skew = 3_600_500;
    expect(await stream.waitFor((frame) => frame.retry !== undefined, 3_000)).toBe(true);
    expect(stream.frames().find((frame) => frame.retry !== undefined)?.retry).toBe("3000");
    expect(await stream.ended(3_000)).toBe(true);
  });
});

describe("the caps of the hub", () => {
  it("refuses the stream after the 1000th of the process with too_many_requests and Retry-After, and a release frees a slot", () => {
    const held: Subscription[] = [];
    try {
      for (let at = 0; at < 200; at += 1) {
        const person = randomUUID();
        for (let seat = 0; seat < 5; seat += 1) held.push(hub().subscribe(ws, person, ANY));
      }
      expect(hub().streams()).toBe(1000);
      let refusal: unknown;
      try {
        hub().subscribe(ws, randomUUID(), ANY);
      } catch (error) {
        refusal = error;
      }
      expect(refusal).toBeInstanceOf(Refusal);
      expect((refusal as Refusal).code).toBe("too_many_requests");
      expect((refusal as Refusal).retryAfterSeconds).toBeGreaterThan(0);
      held.pop()?.release();
      expect(() => hub().subscribe(ws, randomUUID(), ANY).release()).not.toThrow();
    } finally {
      for (const one of held) one.release();
    }
    expect(hub().streams()).toBe(0);
  });

  it("refuses the 11th stream of one person across two workspaces and a release frees a slot", () => {
    const held: Subscription[] = [];
    const person = randomUUID();
    try {
      for (let seat = 0; seat < 5; seat += 1) held.push(hub().subscribe(randomUUID(), person, ANY));
      for (let seat = 0; seat < 5; seat += 1) held.push(hub().subscribe(randomUUID(), person, ANY));
      let refusal: unknown;
      try {
        held.push(hub().subscribe(randomUUID(), person, ANY));
      } catch (error) {
        refusal = error;
      }
      expect(refusal).toBeInstanceOf(Refusal);
      expect((refusal as Refusal).code).toBe("too_many_requests");
      expect((refusal as Refusal).retryAfterSeconds).toBeGreaterThan(0);
      held.pop()?.release();
      expect(() => hub().subscribe(randomUUID(), person, ANY).release()).not.toThrow();
    } finally {
      for (const one of held) one.release();
    }
    expect(hub().streams()).toBe(0);
  });
});

const variantsOf = async (operations: string[]) =>
  new Set(
    (
      await fx.admin((client) =>
        client.query("SELECT variant_id FROM app.operations WHERE id = ANY($1::uuid[])", [operations]),
      )
    ).rows.map((row) => row.variant_id as string),
  );

// Reads a subscription until `count` events have arrived or it is dropped.
const readEvents = async (subscription: Subscription, count: number) => {
  const got: StreamEvent[] = [];
  while (got.length < count) {
    const next = await subscription.next(2_000);
    got.push(...next.events);
    if (next.dropped) break;
  }
  return got;
};

describe("a stream that falls behind", () => {
  it("reaches two reading streams whole when one statement writes 300 events of 300 variants", async () => {
    const operations = await plantMany(fx, ws, channel, owner, 300);
    const [one, two] = [await joined(), await joined()];
    const reading = Promise.all([readEvents(one, 300), readEvents(two, 300)]);
    await emitEvents(fx, ws, operations);
    const [first, second] = await reading;
    expect([first.length, second.length]).toEqual([300, 300]);
    expect((await one.next(0)).dropped || (await two.next(0)).dropped).toBe(false);
    one.release();
    two.release();
  });

  it("keeps one event for a variant however often it changes, so it is not cut off for that", async () => {
    const stalled = await joined();
    const { op } = await plantTarget(fx, ws, channel, owner);
    const from = fx.logged.length;
    await emitEvents(
      fx,
      ws,
      Array.from({ length: 600 }, () => op),
    );
    // The reader logs how many events it has handed out each interval: all 600 are out when that sum reaches 600.
    const handedOut = () =>
      fx.logged
        .slice(from)
        .filter((line) => line.includes("event_stream_lag"))
        .reduce((sum, line) => sum + (JSON.parse(line) as { events: number }).events, 0);
    expect(await until(() => handedOut() >= 600, 25_000)).toBe(true);
    const queued = await stalled.next(0);
    expect([queued.events.length, queued.dropped]).toEqual([1, false]);
    stalled.release();
  }, 40_000);

  it("is cut off at its 513th queued variant while a stream that keeps reading receives all of them", async () => {
    const stalled = await joined();
    const healthy = await joined();
    const operations = await plantMany(fx, ws, channel, owner, 600);
    const reading = readEvents(healthy, 600);
    for (let from = 0; from < 600; from += 100) {
      await emitEvents(fx, ws, operations.slice(from, from + 100));
      await sleep(150);
    }
    const got = await reading;
    const variants = await variantsOf(operations);
    const ofMine = got.flatMap((event) =>
      event.type === "state" && variants.has(event.variantId) ? [event] : [],
    );
    expect(new Set(ofMine.map((event) => event.variantId)).size).toBe(600);
    expect((await stalled.next(0)).dropped).toBe(true);
    expect((await healthy.next(0)).dropped).toBe(false);
    expect(hub().streams()).toBe(1);
    healthy.release();
  }, 40_000);
});

describe("the log line of the lag", () => {
  it("carries the lag and the number of open streams, and no id, state or content", async () => {
    await connect();
    const from = fx.logged.length;
    const planted = await plantTarget(fx, ws, channel, owner);
    await emitEvent(fx, ws, planted);
    const lagLines = () =>
      fx.logged
        .slice(from)
        .filter((line) => line.includes("event_stream_lag"))
        .map((line) => JSON.parse(line));
    expect(await until(() => lagLines().some((line) => line.events >= 1), 3_000)).toBe(true);
    const line = lagLines().find((one) => one.events >= 1);
    expect(line.streams).toBe(1);
    expect(line.lag_ms_max).toBeGreaterThanOrEqual(0);
    const text = JSON.stringify(line);
    for (const hidden of [planted.post, planted.variant, planted.op, "published", "operation"])
      expect(text).not.toContain(hidden);
  });
});

describe("the connection that listens for wake-ups", () => {
  it("is made again after it is lost, and an event after that reaches a stream without the safety read", async () => {
    const stream = await connect();
    const [before] = await listeners();
    await fx.admin((client) => client.query("SELECT pg_terminate_backend($1)", [before]));
    expect(await until(async () => (await listeners()).some((pid) => pid !== before), 8_000)).toBe(true);
    const planted = await plantTarget(fx, ws, channel, owner);
    await emitEvent(fx, ws, planted);
    expect(await stream.waitFor((frame) => (frame.data ?? "").includes(planted.post), 3_000)).toBe(true);
  });
});

describe("a database error on a tick", () => {
  it("closes that stream, tells the client only that it failed, logs it, and the process goes on", async () => {
    const stream = await connect();
    expect(stream.status).toBe(200);
    // A missing function is an error of the database, not an answer of the definer, so it is not a denial.
    const rename = (from: string, to: string) =>
      fx.admin((client) => client.query(`ALTER FUNCTION app.${from}(uuid) RENAME TO ${to}`));
    await rename("resolve_workspace_access_one", "resolve_workspace_access_one_away");
    try {
      expect(await stream.ended(3_000)).toBe(true);
    } finally {
      await rename("resolve_workspace_access_one_away", "resolve_workspace_access_one");
    }
    const failed = stream.frames().find((frame) => frame.event === "error");
    expect(JSON.parse(failed?.data ?? "{}")).toEqual({ code: "stream_failed" });
    expect(stream.text()).not.toMatch(/permission|resolve_workspace_access/i);
    expect(fx.logged.some((line) => line.includes("event_stream_failed"))).toBe(true);
    expect((await connect()).status).toBe(200);
  });
});

describe("a client that stops reading", () => {
  it("frees its slot once a write has waited for it longer than the write timeout", async () => {
    const before = hub().streams();
    const silent = await fx.request(path(), { headers: { cookie: viewer.cookie } });
    expect(silent.status).toBe(200);
    expect(hub().streams()).toBe(before + 1);
    expect(await until(() => hub().streams() === before, 5_000)).toBe(true);
  });
});

// When the stream opened and when its first heartbeat, the sign of its first look, arrived.
const firstLook = async (cookie: string) => {
  const stream = await openStream(fx, path(), { cookie });
  const opened = Date.now();
  open.push(stream);
  expect(await stream.waitFor((frame) => frame.comment !== undefined, 4_000)).toBe(true);
  return { opened, looked: Date.now() };
};

describe("streams opened together", () => {
  // Long enough to tell the first looks apart; the file's other rows keep their short tick.
  const TICK = 2_000;

  it("take their first look at different moments of the first tick, and none later than it", async () => {
    const second = await signedUser(fx, "bounds-second");
    await addWorkspaceMember(fx, ws, second.id, "viewer");
    const short = hub().tickMs;
    Object.assign(hub(), { tickMs: TICK });
    try {
      const cookies = [viewer.cookie, second.cookie].flatMap((cookie) => Array<string>(5).fill(cookie));
      const looks = await Promise.all(cookies.map(firstLook));
      const waits = looks.map((one) => one.looked - one.opened);
      expect(Math.max(...waits) - Math.min(...waits)).toBeGreaterThanOrEqual(300);
      expect(Math.max(...waits)).toBeLessThan(TICK + 500);
    } finally {
      Object.assign(hub(), { tickMs: short });
    }
  }, 15_000);
});

describe("a stop of the process", () => {
  it("ends every open stream, refuses a new one with 503, and closes cleanly twice", async () => {
    const streams = [await connect(), await connect()];
    expect(streams.map((stream) => stream.status)).toEqual([200, 200]);
    await hub().close();
    expect(await Promise.all(streams.map((stream) => stream.ended(2_000)))).toEqual([true, true]);
    expect((await connect()).status).toBe(503);
  });
});
