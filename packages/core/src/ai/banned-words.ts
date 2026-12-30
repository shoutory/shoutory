// The list of words a workspace's writing is to avoid: its bounds and the one compare of two words.
export const MAX_WORDS = 200;
export const MAX_WORD_CHARS = 60;

// A mark on a Latin letter is an accent; an Arabic mark is a vowel sign, and tatweel only stretches a word. A hamza
// is part of its letter once composed, so it stays.
// The letter and its marks are one match: looking back from each mark would cost the square of a long run.
const LATIN_MARKED = /(\p{Script=Latin})(\p{M}+)/gu;
const bare = (_run: string, letter: string, marks: string) => letter + marks.replace(/\p{Mn}/gu, "");
const ARABIC_MARKS =
  /[\u0610-\u061a\u0640\u064b-\u065f\u0670\u06d6-\u06dc\u06df-\u06e4\u06e7\u06e8\u06ea-\u06ed\u08d3-\u08e1\u08e3-\u08ff]/g;

/** A word as it is compared: no case, tatweel or diacritics, and one space between the words of a phrase. */
export const foldWord = (text: string): string =>
  text
    .normalize("NFD")
    .replace(LATIN_MARKED, bare)
    .normalize("NFC")
    .replace(ARABIC_MARKS, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();

const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// A letter, a mark, a digit or an underscore on either side makes it part of a longer word. A prefix written onto an
// Arabic word is such a letter.
const wholeWord = (folded: string): RegExp =>
  new RegExp(`(?<![\\p{L}\\p{M}\\p{N}_])${escaped(folded)}(?![\\p{L}\\p{M}\\p{N}_])`, "u");

/** The words of the list that the text holds as whole words, as the list spells them. */
export function bannedWordsIn(text: string, words: readonly string[]): string[] {
  const held = foldWord(text);
  return words.filter((word) => {
    const folded = foldWord(word);
    return folded !== "" && wholeWord(folded).test(held);
  });
}

export type WordFault = "empty" | "too_long" | "duplicate" | "full";

/** The first word of a list of trimmed words that may not be kept, with its place. */
export function wordListFault(words: readonly string[]): { at: number; fault: WordFault } | undefined {
  const seen = new Set<string>();
  for (const [at, word] of words.entries()) {
    const folded = foldWord(word);
    if (at >= MAX_WORDS) return { at, fault: "full" };
    if (folded === "") return { at, fault: "empty" };
    if (Array.from(word).length > MAX_WORD_CHARS) return { at, fault: "too_long" };
    if (seen.has(folded)) return { at, fault: "duplicate" };
    seen.add(folded);
  }
  return undefined;
}
