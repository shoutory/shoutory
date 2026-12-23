import { z } from "zod";
import { asRecord } from "./result.js";

export const scheduledTimes = z
  .array(z.object({ channel_id: z.string(), due_at: z.string(), local_due: z.string(), due_tz: z.string() }))
  .optional();

// When each channel of a post goes out, as its route answers the post; a post with no time says nothing.
export function scheduledOf(post: Record<string, unknown>) {
  const targets = Array.isArray(post.targets) ? post.targets.map(asRecord) : [];
  const timed = targets.flatMap(({ channel_id, due_at, local_due, due_tz }) =>
    typeof due_at === "string"
      ? [{ channel_id: String(channel_id), due_at, local_due: String(local_due), due_tz: String(due_tz) }]
      : [],
  );
  return timed.length === 0 ? {} : { scheduled: timed };
}
