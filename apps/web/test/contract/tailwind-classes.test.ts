import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { __unstable__loadDesignSystem } from "tailwindcss";
import { beforeAll, describe, expect, it } from "vitest";

// Tailwind builds nothing for a class it does not know, and says nothing: the element just goes without the style.
const src = join(import.meta.dirname, "../../src");
const tailwind = createRequire(import.meta.url).resolve("tailwindcss/index.css");

const filesOf = (ending: RegExp) =>
  readdirSync(src, { recursive: true })
    .map(String)
    .filter((name) => ending.test(name) && !/\.test\.tsx?$/.test(name))
    .map((name) => readFileSync(join(src, name), "utf8"));

/** Classes that are not utilities: the ones our own stylesheets select, and Tailwind's markers for a parent. */
const own = new Set(filesOf(/\.css$/).flatMap((css) => css.match(/(?<=\.)[a-z][\w-]*/g) ?? []));
const marks = (name: string) => own.has(name) || /^(group|peer)(\/[\w-]+)?$/.test(name);

let unknownIn: (text: string) => string[];

beforeAll(async () => {
  const design = await __unstable__loadDesignSystem('@import "tailwindcss"; @import "./tokens/tokens.css";', {
    base: src,
    loadStylesheet: async (id: string, base: string) => {
      const path = id === "tailwindcss" ? tailwind : resolve(base, id);
      return { path, base: dirname(path), content: readFileSync(path, "utf8") };
    },
  });
  const known = (name: string) => marks(name) || design.candidatesToCss([name])[0] !== null;
  // A string is a list of classes where it sits in `className`, or where most of its words are classes.
  unknownIn = (text) =>
    [...text.matchAll(/(className=)?(["`])((?:(?!\2)[^\n])*)\2/g)].flatMap(([, attribute, , inside]) => {
      const words = (inside ?? "")
        .replace(/\$\{[^}]*\}/g, " ")
        .split(/\s+/)
        .filter(Boolean);
      const unknown = words.filter((word) => !known(word));
      const classes = attribute !== undefined || (words.length > 2 && unknown.length * 3 < words.length);
      return classes ? unknown : [];
    });
});

describe("classes the installed Tailwind knows", () => {
  it("every class in apps/web/src is one of them", () => {
    expect(filesOf(/\.tsx?$/).flatMap(unknownIn)).toEqual([]);
  });

  it.each([
    ["one in className", '<div className="inset-ie-5" />'],
    ["one in a kept list", 'const BOX = "fixed inset-ie-5 z-50 flex";'],
  ])("the scan finds %s", (_label, text) => {
    expect(unknownIn(text)).toEqual(["inset-ie-5"]);
  });
});

// On a touch screen a control is 44 px high. A summary has no height of its own; a link given one below that says
// the taller one too.
const LOW = [
  /<summary\b(?![^>]*pointer-coarse:(?:min-h-11|leading-11))/g,
  /<(?:Link|a)\b(?=[^>]*?\bmin-h-(?:6|8|9|10)\b)(?![^>]*pointer-coarse:)/g,
];

describe("touch heights", () => {
  it("no summary or low link is left without its touch height", () => {
    const low = filesOf(/\.tsx$/).flatMap((text) => LOW.flatMap((tag) => text.match(tag) ?? []));
    expect(low).toEqual([]);
  });
});
