import { type Anchor, anchorSchema, QUOTE_MAX } from "@shoutory/core/comments";
import { z } from "zod";

export type { Anchor };

const commentSchema = z.object({
  id: z.string(),
  version_id: z.string(),
  anchor: anchorSchema.nullable(),
  anchor_state: z.enum(["current", "moved", "text_changed"]).nullable(),
  author_kind: z.string(),
  author_name: z.string().nullable().default(null),
  visibility: z.enum(["team", "client"]),
  can_change_visibility: z.boolean(),
  can_edit: z.boolean().default(false),
  can_delete: z.boolean().default(false),
  edited_at: z.string().nullable().default(null),
  body: z.string(),
  suggestion: z.object({ replacement: z.string() }).nullable(),
  applied_version_id: z.string().nullable(),
  resolved_at: z.string().nullable(),
  created_at: z.string(),
});
export type Comment = z.infer<typeof commentSchema>;
export const commentList = z.array(commentSchema);

export type Visibility = Comment["visibility"];

export type Picked = { kind: "anchor"; anchor: Anchor } | { kind: "empty" } | { kind: "too_long" };

/**
 * The anchor of a selection. The browser counts UTF-16 units; the server counts code points, so an emoji in front of
 * the selection never moves it.
 */
export function pickAnchor(
  text: string,
  startUnit: number,
  endUnit: number,
  variant: Anchor["variant"],
): Picked {
  const quote = text.slice(startUnit, endUnit);
  if (quote.trim() === "") return { kind: "empty" };
  const points = Array.from(quote).length;
  if (points > QUOTE_MAX) return { kind: "too_long" };
  const start = Array.from(text.slice(0, startUnit)).length;
  return { kind: "anchor", anchor: { variant, start, end: start + points, quote } };
}

/** The comment can be applied only where its quote still sits at its stored range, and nothing closed it. */
export const canApply = (comment: Comment): boolean =>
  comment.suggestion !== null &&
  comment.anchor_state === "current" &&
  comment.applied_version_id === null &&
  comment.resolved_at === null;
