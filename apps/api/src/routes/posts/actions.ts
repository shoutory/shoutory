import type { Permission } from "@shoutory/core/authz";

// The resolutions that ask for a fresh password; the route that takes them has the step-up policy.
export const STEP_UP_KINDS = [
  "attest_published",
  "attest_not_executed",
  "supersede",
  "confirm_removed",
] as const;

// What a person may do with one target of a post, decided here and sent with the answer, so a screen never works it out.
export type TargetAction =
  | "schedule"
  | "publish_now"
  | "unschedule"
  | "cancel"
  | "resolve"
  | "edit"
  | "delete"
  | "duplicate"
  | "release";

export interface ActionFacts {
  readonly scheduleState: string;
  readonly presence: string;
  readonly publishedAt: Date | null;
  readonly operation:
    | ({ readonly state: string; readonly effect: string } & Partial<
        Pick<ResolutionFacts, "kind" | "reason_code" | "part_index">
      >)
    | null;
  readonly postAuthorId: string | null;
  readonly principalId: string;
  readonly permissions: ReadonlySet<Permission>;
  /** What the channel's provider can do; absent when no adapter serves it. */
  readonly provider:
    | {
        readonly capabilities: readonly string[];
        readonly editWindowSeconds?: number;
        readonly deleteWindowSeconds?: number;
      }
    | undefined;
  /** Who asked for each approval request of the post that is open or waits for changes; empty when none is. */
  readonly requesters: readonly string[];
  /** A client holds the target: only a release, or scheduling again with a confirmation, sends it. */
  readonly onHold: boolean;
  /** A restore holds the target: it may have gone out already, so nothing but a member's own answer moves it. */
  readonly restoreHeld: boolean;
  /** Whether the network gave the post an id; without one no edit and no delete can reach it. Absent counts as yes. */
  readonly hasRemoteId?: boolean;
  /** A signed-in person asks: only a person may release a client's hold. */
  readonly person: boolean;
  readonly now: Date;
}

const TERMINAL: ReadonlySet<string> = new Set([
  "published",
  "failed",
  "cancelled",
  "missed",
  "superseded_after_unknown_outcome",
]);
const WAITING: ReadonlySet<string> = new Set(["pending", "retry_wait", "paused", "blocked_reconnect"]);
const REPLANNABLE: ReadonlySet<string> = new Set(["pending", "retry_wait", "paused"]);
const NEEDS_PERSON: ReadonlySet<string> = new Set(["needs_human", "unverified", "missed"]);

function publishedActions(facts: ActionFacts, busy: boolean): TargetAction[] {
  if (facts.publishedAt === null || busy || facts.hasRemoteId === false) return [];
  const capabilities = facts.provider?.capabilities ?? [];
  const closesAt = facts.publishedAt.getTime();
  const inWindow = (window: number | undefined) =>
    window === undefined || facts.now.getTime() <= closesAt + window * 1000;
  const present = facts.presence === "present";
  return [
    ...(present && inWindow(facts.provider?.editWindowSeconds) && capabilities.includes("edit")
      ? (["edit"] as const)
      : []),
    ...(present && inWindow(facts.provider?.deleteWindowSeconds) && capabilities.includes("delete")
      ? (["delete"] as const)
      : []),
  ];
}

export interface ResolutionFacts {
  readonly state: string;
  readonly kind: string;
  readonly reason_code: string | null;
  readonly effect: string;
  readonly part_index: number;
  /** Of the channel's target, not of the operation. */
  readonly schedule_state: string;
  /** A person dropped it already. */
  readonly left?: boolean;
  /** The time to reconnect the channel has passed and it is still away. */
  readonly channel_over?: boolean;
}

export interface Resolution {
  readonly kind: string;
  readonly step_up: boolean;
}

// What the resolve route accepts for an operation, by its state, kind and effect: the ledger's table of human
// resolutions. A send needs that nothing was sent, since the screen offers no absence evidence.
// Only the root publish is given a new time: for anything else a new time would send the root post again. A delete or
// an edit is never sent late as a post, since the post is on the channel already.
const offeredLate = (kinds: readonly string[], op: ResolutionFacts): readonly string[] =>
  kinds.filter(
    (kind) =>
      (kind !== "publish_late" || op.kind === "publish") &&
      (kind !== "reschedule" || (op.kind === "publish" && op.part_index === 0)),
  );

