import { z } from "zod";

// How a network draws a post, as data: a screen draws it from this alone and never learns which network it is. What a
// network's own pages or source do not state is left out, and the screen draws the neutral form of it.

// A number read off a network names where it was read and when.
const measured = <T extends z.ZodNumber>(value: T) =>
  z.strictObject({ value, source: z.url({ protocol: /^https$/ }), checked: z.iso.date() });

// A width divided by a height.
const ratio = z.number().positive().max(100);

const PARTS = ["head", "text", "media", "card", "actions"] as const;

export const lookSchema = z.strictObject({
  frame: z.enum(["column", "message", "headed", "picture_first", "bubble", "full_screen", "pin", "titled"]),
  // The parts of a post from the top down.
  order: z
    .array(z.enum(PARTS))
    .min(1)
    .refine((parts) => new Set(parts).size === parts.length, "a part is listed once")
    .optional(),
  // The shape of the account's picture, and of its initials where there is none.
  avatar: z.strictObject({ shape: z.enum(["round", "square", "none"]) }).optional(),
  media: z
    .strictObject({
      // The narrowest and the widest a lone picture is drawn.
      min: measured(ratio).optional(),
      max: measured(ratio).optional(),
      // How several pictures stand together, and the most of them that are shown.
      grid: z.enum(["tiles", "slides", "stack"]).optional(),
      most: measured(z.int().positive().max(100)).optional(),
    })
    .optional(),
  card: z
    .strictObject({
      ratio: measured(ratio).optional(),
      place: z.enum(["above_text", "below_text"]).optional(),
      // A post with a picture or a video shows no link card.
      only_without_media: z.boolean().optional(),
    })
    .optional(),
  // How many marks stand under a post.
  actions: measured(z.int().min(0).max(5)).optional(),
});
