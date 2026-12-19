import type { Cells } from "@shoutory/core/import/columns";
import { instantText, openSlots, QUEUE_LIMITS } from "@shoutory/core/queue";
import { localOf } from "@shoutory/core/time";
import type { TenantTx } from "@shoutory/db/context";
import { type QueueRow, readQueues, slotsOfRow } from "../../routes/queues/queues.js";

// A row with no written date and time takes a slot of the one queue that holds all of its channels. The proposal is made
// at validation and kept on the row; a person may overwrite it by writing a time, and the commit claims the slot again.
const HORIZON_DAYS = 365;
const DAY_MS = 86_400_000;
const UUID_LIST = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

type NoSlot = "queue_choice_required" | "set_a_schedule_or_write_the_date" | "no_free_slot";
export type Outcome = { queueId: string; at: string } | { reason: NoSlot };

export const hasWrittenTime = (cells: Cells): boolean =>
  cells.local_date.trim() !== "" || cells.local_time.trim() !== "";

export const channelsOf = (cells: Cells): string[] => [
  ...new Set((cells.channels.match(UUID_LIST) ?? []).map((id) => id.toLowerCase())),
];

/** The medium ids of the cell and of the links the fetch step stored, as the one cell the row checks read. */
export function effectiveCells(cells: Cells, media: readonly string[]): Cells {
  const ids = [
    ...new Set([...(cells.media_ids.match(UUID_LIST) ?? []).map((id) => id.toLowerCase()), ...media]),
  ];
  return { ...cells, media_ids: ids.join(";") };
}

/** The cells with the date and time of an instant, written in the zone the row names or else the workspace's. */
export function withProposedTime(cells: Cells, at: string, workspaceZone: string): Cells {
  const zone = cells.time_zone.trim() === "" ? workspaceZone : cells.time_zone.trim();
  const { date, time } = localOf(at, zone);
  return { ...cells, local_date: date, local_time: time };
}

const queuesOf = (channels: readonly string[], queues: readonly QueueRow[]): QueueRow[] =>
  queues.filter((queue) => channels.every((id) => queue.channel_ids.includes(id)));

/** What a row keeps of its outcome: the proposed slot, or the reason it has none. A row with a written time has neither. */
export interface SlotColumns {
  slot_queue: string | null;
  slot_at: string | null;
  slot_reason: NoSlot | null;
}

export function slotColumns(outcome: Outcome | undefined): SlotColumns {
  if (outcome === undefined) return { slot_queue: null, slot_at: null, slot_reason: null };
  if ("reason" in outcome) return { slot_queue: null, slot_at: null, slot_reason: outcome.reason };
  return { slot_queue: outcome.queueId, slot_at: outcome.at, slot_reason: null };
}

/** The cells a row is checked as, and whether its time is judged: a row with no slot is judged as a draft. */
export function judgedAs(
  cells: Cells,
  outcome: Outcome | undefined,
  workspaceZone: string,
): { cells: Cells; time: "check" | "skip" } {
  if (hasWrittenTime(cells)) return { cells, time: "check" };
  if (outcome !== undefined && "at" in outcome)
    return { cells: withProposedTime(cells, outcome.at, workspaceZone), time: "check" };
  return { cells, time: "skip" };
}

async function heldIn(tx: TenantTx, workspaceId: string, queue: string, from: Date, until: Date) {
  const taken = await tx.query<{ slot_at: Date }>(
    `SELECT slot_at FROM app.queue_slot_claims
      WHERE workspace_id = $1 AND queue_id = $2 AND slot_at > $3 AND slot_at <= $4`,
    [workspaceId, queue, from, until],
  );
  return new Set(taken.rows.map((row) => instantText(row.slot_at)));
}

/** The free slots of a queue after `from`, up to a year ahead, in order, at most `limit`. */
async function openFor(
  tx: TenantTx,
  workspaceId: string,
  queue: QueueRow,
  range: { now: Date; from: Date },
  limit: number,
): Promise<string[]> {
  const until = new Date(range.now.getTime() + HORIZON_DAYS * DAY_MS);
  const held = await heldIn(tx, workspaceId, queue.id, range.from, until);
  return openSlots(slotsOfRow(queue), queue.tz, range.from.toISOString(), instantText(until), held, limit);
}

export interface Need {
  rowNo: number;
  channels: string[];
}

export interface HeldSlot {
  queueId: string;
  at: string;
}

/**
 * The queue and slot of each row that needs one, in row order; a row that cannot have one gets the reason. `held` are
 * the slots other rows of the file already keep, which no row here takes.
 */
export async function assignSlots(
  tx: TenantTx,
  workspaceId: string,
  needs: readonly Need[],
  now: Date,
  held: readonly HeldSlot[] = [],
): Promise<Map<number, Outcome>> {
  const queues = await readQueues(tx, workspaceId);
  const heldKeys = new Set(held.map((slot) => `${slot.queueId}|${instantText(new Date(slot.at))}`));
  const free = new Map<string, string[]>();
  const answers = new Map<number, Outcome>();
  for (const need of needs) {
    const holders = queuesOf(need.channels, queues);
    const queue = holders[0];
    if (holders.length !== 1 || queue === undefined || queue.paused) {
      answers.set(need.rowNo, {
        reason: holders.length === 0 ? "set_a_schedule_or_write_the_date" : "queue_choice_required",
      });
      continue;
    }
    if (!free.has(queue.id)) {
      const open = await openFor(tx, workspaceId, queue, { now, from: now }, needs.length + held.length);
      free.set(
        queue.id,
        open.filter((at) => !heldKeys.has(`${queue.id}|${at}`)),
      );
    }
    const at = free.get(queue.id)?.shift();
    answers.set(need.rowNo, at === undefined ? { reason: "no_free_slot" } : { queueId: queue.id, at });
  }
  return answers;
}

/** The slots a commit may take for a row, from its proposal on: the definer claims the first one still free. */
export async function candidatesFor(
  tx: TenantTx,
  workspaceId: string,
  queueId: string,
  range: { now: Date; from: Date },
): Promise<string[]> {
  const queue = (await readQueues(tx, workspaceId)).find((one) => one.id === queueId);
  return queue === undefined ? [] : openFor(tx, workspaceId, queue, range, QUEUE_LIMITS.candidates);
}
