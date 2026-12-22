import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { leaks } from "../../support/canary.js";
import { CANARY, plantPost, type World } from "../../support/public-posts-world.js";
import {
  dropEndpoints,
  endpointRow,
  type fakeReceiver,
  makeEndpoint,
  post,
  SCHEDULE,
  startWebhookWorld,
  type workerOf,
} from "../../support/webhook-world.js";

// The security floor of delivery: an event stays in its workspace, nothing secret leaves in a body, a row or a log,
// one attempt is sent once, a dead receiver is switched off, and a delete or a disable never races a new row in.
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

const states = async () => (await worker.deliveries()).map((row) => [row.attempt, row.status, row.class]);
const dataOf = (body: string) => (JSON.parse(body) as { data: Record<string, unknown> }).data;

async function operationOf(variant: string): Promise<string> {
  const found = await worker.rows<{ id: string }>("SELECT id FROM app.operations WHERE variant_id = $1", [
    variant,
  ]);
  return found[0]?.id as string;
}
const published = (operation: string) => ({
  operation_id: operation,
  from: "provider_accepted",
  to: "published",
});

// Six failed attempts of one event, each at its time; the clock is left at the time of the seventh.
async function sixFailures(): Promise<void> {
  const started = worker.clock.at;
  for (const offset of SCHEDULE.slice(0, 6)) {
    worker.clock.at = started + offset;
    await worker.drain();
  }
  worker.clock.at = started + (SCHEDULE[6] as number);
}

const lockWaiters = (count: number) =>
  vi.waitFor(async () => {
    const found = await worker.rows<{ n: number }>(
      "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
    );
    expect(found[0]?.n).toBe(count);
  });

// Runs `during` while another transaction holds the rows the statement locks.
const whileHeld = (sql: string, params: unknown[], during: () => Promise<void>) =>
  w.fx.admin(async (holder) => {
    await holder.query("BEGIN");
    try {
      await holder.query(sql, params);
      await during();
    } finally {
      await holder.query("COMMIT");
    }
  });
const HOLD_SEQUENCE = "SELECT 1 FROM app.webhook_endpoint_sequences WHERE endpoint_id = $1 FOR UPDATE";
const HOLD_ENDPOINT = "SELECT 1 FROM app.webhook_endpoints WHERE id = $1 FOR UPDATE";

const remove = (id: string, version: number) =>
  w.fx.request(`/api/v1/workspaces/${w.ws}/webhook-endpoints/${id}`, {
    method: "DELETE",
    headers: { cookie: w.owner.cookie, "if-match": `"${version}"` },
  });

describe("an event of one workspace", () => {
  it("reaches only the subscribed, enabled endpoints of that workspace, even at an address another one uses", async () => {
    const mine = await makeEndpoint(w);
    await makeEndpoint(w, { events: ["post.scheduled"] });
    const off = await makeEndpoint(w);
    await worker.rows("UPDATE app.webhook_endpoints SET status = 'disabled_by_user' WHERE id = $1", [off.id]);
    const theirs = await makeEndpoint(w, { workspace: w.other });
    await worker.emit(w.ws, "post.created", post());
    await worker.drain();
    expect((await worker.deliveries()).map((row) => [row.workspace_id, row.endpoint_id])).toEqual([
      [w.ws, mine.id],
    ]);
    expect(receiver.sent).toHaveLength(1);
    await worker.emit(w.other, "post.created", post());
    await worker.drain();
    expect((await worker.deliveries()).filter((row) => row.workspace_id === w.other)).toMatchObject([
      { endpoint_id: theirs.id },
    ]);
    expect(receiver.sent).toHaveLength(2);
  });

  it("carries nothing of an operation that belongs to another workspace", async () => {
    await makeEndpoint(w, { events: ["operation.published"] });
    const own = await plantPost(w, "published");
    const foreign = await plantPost(w, "published", { workspace: w.other });
    await worker.emit(w.ws, "operation.published", published(await operationOf(own.variant)));
    await worker.drain();
    expect(dataOf(receiver.sent[0]?.body ?? '{"data":{}}')).toMatchObject({
      post_id: own.post,
      channel_id: w.channel,
    });
    await worker.emit(w.ws, "operation.published", published(await operationOf(foreign.variant)));
    await worker.drain();
    const bodies = receiver.sent.map((sent) => sent.body).join("\n");
    expect(leaks(bodies, [foreign.post, foreign.variant, w.otherChannel])).toEqual([]);
  });
});

