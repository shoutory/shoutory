// The one single-key shortcut of the calendar, and the rules that keep it from firing where it must not.
export interface KeyPress {
  readonly key: string;
  readonly code: string;
  readonly ctrlKey: boolean;
  readonly altKey: boolean;
  readonly metaKey: boolean;
  readonly repeat: boolean;
  readonly isComposing: boolean;
  readonly target: EventTarget | null;
}

const TEXT_ROLES = '[role="combobox"],[role="textbox"],[role="searchbox"]';
const EDITABLE = '[contenteditable=""],[contenteditable="true"]';

/** Whether the key was pressed where text is typed: a field, a list that takes typing or an editable region. */
function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName)) return true;
  return target.closest(`${TEXT_ROLES},${EDITABLE}`) !== null;
}

const isLatinLetter = (key: string) => /^[a-z]$/i.test(key);

/**
 * Whether a key press is the shortcut `wanted`. The character the person typed decides; the key's place (`code`) decides
 * only when the layout types no Latin letter at all (an Arabic keyboard), so another layout's punctuation never matches.
 */
export function matchesShortcut(press: KeyPress, wanted: string, enabled: boolean): boolean {
  if (!enabled || press.ctrlKey || press.altKey || press.metaKey) return false;
  if (press.repeat || press.isComposing || isTypingTarget(press.target)) return false;
  if (press.key.toLowerCase() === wanted.toLowerCase()) return true;
  const otherLetter = /\p{L}/u.test(press.key) && !isLatinLetter(press.key);
  return isLatinLetter(wanted) && otherLetter && press.code === `Key${wanted.toUpperCase()}`;
}

// Keys with a job of their own, and what the job is; none of them may start a move.
export type Owner = "press" | "confirm" | "cancel" | "focus" | "arrows";
const RESERVED: Readonly<Record<string, Owner>> = {
  " ": "press",
  Enter: "confirm",
  Escape: "cancel",
  Tab: "focus",
  ArrowLeft: "arrows",
  ArrowRight: "arrows",
  ArrowUp: "arrows",
  ArrowDown: "arrows",
};

/** Who owns a key the remap field refuses, or null when the key is free. */
export const ownerOf = (key: string): Owner | null =>
  Object.hasOwn(RESERVED, key) ? (RESERVED[key] ?? null) : null;

/** A key the person may choose: one printable character that no other job owns. */
export const isRemappable = (key: string): boolean =>
  [...key].length === 1 && ownerOf(key) === null && key.trim() !== "";
