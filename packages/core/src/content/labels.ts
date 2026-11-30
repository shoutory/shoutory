import { z } from "zod";

// A label or a campaign is a name with a colour key. The colour is one of a closed set and is shown only as a dot beside
// the name, so no value outside the set is ever stored or drawn.

export const LABEL_COLOURS = ["red", "orange", "green", "teal", "blue", "purple", "pink", "grey"] as const;
export type LabelColour = (typeof LABEL_COLOURS)[number];

export const LABEL_LIMITS = {
  /** Labels, and campaigns, in one workspace: each has this many at most. */
  perWorkspace: 100,
  perPost: 10,
  labelName: 60,
  campaignName: 80,
  filterIds: 10,
} as const;

const colour = z.enum(LABEL_COLOURS);
const version = z.int().positive();

export const labelInput = z.strictObject({
  name: z.string().trim().min(1).max(LABEL_LIMITS.labelName),
  colour,
});
export const labelUpdateInput = labelInput.extend({ version });

export const campaignInput = z.strictObject({
  name: z.string().trim().min(1).max(LABEL_LIMITS.campaignName),
  colour,
});
export const campaignUpdateInput = campaignInput.extend({ version });

// The cap of ten is the definer's, so a list over it is a limit refusal with its reason, not a malformed body.
export const postLabelsInput = z.strictObject({
  label_ids: z.array(z.uuid().transform((id) => id.toLowerCase())).max(100),
});
export const postCampaignInput = z.strictObject({
  campaign_id: z
    .uuid()
    .transform((id) => id.toLowerCase())
    .nullable(),
});
