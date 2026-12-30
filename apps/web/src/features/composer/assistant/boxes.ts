import { applyDefaults } from "@shoutory/core/content/defaults";
import { type Doc, PARTS_READ, textOf, type VariantDoc, variantKey } from "../composer-data";

// The text being edited that the assistant works on: the shared one, a channel's own, or one part of a thread.
export type Box =
  { kind: "base" } | { kind: "channel"; key: string } | { kind: "part"; key: string; index: number };

// The most ids of answers one text carries; the server takes no more.
const MOST_IDS = 100;

const variantAt = (doc: Doc, key: string) => doc.variants.find((one) => variantKey(one) === key);

/**
 * What a box is known by while its words change. A part has only its place, so it is also known by which list of parts
 * that place is in: nothing asked for it lands in another part.
 */
export function boxId(lines: Lines, box: Box): string {
  if (box.kind === "base") return "base";
  if (box.kind === "channel") return box.key;
  return `${box.key}#${box.index}@${lines.get(box.key) ?? 0}`;
}

/** For each variant, a number that changes once its parts no longer stand where they did. */
export type Lines = ReadonlyMap<string, number>;

interface Thread {
  read: symbol | undefined;
  parts: readonly string[];
  line: number;
}

// Typing changes the words of one part and adding puts one at the end. A move changes two places at once, a removal
// shortens the list, and a list read again from the server is another one.
const samePlaces = (was: Thread, now: Omit<Thread, "line">) =>
  was.read === now.read &&
  now.parts.length >= was.parts.length &&
  was.parts.filter((part, at) => now.parts[at] !== part).length <= 1;

/** Follows the composer's document, to be shown each one of it in turn. */
export function followParts(): (doc: Doc) => Lines {
  const threads = new Map<string, Thread>();
  return (doc) => {
    for (const variant of doc.variants) {
      const key = variantKey(variant);
      const was = threads.get(key);
      const now = { read: variant[PARTS_READ], parts: variant.threadParts };
      const moved = was !== undefined && !samePlaces(was, now);
      threads.set(key, { ...now, line: (was?.line ?? 0) + (moved ? 1 : 0) });
    }
    return new Map([...threads].map(([key, thread]) => [key, thread.line]));
  };
}

/** Undefined once the box is gone. */
export function boxText(doc: Doc, box: Box): string | undefined {
  if (box.kind === "base") return doc.base;
  const variant = variantAt(doc, box.key);
  if (!variant) return undefined;
  return box.kind === "channel" ? textOf(doc, variant) : variant.threadParts[box.index];
}

/** The variants that take the box's text. */
export function takers(doc: Doc, box: Box): VariantDoc[] {
  if (box.kind === "base") return doc.variants.filter((one) => one.override === null);
  const variant = variantAt(doc, box.key);
  return variant ? [variant] : [];
}

export const channelsOf = (doc: Doc, box: Box): string[] => [
  ...new Set(takers(doc, box).map((one) => one.channelId)),
];

const withId = (ids: readonly string[] | undefined, id: string) =>
  [...(ids ?? []).filter((one) => one !== id), id].slice(-MOST_IDS);

/** A suggestion a person takes: its words, the answer they came from, and whether they are still that answer's. */
export interface Taken {
  text: string;
  generationId: string;
  asItCame: boolean;
  /**
   * For a post fitted to one channel from the shared text: the variants of that channel which followed it when the post
   * was asked for. It becomes their own text.
   */
  keys?: readonly string[] | undefined;
}

/** The one text a use writes: the shared one, or one text of each of these variants. */
interface Places {
  base: boolean;
  keys: readonly string[];
  part: number | undefined;
  fitted: boolean;
}

function placesOf(box: Box, keys: readonly string[] | undefined): Places {
  if (box.kind !== "base") {
    const part = box.kind === "part" ? box.index : undefined;
    return { base: false, keys: [box.key], part, fitted: false };
  }
  return { base: keys === undefined, keys: keys ?? [], part: undefined, fitted: keys !== undefined };
}

