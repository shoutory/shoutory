import type { ReasonCode } from "@shoutory/core/reasons/catalog";
import { type Outcome, wordsOf } from "./result.js";

export interface OutcomeTarget {
  readonly state: string;
  /** The ledger holds a read-back of the send; a receipt alone is not enough. */
  readonly verified: boolean;
  /** Whether the post is still on the network, as the ledger knows it. */
  readonly presence: string;
  readonly restoreHeld?: boolean;
  /** A change or a removal that was not carried out. */
  readonly lapsed?: "edit" | "delete" | undefined;
  readonly partsSent?: number;
  readonly parts?: number;
}

const LAPSED = {
  delete:
    "A removal did not happen: the post is still on the network. Ask the person to open it in Shoutory and delete it again.",
  edit: "A change was not made: the post is live with its old words. Ask the person to open it in Shoutory and edit it again.",
} as const;

const spoken = (code: ReasonCode): string => {
  const { message, nextStep } = wordsOf(code);
  return `${message} ${nextStep}`;
};

const partsLeft = (target: OutcomeTarget): boolean =>
  (target.partsSent ?? 0) > 0 && (target.partsSent ?? 0) < (target.parts ?? 0);

export const REMOVED: ReadonlySet<string> = new Set(["removed_at_provider", "removal_reported"]);

function published(targets: readonly OutcomeTarget[]): { outcome: Outcome; next_step: string } {
  const removed = targets.filter((target) => REMOVED.has(target.presence)).length;
  if (targets.length > 0 && removed === targets.length)
    return { outcome: "removed", next_step: "It was taken off the network. Nothing more to do." };
  if (targets.some((target) => target.presence === "removal_unknown"))
    return {
      outcome: "unknown",
      next_step: "Shoutory could not confirm the removal. Ask the person to check the network.",
    };
  const outcome = "published";
  const lapsed = targets.find((target) => target.lapsed !== undefined)?.lapsed;
  if (lapsed !== undefined) return { outcome, next_step: LAPSED[lapsed] };
  if (targets.some((target) => target.presence === "removal_pending"))
    return { outcome, next_step: "A removal is under way. Check again in a minute." };
  if (removed > 0)
    return { outcome, next_step: "It was removed from some channels and is live on the others." };
  if (targets.length > 0 && targets.every((target) => target.verified))
    return { outcome, next_step: "It is live and confirmed. Nothing more to do." };
  return { outcome, next_step: "The network accepted it. Do not send it again." };
}

const STATUS_OUTCOME: Readonly<Record<string, readonly [Outcome, string]>> = {
  draft: ["drafted", "It is a draft. Use schedule_post to give it a time."],
  changes_requested: ["drafted", "Changes were requested. Edit it with update_post, then schedule it again."],
  in_review: ["waiting_for_approval", "It waits for an approver in Shoutory. Nothing more to do here."],
  approved: ["scheduled", "It is approved and will go out at its time."],
  scheduled: ["scheduled", "It will go out at its time. Use unschedule_post to take it back."],
  publishing: ["scheduled", "It is being sent now. Check again in a minute."],
  failed: [
    "needs_a_person",
    "It did not go out. Ask the person to open it in Shoutory and choose what to do.",
  ],
  missed: ["needs_a_person", "Its time passed without a send. Ask the person to reschedule it in Shoutory."],
  needs_attention: ["needs_a_person", "It needs a person to look at it in Shoutory."],
  partially_published: [
    "needs_a_person",
    "Some parts went out and some did not. resume_post_parts sends only the parts that did not.",
  ],
  archived: ["refused", "It is archived and takes no changes."],
};

/** The first line of a post as a title: white space folded, cut at `max` code points. */
export const titleOf = (text: unknown, max: number): string => {
  // Trimming first leaves the first line that says something at the front.
  const line = typeof text === "string" ? text.trim().split("\n", 1)[0] : undefined;
  return line ? Array.from(line.trim().replaceAll(/\s+/g, " ")).slice(0, max).join("") : "(no text)";
};

/**
 * What a post's state and its sends mean for an agent; "published" means the network accepted it. `unapprovable` says
 * that its request ended because nobody may decide it.
 */
export function outcomeOfPost(
  status: string,
  targets: readonly OutcomeTarget[],
  unapprovable = false,
): { outcome: Outcome; next_step: string } {
  if (targets.some((target) => target.state === "needs_human"))
    return {
      outcome: "needs_a_person",
      next_step: "A send needs a person to decide. Ask them to open the post in Shoutory.",
    };
  if (targets.some((target) => target.state === "unknown_external_state"))
    return {
      outcome: "unknown",
      next_step:
        "Shoutory could not confirm whether it went out. Do not send it again; ask the person to check the network.",
    };
  if (targets.some((target) => target.restoreHeld))
    return { outcome: "needs_a_person", next_step: spoken("held_by_restore") };
  if (status === "published") return published(targets);
  const started = status === "scheduled" || status === "publishing" ? targets.filter(partsLeft) : [];
  // The part being checked may already be on the network.
  if (started.some((target) => target.state === "reconciling"))
    return {
      outcome: "unknown",
      next_step:
        "Some parts are out and Shoutory is checking whether another one is. Do not send it again; check again in a few minutes.",
    };
  if (started.length > 0)
    return {
      outcome: "scheduled",
      next_step: "Some parts are out and the other parts are still to go. Do not send it again.",
    };
  if (status === "in_review" && unapprovable)
    return { outcome: "waiting_for_approval", next_step: spoken("no_eligible_approver") };
  const [outcome, next_step] =
    STATUS_OUTCOME[status] ?? (["unknown", "Check the post in Shoutory."] as const);
  return { outcome, next_step };
}
