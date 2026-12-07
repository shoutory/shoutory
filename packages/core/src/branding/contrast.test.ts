import { describe, expect, it } from "vitest";

const load = () => import("./contrast.js");

describe("contrastRatio", () => {
  it.each([
    ["#000000", "#ffffff", 21],
    ["#ffffff", "#ffffff", 1],
    ["#767676", "#ffffff", 4.54],
    ["#777777", "#ffffff", 4.48],
  ])("%s on %s is %f to one, in either order", async (a, b, expected) => {
    const { contrastRatio } = await load();
    expect(contrastRatio(a, b)).toBeCloseTo(expected, 2);
    expect(contrastRatio(b, a)).toBeCloseTo(expected, 2);
  });

  it.each(["red", "#fff", "#FFFFFF", "#ffffffff", "#gggggg", "", "#ffffff\n"])(
    "refuses %j, which is not a lower-case six digit hex colour",
    async (value) => {
      const { contrastRatio } = await load();
      expect(() => contrastRatio(value, "#ffffff")).toThrow(RangeError);
    },
  );
});

describe("brandFailures", () => {
  const GOOD = {
    light: { primary: "#0b5fd1", onPrimary: "#ffffff" },
    dark: { primary: "#8ab4ff", onPrimary: "#101010" },
  };

  it("holds the page grounds the app tokens use, and no failure for a pair that passes", async () => {
    const { PAGE_BACKGROUND, brandFailures } = await load();
    expect(PAGE_BACKGROUND).toEqual({ light: "#f4f1ea", dark: "#141311" });
    expect(brandFailures(GOOD)).toEqual([]);
  });

  it.each([
    {
      name: "text on the primary colour is below 4.5 to one in the light theme",
      brand: { ...GOOD, light: { primary: "#0b5fd1", onPrimary: "#a9c5f1" } },
      pair: "on_primary",
      theme: "light",
      minimum: 4.5,
    },
    {
      name: "text on the primary colour fails in the dark theme alone",
      brand: { ...GOOD, dark: { primary: "#8ab4ff", onPrimary: "#8ab4f0" } },
      pair: "on_primary",
      theme: "dark",
      minimum: 4.5,
    },
    {
      name: "a primary colour near the light page ground fails as a focus ring",
      brand: { ...GOOD, light: { primary: "#e9e5db", onPrimary: "#000000" } },
      pair: "focus_ring",
      theme: "light",
      minimum: 3,
    },
    {
      name: "a primary colour near the dark page ground fails as a focus ring",
      brand: { ...GOOD, dark: { primary: "#1f1d1a", onPrimary: "#ffffff" } },
      pair: "focus_ring",
      theme: "dark",
      minimum: 3,
    },
  ] as const)("$name", async ({ brand, pair, theme, minimum }) => {
    const { brandFailures } = await load();
    const failures = brandFailures(brand);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({ pair, theme, minimum });
    expect(failures[0]?.ratio).toBeLessThan(minimum);
  });

  it("names every failing pair when both themes fail both pairs", async () => {
    const { brandFailures } = await load();
    const failures = brandFailures({
      light: { primary: "#f4f1ea", onPrimary: "#f4f1ea" },
      dark: { primary: "#141311", onPrimary: "#141311" },
    });
    expect(failures.map((f) => `${f.theme}:${f.pair}`).sort()).toEqual([
      "dark:focus_ring",
      "dark:on_primary",
      "light:focus_ring",
      "light:on_primary",
    ]);
  });
});
