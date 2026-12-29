import { readdirSync, readFileSync } from "node:fs";
import { createPlaceholderMap } from "@shoutory/provider-sdk/conformance/recorded/placeholders";
import { recordingText } from "@shoutory/provider-sdk/conformance/recorded/record";
import {
  recordedAnswerProblems,
  runScenarios,
  simulatedClock,
  simulatorExchanges,
  throughTransport,
} from "@shoutory/provider-sdk/conformance/run";
import { onto } from "@shoutory/testkit/simulator/rewrite";
import { describe, expect, it } from "vitest";
import { blueskyConformance } from "../../src/conformance.js";

const dir = new URL("./recorded/", import.meta.url);
const files = readdirSync(dir).filter((file) => file.endsWith(".json"));

describe("the Bluesky simulator against its recorded answers", () => {
  it.each(files)(
    "simulator answers match the recorded answers in fields, types and error codes: %s",
    async (file) => {
      const problems = await recordedAnswerProblems(
        blueskyConformance,
        readFileSync(new URL(file, dir), "utf8"),
        onto,
      );
      expect(problems).toEqual([]);
    },
  );

  it("still compare equal when a run is cleaned as a live recording", async () => {
    const made = await simulatorExchanges(blueskyConformance, onto);
    const text = recordingText("live", made, createPlaceholderMap());
    expect(text).not.toContain("Conformance run");
    await expect(recordedAnswerProblems(blueskyConformance, text, onto)).resolves.toEqual([]);
  });
});

// The duplicate-key step alone or the whole first phase, with one answer replaced: the nth call of an XRPC method.
async function play(
  only: readonly string[] | undefined,
  method: string,
  nth: number,
  answer: () => Response,
) {
  const handle = await blueskyConformance.startSimulator(simulatedClock());
  const send = throughTransport(onto(handle.url));
  const told: string[] = [];
  const state = new Map<string, string>();
  let calls = 0;
  let problem: string | undefined;
  try {
    await runScenarios({
      conformance: blueskyConformance,
      phase: 1,
      ...(only === undefined ? {} : { only }),
      fetch: async (input, init) => {
        const hit = String(input).endsWith(method) && ++calls === nth;
        return hit ? answer() : send(input, init);
      },
      clock: simulatedClock(),
      account: handle.account,
      badAccount: handle.badAccount,
      visibility: "private",
      state,
      confirmSeen: async () => undefined,
      notify: (line) => void told.push(line),
    });
  } catch (error) {
    problem = String(error);
  } finally {
    await handle.close();
  }
  return { told, state, problem };
}

const refused = () => Response.json({ error: "InvalidRequest" }, { status: 400 });
const lost = (): Response => {
  throw Object.assign(new TypeError("cut"), { cause: { code: "ECONNRESET" } });
};
const DUPLICATE = ["duplicate-record-key"];

describe("a send or a delete that fails in a Bluesky run", () => {
  it.each([
    ["first", 1],
    ["second", 2],
  ])("stops when the answer to the %s write of a duplicate key is lost", async (_name, nth) => {
    const made = await play(DUPLICATE, "createRecord", nth, lost);
    expect(made.problem).toMatch(/duplicate-record-key.*lost/);
  });

  it("says that the post will be missing when its first write is refused, and goes on", async () => {
    const made = await play(DUPLICATE, "createRecord", 1, refused);
    expect(made.problem).toBeUndefined();
    expect(made.told).toEqual([expect.stringMatching(/^duplicate-record-key: the send was refused/)]);
  });

  it("stops a run of named steps at a post that stays, and keeps its id", async () => {
    const made = await play(DUPLICATE, "deleteRecord", 1, refused);
    expect(made.problem).toMatch(/duplicate-record-key/);
    expect(made.told).toEqual([expect.stringMatching(/^the post \S+ is still there/)]);
    expect(made.state.size).toBe(1);
  });

  it("names the post still there in a full run, which goes on", async () => {
    // The first delete of the full run is the standard step's; the second is the duplicate key's.
    const made = await play(undefined, "deleteRecord", 3, refused);
    expect(made.problem).toBeUndefined();
    const stayed = made.told.filter((line) => line.startsWith("the post "));
    expect(stayed).toEqual([expect.stringMatching(/^the post \S+ is still there/)]);
  });
});
