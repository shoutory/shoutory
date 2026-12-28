import { readFileSync } from "node:fs";
import { REJECT_REASONS } from "@shoutory/core/media";
import { expect, it } from "vitest";
import { HOLD_WORDS, REJECT_WORDS } from "../../../cli/src/words.js";

// The one reading of why a send is held, whose results are what a post's answer can name.
const page = readFileSync(new URL("../../../../apps/api/src/posts/page.ts", import.meta.url), "utf8");
const reading = /export const HOLD_REASON = `([^`]+?END)`/.exec(page)?.[1] ?? "";
const holds = [...reading.matchAll(/(?:THEN|ELSE)\s+'([a-z_]+)'/g)].map((found) => found[1]);

it("the command line has words for every reason a file is refused", () => {
  expect(Object.keys(REJECT_WORDS).sort()).toEqual([...REJECT_REASONS].sort());
});

it("the command line has words for every reason a send is held", () => {
  expect(holds.length).toBeGreaterThan(0);
  expect(Object.keys(HOLD_WORDS).sort()).toEqual([...holds].sort());
});
