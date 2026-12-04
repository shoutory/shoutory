import { z } from "zod";
import { linkWarnings } from "../links/links-data";

export const idsSchema = z.object({
  variant_ids: z.array(z.string()),
  warnings: linkWarnings,
  outcome: z.enum(["scheduled", "needs_approval"]).default("scheduled"),
  request_id: z.string().nullable().default(null),
});
export const scheduledSchema = idsSchema.extend({ due_at: z.string(), due_tz: z.string() });
