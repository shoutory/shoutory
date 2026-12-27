import { createHmac, randomUUID } from "node:crypto";
import { EVENT_CATALOG, SUBSCRIBABLE_EVENTS } from "@shoutory/core/events/catalog";
import { webhookEnvelopeSchema } from "@shoutory/core/events/payloads";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { notificationHandlers } from "../../../src/jobs/notifications.js";
import { createWebhookDelivery } from "../../../src/jobs/webhook-delivery.js";
import { createLogger } from "../../../src/logging/logger.js";
import { plantPost, type World } from "../../support/public-posts-world.js";
import {
  dropEndpoints,
  endpointRow,
  type fakeReceiver,
  makeEndpoint,
  makeWorkspace,
  post,
  publicLookup,
  SCHEDULE,
  type Sent,
  startWebhookWorld,
  type workerOf,
} from "../../support/webhook-world.js";
import { keys } from "../auth/harness.js";

// What a delivery carries for each event, how it is signed as the secrets change, when it is tried again, and how many
// sends a process holds at once.
let w: World;
let receiver: ReturnType<typeof fakeReceiver>;
let worker: ReturnType<typeof workerOf>;
let operation: string;

beforeAll(async () => {
  ({ w, receiver, worker } = await startWebhookWorld());
  const planted = await plantPost(w, "published");
  const found = await worker.rows<{ id: string }>("SELECT id FROM app.operations WHERE variant_id = $1", [
    planted.variant,
  ]);
  operation = found[0]?.id as string;
}, 120_000);
afterAll(() => w.fx.close());
beforeEach(async () => {
  await dropEndpoints(w);
  receiver.reset();
});

const lastSent = () => receiver.sent.at(-1) as Sent;
const states = async () => (await worker.deliveries()).map((row) => [row.attempt, row.status, row.class]);

// Every field some event may carry, and three that none may.
const everyField = () => ({
  operation_id: operation,
  kind: "publish",
  from: "processing",
  to: "published",
  post_id: randomUUID(),
  variant_id: randomUUID(),
  channel_id: randomUUID(),
  reason: "workspace_deleted",
  request_id: randomUUID(),
  outcome: "approved",
  state: "scheduled",
  text: "post-text-canary-1",
  provider_refs: { id: "provider-ref-canary-1" },
  media_url: "https://media.example.test/a.png?sig=media-signature-canary-1",
});

describe("the body of a delivery", () => {
  it.each(SUBSCRIBABLE_EVENTS)("is the envelope and carries only the listed fields: %s", async (type) => {
    await makeEndpoint(w, { events: [...SUBSCRIBABLE_EVENTS] });
    const payload = everyField();
    const eventId = await worker.emit(w.ws, type, payload);
    await worker.drain();
    const body = webhookEnvelopeSchema.parse(JSON.parse(lastSent().body));
    expect(body).toMatchObject({ id: eventId, type, version: 1, workspace_id: w.ws, sequence: 1 });
    const entry = EVENT_CATALOG.find((found) => found.name === type);
    expect(Object.keys(body.data).sort()).toEqual(
      entry?.fields.filter((field) => field in payload).sort() ?? [],
    );
  });
});

const signedWith = (sent: Sent, secrets: string[]) => {
  const [t, ...values] = (sent.headers["shoutory-signature"] ?? "").split(",");
  const signed = `${t?.slice(2)}.${sent.body}`;
  const expected = secrets.map((secret) => `v1=${createHmac("sha256", secret).update(signed).digest("hex")}`);
  expect(values).toEqual(expected);
};

async function rotate(id: string): Promise<string> {
  const answer = await w.fx.request(`/api/v1/workspaces/${w.ws}/webhook-endpoints/${id}/rotate-secret`, {
    method: "POST",
    headers: { cookie: w.owner.cookie },
    body: {},
  });
  expect(answer.status).toBe(200);
  return ((await answer.json()) as { data: { secret: string } }).data.secret;
}

describe("the secrets of a send", () => {
  it("are those valid when it is sent: two during the overlap of a rotation, then only the new one", async () => {
    const made = await makeEndpoint(w);
    await worker.emit(w.ws, "post.created", post());
    const next = await rotate(made.id);
    await worker.drain();
    signedWith(lastSent(), [next, made.secret]);
    worker.advance(25 * 60 * 60 * 1000);
    await worker.emit(w.ws, "post.created", post());
    await worker.drain();
    signedWith(lastSent(), [next]);
  });

  it("that cannot be opened are recorded as key_unusable: nothing is sent or logged, and nothing counts", async () => {
    const made = await makeEndpoint(w);
    await worker.rows("UPDATE app.webhook_endpoints SET secret_key_id = 'retired-key-1' WHERE id = $1", [
      made.id,
    ]);
    const lines = worker.logged.length;
    await worker.emit(w.ws, "post.created", post());
    const started = worker.clock.at;
    for (const offset of SCHEDULE) {
      worker.clock.at = started + offset;
      await worker.drain();
    }
    expect(await states()).toEqual(SCHEDULE.map((_offset, at) => [at + 1, "failed", "key_unusable"]));
    expect(receiver.sent).toEqual([]);
    expect(await endpointRow(w, made.id)).toMatchObject({ status: "active", failures: 0 });
    const logged = worker.logged.slice(lines).join("");
    expect([logged.includes(made.secret), logged.includes("retired-key-1")]).toEqual([false, false]);
  });
});

