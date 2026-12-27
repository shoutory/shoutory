import type { AttentionEvent } from "@shoutory/core/events/catalog";
import { instantText, nextOccurrences, QUEUE_LIMITS, type Slot } from "@shoutory/core/queue";
import { type AttentionCode, REASONS, reasonOf } from "@shoutory/core/reasons/catalog";
import { localOf } from "@shoutory/core/time";

export const EXPIRY_DAYS = 7;
const EMPTY_DAY_HORIZON_DAYS = 7;
const APPROVAL_WAIT_HOURS = 24;
const MAX_ITEMS = 50;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const NEEDS_RECONNECT = new Set(["needs_reconnect", "revoked_by_provider"]);

export interface AttentionInput {
  readonly now: Date;
  /** Undefined when the caller may not read channels: the channel rules then say nothing. */
  readonly channels: readonly { id: string; name: string; state: string }[] | undefined;
  readonly expiring: readonly { channel_id: string; access_expires_at: Date }[];
  readonly queues: readonly {
    id: string;
    name: string;
    tz: string;
    paused: boolean;
    slots: readonly Slot[];
    claimed: readonly Date[];
  }[];
  readonly approvals: readonly { post_id: string; title: string; created_at: Date }[];
  /** Posts waiting for an approval that nobody can give. */
  readonly unapprovable: readonly { post_id: string; title: string; created_at: Date }[];
  readonly needsPerson: readonly { post_id: string; title: string; updated_at: Date }[];
}

export interface AttentionItem {
  readonly event: AttentionEvent;
  readonly reason: AttentionCode;
  readonly fix: (typeof REASONS)[AttentionCode]["fix"];
  readonly subject: {
    readonly kind: "channel" | "queue" | "post";
    readonly id: string;
    readonly name: string;
  };
  /** An instant, or a calendar day in the queue's zone for an empty day. */
  readonly at: string | null;
  /** The zone a calendar day in `at` belongs to; null when `at` is an instant or absent. */
  readonly zone: string | null;
}

const item = (
  event: AttentionEvent,
  kind: AttentionItem["subject"]["kind"],
  id: string,
  name: string,
  at: string | null,
  zone: string | null = null,
): AttentionItem => {
  const reason = reasonOf(event);
  return { event, reason, fix: REASONS[reason].fix, subject: { kind, id, name }, at, zone };
};

function channelItems(input: AttentionInput): AttentionItem[] {
  if (input.channels === undefined) return [];
  const names = new Map(input.channels.map((channel) => [channel.id, channel.name]));
  const reconnect = input.channels
    .filter((channel) => NEEDS_RECONNECT.has(channel.state))
    .map((channel) => item("channel.needs_reconnect", "channel", channel.id, channel.name, null));
  const expiring = input.expiring
    .filter((row) => names.has(row.channel_id))
    .map((row) =>
      item(
        "channel.token_expiring",
        "channel",
        row.channel_id,
        names.get(row.channel_id) ?? "",
        row.access_expires_at.toISOString(),
      ),
    );
  return [...reconnect, ...expiring];
}

function emptyDays(queue: AttentionInput["queues"][number], now: Date): string[] {
  const from = instantText(now);
  const until = instantText(new Date(now.getTime() + EMPTY_DAY_HORIZON_DAYS * DAY_MS));
  const days = new Set(
    nextOccurrences(
      queue.slots,
      queue.tz,
      from,
      QUEUE_LIMITS.slots * (EMPTY_DAY_HORIZON_DAYS + 1),
      until,
    ).map((instant) => localOf(instant, queue.tz).date),
  );
  for (const claim of queue.claimed) days.delete(localOf(instantText(claim), queue.tz).date);
  return [...days].sort();
}

function queueItems(input: AttentionInput): AttentionItem[] {
  return input.queues
    .filter((queue) => !queue.paused)
    .flatMap((queue) =>
      emptyDays(queue, input.now).map((day) =>
        item("queue.day_empty", "queue", queue.id, queue.name, day, queue.tz),
      ),
    );
}

const requestItem = (event: AttentionEvent, request: AttentionInput["approvals"][number]) =>
  item(event, "post", request.post_id, request.title, request.created_at.toISOString());

// A post nobody can approve is told at once; one that only waits is told after a day.
function approvalItems(input: AttentionInput): AttentionItem[] {
  const limit = input.now.getTime() - APPROVAL_WAIT_HOURS * HOUR_MS;
  return [
    ...input.unapprovable.map((request) => requestItem("approval.nobody_can_decide", request)),
    ...input.approvals
      .filter((request) => request.created_at.getTime() < limit)
      .map((request) => requestItem("approval.waiting_overdue", request)),
  ];
}

const postItems = (input: AttentionInput): AttentionItem[] =>
  input.needsPerson.map((post) =>
    item("post.needs_a_person", "post", post.post_id, post.title, post.updated_at.toISOString()),
  );

/** The fixed rules that say what a person should look at, in a fixed order, at most 50 items. */
export function attentionOf(input: AttentionInput): AttentionItem[] {
  return [...channelItems(input), ...queueItems(input), ...approvalItems(input), ...postItems(input)].slice(
    0,
    MAX_ITEMS,
  );
}
