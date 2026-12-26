import { afterEach, expect, it } from "vitest";
import { type Simulator, startSimulator } from "../../src/simulator/server.js";

let simulator: Simulator | undefined;
afterEach(async () => {
  await simulator?.close();
  simulator = undefined;
});

it.each([
  { body: "within the default", max: undefined, size: 10, status: 200, kept: 10, counted: 10 },
  { body: "over the default", max: undefined, size: 1_048_577, status: 413 },
  {
    body: "within a raised limit",
    max: 3_000_000,
    size: 2_000_000,
    status: 200,
    kept: 0,
    counted: 2_000_000,
  },
  { body: "over a raised limit", max: 3_000_000, size: 3_000_001, status: 413 },
])("a body $body", async ({ max, size, status, kept, counted }) => {
  const settings = max === undefined ? {} : { maxBodyBytes: max };
  simulator = await startSimulator({ "POST /take": () => ({ status: 200, body: {} }) }, settings);
  const answer = await fetch(`${simulator.url}/take`, { method: "POST", body: new Uint8Array(size) });
  expect(answer.status).toBe(status);
  expect(simulator.requests[0]?.body.length).toBe(kept);
  expect(simulator.requests[0]?.bodyBytes).toBe(counted);
});

it("the count of requests seen keeps rising after the retained list is full", async () => {
  simulator = await startSimulator({ "GET /ping": () => ({ status: 200, body: {} }) });
  const total = 1005;
  for (let sent = 0; sent < total; sent += 1) await fetch(`${simulator.url}/ping`);
  expect(simulator.requests.length).toBeLessThan(total);
  expect(simulator.requestsSeen()).toBe(total);
});
