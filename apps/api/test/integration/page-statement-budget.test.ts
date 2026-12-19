import { SealedSecret } from "@shoutory/core/crypto";
import { manifestSchema } from "@shoutory/provider-sdk/manifest";
import { fixtureOAuthManifest } from "@shoutory/testkit/fixture-oauth/manifest";
import { createFixtureAdapter } from "@shoutory/testkit/fixture-provider/adapter";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { plantBoardPost } from "../support/board-plant.js";
import { recordStatements } from "../support/statements.js";
import {
  addWorkspaceMember,
  seedChannel,
  seedOrganization,
  seedWorkspace,
  signedUser,
  unique,
} from "../support/tenancy.js";
import { type Fixture, PEPPER, startFixture } from "./auth/harness.js";

// The board, the evergreen list and a bulk approval send the same number of statements whatever the page holds. Each
// path is read at two sizes and the counts must be equal, with a loose ceiling so a later extra read still shows.
type User = { id: string; cookie: string };
const SEATS = ["owner", "editor", "approver"] as const;
const CEILING = 10;
const manifest = manifestSchema.parse(fixtureOAuthManifest);
let fx: Fixture;
let org: string;
const users: Record<string, User> = {};
const user = (name: string): User => {
  const found = users[name];
  if (!found) throw new Error(`no user ${name}`);
  return found;
};

beforeAll(async () => {
  fx = await startFixture({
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
  const founder = await signedUser(fx, "budget-founder");
  org = await seedOrganization(fx, founder.id);
  for (const seat of SEATS) users[seat] = await signedUser(fx, `budget-${seat}`);
}, 60_000);
afterAll(() => fx.close());

async function home(): Promise<{ ws: string; channel: string }> {
  const ws = await seedWorkspace(fx, org);
  for (const seat of SEATS) await addWorkspaceMember(fx, ws, user(seat).id, seat);
  return { ws, channel: await seedChannel(fx, ws, "connected", unique("budget-channel"), "fixture_oauth") };
}

async function counted(call: () => Promise<Response>): Promise<{ response: Response; texts: string[] }> {
  const recorder = recordStatements([fx.db.pool("app")]);
  try {
    const response = await call();
    return { response, texts: recorder.texts.map((text) => text.replaceAll(/\s+/g, " ")) };
  } finally {
    recorder.stop();
  }
}

function expectFixedCount(runs: { texts: string[] }[]): void {
  const [small, large] = runs.map((run) => run.texts.length);
  expect(large).toBe(small);
  expect(large).toBeLessThanOrEqual(CEILING);
  expect(runs.flatMap((run) => run.texts).filter((text) => /\bSAVEPOINT\b/i.test(text))).toEqual([]);
}

// Posts in review, each held by one open request the approver may decide; answers the request ids.
async function reviewed(ws: string, channel: string, count: number): Promise<string[]> {
  const requests = [];
  for (let at = 0; at < count; at++) {
    const planted = await plantBoardPost(fx, ws, {
      status: "in_review",
      author: user("editor").id,
      targets: [{ channel, scheduleState: "needs_approval" }],
      review: { state: "open", requestedBy: user("editor").id, approver: user("approver").id },
    });
    requests.push(planted.request as string);
  }
  return requests;
}

describe("statements a page costs", () => {
  it("the board sends the same statements for 3 cards and for 30 that hold a request, and none is a savepoint", async () => {
    const runs = [];
    for (const cards of [3, 30]) {
      const { ws, channel } = await home();
      await reviewed(ws, channel, cards);
      const run = await counted(() =>
        fx.request(`/api/v1/workspaces/${ws}/board?column=in_review&limit=100`, {
          headers: { cookie: user("owner").cookie },
        }),
      );
      expect(run.response.status).toBe(200);
      const body = (await run.response.json()) as { data: { approval?: unknown }[] };
      expect([body.data.length, body.data.filter((card) => card.approval).length]).toEqual([cards, cards]);
      runs.push(run);
    }
    expectFixedCount(runs);
  });

  it("the evergreen list sends the same statements for 2 pools and for 20", async () => {
    const runs = [];
    for (const pools of [2, 20]) {
      const { ws, channel } = await home();
      for (let at = 0; at < pools; at++) await plantPool(ws, channel, at);
      const run = await counted(() =>
        fx.request(`/api/v1/workspaces/${ws}/evergreen-pools`, { headers: { cookie: user("owner").cookie } }),
      );
      expect(run.response.status).toBe(200);
      expect(((await run.response.json()) as { data: unknown[] }).data).toHaveLength(pools);
      runs.push(run);
    }
    expectFixedCount(runs);
  });

  it("a bulk approval sends the same statements for 3 requests and for 25, and none is a savepoint", async () => {
    const runs = [];
    for (const items of [3, 25]) {
      const { ws, channel } = await home();
      const ids = await reviewed(ws, channel, items);
      const run = await counted(() =>
        fx.request(`/api/v1/workspaces/${ws}/approval-requests/bulk-approve`, {
          method: "POST",
          headers: { cookie: user("approver").cookie },
          body: { request_ids: ids },
        }),
      );
      expect(run.response.status).toBe(200);
      const { data } = (await run.response.json()) as { data: { results: { outcome: string }[] } };
      expect(data.results.map((result) => result.outcome)).toEqual(ids.map(() => "approved"));
      runs.push(run);
    }
    expectFixedCount(runs);
  });
});

// One queue and one pool for it; a workspace holds one pool for each queue.
async function plantPool(ws: string, channel: string, at: number): Promise<void> {
  const made = await fx.request(`/api/v1/workspaces/${ws}/queues`, {
    method: "POST",
    headers: { cookie: user("owner").cookie, "idempotency-key": unique("budget-key") },
    body: {
      name: `Budget queue ${at}`,
      tz: "Europe/Berlin",
      slots: [{ weekday: 1, local_time: "09:00" }],
      channel_ids: [channel],
    },
  });
  expect(made.status, fx.logged.slice(-2).join("\n")).toBe(201);
  const queue = ((await made.json()) as { data: { id: string } }).data.id;
  await fx.admin((client) =>
    client.query(
      "INSERT INTO app.evergreen_pools (workspace_id, queue_id, min_gap_days, created_by) VALUES ($1, $2, 30, $3)",
      [ws, queue, user("owner").id],
    ),
  );
}