describe("what a delivery holds", () => {
  it("has no secret, address token, provider reference, post text or media signature in any body, row, audit row, log or list answer", async () => {
    const made = await makeEndpoint(w, {
      url: "https://hooks.example.test/in?token=webhook-url-canary-1",
      events: ["operation.published"],
    });
    const planted = await plantPost(w, "published");
    const media = "https://media.example.test/a.png?sig=media-signature-canary-1";
    const text = "post-text-canary-1";
    await w.fx.admin(async (a) => {
      await a.query("BEGIN");
      await a.query("SET LOCAL session_replication_role = replica");
      await a.query("UPDATE app.post_versions SET snapshot = $2 WHERE id = $1", [
        planted.version,
        JSON.stringify({ version: 1, draft: { variants: [{ text, media: [media] }] } }),
      ]);
      await a.query("UPDATE app.operations SET provider_refs = $2 WHERE variant_id = $1", [
        planted.variant,
        JSON.stringify({ canary: CANARY, url: media }),
      ]);
      await a.query("COMMIT");
    });
    receiver.answer({ status: 500, body: "failed" });
    await worker.emit(w.ws, "operation.published", {
      ...published(await operationOf(planted.variant)),
      provider_refs: { canary: CANARY },
      text,
      media_url: media,
    });
    await worker.drain();
    expect(receiver.sent).toHaveLength(1);
    expect(dataOf(receiver.sent[0]?.body ?? '{"data":{}}')).toMatchObject({ post_id: planted.post });
    const listed = await w.fx.request(`/api/v1/workspaces/${w.ws}/webhook-endpoints/${made.id}/deliveries`, {
      headers: { cookie: w.owner.cookie },
    });
    expect(listed.status).toBe(200);
    const audit = await worker.rows<{ t: string }>("SELECT metadata::text AS t FROM app.audit_logs");
    const haystack = [
      ...receiver.sent.map((sent) => sent.body),
      ...(await worker.deliveries()).map((row) => row.row),
      ...audit.map((row) => row.t),
      ...worker.logged,
      ...w.fx.logged,
      await listed.text(),
    ].join("\n");
    expect(
      leaks(haystack, [made.secret, "webhook-url-canary-1", CANARY, text, "media-signature-canary-1"]),
    ).toEqual([]);
  });
});

describe("one attempt is sent once", () => {
  it("delivers a replayed event once and numbers the next one without a gap", async () => {
    await makeEndpoint(w);
    const first = await worker.emit(w.ws, "post.created", post());
    await worker.emit(w.ws, "post.created", post(), first);
    await worker.emit(w.ws, "post.created", post());
    await worker.drain();
    expect((await worker.deliveries()).map((row) => row.sequence)).toEqual([1, 2]);
    expect(receiver.sent).toHaveLength(2);
  });

  it("is claimed by one of two processes, and by no other while its lease lives", async () => {
    await makeEndpoint(w);
    await worker.emit(w.ws, "post.created", post());
    const release = receiver.hold();
    try {
      await Promise.all([worker.tick(), worker.tick()]);
      await vi.waitFor(() => expect(receiver.sent).toHaveLength(1));
      worker.advance(30_000);
      expect(await worker.tick()).toBe(0);
      expect(receiver.sent).toHaveLength(1);
    } finally {
      release({ status: 200 });
    }
    await vi.waitFor(async () => expect(await states()).toEqual([[1, "delivered", "delivered"]]));
  });
});

describe("the leases of an endpoint", () => {
  it("never holds more than four live leases on one endpoint, with two processes claiming at once", async () => {
    await makeEndpoint(w);
    for (let n = 0; n < 10; n += 1) await worker.emit(w.ws, "post.created", post());
    const release = receiver.hold();
    try {
      const claimed = await Promise.all([worker.tick(), worker.tick()]);
      expect(claimed[0] + claimed[1]).toBe(4);
      expect(await worker.tick()).toBe(0);
      await vi.waitFor(() => expect(receiver.sent).toHaveLength(4));
    } finally {
      release({ status: 200 });
    }
  });

  it("settles a lapsed lease once as no_result, and the late answer changes nothing", async () => {
    await makeEndpoint(w);
    await worker.emit(w.ws, "post.created", post());
    const release = receiver.hold();
    let released = false;
    try {
      await worker.tick();
      await vi.waitFor(() => expect(receiver.sent).toHaveLength(1));
      worker.advance(61_000);
      await Promise.all([worker.tick(), worker.tick()]);
      await vi.waitFor(async () =>
        expect(await states()).toEqual([
          [1, "failed", "no_result"],
          [2, "pending", null],
        ]),
      );
      expect(receiver.sent).toHaveLength(1);
      release({ status: 200 });
      released = true;
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect((await states())[0]).toEqual([1, "failed", "no_result"]);
    } finally {
      if (!released) release({ status: 200 });
    }
  });
});

