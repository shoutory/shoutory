// The events that put an item on a workspace's attention list.
export const ATTENTION_EVENTS = [
  "channel.token_expiring",
  "channel.needs_reconnect",
  "queue.day_empty",
  "approval.waiting_overdue",
  "post.needs_a_person",
] as const;
export type AttentionEvent = (typeof ATTENTION_EVENTS)[number];
