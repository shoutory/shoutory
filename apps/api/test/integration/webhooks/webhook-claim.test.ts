import { withSystem } from "@shoutory/db/context/system";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createWebhookDelivery } from "../../../src/jobs/webhook-delivery.js";
import { createLogger } from "../../../src/logging/logger.js";
import type { World } from "../../support/public-posts-world.js";
import {
  dropEndpoints,
  type fakeReceiver,
  makeEndpoint,
  post,
  publicLookup,
  startWebhookWorld,
  type workerOf,
} from "../../support/webhook-world.js";
import { keys } from "../auth/harness.js";

// What one turn of the delivery reads and serves when one endpoint has a large backlog.
let w: World;
let receiver: ReturnType<typeof fakeReceiver>;
let worker: ReturnType<typeof workerOf>;

beforeAll(async () => {
  ({ w, receiver, worker } = await startWebhookWorld());
}, 120_000);
afterAll(() => w.fx.close());
beforeEach(async () => {
  await dropEndpoints(w);
  receiver.reset();
});

const BACKLOG = 5000;

// Events already queued for an endpoint and due now, in one statement.
async function queue(endpoint: string, count: number, workspace: string = w.ws) {
  await w.fx.admin(async (a) => {
    await a.query(
      `INSERT INTO app.webhook_deliveries (workspace_id, endpoint_id, event_id, event_type, version, sequence, data,
         automatic_step, next_attempt_at)
       SELECT $1, $2, uuidv7(), 'post.created', 1, n, '{}', 1, $3 FROM generate_series(1, $4::int) AS n`,
      [workspace, endpoint, new Date(worker.clock.at), count],
    );
    await a.query("ANALYZE app.webhook_deliveries");
  });
}

// The view also holds what earlier transactions of this connection read and have not handed over yet, so one
// statement's reads are the difference of two looks.
const DELIVERY_READS = `SELECT sum(seq_tup_read + coalesce(idx_tup_fetch, 0))::int AS n FROM pg_stat_xact_all_tables
  WHERE schemaname = 'app' AND relname LIKE 'webhook\\_deliveries%'`;

// One claim as the delivery makes it, and the rows of the delivery table it read.
const claimOnce = () =>
  withSystem(w.fx.db.pool("worker"), "ledger", async (tx) => {
    const before = await tx.query<{ n: number }>(DELIVERY_READS);
    const claimed = await tx.query<{ endpoint_id: string }>(
      "SELECT endpoint_id FROM app.webhook_delivery_claim($1, 32)",
      [new Date(worker.clock.at)],
    );
    const after = await tx.query<{ n: number }>(DELIVERY_READS);
    const read = (after.rows[0]?.n ?? Number.NaN) - (before.rows[0]?.n ?? Number.NaN);
    return { endpoints: claimed.rows.map((row) => row.endpoint_id), read };
  });

// The workspaces of the rows one claim takes, at most `limit` of them.
const claimedBy = (limit = 32) =>
  withSystem(w.fx.db.pool("worker"), "ledger", async (tx) => {
    const claimed = await tx.query<{ workspace_id: string }>(
      "SELECT workspace_id FROM app.webhook_delivery_claim($1, $2)",
      [new Date(worker.clock.at), limit],
    );
    return claimed.rows.map((row) => row.workspace_id);
  });

const of = (claimed: readonly string[], workspace: string) => claimed.filter((id) => id === workspace).length;

// Whether each row one claim takes is an attempt whose sender's lease had ended.
const lapsedOfClaim = () =>
  withSystem(w.fx.db.pool("worker"), "ledger", async (tx) => {
    const claimed = await tx.query<{ lapsed: boolean }>(
      "SELECT lapsed FROM app.webhook_delivery_claim($1, 32)",
      [new Date(worker.clock.at)],
    );
    return claimed.rows.map((row) => row.lapsed);
  });

// `endpoints` endpoints of a workspace, each with `events` events due.
async function backlog(workspace: string, endpoints: number, events: number) {
  for (let at = 0; at < endpoints; at += 1)
    await queue((await makeEndpoint(w, { workspace })).id, events, workspace);
}

