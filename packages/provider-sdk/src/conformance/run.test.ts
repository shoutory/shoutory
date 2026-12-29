import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type { AccountAccess } from "../adapter.js";
import { createOperatorPolicy } from "../egress/policy.js";
import {
  fetchFor,
  type ProviderConformance,
  runScenarios,
  type ScenarioContext,
  simulatedClock,
} from "./run.js";

let hits = 0;
const server = createServer((_request, response) => {
  hits += 1;
  response.end("reached");
});
afterEach(() => {
  hits = 0;
});

async function listen(): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
}

describe("the scenarios of a run", () => {
  it("report after each scenario, the one that throws included, so its post ids can be saved", async () => {
    const seen: string[][] = [];
    const state = new Map<string, string>();
    const conformance = {
      adapter: {},
      settings: () => ({}),
      scenarios: [
        {
          id: "one",
          title: "one",
          phase: 1,
          run: async (scenario: { state: Map<string, string> }) => void scenario.state.set("first", "id-1"),
        },
        {
          id: "two",
          title: "two",
          phase: 1,
          run: async (scenario: { state: Map<string, string> }) => {
            scenario.state.set("second", "id-2");
            throw new Error("the answer was unexpected");
          },
        },
      ],
    } as unknown as ProviderConformance;
    const account = { kind: "none" } as unknown as AccountAccess;
    await expect(
      runScenarios({
        conformance,
        phase: 1,
        fetch,
        clock: simulatedClock(),
        account,
        badAccount: account,
        visibility: "private",
        state,
        confirmSeen: async () => undefined,
        afterScenario: () => void seen.push([...state.values()]),
      }),
    ).rejects.toThrow("scenario two failed");
    expect(seen).toEqual([["id-1"], ["id-1", "id-2"]]);
  });
});

describe("a look at what a run made", () => {
  it("report before a person is asked to look, so an id is saved however the wait ends", async () => {
    const events: string[] = [];
    const state = new Map<string, string>();
    const conformance = {
      adapter: {},
      settings: () => ({}),
      scenarios: [
        {
          id: "one",
          title: "one",
          phase: 1,
          run: async (scenario: ScenarioContext) => {
            scenario.state.set("first", "id-1");
            await scenario.confirmSeen("the post");
          },
        },
      ],
    } as unknown as ProviderConformance;
    const account = { kind: "none" } as unknown as AccountAccess;
    await runScenarios({
      conformance,
      phase: 1,
      fetch,
      clock: simulatedClock(),
      account,
      badAccount: account,
      visibility: "private",
      state,
      confirmSeen: async () => void events.push("asked"),
      afterScenario: () => void events.push(`saved ${[...state.values()].join()}`),
    });
    expect(events).toEqual(["saved id-1", "asked", "saved id-1"]);
  });
});

describe("a run of named steps", () => {
  const played: string[] = [];
  const step = (id: string, phase?: 1 | 2) => ({
    id,
    title: id,
    ...(phase === undefined ? {} : { phase }),
    run: async () => void played.push(id),
  });
  const conformance = {
    adapter: {},
    settings: () => ({}),
    scenarios: [step("first", 1), step("later", 2)],
    probes: [step("probe")],
  } as unknown as ProviderConformance;
  const account = { kind: "none" } as unknown as AccountAccess;
  const run = (only?: readonly string[]) => {
    played.length = 0;
    return runScenarios({
      conformance,
      phase: 1,
      ...(only === undefined ? {} : { only }),
      fetch,
      clock: simulatedClock(),
      account,
      badAccount: account,
      visibility: "private",
      state: new Map(),
      confirmSeen: async () => undefined,
    });
  };

  it.each([
    ["a full run plays no probe", undefined, ["first"]],
    ["--only plays only the named ones, of either list and phase", ["probe", "later"], ["later", "probe"]],
  ])("%s", async (_name, only, expected) => {
    await run(only);
    expect(played).toEqual(expected);
  });
});

describe("the fetch of a run", () => {
  it("is the production egress in live mode, so a loopback server is never reached", async () => {
    const url = await listen();
    const operator = createOperatorPolicy({ allowCidrs: [] });
    const live = fetchFor({
      kind: "live",
      policy: { request: { kind: "provider", egressHosts: ["127.0.0.1"] }, operator },
    });
    await expect(live(url)).rejects.toThrow();
    await expect(live("https://127.0.0.1/")).rejects.toThrow();
    expect(hits).toBe(0);
    server.close();
  });

  it("refuses a host the provider does not list in live mode", async () => {
    const operator = createOperatorPolicy({ allowCidrs: [] });
    const live = fetchFor({
      kind: "live",
      policy: { request: { kind: "provider", egressHosts: ["api.listed.example"] }, operator },
    });
    await expect(live("https://other.example/")).rejects.toMatchObject({
      cause: { egress: expect.any(String) },
    });
  });
});
