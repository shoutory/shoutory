import { z } from "zod";
import { codePoints } from "../content/document.js";

// A comment names a range of one variant's text in one version. Offsets count code points, as the database counts
// characters, so an emoji or a combining mark never shifts a range; the browser converts from UTF-16 units.

export const QUOTE_MAX = 500;

const quoteText = z
  .string()
  .refine(
    (value) =>
      value.isWellFormed() &&
      !value.includes("\u0000") &&
      codePoints(value) >= 1 &&
      codePoints(value) <= QUOTE_MAX,
    { message: `1 to ${QUOTE_MAX} characters of well-formed text with no U+0000` },
  );

export const anchorSchema = z.strictObject({
  variant: z.strictObject({ channel_id: z.guid(), locale: z.string().min(2).max(35).nullable() }),
  start: z.int().nonnegative(),
  end: z.int().positive(),
  quote: quoteText,
});
export type Anchor = z.infer<typeof anchorSchema>;

/** Whether the range is not empty, lies inside the text, and its quote is the text it covers. */
export function checkAnchor(anchor: Anchor, variantText: string): boolean {
  if (anchor.start >= anchor.end) return false;
  const points = Array.from(variantText);
  return anchor.end <= points.length && points.slice(anchor.start, anchor.end).join("") === anchor.quote;
}

export type AnchorState = { state: "current"; start: number } | { state: "text_changed"; start: null };

/**
 * Whether the quote is still in the text, and where: the copy nearest the stored start, so an insertion before it moves
 * the comment along. A phrase that occurs twice may rebind to the other copy.
 */
export function anchorState(anchor: Anchor, variantText: string): AnchorState {
  let best: number | null = null;
  let unit = 0;
  let point = 0;
  for (
    let at = variantText.indexOf(anchor.quote);
    at !== -1;
    at = variantText.indexOf(anchor.quote, at + 1)
  ) {
    while (unit < at) {
      unit += (variantText.codePointAt(unit) ?? 0) > 0xffff ? 2 : 1;
      point += 1;
    }
    if (best === null || Math.abs(point - anchor.start) < Math.abs(best - anchor.start)) best = point;
  }
  return best === null ? { state: "text_changed", start: null } : { state: "current", start: best };
}

const BODY_MAX = 2000;
const REPLACEMENT_MAX = 100_000;

const commentBody = z
  .string()
  .refine((value) => value.isWellFormed() && !value.includes("\u0000") && codePoints(value) >= 1, {
    message: "well-formed text with no U+0000",
  })
  .refine((value) => codePoints(value) <= BODY_MAX, { message: `at most ${BODY_MAX} characters` });

const replacementText = z
  .string()
  .refine((value) => value.isWellFormed() && !value.includes("\u0000"), {
    message: "well-formed text with no U+0000",
  })
  .refine((value) => codePoints(value) <= REPLACEMENT_MAX, {
    message: `at most ${REPLACEMENT_MAX} characters`,
  });

const visibilitySchema = z.enum(["team", "client"]);

export const commentInput = z
  .strictObject({
    version_id: z.uuid().transform((id) => id.toLowerCase()),
    anchor: anchorSchema.nullable(),
    visibility: visibilitySchema,
    body: commentBody,
    suggestion: z.strictObject({ replacement: replacementText }).nullable(),
  })
  .refine((input) => input.suggestion === null || input.anchor !== null, {
    message: "a suggestion needs an anchor",
    path: ["suggestion"],
  });

/** One change to a comment: who sees it, or its words, never both. */
export const commentChange = z
  .strictObject({ visibility: visibilitySchema.optional(), body: commentBody.optional() })
  .refine((change) => (change.visibility === undefined) !== (change.body === undefined), {
    message: "change who sees the comment, or its words",
  });

export type AnchorStanding = "current" | "moved" | "text_changed";

/** Where a stored anchor stands against the text of the post's current version; a comment on the whole post has none. */
export function standingOf(anchor: Anchor | null, variantText: string | null): AnchorStanding | null {
  if (anchor === null) return null;
  if (variantText === null) return "text_changed";
  const found = anchorState(anchor, variantText);
  if (found.state === "text_changed") return "text_changed";
  return found.start === anchor.start ? "current" : "moved";
}
