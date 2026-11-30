// The rules of a disconnect, with no I/O: which operations stand in its way, and what the person is shown before it.

// An operation in one of these states may be talking to the provider or waits for a person, so a disconnect is refused
// while one exists. Cancel and attest stay possible, which is how it is cleared.
const BLOCKING: ReadonlySet<string> = new Set([
  "claimed",
  "processing",
  "dispatching",
  "provider_accepted",
  "unknown_external_state",
  "reconciling",
  "needs_human",
  "unverified",
]);

/** The most rows of each list a preview or a refusal carries. */
export const LIST_BOUND = 200;

export interface ScheduledTarget {
  readonly variantId: string;
  readonly postId: string;
  readonly dueAt: string | null;
}

export interface OperationRow {
  readonly id: string;
  readonly state: string;
  readonly postId: string;
  readonly channelName: string;
}

export interface QueueUse {
  readonly id: string;
  readonly name: string;
}

export interface RecurrenceUse {
  readonly id: string;
  readonly name: string;
}

export interface DisconnectImpact {
  /** Posts scheduled for the channel, admitted or not; they wait for a reconnect and are kept. */
  readonly scheduled: readonly ScheduledTarget[];
  /** Operations that stop a disconnect now; each is cleared by cancelling or attesting it. */
  readonly blocking: readonly OperationRow[];
  /** Queues that serve the channel; they keep it and never stand in the way. */
  readonly queues: readonly QueueUse[];
  /** Active recurrence rules whose template is posted to the channel; they pause themselves when it is not connected. */
  readonly recurrences: readonly RecurrenceUse[];
  /** True when any list holds more than it shows. */
  readonly truncated: boolean;
  readonly canDisconnect: boolean;
}

export function impactOf(
  scheduled: readonly ScheduledTarget[],
  operations: readonly OperationRow[],
  queues: readonly QueueUse[],
  recurrences: readonly RecurrenceUse[],
): DisconnectImpact {
  const blocking = operations.filter((operation) => BLOCKING.has(operation.state));
  return {
    scheduled: scheduled.slice(0, LIST_BOUND),
    blocking: blocking.slice(0, LIST_BOUND),
    queues: queues.slice(0, LIST_BOUND),
    recurrences: recurrences.slice(0, LIST_BOUND),
    truncated: [scheduled, blocking, queues, recurrences].some((list) => list.length > LIST_BOUND),
    canDisconnect: blocking.length === 0,
  };
}
