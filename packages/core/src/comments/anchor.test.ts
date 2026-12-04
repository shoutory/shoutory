import { describe, expect, it } from "vitest";
import { anchorSchema, anchorState, checkAnchor } from "./anchor.js";

const KEY = { channel_id: "0190a000-0000-7000-8000-0000000000c1", locale: null };
const slice = (text: string, start: number, end: number) => Array.from(text).slice(start, end).join("");
const anchorOver = (text: string, start: number, end: number) => ({
  variant: KEY,
  start,
  end,
  quote: slice(text, start, end),
});
// The offset, in code points, where the quote first sits.
const cpAt = (text: string, quote: string) => Array.from(text.slice(0, text.indexOf(quote))).length;

describe("an anchor is checked against the text of the version it names", () => {
  const TEXT = "the quick brown fox";

  it.each([
    ["ends past the text", { start: 4, end: 40, quote: "quick brown fox and more" }],
    ["starts where it ends", { start: 4, end: 4, quote: "" }],
    ["starts after it ends", { start: 9, end: 4, quote: "quick" }],
    ["holds a quote that differs from the slice", { start: 4, end: 9, quote: "quack" }],
    ["holds the quote at the wrong place", { start: 5, end: 10, quote: "quick" }],
  ])("refuses an anchor that %s", (_name, fields) => {
    expect(checkAnchor({ variant: KEY, ...fields }, TEXT)).toBe(false);
  });

  it("takes an anchor whose quote equals the slice", () => {
    expect(checkAnchor(anchorOver(TEXT, 4, 9), TEXT)).toBe(true);
  });

  it.each([
    ["a negative start", { start: -1, end: 4, quote: "the " }],
    ["a fractional end", { start: 0, end: 4.5, quote: "the " }],
    ["a quote over 500 characters", { start: 0, end: 501, quote: "a".repeat(501) }],
    ["a quote that is not text", { start: 0, end: 1, quote: 7 }],
  ])("the schema refuses %s", (_name, fields) => {
    expect(anchorSchema.safeParse({ variant: KEY, ...fields }).success).toBe(false);
  });
});

describe("offsets count code points, and the quote equals the slice", () => {
  const ROWS: [string, string, string][] = [
    ["an emoji", "\u{1F600} hello there", "hello"],
    ["a joiner sequence", "go \u{1F468}‍\u{1F469}‍\u{1F467} now", "now"],
    ["a zero-width non-joiner", "می‌خواهم نام", "نام"],
    ["combining Arabic marks", "بِسْمِ الله", "الله"],
    ["a CRLF line break", "line one\r\nline two", "line two"],
  ];

  it.each(ROWS)("%s: the anchor at the code-point offset holds", (_name, text, quote) => {
    const start = cpAt(text, quote);
    const end = start + Array.from(quote).length;
    expect(checkAnchor({ variant: KEY, start, end, quote }, text)).toBe(true);
  });

  it.each(ROWS)("%s: the same quote one code point to the right is refused", (_name, text, quote) => {
    const start = cpAt(text, quote) + 1;
    const end = start + Array.from(quote).length;
    expect(checkAnchor({ variant: KEY, start, end, quote }, text)).toBe(false);
  });

  it("an offset counted in UTF-16 units over an emoji is refused", () => {
    const text = "\u{1F600} hello there";
    expect(checkAnchor({ variant: KEY, start: 3, end: 8, quote: "hello" }, text)).toBe(false);
    expect(checkAnchor({ variant: KEY, start: 2, end: 7, quote: "hello" }, text)).toBe(true);
  });
});

describe("the state of an anchor against the current text", () => {
  const BEFORE = "the quick brown fox";
  const anchor = anchorOver(BEFORE, 4, 9);

  it("an anchor whose text was edited away is marked text changed", () => {
    expect(anchorState(anchor, "the slow brown fox")).toEqual({ state: "text_changed", start: null });
  });

  it("unrelated edits before it keep it current and follow it to its new place", () => {
    expect(anchorState(anchor, "Note: the quick brown fox")).toEqual({ state: "current", start: 10 });
    expect(anchorState(anchor, BEFORE)).toEqual({ state: "current", start: 4 });
  });

  it("a phrase that occurs twice rebinds to the copy nearest the stored start", () => {
    const text = `${"x".repeat(4)}red${"y".repeat(22)}red${"z".repeat(4)}`;
    const stored = { variant: KEY, start: 25, end: 28, quote: "red" };
    expect(anchorState(stored, text)).toEqual({ state: "current", start: 29 });
    expect(anchorState({ ...stored, start: 6 }, text)).toEqual({ state: "current", start: 4 });
  });

  it("counts the new start in code points after an emoji", () => {
    expect(anchorState(anchor, "\u{1F600} the quick brown fox")).toEqual({ state: "current", start: 6 });
  });
});
