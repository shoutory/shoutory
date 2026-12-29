import { randomUUID } from "node:crypto";
import { SealedSecret } from "@shoutory/core/crypto";
import { pepperDigest } from "@shoutory/core/crypto/digest";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { emitEvent, emitEvents, plantMany, plantTarget } from "../support/calendar-plant.js";
import { openStream, type Stream } from "../support/sse.js";
import {
  addWorkspaceMember,
  seedChannel,
  seedOrganization,
  seedWorkspace,
  signedUser,
} from "../support/tenancy.js";
import { type Fixture, PEPPER, startFixture } from "./auth/harness.js";

// The live-update stream of a workspace: only that workspace's events, only for a member, closed within a tick when the
// member or the session goes, nothing written once access has ended, a cursor that cannot be trusted answered with a
// reset and never a replay from zero, and a bound on streams per person.

// What a stream asks about its caller while it runs goes through here; sign-in and routes are left as they are.
type Check = (actual: () => Promise<unknown>) => Promise<unknown>;
const streamChecks = vi.hoisted(() => ({ watch: undefined as Check | undefined }));
vi.mock("../../src/auth/session-check.js", async (original) => {
  const actual = await original<typeof import("../../src/auth/session-check.js")>();
  return {
    ...actual,
    readSession: (...args: Parameters<typeof actual.readSession>) => {
      const run = () => actual.readSession(...args);
      const fromStream = args[1].get("x-shoutory-session-peek") === "1";
      return fromStream && streamChecks.watch ? streamChecks.watch(run) : run();
    },
  };
});
type User = { id: string; cookie: string };
let fx: Fixture;
let ws: string;
let other: string;
let channel: string;
let otherChannel: string;
const users: Record<string, User> = {};
const user = (name: string): User => {
  const found = users[name];
  if (!found) throw new Error(`no user ${name}`);
  return found;
};
const open: Stream[] = [];
const events = (workspace = ws) => `/api/v1/workspaces/${workspace}/events`;
const connect = async (who: User, headers: Record<string, string> = {}, workspace = ws): Promise<Stream> => {
  const stream = await openStream(fx, events(workspace), { cookie: who.cookie, ...headers });
  open.push(stream);
  return stream;
};
const stateChanged = (post: string) => (frame: { event?: string | undefined; data?: string | undefined }) =>
  frame.event === "post.state_changed" && (frame.data ?? "").includes(post);

beforeAll(async () => {
  fx = await startFixture({ events: { tickMs: 150, safetyReadMs: 150 } });
  const founder = await signedUser(fx, "events-org");
  ws = await seedWorkspace(fx, await seedOrganization(fx, founder.id));
  for (const seat of ["owner", "viewer", "editor", "leaver"] as const) {
    users[seat] = await signedUser(fx, `events-${seat}`);
    await addWorkspaceMember(fx, ws, user(seat).id, seat === "leaver" ? "viewer" : seat);
  }
  users.foreign = await signedUser(fx, "events-foreign");
  other = await seedWorkspace(fx, await seedOrganization(fx, user("foreign").id));
  await addWorkspaceMember(fx, other, user("foreign").id, "owner");
  channel = await seedChannel(fx, ws, "connected", "events-c1", "fixture_oauth");
  otherChannel = await seedChannel(fx, other, "connected", "events-c2", "fixture_oauth");
});
afterAll(() => fx.close());
afterEach(() => {
  for (const stream of open.splice(0)) stream.close();
});

describe("who may open the stream", () => {
  it("a member of another workspace and a caller with no session are refused with a plain answer, not a stream", async () => {
    const foreign = await connect(user("foreign"));
    const nobody = await openStream(fx, events());
    open.push(nobody);
    expect([foreign.status, foreign.headers.get("content-type")?.includes("event-stream")]).toEqual([
      404,
      false,
    ]);
    expect([nobody.status, nobody.headers.get("content-type")?.includes("event-stream")]).toEqual([
      401,
      false,
    ]);
  });
});

