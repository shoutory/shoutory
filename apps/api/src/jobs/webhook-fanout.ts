import { allowedPayload, SUBSCRIBABLE_EVENTS } from "@shoutory/core/events/catalog";
import { withSystem } from "@shoutory/db/context/system";
import type { AppPool } from "@shoutory/db/pool";
import { z } from "zod";
import { nothingToDo, type OutboxHandler, type OutboxHandlers } from "./outbox-relay.js";

const payloadSchema = z.record(z.string(), z.unknown());

interface FanoutOptions {
  readonly pool: AppPool;
  readonly now: () => number;
}

// The events of a round that some active endpoint takes; an endpoint made after this answer takes the next ones.
const listenedOf =
  (pool: AppPool): NonNullable<OutboxHandler["wanted"]> =>
  async (events) => {
    const asked = events.filter((event) => event.workspaceId !== null);
    if (asked.length === 0) return new Set();
    const { rows } = await withSystem(pool, "ledger", (tx) =>
      tx.query<{ workspace_id: string; event_type: string }>(
        "SELECT workspace_id, event_type FROM app.webhook_listened($1, $2)",
        [asked.map((event) => event.workspaceId), asked.map((event) => event.type)],
      ),
    );
    const listened = new Set(rows.map((row) => `${row.workspace_id} ${row.event_type}`));
    const wanted = asked.filter((event) => listened.has(`${event.workspaceId} ${event.type}`));
    return new Set(wanted.map((event) => event.id));
  };

/** Plans the first delivery of an event to every endpoint of its workspace that lists it. */
export function webhookFanoutHandler({ pool, now }: FanoutOptions): OutboxHandler {
  const fanOut: OutboxHandler = async (event) => {
    if (event.workspaceId === null) return;
    const data = allowedPayload(event.type, payloadSchema.parse(event.payload));
    await withSystem(pool, "ledger", (tx) =>
      tx.query("SELECT app.webhook_fanout($1, $2, $3, $4::jsonb, $5, $6)", [
        event.workspaceId,
        event.id,
        event.type,
        JSON.stringify(data),
        event.createdAt,
        new Date(now()),
      ]),
    );
  };
  return Object.assign(fanOut, { wanted: listenedOf(pool) });
}

// A row has one handler per type, so both run side by side: neither waits for the other or is skipped by its failure,
// and the row is retried if either failed.
function alongside(first: OutboxHandlers[string], second: OutboxHandlers[string]): OutboxHandlers[string] {
  return async (event, signal) => {
    const done = await Promise.allSettled([first(event, signal), second(event, signal)]);
    const failed = done.find((result) => result.status === "rejected");
    if (failed) throw failed.reason;
  };
}

/** The handlers as given, with the fan-out added to every type an endpoint can list. */
export function addWebhookFanout(handlers: OutboxHandlers, fanout: OutboxHandlers[string]): OutboxHandlers {
  const withFanout = (handle: OutboxHandlers[string]) =>
    handle === nothingToDo ? fanout : alongside(handle, fanout);
  return Object.fromEntries(
    Object.entries(handlers).map(([type, handle]) => [
      type,
      SUBSCRIBABLE_EVENTS.includes(type) ? withFanout(handle) : handle,
    ]),
  );
}
