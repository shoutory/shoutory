import { readdirSync, readFileSync } from "node:fs";
import { loadRecordedAnswers } from "@shoutory/provider-sdk/conformance/recorded/loader";
import { recordedAnswerProblems } from "@shoutory/provider-sdk/conformance/run";
import { onto } from "@shoutory/testkit/simulator/rewrite";
import { describe, expect, it } from "vitest";
import { telegramConformance } from "../../src/conformance.js";

const dir = new URL("./recorded/", import.meta.url);
const files = readdirSync(dir).filter((file) => file.endsWith(".json"));

describe("the Telegram simulator against its recorded answers", () => {
  it.each(files)(
    "simulator answers match the recorded answers in fields, types and error codes: %s",
    async (file) => {
      const problems = await recordedAnswerProblems(
        telegramConformance,
        readFileSync(new URL(file, dir), "utf8"),
        onto,
      );
      expect(problems).toEqual([]);
    },
  );

  it("has the recording of a real bot to compare with", () => {
    const live = loadRecordedAnswers(readFileSync(new URL("live-files.json", dir), "utf8"));
    expect(live.origin).toBe("live");
  });
});
