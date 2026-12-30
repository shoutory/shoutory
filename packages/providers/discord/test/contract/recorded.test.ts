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
import { discordConformance } from "../../src/conformance.js";

const dir = new URL("./recorded/", import.meta.url);
const files = readdirSync(dir).filter((file) => file.endsWith(".json"));

describe("the Discord simulator against its recorded answers", () => {
  it.each(files)(
    "simulator answers match the recorded answers in fields, types and error codes: %s",
    async (file) => {
      const problems = await recordedAnswerProblems(
        discordConformance,
        readFileSync(new URL(file, dir), "utf8"),
        onto,
      );
      expect(problems).toEqual([]);
    },
  );

  it("has the recording of a real webhook to compare with", () => {
    expect(loadRecordedAnswers(readFileSync(new URL("live.json", dir), "utf8")).origin).toBe("live");
  });

  it("still compare equal when a run is cleaned as a live recording", async () => {
    const made = await simulatorExchanges(discordConformance, onto);
    const text = recordingText("live", made, createPlaceholderMap());
    expect(text).not.toContain("Conformance run");
    await expect(recordedAnswerProblems(discordConformance, text, onto)).resolves.toEqual([]);
  });
});

it("answers a Discord message with every member the recording holds, on send, read and edit", async () => {
  const live = loadRecordedAnswers(readFileSync(new URL("live.json", dir), "utf8"));
  const made = await simulatorExchanges(discordConformance, onto, ["edit-keeps-attachments"]);
  const members = (body: string | undefined) => Object.keys(JSON.parse(body ?? "{}")).sort();
  const recorded = members(live.exchanges[0]?.response.body);
  expect(made.map((one) => members(one.response.body))).toEqual([recorded, recorded, recorded]);
});

interface Fault {
  readonly method: "POST" | "PATCH" | "DELETE";
  /** An answer of this status; a success that is not JSON; the connection is cut; or it is never made. */
  readonly kind: number | "no-json" | "lost" | "unsent";
  /** How many calls of the method go through before the fault. */
  readonly after?: number;
}

function faulted(kind: Fault["kind"]): Response {
  if (kind === "no-json") return new Response("<seen page>", { status: 200 });
  if (kind === "lost") throw Object.assign(new TypeError("cut"), { cause: { code: "ECONNRESET" } });
  if (kind === "unsent") throw Object.assign(new TypeError("refused"), { cause: { code: "ECONNREFUSED" } });
  return Response.json({ code: 0, message: "no" }, { status: kind });
}

