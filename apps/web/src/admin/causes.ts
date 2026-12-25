import { z } from "zod";

const cause = z.object({
  cause: z.string(),
  count: z.number().optional(),
  provider_id: z.string().optional(),
});
export type Cause = z.infer<typeof cause>;

/** What is wrong with the installation and when that was worked out. `list` is null where it could not be read. */
export const causesSchema = z.object({
  as_of: z.string().nullable(),
  list: z.array(cause).nullable(),
  unavailable: z.array(z.string()),
});

/** A check on a timer is not the person's activity: without this the open tab would keep their session alive. */
export const BACKGROUND_READ = { headers: { "X-Shoutory-Session-Peek": "1" } };
