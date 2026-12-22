import { NOTIFYING_EVENT_TYPES, OUTBOX_EVENT_TYPES } from "@shoutory/core/events/catalog";
import { withSystem } from "@shoutory/db/context/system";
import type { AppPool } from "@shoutory/db/pool";
import type { OutboxHandlers } from "./outbox-relay.js";

// The types that notify nobody are handled by doing nothing, so the relay marks them dispatched and none of them ends
// dead as a type with no handler.
export const SILENT_TYPES: readonly string[] = OUTBOX_EVENT_TYPES.filter(
  (type) => !NOTIFYING_EVENT_TYPES.includes(type),
);

interface NotificationOptions {
  readonly pool: AppPool;
}

/** One handler for each catalogue type that notifies, and a handler that does nothing for each that notifies nobody. */
export function notificationHandlers({ pool }: NotificationOptions): OutboxHandlers {
  const fanOut: OutboxHandlers[string] = async (event) => {
    await withSystem(pool, "ledger", (tx) =>
      tx.query("SELECT app.notification_fan_out($1, $2, $3, $4::jsonb) AS written", [
        event.type,
        event.id,
        event.workspaceId,
        JSON.stringify(event.payload),
      ]),
    );
  };
  const nothing: OutboxHandlers[string] = async () => undefined;
  return {
    ...Object.fromEntries(NOTIFYING_EVENT_TYPES.map((type) => [type, fanOut])),
    ...Object.fromEntries(SILENT_TYPES.map((type) => [type, nothing])),
  };
}
