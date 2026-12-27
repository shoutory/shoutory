import { z } from "zod";

// The posts of a queue and where a move puts them. A move in the order keeps the slot times and hands them round, so a
// post that cannot move keeps its slot.
export const queuedSchema = z.object({
  version: z.number(),
  posts: z.array(
    z.object({
      post_id: z.string(),
      slot_at: z.string(),
      excerpt: z.string().nullable(),
      fixed: z.enum(["held", "left"]).nullable(),
    }),
  ),
  more: z.boolean().default(false),
});
export type Queued = z.infer<typeof queuedSchema>;
export type QueuedPost = Queued["posts"][number];

export const arrangedSchema = z.object({
  version: z.number(),
  moved: z.array(
    z.object({ post_id: z.string(), slot_at: z.string(), outcome: z.string().default("scheduled") }),
  ),
});

export interface Move {
  post_id: string;
  slot_at: string;
}

/** The moment of a text that names its zone, so one slot written two ways is one slot. */
export const instantOf = (text: string) => new Date(text).getTime();
const sameInstant = (a: string, b: string) => instantOf(a) === instantOf(b);

export const movable = (posts: readonly QueuedPost[]) => posts.filter((one) => one.fixed === null);

/** The moves that put a post at place `to` among the posts that can move; none when it is already there. */
export function reorder(posts: readonly QueuedPost[], id: string, to: number): Move[] {
  const free = movable(posts);
  const from = free.findIndex((one) => one.post_id === id);
  if (from < 0 || to < 0 || to >= free.length || from === to) return [];
  const order = [...free];
  order.splice(to, 0, ...order.splice(from, 1));
  return order.flatMap((one, at) => {
    const slot = free[at]?.slot_at;
    return slot === undefined || one.post_id === free[at]?.post_id
      ? []
      : [{ post_id: one.post_id, slot_at: slot }];
  });
}

/** The moves that give a post the chosen slot; a post that holds it takes the slot given up. */
export function toSlot(posts: readonly QueuedPost[], id: string, slot: string): Move[] {
  const moving = posts.find((one) => one.post_id === id);
  if (moving === undefined || sameInstant(moving.slot_at, slot)) return [];
  const holder = movable(posts).find((one) => sameInstant(one.slot_at, slot));
  const back = holder === undefined ? [] : [{ post_id: holder.post_id, slot_at: moving.slot_at }];
  return [{ post_id: id, slot_at: slot }, ...back];
}

export function applied(posts: readonly QueuedPost[], moves: readonly Move[]): QueuedPost[] {
  const to = new Map(moves.map((one) => [one.post_id, one.slot_at]));
  return posts
    .map((one) => ({ ...one, slot_at: to.get(one.post_id) ?? one.slot_at }))
    .sort((a, b) => instantOf(a.slot_at) - instantOf(b.slot_at));
}
