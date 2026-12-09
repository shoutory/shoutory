import { strict as assert } from "node:assert";
import { test } from "node:test";
import { parseStats, startContainerSampler } from "./container-cpu.mjs";

const STATS =
  "abc123def456\tshoutory-e2e-1-postgres-1\t187.40%\n999888777666\tshoutory-e2e-1-shoutory-1\t12.50%\n";

test("docker's stats lines are read as the container's id, name and CPU percent of one core", () => {
  assert.deepEqual(parseStats(STATS), [
    { id: "abc123def456", name: "shoutory-e2e-1-postgres-1", cpu: 187.4 },
    { id: "999888777666", name: "shoutory-e2e-1-shoutory-1", cpu: 12.5 },
  ]);
  assert.deepEqual(parseStats("\n--\n"), []);
  assert.deepEqual(parseStats("x\ty\t--\n"), []);
});

const containers = {
  database: "abc123def456789",
  app: "shoutory-e2e-1-shoutory-1",
  worker: "not-in-the-answer",
};

test("the sampler records each role's CPU on every round, with the core count, until it is stopped", async () => {
  const asked = [];
  const sampler = startContainerSampler({
    containers,
    cores: 2,
    intervalMs: 5,
    readStats: async (names) => {
      asked.push(names);
      return STATS;
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 60));
  const result = await sampler.stop();
  assert.equal(result.cores, 2);
  assert.equal(result.intervalMs, 5);
  assert.ok(result.samples.length >= 2, "more than one round");
  assert.deepEqual(result.samples[0].cpuPercent, { database: 187.4, app: 12.5 });
  assert.ok(result.samples.every((one, at) => at === 0 || one.at >= result.samples[at - 1].at));
  assert.deepEqual(asked[0], Object.values(containers), "one call names every container");
  assert.equal(result.truncated, false);
  const after = (await sampler.stop()).samples.length;
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal((await sampler.stop()).samples.length, after, "nothing is added after the stop");
});

test("a round that fails is counted with its message and the sampler goes on", async () => {
  let round = 0;
  const sampler = startContainerSampler({
    containers,
    cores: 4,
    intervalMs: 5,
    readStats: async () => {
      round += 1;
      if (round === 1) throw new Error("docker stats exited 1");
      return STATS;
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 60));
  const result = await sampler.stop();
  assert.deepEqual(result.failures, ["docker stats exited 1"]);
  assert.ok(result.samples.length >= 1);
});

test("the file stays under its cap: rounds past the limit are dropped and the file says so", async () => {
  const sampler = startContainerSampler({
    containers,
    cores: 2,
    intervalMs: 1,
    maxSamples: 3,
    readStats: async () => STATS,
  });
  await new Promise((resolve) => setTimeout(resolve, 60));
  const result = await sampler.stop();
  assert.equal(result.samples.length, 3);
  assert.equal(result.truncated, true);
});
