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
  last_counts: z.object({ created: z.number(), failed: z.number(), listed: z.number() }).nullable(),
  last_fetched_at: z.string().nullable(),
  next_fetch_at: z.string(),
  version: z.number(),
  channels: z.array(z.object({ id: z.string(), name: z.string() })),
});
export type Feed = z.infer<typeof feedSchema>;
export const feedList = z.object({ items: z.array(feedSchema) });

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
