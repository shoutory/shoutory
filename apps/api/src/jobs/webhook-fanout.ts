import { allowedPayload, SUBSCRIBABLE_EVENTS } from "@shoutory/core/events/catalog";
import { withSystem } from "@shoutory/db/context/system";
import type { AppPool } from "@shoutory/db/pool";
import { z } from "zod";
import type { OutboxHandlers } from "./outbox-relay.js";

const payloadSchema = z.record(z.string(), z.unknown());

interface FanoutOptions {
  readonly pool: AppPool;
  readonly now: () => number;
}

/** Plans the first delivery of an event to every endpoint of its workspace that lists it. */
export function webhookFanoutHandler({ pool, now }: FanoutOptions): OutboxHandlers[string] {
  return async (event) => {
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
  return Object.fromEntries(
    Object.entries(handlers).map(([type, handle]) => [
      type,
      SUBSCRIBABLE_EVENTS.includes(type) ? alongside(handle, fanout) : handle,
    ]),
  );
}
