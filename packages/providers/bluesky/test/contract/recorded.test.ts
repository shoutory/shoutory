import { readdirSync, readFileSync } from "node:fs";
import { loadRecordedAnswers } from "@shoutory/provider-sdk/conformance/recorded/loader";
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

  it("has the recording of a real account to compare with", () => {
    expect(loadRecordedAnswers(readFileSync(new URL("live.json", dir), "utf8")).origin).toBe("live");
  });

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
  const looked: string[] = [];
  const writes: string[] = [];
  let calls = 0;
  let problem: string | undefined;
  try {
    await runScenarios({
      conformance: blueskyConformance,
      phase: 1,
      ...(only === undefined ? {} : { only }),
      fetch: async (input, init) => {
        const hit = String(input).endsWith(method) && ++calls === nth;
        const response = hit ? answer() : await send(input, init);
        const [, write] = /\.(createRecord|deleteRecord)$/.exec(String(input)) ?? [];
        if (write !== undefined) writes.push(`${write} ${response.status}`);
        return response;
      },
      clock: simulatedClock(),
      account: handle.account,
      badAccount: handle.badAccount,
      visibility: "private",
      state,
      confirmSeen: async (what) => void looked.push(what),
      notify: (line) => void told.push(line),
    });
  } catch (error) {
    problem = String(error);
  } finally {
    await handle.close();
  }
  return { told, state, problem, looked, writes };
}

const refused = () => Response.json({ error: "InvalidRequest" }, { status: 400 });
const lost = (): Response => {
  throw Object.assign(new TypeError("cut"), { cause: { code: "ECONNRESET" } });
};
const DUPLICATE = ["duplicate-record-key"];

describe("what a refused write of a Bluesky run says of an earlier run's post", () => {
  const answers = (status: number, error: string) => () => Response.json({ error }, { status });

  it.each([
    [401, "invalid_token"],
    [400, "ExpiredToken"],
    [429, "RateLimitExceeded"],
  ])("says nothing of it after %s %s", async (status, error) => {
    const made = await play(DUPLICATE, "createRecord", 2, answers(status, error));
    expect(made.told.filter((line) => line.includes("earlier run"))).toEqual([]);
    expect(made.told).not.toEqual([]);
  });
});

describe("a write of a Bluesky run with a bad credential", () => {
  it("refuses a write with a token it did not issue", async () => {
    const made = await play(["refused-credential"], "createRecord", 0, refused);
    expect(made.writes).toEqual(["createRecord 401", "createRecord 401"]);
  });
});

describe("a send or a delete that fails in a Bluesky run", () => {
  // The first createRecord of a run is answered with the nonce question, so the writes are the second call and on.
  it.each([
    ["nonce question", 1],
    ["first write", 2],
    ["second write", 3],
  ])("stops when the answer to the %s of a duplicate key is lost", async (_name, nth) => {
    const made = await play(DUPLICATE, "createRecord", nth, lost);
    expect(made.problem).toMatch(/duplicate-record-key.*lost/);
  });

  it("goes on when the server answers the second write of a duplicate key with 500", async () => {
    const made = await play(DUPLICATE, "createRecord", 0, refused);
    expect(made.problem).toBeUndefined();
    expect(made.writes).toEqual([
      "createRecord 401",
      "createRecord 200",
      "createRecord 500",
      "deleteRecord 200",
    ]);
    expect(made.looked).toEqual(["the post of the duplicate key"]);
    expect(made.state.size).toBe(0);
  });

  const HELD = expect.stringMatching(/an earlier run may still hold .* delete it first/);

  it("says that the post will be missing when its first write is refused, and goes on", async () => {
    const made = await play(DUPLICATE, "createRecord", 2, refused);
    expect(made.problem).toBeUndefined();
    const refusal = expect.stringMatching(/^duplicate-record-key: the send was refused/);
    expect(made.told).toEqual([HELD, refusal]);
  });

  it.each([
    ["publish", "publish"],
    ["duplicate-record-key", "duplicate key"],
  ])("names an earlier run's post when the first write of %s answers 500", async (id) => {
    const failed = () => Response.json({ error: "InternalServerError" }, { status: 500 });
    const made = await play([id], "createRecord", 2, failed);
    expect(made.problem).toMatch(/lost/);
    expect(made.told).toEqual([HELD]);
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
