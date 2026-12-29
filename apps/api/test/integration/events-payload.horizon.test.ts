import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { emitEvent, plantTarget } from "../support/calendar-plant.js";
import { openStream } from "../support/sse.js";
import {
  addWorkspaceMember,
  seedChannel,
  seedOrganization,
  seedWorkspace,
  signedUser,
} from "../support/tenancy.js";
import { type Fixture, startFixture } from "./auth/harness.js";

// The shape of everything the stream sends, as a contract: the headers, and every frame (data, reset, heartbeat) hold ids
// and states only, never a token, a link or an email address.
let fx: Fixture;
let ws: string;
let channel: string;
let cookie = "";
let owner = "";

beforeAll(async () => {
  fx = await startFixture({ events: { tickMs: 150, safetyReadMs: 150 } });
  const founder = await signedUser(fx, "payload-org");
  ws = await seedWorkspace(fx, await seedOrganization(fx, founder.id));
  const viewer = await signedUser(fx, "payload-viewer");
  await addWorkspaceMember(fx, ws, viewer.id, "viewer");
  cookie = viewer.cookie;
  owner = founder.id;
  channel = await seedChannel(fx, ws, "connected", "payload-c1", "fixture_oauth");
});
afterAll(() => fx.close());

const path = () => `/api/v1/workspaces/${ws}/events`;
const FORBIDDEN = /https?:|@|token|secret|password|cookie|authorization/i;
const FIELDS = new Set(["event", "data", "id", "retry"]);

async function collect(headers: Record<string, string> = {}, quietMs = 700) {
  const stream = await openStream(fx, path(), { cookie, ...headers });
  const planted = await plantTarget(fx, ws, channel, owner, { scheduleState: "settled" });
  await emitEvent(fx, ws, planted);
  await stream.waitFor((frame) => frame.event === "post.state_changed", 3_000);
  await new Promise((resolve) => setTimeout(resolve, quietMs));
  // A heartbeat follows the stream's look at its caller, which it takes at most once a second.
  expect(await stream.waitFor((frame) => frame.comment !== undefined, 4_000)).toBe(true);
  stream.close();
  return { stream, planted };
}

describe("the headers of the stream", () => {
  it("are text/event-stream with status 200 for a Viewer, no-store and unbuffered, and set no cookie", async () => {
    const { stream } = await collect();
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toBe("text/event-stream");
    expect(stream.headers.get("cache-control")).toBe("no-store");
    expect(stream.headers.get("x-accel-buffering")).toBe("no");
    expect(stream.headers.get("set-cookie")).toBeNull();
  });
});

const unknownLines = (text: string): string[] =>
  text
    .split("\n")
    .filter((line) => line !== "" && !line.startsWith(":") && !FIELDS.has(line.slice(0, line.indexOf(":"))));

describe("every frame of the stream", () => {
  it("is made of known fields and comments, and holds nothing that can carry a secret", async () => {
    const { stream } = await collect({ "last-event-id": "garbage" });
    expect(stream.text()).not.toBe("");
    expect(unknownLines(stream.text())).toEqual([]);
    expect(stream.text()).not.toMatch(FORBIDDEN);
  });

  it("holds a state change as ids and a state only", async () => {
    const { stream, planted } = await collect();
    const frames = stream.frames().filter((one) => one.event === "post.state_changed");
    expect(frames.length).toBeGreaterThan(0);
    for (const frame of frames) {
      expect(JSON.parse(frame.data ?? "{}")).toEqual({
        post_id: planted.post,
        variant_id: planted.variant,
        state: "published",
      });
      expect(frame.id).toMatch(/^\d{1,20}:[0-9a-f-]{36}$/);
    }
  });

  it("answers an untrusted cursor with a reset that carries no data, and a heartbeat that carries no id", async () => {
    const { stream } = await collect({ "last-event-id": "garbage" });
    const frames = stream.frames();
    const resets = frames.filter((one) => one.event === "reset");
    const beats = frames.filter((one) => one.comment !== undefined);
    expect(resets.length).toBeGreaterThan(0);
    expect(beats.length).toBeGreaterThan(0);
    expect(resets.map((one) => Object.keys(JSON.parse(one.data || "{}")))).toEqual(resets.map(() => []));
    expect(beats.every((one) => one.id === undefined && /^: ?[a-z ]{0,20}$/.test(one.comment ?? ""))).toBe(
      true,
    );
  });
});
