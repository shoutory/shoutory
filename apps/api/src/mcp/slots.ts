import { instantText } from "@shoutory/core/queue";
import type { TenantTx } from "@shoutory/db/context";
import type { ResolvedKey } from "../auth/api-key.js";
import { Refusal } from "../errors/refusal.js";
import type { Scoped } from "../http/define-route.js";
import { type LinkWarning, withShortLinks } from "../links/short-links.js";
import { allocate, planOf } from "../queue/queue-post.js";
import { holdingQueue, marginSeconds, type QueueRow } from "../queue/queues.js";
import type { Call } from "./call.js";
import { refusedAs, said } from "./result.js";

const SECOND_MS = 1000;

const noSlot = (reason: "no_queue" | "queue_choice" | "no_free_slot") => said("no_queue_slots", reason);

/** The one unpaused queue that holds every one of the channels. */
export async function queueFor(
  tx: TenantTx,
  workspace: string,
  channels: readonly string[],
): Promise<QueueRow> {
  const held = await holdingQueue(tx, workspace, channels);
  if (typeof held === "string") throw noSlot(held);
  return held;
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
    // Named here as it is when the same refusal comes back from the schedule route.
    if (reason === "no_approval_policy" || reason === "approval_whole_post") {
      throw refusedAs("conflict", error.code, reason);
    }
    throw error;
  }
}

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
