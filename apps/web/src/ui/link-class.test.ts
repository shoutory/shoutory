import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// A link's colour and underline come from one class, so that links read the same everywhere. No screen sets its own.
const source = join(import.meta.dirname, "..");
const files = readdirSync(source, { recursive: true, encoding: "utf8" }).filter(
  (name) => /\.tsx?$/.test(name) && !name.includes(".test."),
);
const read = (name: string) => readFileSync(join(source, name), "utf8");

// `text-link` or `underline` as a class of its own; `underline-offset-2` and prose are not.
const OWN_STYLE = /["'`\s](?:text-link|underline)(?=["'`\s]|$)/;
const inClassText = (text: string) =>
  [...text.matchAll(/"[^"\n]*"|`[^`]*`/g)].map(([words]) => words).filter((words) => OWN_STYLE.test(words));

// An opening tag, with the braces of its attributes, which hold `=>`.
function openings(text: string): string[] {
  return [...text.matchAll(/<(?:Link|NavLink|AriaLink|a)(?=[\s>])/g)].map((match) => {
    let depth = 0;
    let end = match.index;
    for (; end < text.length; end += 1) {
      if (text[end] === "{") depth += 1;
      if (text[end] === "}") depth -= 1;
      if (text[end] === ">" && depth === 0) break;
    }
    return text.slice(match.index, end);
  });
}

describe("one class for links", () => {
  it("gives the colour and the underline in the stylesheet", () => {
    expect(read("index.css")).toMatch(/@utility link \{[^}]*--color-link[^}]*underline/);
  });

  it("is the only place a screen takes them from", () => {
    expect(files.filter((name) => inClassText(read(name)).length > 0)).toEqual([]);
  });

  // A link with no class is ink without a line, which is the other way two links came to look different.
  it("is not left out by a link with no class at all", () => {
    const bare = files.flatMap((name) =>
      openings(read(name))
        .filter((tag) => !tag.includes("className"))
        .map((tag) => `${name}: ${tag.slice(0, 60)}`),
    );
    expect(bare).toEqual([]);
  });
});
