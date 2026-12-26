import { randomUUID } from "node:crypto";
import { EgressError } from "@shoutory/provider-sdk/egress/errors";
import { expect, vi } from "vitest";
import { createWebhookDelivery } from "../../src/jobs/webhook-delivery.js";
import { webhookFanoutHandler } from "../../src/jobs/webhook-fanout.js";
import { createLogger } from "../../src/logging/logger.js";
import type { WebhookEgress } from "../../src/webhooks/address.js";
import { keys } from "../integration/auth/harness.js";
import { startWorld, type World } from "./public-posts-world.js";
import { addWorkspaceMember, seedOrganization, seedWorkspace } from "./tenancy.js";

// The world of the delivery tests: the app with webhook routes, a fake receiver behind its egress client, the two
// worker parts driven by hand on a clock the test moves, and the delivery rows as they are stored.

export interface Sent {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

type Answer = { status: number; body?: string; location?: string };

// The egress client refuses a redirect it was told not to follow, naming the host it was pointed to.
const redirectRefused = (url: string, status: number, location: string) =>
  new EgressError({
    class: "redirect_refused",
    host: new URL(url).hostname,
    status,
    locationHost: new URL(location).hostname,
  });

/** What the receiver did and will do: `hold` keeps every later request open until the returned release. */
export function fakeReceiver() {
  const sent: Sent[] = [];
  let answer: Answer = { status: 200 };
  let held: Promise<Answer> | undefined;
  const fetch: WebhookEgress["fetch"] = async (request) => {
    sent.push({ url: request.url, headers: request.headers ?? {}, body: String(request.body ?? "") });
    const given = held === undefined ? answer : await held;
    if (given.location !== undefined && request.followRedirects === false)
      throw redirectRefused(request.url, given.status, given.location);
    const body = new TextEncoder().encode(given.body ?? "");
    return { status: given.status, headers: {}, body, url: request.url };
  };
  return {
    sent,
    fetch,
    answer(next: Answer) {
      answer = next;
    },
    hold(): (released: Answer) => void {
      let release: (released: Answer) => void = () => undefined;
      held = new Promise<Answer>((resolve) => {
        release = resolve;
      });
      return (released) => {
        held = undefined;
        release(released);
      };
    },
    reset() {
      sent.length = 0;
      answer = { status: 200 };
      held = undefined;
    },
  };
}

export const publicLookup: WebhookEgress["lookup"] = async () => [{ address: "93.184.216.34", family: 4 }];

export async function startWebhookWorld() {
  const receiver = fakeReceiver();
  const w = await startWorld({ webhooks: { fetch: receiver.fetch, lookup: publicLookup } });
  return { w, receiver, worker: workerOf(w, { fetch: receiver.fetch, lookup: publicLookup }) };
}

export interface DeliveryRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly endpoint_id: string;
  readonly event_id: string;
  readonly event_type: string;
  readonly sequence: number;
  readonly attempt: number;
  readonly status: string;
  readonly class: string | null;
  readonly response_code: number | null;
  readonly response_excerpt: string | null;
  readonly data: Record<string, unknown>;
  readonly row: string;
}

// What the database holds, read past row security.
function storedIn(w: World) {
  const rows = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> =>
    w.fx.admin(async (a) => (await a.query(sql, params)).rows as T[]);

  const deliveries = (): Promise<DeliveryRow[]> =>
    rows<DeliveryRow>(
      `SELECT d.id, d.workspace_id, d.endpoint_id, d.event_id, d.event_type, d.sequence::int AS sequence,
         d.attempt::int AS attempt, d.status, d.class, d.response_code, d.response_excerpt, d.data,
         row_to_json(d)::text AS row
       FROM app.webhook_deliveries d ORDER BY d.sequence, d.endpoint_id, d.attempt`,
    );
  return { rows, deliveries };
}

