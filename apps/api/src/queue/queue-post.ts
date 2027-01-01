import { occurrenceAt, QUEUE_LIMITS } from "@shoutory/core/queue";
import type { ReasonCode } from "@shoutory/core/reasons/catalog";
import type { TenantTx } from "@shoutory/db/context";
import { nameSlotOffsets } from "../context/named-offsets.js";
import { workspaceDue } from "../context/workspace-time.js";
import { definerRefusal } from "../errors/definer-refusal.js";
import { Refusal } from "../errors/refusal.js";
import { freeSlots, readQueue, slotsOfRow } from "./queues.js";

// What a caller asks of a queue: the next free slot, a named one, or a date of their own.
export interface Given {
  readonly queue_id: string;
  readonly slot_at?: string | undefined;
  readonly local_due?: string | undefined;
  readonly due_tz?: string | undefined;
  readonly fold?: "earlier" | "later" | undefined;
  readonly variant_ids?: string[] | undefined;
  readonly require_approval?: boolean | undefined;
}

const refused = (reason: ReasonCode) =>
  new Refusal("unprocessable_content", `add to queue refused: ${reason}`, { details: { reason } });

interface Plan {
  readonly candidates: string[];
  readonly mode: "slot" | "date";
  readonly date: Awaited<ReturnType<typeof workspaceDue>> | undefined;
}

// The instants the definer may take from: the member's date, the one slot named, or the free slots in order.
export async function planOf(
  tx: TenantTx,
  args: { workspaceId: string; postId: string; given: Given; from: Date },
): Promise<Plan> {
  const { workspaceId, postId, given, from } = args;
  const queue = await readQueue(tx, workspaceId, given.queue_id);
  if (given.local_due !== undefined) {
    const date = await workspaceDue(tx, workspaceId, given.local_due, given.fold, given.due_tz);
    return { candidates: [date.due_at], mode: "date", date };
  }
  if (given.slot_at !== undefined) {
    const named = occurrenceAt(slotsOfRow(queue), queue.tz, given.slot_at);
    if (named === null) throw refused("slot_not_in_queue");
    return { candidates: [named], mode: "slot", date: undefined };
  }
  const free = await freeSlots(tx, workspaceId, queue, from, postId);
  if (free.length === 0) throw refused("no_free_slot");
  return { candidates: free.slice(0, QUEUE_LIMITS.candidates), mode: "slot", date: undefined };
}

interface Allocation {
  slot_at: Date | null;
  picked: string[];
  outcome: "scheduled" | "needs_approval";
}

export async function allocate(
  tx: TenantTx,
  args: { workspaceId: string; given: Given; postId: string; plan: Plan; lead: number; version: string },
): Promise<Allocation> {
  const { workspaceId, given, postId, plan, lead, version } = args;
  await nameSlotOffsets(tx, workspaceId, new Map([[given.queue_id, plan.candidates]]));
  const done = await tx
    .query<Allocation>(
      "SELECT * FROM app.allocate_queue_slot($1, $2, $3, $4, $5::timestamptz[], $6, $7, $8::uuid[], $9, $10, $11, $12)",
      [
        workspaceId,
        given.queue_id,
        postId,
        plan.mode,
        plan.candidates,
        lead,
        version,
        given.variant_ids ?? null,
        plan.date?.local_due ?? null,
        plan.date?.due_tz ?? null,
        plan.date?.chosen ?? null,
        given.require_approval === true,
      ],
    )
    .catch((error: unknown) => {
      throw definerRefusal(error) ?? error;
    });
  const row = done.rows[0];
  if (row === undefined) throw new Error("the queue answered nothing");
  return row;
}
