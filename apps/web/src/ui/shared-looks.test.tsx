import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const source = join(import.meta.dirname, "..");
const read = (name: string) => readFileSync(join(source, name), "utf8");

const HAND_CARD = /["`][^"`]*rounded-(?:md|lg) border border-border (?:bg-surface )?p[xy]?-\d[^"`]*["`]/g;
// A popover has a shadow, and a tab or an option is as tall as a control; neither is a card.
const NOT_A_CARD = /shadow|min-h-1[01]\b/;
const drawnByHand = (name: string) =>
  [...read(name).matchAll(HAND_CARD)].some(([classes]) => !NOT_A_CARD.test(classes));

describe("a card is the shared one", () => {
  it("and no screen draws its own", () => {
    const screens = readdirSync(source, { recursive: true, encoding: "utf8" }).filter(
      (name) => name.endsWith(".tsx") && !name.includes(".test.") && !/^ui[\\/]/.test(name),
    );
    expect(screens.filter(drawnByHand)).toEqual([]);
  });
});

describe("a notice is not marked by a thick bar on one side", () => {
  // A quotation keeps its thin rule, and a calendar card the stripe of its label's colour.
  const notices = readdirSync(source, { recursive: true, encoding: "utf8" })
    .filter((name) => name.endsWith(".tsx") && !name.includes(".test."))
    .filter((name) => !name.endsWith("calendar\\card.tsx") && !name.endsWith("calendar/card.tsx"));

  it("in any screen or shared part", () => {
    expect(notices.filter((name) => /\bborder-(?:s|e)-(?:4|8)\b/.test(read(name)))).toEqual([]);
  });
});
