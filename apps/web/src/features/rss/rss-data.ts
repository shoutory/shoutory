import { z } from "zod";

// A feed as the API answers it. Its status words come only from the server's last fetch; nothing here guesses one.
export const feedSchema = z.object({
  id: z.string(),
  url: z.string(),
  interval_minutes: z.number(),
  active: z.boolean(),
  pause_reason: z.string().nullable(),
  failures: z.number(),
  last_status: z.string().nullable(),
  // A feed with a queue also says how many items went into it and why the others stayed drafts.
  last_counts: z
    .object({
      created: z.number(),
      failed: z.number(),
      listed: z.number(),
      queued: z.number().optional(),
      drafts: z.record(z.string(), z.number()).optional(),
    })
    .nullable(),
  queue_id: z.string().nullable(),
  daily_cap: z.number(),
  add_signature: z.boolean().default(false),
  last_fetched_at: z.string().nullable(),
  next_fetch_at: z.string(),
  version: z.number(),
  channels: z.array(z.object({ id: z.string(), name: z.string() })),
});
export type Feed = z.infer<typeof feedSchema>;
export const feedList = z.object({
  items: z.array(feedSchema),
  approval_policy: z.boolean().default(false),
});

export const DRAFTS = "drafts";
export const MAX_CAP = 50;
export interface QueueValue {
  queue: string;
  cap: string;
}
export const capOf = (text: string): number | null => {
  const value = Number(text.trim());
  return Number.isInteger(value) && value >= 1 && value <= MAX_CAP ? value : null;
};
export const queueBody = ({ queue, cap }: QueueValue) =>
  queue === DRAFTS ? { queue_id: null } : { queue_id: queue, daily_cap: capOf(cap) };

export const channelRows = z.array(
  z.object({
    id: z.string(),
    provider_id: z.string(),
    display_name: z.string(),
    nickname: z.string().nullable().default(null),
  }),
);
export const MIN_INTERVAL = 15;
export const MAX_INTERVAL = 1440;

/** The address the member typed, trimmed; an address of another kind is refused by the server with its own reason. */
export const addressOf = (text: string): string => text.trim();

export const intervalOf = (text: string): number | null => {
  const value = Number(text.trim());
  return Number.isInteger(value) && value >= MIN_INTERVAL && value <= MAX_INTERVAL ? value : null;
};
