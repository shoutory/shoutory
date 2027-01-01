// The one list of events of the product. In-app notices, email, chat targets, webhooks and the attention list all read
// it, so a new event reaches every place at once. The name of an event is the type of its outbox row; the outcome or the
// kind it concerns travels in the payload. An entry with `outbox: false` is worked out when a list is read and no row is
// ever written for it.
export type EventFeed = "webhook" | "bell" | "email" | "chat" | "attention";

export interface EventEntry {
  readonly name: string;
  readonly version: 1;
  readonly group: "operation" | "approval" | "post" | "channel" | "attention" | "notice";
  readonly feeds: readonly EventFeed[];
  /** Whether an endpoint may list the event; the rows of `webhook_event_types` are exactly these. */
  readonly subscribable: boolean;
  readonly outbox: boolean;
  /** The only payload fields a webhook body may carry: ids, states, reasons and times, never a token or a link. */
  readonly fields: readonly string[];
}

const OPERATION_FIELDS = [
  "operation_id",
  "kind",
  "from",
  "to",
  "post_id",
  "variant_id",
  "channel_id",
  "reason",
] as const;
const APPROVAL_FIELDS = ["request_id", "post_id", "kind", "outcome", "reason", "variant_id"] as const;
const POST_FIELDS = ["post_id", "variant_id", "operation_id", "channel_id", "state", "reason"] as const;
// The end of an edit or a delete is written from its operation, so its row also says which move that was.
const ENDED_CHANGE_FIELDS = [...POST_FIELDS, "kind", "from", "to"] as const;
const CHANNEL_FIELDS = ["channel_id", "state", "reason"] as const;

const NOTIFY: readonly EventFeed[] = ["bell", "email", "chat"];
const row = <Name extends string>(
  name: Name,
  group: EventEntry["group"],
  fields: readonly string[],
  options: { feeds?: readonly EventFeed[]; subscribable?: boolean; outbox?: boolean } = {},
): EventEntry & { readonly name: Name } => {
  const subscribable = options.subscribable ?? false;
  return {
    name,
    version: 1,
    group,
    feeds: [...(subscribable ? (["webhook"] as const) : []), ...(options.feeds ?? [])],
    subscribable,
    outbox: options.outbox ?? true,
    fields,
  };
};
const operation = (state: string, options: Parameters<typeof row>[3] = {}) =>
  row(`operation.${state}`, "operation", OPERATION_FIELDS, options);
const approval = <Name extends string>(name: Name, options: Parameters<typeof row>[3] = {}) =>
  row(`approval.${name}`, "approval", APPROVAL_FIELDS, options);
const post = <Name extends string>(name: Name, options: Parameters<typeof row>[3] = {}) =>
  row(`post.${name}`, "post", POST_FIELDS, options);
const endedChange = <Name extends string>(name: Name, options: Parameters<typeof row>[3] = {}) =>
  row(`post.${name}`, "post", ENDED_CHANGE_FIELDS, options);
const channel = <Name extends string>(name: Name, options: Parameters<typeof row>[3] = {}) =>
  row(`channel.${name}`, "channel", CHANNEL_FIELDS, options);

// The events that put an item on a workspace's attention list.
const ATTENTION = [
  channel("needs_reconnect", { subscribable: true, feeds: ["attention"] }),
  channel("token_expiring", { feeds: ["attention"], outbox: false }),
  row("queue.day_empty", "attention", [], { feeds: ["attention"], outbox: false }),
  approval("waiting_overdue", { feeds: ["attention"], outbox: false }),
  approval("nobody_can_decide", { feeds: ["attention"], outbox: false }),
  post("needs_a_person", { feeds: ["attention"], outbox: false }),
] as const;
export type AttentionEvent = (typeof ATTENTION)[number]["name"];

