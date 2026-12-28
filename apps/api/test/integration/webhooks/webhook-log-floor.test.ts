import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { User, World } from "../../support/public-posts-world.js";
import {
  dropEndpoints,
  type fakeReceiver,
  makeEndpoint,
  post,
  startWebhookWorld,
  type workerOf,
} from "../../support/webhook-world.js";

// The delivery log and "send again": another workspace's rows are not there, and a second press or a retry that
// already waits never makes the receiver get the event twice.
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

const base = (workspace: string, endpoint: string) =>
  `/api/v1/workspaces/${workspace}/webhook-endpoints/${endpoint}/deliveries`;
const list = (who: User, workspace: string, endpoint: string) =>
  w.fx.request(base(workspace, endpoint), { headers: { cookie: who.cookie } });
const redeliver = (
  endpoint: string,
  delivery: string,
  key: string = randomUUID(),
  who: User = w.owner,
  workspace = w.ws,
) =>
  w.fx.request(`${base(workspace, endpoint)}/${delivery}/redeliver`, {
    method: "POST",
    headers: { cookie: who.cookie, "idempotency-key": key },
    body: {},
  });
const answerOf = async (answer: Response) => {
  const body = (await answer.json()) as { error?: { code: string; details?: { reason?: string } } };
  return [answer.status, body.error?.details?.reason ?? body.error?.code];
};

// One event sent to one endpoint of the workspace, delivered unless the receiver was told otherwise.
async function sentEvent(workspace = w.ws) {
  const endpoint = await makeEndpoint(w, { workspace });
  worker.catchUp();
  await worker.emit(workspace, "post.created", post());
  await worker.drain();
  const row = (await worker.deliveries()).find((found) => found.endpoint_id === endpoint.id);
  return { endpoint, delivery: row?.id ?? randomUUID(), event: row?.event_id, sequence: row?.sequence };
}

describe("the delivery log of another workspace", () => {
  it("answers a foreign endpoint as a missing one, and its own endpoint with its rows only", async () => {
    const mine = await sentEvent();
    const theirs = await sentEvent(w.other);
    const own = await list(w.owner, w.ws, mine.endpoint.id);
    expect(own.status).toBe(200);
    expect(((await own.json()) as { data: { id: string }[] }).data.map((row) => row.id)).toEqual([
      mine.delivery,
    ]);
    const cross = await answerOf(await list(w.owner, w.ws, theirs.endpoint.id));
    expect(cross).toEqual(await answerOf(await list(w.owner, w.ws, randomUUID())));
    expect(cross[0]).toBe(404);
  });

  it.each([
    ["a delivery of another workspace under an endpoint of this one", "mine", "theirs"],
    ["an endpoint and a delivery of another workspace", "theirs", "theirs"],
    ["a delivery of another endpoint of this workspace", "mine", "second"],
  ])("never sends %s again", async (_name, endpointOf, deliveryOf) => {
    const planted = { mine: await sentEvent(), theirs: await sentEvent(w.other), second: await sentEvent() };
    const before = (await worker.deliveries()).length;
    receiver.reset();
    const answer = await redeliver(
      planted[endpointOf as keyof typeof planted].endpoint.id,
      planted[deliveryOf as keyof typeof planted].delivery,
    );
    expect(await answerOf(answer)).toEqual([404, "not_found"]);
    await worker.drain();
    expect([(await worker.deliveries()).length, receiver.sent.length]).toEqual([before, 0]);
    // The route does send an own delivery again, so the refusal above is about whose it was.
    expect((await redeliver(planted.second.endpoint.id, planted.second.delivery)).status).toBe(202);
  });
});

