import { describe, expect, it } from "vitest";
import { headingOf } from "./calendar-dates";

describe("the title of a week", () => {
  it.each([
    ["en", "latn", ["Dec", "2026"]],
    ["ar", "latn", ["ديسمبر", "2026"]],
    ["ar", "arab", ["ديسمبر", "٢٠٢٦"]],
  ] as const)("writes the month by name in %s with %s digits", (locale, digits, words) => {
    const title = headingOf("week", "2026-12-09", { locale, digits }, 1);
    for (const word of words) expect(title).toContain(word);
    expect(title).not.toContain("/");
  });
});
