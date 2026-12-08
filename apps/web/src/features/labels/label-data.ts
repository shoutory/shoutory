import { LABEL_COLOURS } from "@shoutory/core/content/labels";
import { z } from "zod";

// A label or a campaign as the API answers it. The colour is one of the closed keys; the name is whatever the member typed.
export const colourSchema = z.enum(LABEL_COLOURS);
export type Colour = z.infer<typeof colourSchema>;

/** The part of a label a post carries. */
export const chipSchema = z.object({ id: z.string(), name: z.string(), colour: colourSchema });

export const labelSchema = chipSchema.extend({ version: z.number(), post_count: z.number() });
export type Label = z.infer<typeof labelSchema>;

// A campaign has the shape of a label, and is archived instead of deleted.
export const campaignSchema = labelSchema.extend({ archived_at: z.string().nullable() });
export type Campaign = z.infer<typeof campaignSchema>;

export const deletedSchema = z.object({ posts: z.number() });

/** What a post carries beside its draft: its labels and its campaign (with whether the campaign is archived). */
export const filingSchema = z.object({
  labels: z.array(chipSchema),
  campaign: chipSchema.extend({ archived: z.boolean() }).nullable(),
});
export type Filing = z.infer<typeof filingSchema>;

/** The words the server gives a refused save, by its reason. Anything else is the plain failure. */
export const NAME_TAKEN = ["label_exists", "campaign_exists"];
export const LIMIT_REASONS = ["label_cap", "campaign_cap", "post_label_cap"];
