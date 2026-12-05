import { randomUUID } from "node:crypto";
import { withSystem } from "@shoutory/db/context/system";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { emitEvent, plantTarget } from "../support/calendar-plant.js";
import { type Frame, openStream, type Stream } from "../support/sse.js";
import {
  addWorkspaceMember,
  seedChannel,
  seedOrganization,
  seedWorkspace,
  signedUser,
} from "../support/tenancy.js";
import { type Fixture, startFixture } from "./auth/harness.js";

// A reconnecting client asks for what it missed with the id of the last event it saw. The state changes of the workspace
// and the person's own notifications come from two tables, and are replayed as one stream in the order of that id.
type User = { id: string; cookie: string };
let fx: Fixture;
let ws: string;
let channel: string;
let owner: string;
let reader: User;
const open: Stream[] = [];
const connect = async (headers: Record<string, string> = {}): Promise<Stream> => {
  const stream = await openStream(fx, `/api/v1/workspaces/${ws}/events`, {
    cookie: reader.cookie,
    ...headers,
  });
  open.push(stream);
  return stream;
};
const isNotification = (frame: Frame) => frame.event === "notification.created";
const isState = (post: string) => (frame: Frame) =>
  frame.event === "post.state_changed" && (frame.data ?? "").includes(post);

beforeAll(async () => {
  fx = await startFixture({ events: { tickMs: 150, safetyReadMs: 150 } });
  const founder = await signedUser(fx, "replay-org");
  ws = await seedWorkspace(fx, await seedOrganization(fx, founder.id));
  owner = founder.id;
  reader = await signedUser(fx, "replay-reader");
  await addWorkspaceMember(fx, ws, reader.id, "editor");
  channel = await seedChannel(fx, ws, "connected", "replay-c1", "fixture_oauth");
});
afterAll(() => fx.close());
afterEach(() => {
  for (const stream of open.splice(0)) stream.close();
});

const notify = () =>
  withSystem(fx.db.pool("worker"), "ledger", (tx) =>
    tx.query("SELECT app.notice_create($1, $2, 'held_media', $3, 'held', '{}'::jsonb)", [
      ws,
      reader.id,
      randomUUID(),
    ]),
  );
const key = (frame: Frame): [bigint, string] => {
  const [xid, id] = (frame.id ?? "0:").split(":");
  return [BigInt(xid ?? "0"), id ?? ""];
};

describe("a reconnect with Last-Event-ID after a state change and a notification", () => {
  it("replays both exactly once, merged in the order of their ids, then goes on live", async () => {
    const first = await connect();
    const seen = await plantTarget(fx, ws, channel, owner);
    await emitEvent(fx, ws, seen);
    expect(await first.waitFor(isState(seen.post), 3_000)).toBe(true);
    const cursor = first.frames().find(isState(seen.post))?.id as string;
    first.close();
    const [one, two] = [await plantTarget(fx, ws, channel, owner), await plantTarget(fx, ws, channel, owner)];
    await emitEvent(fx, ws, one);
    await notify();
    await emitEvent(fx, ws, two);
    const again = await connect({ "last-event-id": cursor });
    expect(await again.waitFor(isState(two.post), 3_000)).toBe(true);
    await again.waitFor(isNotification, 3_000);
    const got = again
      .frames()
      .filter((frame) => isNotification(frame) || frame.event === "post.state_changed");
    expect(got.map((frame) => (isNotification(frame) ? "notification" : frame.data))).toEqual([
      expect.stringContaining(one.post),
      "notification",
      expect.stringContaining(two.post),
    ]);
    const keys = got.map(key);
    expect(keys).toEqual(
      [...keys].sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0] < b[0] ? -1 : 1)),
    );
    await notify();
    expect(await again.waitFor((frame) => isNotification(frame) && frame !== got[1], 3_000)).toBe(true);
  });

  it.each([
    ["an xid older than the oldest row the outbox holds", `1:${randomUUID()}`],
    ["an xid above the visibility horizon", `${"9".repeat(18)}:${randomUUID()}`],
  ])("%s answers a reset and replays no notification", async (_what, cursor) => {
    await notify();
    const stream = await connect({ "last-event-id": cursor });
    expect(await stream.waitFor((frame) => frame.event === "reset", 3_000)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(stream.frames().filter(isNotification)).toEqual([]);
  });
});