describe("when an attempt is made again", () => {
  it("is due at each offset from the first attempt and not a moment before, and a 2xx ends it", async () => {
    await makeEndpoint(w);
    receiver.answer({ status: 500 });
    await worker.emit(w.ws, "post.created", post());
    const started = worker.clock.at;
    await worker.drain();
    for (const offset of SCHEDULE.slice(1)) {
      worker.clock.at = started + offset - 1;
      expect(await worker.tick()).toBe(0);
      worker.clock.at = started + offset;
      if (offset === SCHEDULE.at(-1)) receiver.answer({ status: 204 });
      await worker.drain();
    }
    worker.advance(24 * 60 * 60 * 1000);
    expect(await worker.tick()).toBe(0);
    expect((await states()).at(-1)).toEqual([SCHEDULE.length, "delivered", "delivered"]);
    expect(receiver.sent).toHaveLength(SCHEDULE.length);
  });

  it("makes one attempt after a long stop, and the next no sooner than thirty seconds after it", async () => {
    await makeEndpoint(w);
    receiver.answer({ status: 500 });
    await worker.emit(w.ws, "post.created", post());
    await worker.drain();
    worker.advance(3 * 60 * 60 * 1000);
    await worker.drain();
    expect(receiver.sent).toHaveLength(2);
    worker.advance(29_999);
    expect(await worker.tick()).toBe(0);
    worker.advance(1);
    await worker.drain();
    expect(receiver.sent).toHaveLength(3);
  });

  it("goes to the address the endpoint has then", async () => {
    const made = await makeEndpoint(w);
    receiver.answer({ status: 500 });
    await worker.emit(w.ws, "post.created", post());
    await worker.drain();
    await worker.rows("UPDATE app.webhook_endpoints SET url = $2 WHERE id = $1", [
      made.id,
      "https://moved.example.test/in",
    ]);
    worker.advance(30_000);
    // The secret of a moved address is sealed anew by the save; here only the stored address changes.
    await worker.drain();
    expect(receiver.sent.map((sent) => new URL(sent.url).host)).toEqual([
      "hooks.example.test",
      "moved.example.test",
    ]);
  });
});

const patch = (id: string, version: number, body: object) =>
  w.fx.request(`/api/v1/workspaces/${w.ws}/webhook-endpoints/${id}`, {
    method: "PATCH",
    headers: { cookie: w.owner.cookie, "if-match": `"${version}"` },
    body,
  });

// The event's first attempt has failed, so a retry waits.
async function withAWaitingRetry() {
  const made = await makeEndpoint(w);
  receiver.answer({ status: 500 });
  await worker.emit(w.ws, "post.created", post());
  await worker.drain();
  return made;
}

describe("an endpoint that changes between attempts", () => {
  it("still gets the retry of an event it no longer lists", async () => {
    const made = await withAWaitingRetry();
    expect((await patch(made.id, made.version, { event_types: ["post.scheduled"] })).status).toBe(200);
    worker.advance(30_000);
    await worker.drain();
    expect(receiver.sent).toHaveLength(2);
  });

  it("loses its waiting retry when a person switches it off, and gets no old event when switched on", async () => {
    const made = await withAWaitingRetry();
    expect((await patch(made.id, made.version, { enabled: false })).status).toBe(200);
    expect(await states()).toEqual([
      [1, "failed", "server_error"],
      [2, "cancelled", null],
    ]);
    expect((await patch(made.id, made.version + 1, { enabled: true })).status).toBe(200);
    worker.advance(SCHEDULE[6] as number);
    expect(await worker.tick()).toBe(0);
  });

  it("records what an attempt in flight got after a switch-off, and plans no other", async () => {
    const made = await makeEndpoint(w);
    await worker.emit(w.ws, "post.created", post());
    const release = receiver.hold();
    try {
      await worker.tick();
      await vi.waitFor(() => expect(receiver.sent).toHaveLength(1));
      expect((await patch(made.id, made.version, { enabled: false })).status).toBe(200);
    } finally {
      release({ status: 500 });
    }
    await vi.waitFor(async () => expect(await states()).toEqual([[1, "failed", "server_error"]]));
  });
});

