import { readFileSync } from "node:fs";
import { join } from "node:path";
import { contrastRatio, PAGE_BACKGROUND } from "@shoutory/core/branding/contrast";
import { describe, expect, it } from "vitest";

const css = readFileSync(join(import.meta.dirname, "tokens.css"), "utf8");

type Tokens = Map<string, string>;

function declarations(block: string | undefined): Tokens {
  const found = [...(block ?? "").matchAll(/--([\w-]+):\s*([^;]+);/g)];
  return new Map(found.map(([, name, value]) => [name ?? "", value ?? ""]));
}
const light = declarations(/@theme static \{([\s\S]*?)\n\}/.exec(css)?.[1]);
const darkBlock = /:root\[data-theme="dark"\] \{([\s\S]*?)\n\}/.exec(css)?.[1];
const dark: Tokens = new Map([...light, ...declarations(darkBlock)]);
const THEMES = { light, dark };

type Rgb = [number, number, number];
const TINT = /^color-mix\(in srgb, var\(--([\w-]+)\) 12%, var\(--color-surface\)\)$/;

function colour(theme: Tokens, name: string): Rgb {
  const value = theme.get(name) ?? "";
  const tint = TINT.exec(value);
  if (tint) {
    const [status, surface] = [colour(theme, tint[1] ?? ""), colour(theme, "color-surface")];
    return status.map((channel, i) => channel * 0.12 + (surface[i] ?? 0) * 0.88) as Rgb;
  }
  const hex = /^#([0-9a-f]{6})$/.exec(value)?.[1];
  if (!hex) throw new Error(`--${name} is not a hex colour or a 12% tint: ${value}`);
  return [0, 2, 4].map((at) => Number.parseInt(hex.slice(at, at + 2), 16)) as Rgb;
}

const hexOf = (rgb: Rgb) => `#${rgb.map((c) => Math.round(c).toString(16).padStart(2, "0")).join("")}`;
const contrast = (a: Rgb, b: Rgb) => contrastRatio(hexOf(a), hexOf(b));

const STATUS = ["success", "attention", "danger", "info"];
// The label and campaign colours are a dot beside a name, so they need the 3:1 of a non-text mark on every ground.
const LABEL_KEYS = ["red", "orange", "green", "teal", "blue", "purple", "pink", "grey"];
const TINTS = [...STATUS, "neutral"];
// [foreground, background, minimum ratio]: 4.5 for text, 3 for a boundary or an icon .
const PAIRS: [string, string, number][] = [
  ...["bg", "surface", "surface-2"].flatMap((bg): [string, string, number][] => [
    ["text", bg, 4.5],
    ["text-muted", bg, 4.5],
  ]),
  ["link", "bg", 4.5],
  ["link", "surface", 4.5],
  ["on-primary", "primary", 4.5],
  ["text", "highlight", 4.5],
  // The outline of what is chosen, against its own fill.
  ["link", "highlight", 3],
  ["on-danger", "danger", 4.5],
  ...STATUS.flatMap((s): [string, string, number][] => [
    [s, "bg", 4.5],
    [s, "surface", 4.5],
  ]),
  ...LABEL_KEYS.flatMap((key): [string, string, number][] =>
    ["bg", "surface", "surface-2"].map((bg): [string, string, number] => [`label-${key}`, bg, 3]),
  ),
  ["border-control", "bg", 3],
  ["border-control", "surface", 3],
  ["focus", "bg", 3],
  ["focus", "surface", 3],
  ...TINTS.flatMap((s): [string, string, number][] => [
    ["text", `${s}-bg`, 4.5],
    [s, `${s}-bg`, 3],
  ]),
];

describe("the page grounds the branding check uses", () => {
  it.each(Object.keys(THEMES) as (keyof typeof THEMES)[])("%s: equal --color-bg", (theme) => {
    expect(hexOf(colour(THEMES[theme], "color-bg"))).toBe(PAGE_BACKGROUND[theme]);
  });
});

describe("token pairs meet WCAG AA contrast in light and dark", () => {
  it.each(
    (Object.keys(THEMES) as (keyof typeof THEMES)[]).flatMap((theme) =>
      PAIRS.map((pair) => [theme, ...pair] as const),
    ),
  )("%s: --color-%s on --color-%s needs %s", (theme, foreground, background, minimum) => {
    const map = THEMES[theme];
    const ratio = contrast(colour(map, `color-${foreground}`), colour(map, `color-${background}`));
    expect(ratio).toBeGreaterThanOrEqual(minimum);
  });
});

describe("the edge of a tag", () => {
  const edge = (theme: Tokens) => hexOf(colour(theme, "color-border-tag"));

  it("is the quiet border in the light and the control border in the dark, where the quiet one is lost", () => {
    expect(edge(light)).toBe(hexOf(colour(light, "color-border")));
    expect(edge(dark)).toBe(hexOf(colour(dark, "color-border-control")));
    expect(contrast(colour(dark, "color-border-tag"), colour(dark, "color-surface"))).toBeGreaterThanOrEqual(
      3,
    );
  });
});

// The smallest size a word is written at, in either language. A tag's Latin words are the one smaller size.
const FLOOR_PX = 14;
const LATIN_TAG_PX = 13;
const arabic: Tokens = new Map([
  ...light,
  ...declarations(/:root:lang\(ar\) \{([\s\S]*?)\n\}/.exec(css)?.[1]),
]);

describe("no text size is under the floor", () => {
  it.each([
    ["Latin", light, { "text-tag": LATIN_TAG_PX }],
    ["Arabic", arabic, {}],
  ] as const)("in %s", (_language, tokens, exceptions: Record<string, number>) => {
    const sizes = [...tokens].filter(([name]) => /^text-(?:xs|sm|md|lg|xl|\dxl|tag)$/.test(name));
    expect(sizes.map(([name]) => name)).toContain("text-tag");
    for (const [name, value] of sizes) {
      const px = Number.parseFloat(value) * 16;
      expect([name, px >= (exceptions[name] ?? FLOOR_PX)]).toEqual([name, true]);
    }
  });
});
