import { z } from "zod";

// A pool as the API answers it. The status words and the plan come from the server; nothing here guesses one.
export const poolSchema = z.object({
  id: z.string(),
  queue_id: z.string(),
  queue_name: z.string(),
  min_gap_days: z.number(),
  version: z.number(),
  last_fill_at: z.string().nullable(),
  last_fill_status: z.string().nullable(),
  items: z.array(
    z.object({
      id: z.string(),
      post_id: z.string(),
      last_used_at: z.string(),
      uses: z.number(),
      text: z.string(),
      blocked: z.enum(["source_deleted"]).optional(),
    }),
  ),
  next_picks: z.array(z.object({ slot: z.string(), item_id: z.string() })),
  held_back: z.array(z.object({ slot: z.string(), reason: z.string() })),
});
export type Pool = z.infer<typeof poolSchema>;
export type PoolItem = Pool["items"][number];
export const poolList = z.array(poolSchema);

export const itemSchema = z.object({ id: z.string(), pool_id: z.string(), post_id: z.string() });

export const publishedPosts = z.object({
  data: z.array(z.object({ id: z.string(), excerpt: z.string().nullable() })),
  meta: z.object({ next_cursor: z.string().nullable() }),
});
export const queueNames = z.array(z.object({ id: z.string(), name: z.string() }));

export const MIN_GAP = 1;
export const MAX_GAP = 365;

/** The days the member typed, as a whole number in range, else null. */
export const gapOf = (text: string): number | null => {
  const value = Number(text.trim());
  return Number.isInteger(value) && value >= MIN_GAP && value <= MAX_GAP ? value : null;
};
