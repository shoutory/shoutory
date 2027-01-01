import { POST_STATUSES } from "@shoutory/core/board";
import { OPERATION_STATES } from "@shoutory/core/ledger/states";
import { z } from "zod";
import { chipSchema, filingSchema } from "../labels/label-data";

const listTargetSchema = z.object({
  variant_id: z.string(),
  channel_id: z.string(),
  channel_name: z.string().nullish(),
  locale: z.string().nullable().default(null),
  schedule_state: z.string(),
  due_at: z.string().nullable(),
  due_tz: z.string().nullable(),
  published_at: z.string().nullable(),
  presence: z.string(),
  hold_reason: z.string().nullable(),
  operation_state: z.string().nullable(),
  unscheduled_change: z.boolean().optional(),
});
export type ListTarget = z.infer<typeof listTargetSchema>;

/** Why the post's last request to publish ended; only a signed-in person's answer carries it. */
const noticeSchema = z.object({
  kind: z.enum(["changes_requested", "rejected", "no_approver"]),
  request_id: z.string(),
  note: z
    .object({
      comment: z.string().nullable(),
      name: z.string().nullable(),
      former_member: z.boolean(),
      via: z.string().nullable(),
    })
    .nullish(),
});
export type ApprovalNotice = z.infer<typeof noticeSchema>;

export const listRowSchema = z.object({
  approval_notice: noticeSchema.nullish(),
  id: z.string(),
  status: z.string(),
  author_kind: z.string(),
  /** Null for a member who has left; only a signed-in person's answer carries it. */
  author_name: z.string().nullish(),
  updated_at: z.string(),
  excerpt: z.string().nullable(),
  /** Whose text the excerpt is, named only where the channels' texts differ; only a signed-in person's answer has it. */
  excerpt_channel_id: z.string().nullish(),
  targets: z.array(listTargetSchema),
  labels: z.array(chipSchema).default([]),
  /** The latest send is out by a person's word, so its time is the time of that word. */
  confirmed_by_person: z.boolean().optional(),
});
export type ListRow = z.infer<typeof listRowSchema>;

export const operationSchema = z.object({
  id: z.string(),
  kind: z.string(),
  state: z.string(),
  effect: z.string(),
  reason_code: z.string().nullable(),
  part_index: z.number().int(),
  /** What the person may settle, in the order to show, and whether the route asks for a fresh password. */
  resolutions: z.array(z.object({ kind: z.string(), step_up: z.boolean() })),
  /** A part of this send is already out somewhere, so replacing it sends nothing new. */
  already_published: z.boolean().optional(),
});

const evidenceSchema = z.object({
  kind: z.string(),
  level: z.string(),
  outcome_kind: z.string().nullable(),
  permalink: z.string().nullable(),
  observed_at: z.string(),
});
export type Evidence = z.infer<typeof evidenceSchema>;

const attemptSchema = z.object({
  attempt_no: z.number().int(),
  step: z.string(),
  effect: z.string(),
  http_status: z.number().int().nullable(),
  error_class: z.string().nullable(),
  started_at: z.string(),
  finished_at: z.string().nullable(),
});

// `evidence` and `attempts` are absent, not empty, for a person who may not see them.
const targetSchema = z.object({
  variant_id: z.string(),
  channel_id: z.string(),
  channel_name: z.string().nullish(),
  locale: z.string().nullable().default(null),
  schedule_state: z.string(),
  presence: z.string(),
  published_at: z.string().nullable(),
  due_at: z.string().nullable(),
  due_tz: z.string().nullable(),
  local_due: z.string().nullish(),
  due_disambiguation: z.string().nullish(),
  settings: z.record(z.string(), z.unknown()),
  hold_reason: z.string().nullable(),
  unscheduled_change: z.boolean().optional(),
  /** What the channel sends or has sent, only where the post has changed since. */
  sent: z.object({ text: z.string(), settings: z.record(z.string(), z.unknown()) }).nullish(),
  copy_failed: z.boolean().optional(),
  operation: operationSchema.nullable(),
  /** A thread's parts, the first text being part 0; absent for a send of one text. */
  parts: z.array(z.object({ part_index: z.number().int(), state: z.enum(OPERATION_STATES) })).optional(),
  evidence: z.array(evidenceSchema).optional(),
  attempts: z.array(attemptSchema).optional(),
  actions: z.array(z.string()),
  /** The provider can be read back; absent counts as yes. */
  confirms: z.boolean().optional(),
  /** The target's post is waiting for its first read-back, whose event is still to be worked. */
  confirming: z.boolean().optional(),
  /** A client's hold lies under a restore's: one press lifts both. */
  client_held: z.boolean().optional(),
  /** Still waiting in a restored workspace, and it may have been sent early after the backup. */
  may_have_gone_out: z.boolean().optional(),
  /** It is out, and the network never gave it an id to change it by. */
  no_remote_id: z.boolean().optional(),
  /** A person said it went out: its time is the time of that word. */
  confirmed_by_person: z.boolean().optional(),
  /** It waits because the network will not take a video from the account now. */
  video_refused: z.boolean().optional(),
});
export type Target = z.infer<typeof targetSchema>;

