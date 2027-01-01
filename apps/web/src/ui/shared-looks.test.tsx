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

describe("a chosen view does not look like keyboard focus", () => {
  it("in any screen, which leaves the ring to focus", () => {
    const screens = readdirSync(source, { recursive: true, encoding: "utf8" }).filter(
      (name) => name.endsWith(".tsx") && !name.includes(".test."),
    );
    expect(screens.filter((name) => /aria-(?:pressed|\[current\]):ring/.test(read(name)))).toEqual([]);
  });

  it("by the fill and weight of the pressed button", () => {
    const button = read("ui/button.tsx");
    for (const name of ["aria-pressed:bg-highlight", "aria-pressed:font-semibold"]) {
      expect(button).toContain(name);
    }
  });

  it("by one shared look, which keeps its fill under the pointer", () => {
    const own = readdirSync(source, { recursive: true, encoding: "utf8" })
      .filter((name) => /\.tsx?$/.test(name) && !name.includes(".test."))
      .filter((name) =>
        /(?<!not-)aria-(?:pressed|\[current\]|current):(?:[\w-]+(?:\[\w+\])?:)?bg-/.test(read(name)),
      );
    expect(own.map((name) => name.replaceAll("\\", "/"))).toEqual(["ui/button.tsx"]);
    expect(read("ui/button.tsx")).toContain("aria-pressed:data-[hovered]:bg-highlight");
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

describe("a card's shape is its own", () => {
  // Its radius, padding and the room between its parts come from the card, never from the screen that holds it.
  const SHAPED =
    /<Card\b(?:[^>]|=>)*?className=(?:"|\{`)[^"`]*?(?<![\w-])(?:gap-\d|p[xy]?-\d|rounded-|flex-col|shadow)/;

  it("in any screen", () => {
    const screens = readdirSync(source, { recursive: true, encoding: "utf8" }).filter(
      (name) => name.endsWith(".tsx") && !name.includes(".test.") && !/^ui[\\/]/.test(name),
    );
    const shaped = screens.filter(
      (name) => SHAPED.test(read(name)) || /\$\{CARD\} p[xy]?-\d/.test(read(name)),
    );
    expect(shaped).toEqual([]);
  });
});

describe("a tag, chip or status is the shared one", () => {
  // A small box with words in it, drawn by a screen: a span, list item or button that is a pill or a rounded one with
  // a border or a fill of its own.
  const HAND_TAG =
    /<(?:span|li|PlainButton)\b[^<]*?"(?=[^"]*\brounded-(?:full|pill|sm|md)\b)(?=[^"]*(?:\bborder\b|\bbg-(?:highlight|surface-2)\b))(?=[^"]*\bpx-[23]\b)(?=[^"]*\btext-sm\b)[^"]*"/;

  it("and no screen draws its own", () => {
    const screens = readdirSync(source, { recursive: true, encoding: "utf8" }).filter(
      (name) => name.endsWith(".tsx") && !name.includes(".test.") && !/^ui[\\/]/.test(name),
    );
    expect(screens.filter((name) => HAND_TAG.test(read(name)))).toEqual([]);
  });
});

describe("the type of every screen", () => {
  const screens = readdirSync(source, { recursive: true, encoding: "utf8" }).filter(
    (name) => /\.tsx?$/.test(name) && !name.includes(".test."),
  );

  // Tailwind's own `xs` and an arbitrary size are both under the floor, or beside it.
  it("takes no size under the smallest an Arabic word is written at", () => {
    expect(screens.filter((name) => /\btext-xs\b|\btext-\[[\d.]+(?:px|rem|em)\]/.test(read(name)))).toEqual(
      [],
    );
  });

  it("gives no heading a weight under its own 600", () => {
    const light = /<h[1-6]\b[^>]*\bfont-(?:normal|medium)\b/;
    expect(screens.filter((name) => light.test(read(name)))).toEqual([]);
  });

  it("writes a table that is not the shared one at the body's size, its head at 600", () => {
    const tables = screens.filter((name) => read(name).includes("<table"));
    const small = /<table\b[^>]*\btext-sm\b|<th\b[^>]*scope="col"[^>]*\bfont-(?:normal|medium)\b/;
    expect(tables.length).toBeGreaterThan(1);
    expect(tables.filter((name) => small.test(read(name)))).toEqual([]);
  });
});
