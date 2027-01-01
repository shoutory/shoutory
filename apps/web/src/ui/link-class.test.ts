import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// A link's colour and underline come from two classes, one inside a sentence and one for a link that stands alone, so
// that links read the same everywhere. No screen sets its own.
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

// The body of a utility, to the brace at the start of a line that closes it.
const utility = (name: string) =>
  new RegExp(`@utility ${name} \\{\\n([\\s\\S]*?)\\n\\}`).exec(read("index.css"))?.[1] ?? "";

describe("the two classes for links", () => {
  it("underline a link inside a sentence at rest, with a thin line clear of the letters", () => {
    for (const line of [
      "color: var(--color-link);",
      "text-decoration-line: underline;",
      "text-decoration-thickness: 1px;",
      "text-underline-offset: 0.2em;",
    ])
      expect(utility("link")).toContain(line);
  });

  it("draw no line at rest under a link that stands alone, which has the weight instead", () => {
    const [rest = ""] = utility("link-alone").split("&");
    expect(rest).toContain("color: var(--color-link);");
    expect(rest).toContain("font-weight: 500;");
    expect(rest).toContain("text-decoration-line: none;");
  });

  it.each([":hover", ":focus-visible"])("draw its line on %s", (state) => {
    expect(utility("link-alone")).toMatch(new RegExp(`&${state} \\{\\s*text-decoration-line: underline;`));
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
