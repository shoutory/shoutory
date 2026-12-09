import { afterEach, expect, it } from "vitest";
import { type Simulator, startSimulator } from "../../src/simulator/server.js";

let simulator: Simulator | undefined;
afterEach(async () => {
  await simulator?.close();
  simulator = undefined;
});

it("the count of requests seen keeps rising after the retained list is full", async () => {
  simulator = await startSimulator({ "GET /ping": () => ({ status: 200, body: {} }) });
  const total = 1005;
  for (let sent = 0; sent < total; sent += 1) await fetch(`${simulator.url}/ping`);
  expect(simulator.requests.length).toBeLessThan(total);
  expect(simulator.requestsSeen()).toBe(total);
});
