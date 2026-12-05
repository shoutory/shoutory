/** The connection states of a channel; the `channels.connection_state` check constraint lists the same six. */
export const CONNECTION_STATES = [
  "connected",
  "needs_reconnect",
  "disconnected",
  "revoked_by_provider",
  "disabled",
  "pending_confirmation",
] as const;

export type ConnectionState = (typeof CONNECTION_STATES)[number];
