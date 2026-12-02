import { describe, expect, it } from "vitest";
import { hashtagCount, hashtagTag } from "./hashtags.js";

describe("hashtagCount", () => {
  it.each([
    ["none", "Hello world", 0],
    ["two", "Big #news and #launch day", 2],
    ["at the start and end of lines", "#a\nmiddle\n#b", 2],
    ["a number sign inside a word", "C#sharp and a#b", 0],
    ["an entity", "&#39;quoted&#39;", 0],
    ["a lone mark", "# and #!", 0],
    ["an Arabic tag after Arabic text", "منشور جديد #إطلاق", 1],
    ["the same tag twice", "#a #a", 2],
  ])("counts %s", (_case, text, expected) => {
    expect(hashtagCount(text)).toBe(expected);
  });
});

describe("hashtagTag", () => {
  it.each([
    ["a plain tag", "launch", "launch"],
    ["a leading mark is dropped", "#launch", "launch"],
    ["an underscore and digits", "day_1", "day_1"],
    ["an Arabic tag", "إطلاق", "إطلاق"],
    ["a tag with a combining mark", "café", "café"],
    ["a CJK tag", "新製品", "新製品"],
  ])("takes %s", (_case, typed, stored) => {
    expect(hashtagTag.parse(typed)).toBe(stored);
  });

  it.each([
    ["an empty tag", ""],
    ["only the mark", "#"],
    ["a space", "two words"],
    ["a second mark", "##launch"],
    ["punctuation", "launch!"],
    ["a comma", "a,b"],
    ["over 100 characters", "a".repeat(101)],
  ])("refuses %s", (_case, typed) => {
    expect(hashtagTag.safeParse(typed).success).toBe(false);
  });
});