describe("the stream of one workspace", () => {
  it("never carries an event of another workspace", async () => {
    const stream = await connect(user("viewer"));
    const [mine, theirs] = [
      await plantTarget(fx, ws, channel, user("owner").id),
      await plantTarget(fx, other, otherChannel, user("foreign").id),
    ];
    await emitEvent(fx, other, theirs);
    await emitEvent(fx, ws, mine);
    expect(await stream.waitFor(stateChanged(mine.post), 3_000)).toBe(true);
    // A later event of this workspace: anything of theirs queued for this stream would be written by then.
    const later = await plantTarget(fx, ws, channel, user("owner").id);
    await emitEvent(fx, ws, later);
    expect(await stream.waitFor(stateChanged(later.post), 3_000)).toBe(true);
    expect(stream.text()).not.toContain(theirs.post);
    expect(stream.text()).not.toContain(theirs.variant);
  });
});

describe("a stream that is no longer allowed", () => {
  it("closes within a tick when the member is removed, and the same person is then refused", async () => {
    const stream = await connect(user("leaver"));
    expect(stream.status).toBe(200);
    await fx.admin((client) =>
      client.query("DELETE FROM app.workspace_members WHERE workspace_id = $1 AND user_id = $2", [
        ws,
        user("leaver").id,
      ]),
    );
    expect(await stream.ended(3_000)).toBe(true);
    expect((await connect(user("leaver"))).status).toBe(404);
  });

  it("takes one token of the person's signed-in bucket when it opens, and none when it looks again", async () => {
    const reader = await signedUser(fx, "events-reader");
    await addWorkspaceMember(fx, ws, reader.id, "viewer");
    const stream = await connect(reader);
    expect(stream.status).toBe(200);
    const looks = () => stream.text().split(": heartbeat").length - 1;
    await expect.poll(looks, { timeout: 5_000 }).toBeGreaterThanOrEqual(3);
    const spent = await fx.admin((client) =>
      client.query("SELECT tokens FROM app.rate_buckets WHERE scope = 'session_user' AND key = $1", [
        pepperDigest(new SealedSecret(PEPPER), "session_user", reader.id),
      ]),
    );
    expect(spent.rows.map((row) => row.tokens)).toEqual([1199]);
  });

  it("closes within a tick when the session is revoked", async () => {
    const stranger = await signedUser(fx, "events-revoked");
    await addWorkspaceMember(fx, ws, stranger.id, "viewer");
    const stream = await connect(stranger);
    expect(stream.status).toBe(200);
    await fx.admin((client) => client.query("DELETE FROM auth.session WHERE user_id = $1", [stranger.id]));
    expect(await stream.ended(3_000)).toBe(true);
  });
});

describe("a cursor that cannot be trusted", () => {
  const BAD: [string, string][] = [
    ["not a cursor", "garbage"],
    ["an empty id after the colon", "1:"],
    ["no xid before the colon", `:${randomUUID()}`],
    ["a letter in the xid", `1a:${randomUUID()}`],
    ["an xid too long to be one", `${"9".repeat(30)}:${randomUUID()}`],
    ["an id that is not a uuid", "1:not-a-uuid"],
    ["an xid above the visibility horizon", `${"9".repeat(18)}:${randomUUID()}`],
    ["an xid older than the oldest row the outbox holds", `1:${randomUUID()}`],
    ["a zero xid, which asks for everything", `0:${randomUUID()}`],
  ];
  it.each(BAD)("%s answers a reset event and replays nothing", async (_what, cursor) => {
    const planted = await plantTarget(fx, ws, channel, user("owner").id);
    await emitEvent(fx, ws, planted);
    const stream = await connect(user("viewer"), { "last-event-id": cursor });
    expect(stream.status).toBe(200);
    expect(await stream.waitFor((frame) => frame.event === "reset", 3_000)).toBe(true);
    // The stream goes on live: once a later event has arrived, a replayed one would have too.
    const later = await plantTarget(fx, ws, channel, user("owner").id);
    await emitEvent(fx, ws, later);
    expect(await stream.waitFor(stateChanged(later.post), 3_000)).toBe(true);
    expect(stream.text()).not.toContain(planted.post);
  });
});