const byAPerson = async (id: string, version: number) => {
  expect((await patch(id, version, { enabled: false })).status).toBe(200);
};
// The twentieth failed event in a row, sent while the first attempt is still out.
const forItsFailures = async (id: string) => {
  const release = receiver.hold();
  await worker.emit(w.ws, "post.created", post());
  await worker.tick();
  await vi.waitFor(() => expect(receiver.sent).toHaveLength(2));
  await worker.rows("UPDATE app.webhook_endpoints SET consecutive_failures = 19 WHERE id = $1", [id]);
  await worker.rows("UPDATE app.webhook_deliveries SET automatic_step = 7 WHERE sequence = 2");
  release({ status: 500 });
  await vi.waitFor(async () =>
    expect(await endpointRow(w, id)).toMatchObject({ status: "disabled_failures" }),
  );
};

describe("an endpoint that is off for a while", () => {
  it.each([
    ["by a person", byAPerson],
    ["for its failures", forItsFailures],
  ])(
    "plans no retry for an attempt in flight while it was switched off %s and on again",
    async (_name, off) => {
      const made = await makeEndpoint(w);
      const release = receiver.hold();
      await worker.emit(w.ws, "post.created", post());
      await worker.tick();
      await vi.waitFor(() => expect(receiver.sent).toHaveLength(1));
      await off(made.id, made.version);
      const stands = await endpointRow(w, made.id);
      expect((await patch(made.id, stands?.version ?? 0, { enabled: true })).status).toBe(200);
      release({ status: 500 });
      await vi.waitFor(async () => expect((await states())[0]).toEqual([1, "failed", "server_error"]));
      expect((await worker.deliveries()).filter((row) => row.status === "pending")).toEqual([]);
    },
  );
});

const markForDeletion = (table: string, id: string, at: "now()" | "NULL") =>
  w.fx.admin(async (a) => {
    await a.query("SET session_replication_role = replica");
    await a.query(`UPDATE app.${table} SET deletion_requested_at = ${at} WHERE id = $1`, [id]);
    await a.query("SET session_replication_role = origin");
  });

describe("an endpoint of something that is being deleted", () => {
  it.each([
    ["workspace", "workspaces", () => w.ws],
    ["organization", "organizations", () => w.org],
  ])(
    "is sent nothing while its %s is being deleted, and after a restore what was not yet due",
    async (_name, table, id) => {
      await withAWaitingRetry();
      worker.advance(20_000);
      await worker.emit(w.ws, "post.created", post());
      await worker.drain();
      const waiting = async () =>
        (await worker.deliveries()).filter((row) => row.attempt === 2).map((row) => row.status);
      await markForDeletion(table, id(), "now()");
      try {
        // The first event's retry is due now, the second's in twenty seconds.
        worker.advance(10_000);
        expect(await worker.tick()).toBe(0);
        await worker.emit(w.ws, "post.created", post());
        expect(await waiting()).toEqual(["cancelled", "pending"]);
      } finally {
        await markForDeletion(table, id(), "NULL");
      }
      receiver.answer({ status: 200 });
      worker.advance(20_000);
      await worker.drain();
      expect(await waiting()).toEqual(["cancelled", "delivered"]);
    },
  );
});

describe("the count of failed events", () => {
  it("returns to zero when an attempt is delivered", async () => {
    const made = await makeEndpoint(w);
    await worker.rows("UPDATE app.webhook_endpoints SET consecutive_failures = 19 WHERE id = $1", [made.id]);
    await worker.emit(w.ws, "post.created", post());
    await worker.drain();
    expect(await endpointRow(w, made.id)).toMatchObject({ status: "active", failures: 0 });
  });

  // The twentieth event in a row whose every attempt failed switches the endpoint off.
  async function switchOffByFailures() {
    const made = await makeEndpoint(w);
    await worker.rows("UPDATE app.webhook_endpoints SET consecutive_failures = 19 WHERE id = $1", [made.id]);
    receiver.answer({ status: 500 });
    await worker.emit(w.ws, "post.created", post());
    const started = worker.clock.at;
    for (const offset of SCHEDULE) {
      worker.clock.at = started + offset;
      await worker.drain();
    }
    return made;
  }

  it("tells the members who manage webhooks, and nobody else, once when it switches the endpoint off", async () => {
    const made = await switchOffByFailures();
    const written = await worker.rows<{ id: string; payload: unknown }>(
      "SELECT id, payload FROM app.outbox WHERE type = 'webhook.disabled' AND payload ->> 'endpoint_id' = $1",
      [made.id],
    );
    expect(written).toHaveLength(1);
    const handle = notificationHandlers({ pool: w.fx.db.pool("worker") })["webhook.disabled"];
    const row = written[0] as { id: string; payload: unknown };
    const event = { ...row, type: "webhook.disabled", workspaceId: w.ws, attempts: 1, createdAt: "" };
    await handle?.(event, new AbortController().signal);
    await handle?.(event, new AbortController().signal);
    const told = await worker.rows<{ user_id: string; subject_id: string }>(
      "SELECT user_id, subject_id FROM app.notifications WHERE kind = 'webhook_disabled'",
    );
    expect(told).toEqual([{ user_id: w.owner.id, subject_id: made.id }]);
    const mails = await worker.rows(
      "SELECT vars ->> 'endpoint_id' AS endpoint FROM app.email_outbox WHERE template = 'webhook_disabled'",
    );
    expect(mails).toEqual([{ endpoint: made.id }]);
  });
});

