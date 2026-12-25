import type { Outcome } from "./result.js";

export interface OutcomeTarget {
  readonly state: string;
  /** The ledger holds a read-back of the send; a receipt alone is not enough. */
  readonly verified: boolean;
  /** Whether the post is still on the network, as the ledger knows it. */
  readonly presence: string;
}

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

const NOBODY_CAN_APPROVE =
  "Nobody can approve it, so it will not go out. Ask the person to check the approval policy in Shoutory, then send it for approval again.";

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
  if (status === "published") return published(targets);
  if (status === "in_review" && unapprovable)
    return { outcome: "waiting_for_approval", next_step: NOBODY_CAN_APPROVE };
  const [outcome, next_step] =
    STATUS_OUTCOME[status] ?? (["unknown", "Check the post in Shoutory."] as const);
  return { outcome, next_step };
}
