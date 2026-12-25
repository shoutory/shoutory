import { z } from "zod";

const ended = z.object({
  published: z.number(),
  partly_published: z.number(),
  failed: z.number(),
  missed: z.number(),
  recorded: z.number(),
  // Null where nothing was published or failed, which is no rate rather than a rate of zero.
  success_rate: z.number().nullable(),
});
export type Ended = z.infer<typeof ended>;

const day = z.object({ day: z.string(), published: z.number(), failed: z.number() });
export type Day = z.infer<typeof day>;

// Since the start, nothing is "new": the figure is null.
const sized = z.object({ total: z.number(), new: z.number().nullable() });

export const platformNumbersSchema = z.object({
  as_of: z.string(),
  posts: ended,
  has_endings: z.boolean(),
  by_network: z.array(ended.extend({ provider_id: z.string() })),
  by_origin: z.array(ended.extend({ origin: z.enum(["app", "api", "agents", "imports", "automatic"]) })),
  by_day: z.array(day).nullable(),
  organizations: z.object({ active: z.number(), idle: z.number() }),
  people: sized,
  workspaces: sized,
  channels: sized,
  channels_to_reconnect: z.number(),
  scheduled: z.number(),
  files: z.number(),
  stored_bytes: z.number(),
  first_post: z.object({ organizations: z.number(), median_seconds: z.number().nullable() }),
});
export type PlatformNumbers = z.infer<typeof platformNumbersSchema>;