// A missed operation is history once its channel was planned again or waits for approval.
const passedOver = (state: string, scheduleState: string) =>
  state === "missed" && scheduleState !== "settled";

function resolutionKinds(op: ResolutionFacts): readonly string[] {
  if (passedOver(op.state, op.schedule_state)) return [];
  const unsent = op.effect === "none";
  if (op.state === "missed") return unsent ? missedKinds(op) : [];
  if (op.state === "unverified") return op.kind === "delete" ? [] : ["attest_published", "supersede"];
  if (op.state !== "needs_human") return [];
  if (op.reason_code === "past_due_after_reconnect") {
    return unsent ? offeredLate(["publish_late", "reschedule", "drop"], op) : [];
  }
  // A delete nobody could prove is sent again on a person's word that the post is still there.
  if (op.kind === "delete") return ["confirm_removed", "attest_not_executed", "dismiss"];
  // What a restore handed over also takes the person's word that nothing was sent, to drop it or give it a new time.
  if (op.reason_code === "restored") {
    const answers = ["attest_published", "attest_not_executed", "supersede", "reschedule", "drop", "dismiss"];
    return offeredLate(answers, op);
  }
  // Day 30 with the channel still away: back to drafts on the person's word.
  const over = op.channel_over === true ? ["drop"] : [];
  return ["attest_published", "attest_not_executed", "supersede", ...over, "dismiss"];
}

// A later part of a thread can also be left as it is.
const missedKinds = (op: ResolutionFacts): readonly string[] => [
  ...offeredLate(["publish_late", "reschedule"], op),
  ...(op.kind === "publish" && op.part_index > 0 && op.left !== true ? ["drop"] : []),
];

/** The resolutions this person may make for the operation, each with whether the route asks for a fresh password. */
export function resolutionsOf(op: ResolutionFacts, mayAct: boolean): Resolution[] {
  if (!mayAct) return [];
  return resolutionKinds(op).map((kind) => ({ kind, step_up: STEP_UP.has(kind) }));
}

const STEP_UP: ReadonlySet<string> = new Set(STEP_UP_KINDS);

function operationActions(facts: ActionFacts, mayAct: boolean): TargetAction[] {
  const op = facts.operation;
  if (op === null || !mayAct) return [];
  if (WAITING.has(op.state) && op.effect === "none") return ["cancel"];
  if (!NEEDS_PERSON.has(op.state)) return [];
  const unset = { kind: "publish", reason_code: null, part_index: 0 };
  const kinds = resolutionKinds({ ...unset, ...op, schedule_state: facts.scheduleState });
  return kinds.length > 0 ? ["resolve"] : [];
}

// The cancel and resolve rules are the Owner's and Admin's, or the author's own.
export const mayResolve = (
  facts: Pick<ActionFacts, "permissions" | "postAuthorId" | "principalId">,
): boolean => facts.permissions.has("publish.resolve") || facts.postAuthorId === facts.principalId;

/** What a channel's provider can do, from its manifest; absent when no adapter serves the channel. */
export function providerFactsOf(
  manifest:
    | {
        readonly capabilities: readonly string[];
        readonly actionWindows: { readonly edit?: number | undefined; readonly delete?: number | undefined };
      }
    | undefined,
): ActionFacts["provider"] {
  if (!manifest) return undefined;
  const { edit, delete: remove } = manifest.actionWindows;
  return {
    capabilities: manifest.capabilities,
    ...(edit === undefined ? {} : { editWindowSeconds: edit }),
    ...(remove === undefined ? {} : { deleteWindowSeconds: remove }),
  };
}

const IN_FLIGHT: ReadonlySet<string> = new Set([
  "claimed",
  "processing",
  "dispatching",
  "provider_accepted",
  "reconciling",
]);
const UNKNOWN_OUTCOME: ReadonlySet<string> = new Set([
  "unknown_external_state",
  "unverified",
  "superseded_after_unknown_outcome",
]);
const MOVABLE: ReadonlySet<string> = new Set([...WAITING, "needs_human", "missed"]);

