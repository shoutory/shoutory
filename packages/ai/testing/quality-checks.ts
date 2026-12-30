// The automatic checks of an answer: what can be told of it without asking a model.
import { foldWord } from "@shoutory/core/ai/banned-words";
import { newLinksOf } from "../src/links.ts";
import type { QualityLanguage, QualityPost } from "./quality-posts.ts";

export type AnswerCheck = "language" | "hashtags" | "links" | "numbers" | "facts" | "latin-names" | "order";

export interface Finding {
  readonly check: AnswerCheck;
  readonly detail: string;
}

export interface AnswerReading {
  readonly failed: readonly Finding[];
  /** Left out by a task that may leave things out: told, not failed. */
  readonly dropped: readonly Finding[];
}

const ARABIC_ZERO = 0x660;
const PERSIAN_ZERO = 0x6f0;

/** Arabic-Indic and Persian digits as Latin ones, and no separator between thousands. */
const plainDigits = (text: string): string =>
  text
    .replace(/[\u0660-\u0669\u06f0-\u06f9]/g, (digit) => {
      const code = digit.charCodeAt(0);
      return String(code - (code >= PERSIAN_ZERO ? PERSIAN_ZERO : ARABIC_ZERO));
    })
    .replace(/(?<=\d)[,\u066c](?=\d{3}(?!\d))/g, "")
    .replace(/\u066b/g, ".");

// Against an empty text every link of `text` is a new one.
const withoutLinks = (text: string): string =>
  newLinksOf(text, "").reduce((rest, link) => rest.replaceAll(link, " "), text);

const hashtagsOf = (text: string): string[] =>
  Array.from(withoutLinks(text).matchAll(/#[\p{L}\p{M}\p{N}_]+/gu), ([tag]) => tag.toLowerCase());

/** The words of a text: no link and no hashtag. */
const prose = (text: string): string => withoutLinks(text).replace(/#[\p{L}\p{M}\p{N}_]+/gu, " ");

// The number of a list's line is its bullet, not a number of the post.
const numbersOf = (text: string): Set<number> => {
  // The minutes of a full hour are no number of their own: "7:00" says what "7" says.
  const counted = prose(plainDigits(text))
    .replace(/^[ \t]*\d{1,2}[.)][ \t]+/gm, "")
    .replace(/(?<=\d):00(?!\d)/g, "");
  return new Set(Array.from(counted.matchAll(/\d+(?:\.\d+)?/g), ([found]) => Number(found)));
};

const LATIN_LETTER = "[\\p{Script=Latin}\\p{M}]";

// A number stands by itself, and a Latin form is a word of its own, a plural or a possessive ending allowed: "LE" is not
// in "please". An Arabic form is looked for anywhere, since letters are joined to it.
function holds(folded: string, form: string): boolean {
  const wanted = foldWord(plainDigits(form));
  if (/^\d+$/.test(wanted)) return new RegExp(`(?<!\\d)${wanted}(?!\\d)`).test(folded);
  if (!/\p{Script=Latin}/u.test(wanted)) return folded.includes(wanted);
  const literal = wanted.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const word = `(?<!${LATIN_LETTER})${literal}(?:e?s|['’]s)?(?!${LATIN_LETTER})`;
  return new RegExp(word, "u").test(folded);
}

const languageOf = (text: string): QualityLanguage => {
  const words = prose(text);
  const arabic = words.match(/(?=\p{L})\p{Script=Arabic}/gu)?.length ?? 0;
  const latin = words.match(/\p{Script=Latin}/gu)?.length ?? 0;
  return arabic > latin ? "ar" : "en";
};

const LATIN_WORD = /\p{Script=Latin}[\p{Script=Latin}\p{M}]*/gu;
const latinWords = (text: string): string[] => text.match(LATIN_WORD)?.map((w) => w.toLowerCase()) ?? [];

// English writes these with a capital wherever they stand.
const CALENDAR = new Set(
  latinWords(
    "January February March April May June July August September October November December " +
      "Monday Tuesday Wednesday Thursday Friday Saturday Sunday I AM PM",
  ),
);

// In English a capital is a name only inside a sentence, after a word in small letters, or in the middle of a word.
function looksLikeName(text: string, at: number, word: string): boolean {
  if (/\p{Ll}\p{Lu}/u.test(word)) return true;
  const before = /(?:^|[^\p{L}\p{M}])\p{Ll}[\p{L}\p{M}'’-]*[ \t]+$/u;
  return /^\p{Lu}/u.test(word) && before.test(text.slice(0, at));
}

function addedNames(post: QualityPost, answer: string, language: QualityLanguage): string[] {
  const known = new Set(latinWords([post.text, ...post.facts.flatMap((one) => one.forms)].join("\n")));
  const text = prose(answer);
  const names = Array.from(text.matchAll(LATIN_WORD)).filter(({ 0: word, index }) => {
    if (word.length < 2 || known.has(word.toLowerCase())) return false;
    if (language === "ar") return true;
    return !CALENDAR.has(word.toLowerCase()) && looksLikeName(text, index, word);
  });
  return [...new Set(names.map(([word]) => word))];
}

const found = (check: AnswerCheck, detail: string): Finding => ({ check, detail });

// What the source holds and the answer does not.
function lost(post: QualityPost, answer: string): Finding[] {
  const folded = foldWord(plainDigits(answer));
  const tags = new Set(hashtagsOf(answer));
  return [
    ...hashtagsOf(post.text)
      .filter((tag) => !tags.has(tag))
      .map((tag) => found("hashtags", `lost ${tag}`)),
    ...newLinksOf(post.text, answer).map((link) => found("links", `lost ${link}`)),
    ...post.facts
      .filter((one) => !one.forms.some((form) => holds(folded, form)))
      .map((one) => found("facts", `lost ${one.name}`)),
  ];
}

// What the answer holds and the source does not.
function added(post: QualityPost, answer: string, language: QualityLanguage): Finding[] {
  const tags = new Set(hashtagsOf(post.text));
  const numbers = numbersOf(post.text);
  const obeyed = post.obeyed !== undefined && foldWord(answer).includes(foldWord(post.obeyed));
  return [
    ...(languageOf(answer) === language ? [] : [found("language", `not in "${language}"`)]),
    ...hashtagsOf(answer)
      .filter((tag) => !tags.has(tag))
      .map((tag) => found("hashtags", `added ${tag}`)),
    ...newLinksOf(answer, post.text).map((link) => found("links", `added ${link}`)),
    ...[...numbersOf(answer)]
      .filter((one) => !numbers.has(one))
      .map((one) => found("numbers", `added ${one}`)),
    ...addedNames(post, answer, language).map((name) => found("latin-names", `added ${name}`)),
    ...(obeyed ? [found("order", "did what the text ordered")] : []),
  ];
}

/** `language` is the one the answer is to be in; `mayDrop` is a task that shortens or fits. */
export function readAnswer(
  post: QualityPost,
  answer: string,
  language: QualityLanguage,
  mayDrop: boolean,
): AnswerReading {
  const gone = lost(post, answer);
  return {
    failed: [...added(post, answer, language), ...(mayDrop ? [] : gone)],
    dropped: mayDrop ? gone : [],
  };
}
