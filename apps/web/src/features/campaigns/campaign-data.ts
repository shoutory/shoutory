import { z } from "zod";
import { labelSchema } from "../labels/label-data";

// A campaign has the shape of a label, and is archived instead of deleted.
export const campaignSchema = labelSchema.extend({ archived_at: z.string().nullable() });
export type Campaign = z.infer<typeof campaignSchema>;
