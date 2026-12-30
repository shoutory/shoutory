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
import { mastodonConformance } from "../../src/conformance.js";
import { startMastodonSimulator } from "../../src/simulator.js";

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

  it("has the recording of a real instance to compare with", () => {
    expect(loadRecordedAnswers(readFileSync(new URL("live.json", dir), "utf8")).origin).toBe("live");
  });

  it("still compare equal when a run is cleaned as a live recording", async () => {
    const made = await simulatorExchanges(mastodonConformance, onto);
    const text = recordingText("live", made, createPlaceholderMap());
    expect(text).not.toContain("Conformance run");
    await expect(recordedAnswerProblems(mastodonConformance, text, onto)).resolves.toEqual([]);
  });
});

// A simulator with one account, a clock a row can move and a status post that names its Idempotency-Key.
async function instance() {
  let now = new Date("2026-12-29T12:00:00Z").getTime();
  const sim = await startMastodonSimulator({ now: () => new Date(now) });
  const authorization = `Bearer ${sim.issueToken()}`;
  return {
    sim,
    authorization,
    elapse: (minutes: number) => {
      now += minutes * 60_000;
    },
    post: async (key: string, visibility = "private") => {
      const answer = await fetch(`${sim.url}/api/v1/statuses`, {
        method: "POST",
        headers: { authorization, "content-type": "application/json", "idempotency-key": key },
        body: JSON.stringify({ status: "repeat", visibility }),
      });
      return (await answer.json()) as { id: string; visibility: string };
    },
  };
}

describe("a key sent to the Mastodon simulator again", () => {
  it("gives the same post at once and a second post after 61 minutes", async () => {
    const { sim, post, elapse } = await instance();
    try {
      const first = await post("key-1");
      expect((await post("key-1")).id).toBe(first.id);
      expect(sim.stored()).toHaveLength(1);
      elapse(61);
      expect((await post("key-1")).id).not.toBe(first.id);
      expect(sim.stored()).toHaveLength(2);
    } finally {
      await sim.close();
    }
  });
});

describe("a private status of the Mastodon simulator", () => {
  it("is answered as private and is not found by a reader with no token", async () => {
    const { sim, post, authorization } = await instance();
    try {
      const hidden = await post("key-private");
      expect(hidden.visibility).toBe("private");
      const url = `${sim.url}/api/v1/statuses/${hidden.id}`;
      expect((await fetch(url, { headers: { authorization } })).status).toBe(200);
      const anonymous = await fetch(url);
      expect([anonymous.status, await anonymous.json()]).toEqual([404, { error: "Not Found" }]);
      const open = await post("key-public", "public");
      expect((await fetch(`${sim.url}/api/v1/statuses/${open.id}`)).status).toBe(200);
    } finally {
      await sim.close();
    }
  });
});

interface Fault {
  readonly method: "POST" | "DELETE";
  readonly kind: "refused" | "lost";
}

function faulted(kind: Fault["kind"]): Response {
  if (kind === "lost") throw Object.assign(new TypeError("cut"), { cause: { code: "ECONNRESET" } });
  return Response.json({ error: "no" }, { status: 403 });
}

// Plays named steps, or both phases of the full run, against a fresh simulator. A fault hits posts only.
async function play(only: readonly string[] | undefined, fault: Fault) {
  const clock = simulatedClock();
  const handle = await mastodonConformance.startSimulator(clock);
  const told: string[] = [];
  const state = new Map<string, string>();
  const send = throughTransport(onto(handle.url));
  const options = {
    conformance: mastodonConformance,
    fetch: (async (input, init) =>
      init?.method === fault.method && String(input).includes("/api/v1/statuses")
        ? faulted(fault.kind)
        : send(input, init)) as typeof send,
    clock,
    account: handle.account,
    badAccount: handle.badAccount,
    visibility: "private" as const,
    state,
    confirmSeen: async () => undefined,
    notify: (line: string) => void told.push(line),
  };
  let problem: string | undefined;
  try {
    if (only === undefined) await runScenarios({ ...options, phase: 2 });
    else await runScenarios({ ...options, phase: 1, only });
  } catch (error) {
    problem = String(error);
  } finally {
    await handle.close();
  }
  return { told, state, problem };
}

describe("a send or a delete that fails in a Mastodon run", () => {
  it("stops when the answer to a key repeat is lost", async () => {
    const made = await play(["key-repeat-immediate"], { method: "POST", kind: "lost" });
    expect(made.problem).toMatch(/key-repeat-immediate.*lost/);
  });

  it("says which key repeat was refused, and goes on", async () => {
    const made = await play(["key-repeat-immediate"], { method: "POST", kind: "refused" });
    expect(made.problem).toBeUndefined();
    expect(made.told).toHaveLength(2);
    expect(made.told[0]).toMatch(/^key-repeat-immediate: the send was refused/);
  });

  it("stops a run of named steps at a repeat that stays, and keeps its id", async () => {
    const made = await play(["key-repeat-immediate", "delete-repeats"], {
      method: "DELETE",
      kind: "refused",
    });
    expect(made.problem).toMatch(/delete-repeats/);
    expect(made.told).toEqual([expect.stringMatching(/^the post \S+ is still there/)]);
    expect(made.state.get("repeat-ids")).toBeDefined();
  });
});

describe("the second phase of a Mastodon run", () => {
  it("names a repeat still there, and goes on", async () => {
    const clock = simulatedClock();
    const handle = await mastodonConformance.startSimulator(clock);
    const send = throughTransport(onto(handle.url));
    const told: string[] = [];
    const options = {
      conformance: mastodonConformance,
      fetch: (async (input, init) =>
        init?.method === "DELETE" ? faulted("refused") : send(input, init)) as typeof send,
      clock,
      account: handle.account,
      badAccount: handle.badAccount,
      visibility: "private" as const,
      state: new Map<string, string>(),
      confirmSeen: async () => undefined,
      notify: (line: string) => void told.push(line),
    };
    try {
      await runScenarios({ ...options, phase: 1 });
      told.length = 0;
      await runScenarios({ ...options, phase: 2 });
    } finally {
      await handle.close();
    }
    expect(told.length).toBeGreaterThan(0);
    for (const line of told) expect(line).toMatch(/^the post \S+ is still there/);
  });
});
