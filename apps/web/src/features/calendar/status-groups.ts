import { type Facts, TERMINAL } from "../posts/post-facts";
import type { CalendarItem } from "./calendar-data";

// The status filter of the calendar: each group is the set of API states it sends. `cancelled` is in no group and shows
// under All only. The groups and `cancelled` together are the 24 states of the calendar read.
export const STATUS_GROUPS = {
  scheduled: [
    "needs_approval",
    "approved",
    "scheduled",
    "held",
    "in_progress",
    "pending",
    "claimed",
    "processing",
    "dispatching",
    "provider_accepted",
    "reconciling",
    "retry_wait",
    "paused",
  ],
  draft: ["draft"],
  published: ["published", "settled"],
  attention: [
    "blocked_reconnect",
    "unknown_external_state",
    "needs_human",
    "unverified",
    "failed",
    "missed",
    "superseded_after_unknown_outcome",
  ],
} as const;
export type StatusGroup = keyof typeof STATUS_GROUPS;
export const GROUP_KEYS = Object.keys(STATUS_GROUPS) as StatusGroup[];

/** The `states` query value of a group; `null` (All) sends none. */
export const statesOf = (group: StatusGroup | null): string | null =>
  group === null ? null : STATUS_GROUPS[group].join(",");

const ATTENTION: ReadonlySet<string> = new Set(STATUS_GROUPS.attention);
/** A target that needs a person: it carries the ring. */
export const needsAttention = (item: CalendarItem): boolean =>
  ATTENTION.has(item.state) || item.hold_reason !== null;

const FINISHED: ReadonlySet<string> = new Set([...STATUS_GROUPS.published, ...TERMINAL]);
/** A target that may still go out, so a broken channel is something to mend for it. */
export const awaitsSending = (item: CalendarItem): boolean => !FINISHED.has(item.state);

// The schedule states that are not an operation state, and the operation state each reads as in the status words.
const AS_OPERATION: Readonly<Record<string, string | null>> = {
  draft: null,
  needs_approval: null,
  approved: null,
  scheduled: null,
  held: null,
  in_progress: "processing",
  settled: "published",
};

/** What the status words need to know about an item. */
export function factsOfItem(item: CalendarItem): Facts {
  const mapped = Object.hasOwn(AS_OPERATION, item.state) ? (AS_OPERATION[item.state] ?? null) : item.state;
  const waiting = item.state === "held" ? "scheduled" : item.state;
  return {
    // A missed item is still the channel's last word; one given a new time comes as `scheduled`.
    scheduleState: mapped === null ? waiting : mapped === "missed" ? "settled" : "scheduled",
    presence: "present",
    publishedAt: null,
    state: mapped,
    kind: null,
    reason: null,
    effect: null,
    partIndex: 0,
    outcome: null,
    holdReason: item.hold_reason,
    dueAt: item.due_at,
  };
}
