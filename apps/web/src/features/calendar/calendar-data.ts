import { z } from "zod";
import { type Colour, colourSchema } from "../labels/label-data";

// One scheduled target as the calendar read answers it. The excerpt is a member's text and a label colour is a closed
// key; both are shown as text and as a key the card knows, whatever the server sent.
const itemSchema = z.object({
  variant_id: z.string(),
  post_id: z.string(),
  channel_id: z.string(),
  channel_name: z.string().nullish(),
  locale: z.string().nullable().default(null),
  due_at: z.string(),
  local_due: z.string(),
  due_tz: z.string(),
  state: z.string(),
  hold_reason: z.string().nullable(),
  author_kind: z.string(),
  excerpt: z.string().nullable(),
  unscheduled_change: z.boolean().optional(),
  labels: z.array(z.object({ id: z.string(), name: z.string(), colour: z.string() })),
  actions: z.array(z.string()),
  move_reason: z.string().nullable(),
  approval_covers: z.boolean().default(false),
});
export type CalendarItem = z.infer<typeof itemSchema>;

export const answerSchema = z.object({ items: z.array(itemSchema), truncated: z.boolean() });

/** A label colour the card knows, else the neutral one. */
export const colourOf = (raw: string): Colour => {
  const known = colourSchema.safeParse(raw);
  return known.success ? known.data : "grey";
};