const activityEntrySchema = z.object({
  at: z.string(),
  action: z.enum([
    "post.created",
    "post.edited",
    "post.scheduled",
    "post.publish_now",
    "post.queued",
    "post.unscheduled",
    "post.rescheduled",
    "post.discarded",
    "post.resumed",
    "post.edit_requested",
    "post.delete_requested",
    "post.held",
    "post.released",
    "post.went_out",
    "approval.requested",
    "approval.decided",
    "approval.undone",
    "approval.withdrawn",
    "approval.ask_cancelled",
    "operation.cancelled",
    "operation.resolved",
  ]),
  actor: z.object({
    type: z.enum(["member", "client", "api_key", "app", "removed"]),
    name: z.string().nullable(),
  }),
  decision: z.enum(["approve", "request_changes", "reject"]).optional(),
  /** What a person chose for a send that was not clear. */
  resolution: z.string().optional(),
  handed_by: z.object({ name: z.string().nullable() }).optional(),
});
export type ActivityEntry = z.infer<typeof activityEntrySchema>;

const activitySchema = z.object({
  entries: z.array(activityEntrySchema),
  older_removed: z.boolean(),
  has_more: z.boolean(),
});
export type Activity = z.infer<typeof activitySchema>;

export const detailSchema = z.object({
  approval_notice: noticeSchema.nullish(),
  activity: activitySchema.optional(),
  id: z.string(),
  status: z.string(),
  current_version_id: z.string(),
  /** This post holds the organization's first confirmed read-back. */
  first_confirmed: z.boolean().optional(),
  /** A change would end an approval, or ask for one again. */
  approval_covers: z.boolean().optional(),
  variants: z.array(
    z.object({
      id: z.string(),
      text: z.string(),
      parts: z.array(z.looseObject({ kind: z.string() })),
      settings: z.record(z.string(), z.unknown()),
      media: z.array(z.object({ media_id: z.string(), alt_text: z.string().nullable(), crop: z.unknown() })),
    }),
  ),
  targets: z.array(targetSchema),
  labels: filingSchema.shape.labels.default([]),
  campaign: filingSchema.shape.campaign.default(null),
});
export type Detail = z.infer<typeof detailSchema>;

// The OL evidence levels, weakest first: a stronger one is the one shown, whatever is newer.
const LEVEL_RANK: Readonly<Record<string, number>> = {
  human: 1,
  receipt: 2,
  poll_status: 3,
  webhook: 4,
  read_back: 5,
};
const CONFIRMING: ReadonlySet<string> = new Set(["accepted", "verified", "observed", "human_confirmed"]);

const strongest = (list: readonly Evidence[]): Evidence | undefined =>
  list.reduce<Evidence | undefined>(
    (best, one) => ((LEVEL_RANK[one.level] ?? 0) > (LEVEL_RANK[best?.level ?? ""] ?? 0) ? one : best),
    undefined,
  );

export type EvidenceLine = "accepted" | "waiting" | "sent" | "confirmed" | "you";

/**
 * How we know a post is live: the strongest confirming evidence, never a weaker one that is newer. Only a read-back
 * is "confirmed"; an answer is "sent", waiting for its read only while the server says a read is coming.
 */
export function evidenceLine(
  target: Pick<Target, "evidence" | "confirms" | "confirming">,
): EvidenceLine | null {
  const top = strongest((target.evidence ?? []).filter((one) => CONFIRMING.has(one.kind)));
  if (!top) return null;
  if (top.level === "human") return "you";
  if (top.level === "read_back") return "confirmed";
  if (target.confirming === true) return "waiting";
  return target.confirms === false ? "sent" : "accepted";
}

const shownOutcome = (list: readonly Evidence[] | undefined): string | null =>
  strongest((list ?? []).filter((one) => one.outcome_kind !== null))?.outcome_kind ?? null;

export const permalinkOf = (list: readonly Evidence[] | undefined): string | null =>
  strongest((list ?? []).filter((one) => one.permalink !== null))?.permalink ?? null;

