import { strict as assert } from "node:assert";
import { test } from "node:test";
import { neighbourPhase, neighbourRows } from "./neighbour.mjs";

const window = (p95, errorRate = 0) => ({ start: 0, p95, errorRate });
const FLAT = [window(120), window(130)];

const CASES = [
  {
    why: "small workspaces within 300 ms and 1 % errors beside the large one pass",
    alone: FLAT,
    beside: [window(180), window(290, 0.005)],
    expected: [true, true, true],
  },
  {
    why: "a small workspace's p95 over 300 ms beside the large one misses, whatever the large one did",
    alone: FLAT,
    beside: [window(120), window(310)],
    expected: [true, false, true],
  },
  {
    why: "errors at 1 % beside the large one miss",
    alone: FLAT,
    beside: [window(120, 0.01)],
    expected: [true, true, false],
  },
  {
    why: "a baseline over the limit says the small workspaces were slow before any noise",
    alone: [window(400)],
    beside: [window(120)],
    expected: [false, true, true],
  },
  {
    why: "a window that answered nothing is a miss, not a pass",
    alone: FLAT,
    beside: [window(null, null)],
    expected: [true, false, false],
  },
];

for (const { why, alone, beside, expected } of CASES) {
  test(`neighbour judge: ${why}`, () => {
    const rows = neighbourRows({ alone, beside, windowSeconds: 300 });
    assert.deepEqual(
      rows.map((one) => one.pass),
      expected,
    );
  });
}

// k6 writes the stages of a run of one scenario flat and those of a run of several by scenario.
test("neighbour phase: the run alone answers flat and the run beside answers by scenario, and both are judged", async () => {
  const stage = { requests: 50, p95: 100, failureRate: 0 };
  const flat = { scenario: "neighbour-alone", stages: [stage] };
  const byScenario = {
    scenario: "neighbour",
    scenarios: {
      browsing: { stages: [stage] },
      publishing: { stages: [stage] },
      neighbour: { stages: [stage] },
    },
  };
  const run = {
    scale: { neighbour: { stageSeconds: 10, aloneStages: 1, stages: 1 } },
    rows: [],
    write: () => undefined,
  };
  const world = {
    soak: { rate: 10, source: "input" },
    stopK6: () => undefined,
    k6Invoke: async ({ scenario }) => (scenario === "neighbour-alone" ? flat : byScenario),
  };
  await neighbourPhase(run, world);
  assert.deepEqual(
    run.rows.map((one) => one.pass),
    [true, true, true],
  );
});

test("neighbour phase: when the run beside throws, the windows of the run alone are kept and a failed row stands for the rest", async () => {
  const stage = { requests: 50, p95: 100, failureRate: 0 };
  const written = [];
  const run = {
    scale: { neighbour: { stageSeconds: 10, aloneStages: 1, stages: 1 } },
    rows: [],
    write: (name, body) => written.push([name, body]),
  };
  const world = {
    soak: { rate: 10, source: "input" },
    stopK6: () => undefined,
    k6Invoke: async ({ scenario }) => {
      if (scenario === "neighbour") throw new Error("k6 ended with 1");
      return { scenario, stages: [stage] };
    },
  };
  await assert.rejects(neighbourPhase(run, world), /k6 ended with 1/);
  const file = written.find(([name]) => name === "neighbour.json")[1];
  assert.equal(file.windows.alone.length, 1);
  assert.equal(file.failed, "k6 ended with 1");
  assert.deepEqual(
    run.rows.map((one) => [one.name.slice(0, 40), one.pass]),
    [
      ["neighbour small workspaces p95 alone (10", true],
      ["neighbour small workspaces p95 beside th", false],
      ["neighbour small workspaces errors beside", false],
      ["neighbour failed", false],
    ],
  );
});

test("neighbour judge: the rows name the window length they judge", () => {
  const [alone] = neighbourRows({ alone: FLAT, beside: FLAT, windowSeconds: 300 });
  assert.match(alone.name, /300 s windows/);
});
