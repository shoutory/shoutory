import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(join(import.meta.dirname, "index.css"), "utf8");

describe("the base style", () => {
  it("gives every digit the same width, so that figures line up and do not shift", () => {
    expect(css).toMatch(/:root \{[^}]*font-variant-numeric: tabular-nums;/);
  });
});
