import { instantText } from "@shoutory/core/queue";
import type { TenantTx } from "@shoutory/db/context";
import type { ResolvedKey } from "../auth/api-key.js";
import { Refusal } from "../errors/refusal.js";
import type { Scoped } from "../routes/define-route.js";
import { type LinkWarning, withShortLinks } from "../routes/posts/short-links.js";
import { allocate, planOf } from "../routes/queues/queue-post.js";
import { marginSeconds, type QueueRow, readQueues } from "../routes/queues/queues.js";
import type { Call } from "./call.js";
import { ToolFailure } from "./result.js";

const SECOND_MS = 1000;

const NO_SLOT = {
  no_queue: [
    "No queue holds all of this post's channels.",
    "Give a time with at, or ask a person to set up a queue for these channels in Shoutory.",
  ],
  queue_choice: [
    "More than one queue holds all of this post's channels, or its queue is paused.",
    "Give a time with at.",
  ],
  no_free_slot: [
    "The queue has no free slot in the next year.",
    "Give a time with at, or ask a person to add slots to the queue.",
  ],
} as const;

function noSlot(reason: keyof typeof NO_SLOT): ToolFailure {
  const [message, next] = NO_SLOT[reason];
  return new ToolFailure("no_queue_slots", message, next);
}

/** The one unpaused queue that holds every one of the channels. */
export async function queueFor(
  tx: TenantTx,
  workspace: string,
  channels: readonly string[],
): Promise<QueueRow> {
  const holders = (await readQueues(tx, workspace)).filter((queue) =>
    channels.every((id) => queue.channel_ids.includes(id)),
  );
  const queue = holders[0];
  if (queue === undefined) throw noSlot("no_queue");
  if (holders.length !== 1 || queue.paused) throw noSlot("queue_choice");
  return queue;
}

/**
 * Gives a post the next free slot of its queue and schedules it there, as the web queue route does: the same definer
 * takes the slot, so two callers never hold one slot, and unscheduling lets it go. Answers the queue's time zone.
 */
export async function claimNextFree(
  call: Call,
  key: ResolvedKey,
  workspace: string,
  post: { id: string; channels: readonly string[]; requireApproval?: boolean },
): Promise<{ tz: string; outcome: "scheduled" | "needs_approval"; warnings: LinkWarning[] }> {
  const channels = post.channels;
  const scoped: Scoped = (write, run) =>
    call.scoped(key, workspace, { write, permission: "posts.edit" }, run);
  const input = {
    postId: post.id,
    variantIds: undefined,
    providers: call.deps.providers,
    now: call.deps.now,
    precheck: async (tx: TenantTx) => void (await queueFor(tx, workspace, channels)),
  };
  const { result, warnings } = await withShortLinks(
    scoped,
    call.deps.links,
    input,
    async (tx, scope, version) => {
      const queue = await queueFor(tx, scope.workspaceId, channels);
      const at = call.deps.now();
      const lead = await marginSeconds(tx, scope.workspaceId, post.id, call.deps.providers);
      const given = { queue_id: queue.id, require_approval: post.requireApproval === true };
      const done = await slotted(tx, {
        workspaceId: scope.workspaceId,
        given,
        postId: post.id,
        lead,
        version,
        at,
      });
      await auditQueued(call, tx, post.id, {
        queue_id: queue.id,
        slot_at: done.slot_at,
        variants: done.picked,
      });
      return { tz: queue.tz, outcome: done.outcome };
    },
  );
  return { ...result, warnings };
}

// The one place a refusal for want of a slot becomes the tool's own answer.
async function slotted(
  tx: TenantTx,
  args: {
    workspaceId: string;
    given: { queue_id: string; require_approval: boolean };
    postId: string;
    lead: number;
    version: string;
    at: Date;
  },
) {
  try {
    const plan = await planOf(tx, {
      workspaceId: args.workspaceId,
      postId: args.postId,
      given: args.given,
      at: args.at,
      from: new Date(args.at.getTime() + args.lead * SECOND_MS),
    });
    return await allocate(tx, {
      workspaceId: args.workspaceId,
      given: args.given,
      postId: args.postId,
      plan,
      lead: args.lead,
      version: args.version,
    });
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    const reason = error.details?.reason;
    if (reason === "no_free_slot") throw noSlot("no_free_slot");
    // The reason is named here as it is when the same refusal comes back from the schedule route.
    if (reason === "no_approval_policy" || reason === "approval_whole_post") throw askRefused(reason);
    throw error;
  }
}

const askRefused = (reason: "no_approval_policy" | "approval_whole_post") =>
  new ToolFailure(
    "conflict",
    `This post cannot be sent for approval. (${reason})`,
    reason === "no_approval_policy"
      ? "The workspace has no approval policy: schedule without require_approval, if the person agrees."
      : "Send every channel of the post that is still to go out in one call.",
  );

async function auditQueued(
  call: Call,
  tx: TenantTx,
  postId: string,
  detail: { queue_id: string; slot_at: Date | null; variants: string[] },
): Promise<void> {
  await tx.query("SELECT app.audit_insert('post.queued', 'post', $1, $2, $3, $4::jsonb)", [
    postId,
    call.c.get("requestId"),
    call.deps.ipHmac(call.c.get("clientAddress")),
    JSON.stringify({
      queue_id: detail.queue_id,
      slot_at: detail.slot_at ? instantText(detail.slot_at) : null,
      variants: detail.variants,
    }),
  ]);
}
