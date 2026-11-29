import { readdirSync, readFileSync } from "node:fs";
import { recordedAnswerProblems } from "@shoutory/provider-sdk/conformance/run";
import { onto } from "@shoutory/testkit/simulator/rewrite";
import { describe, expect, it } from "vitest";
import { mastodonConformance } from "../../src/conformance.js";

const dir = new URL("./recorded/", import.meta.url);
const files = readdirSync(dir).filter((file) => file.endsWith(".json"));

describe("the Mastodon simulator against its recorded answers", () => {
  it.each(files)(
    "simulator answers match the recorded answers in fields, types and error codes: %s",
    async (file) => {
      const problems = await recordedAnswerProblems(
        mastodonConformance,
        readFileSync(new URL(file, dir), "utf8"),
        onto,
      );
      expect(problems).toEqual([]);
    },
  );
});