// The delivery as the worker runs it: its own loop, on a clock that stands still so that nothing else falls due.
const running = (fetch: typeof receiver.fetch, intervalMs: number) =>
  createWebhookDelivery({
    pool: w.fx.db.pool("worker"),
    keys,
    egress: { fetch, lookup: publicLookup },
    logger: createLogger({ secrets: [], stream: { write: () => undefined } }),
    intervalMs,
    now: () => worker.clock.at,
  });

const backlog = async (workspace: string, count: number) => {
  for (let n = 0; n < count; n += 1) await worker.emit(workspace, "post.created", post());
};

// One claim for each interval would need five intervals for twenty events of one endpoint.
describe("a backlog of the running delivery", () => {
  it("is drained within two intervals, never with more than four sends of the endpoint open", async () => {
    await makeEndpoint(w);
    await backlog(w.ws, 20);
    const open: (() => void)[] = [];
    let peak = 0;
    // Answers come a moment after the fourth request is open, so that a fifth would be seen beside them.
    const inFours: typeof receiver.fetch = async (request) => {
      await new Promise<void>((answer) => {
        peak = Math.max(peak, open.push(answer));
        if (open.length === 4)
          setTimeout(() => {
            for (const one of open.splice(0)) one();
          }, 50);
      });
      return receiver.fetch(request);
    };
    const delivery = running(inFours, 1_500);
    delivery.start();
    try {
      await vi.waitFor(() => expect(receiver.sent).toHaveLength(20), { timeout: 3_000 });
      expect(peak).toBe(4);
    } finally {
      await delivery.stop();
    }
  });

  it("is drained while the endpoint of another workspace hangs", async () => {
    await makeEndpoint(w, { url: "https://hangs.example.test/in" });
    await makeEndpoint(w, { workspace: w.other });
    await backlog(w.ws, 8);
    await backlog(w.other, 20);
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const oneHangs: typeof receiver.fetch = async (request) => {
      if (new URL(request.url).host === "hangs.example.test") await held;
      return receiver.fetch(request);
    };
    const delivery = running(oneHangs, 1_200);
    delivery.start();
    try {
      // The hung sends cost their claim one interval; the claims after it do not wait.
      await vi.waitFor(() => expect(receiver.sent).toHaveLength(20), { timeout: 3_600 });
    } finally {
      release();
      await delivery.stop();
    }
  });
});

describe("the sends a process holds", () => {
  it("returns from a turn while they hang, holds thirty-two at most and starts the next when one ends", async () => {
    // Nine endpoints over five workspaces, two in each but the last: a workspace's own eight is not met first.
    const workspaces = [
      w.ws,
      w.other,
      await makeWorkspace(w),
      await makeWorkspace(w),
      await makeWorkspace(w),
    ];
    for (const workspace of workspaces.flatMap((one) => [one, one]).slice(0, 9))
      await makeEndpoint(w, { workspace });
    for (const workspace of workspaces)
      for (let n = 0; n < 4; n += 1) await worker.emit(workspace, "post.created", post());
    const release = receiver.hold();
    const delivery = createWebhookDelivery({
      pool: w.fx.db.pool("worker"),
      keys,
      egress: { fetch: receiver.fetch, lookup: publicLookup },
      logger: createLogger({ secrets: [], stream: { write: () => undefined } }),
      now: () => worker.clock.at,
    });
    try {
      expect(await delivery.tick()).toBe(32);
      expect(await delivery.tick()).toBe(0);
      await vi.waitFor(() => expect(receiver.sent).toHaveLength(32));
    } finally {
      release({ status: 200 });
    }
    // The held sends end one by one, so the four that wait can be started by several turns.
    let started = 0;
    await vi.waitFor(async () => {
      started += await delivery.tick();
      expect(started).toBe(4);
    });
    await vi.waitFor(() => expect(receiver.sent).toHaveLength(36));
    // Each endpoint signs with its own secret, so a signature stands for one event sent to one endpoint.
    expect(new Set(receiver.sent.map((sent) => sent.headers["shoutory-signature"])).size).toBe(36);
  });
});