describe("a receiver that keeps failing", () => {
  it("counts seven failed attempts of one event once, and is switched off at the twentieth event with nothing left waiting", async () => {
    const made = await makeEndpoint(w);
    receiver.answer({ status: 500 });
    await worker.emit(w.ws, "post.created", post());
    await sixFailures();
    await worker.drain();
    expect(receiver.sent).toHaveLength(7);
    expect(await endpointRow(w, made.id)).toMatchObject({ status: "active", failures: 1 });
    await worker.rows("UPDATE app.webhook_endpoints SET consecutive_failures = 19 WHERE id = $1", [made.id]);
    await worker.emit(w.ws, "post.created", post());
    await sixFailures();
    await worker.emit(w.ws, "post.created", post());
    await worker.drain();
    await vi.waitFor(async () =>
      expect(await endpointRow(w, made.id)).toMatchObject({
        status: "disabled_failures",
        version: made.version + 1,
      }),
    );
    expect((await worker.deliveries()).filter((row) => row.status === "pending")).toEqual([]);
    const audit = await worker.rows(
      "SELECT actor_kind, metadata->>'reason' AS reason FROM app.audit_logs WHERE action = 'webhook_endpoint.disabled' AND resource_id = $1",
      [made.id],
    );
    expect(audit).toEqual([{ actor_kind: "job", reason: "failures" }]);
  });
});

describe("a disable beside a running fan-out", () => {
  it("has no waiting row after it is switched off beside a running fan-out, also when it is enabled again at once", async () => {
    const made = await makeEndpoint(w);
    receiver.answer({ status: 500 });
    await worker.emit(w.ws, "post.created", post());
    await sixFailures();
    await worker.rows("UPDATE app.webhook_endpoints SET consecutive_failures = 19 WHERE id = $1", [made.id]);
    const release = receiver.hold();
    let fanned: Promise<string> | undefined;
    try {
      await worker.tick();
      await vi.waitFor(() => expect(receiver.sent).toHaveLength(7));
      // The fan-out holds the endpoint and waits for its sequence; the seventh failure must wait for the fan-out.
      await whileHeld(HOLD_SEQUENCE, [made.id], async () => {
        fanned = worker.emit(w.ws, "post.created", post());
        await lockWaiters(1);
        release({ status: 500 });
        await lockWaiters(2);
      });
    } finally {
      release({ status: 500 });
      await fanned;
    }
    await vi.waitFor(async () => expect((await endpointRow(w, made.id))?.status).toBe("disabled_failures"));
    expect((await worker.deliveries()).filter((row) => row.status === "pending")).toEqual([]);
    const enabled = await w.fx.request(`/api/v1/workspaces/${w.ws}/webhook-endpoints/${made.id}`, {
      method: "PATCH",
      headers: { cookie: w.owner.cookie, "if-match": `"${made.version + 1}"` },
      body: { enabled: true },
    });
    expect(enabled.status).toBe(200);
    receiver.reset();
    worker.advance(SCHEDULE[6] as number);
    await worker.drain();
    expect(receiver.sent).toEqual([]);
  });
});

describe("deleting an endpoint", () => {
  it("beside a fan-out: both end, with no deadlock and no row left", async () => {
    const made = await makeEndpoint(w);
    await worker.emit(w.ws, "post.created", post());
    let fanned: Promise<string> | undefined;
    let deleted: Promise<Response> | undefined;
    await whileHeld(HOLD_SEQUENCE, [made.id], async () => {
      fanned = worker.emit(w.ws, "post.created", post());
      await lockWaiters(1);
      deleted = remove(made.id, made.version);
      await lockWaiters(2);
    });
    await fanned;
    expect((await deleted)?.status).toBe(200);
    expect(await worker.deliveries()).toEqual([]);
  });

  it("beside the record of an attempt: both end, with no deadlock and no row left", async () => {
    const made = await makeEndpoint(w);
    await worker.emit(w.ws, "post.created", post());
    const release = receiver.hold();
    let deleted: Promise<Response> | undefined;
    try {
      await worker.tick();
      await vi.waitFor(() => expect(receiver.sent).toHaveLength(1));
      await whileHeld(HOLD_ENDPOINT, [made.id], async () => {
        release({ status: 200 });
        await lockWaiters(1);
        deleted = remove(made.id, made.version);
        await lockWaiters(2);
      });
    } finally {
      release({ status: 200 });
    }
    expect((await deleted)?.status).toBe(200);
    expect(await worker.deliveries()).toEqual([]);
    expect(worker.logged.filter((line) => line.includes("deadlock"))).toEqual([]);
  });
});