// One outbox event handed to the fan-out, as the relay would; the same id again is a replay.
function emitterOf(w: World, now: () => number) {
  // The database stamps an outbox row once, so the time does not move with the delivery clock of a
  // test, and a replay of the row carries the same one.
  const stamped = new Map<string, string>();
  return async (workspaceId: string, type: string, payload: object, eventId: string = randomUUID()) => {
    const handler = webhookFanoutHandler({ pool: w.fx.db.pool("worker"), now });
    const createdAt = stamped.get(eventId) ?? new Date().toISOString();
    stamped.set(eventId, createdAt);
    const event = { id: eventId, type, workspaceId, payload, attempts: 1, createdAt };
    await handler(event, new AbortController().signal);
    return eventId;
  };
}

export function workerOf(w: World, egress: WebhookEgress) {
  const clock = { at: Date.now() };
  const now = () => clock.at;
  const logged: string[] = [];
  const logger = createLogger({ secrets: [], stream: { write: (line) => void logged.push(line) } });
  const { rows, deliveries } = storedIn(w);
  const emit = emitterOf(w, now);

  /** One turn of a delivery process of its own; the sends it starts keep running after it returns. */
  const tick = (): Promise<number> =>
    createWebhookDelivery({ pool: w.fx.db.pool("worker"), keys, egress, logger, now }).tick();

  /** A turn, and then the wait until every attempt that was due before it has its outcome. */
  const drain = async (): Promise<void> => {
    const waiting = await deliveries();
    const due =
      waiting.length === 0
        ? []
        : await rows<{ id: string }>(
            "SELECT id FROM app.webhook_deliveries WHERE status = 'pending' AND next_attempt_at <= $1",
            [new Date(clock.at)],
          );
    await tick();
    await vi.waitFor(async () => {
      const ids = new Set(due.map((row) => row.id));
      // A row a disable cancelled never gets an outcome, so it is not waited for.
      const open = (await deliveries()).filter(
        (row) => ids.has(row.id) && row.class === null && row.status === "pending",
      );
      expect(open).toEqual([]);
    });
  };

  return {
    clock,
    advance: (ms: number) => {
      clock.at += ms;
    },
    /** Up to the real time, so that what a request has just queued is due. */
    catchUp: () => {
      clock.at = Math.max(clock.at, Date.now());
    },
    logged,
    rows,
    deliveries,
    emit,
    tick,
    drain,
  };
}

export interface Endpoint {
  readonly id: string;
  readonly secret: string;
  readonly version: number;
}

export async function makeEndpoint(
  w: World,
  o: { workspace?: string; events?: string[]; url?: string } = {},
): Promise<Endpoint> {
  const workspace = o.workspace ?? w.ws;
  const who = workspace === w.ws ? w.owner : w.foreign;
  const answer = await w.fx.request(`/api/v1/workspaces/${workspace}/webhook-endpoints`, {
    method: "POST",
    headers: { cookie: who.cookie },
    body: {
      url: o.url ?? "https://hooks.example.test/in",
      event_types: o.events ?? ["post.created"],
    },
  });
  expect(answer.status).toBe(201);
  return ((await answer.json()) as { data: Endpoint }).data;
}

/** A further workspace, in an organization of its own, whose endpoints the foreign user can make. */
export async function makeWorkspace(w: World): Promise<string> {
  const workspace = await seedWorkspace(w.fx, await seedOrganization(w.fx, w.foreign.id));
  await addWorkspaceMember(w.fx, workspace, w.foreign.id, "owner");
  return workspace;
}

export const dropEndpoints = (w: World) => w.fx.admin((a) => a.query("DELETE FROM app.webhook_endpoints"));

export const endpointRow = async (w: World, id: string) =>
  w.fx.admin(
    async (a) =>
      (
        await a.query(
          "SELECT status, consecutive_failures::int AS failures, version::int AS version FROM app.webhook_endpoints WHERE id = $1",
          [id],
        )
      ).rows[0] as { status: string; failures: number; version: number } | undefined,
  );

export const post = () => ({ post_id: randomUUID(), state: "draft" });

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
/** When each automatic attempt is due, counted from the first. */
export const SCHEDULE = [0, 30 * SECOND, 2 * MINUTE, 10 * MINUTE, HOUR, 6 * HOUR, 24 * HOUR];