/** Only an http or https address is a link; anything else is shown as text. */
export function safeLink(address: string): string | null {
  if (!URL.canParse(address)) return null;
  const url = new URL(address);
  return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
}

export const factsOfDetail = (target: Target): Facts => ({
  scheduleState: target.schedule_state,
  presence: target.presence,
  publishedAt: target.published_at,
  state: target.operation?.state ?? null,
  kind: target.operation?.kind ?? null,
  reason: target.operation?.reason_code ?? null,
  effect: target.operation?.effect ?? null,
  partIndex: target.operation?.part_index ?? 0,
  outcome: shownOutcome(target.evidence),
  holdReason: target.hold_reason,
  dueAt: target.due_at,
});

const SOON_MS = 60_000;
const AWAITING_ADMISSION: ReadonlySet<string> = new Set(["scheduled", "approved", "needs_approval"]);

// Something is moving: an operation that is neither finished nor waiting for a person, a removal under way, or a
// target that has no operation yet and is due within a minute.
function isBusy(target: Target, now: number): boolean {
  if (target.presence === "removal_pending") return true;
  const operation = target.operation;
  if (operation !== null && target.schedule_state === "in_progress" && operation.state === "published")
    return true;
  if (operation !== null) return !TERMINAL.has(operation.state) && !NEEDS_A_PERSON.has(operation.state);
  const due = target.due_at === null ? Number.NaN : Date.parse(target.due_at);
  return AWAITING_ADMISSION.has(target.schedule_state) && due <= now + SOON_MS;
}

/** How long to wait before reading the post again: soon while something moves, a minute otherwise. */
export const pollDelayMs = (targets: readonly Target[], now: number): number =>
  targets.some((target) => isBusy(target, now)) ? 5000 : 60_000;

export const RESOLUTIONS = [
  "attest_published",
  "attest_not_executed",
  "supersede",
  "dismiss",
  "publish_late",
  "reschedule",
  "drop",
  "confirm_removed",
] as const;
export type Resolution = (typeof RESOLUTIONS)[number];
export type Flavour = "unclear" | "past_due" | "unverified" | "removal" | "change" | "untried";

/** Which words a settled operation gets: its title, its introduction and its button. */
export function flavourOf(operation: z.infer<typeof operationSchema>): Flavour {
  const { state, kind, reason_code: reason } = operation;
  // A change or a removal concerns a post that is out already, so it is never offered as one to send late.
  const late = state === "missed" || reason === "past_due_after_reconnect";
  if (kind === "delete" || kind === "edit") {
    if (late) return "untried";
    return kind === "delete" ? "removal" : "change";
  }
  if (late) return "past_due";
  return state === "unverified" ? "unverified" : "unclear";
}

/** What the words and the headline need to know about one target, from a list row or from the detail. */
export interface Facts {
  readonly scheduleState: string;
  readonly presence: string;
  readonly publishedAt: string | null;
  readonly state: string | null;
  readonly kind: string | null;
  readonly reason: string | null;
  readonly effect: string | null;
  readonly partIndex: number;
  readonly outcome: string | null;
  readonly holdReason: string | null;
  readonly dueAt: string | null;
}

export const factsOfList = (target: ListTarget): Facts => ({
  scheduleState: target.schedule_state,
  presence: target.presence,
  publishedAt: target.published_at,
  state: target.operation_state,
  kind: null,
  reason: null,
  effect: null,
  partIndex: 0,
  outcome: null,
  holdReason: target.hold_reason,
  dueAt: target.due_at,
});

export type WordKey =
  | "draft"
  | "pending"
  | "waiting_turn"
  | "awaiting_approval"
  | "on_hold"
  | "held_restore"
  | "claimed"
  | "processing"
  | "dispatching"
  | "provider_accepted"
  | "retry_wait"
  | "paused"
  | "blocked_reconnect"
  | "unknown_external_state"
  | "reconciling"
  | "needs_human"
  | "needs_human_past_due"
  | "unverified"
  | "published"
  | "published_draft_delivered"
  | "published_scheduled"
  | "sending_parts"
  | "failed"
  | "cancelled"
  | "missed"
  | "superseded_after_unknown_outcome"
  | "edit_pending"
  | "edit_failed"
  | "edit_missed"
  | "delete_failed"
  | "delete_missed"
  | "removal_pending"
  | "removed_at_provider"
  | "removal_unknown"
  | "removal_reported"
  | "unknown";