describe("sending an event again", () => {
  it("queues one manual attempt of the same event, once for a repeated key, and refuses a second one while it waits", async () => {
    const mine = await sentEvent();
    receiver.reset();
    const key = randomUUID();
    const first = await redeliver(mine.endpoint.id, mine.delivery, key);
    expect(first.status).toBe(202);
    const repeat = await redeliver(mine.endpoint.id, mine.delivery, key);
    expect(repeat.status).toBe(202);
    expect(await answerOf(await redeliver(mine.endpoint.id, mine.delivery))).toEqual([
      409,
      "already_waiting",
    ]);
    worker.catchUp();
    await worker.drain();
    expect(receiver.sent).toHaveLength(1);
    expect((await worker.deliveries()).map((row) => [row.event_id, row.sequence, row.attempt])).toEqual([
      [mine.event, mine.sequence, 1],
      [mine.event, mine.sequence, 2],
    ]);
  });

  it("queues one of two presses made at once", async () => {
    const mine = await sentEvent();
    receiver.reset();
    const both = await Promise.all([
      redeliver(mine.endpoint.id, mine.delivery),
      redeliver(mine.endpoint.id, mine.delivery),
    ]);
    expect(both.map((answer) => answer.status).sort()).toEqual([202, 409]);
    worker.catchUp();
    await worker.drain();
    expect(receiver.sent).toHaveLength(1);
  });

  it("beside a waiting retry sends once, and the success ends the retry", async () => {
    receiver.answer({ status: 500 });
    const mine = await sentEvent();
    receiver.reset();
    expect((await redeliver(mine.endpoint.id, mine.delivery)).status).toBe(202);
    worker.catchUp();
    await worker.drain();
    expect(receiver.sent).toHaveLength(1);
    worker.advance(30_000);
    await worker.drain();
    expect(receiver.sent).toHaveLength(1);
    expect((await worker.deliveries()).filter((row) => row.status === "pending")).toEqual([]);
  });
});

describe("sending again through an endpoint that is off", () => {
  it("is refused for an endpoint that is switched off", async () => {
    const mine = await sentEvent();
    receiver.reset();
    await worker.rows("UPDATE app.webhook_endpoints SET status = 'disabled_by_user' WHERE id = $1", [
      mine.endpoint.id,
    ]);
    expect(await answerOf(await redeliver(mine.endpoint.id, mine.delivery))).toEqual([
      409,
      "webhook_wrong_state",
    ]);
    await worker.drain();
    expect(receiver.sent).toEqual([]);
  });
});

interface Page {
  data: { sequence: number }[];
  meta: { next_cursor: string | null };
}
const lastResponseOf = async (endpoint: string) => {
  const answer = await w.fx.request(`/api/v1/workspaces/${w.ws}/webhook-endpoints/${endpoint}`, {
    headers: { cookie: w.owner.cookie },
  });
  return ((await answer.json()) as { data: { last_response: unknown } }).data.last_response;
};

describe("a cursor of an endpoint's log", () => {
  it("is refused on the log of another endpoint", async () => {
    const [first, second] = [await makeEndpoint(w), await makeEndpoint(w)];
    worker.catchUp();
    for (let i = 0; i < 2; i += 1) await worker.emit(w.ws, "post.created", post());
    await worker.drain();
    const owner = { headers: { cookie: w.owner.cookie } };
    const page = (await (await w.fx.request(`${base(w.ws, first.id)}?limit=1`, owner)).json()) as Page;
    const cursor = String(page.meta.next_cursor);
    const on = (endpoint: string) => w.fx.request(`${base(w.ws, endpoint)}?limit=1&cursor=${cursor}`, owner);
    expect((await on(first.id)).status).toBe(200);
    const refused = await on(second.id);
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ error: { details: { target: "cursor" } } });
  });

  it("reaches its second page when the ids are written in capitals", async () => {
    const endpoint = await makeEndpoint(w);
    worker.catchUp();
    for (let i = 0; i < 2; i += 1) await worker.emit(w.ws, "post.created", post());
    await worker.drain();
    const owner = { headers: { cookie: w.owner.cookie } };
    const log = `${base(w.ws.toUpperCase(), endpoint.id.toUpperCase())}?limit=1`;
    const first = (await (await w.fx.request(log, owner)).json()) as Page;
    const next = await w.fx.request(`${log}&cursor=${first.meta.next_cursor}`, owner);
    expect(next.status).toBe(200);
    expect(((await next.json()) as Page).data.map((row) => row.sequence)).toEqual([1]);
  });
});

describe("sends of one instant", () => {
  it("are listed once each, page by page", async () => {
    const endpoint = await makeEndpoint(w);
    worker.catchUp();
    for (let i = 0; i < 3; i += 1) await worker.emit(w.ws, "post.created", post());
    await worker.drain();
    await w.fx.admin((a) =>
      a.query("UPDATE app.webhook_deliveries SET event_created_at = now() WHERE endpoint_id = $1", [
        endpoint.id,
      ]),
    );
    const seen: number[] = [];
    let cursor: string | null = null;
    do {
      const query = new URLSearchParams({ limit: "1", ...(cursor === null ? {} : { cursor }) });
      const answer = await w.fx.request(`${base(w.ws, endpoint.id)}?${query}`, {
        headers: { cookie: w.owner.cookie },
      });
      const page = (await answer.json()) as Page;
      seen.push(...page.data.map((row) => row.sequence));
      cursor = page.meta.next_cursor;
    } while (cursor !== null && seen.length < 6);
    expect(seen.toSorted()).toEqual([1, 2, 3]);
  });
});