describe("a reconnect with Last-Event-ID", () => {
  it("replays every event missed while away exactly once and in order, then goes on live", async () => {
    const first = await connect(user("viewer"));
    const one = await plantTarget(fx, ws, channel, user("owner").id);
    await emitEvent(fx, ws, one);
    expect(await first.waitFor(stateChanged(one.post), 3_000)).toBe(true);
    const cursor = first.frames().find(stateChanged(one.post))?.id as string;
    first.close();
    const [two, three] = [
      await plantTarget(fx, ws, channel, user("owner").id),
      await plantTarget(fx, ws, channel, user("owner").id),
    ];
    await emitEvent(fx, ws, two);
    await emitEvent(fx, ws, three);
    const again = await connect(user("viewer"), { "last-event-id": cursor });
    expect(await again.waitFor(stateChanged(three.post), 3_000)).toBe(true);
    const seen = again
      .frames()
      .filter((frame) => frame.event === "post.state_changed")
      .map((frame) => (JSON.parse(frame.data ?? "{}") as { post_id: string }).post_id);
    expect(seen).toEqual([two.post, three.post]);
  });
});

describe("a replay that would take more than ten pages", () => {
  it("sends ten pages of 500 and then a reset, so the client fetches again", async () => {
    const first = await plantTarget(fx, ws, channel, user("owner").id);
    await emitEvent(fx, ws, first);
    const seeing = await connect(user("viewer"));
    await emitEvent(fx, ws, first);
    expect(await seeing.waitFor(stateChanged(first.post), 3_000)).toBe(true);
    const cursor = seeing.frames().find(stateChanged(first.post))?.id as string;
    seeing.close();
    await emitEvents(
      fx,
      ws,
      Array.from({ length: 5_100 }, () => first.op),
    );
    const again = await connect(user("viewer"), { "last-event-id": cursor });
    expect(await again.waitFor((frame) => frame.event === "reset", 15_000)).toBe(true);
    expect(again.frames().filter((frame) => frame.event === "post.state_changed")).toHaveLength(5_000);
  }, 30_000);
});

