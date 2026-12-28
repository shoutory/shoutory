import { findUrls } from "@shoutory/core/counting";
import { mergeUtm, type UtmValues } from "@shoutory/core/links";
import { type Doc, textOf, variantKey, withVariant } from "../composer-data";

/** Where the person's caret was in a field of the composer, saved when the field lost focus. */
export interface Cursor {
  /** The field's `data-field`: `text:all`, `text:<channel>` or `parts.<n>:<channel>`. */
  field: string;
  start: number;
  end: number;
}

interface Written {
  doc: Doc;
  /** The field the text went into and where the caret belongs after it. */
  field: string;
  caret: number;
}

const PART = /^parts\.(\d+):(.+)$/;

// The text the field holds now, or undefined for a field the document does not have.
function valueIn(doc: Doc, field: string): string | undefined {
  if (field === "text:all") return doc.base;
  const part = PART.exec(field);
  if (part) {
    const variant = doc.variants.find((one) => variantKey(one) === part[2]);
    const at = Number(part[1]);
    if (!variant || at > variant.threadParts.length) return undefined;
    // The field after the last thread part is the first comment.
    return at === variant.threadParts.length ? variant.firstComment : (variant.threadParts[at] ?? "");
  }
  const variant = doc.variants.find((one) => `text:${variantKey(one)}` === field);
  return variant ? textOf(doc, variant) : undefined;
}

function withValue(doc: Doc, field: string, text: string): Doc {
  if (field === "text:all") return { ...doc, base: text };
  const part = PART.exec(field);
  if (part) {
    const variant = doc.variants.find((one) => variantKey(one) === part[2]);
    const at = Number(part[1]);
    const parts = [...(variant?.threadParts ?? [])];
    if (at === parts.length) return withVariant(doc, part[2] ?? "", { firstComment: text });
    parts[at] = text;
    return withVariant(doc, part[2] ?? "", { threadParts: parts });
  }
  return withVariant(doc, field.slice("text:".length), { override: text });
}

/**
 * The preset's parameters added to the links of the tab being edited: the base text on the first tab, and on a channel's
 * tab its text, thread parts and first comment. A channel that follows the base keeps following it unless a link changed.
 */
export function withUtm(doc: Doc, tab: string, utm: UtmValues): Doc {
  if (tab === "all") return { ...doc, base: mergeUtm(doc.base, utm) };
  const variant = doc.variants.find((one) => variantKey(one) === tab);
  if (!variant) return doc;
  const text = mergeUtm(textOf(doc, variant), utm);
  return withVariant(doc, tab, {
    ...(text === textOf(doc, variant) ? {} : { override: text }),
    threadParts: variant.threadParts.map((part) => mergeUtm(part, utm)),
    firstComment: mergeUtm(variant.firstComment, utm),
  });
}

/** How many links of the tab being edited the preset would change: a link that already has every parameter is not one. */
export function utmLinkCount(doc: Doc, tab: string, utm: UtmValues): number {
  const variant = tab === "all" ? undefined : doc.variants.find((one) => variantKey(one) === tab);
  if (tab !== "all" && !variant) return 0;
  const texts =
    variant === undefined ? [doc.base] : [textOf(doc, variant), ...variant.threadParts, variant.firstComment];
  return texts.reduce(
    (total, text) => total + findUrls(text).filter(({ url }) => mergeUtm(url, utm) !== url).length,
    0,
  );
}

// After one of these the inserted text joins: nothing, white space, an opening bracket or quote, or a sign that
// begins a tag, a variable or a part of an address. A straight quote opens only where no word stands before it.
const JOINS_AFTER = /(?:^|[\s\p{Ps}\p{Pi}])["']*$|[\s\p{Ps}\p{Pi}/=#@_-]$/u;
const WORD_START = /^[\p{L}\p{N}#@{]/u;
const WORD_END = /[\p{L}\p{M}\p{N}}]$/u;
const WORD_NEXT = /^[\p{L}\p{N}]/u;

// The text with the spaces that keep it from running into the words beside it.
function spaced(before: string, text: string, after: string): string {
  const lead = WORD_START.test(text) && !JOINS_AFTER.test(before) ? " " : "";
  const trail = WORD_END.test(text) && WORD_NEXT.test(after) ? " " : "";
  return `${lead}${text}${trail}`;
}

/**
 * `text` written into the field the caret was last in, over the selection; when that field is gone or none was
 * remembered, at the end of the text of the tab being edited.
 */
export function insertAt(doc: Doc, cursor: Cursor | null, tab: string, text: string): Written {
  const remembered = cursor !== null && valueIn(doc, cursor.field) !== undefined ? cursor : null;
  const field = remembered?.field ?? (tab === "all" ? "text:all" : `text:${tab}`);
  const current = valueIn(doc, field) ?? "";
  const start = Math.min(remembered?.start ?? current.length, current.length);
  const end = Math.min(Math.max(remembered?.end ?? start, start), current.length);
  const [before, after] = [current.slice(0, start), current.slice(end)];
  const added = spaced(before, text, after);
  return { doc: withValue(doc, field, `${before}${added}${after}`), field, caret: start + added.length };
}
