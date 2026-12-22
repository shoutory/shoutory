import { z } from "zod";
import { linkWarnings } from "../links/links-data";

// A queue as the API answers it; its slots are the weekly (weekday, local time) pairs of its one zone.
export const queueSchema = z.object({
  id: z.string(),
  name: z.string(),
  tz: z.string(),
  paused: z.boolean(),
  version: z.number(),
  slots: z.array(z.object({ weekday: z.number(), local_time: z.string() })),
  channel_ids: z.array(z.string()),
});
export type Queue = z.infer<typeof queueSchema>;

export const impactSchema = z.object({
  held: z.number(),
  would_miss: z.array(z.object({ variant_id: z.string(), post_id: z.string(), due_at: z.string() })),
  truncated: z.boolean(),
});
export type Impact = z.infer<typeof impactSchema>;

export const freeSlotsSchema = z.object({ slots: z.array(z.string()), horizon_days: z.number() });

export const addedSchema = z.object({
  post_id: z.string(),
  queue_id: z.string(),
  slot_at: z.string().nullable(),
  variant_ids: z.array(z.string()),
  due_at: z.string().nullable(),
  outcome: z.enum(["scheduled", "needs_approval"]),
  warnings: linkWarnings,
});

/** 1 is Monday and 7 is Sunday, as the server counts. A fixed Monday gives each day its own name in any language. */
export const WEEKDAYS = [1, 2, 3, 4, 5, 6, 7] as const;
export const weekdayDate = (weekday: number): Date => new Date(Date.UTC(2024, 0, weekday));

/** A queue as the editor holds it: what a save sends. */
export interface QueueDraft {
  name: string;
  tz: string;
  slots: { weekday: number; local_time: string }[];
  channel_ids: string[];
}

export const EMPTY_DRAFT = (tz: string): QueueDraft => ({ name: "", tz, slots: [], channel_ids: [] });
export const draftOf = (queue: Queue): QueueDraft => ({
  name: queue.name,
  tz: queue.tz,
  slots: queue.slots.map((slot) => ({ ...slot })),
  channel_ids: [...queue.channel_ids],
});
