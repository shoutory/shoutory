import { instantText, openSlots, QUEUE_LIMITS, type Slot, slotsOf } from "@shoutory/core/queue";
import type { TenantTx } from "@shoutory/db/context";
import type { HealthProvider } from "../channels/health.js";
import { Refusal } from "../errors/refusal.js";

type Providers = Readonly<Record<string, HealthProvider>>;

export const QUEUES = `SELECT q.id, q.name, q.tz, q.paused_at, q.paused_at IS NOT NULL AS paused, q.version,
    coalesce((SELECT jsonb_agg(jsonb_build_object('weekday', s.weekday, 'local_time', to_char(s.local_time, 'HH24:MI'))
        ORDER BY s.weekday, s.local_time)
      FROM app.queue_slots AS s WHERE s.workspace_id = q.workspace_id AND s.queue_id = q.id), '[]'::jsonb) AS slots,
    coalesce((SELECT jsonb_agg(c.channel_id ORDER BY c.channel_id)
      FROM app.queue_channels AS c WHERE c.workspace_id = q.workspace_id AND c.queue_id = q.id), '[]'::jsonb)
      AS channel_ids
  FROM app.queues AS q WHERE q.workspace_id = $1 AND ($2::uuid IS NULL OR q.id = $2::uuid)
  ORDER BY q.created_at, q.id LIMIT ${QUEUE_LIMITS.queues}`;

export interface QueueRow {
  id: string;
  name: string;
  tz: string;
  paused: boolean;
  slots: { weekday: number; local_time: string }[];
  channel_ids: string[];
}

export async function readQueues(tx: TenantTx, workspaceId: string): Promise<QueueRow[]> {
  return (await tx.query<QueueRow>(QUEUES, [workspaceId, null])).rows;
}

/** The one unpaused queue that holds every one of the channels, or why there is none to take. */
export async function holdingQueue(
  tx: TenantTx,
  workspaceId: string,
  channels: readonly string[],
): Promise<QueueRow | "no_queue" | "queue_choice"> {
  const holders = (await readQueues(tx, workspaceId)).filter((queue) =>
    channels.every((id) => queue.channel_ids.includes(id)),
  );
  const queue = holders[0];
  if (queue === undefined) return "no_queue";
  return holders.length !== 1 || queue.paused ? "queue_choice" : queue;
}

export async function readQueue(tx: TenantTx, workspaceId: string, queueId: string): Promise<QueueRow> {
  const found = await tx.query<QueueRow>(QUEUES, [workspaceId, queueId]);
  const row = found.rows[0];
  if (row === undefined) throw new Refusal("not_found", "queue row not visible");
  return row;
}

export const slotsOfRow = (row: QueueRow): Slot[] => slotsOf(row.slots);

// The longest dispatch margin of the providers: a time that close to now is no use.
const longestMargin = (providerIds: readonly string[], providers: Providers): number =>
  Math.max(
    0,
    ...providerIds.map((id) =>
      Object.hasOwn(providers, id) ? (providers[id]?.manifest.dispatchMarginSeconds ?? 0) : 0,
    ),
  );

// The longest dispatch margin of the providers the post's channels belong to.
export async function marginSeconds(
  tx: TenantTx,
  workspaceId: string,
  postId: string,
  providers: Providers,
): Promise<number> {
  const found = await tx.query<{ provider_id: string }>(
    `SELECT DISTINCT c.provider_id FROM app.post_variants AS v
       JOIN app.channels AS c ON c.workspace_id = v.workspace_id AND c.id = v.channel_id
      WHERE v.workspace_id = $1 AND v.post_id = $2`,
    [workspaceId, postId],
  );
  return longestMargin(
    found.rows.map((row) => row.provider_id),
    providers,
  );
}

const DAY_MS = 86_400_000;

// The free slots of the queue after `from`, as the route offers them: every slot inside the 60-day horizon that no
// post holds yet, in order. The horizon is measured on the database's clock, which refuses a slot past it, while `from`
// (now plus the dispatch margin) only skips the slots too close to use. The slot the named post already holds counts as
// free for it, so asking again finds it.
export async function freeSlots(
  tx: TenantTx,
  workspaceId: string,
  queue: QueueRow,
  from: Date,
  post?: string,
): Promise<string[]> {
  const read = await tx.query<{ at: Date }>("SELECT now() AS at");
  const until = new Date((read.rows[0]?.at ?? from).getTime() + QUEUE_LIMITS.horizonDays * DAY_MS);
  const taken = await tx.query<{ slot_at: Date }>(
    `SELECT slot_at FROM app.queue_slot_claims
      WHERE workspace_id = $1 AND queue_id = $2 AND slot_at > $3 AND slot_at <= $4
        AND ($5::uuid IS NULL OR post_id <> $5::uuid)`,
    [workspaceId, queue.id, from, until, post ?? null],
  );
  const held = new Set(taken.rows.map((row) => instantText(row.slot_at)));
  return openSlots(
    slotsOfRow(queue),
    queue.tz,
    from.toISOString(),
    instantText(until),
    held,
    QUEUE_LIMITS.candidates,
  );
}