export const EVENT_CATALOG: readonly EventEntry[] = [
  operation("published", { subscribable: true }),
  operation("failed", { subscribable: true, feeds: NOTIFY }),
  operation("cancelled", { subscribable: true }),
  operation("missed", { subscribable: true, feeds: NOTIFY }),
  operation("superseded_after_unknown_outcome", { subscribable: true }),
  operation("needs_human", { subscribable: true }),
  operation("unknown_external_state", { subscribable: true }),
  operation("unverified", { subscribable: true }),
  operation("late_evidence", { feeds: NOTIFY }),
  ...[
    "admitted",
    "claimed",
    "dispatching",
    "pending",
    "processing",
    "provider_accepted",
    "retry_wait",
    "paused",
    "reconciling",
    "blocked_reconnect",
  ].map((state) => operation(state)),
  approval("requested", { subscribable: true, feeds: NOTIFY }),
  // A decision through a link a member copied also names that member.
  row("approval.decided", "approval", [...APPROVAL_FIELDS, "handed_by"], {
    subscribable: true,
    feeds: NOTIFY,
  }),
  ...[
    "undone",
    "admission_blocked",
    "grant_revoked",
    "invalidated",
    "manifest_changed",
    "withdrawn",
    "no_eligible_approver",
  ].map((name) => approval(name, { feeds: NOTIFY })),
  post("created", { subscribable: true }),
  post("scheduled", { subscribable: true }),
  post("partially_published", { subscribable: true }),
  endedChange("edit_published", { subscribable: true }),
  endedChange("edit_failed", { subscribable: true, feeds: NOTIFY }),
  endedChange("deleted", { subscribable: true }),
  endedChange("delete_failed", { subscribable: true, feeds: NOTIFY }),
  post("rescheduled"),
  // "Publish now" waits for its Undo: the worker wakes admission for the moment it ends. Nobody is told.
  post("send_waiting"),
  // A client's hold, told to the people of the post; an endpoint does not hear of it.
  post("held_by_client", { feeds: NOTIFY }),
  channel("connected", { subscribable: true }),
  channel("updated", { subscribable: true }),
  channel("disconnected", { subscribable: true }),
  ...ATTENTION,
  // Told to people only: an endpoint never hears of one being switched off.
  row("webhook.disabled", "notice", ["endpoint_id"], { feeds: NOTIFY }),
  // A stored AI key its provider refused; only people who manage settings hear of it.
  row("ai.key_failing", "notice", ["credential_id"], { feeds: NOTIFY }),
  // Notices that a sweep finds by itself; no outbox row announces them.
  ...[
    "media.held",
    "post.draft_aging",
    "feed.failing",
    "notification_target.failing",
    "channel.at_risk",
    "approval.reminder",
  ].map((name) => row(name, "notice", [], { feeds: NOTIFY, outbox: false })),
  // A published post is told to its author alone, so no team chat hears of it.
  row("post.published_notice", "notice", [], { feeds: ["bell", "email"], outbox: false }),
];

const BY_NAME = new Map(EVENT_CATALOG.map((entry) => [entry.name, entry]));

export const SUBSCRIBABLE_EVENTS: readonly string[] = EVENT_CATALOG.filter((entry) => entry.subscribable).map(
  (entry) => entry.name,
);

/** The outbox types a handler of the notification relay has to answer: one per outbox-backed entry. */
export const OUTBOX_EVENT_TYPES: readonly string[] = EVENT_CATALOG.filter((entry) => entry.outbox).map(
  (entry) => entry.name,
);

/** The outbox types that put a notice in front of people. */
export const NOTIFYING_EVENT_TYPES: readonly string[] = EVENT_CATALOG.filter(
  (entry) => entry.outbox && entry.feeds.includes("bell"),
).map((entry) => entry.name);

/** The payload of an event cut down to the fields its entry allows. */
export function allowedPayload(
  name: string,
  payload: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const fields = BY_NAME.get(name)?.fields ?? [];
  return Object.fromEntries(Object.entries(payload).filter(([key]) => fields.includes(key)));
}