const OPERATION_WORDS: ReadonlySet<string> = new Set([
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
  "failed",
  "cancelled",
  "missed",
  "superseded_after_unknown_outcome",
]);
const PRESENCE_WORDS: ReadonlySet<string> = new Set([
  "removal_pending",
  "removed_at_provider",
  "removal_unknown",
  "removal_reported",
]);
export const TERMINAL: ReadonlySet<string> = new Set([
  "published",
  "failed",
  "cancelled",
  "missed",
  "superseded_after_unknown_outcome",
]);
/** An operation in such a state is over: nothing sends for it again. */
export const hasEnded = (state: string): boolean => TERMINAL.has(state);

const IN_FLIGHT: ReadonlySet<string> = new Set([
  "claimed",
  "processing",
  "dispatching",
  "provider_accepted",
  "retry_wait",
]);
const ATTENTION: ReadonlySet<string> = new Set([
  "paused",
  "blocked_reconnect",
  "unknown_external_state",
  "reconciling",
  "needs_human",
  "unverified",
]);
const NEEDS_A_PERSON: ReadonlySet<string> = new Set([
  "needs_human",
  "unverified",
  "missed",
  "blocked_reconnect",
  "paused",
]);
/** An operation in such a state goes no further until a person decides or acts. */
export const needsDecision = (state: string): boolean => NEEDS_A_PERSON.has(state) && !hasEnded(state);

// The words of a change to, or a removal of, a post that is up. None means the send's own word says it.
function changeWord(kind: Facts["kind"], state: string): WordKey | undefined {
  if (kind === "delete" && (state === "failed" || state === "missed")) return `delete_${state}`;
  if (kind !== "edit") return undefined;
  if (state === "published") return "published";
  if (TERMINAL.has(state)) return state === "missed" ? "edit_missed" : "edit_failed";
  return ATTENTION.has(state) ? undefined : "edit_pending";
}

function stateWord(facts: Facts, state: string): WordKey {
  const change = changeWord(facts.kind, state);
  if (change !== undefined) return change;
  if (state === "needs_human" && facts.reason === "past_due_after_reconnect") return "needs_human_past_due";
  if (state === "published") {
    if (facts.outcome === "draft_delivered") return "published_draft_delivered";
    return facts.outcome === "scheduled_at_provider" ? "published_scheduled" : "published";
  }
  return OPERATION_WORDS.has(state) ? (state as WordKey) : "unknown";
}

// Whether the time had already come when the answer was read.
// A "publish now" time is the server's own clock; a browser a little behind it must not call that time still to come.
const CLOCK_SLACK_MS = 60_000;
const isPast = (dueAt: string | null, readAt: Date | undefined): boolean =>
  dueAt !== null && readAt !== undefined && Date.parse(dueAt) < readAt.getTime() + CLOCK_SLACK_MS;

// A post that nothing holds and whose time had come waits for the network, not for its time.
export function wordOf(facts: Facts, readAt?: Date): WordKey {
  const word = wordOfState(facts);
  const late = word === "pending" && facts.holdReason === null && isPast(facts.dueAt, readAt);
  return late ? "waiting_turn" : word;
}

function unsentWord(scheduleState: string): WordKey {
  if (scheduleState === "draft") return "draft";
  if (scheduleState === "needs_approval") return "awaiting_approval";
  return ["scheduled", "approved"].includes(scheduleState) ? "pending" : "unknown";
}

function wordOfState(facts: Facts): WordKey {
  if (PRESENCE_WORDS.has(facts.presence)) return facts.presence as WordKey;
  const nothingOut = facts.state === null || facts.state === "cancelled";
  if (facts.holdReason === "held_restore" && nothingOut) return "held_restore";
  if (facts.holdReason === "held_client" && nothingOut) return "on_hold";
  // A missed send is history once its channel has a new time or waits for approval again.
  const passedOver = facts.state === "missed" && AWAITING_ADMISSION.has(facts.scheduleState);
  if (facts.state === null || passedOver) return unsentWord(facts.scheduleState);
  const word = stateWord(facts, facts.state);
  // The first part is out and the rest are still to go.
  return word === "published" && facts.scheduleState === "in_progress" ? "sending_parts" : word;
}

export const needsAPerson = (facts: Facts): boolean =>
  (facts.state !== null && NEEDS_A_PERSON.has(facts.state)) || facts.holdReason !== null;

type Class =
  | "attention"
  | "removing"
  | "flight"
  | "waiting"
  | "approval"
  | "live"
  | "not_live"
  | "failed"
  | "missed"
  | "removed"
  | "excluded"
  | "draft"
  | "other";