// Whether a variant holds what is written there. A follower of the shared text holds that one.
const holds = (places: Places, variant: VariantDoc) =>
  places.base ? variant.override === null : places.keys.includes(variantKey(variant));

function written(doc: Doc, places: Places, taken: Taken): Doc {
  const { text, generationId } = taken;
  const variants = doc.variants.map((variant) => {
    if (!holds(places, variant)) return variant;
    const aiIds = withId(variant.aiIds, generationId);
    // A follower of the shared text keeps following it; only the mark's ids go with it.
    if (places.base) return { ...variant, aiIds };
    if (places.part !== undefined) {
      const threadParts = variant.threadParts.map((one, at) => (at === places.part ? text : one));
      return { ...variant, threadParts, aiIds };
    }
    // A fitted post was asked of the shared text, so the channel's signature and UTM values are laid on it.
    const layer = places.fitted ? variant.layer : undefined;
    return { ...variant, override: layer ? applyDefaults(text, layer) : text, aiIds };
  });
  return places.base
    ? { ...doc, base: text, baseIds: withId(doc.baseIds, generationId), variants }
    : { ...doc, variants };
}

/** One use: where it wrote, what stood there, and what it added. */
export interface Undoable {
  places: Places;
  before: Doc;
  after: string;
  id: string;
  exact: string | undefined;
}

// The words written alone: an edit of them ends the Undo.
const wordsAt = (doc: Doc, places: Places) =>
  JSON.stringify(
    places.base
      ? doc.base
      : places.keys.map((key) => {
          const variant = variantAt(doc, key);
          if (!variant) return null;
          return places.part === undefined
            ? textOf(doc, variant)
            : (variant.threadParts[places.part] ?? null);
        }),
  );

export function use(doc: Doc, box: Box, taken: Taken): { next: Doc; undo: Undoable } {
  const places = placesOf(box, taken.keys);
  const exact = taken.asItCame ? taken.text : undefined;
  const next = {
    ...written(doc, places, taken),
    ...(exact === undefined ? {} : { aiExact: [...(doc.aiExact ?? []), exact] }),
  };
  const undo = { places, before: doc, after: wordsAt(next, places), id: taken.generationId, exact };
  return { next, undo };
}

export const canUndo = (doc: Doc, undo: Undoable): boolean => wordsAt(doc, undo.places) === undo.after;

// The ids without the answer's, unless it stood there before the use. An empty list is said out: a missing one would
// have the server keep what an earlier save stored.
const without = (ids: readonly string[] | undefined, id: string, before: readonly string[] | undefined) =>
  (ids ?? []).filter((one) => one !== id || before?.includes(id) === true);

function takenOut(texts: string[] | undefined, text: string | undefined) {
  const at = text === undefined ? -1 : (texts?.lastIndexOf(text) ?? -1);
  return at < 0 ? texts : texts?.toSpliced(at, 1);
}

// The one text the use wrote, put back into a variant.
function textBack(variant: VariantDoc, was: VariantDoc, { base, part }: Places): Partial<VariantDoc> {
  if (base) return {};
  if (part === undefined) return { override: was.override };
  return {
    threadParts: variant.threadParts.map((one, at) => (at === part ? (was.threadParts[at] ?? one) : one)),
  };
}

/** The text one use wrote, and its answer's id. Whatever came after the use stays. */
export function undone(doc: Doc, { places, before, id, exact }: Undoable): Doc {
  const variants = doc.variants.map((variant) => {
    if (!holds(places, variant)) return variant;
    const was = variantAt(before, variantKey(variant));
    const back = was ? textBack(variant, was, places) : {};
    return { ...variant, ...back, aiIds: without(variant.aiIds, id, was?.aiIds) };
  });
  const shared = places.base ? { base: before.base, baseIds: without(doc.baseIds, id, before.baseIds) } : {};
  return { ...doc, ...shared, aiExact: takenOut(doc.aiExact, exact), variants };
}
