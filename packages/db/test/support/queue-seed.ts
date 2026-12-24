import type { TenantCtx } from "../../src/context/with-tenant.js";
import type { Answer } from "./approval-db.js";
import { freshWorkspace, plantChannel, plantPost, seat } from "./approval-seed.js";
import { type Db, force } from "./hold-seed.js";
import { U } from "./members-seed.js";

// A queue whose posts each hold a slot of their own, as adding them to the queue leaves them, and the call that
// arranges them.

export interface Queued {
  post: string;
  variant: string;
  slot: Date;
}

export interface QueueWorld {
  ws: string;
  queue: string;
  version: number;
  channel: string;
  posts: Queued[];
}

const DAY_MS = 86_400_000;

/** A slot a whole number of days after the first, on a whole minute. */
export const later = (from: Date, days: number) => new Date(from.getTime() + days * DAY_MS);

async function queueIn(t: Db, ws: string, channel: string) {
  const [queue] = await t.rows(
    "INSERT INTO app.queues (workspace_id, name, tz) VALUES ($1, $2, 'UTC') RETURNING id, version",
    [ws, `queue ${channel}`],
  );
  await t.rows("INSERT INTO app.queue_channels (workspace_id, queue_id, channel_id) VALUES ($1, $2, $3)", [
    ws,
    queue?.id,
    channel,
  ]);
  return { queue: queue?.id as string, version: queue?.version as number };
}

async function takeSlot(t: Db, w: Pick<QueueWorld, "ws" | "queue">, one: Queued): Promise<void> {
  await force(
    t,
    "UPDATE app.post_variants SET due_at = $2, local_due = $2::timestamptz AT TIME ZONE 'UTC' WHERE id = $1",
    [one.variant, one.slot],
  );
  await force(t, "UPDATE app.posts SET queue_id = $2, queue_slot_at = $3 WHERE id = $1", [
    one.post,
    w.queue,
    one.slot,
  ]);
  await force(
    t,
    "INSERT INTO app.queue_slot_claims (workspace_id, queue_id, slot_at, post_id) VALUES ($1, $2, $3, $4)",
    [w.ws, w.queue, one.slot, one.post],
  );
}

/** A queued post in a second queue of the same workspace. */
export async function otherQueuePost(t: Db, w: QueueWorld): Promise<Queued> {
  const channel = await t.admin((admin) => plantChannel(admin, w.ws));
  const second = await queueIn(t, w.ws, channel);
  const planted = await t.admin((admin) =>
    plantPost(admin, w.ws, { channels: [channel], state: "scheduled" }),
  );
  const slot = later((w.posts.at(-1) as Queued).slot, 3);
  const one = { post: planted.post, variant: planted.variants[0] as string, slot };
  await takeSlot(t, { ws: w.ws, queue: second.queue }, one);
  return one;
}

/** `count` scheduled posts, the first `firstInSeconds` from now and each next one a day later. */
export async function queueWorld(t: Db, count = 3, firstInSeconds = 86_400): Promise<QueueWorld> {
  const ws = await t.admin((admin) => freshWorkspace(admin));
  const channel = await t.admin((admin) => plantChannel(admin, ws));
  const first = new Date(Math.ceil((Date.now() + firstInSeconds * 1000) / 60_000) * 60_000);
  const made = { ws, channel, ...(await queueIn(t, ws, channel)) };
  // A slot every day at the first post's time, so every post's time and the free days after them are slots.
  await t.rows(
    `INSERT INTO app.queue_slots (workspace_id, queue_id, weekday, local_time)
     SELECT $1, $2, day, ($3::timestamptz AT TIME ZONE 'UTC')::time FROM generate_series(1, 7) AS day`,
    [ws, made.queue, first],
  );
  const posts: Queued[] = [];
  for (let i = 0; i < count; i += 1) {
    const planted = await t.admin((admin) =>
      plantPost(admin, ws, { channels: [channel], state: "scheduled" }),
    );
    const one = { post: planted.post, variant: planted.variants[0] as string, slot: later(first, i) };
    await takeSlot(t, made, one);
    posts.push(one);
  }
  return { ...made, posts };
}

export const ARRANGE = `SELECT * FROM app.queue_arrange($1::uuid, $2::uuid, $3::int, $4::jsonb, $5::boolean)`;

export type Move = readonly [post: string, slot: Date];

export const arrangeParams = (w: QueueWorld, moves: readonly Move[], confirm = false) => [
  w.ws,
  w.queue,
  w.version,
  JSON.stringify(moves.map(([post, slot]) => ({ post_id: post, slot_at: slot.toISOString() }))),
  confirm,
];

export const arrange = (
  t: Db,
  w: QueueWorld,
  moves: readonly Move[],
  o: { confirm?: boolean; ctx?: TenantCtx } = {},
): Promise<Answer> => t.exec(o.ctx ?? seat(U.editor, w.ws), ARRANGE, arrangeParams(w, moves, o.confirm));

/** Where each post of the queue stands: the slot it holds and the time its variant goes out, in the world's order. */
export async function standing(t: Db, w: QueueWorld) {
  const rows = await t.rows(
    `SELECT p.id AS post, k.slot_at AS slot, v.due_at AS due, v.schedule_state AS state FROM app.posts AS p
       JOIN app.post_variants AS v ON v.post_id = p.id
       LEFT JOIN app.queue_slot_claims AS k ON k.post_id = p.id
     WHERE p.workspace_id = $1`,
    [w.ws],
  );
  return w.posts.map((one) => {
    const row = rows.find((found) => found.post === one.post);
    return {
      slot: (row?.slot as Date | undefined)?.toISOString(),
      due: (row?.due as Date | undefined)?.toISOString(),
      state: row?.state as string | undefined,
    };
  });
}

export const at = (slot: Date, state = "scheduled") => ({
  slot: slot.toISOString(),
  due: slot.toISOString(),
  state,
});