describe("the bound on streams", () => {
  it("answers the sixth stream of one person in one workspace 429 too_many_requests with Retry-After", async () => {
    const person = await signedUser(fx, "events-many");
    await addWorkspaceMember(fx, ws, person.id, "viewer");
    const held = await Promise.all(Array.from({ length: 5 }, () => connect(person)));
    expect(held.map((stream) => stream.status)).toEqual([200, 200, 200, 200, 200]);
    const sixth = await connect(person);
    expect(sixth.status).toBe(429);
    expect(Number(sixth.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(sixth.text()).toContain("too_many_requests");
  });

  it("frees the slot of a client that goes away, so a person who reloads again and again is never locked out", async () => {
    const person = await signedUser(fx, "events-reload");
    await addWorkspaceMember(fx, ws, person.id, "viewer");
    for (let reload = 0; reload < 8; reload += 1) {
      const stream = await connect(person);
      expect(stream.status, `stream ${reload}`).toBe(200);
      stream.close();
    }
    const held = await Promise.all(Array.from({ length: 5 }, () => connect(person)));
    expect(held.map((stream) => stream.status)).toEqual([200, 200, 200, 200, 200]);
  });
});

// A second instance whose streams get no tick during a row, so only a check made before a write can stop one.
let far: Fixture;
let room: string;
let line: string;
let author: User;

beforeAll(async () => {
  far = await startFixture({ events: { tickMs: 3_600_000, safetyReadMs: 150 } });
  author = await signedUser(far, "events-far-author");
  room = await seedWorkspace(far, await seedOrganization(far, author.id));
  await addWorkspaceMember(far, room, author.id, "editor");
  line = await seedChannel(far, room, "connected", "events-far", "fixture_oauth");
});
afterAll(() => far.close());
afterEach(() => {
  streamChecks.watch = undefined;
});

const reader = async (name: string): Promise<User> => {
  const person = await signedUser(far, name);
  await addWorkspaceMember(far, room, person.id, "viewer");
  return person;
};
const watching = async (who: User, headers: Record<string, string> = {}): Promise<Stream> => {
  const stream = await openStream(far, events(room), { cookie: who.cookie, ...headers });
  open.push(stream);
  expect(stream.status).toBe(200);
  return stream;
};
const planted = () => plantTarget(far, room, line, author.id);
const sent = (stream: Stream) =>
  stream
    .frames()
    .map((frame) => frame.event)
    .filter((event) => event !== undefined);
const outcome = async (stream: Stream) => ({ ended: await stream.ended(3_000), sent: sent(stream) });
const change = (sql: string, params: unknown[]) => far.admin((client) => client.query(sql, params));

const ENDS: [string, (who: User) => Promise<unknown>][] = [
  [
    "the account is suspended",
    (who) => change('UPDATE auth."user" SET suspended_at = now() WHERE id = $1', [who.id]),
  ],
  [
    "the member is removed",
    (who) =>
      change("DELETE FROM app.workspace_members WHERE workspace_id = $1 AND user_id = $2", [room, who.id]),
  ],
  ["the session is revoked", (who) => change("DELETE FROM auth.session WHERE user_id = $1", [who.id])],
];
const EVENTS: [string, (who: User) => Promise<unknown>][] = [
  ["a state change", async () => emitEvent(far, room, await planted())],
  [
    "a notification",
    (who) =>
      change(
        `INSERT INTO app.notifications (workspace_id, user_id, kind, subject_id, level, xid)
         VALUES ($1, $2, 'held_media', $3, 'held', pg_current_xact_id())`,
        [room, who.id, randomUUID()],
      ),
  ],
];
const CUT_ROWS = ENDS.flatMap(([end, cut]) =>
  EVENTS.map(([what, happen]) => ({ name: `${what} after ${end}`, cut, happen })),
);

describe("an event for someone whose access has ended", () => {
  it.each(CUT_ROWS)("sends nothing of $name", async ({ cut, happen }) => {
    const person = await reader(`events-cut-${randomUUID()}`);
    const stream = await watching(person);
    await cut(person);
    await happen(person);
    expect(await outcome(stream)).toEqual({ ended: true, sent: [] });
  });

  it("sends no page of a replay read for a session that was revoked meanwhile", async () => {
    const person = await reader("events-replayed");
    const first = await watching(person);
    const one = await planted();
    await emitEvent(far, room, one);
    expect(await first.waitFor(stateChanged(one.post), 3_000)).toBe(true);
    const cursor = first.frames().find(stateChanged(one.post))?.id as string;
    first.close();
    await emitEvent(far, room, await planted());
    await emitEvent(far, room, await planted());
    const asking = () =>
      far.admin(async (client) => {
        const found = await client.query(
          `SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'
             AND query LIKE '%calendar_events_after%'`,
        );
        return found.rowCount ?? 0;
      });
    // The replay's read waits on the outbox, and the session ends while it waits.
    const again = await far.admin(async (client) => {
      await client.query("BEGIN");
      await client.query("LOCK TABLE app.outbox IN ACCESS EXCLUSIVE MODE");
      const stream = await watching(person, { "last-event-id": cursor });
      await expect.poll(asking, { timeout: 5_000 }).toBeGreaterThan(0);
      await client.query("DELETE FROM auth.session WHERE user_id = $1", [person.id]);
      await client.query("COMMIT");
      return stream;
    });
    expect(await outcome(again)).toEqual({ ended: true, sent: [] });
  });
});

describe("a long group of events", () => {
  it("checks again within a long group, and stops it where access ends", async () => {
    const person = await reader("events-slow");
    const cut = new AbortController();
    const answer = await far.request(events(room), {
      headers: { cookie: person.cookie },
      signal: cut.signal,
    });
    const body = answer.body?.getReader();
    if (!body) throw new Error("no stream");
    const decoder = new TextDecoder();
    const operations = await plantMany(far, room, line, author.id, 20);
    await emitEvents(far, room, operations);
    // One frame is read, then the client stops reading while access ends.
    let text = decoder.decode((await body.read()).value);
    await change("DELETE FROM auth.session WHERE user_id = $1", [person.id]);
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    let ended = false;
    const drain = (async () => {
      for (let next = await body.read(); !next.done; next = await body.read())
        text += decoder.decode(next.value);
      ended = true;
    })().catch(() => undefined);
    await Promise.race([drain, new Promise((resolve) => setTimeout(resolve, 5_000))]);
    const over = ended;
    cut.abort();
    await body.cancel().catch(() => undefined);
    const delivered = text.split("event: post.state_changed").length - 1;
    // What was written before the check, and was waiting to be read, may still arrive.
    expect({ ended: over, fewOfTwenty: delivered < 5 }, `${delivered} delivered`).toEqual({
      ended: true,
      fewOfTwenty: true,
    });
  }, 15_000);
});

describe("how a stream checks before it writes", () => {
  it("writes nothing when the check itself fails, and ends the stream as a failure does", async () => {
    const person = await reader("events-unchecked");
    const stream = await watching(person);
    streamChecks.watch = () => Promise.reject(new Error("the check cannot be made"));
    await emitEvent(far, room, await planted());
    expect(await outcome(stream)).toEqual({ ended: true, sent: ["error"] });
  });

  it("runs no more than two checks at once for the many streams of one workspace", async () => {
    const people = [await reader("events-many-a"), await reader("events-many-b")];
    const streams = await Promise.all(
      people.flatMap((person) => Array.from({ length: 4 }, () => watching(person))),
    );
    const seen = { checks: 0, running: 0, most: 0 };
    streamChecks.watch = async (actual) => {
      seen.checks += 1;
      seen.running += 1;
      seen.most = Math.max(seen.most, seen.running);
      await new Promise((resolve) => setTimeout(resolve, 150));
      try {
        return await actual();
      } finally {
        seen.running -= 1;
      }
    };
    const one = await planted();
    await emitEvent(far, room, one);
    const got = await Promise.all(streams.map((stream) => stream.waitFor(stateChanged(one.post), 8_000)));
    expect(got).toEqual(streams.map(() => true));
    expect({ checkedEach: seen.checks >= streams.length, atOnce: seen.most <= 2 }, `${seen.most}`).toEqual({
      checkedEach: true,
      atOnce: true,
    });
  });

  it("checks a stream at most once a second while events keep coming", async () => {
    const person = await reader("events-busy");
    const stream = await watching(person);
    let checks = 0;
    streamChecks.watch = (actual) => {
      checks += 1;
      return actual();
    };
    const operations = await plantMany(far, room, line, author.id, 20);
    const began = Date.now();
    for (const operation of operations) {
      await emitEvents(far, room, [operation]);
      await new Promise((resolve) => setTimeout(resolve, 120));
    }
    await expect.poll(() => sent(stream).length, { timeout: 5_000 }).toBe(operations.length);
    const seconds = (Date.now() - began) / 1_000;
    expect(checks).toBeGreaterThanOrEqual(1);
    expect(checks).toBeLessThanOrEqual(seconds + 1);
  });
});

describe("a waiting group, and a check that hangs", () => {
  it("writes a group gathered while a check waits in cursor order, as a replay does", async () => {
    const person = await reader("events-ordered");
    const stream = await watching(person);
    await emitEvent(far, room, await planted());
    await expect.poll(() => sent(stream).length, { timeout: 5_000 }).toBe(1);
    const later = await planted();
    // The notice takes the older cursor, and its commit holds both back from the reader until they can go together.
    await far.admin(async (client) => {
      await client.query("BEGIN");
      await client.query(
        `INSERT INTO app.notifications (workspace_id, user_id, kind, subject_id, level, xid)
         VALUES ($1, $2, 'held_media', $3, 'held', pg_current_xact_id())`,
        [room, person.id, randomUUID()],
      );
      await emitEvent(far, room, later);
      await client.query("COMMIT");
    });
    await expect.poll(() => sent(stream).length, { timeout: 5_000 }).toBe(3);
    const cursors = stream
      .frames()
      .flatMap((frame) => (frame.id === undefined ? [] : [BigInt(frame.id.split(":")[0] as string)]));
    expect(cursors).toEqual([...cursors].sort((a, b) => (a < b ? -1 : 1)));
  });

  it("gives its place back where a check never answers, so another stream still gets its event", async () => {
    const people = await Promise.all(["a", "b", "c"].map((name) => reader(`events-hung-${name}`)));
    const streams = await Promise.all(people.map((person) => watching(person)));
    const held: (() => void)[] = [];
    let checks = 0;
    streamChecks.watch = (actual) => {
      checks += 1;
      if (checks > 2) return actual();
      return new Promise((resolve) => held.push(() => resolve(null)));
    };
    const one = await planted();
    try {
      await emitEvent(far, room, one);
      const got = () => streams.filter((stream) => stream.frames().some(stateChanged(one.post))).length;
      await expect.poll(got, { timeout: 20_000 }).toBe(1);
      const ended = await Promise.all(streams.map((stream) => stream.ended(2_000)));
      expect(ended.filter(Boolean)).toHaveLength(2);
    } finally {
      for (const answer of held) answer();
    }
  }, 40_000);
});