describe("what an endpoint shows of its sends", () => {
  it("lists them newest first, page by page, and gives the newest answer with the endpoint", async () => {
    const endpoint = await makeEndpoint(w);
    expect(await lastResponseOf(endpoint.id)).toBeNull();
    worker.catchUp();
    for (let i = 0; i < 3; i += 1) await worker.emit(w.ws, "post.created", post());
    await worker.drain();
    const seen: number[][] = [];
    let cursor: string | null = null;
    do {
      const query = new URLSearchParams({ limit: "2", ...(cursor === null ? {} : { cursor }) });
      const answer = await w.fx.request(`${base(w.ws, endpoint.id)}?${query}`, {
        headers: { cookie: w.owner.cookie },
      });
      const page = (await answer.json()) as Page;
      seen.push(page.data.map((row) => row.sequence));
      cursor = page.meta.next_cursor;
    } while (cursor !== null && seen.length < 4);
    expect(seen).toEqual([[3, 2], [1]]);
    expect(await lastResponseOf(endpoint.id)).toMatchObject({ class: "delivered", status: 200 });
  });

  it("gives the answer of the attempt made last, though its event is older than another one's", async () => {
    const older = await sentEvent();
    worker.catchUp();
    await worker.emit(w.ws, "post.created", post());
    await worker.drain();
    receiver.answer({ status: 400 });
    expect((await redeliver(older.endpoint.id, older.delivery)).status).toBe(202);
    worker.catchUp();
    await worker.drain();
    expect(await lastResponseOf(older.endpoint.id)).toMatchObject({ class: "client_error", status: 400 });
  });

  it("plans and counts nothing for a repeat that fails, and records who asked for it", async () => {
    receiver.answer({ status: 500 });
    const mine = await sentEvent();
    expect((await redeliver(mine.endpoint.id, mine.delivery)).status).toBe(202);
    worker.catchUp();
    await worker.drain();
    expect((await worker.deliveries()).map((row) => [row.attempt, row.status])).toEqual([
      [1, "failed"],
      [2, "pending"],
      [3, "failed"],
    ]);
    const [endpoint] = await worker.rows<{ n: number }>(
      "SELECT consecutive_failures AS n FROM app.webhook_endpoints WHERE id = $1",
      [mine.endpoint.id],
    );
    expect(endpoint?.n).toBe(0);
    const audit = await worker.rows<{ actor_ref: string }>(
      "SELECT actor_ref FROM app.audit_logs WHERE action = 'webhook_delivery.redelivered' AND resource_id = $1",
      [mine.endpoint.id],
    );
    expect(audit).toEqual([{ actor_ref: w.owner.id }]);
  });
});

// Last, because it uses up what the workspace may send for five minutes.
describe("the sends a workspace asks for", () => {
  it("counts tests and repeats together and refuses the one past 60 in 300 s", async () => {
    await worker.rows("DELETE FROM app.rate_buckets WHERE scope LIKE 'webhook\\_%'");
    const made = [];
    for (let i = 0; i < 7; i += 1) made.push(await makeEndpoint(w));
    worker.catchUp();
    await worker.emit(w.ws, "post.created", post());
    await worker.drain();
    const rows = await worker.deliveries();
    const started = Date.now();
    let accepted = 0;
    for (const endpoint of made) {
      const row = rows.find((found) => found.endpoint_id === endpoint.id);
      expect((await redeliver(endpoint.id, row?.id ?? randomUUID())).status).toBe(202);
      accepted += 1;
    }
    let refused: Response | undefined;
    for (let i = 0; refused === undefined && i < 63; i += 1) {
      const answer = await w.fx.request(
        `/api/v1/workspaces/${w.ws}/webhook-endpoints/${made[i % made.length]?.id}/test`,
        { method: "POST", headers: { cookie: w.owner.cookie }, body: {} },
      );
      if (answer.status === 429) refused = answer;
      else accepted += 1;
    }
    expect(refused?.status).toBe(429);
    expect(Number(refused?.headers.get("retry-after"))).toBeGreaterThan(0);
    // One more is let through for every five seconds the calls took.
    expect(accepted).toBeGreaterThanOrEqual(60);
    expect(accepted).toBeLessThanOrEqual(60 + Math.floor((Date.now() - started) / 5000));
  });
});
