import { strict as assert } from "node:assert";
import { test } from "node:test";
import { breakpointOf, breakpointRow, k6Args, SCENARIOS } from "./k6.mjs";

const stage = (target, p95, failureRate, requests = 50) => ({ target, p95, failureRate, requests });

const ROWS = [
  {
    why: "the first stage over 300 ms breaks it and the one before it held",
    stages: [stage(5, 40, 0), stage(10, 120, 0), stage(20, 450, 0), stage(40, null, null, 0)],
    want: { heldRate: 10, failedRate: 20, reachedBreakpoint: true },
  },
  {
    why: "a failure rate of exactly 1 % breaks a stage",
    stages: [stage(5, 40, 0), stage(10, 50, 0.01)],
    want: { heldRate: 5, failedRate: 10, reachedBreakpoint: true },
  },
  {
    why: "a ramp that never failed has no breakpoint and names no limit",
    stages: [stage(5, 40, 0), stage(10, 50, 0.002)],
    want: { heldRate: 10, failedRate: null, reachedBreakpoint: false },
  },
  {
    why: "a first stage that already fails holds at no rate",
    stages: [stage(5, 900, 0)],
    want: { heldRate: null, failedRate: 5, reachedBreakpoint: true },
  },
  {
    why: "a later stage that looks fast after the failure does not move the breakpoint",
    stages: [stage(5, 40, 0), stage(10, 500, 0), stage(20, 60, 0)],
    want: { heldRate: 5, failedRate: 10, reachedBreakpoint: true },
  },
];

for (const row of ROWS) {
  test(`breakpoint: ${row.why}`, () => {
    const found = breakpointOf({ stages: row.stages, dropped: 3 });
    assert.deepEqual(
      { heldRate: found.heldRate, failedRate: found.failedRate, reachedBreakpoint: found.reachedBreakpoint },
      row.want,
    );
    assert.equal(found.dropped, 3);
  });
}

const ROW_CASES = [
  {
    why: "a ramp that held to its top has a rate and says no breakpoint was reached",
    found: { heldRate: 4, failedRate: null, reachedBreakpoint: false, invalid: false },
    want: { value: 4, pass: true, reachedBreakpoint: false },
  },
  {
    why: "a breakpoint inside the ramp is the rate that held",
    found: { heldRate: 10, failedRate: 20, reachedBreakpoint: true, invalid: false },
    want: { value: 10, pass: true, reachedBreakpoint: true },
  },
  {
    why: "a ramp where no stage held has no value and is a miss",
    found: { heldRate: null, failedRate: 5, reachedBreakpoint: true, invalid: false },
    want: { value: null, pass: false, reachedBreakpoint: true },
  },
  {
    why: "a run whose load generator was the limit is a miss whatever it held",
    found: { heldRate: 10, failedRate: null, reachedBreakpoint: false, invalid: true },
    want: { value: 10, pass: false, reachedBreakpoint: false },
  },
];

for (const row of ROW_CASES) {
  test(`breakpoint row: ${row.why}`, () => {
    const made = breakpointRow("browsing", row.found);
    assert.equal(made.name, "k6 browsing breakpoint");
    assert.equal(made.unit, "sessions per second");
    assert.deepEqual(
      { value: made.value, pass: made.pass, reachedBreakpoint: made.reachedBreakpoint },
      row.want,
    );
  });
}

test("the container gets the pinned image, a read-only script and work folder and one writable output folder", () => {
  const image = "grafana/k6:2.4.0@sha256:d41bb79cd8de5a7ad619b53570e3712633e8bff0937010a5c6c57a4747e7a276";
  const args = k6Args({
    image,
    scenario: "browsing",
    stages: [{ duration: "60s", target: 5 }],
    baseUrl: "http://localhost:3000",
    origin: "https://app.test",
    workDir: "/w",
    outDir: "/o",
    scriptDir: "/s",
    name: "k6-run",
  });
  assert.ok(args.includes(image));
  assert.ok(args.includes("/w:/work:ro") && args.includes("/s:/scripts:ro") && args.includes("/o:/out"));
  assert.ok(args.includes('STAGES=[{"duration":"60s","target":5}]'));
  assert.ok(args.includes("K6_NO_USAGE_REPORT=true"));
});

test("the container runs as the caller's user, so it can write into the output folder the caller owns", () => {
  const args = k6Args({
    image: "k6-image",
    scenario: "browsing",
    stages: [],
    baseUrl: "http://localhost:3000",
    origin: "https://app.test",
    workDir: "/w",
    outDir: "/o",
    scriptDir: "/s",
    name: "k6-run",
    user: "1001:118",
  });
  assert.equal(args[args.indexOf("--user") + 1], "1001:118");
});

test("the scenario that has nothing to drive says why and every other one is run", () => {
  assert.deepEqual(
    SCENARIOS.filter((one) => one.reason).map((one) => one.name),
    ["sync"],
  );
  assert.equal(SCENARIOS.filter((one) => !one.reason).length, 4);
});
