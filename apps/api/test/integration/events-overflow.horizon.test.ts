import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { emitEvents, plantMany } from "../support/calendar-plant.js";
import {
  addWorkspaceMember,
  seedChannel,
  seedOrganization,
  seedWorkspace,
  signedUser,
} from "../support/tenancy.js";
import { type Fixture, startFixture } from "./auth/harness.js";

// A stream whose client has stopped taking data while more than 512 variants change is cut off by the hub, and is told to
// fetch again once the client reads on. The write timeout is long here, so the stream waits for the client rather than
// being cut off for that.
let fx: Fixture;
let ws: string;
let channel: string;
let owner = "";
let cookie = "";
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(done: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (done()) return true;
    await sleep(25);
  }
  return done();
}

// A client that takes the first chunk and then waits for its gate before reading on.
async function gatedClient(): Promise<{ text: () => string; open: () => void }> {
  const answer = await fx.request(`/api/v1/workspaces/${ws}/events`, { headers: { cookie } });
  const reader = answer.body?.getReader();
  const decoder = new TextDecoder();
  let received = "";
  let open: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  void (async () => {
    let first = true;
    for (;;) {
      const next = await reader?.read();
      if (!next || next.done) return;
      received += decoder.decode(next.value, { stream: true });
      if (first) await gate;
      first = false;
    }
  })();
  return { text: () => received, open: () => open() };
}

beforeAll(async () => {
  fx = await startFixture({ events: { tickMs: 150, safetyReadMs: 60_000, writeTimeoutMs: 120_000 } });
  const founder = await signedUser(fx, "overflow-org");
  owner = founder.id;
  ws = await seedWorkspace(fx, await seedOrganization(fx, founder.id));
  const viewer = await signedUser(fx, "overflow-viewer");
  await addWorkspaceMember(fx, ws, viewer.id, "viewer");
  cookie = viewer.cookie;
  channel = await seedChannel(fx, ws, "connected", "overflow-c1", "fixture_oauth");
});
afterAll(() => fx.close());

describe("a stream that falls behind by more than 512 variants", () => {
  it("is cut off at once, and told to reset when its client reads on", async () => {
    const hub = fx.hub;
    if (!hub) throw new Error("the fixture has no hub");
    const client = await gatedClient();
    expect(await until(() => hub.streams() === 1, 3_000)).toBe(true);
    const operations = await plantMany(fx, ws, channel, owner, 800);
    // The first 50 reach the stream's loop, which blocks on the client's full buffer; the rest queue behind it.
    await emitEvents(fx, ws, operations.slice(0, 50));
    await sleep(1_500);
    await emitEvents(fx, ws, operations.slice(50));
    expect(await until(() => hub.streams() === 0, 60_000)).toBe(true);
    client.open();
    expect(await until(() => client.text().includes("event: reset"), 30_000)).toBe(true);
  }, 120_000);
});
