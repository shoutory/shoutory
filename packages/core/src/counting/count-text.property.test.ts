import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { type CountingRule, countText, findUrls } from "./count-text.js";

// Whole code points only, weighted towards the characters that compose, join or end a link.
const part = fc.string({
  unit: fc.oneof(
    fc.string({ unit: "binary", minLength: 1, maxLength: 1 }),
    fc.constantFrom(
      "a",
      "e",
      " ",
      "\n",
      "@",
      "\u0301",
      "\u200d",
      "\u{1F600}",
      "\u212B",
      "\u037E",
      "ا",
      "ً",
      "https://a.co",
    ),
  ),
  maxLength: 24,
});

const WEIGHTED: CountingRule = {
  unit: "weighted",
  urlWeight: 23,
  weights: { defaultWeight: 2, ranges: [{ from: 0, to: 0x10ff, weight: 1 }] },
};
// Fixed, so that a red run comes back with the same cases.
const SEED = 20_260_101;
const UNITS = ["graphemes", "utf16", "bytes"] as const;
const RULES: CountingRule[] = [...UNITS.map((unit) => ({ unit })), WEIGHTED];

describe("countText for any text", () => {
  it.each(["utf16", "bytes"] as const)(
    "counts a text without links as the sum of its parts in %s",
    (unit) => {
      fc.assert(
        fc.property(fc.array(part, { maxLength: 5 }), (parts) => {
          fc.pre(findUrls(parts.join("")).length === 0);
          const sum = parts.reduce((total, text) => total + countText({ unit }, text), 0);
          expect(countText({ unit }, parts.join(""))).toBe(sum);
        }),
        { numRuns: 300, seed: SEED },
      );
    },
  );

  it("is never negative", () => {
    fc.assert(
      fc.property(part, fc.constantFrom(...RULES), (text, rule) => {
        expect(countText(rule, text)).toBeGreaterThanOrEqual(0);
      }),
      { numRuns: 300, seed: SEED },
    );
  });

  it("weighs two spellings of one composed text the same", () => {
    fc.assert(
      fc.property(part, (text) => {
        const weight = countText(WEIGHTED, text.normalize("NFC"));
        expect(countText(WEIGHTED, text)).toBe(weight);
        expect(countText(WEIGHTED, text.normalize("NFD"))).toBe(weight);
      }),
      { numRuns: 500, seed: SEED },
    );
  });
});
