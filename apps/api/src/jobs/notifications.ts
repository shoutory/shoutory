import { withSystem } from "@shoutory/db/context/system";
import type { AppPool } from "@shoutory/db/pool";
import type { OutboxHandlers } from "./outbox-relay.js";

// The outbox types that give a notification. One definer writes it, once for each person, from the row's own workspace.
const NOTIFYING_TYPES = [
  "approval.requested",
  "approval.decided",
  "approval.undone",
  "approval.admission_blocked",
  "approval.grant_revoked",
  "approval.invalidated",
  "approval.manifest_changed",
  "approval.withdrawn",
  "approval.no_eligible_approver",
  "operation.failed",
  "operation.late_evidence",
  "operation.missed",
] as const;

const STATE = "a state change the live stream reads from the outbox itself";
const COVERED = "covered by the notice job, which writes its own notice";
// The types that notify nobody, each with its reason. They are handled by doing nothing, so the relay marks them
// dispatched and none of them ends dead as a type with no handler.
export const IGNORED_TYPES: Readonly<Record<string, string>> = {
  "operation.admitted": STATE,
  "operation.claimed": STATE,
  "operation.dispatching": STATE,
  "operation.cancelled": STATE,
  "operation.pending": STATE,
  "operation.processing": STATE,
  "operation.provider_accepted": STATE,
  "operation.retry_wait": STATE,
  "operation.paused": STATE,
  "operation.reconciling": STATE,
  "operation.unknown_external_state": STATE,
  "operation.superseded_after_unknown_outcome": STATE,
  "post.rescheduled": STATE,
  "operation.unverified": COVERED,
  "operation.needs_human": COVERED,
  "operation.blocked_reconnect": COVERED,
  "approval.owner_override_used": "an audited override that the audit log already records",
};

export interface NotificationOptions {
  readonly pool: AppPool;
}

/** One handler for each type that notifies, and a handler that does nothing for each type that notifies nobody. */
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
    ...Object.fromEntries(NOTIFYING_TYPES.map((type) => [type, fanOut])),
    ...Object.fromEntries(Object.keys(IGNORED_TYPES).map((type) => [type, nothing])),
  };
}