describe("a claim across workspaces", () => {
  it("gives a workspace with eight live attempts no ninth while another's event is taken", async () => {
    await backlog(w.ws, 3, 5);
    const first = await claimedBy();
    expect(of(first, w.ws)).toBe(8);
    await backlog(w.other, 1, 1);
    const second = await claimedBy();
    expect([of(second, w.ws), of(second, w.other)]).toEqual([0, 1]);
  });

  it("serves the workspace with the fewest live attempts first", async () => {
    await backlog(w.ws, 2, 4);
    expect(of(await claimedBy(4), w.ws)).toBe(4);
    worker.advance(1000);
    // The other workspace's event is newer than the ones still waiting.
    await backlog(w.other, 1, 1);
    expect(await claimedBy(1)).toEqual([w.other]);
  });

  it("gives a workspace at most eight in each of two claims at the same moment, and then none", async () => {
    await backlog(w.ws, 12, 2);
    let second: string[] = [];
    const first = await withSystem(w.fx.db.pool("worker"), "ledger", async (tx) => {
      const claimed = await tx.query<{ workspace_id: string }>(
        "SELECT workspace_id FROM app.webhook_delivery_claim($1, 8)",
        [new Date(worker.clock.at)],
      );
      second = await claimedBy(32);
      return claimed.rows.map((row) => row.workspace_id);
    });
    expect(first.length).toBe(8);
    expect(second.length).toBeLessThanOrEqual(8);
    expect(await claimedBy()).toEqual([]);
  });
});

describe("a workspace's eight within a claim", () => {
  it("counts what the claim itself gives, so ten older endpoints do not take the whole of it", async () => {
    await backlog(w.ws, 10, 1);
    worker.advance(1000);
    await backlog(w.other, 1, 1);
    const claimed = await claimedBy(8);
    expect([of(claimed, w.ws), of(claimed, w.other)]).toEqual([7, 1]);
  });

  it("locks no endpoint of a workspace at its eight, however old its events", async () => {
    await backlog(w.ws, 10, 1);
    expect(of(await claimedBy(8), w.ws)).toBe(8);
    worker.advance(1000);
    await backlog(w.other, 1, 1);
    expect(await claimedBy(1)).toEqual([w.other]);
  });

  it("counts no claim whose lease ended, and takes the lapsed attempts again", async () => {
    await backlog(w.ws, 3, 4);
    expect(await lapsedOfClaim()).toEqual(Array(8).fill(false));
    expect(await lapsedOfClaim()).toEqual([]);
    worker.advance(61_000);
    expect(await lapsedOfClaim()).toEqual(Array(8).fill(true));
  });

  it("counts a workspace's live attempts without reading its backlog", async () => {
    await backlog(w.ws, 3, BACKLOG);
    expect((await claimOnce()).endpoints).toHaveLength(8);
    const full = await claimOnce();
    expect(full.endpoints).toEqual([]);
    expect(full.read).toBeGreaterThan(0);
    expect(full.read).toBeLessThan(BACKLOG / 10);
  });
});

describe("a claim beside a large backlog", () => {
  it("takes four of the backlog and the other endpoint's one, without reading the backlog", async () => {
    const [busy, healthy] = [await makeEndpoint(w), await makeEndpoint(w)];
    await queue(busy.id, BACKLOG);
    await queue(healthy.id, 1);
    const first = await claimOnce();
    expect(first.endpoints.filter((id) => id === busy.id)).toHaveLength(4);
    expect(first.endpoints.filter((id) => id === healthy.id)).toHaveLength(1);
    // A count of nothing would mean the statistics were not found, and would pass the bound below.
    expect(first.read).toBeGreaterThan(0);
    expect(first.read).toBeLessThan(BACKLOG / 10);
    // The leases are now live, so nothing more is taken and counting them reads no backlog either.
    const second = await claimOnce();
    expect(second.endpoints).toEqual([]);
    expect(second.read).toBeLessThan(BACKLOG / 10);
  });
});

describe("an endpoint that hangs with a backlog", () => {
  it("holds up no other endpoint", async () => {
    await makeEndpoint(w, { url: "https://slow.example.test/in" });
    for (let n = 0; n < 40; n += 1) await worker.emit(w.ws, "post.created", post());
    await makeEndpoint(w);
    await worker.emit(w.ws, "post.created", post());
    const hung: (() => void)[] = [];
    const served: string[] = [];
    const delivery = createWebhookDelivery({
      pool: w.fx.db.pool("worker"),
      keys,
      egress: {
        fetch: async (request) => {
          if (request.url.includes("slow.")) await new Promise<void>((done) => hung.push(done));
          else served.push(request.url);
          return { status: 200, headers: {}, body: new Uint8Array(), url: request.url };
        },
        lookup: publicLookup,
      },
      logger: createLogger({ secrets: [], stream: { write: () => undefined } }),
      now: () => worker.clock.at,
    });
    try {
      expect(await delivery.tick()).toBe(5);
      await vi.waitFor(() => expect([hung.length, served.length]).toEqual([4, 1]));
    } finally {
      for (const release of hung) release();
    }
    await vi.waitFor(async () =>
      expect((await worker.deliveries()).filter((row) => row.status === "delivered")).toHaveLength(5),
    );
  });
});
