import { strict as assert } from "node:assert";
import { test } from "node:test";
import { startCpuSamples } from "./cpu-samples.mjs";

const pause = (ms) => new Promise((done) => setTimeout(done, ms));
const CONTAINERS = { database: "d1", app: "a1" };

// A stand-in for `docker stats` that answers after `ms`, without ever blocking this process.
function stats(ms, answer = () => "12.5%\n") {
  const asked = [];
  const ask = async (id) => {
    asked.push(id);
    await pause(ms);
    return answer(id);
  };
  return { asked, ask };
}

test("a look at the containers leaves the process free: the start answers at once and timers go on", async () => {
  const slow = stats(200);
  const sampling = startCpuSamples({ containers: CONTAINERS, everyMs: 20, ask: slow.ask });
  const began = Date.now();
  await pause(30);
  assert.ok(Date.now() - began < 150, "a timer fired while docker was still answering");
  await sampling.stop();
});

test("one look is made at a time, and each container's share is kept with its second", async () => {
  const slow = stats(100);
  const sampling = startCpuSamples({ containers: CONTAINERS, everyMs: 10, ask: slow.ask });
  await pause(80);
  const samples = await sampling.stop();
  assert.equal(slow.asked.length, 2, "one for each container, and no second look over the first");
  assert.deepEqual(
    samples.map((one) => [one.name, one.cpuPercent, typeof one.second]),
    [
      ["database", 12.5, "number"],
      ["app", 12.5, "number"],
    ],
  );
});

test("a container that does not answer is left out, and the series is bounded", async () => {
  const some = stats(1, (id) => {
    if (id === "a1") throw new Error("no such container");
    return "3%\n";
  });
  const sampling = startCpuSamples({ containers: CONTAINERS, everyMs: 5, ask: some.ask, most: 2 });
  await pause(80);
  const samples = await sampling.stop();
  assert.equal(samples.length, 2);
  assert.ok(samples.every((one) => one.name === "database"));
});
