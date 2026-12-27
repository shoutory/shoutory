/** Every state an operation can be in. A screen that words one maps them all, so a new state cannot go unworded. */
export const OPERATION_STATES = [
  "pending",
  "claimed",
  "processing",
  "dispatching",
  "provider_accepted",
  "retry_wait",
  "paused",
  "blocked_reconnect",
  "unknown_external_state",
  "reconciling",
  "needs_human",
  "unverified",
  "published",
  "failed",
  "cancelled",
  "missed",
  "superseded_after_unknown_outcome",
] as const;
export type OperationState = (typeof OPERATION_STATES)[number];
