import { type Doc, textOf, withVariant } from "../composer-data";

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
    const variant = doc.variants.find((one) => one.channelId === part[2]);
    const at = Number(part[1]);
    if (!variant || at > variant.threadParts.length) return undefined;
    // The field after the last thread part is the first comment.
    return at === variant.threadParts.length ? variant.firstComment : (variant.threadParts[at] ?? "");
  }
  const variant = doc.variants.find((one) => `text:${one.channelId}` === field);
  return variant ? textOf(doc, variant) : undefined;
}

function withValue(doc: Doc, field: string, text: string): Doc {
  if (field === "text:all") return { ...doc, base: text };
  const part = PART.exec(field);
  if (part) {
    const variant = doc.variants.find((one) => one.channelId === part[2]);
    const at = Number(part[1]);
    const parts = [...(variant?.threadParts ?? [])];
    if (at === parts.length) return withVariant(doc, part[2] ?? "", { firstComment: text });
    parts[at] = text;
    return withVariant(doc, part[2] ?? "", { threadParts: parts });
  }
  return withVariant(doc, field.slice("text:".length), { override: text });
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
  const next = `${current.slice(0, start)}${text}${current.slice(end)}`;
  return { doc: withValue(doc, field, next), field, caret: start + text.length };
}
