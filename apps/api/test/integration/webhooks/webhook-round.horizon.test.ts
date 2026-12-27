import { randomUUID } from "node:crypto";
import { NOTIFYING_EVENT_TYPES, SUBSCRIBABLE_EVENTS } from "@shoutory/core/events/catalog";
import { ensureOutboxLeaf } from "@shoutory/db/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createOutboxRelay, nothingToDo } from "../../../src/jobs/outbox-relay.js";
import { addWebhookFanout, webhookFanoutHandler } from "../../../src/jobs/webhook-fanout.js";
import { createLogger } from "../../../src/logging/logger.js";
import type { World } from "../../support/public-posts-world.js";
import { makeEndpoint, startWebhookWorld } from "../../support/webhook-world.js";

// What a round of the general relay costs for events no endpoint of their workspace takes.
const [TYPE, OTHER_TYPE] = SUBSCRIBABLE_EVENTS.filter((type) => !NOTIFYING_EVENT_TYPES.includes(type)) as [
  string,
  string,
];
const NOTIFIES = SUBSCRIBABLE_EVENTS.find((type) => NOTIFYING_EVENT_TYPES.includes(type)) as string;

let w: World;
beforeAll(async () => {
  ({ w } = await startWebhookWorld());
}, 120_000);
afterAll(() => w.fx.close());

const sql = (text: string, params: unknown[] = []) => w.fx.admin((a) => a.query(text, params));
beforeEach(async () => {
  await sql("DELETE FROM app.webhook_deliveries");
  await sql("DELETE FROM app.webhook_endpoints");
  await sql("DELETE FROM app.outbox");
});

const plant = async (type: string, workspace = w.ws) => {
  await w.fx.admin((a) => ensureOutboxLeaf(a, new Date()));
  const made = await sql(
    // xid 1 lies below any visibility horizon, so another file's open transaction cannot hold the row back.
    `INSERT INTO app.outbox (id, created_at, xid, workspace_id, type, payload)
       VALUES ($1, now(), '1'::xid8, $2, $3, '{}') RETURNING id`,
    [randomUUID(), workspace, type],
  );
  return made.rows[0].id as string;
};
const ended = async () =>
  (await sql("SELECT count(*)::int AS n FROM app.outbox WHERE dispatched_at IS NOT NULL")).rows[0]
    .n as number;
const delivered = async () =>
  (await sql("SELECT event_id FROM app.webhook_deliveries ORDER BY event_id")).rows.map(
    (one) => one.event_id,
  );

// Every statement the relay sends; `on` may act, or fail, before one of them runs.
function watched(on: (text: string) => Promise<void> = async () => undefined) {
  const sent: string[] = [];
  const real = w.fx.db.pool("worker");
  const pool = new Proxy(real, {
    get(target, key) {
      if (key !== "connect") return Reflect.get(target, key);
      return async () => {
        const client = await target.connect();
        return new Proxy(client, {
          get(held, name) {
            const value = Reflect.get(held, name);
            if (name !== "query") return typeof value === "function" ? value.bind(held) : value;
            return async (text: string, params?: unknown[]) => {
              await on(text);
              sent.push(text);
              return held.query(text, params);
            };
          },
        });
      };
    },
  });
  const count = (part: string) => sent.filter((text) => text.includes(part)).length;
  return { pool, count };
}
const work = (seen: ReturnType<typeof watched>) => ({
  asked: seen.count("app.webhook_listened("),
  fanned: seen.count("app.webhook_fanout("),
  together: seen.count("app.outbox_mark_set("),
  alone: seen.count("app.outbox_mark("),
});

// The handlers as the worker wires them: a silent type gets the fan-out alone, a notifying one both.
function relay(pool: ReturnType<typeof watched>["pool"], noticed: string[] = []) {
  const handlers = addWebhookFanout(
    {
      [TYPE]: nothingToDo,
      [OTHER_TYPE]: nothingToDo,
      [NOTIFIES]: async (event) => void noticed.push(event.id),
    },
    webhookFanoutHandler({ pool, now: Date.now }),
  );
  const logger = createLogger({ secrets: [], stream: { write: () => undefined } });
  return createOutboxRelay({ pool, handlers, logger });
}

describe("a round of events no endpoint takes", () => {
  it("costs one question and one mark for the round", async () => {
    for (let n = 0; n < 5; n++) await plant(n % 2 ? TYPE : OTHER_TYPE);
    const seen = watched();
    expect(await relay(seen.pool).tick()).toBe(5);
    expect(work(seen)).toEqual({ asked: 1, fanned: 0, together: 1, alone: 0 });
    expect(await ended()).toBe(5);
  });

  it.each([
    ["an endpoint of another workspace", { workspace: "other" }],
    ["an endpoint for another type", { events: [OTHER_TYPE] }],
    ["a disabled endpoint", { disabled: true }],
  ] as const)(
    "is not changed by %s",
    async (_name, how: { workspace?: string; events?: readonly string[]; disabled?: boolean }) => {
      const workspace = how.workspace ? w.other : w.ws;
      await makeEndpoint(w, { workspace, events: [...(how.events ?? [TYPE])] });
      if (how.disabled) await sql("UPDATE app.webhook_endpoints SET status = 'disabled_by_user'");
      await plant(TYPE);
      const seen = watched();
      expect(await relay(seen.pool).tick()).toBe(1);
      expect(work(seen)).toEqual({ asked: 1, fanned: 0, together: 1, alone: 0 });
      expect(await delivered()).toEqual([]);
    },
  );

  it("keeps the notice of an event that also notifies", async () => {
    const id = await plant(NOTIFIES);
    for (let n = 0; n < 3; n++) await plant(TYPE);
    const seen = watched();
    const noticed: string[] = [];
    expect(await relay(seen.pool, noticed).tick()).toBe(4);
    expect(noticed).toEqual([id]);
    expect(work(seen)).toEqual({ asked: 1, fanned: 1, together: 1, alone: 1 });
  });
});

describe("the question of a round", () => {
  it("lets an event with an endpoint be fanned out once, beside one without", async () => {
    await makeEndpoint(w, { events: [TYPE] });
    const id = await plant(TYPE);
    await plant(OTHER_TYPE);
    const seen = watched();
    const one = relay(seen.pool);
    expect(await one.tick()).toBe(2);
    expect(await one.tick()).toBe(0);
    expect(work(seen)).toEqual({ asked: 1, fanned: 1, together: 1, alone: 1 });
    expect(await delivered()).toEqual([id]);
  });

  it("leaves an endpoint made after it to the next events", async () => {
    await plant(TYPE);
    let made = false;
    const seen = watched(async (text) => {
      if (made || !text.includes("app.outbox_mark")) return;
      made = true;
      await makeEndpoint(w, { events: [TYPE] });
    });
    const one = relay(seen.pool);
    await one.tick();
    expect(await delivered()).toEqual([]);
    const next = await plant(TYPE);
    await one.tick();
    expect(await delivered()).toEqual([next]);
    expect(work(seen)).toMatchObject({ asked: 2, fanned: 1 });
  });

  it("marks nothing when it fails", async () => {
    for (let n = 0; n < 3; n++) await plant(TYPE);
    const seen = watched(async (text) => {
      if (text.includes("app.webhook_listened(")) throw new Error("planted failure");
    });
    await expect(relay(seen.pool).tick()).rejects.toThrow("planted failure");
    expect(await ended()).toBe(0);
  });
});
