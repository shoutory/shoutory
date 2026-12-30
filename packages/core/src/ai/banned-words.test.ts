import { describe, expect, it } from "vitest";
import { bannedWordsIn, MAX_WORDS, wordListFault } from "./banned-words.js";

describe("the words to avoid that a text holds", () => {
  it.each([
    ["an English word in other case", "A CHEAP deal", ["cheap"], ["cheap"]],
    ["a word beside punctuation", "So cheap!", ["Cheap"], ["Cheap"]],
    ["not a part of an English word", "cheaper by the dozen", ["cheap"], []],
    ["not a word joined by an underscore", "#cheap_deal", ["cheap"], []],
    ["an accented word for a plain one", "Un café noir", ["cafe"], ["cafe"]],
    ["an Arabic word written with vowel signs", "هذا عَرْضٌ خاص", ["عرض"], ["عرض"]],
    ["an Arabic word stretched with tatweel", "هذا عـــرض خاص", ["عرض"], ["عرض"]],
    ["a listed word with vowel signs in plain text", "هذا عرض", ["عَرْض"], ["عَرْض"]],
    ["not an Arabic word behind a prefix", "والعرض مستمر", ["عرض"], []],
    ["not another letter for a hamza", "امل", ["أمل"], []],
    ["a phrase across a line break", "please buy\n now", ["buy now"], ["buy now"]],
    ["a word made of pattern signs", "we say c++ here", ["c++", "c.."], ["c++"]],
    ["nothing with an empty list", "cheap", [], []],
    [
      "each listed word it holds, in list order",
      "free and cheap",
      ["cheap", "gone", "free"],
      ["cheap", "free"],
    ],
  ])("finds %s", (_what, text, words, found) => {
    expect(bannedWordsIn(text, words)).toEqual(found);
  });
});

const distinct = (count: number) => Array.from({ length: count }, (_, at) => `word ${at}`);

describe("the bounds of the list of words to avoid", () => {
  it.each([
    ["a full list", distinct(MAX_WORDS), undefined],
    ["one word over a full list", distinct(MAX_WORDS + 1), { at: MAX_WORDS, fault: "full" }],
    ["an empty word", ["sale", ""], { at: 1, fault: "empty" }],
    ["a word of tatweel alone", ["ـــ"], { at: 0, fault: "empty" }],
    ["60 characters that each take two units", ["😀".repeat(60)], undefined],
    ["61 characters", ["a".repeat(61)], { at: 0, fault: "too_long" }],
    ["the same word in other case", ["Cheap", "cHEAP"], { at: 1, fault: "duplicate" }],
    ["the same word with an accent", ["cafe", "Café"], { at: 1, fault: "duplicate" }],
    ["the same Arabic word with vowel signs", ["عرض", "عَرْضٌ"], { at: 1, fault: "duplicate" }],
    ["the same Arabic word with tatweel", ["عرض", "عـــرض"], { at: 1, fault: "duplicate" }],
    ["the same phrase with other spaces", ["buy now", "buy   now"], { at: 1, fault: "duplicate" }],
    ["a hamza that makes another letter", ["أمل", "امل"], undefined],
  ])("judges %s", (_what, words, fault) => {
    expect(wordListFault(words)).toEqual(fault);
  });
});
