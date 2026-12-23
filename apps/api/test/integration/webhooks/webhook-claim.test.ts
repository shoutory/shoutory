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
async function queue(endpoint: string, count: number) {
  await w.fx.admin(async (a) => {
    await a.query(
      `INSERT INTO app.webhook_deliveries (workspace_id, endpoint_id, event_id, event_type, version, sequence, data,
         automatic_step, next_attempt_at)
       SELECT $1, $2, uuidv7(), 'post.created', 1, n, '{}', 1, $3 FROM generate_series(1, $4::int) AS n`,
      [w.ws, endpoint, new Date(worker.clock.at), count],
    );
    await a.query("ANALYZE app.webhook_deliveries");
  });
}

// One claim as the delivery makes it, and the rows of the delivery table its statements read.
const claimOnce = () =>
  withSystem(w.fx.db.pool("worker"), "ledger", async (tx) => {
    const claimed = await tx.query<{ endpoint_id: string }>(
      "SELECT endpoint_id FROM app.webhook_delivery_claim($1, 32)",
      [new Date(worker.clock.at)],
    );
    const read = await tx.query<{ n: number }>(
      `SELECT sum(seq_tup_read + coalesce(idx_tup_fetch, 0))::int AS n FROM pg_stat_xact_all_tables
        WHERE schemaname = 'app' AND relname LIKE 'webhook\\_deliveries%'`,
    );
    return { endpoints: claimed.rows.map((row) => row.endpoint_id), read: read.rows[0]?.n };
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