export interface MoveVerdict {
  readonly allowed: boolean;
  /** Why a move is refused for the target's state; null when it is allowed, or when the person may not edit at all. */
  readonly reason:
    | "post_published"
    | "post_in_flight"
    | "post_unknown_state"
    | "held_by_client"
    | "held_by_restore"
    | null;
}

/**
 * Whether the target's time may be moved, decided here and sent with the answer, so a screen never works it out. A
 * target still scheduled moves whatever an earlier operation ended as; one the ledger has taken moves only by the state
 * of its first publish operation, and only for a person who may resolve it.
 */
export function moveVerdict(facts: ActionFacts): MoveVerdict {
  const refused = (reason: MoveVerdict["reason"]): MoveVerdict => ({ allowed: false, reason });
  if (!facts.permissions.has("posts.edit")) return refused(null);
  if (facts.restoreHeld) return refused("held_by_restore");
  if (facts.onHold) return refused("held_by_client");
  if (facts.scheduleState === "scheduled") return { allowed: true, reason: null };
  const op = facts.operation;
  if (facts.publishedAt !== null || op?.state === "published") return refused("post_published");
  if (op === null) return refused(null);
  if (IN_FLIGHT.has(op.state)) return refused("post_in_flight");
  if (UNKNOWN_OUTCOME.has(op.state)) return refused("post_unknown_state");
  if (!MOVABLE.has(op.state)) return refused(null);
  if (op.effect !== "none") return refused("post_in_flight");
  return mayResolve(facts) ? { allowed: true, reason: null } : refused(null);
}

// Taking a post back to draft ends every request it has, so it is offered only to who may withdraw them all: the
// requester of each, or an Owner or an Admin (the people who hold `publish.resolve`).
const mayEndRequests = (facts: ActionFacts): boolean =>
  facts.permissions.has("publish.resolve") ||
  facts.requesters.every((requester) => requester === facts.principalId);

/** Whether someone who may edit is kept from taking the post back to draft only by another member's request. */
export const heldByOthers = (facts: ActionFacts): boolean =>
  facts.permissions.has("posts.edit") && facts.requesters.length > 0 && !mayEndRequests(facts);

export function targetActions(facts: ActionFacts): TargetAction[] {
  if (!facts.permissions.has("posts.edit")) return [];
  const op = facts.operation;
  const busy = op !== null && !TERMINAL.has(op.state);
  const mayAct = mayResolve(facts);
  const draftSide: TargetAction[] =
    facts.scheduleState === "draft" || replannable(facts)
      ? ["schedule", "publish_now"]
      : facts.scheduleState === "scheduled"
        ? ["schedule", "publish_now", "unschedule"]
        : facts.scheduleState === "needs_approval"
          ? ["edit", "schedule", "unschedule"]
          : [];
  const offered = mayEndRequests(facts) ? draftSide : draftSide.filter((action) => action !== "unschedule");
  return [
    ...onHoldSide(facts, offered),
    ...operationActions(facts, mayAct),
    ...publishedActions(facts, busy),
    "duplicate",
  ];
}

// A send no worker has taken is planned again, by who may resolve it, on a channel that can still take it.
function replannable(facts: ActionFacts): boolean {
  const op = facts.operation;
  const taken = facts.scheduleState === "in_progress" || facts.scheduleState === "held";
  if (!taken || facts.publishedAt !== null || op === null) return false;
  return REPLANNABLE.has(op.state) && op.effect === "none" && mayResolve(facts);
}

// A held target is never published at once, and only one a client holds that still waits has something to release.
function onHoldSide(facts: ActionFacts, offered: TargetAction[]): TargetAction[] {
  if (!facts.onHold && !facts.restoreHeld) return offered;
  const rest = offered.filter((action) => action !== "publish_now");
  const waits = ["scheduled", "needs_approval"].includes(facts.scheduleState);
  return facts.onHold && waits && facts.person ? ["release", ...rest] : rest;
}
