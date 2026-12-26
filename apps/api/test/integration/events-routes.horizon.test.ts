import { randomUUID } from "node:crypto";
import { SealedSecret } from "@shoutory/core/crypto";
import { pepperDigest } from "@shoutory/core/crypto/digest";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { emitEvent, emitEvents, plantTarget } from "../support/calendar-plant.js";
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
// member or the session goes, a cursor that cannot be trusted answered with a reset and never a replay from zero, and a
// bound on streams per person.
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
    await new Promise((resolve) => setTimeout(resolve, 500));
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
    await new Promise((resolve) => setTimeout(resolve, 300));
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