// Plays steps, or the whole first phase, against a fresh simulator, noting each line told to the person.
async function play(only: readonly string[] | undefined, fault?: Fault) {
  const handle = await discordConformance.startSimulator(simulatedClock());
  const told: string[] = [];
  const state = new Map<string, string>();
  const send = throughTransport(onto(handle.url));
  let problem: string | undefined;
  let calls = 0;
  try {
    await runScenarios({
      conformance: discordConformance,
      phase: 1,
      ...(only === undefined ? {} : { only }),
      fetch: async (input, init) =>
        fault !== undefined && init?.method === fault.method && ++calls > (fault.after ?? 0)
          ? faulted(fault.kind)
          : send(input, init),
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

describe("a send that fails in a run", () => {
  it.each([
    ["utf16-count", 500, /utf16-count.*lost/],
    ["utf16-count", 409, /utf16-count.*lost/],
    ["utf16-count", "no-json", /^(?!.*seen page).*utf16-count.*lost/],
    ["utf16-count", 200, /utf16-count.*lost/],
    ["utf16-count", "lost", /utf16-count.*lost/],
    ["utf16-count", "unsent", /utf16-count.*never left/],
    ["publish", "lost", /publish.*lost/],
    ["refused-credential", "lost", /refused-credential.*lost/],
    ["embed", 502, /embed.*lost/],
    ["embed", "unsent", /embed.*never left/],
    ["edit-keeps-attachments", "lost", /edit-keeps-attachments.*lost/],
    ["file-count", "unsent", undefined],
  ] as const)("in %s answered %s", async (id, kind, problem) => {
    const made = await play([id], { method: "POST", kind });
    if (problem === undefined) expect(made.problem).toBeUndefined();
    else expect(made.problem).toMatch(problem);
  });

  it.each([
    ["embed", 400, "embed: the send was refused (0), so this post will be missing"],
    ["edit-keeps-attachments", 400, /^edit-keeps-attachments: the send was refused/],
    ["file-count", 400, "file-count: the send was refused (invalid_input), so this post will be missing"],
    ["request-size", 400, "request-size: the send was refused (invalid_input), so this post will be missing"],
    ["refused-credential", 200, /^refused-credential: the send was accepted/],
  ] as const)("is told when %s is refused or wrongly taken", async (id, kind, line) => {
    const answer = kind === 200 ? undefined : ({ method: "POST", kind } as const);
    const handle = await discordConformance.startSimulator(simulatedClock());
    const told: string[] = [];
    const taken = async () => Response.json({ id: "123456789012345678", content: "" });
    try {
      await runScenarios({
        conformance: discordConformance,
        phase: 1,
        only: [id],
        fetch: answer === undefined ? taken : async () => faulted(answer.kind),
        clock: simulatedClock(),
        account: handle.account,
        badAccount: handle.badAccount,
        visibility: "private",
        state: new Map(),
        confirmSeen: async () => undefined,
        notify: (said) => void told.push(said),
      });
    } finally {
      await handle.close();
    }
    const said = typeof line === "string" ? expect.stringContaining(line) : expect.stringMatching(line);
    expect(told).toEqual([said]);
  });
});

describe("an edit or a delete that is not taken", () => {
  it("is told when an edit is refused, and the run goes on", async () => {
    const made = await play(["edit-keeps-attachments"], { method: "PATCH", kind: 403 });
    expect(made.problem).toBeUndefined();
    expect(made.told).toEqual([expect.stringMatching(/^edit-keeps-attachments: the edit was refused/)]);
  });

  it("names each post still there in a full run, which goes on", async () => {
    const made = await play(undefined, { method: "DELETE", kind: 403 });
    expect(made.problem).toBeUndefined();
    const ids = made.state.get("cleanup")?.split(" ") ?? [];
    expect(ids).toHaveLength(2);
    for (const id of ids) expect(made.told.join("\n")).toContain(`the post ${id} is still there`);
  });

  it("stops a run of named steps at the first post that stays, and keeps every id", async () => {
    const made = await play(["embed", "edit-keeps-attachments", "delete-probes"], {
      method: "DELETE",
      kind: 403,
    });
    expect(made.problem).toMatch(/delete-probes/);
    expect(made.told).toEqual([expect.stringMatching(/^the post \d+ is still there/)]);
    expect(made.state.get("cleanup")?.split(" ")).toHaveLength(2);
  });
});

describe("what stands after a second delete or a taken bad credential", () => {
  it.each([
    ["a refusal", 403, "is still there"],
    ["a lost answer", "lost", "may still be there"],
  ] as const)("names the post when the second delete gets %s", async (_name, kind, said) => {
    const made = await play(["publish", "delete", "delete-again"], { method: "DELETE", kind, after: 1 });
    expect(made.problem).toBeUndefined();
    expect(made.told).toEqual([expect.stringMatching(new RegExp(`^the post \\d+ ${said}`))]);
  });

  it("says nothing when the second delete finds the post gone", async () => {
    const made = await play(["publish", "delete", "delete-again"]);
    expect(made.told).toEqual([]);
  });

  it("keeps the id of an accepted bad credential for cleaning, and cleans it", async () => {
    const handle = await discordConformance.startSimulator(simulatedClock());
    const send = throughTransport(onto(handle.url));
    const good = handle.account.accessToken.expose();
    const bad = handle.badAccount.accessToken.expose();
    const state = new Map<string, string>();
    const deleted: string[] = [];
    const kept: (string | undefined)[] = [];
    try {
      await runScenarios({
        conformance: discordConformance,
        phase: 1,
        only: ["refused-credential", "delete-probes"],
        // The network takes the bad credential as the good one.
        fetch: async (input, init) => {
          if (init?.method === "DELETE") deleted.push(String(input));
          return send(String(input).replace(bad, good), init);
        },
        clock: simulatedClock(),
        account: handle.account,
        badAccount: handle.badAccount,
        visibility: "private",
        state,
        confirmSeen: async () => void kept.push(state.get("cleanup")),
      });
    } finally {
      await handle.close();
    }
    expect(kept).toEqual([expect.stringMatching(/^\d+$/)]);
    expect(deleted).toEqual([expect.stringContaining(`/messages/${kept[0]}`)]);
    expect(state.has("cleanup")).toBe(false);
  });

  it("drops an id once its delete succeeded", async () => {
    const made = await play(["embed", "delete-probes"]);
    expect(made.problem).toBeUndefined();
    expect(made.state.has("cleanup")).toBe(false);
  });
});