const CLASS_OF_WORD: Partial<Record<WordKey, Class>> = {
  removal_pending: "removing",
  removed_at_provider: "removed",
  removal_reported: "removed",
  cancelled: "excluded",
  superseded_after_unknown_outcome: "excluded",
  edit_pending: "flight",
  sending_parts: "flight",
  published_draft_delivered: "not_live",
  published_scheduled: "not_live",
  pending: "waiting",
  waiting_turn: "waiting",
  on_hold: "attention",
  held_restore: "attention",
  awaiting_approval: "approval",
  draft: "draft",
  failed: "failed",
  missed: "missed",
};

// A change or a removal that did not happen leaves the post on the channel.
const LEFT_LIVE: ReadonlySet<WordKey> = new Set([
  "edit_failed",
  "edit_missed",
  "delete_failed",
  "delete_missed",
]);

function classOf(facts: Facts): Class {
  if (facts.state !== null && ATTENTION.has(facts.state)) return "attention";
  const word = wordOf(facts);
  const known = CLASS_OF_WORD[word];
  if (known) return known;
  if (LEFT_LIVE.has(word) || word === "published") return facts.publishedAt === null ? "other" : "live";
  return facts.state !== null && IN_FLIGHT.has(facts.state) ? "flight" : "other";
}

export type HeadlineKey =
  | "needs_attention"
  | "publishing"
  | "scheduled"
  | "published"
  | "published_not_live"
  | "partially_published"
  | "failed"
  | "missed"
  | "removing"
  | "removed"
  | "draft"
  | "in_review"
  | "changes_requested"
  | "rejected"
  | "no_approver"
  | "approved"
  | "archived"
  | "unknown";

export interface Headline {
  readonly key: HeadlineKey;
  /** Live posts. */
  readonly n: number;
  /** Targets counted: a cancelled or replaced one is left out. */
  readonly m: number;
  /** Published but not live. */
  readonly k: number;
  /** Targets that need the person, or are being removed. */
  readonly x: number;
  /** Targets that did not go out. */
  readonly f: number;
  /** Targets still waiting. */
  readonly waiting: number;
  /** Every missed target was missed because its network would not accept it before its time passed. */
  readonly refused: boolean;
}

const POST_STATUS_KEYS: ReadonlySet<string> = new Set(POST_STATUSES);

const fromStatus = (status: string): HeadlineKey =>
  POST_STATUS_KEYS.has(status) ? (status as HeadlineKey) : "unknown";

function pick(count: (c: Class) => number, counted: number): HeadlineKey | null {
  const done = count("live") + count("not_live");
  if (count("attention") > 0) return "needs_attention";
  if (count("removing") > 0) return "removing";
  if (count("flight") > 0) return "publishing";
  if (count("approval") > 0) return "in_review";
  if (count("waiting") > 0) return "scheduled";
  if (counted === 0) return null;
  if (count("live") === counted) return "published";
  if (done === counted) return "published_not_live";
  if (done > 0 && count("failed") + count("missed") > 0) return "partially_published";
  if (done === 0 && count("failed") > 0) return "failed";
  if (count("missed") === counted) return "missed";
  return count("removed") === counted ? "removed" : null;
}

// A post waiting on approval says how its last request ended, where that is why it waits.
function noticed(key: HeadlineKey, status: string, notice: ApprovalNotice | null | undefined): HeadlineKey {
  if (status === "changes_requested" && (key === "in_review" || key === "changes_requested"))
    return notice?.kind === "rejected" ? "rejected" : "changes_requested";
  return key === "in_review" && notice?.kind === "no_approver" ? "no_approver" : key;
}

/** The headline rules: the first that matches wins, and Published needs every counted target to be a live post. */
export function headlineOf(
  status: string,
  targets: readonly Facts[],
  notice?: ApprovalNotice | null,
): Headline {
  const classes = targets.map(classOf).filter((one) => one !== "excluded");
  const count = (wanted: Class) => classes.filter((one) => one === wanted).length;
  const counted = classes.filter((one) => one !== "draft").length;
  const key =
    status === "archived" ? "archived" : noticed(pick(count, counted) ?? fromStatus(status), status, notice);
  const missed = targets.filter((one) => one.state === "missed");
  return {
    key,
    refused: missed.length > 0 && missed.every((one) => one.reason === "provider_not_accepting"),
    n: count("live"),
    m: classes.length,
    k: count("not_live"),
    x: count("attention") + count("removing"),
    f: count("failed") + count("missed"),
    waiting: count("waiting"),
  };
}
