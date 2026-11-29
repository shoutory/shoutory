import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type { AccountAccess } from "../adapter.js";
import { createOperatorPolicy } from "../egress/policy.js";
import { fetchFor, type ProviderConformance, runScenarios, simulatedClock } from "./run.js";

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
