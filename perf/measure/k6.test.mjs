import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { dataFrom, gaveUp, latencyOf } from "./k6/answer.js";
import { personOf, signInRequest } from "./k6/sign-in.js";
import { endsOf, figureOf, stageFigures, thresholdsFor, withShortfall } from "./k6/stages.js";
import {
  breakpointOf,
  breakpointRow,
  k6Args,
  maxVusFor,
  mixedBreakpointOf,
  mixedPlan,
  mixedRows,
  RUNNABLE,
  runScenario,
  SCENARIOS,
  scenarioRows,
  stagesFor,
  uploadSizesRow,
  writeBurstPlan,
  writeBurstRows,
} from "./k6.mjs";

const stage = (target, p95, failureRate, requests = 50, dropped = 0) => ({
  target,
  p95,
  median: p95,
  failureRate,
  requests,
  dropped,
});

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
  {
    why: "a short stage with a good p95 is the generator's limit, however few users were in use",
    stages: [stage(5, 40, 0), stage(10, 50, 0, 50, 7)],
    vus: { vusMax: 140, vusCap: 380 },
    want: { heldRate: 5, failedRate: null, reachedBreakpoint: false, generatorLimited: true },
  },
  {
    why: "a stage that was slow and short stays the app's breakpoint",
    stages: [stage(5, 40, 0), stage(10, 900, 0, 50, 7)],
    vus: { vusMax: 140, vusCap: 380 },
    want: { heldRate: 5, failedRate: 10, reachedBreakpoint: true, generatorLimited: false },
  },
  {
    why: "drops where the generator had no VUs left are the generator's limit, not a breakpoint",
    stages: [stage(5, 40, 0), stage(10, 50, 0, 50, 7)],
    vus: { vusMax: 400, vusCap: 400 },
    want: { heldRate: 5, failedRate: null, reachedBreakpoint: false, generatorLimited: true },
  },
  {
    why: "drops at the VU cap with a bad p95 are the app's breakpoint",
    stages: [stage(5, 40, 0), stage(10, 900, 0, 50, 7)],
    vus: { vusMax: 400, vusCap: 400 },
    want: { heldRate: 5, failedRate: 10, reachedBreakpoint: true, generatorLimited: false },
  },
  {
    why: "a held run names the reason it stopped: the ceiling",
    stages: [stage(5, 40, 0), stage(10, 50, 0)],
    want: { heldRate: 10, failedRate: null, reachedBreakpoint: false, stopped: "ceiling" },
  },
  {
    why: "a held run names the reason it stopped: the deadline",
    stages: [stage(5, 40, 0), stage(10, 50, 0)],
    limitedBy: "deadline",
    want: { heldRate: 10, failedRate: null, reachedBreakpoint: false, stopped: "deadline" },
  },
];

for (const row of ROWS) {
  test(`breakpoint: ${row.why}`, () => {
    const found = breakpointOf({ stages: row.stages, dropped: 3, ...row.vus }, row.limitedBy);
    assert.deepEqual(Object.fromEntries(Object.keys(row.want).map((key) => [key, found[key]])), row.want);
    assert.equal(found.dropped, 3);
  });
}

const LIMITER_ROWS = [
  {
    why: "a stage whose failures are the per-address limiter's 429s names the limiter, not the app",
    stages: [stage(5, 40, 0), { ...stage(10, 30, 0.6), limited: 30 }],
    want: { heldRate: 5, failedRate: null, reachedBreakpoint: false, stopped: "limiter" },
  },
  {
    why: "a few 429s among many other failures are still the app's breakpoint",
    stages: [stage(5, 40, 0), { ...stage(10, 30, 0.6), limited: 2 }],
    want: { heldRate: 5, failedRate: 10, reachedBreakpoint: true, stopped: "breakpoint" },
  },
];

for (const row of LIMITER_ROWS) {
  test(`breakpoint: ${row.why}`, () => {
    const found = breakpointOf({ stages: row.stages, dropped: 0 });
    assert.deepEqual(Object.fromEntries(Object.keys(row.want).map((key) => [key, found[key]])), row.want);
  });
}

test("a breakpoint the limiter caused is a scenario that did not run, with its reason", () => {
  const made = breakpointRow("signingIn", { heldRate: 5, failedRate: null, stopped: "limiter" });
  assert.equal(made.name, "k6 signingIn breakpoint");
  assert.equal(made.value, null);
  assert.match(made.notRun, /per-address limiter/);
});

const PLANS = [
  {
    why: "full: 5 doubles to the 1280 ceiling in nine stages",
    start: 5,
    ceiling: 1280,
    seconds: 60,
    minutes: 15,
    rates: [5, 10, 20, 40, 80, 160, 320, 640, 1280],
    limitedBy: "ceiling",
  },
  {
    why: "smoke: 1, 2, 4 in ten-second stages",
    start: 1,
    ceiling: 4,
    seconds: 10,
    minutes: 3,
    rates: [1, 2, 4],
    limitedBy: "ceiling",
  },
  {
    why: "stages that do not fit the minutes are cut and the deadline is the limit",
    start: 5,
    ceiling: 1280,
    seconds: 60,
    minutes: 5,
    rates: [5, 10, 20, 40, 80],
    limitedBy: "deadline",
  },
  {
    why: "never past the ceiling",
    start: 5,
    ceiling: 100,
    seconds: 60,
    minutes: 15,
    rates: [5, 10, 20, 40, 80],
    limitedBy: "ceiling",
  },
];

for (const row of PLANS) {
  test(`stages: ${row.why}`, () => {
    const made = stagesFor(row);
    assert.deepEqual(
      made.stages,
      row.rates.map((target) => ({ duration: `${row.seconds}s`, target })),
    );
    assert.equal(made.limitedBy, row.limitedBy);
  });
}

test("the VU cap grows with the rate and with how long a session lasts", () => {
  assert.ok(maxVusFor("browsing", 640) > maxVusFor("browsing", 320));
  assert.ok(maxVusFor("browsing", 100) > maxVusFor("publishing", 100));
  assert.ok(maxVusFor("browsing", 1) >= 1);
});

const ROW_CASES = [
  {
    why: "a ramp that held to its top has a rate and says no breakpoint was reached and why it stopped",
    found: { heldRate: 4, failedRate: null, reachedBreakpoint: false, stopped: "ceiling", invalid: false },
    want: {
      value: 4,
      pass: true,
      reachedBreakpoint: false,
      stopped: "ceiling",
      note: "no breakpoint up to 4/s (stopped at the ceiling)",
    },
  },
  {
    why: "a generator-limited stop says so and is not a breakpoint",
    found: {
      heldRate: 40,
      failedRate: null,
      reachedBreakpoint: false,
      generatorLimited: true,
      stopped: "generator",
      invalid: false,
    },
    want: {
      value: 40,
      pass: true,
      reachedBreakpoint: false,
      stopped: "generator",
      note: "generator-limited after 40/s: the load generator started fewer sessions than planned, not a breakpoint",
    },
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
    assert.deepEqual(Object.fromEntries(Object.keys(row.want).map((key) => [key, made[key]])), row.want);
  });
}

test("the container gets the pinned image, a read-only script and work folder and one writable output folder", () => {
  const image = "grafana/k6:2.4.0@sha256:d41bb79cd8de5a7ad619b53570e3712633e8bff0937010a5c6c57a4747e7a276";
  const args = k6Args({
    image,
    scenario: "browsing",
    plan: { browsing: { stages: [{ duration: "60s", target: 5 }], maxVus: 100 } },
    baseUrl: "http://localhost:3000",
    origin: "https://app.test",
    workDir: "/w",
    outDir: "/o",
    scriptDir: "/s",
    name: "k6-run",
  });
  assert.ok(args.includes(image));
  assert.ok(args.includes("/w:/work:ro") && args.includes("/s:/scripts:ro") && args.includes("/o:/out"));
  assert.ok(args.includes('PLAN={"browsing":{"stages":[{"duration":"60s","target":5}],"maxVus":100}}'));
  assert.ok(args.includes("K6_NO_USAGE_REPORT=true"));
});

test("a run that must not abort says so, and a run by default aborts on its thresholds", () => {
  const base = {
    image: "k6-image",
    scenario: "mixed",
    plan: {},
    baseUrl: "http://localhost:3000",
    origin: "https://app.test",
    workDir: "/w",
    outDir: "/o",
    scriptDir: "/s",
    name: "k6-run",
  };
  assert.ok(k6Args({ ...base, abort: false }).includes("ABORT=false"));
  assert.ok(!k6Args(base).includes("ABORT=false"));
});

test("the container runs as the caller's user, so it can write into the output folder the caller owns", () => {
  const args = k6Args({
    image: "k6-image",
    scenario: "browsing",
    plan: {},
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
  assert.deepEqual(
    RUNNABLE.map((one) => one.name),
    SCENARIOS.filter((one) => !one.reason).map((one) => one.name),
  );
  assert.ok(!RUNNABLE.some((one) => one.name === "sync"));
});

test("signing in is run, and runs last of the scenarios that run alone", () => {
  assert.equal(RUNNABLE.at(-1).name, "signingIn");
  assert.equal(SCENARIOS.find((one) => one.name === "signingIn").reason, undefined);
});

const MIX_NAMES = ["browsing", "scheduling", "publishing", "uploads", "signingIn"];
const SHARE_ROWS = [
  { total: 0.5, want: [0.34, 0.04, 0.04, 0.04, 0.04] },
  { total: 0.62, want: [0.42, 0.05, 0.05, 0.05, 0.05] },
  { total: 1.25, want: [0.85, 0.1, 0.1, 0.1, 0.1] },
  { total: 10, want: [6.8, 0.8, 0.8, 0.8, 0.8] },
  { total: 100, want: [68, 8, 8, 8, 8] },
  { total: 1280, want: [870.4, 102.4, 102.4, 102.4, 102.4] },
];

for (const row of SHARE_ROWS) {
  test(`mixed plan: a total of ${row.total}/s is split by share, in hundredths that add up to it`, () => {
    const plan = mixedPlan({ stages: [{ duration: "10s", target: row.total }] });
    assert.deepEqual(
      MIX_NAMES.map((name) => plan[name].stages[0].target),
      row.want,
    );
    assert.deepEqual(plan.browsing.totals, [row.total]);
    assert.equal(plan.browsing.maxVus, maxVusFor("browsing", row.want[0]));
  });
}

// A mixed k6 result: for each stage the total rate and, for each scenario, [p95, failure rate, dropped].
function mixed(stages, extra = {}) {
  const scenarios = Object.fromEntries(
    MIX_NAMES.map((name, at) => [
      name,
      {
        stages: stages.map(({ total, ...each }) => ({
          target: total,
          total,
          requests: 50,
          p95: each[name]?.[0] ?? 40,
          median: each[name]?.[0] ?? 40,
          failureRate: each[name]?.[1] ?? 0,
          dropped: each[name]?.[2] ?? 0,
          limited: each[name]?.[3] ?? 0,
        })),
        order: at,
      },
    ]),
  );
  return { scenarios, dropped: 0, ...extra };
}

const MIXED_ROWS = [
  {
    why: "one scenario failing at stage 3 while the others held makes stage 3 the breakpoint and names it",
    result: mixed([{ total: 10 }, { total: 20 }, { total: 40, publishing: [900, 0] }, { total: 80 }]),
    want: { heldRate: 20, failedRate: 40, reachedBreakpoint: true, failedScenarios: ["publishing"] },
  },
  {
    why: "drops in one scenario name that scenario, and are the generator's",
    result: mixed([{ total: 10 }, { total: 20, uploads: [40, 0, 4] }]),
    want: { heldRate: 10, failedRate: null, reachedBreakpoint: false, failedScenarios: ["uploads"] },
  },
  {
    why: "all held gives no breakpoint and no scenario",
    result: mixed([{ total: 10 }, { total: 20 }]),
    want: { heldRate: 20, failedRate: null, reachedBreakpoint: false, failedScenarios: [] },
  },
  {
    why: "failures that are all the sign-in limiter's are the limiter's, not a breakpoint",
    result: mixed([{ total: 10 }, { total: 20, signingIn: [40, 0.6, 0, 30] }]),
    want: { heldRate: 10, failedRate: null, reachedBreakpoint: false, stopped: "limiter" },
  },
];

test("a scenario that throws becomes its own failed breakpoint row with the error, and the next one still runs", async () => {
  const order = [];
  const rowsOf = async (name, work) => {
    order.push(name);
    return scenarioRows(name, work);
  };
  const all = [
    ...(await rowsOf("browsing", async () => {
      throw new Error("the run recorded no request in any stage");
    })),
    ...(await rowsOf("scheduling", async () => [{ name: "k6 scheduling breakpoint", value: 8, pass: true }])),
  ];
  assert.deepEqual(order, ["browsing", "scheduling"]);
  assert.deepEqual(all, [
    {
      name: "k6 browsing breakpoint",
      value: null,
      pass: false,
      note: "the run recorded no request in any stage",
    },
    { name: "k6 scheduling breakpoint", value: 8, pass: true },
  ]);
});

// A run that recorded no request at all has nothing to judge: it must not read as "no breakpoint up to the ceiling".
const NO_SAMPLES = [
  {
    why: "a single scenario whose every stage answered no request",
    judge: () => breakpointOf({ stages: [stage(10, null, null, 0), stage(20, null, null, 0)], dropped: 0 }),
  },
  {
    why: "a mixed run in which no scenario answered a request in any stage",
    judge: () => {
      const result = mixed([{ total: 10 }, { total: 20 }]);
      for (const one of Object.values(result.scenarios))
        one.stages = one.stages.map((at) => ({ ...at, requests: 0, p95: null, failureRate: null }));
      return mixedBreakpointOf(result);
    },
  },
];

for (const row of NO_SAMPLES) {
  test(`no samples is an error, never a result: ${row.why}`, () => {
    assert.throws(row.judge, /recorded no request/);
  });
}

for (const row of MIXED_ROWS) {
  test(`mixed breakpoint: ${row.why}`, () => {
    const found = mixedBreakpointOf(row.result);
    assert.deepEqual(Object.fromEntries(Object.keys(row.want).map((key) => [key, found[key]])), row.want);
  });
}

test("the mixed rows list each scenario's p95, errors and requests at the last stage that held", () => {
  const rows = mixedRows(
    mixedBreakpointOf(
      mixed([
        { total: 10, browsing: [55, 0.002] },
        { total: 20, uploads: [900, 0] },
      ]),
    ),
  );
  assert.equal(rows[0].name, "k6 mixed breakpoint");
  assert.equal(rows[0].value, 10);
  const browsing = rows.find((one) => one.name === "k6 mixed browsing p95");
  assert.deepEqual(
    [browsing.value, browsing.pass, browsing.failureRate, browsing.requests],
    [55, true, 0.002, 50],
  );
  assert.equal(rows.length, 1 + MIX_NAMES.length);
  assert.equal(rows[0].floorIfConstrained, true);
});

// The capacity smoke's mixed run broke at its first stage, so no stage held and every scenario's numbers were null although
// each had answered requests: the numbers that show which scenario broke it were thrown away.
test("a mixed run that broke at its first stage reports each scenario's numbers from that stage, and says so", () => {
  const found = mixedBreakpointOf(mixed([{ total: 10, signingIn: [313, 0] }, { total: 20 }]));
  assert.equal(found.heldRate, null);
  assert.deepEqual(found.failedScenarios, ["signingIn"]);
  const signingIn = found.perScenario.find((one) => one.name === "signingIn");
  assert.deepEqual([signingIn.p95, signingIn.requests, signingIn.stage], [313, 50, "broke"]);
  assert.ok(found.perScenario.every((one) => one.p95 !== null && one.stage === "broke"));
  const rows = mixedRows(found);
  assert.equal(rows.find((one) => one.name === "k6 mixed signingIn p95").pass, false);
  assert.match(rows.find((one) => one.name === "k6 mixed browsing p95").note, /stage that broke/);
});

test("a mixed run that held a stage reports the numbers of the last stage that held, with no note", () => {
  const found = mixedBreakpointOf(mixed([{ total: 10 }, { total: 20, uploads: [900, 0] }]));
  assert.ok(found.perScenario.every((one) => one.stage === "held"));
  assert.equal(mixedRows(found).find((one) => one.name === "k6 mixed browsing p95").note, undefined);
});

test("each iteration signs in as its own user from its own forwarded address, 200 in a row", () => {
  const users = {
    emails: Array.from({ length: 200 }, (_, at) => `load-${at}@e2e.test`),
    password: "load-password-1",
  };
  const sent = Array.from({ length: 200 }, (_, at) => signInRequest(at, users));
  assert.equal(new Set(sent.map((one) => one.email)).size, 200);
  assert.equal(new Set(sent.map((one) => one.forwardedFor)).size, 200);
  assert.deepEqual(JSON.parse(sent[3].body), { email: "load-3@e2e.test", password: "load-password-1" });
  assert.match(sent[3].forwardedFor, /^\d+\.\d+\.\d+\.\d+$/);
});

const ANSWERS = [
  {
    why: "a good answer gives its data",
    status: 201,
    body: '{"data":{"id":"post-1"}}',
    want: { id: "post-1" },
  },
  {
    why: "an error answer has no data, even with a JSON body",
    status: 503,
    body: '{"error":{"code":"x"}}',
    want: null,
  },
  { why: "a request that got no answer has none", status: 0, body: null, want: null },
  { why: "a 200 that is not JSON has none", status: 200, body: "<html>bad gateway</html>", want: null },
  { why: "a 200 with no data field has none", status: 200, body: '{"nonce":"n"}', want: null },
  { why: "a 200 with an empty body has none", status: 200, body: "", want: null },
];

for (const row of ANSWERS) {
  test(`an iteration reads the data of an answer: ${row.why}`, () => {
    assert.deepEqual(dataFrom(row.status, row.body), row.want);
  });
}

test("stages: a ramp stops where the runner holds no more users, and says so", () => {
  const full = { start: 5, ceiling: 1280, seconds: 60, minutes: 15 };
  const made = stagesFor({ ...full, usersAt: (rate) => maxVusFor("browsing", rate) });
  assert.deepEqual(
    made.stages.map((one) => one.target),
    [5, 10, 20, 40],
  );
  assert.equal(made.limitedBy, "memory");
  const row = breakpointRow("browsing", { heldRate: 40, stopped: "memory" });
  assert.equal(row.note, "no breakpoint up to 40/s (stopped where the runner's memory holds no more users)");
});

test("every user a scenario may need is allocated before the run starts", async () => {
  const stages = [{ duration: "60s", target: 40 }];
  const plan = mixedPlan({ stages });
  const script = await loadScript(plan);
  for (const [name, one] of Object.entries(script.options.scenarios))
    assert.deepEqual([one.preAllocatedVUs, one.maxVUs], [plan[name].maxVus, plan[name].maxVus], name);
});

// What the mixed run of 2026-12-26 recorded for its two busiest scenarios, at 10, 20 and 40 sessions a second in all.
const RECORDED = [
  [
    "browsing",
    [
      [7, 83, 18.2, 39],
      [14, 274, 31.1, 104],
      [27, 591, 28.8, 173],
    ],
  ],
  [
    "scheduling",
    [
      [1, 18, 70.8, 9],
      [2, 30, 68, 15],
      [3, 50, 72, 25],
    ],
  ],
];

test("breakpoint: the recorded mixed run, short of 32 browsing sessions, was the generator's limit", () => {
  const scenarios = Object.fromEntries(
    RECORDED.map(([name, rows]) => {
      const stages = rows.map(([target, requests, p95, iterations], at) => ({
        ...stage(target, p95, 0, requests),
        total: [10, 20, 40][at],
        duration: "10s",
        iterations,
      }));
      return [name, { stages: withShortfall(stages, 35.4) }];
    }),
  );
  const found = mixedBreakpointOf({ scenarios, dropped: 34, vusMax: 140, vusCap: 380 }, "ceiling");
  assert.deepEqual(
    [found.heldRate, found.failedRate, found.reachedBreakpoint, found.stopped, found.failedScenarios],
    [20, null, false, "generator", ["browsing"]],
  );
});

test("no two virtual users share a person up to the number of people, and above it they start again", () => {
  const people = Array.from({ length: 200 }, (_, at) => at);
  const taken = Array.from({ length: 200 }, (_, at) => personOf(people, at + 1));
  assert.equal(new Set(taken).size, 200);
  assert.deepEqual(
    [personOf(people, 201), personOf(people, 401)],
    [personOf(people, 1), personOf(people, 1)],
  );
});

test("a request's latency holds its wait for a connection, which already holds the connecting", () => {
  assert.equal(latencyOf({ duration: 100, blocked: 900, connecting: 800 }), 1000);
});

test("a client gave up when its time ran out, not when the connection failed another way", () => {
  assert.equal(gaveUp({ status: 0, error_code: 1050 }), true);
  assert.equal(gaveUp({ status: 0, error_code: 1220 }), false);
  assert.equal(gaveUp({ status: 200, error_code: 0 }), false);
});

// Metrics as k6 wrote them for a stage that ran; the second stage has none, as k6 leaves out what got no sample.
test("a stage the load was stopped before is one with no request", () => {
  const metrics = {
    spike_failure_stage_0: { type: "rate", contains: "default", values: { rate: 0, passes: 0, fails: 100 } },
    spike_latency_stage_0: { type: "trend", contains: "time", values: { "p(95)": 54.66733, med: 20.13055 } },
  };
  const plan = {
    stages: [
      { duration: "10s", target: 10 },
      { duration: "10s", target: 500 },
    ],
  };
  const [ran, never] = stageFigures(metrics, "spike", plan);
  assert.deepEqual([ran.requests, ran.p95, ran.median, ran.failureRate], [100, 54.66733, 20.13055, 0]);
  assert.deepEqual([never.requests, never.p95, never.failureRate, never.unanswered], [0, null, null, 0]);
  // The requests at or over the p95 limit, which over many stages say whether their joint p95 is under it.
  metrics.spike_slow_stage_0 = { type: "counter", contains: "default", values: { count: 3 } };
  assert.deepEqual(
    stageFigures(metrics, "spike", plan).map((one) => one.slow),
    [3, 0],
  );
});

// A stage from 1 to 5 a second in 60 s plans 180 iterations and one at 5 a second 300, of which 1 percent is 3.
const SHORTFALLS = [
  { why: "a stage short of under 1 percent of its plan holds", made: [179, 298], ran: 120, want: [0, 0] },
  {
    why: "one short of 1 percent is short by what it did not make",
    made: [178, 297],
    ran: 120,
    want: [2, 3],
  },
  { why: "a stage the run was stopped in is not judged", made: [180, 20], ran: 70, want: [0, 0] },
];

for (const row of SHORTFALLS) {
  test(`planned iterations: ${row.why}`, () => {
    const stages = row.made.map((iterations) => ({ target: 5, duration: "60s", iterations }));
    assert.deepEqual(
      withShortfall(stages, row.ran).map((one) => one.dropped),
      row.want,
    );
  });
}

test("planned iterations: a plan of users has none to fall short of", () => {
  const stages = [{ target: 200, duration: "10s", iterations: 0 }];
  assert.equal(withShortfall(stages, 10, { users: true })[0].dropped, 0);
});

const P95 = "p(95)<300";
const RATE = "rate<0.01";
const rule = (threshold, delay) => [{ threshold, abortOnFail: true, delayAbortEval: delay }];
const MINUTE = (target) => ({ duration: "60s", target });

// The first stage climbs from 1 a second to its rate. The delay is the stage's start, the time the rate needs to start the
// iterations of 100 requests, and one session's length for them to be answered.
const DELAYS = [
  { why: "two requests an iteration", name: "scheduling", stages: [MINUTE(5)], want: ["30s"] },
  { why: "three, and a session with pauses", name: "browsing", stages: [MINUTE(5)], want: ["28s"] },
  { why: "one", name: "signingIn", stages: [MINUTE(5)], want: ["45s"] },
  {
    why: "a later stage starts where the one before it ended",
    name: "scheduling",
    stages: [MINUTE(5), MINUTE(10)],
    want: ["30s", "73s"],
  },
];

for (const row of DELAYS) {
  test(`abort delay: ${row.why}`, () => {
    const rules = thresholdsFor(row.name, row.stages, { p95Ms: 300, errorRate: 0.01 });
    row.want.forEach((delay, at) => {
      assert.deepEqual(rules[`${row.name}_latency_stage_${at}`], rule(P95, delay));
      assert.deepEqual(rules[`${row.name}_failure_stage_${at}`], rule(RATE, delay));
    });
  });
}

test("abort delay: a stage that plans under 100 requests is never stopped for its latency", () => {
  const rules = thresholdsFor("signingIn", [MINUTE(1), MINUTE(1)], { p95Ms: 300, errorRate: 0.01 });
  assert.equal(rules.signingIn_latency_stage_0, undefined);
  assert.equal(rules.signingIn_latency_stage_1, undefined);
  // Its failures still stop it, once the stage has had all its requests.
  assert.deepEqual(rules.signingIn_failure_stage_1, rule(RATE, "120s"));
});

test("abort delay: the script stops nothing on dropped iterations, and still asks k6 to count them", async () => {
  const script = await loadScript({ x: { stages: [{ duration: "60s", target: 5 }], maxVus: 1 } });
  assert.deepEqual(script.options.thresholds["dropped_iterations{scenario:x}"], ["count>=0"]);
  assert.equal(script.options.thresholds.x_latency_stage_0[0].delayAbortEval, "45s");
});

test("each iteration of the load is counted in the stage it starts in", async () => {
  globalThis.k6Request = () => ({ status: 503, body: "", timings: { duration: 1, blocked: 0 } });
  const stages = [{ duration: "60s", target: 1 }];
  const script = await loadScript({ x: { stages, maxVus: 3 } });
  const added = [];
  globalThis.k6Add = (metric) => added.push(metric);
  script.publishing();
  globalThis.k6Add = undefined;
  assert.equal(added.filter((metric) => metric === "x_iterations_stage_0").length, 1);
  const metrics = { x_iterations_stage_0: { values: { count: 7 } } };
  assert.equal(stageFigures(metrics, "x", { stages })[0].iterations, 7);
});

// k6 takes whole iterations per time unit, so a rate under one a second is told to it per 100 s.
test("the script tells k6 each rate as a whole count per 100 s, starting no higher than the first stage", async () => {
  const slow = { stages: [{ duration: "10s", target: 0.04 }], maxVus: 1 };
  const fast = { stages: [{ duration: "10s", target: 6.8 }], maxVus: 1 };
  const users = { stages: [{ duration: "10s", target: 30 }], maxVus: 30, users: true };
  const { scenarios } = (await loadScript({ slow, fast, users })).options;
  const arrival = (one) => [one.startRate, one.timeUnit, one.stages.map((stage) => stage.target)];
  assert.deepEqual(arrival(scenarios.slow), [4, "100s", [4]]);
  assert.deepEqual(arrival(scenarios.fast), [100, "100s", [680]]);
  assert.deepEqual([scenarios.users.startVUs, scenarios.users.stages[0].target], [30, 30]);
});

test("a rate under one a second is held from the start, not reached by falling from one", () => {
  const stages = [{ duration: "100s", target: 0.25 }];
  assert.equal(withShortfall([{ ...stages[0], iterations: 0 }], 100)[0].dropped, 25);
});

test("a stage under 100 requests is judged on its median, one with 100 on its p95", () => {
  assert.deepEqual([figureOf({ requests: 99 }), figureOf({ requests: 100 })], ["median", "p95"]);
});

const FIGURES = [
  { why: "a slow tail of a small stage holds", at: { requests: 99, p95: 900, median: 40 }, held: 10 },
  { why: "a slow median of a small stage breaks", at: { requests: 99, p95: 900, median: 300 }, held: 5 },
  { why: "a slow tail of 100 requests breaks", at: { requests: 100, p95: 300, median: 40 }, held: 5 },
];

for (const row of FIGURES) {
  test(`breakpoint: ${row.why}`, () => {
    const stages = [stage(5, 40, 0), { ...stage(10, 0, 0), ...row.at }];
    assert.equal(breakpointOf({ stages, dropped: 0 }).heldRate, row.held);
  });
}

// What k6 left of the scheduling run: it stopped after 6 s of a 60 s stage, and the figures of its end pass.
const stoppedRun = (crossed, ranMs) => ({
  crossed,
  raw: { state: { testRunDurationMs: ranMs } },
  stages: [
    { ...stage(5, 299.1, 0, 13), median: 139.6, duration: "60s" },
    { ...stage(10, null, null, 0), duration: "60s" },
  ],
  dropped: 0,
});

const STOPS = [
  {
    why: "a step k6 stopped is the failed one, though its own figures pass",
    result: stoppedRun(true, 5906),
    want: { heldRate: null, failedRate: 5, reachedBreakpoint: true, stopped: "breakpoint" },
  },
  {
    why: "a run that reached the end of its plan was not stopped, whatever k6 found at the end",
    result: stoppedRun(true, 120_500),
    want: { heldRate: 5, failedRate: null, reachedBreakpoint: false, stopped: "ceiling" },
  },
  {
    why: "a short run that crossed no threshold was not stopped by k6",
    result: stoppedRun(false, 5906),
    want: { heldRate: 5, failedRate: null, reachedBreakpoint: false, stopped: "ceiling" },
  },
];

for (const row of STOPS) {
  test(`breakpoint: ${row.why}`, () => {
    const found = breakpointOf(row.result);
    assert.deepEqual(Object.fromEntries(Object.keys(row.want).map((key) => [key, found[key]])), row.want);
  });
}

test("breakpoint: a mixed run k6 stopped breaks at the stage it was in", () => {
  const made = mixed([{ total: 10 }, { total: 20 }]);
  for (const one of Object.values(made.scenarios))
    one.stages = one.stages.map((at) => ({ ...at, duration: "60s" }));
  const found = mixedBreakpointOf({ ...made, crossed: true, raw: { state: { testRunDurationMs: 70_000 } } });
  assert.deepEqual([found.heldRate, found.failedRate, found.stopped], [10, 20, "breakpoint"]);
});

test("runScenario: a threshold k6 crossed reaches the judge, and the metric it named is noted", async () => {
  const seen = [];
  const says = `process.stderr.write('level=error msg="thresholds on metrics \\'browsing_latency_stage_0\\' were crossed; at least one has abortOnFail enabled, stopping test prematurely"\\n'); process.exitCode = 99;`;
  const result = await runScenario({
    command: process.execPath,
    args: ["-e", says],
    name: "measure-k6-test",
    read: () => MIXED_RESULT,
    judge: (one) => {
      seen.push(one.crossed);
      return { heldRate: null, failedRate: 5, stopped: "breakpoint", failedScenarios: [] };
    },
  });
  assert.deepEqual(seen, [true]);
  // A mix whose end figures all pass still says whose rule stopped it.
  assert.deepEqual(result.breakpoint.failedScenarios, ["browsing"]);
  assert.equal(result.breakpoint.stoppedOn, "browsing_latency_stage_0");
  assert.equal(
    breakpointRow("browsing", result.breakpoint).note,
    "k6 stopped it on browsing_latency_stage_0",
  );
});

test("stage ends add up the durations in seconds and minutes", () => {
  assert.deepEqual(endsOf([{ duration: "10s" }, { duration: "1m" }, { duration: "30s" }]), [10, 70, 100]);
});

const MIXED_RESULT = {
  scenario: "recovery",
  scenarios: { browsing: { stages: [stage(10, 40, 0)], dropped: 0 } },
  dropped: 0,
  vusMax: 4,
  vusCap: 40,
};

const RUN_ENDS = [
  {
    why: "a run without thresholds (the recovery and the fault) is read, not judged, even with a mixed result",
    options: { abort: false },
    want: null,
  },
  {
    why: "a run with abort rules is judged by the judge it was given",
    options: { judge: () => ({ stopped: "ceiling" }) },
    want: { stopped: "ceiling" },
  },
];

for (const row of RUN_ENDS) {
  test(`runScenario: ${row.why}`, async () => {
    const lines = [];
    const result = await runScenario({
      command: process.execPath,
      args: ["-e", "process.exit(0)"],
      name: "measure-k6-test",
      read: () => MIXED_RESULT,
      log: (line) => lines.push(line),
      ...row.options,
    });
    assert.deepEqual(result.breakpoint, row.want);
    assert.equal(result.scenario, "recovery");
    assert.equal(lines.length, row.want === null ? 0 : 1, "a run with no breakpoint logs no breakpoint line");
  });
}

test("the bytes of an upload are sent as bytes, and its register and complete as JSON", async () => {
  const sent = [];
  globalThis.k6Request = (method, _url, body) => {
    sent.push({ method, body });
    return { status: 201, body: '{"data":{"id":"i","url":"/put"}}', timings: { duration: 1, blocked: 0 } };
  };
  (await loadScript(WITH_UPLOADS)).uploads();
  const [register, put] = sent;
  assert.equal(put.method, "PUT");
  assert.ok(put.body instanceof ArrayBuffer, "the file is not turned into text");
  assert.equal(put.body.byteLength, JSON.parse(register.body).byte_size);
});

test("the files of the uploads phase are all stored, or the run misses", () => {
  for (const [made, stored, pass] of [
    [12, 12, true],
    [12, 11, false],
    [0, 0, false],
  ]) {
    const row = uploadSizesRow({ made, stored });
    assert.deepEqual([row.value, row.pass], [made - stored, pass], `${made} made, ${stored} stored`);
  }
});

// k6's own modules, which exist only inside k6, stood in for so that the script's requests can be read here.
const K6_STANDINS = {
  k6: "export const sleep = () => {};",
  "k6/crypto": "export const sha256 = () => '0';",
  "k6/data": "export class SharedArray { constructor(name, make) { return make(); } }",
  "k6/execution":
    "export default { scenario: { name: 'x', iterationInTest: 0, startTime: 0 }, vu: { idInTest: 1 } };",
  "k6/http": "export default { request: (...args) => globalThis.k6Request(...args) };",
  "k6/metrics":
    "export class Trend { constructor(name) { this.name = name; } add() { globalThis.k6Add?.(this.name); } } export { Trend as Counter, Trend as Rate };",
};

const ONE_STAGE = { stages: [{ duration: "10s", target: 1 }], maxVus: 1 };
// The stand-in's scenario is `x`; a run that uploads names `uploads` in its plan.
const WITH_UPLOADS = { x: ONE_STAGE, uploads: ONE_STAGE };

async function loadScript(plan = { x: ONE_STAGE }) {
  const hooks = registerHooks({
    resolve: (specifier, context, next) =>
      specifier in K6_STANDINS
        ? { url: `data:text/javascript,${encodeURIComponent(K6_STANDINS[specifier])}`, shortCircuit: true }
        : next(specifier, context),
  });
  globalThis.__ENV = { PLAN: JSON.stringify(plan), SCENARIO: "case" };
  globalThis.open = () =>
    JSON.stringify({ people: [{ cookie: "c", address: "a" }], targets: [{ workspace: "w", channel: "h" }] });
  try {
    // Each plan is its own instance of the script, which reads its plan once.
    return await import(`./k6/load.js?${Object.keys(plan).join("-")}`);
  } finally {
    hooks.deregister();
  }
}

// The two scenarios of every stress case's load, stopped in its third stage of six.
test("the summary of a load stopped before its last stages is still written, for each of its scenarios", async () => {
  const names = ["browsing", "publishing"];
  const stages = Array.from({ length: 6 }, () => ({ duration: "10s", target: 1 }));
  const script = await loadScript(Object.fromEntries(names.map((name) => [name, { stages, maxVus: 1 }])));
  const metrics = {};
  for (const name of names)
    for (let at = 0; at < 3; at += 1) {
      metrics[`${name}_failure_stage_${at}`] = { values: { rate: 0, passes: 0, fails: 10 } };
      metrics[`${name}_latency_stage_${at}`] = { values: { "p(95)": 20 } };
    }
  const files = script.handleSummary({ metrics, state: { testRunDurationMs: 25_000 } });
  const { scenarios } = JSON.parse(files["/out/case.json"]);
  for (const name of names)
    assert.deepEqual(
      scenarios[name].stages.map((one) => one.requests),
      [10, 10, 10, 0, 0, 0],
      name,
    );
});

const POSTS = "/api/v1/workspaces/w/posts";
const POST_ID = "0199a0aa-0000-7000-8000-000000000001";

for (const row of [
  { why: "carry the run's own tag", tag: "r1", want: ["now r1 0", "held r1 0"] },
  { why: "stay as they are with no tag", tag: undefined, want: ["now 0", "held 0"] },
]) {
  test(`the posts a load makes ${row.why}`, async () => {
    const script = await loadScript();
    globalThis.__ENV.TEXT_TAG = row.tag;
    const texts = [];
    globalThis.k6Request = (_method, url, body) => {
      if (url.endsWith("/posts")) texts.push(JSON.parse(body).draft.variants[0].text);
      return { status: 201, body: `{"data":{"id":"${POST_ID}"}}`, timings: { duration: 1, blocked: 0 } };
    };
    script.publishing();
    script.scheduling();
    assert.deepEqual(texts, row.want);
  });
}

test("the container gets the tag of its run's texts, and none when the run has none", () => {
  const base = {
    image: "i",
    scenario: "mixed",
    plan: {},
    workDir: "/w",
    outDir: "/o",
    scriptDir: "/s",
    name: "n",
  };
  assert.ok(k6Args({ ...base, textTag: "r1" }).includes("TEXT_TAG=r1"));
  assert.ok(!k6Args(base).some((one) => one.startsWith("TEXT_TAG=")));
});

const FAILURES = [
  {
    why: "a refusal is written with its route, status and code",
    answer: { status: 409, body: '{"error":{"code":"version_conflict"}}' },
    want: /^failed request at=\S+Z route=POST \/api\/v1\/workspaces\/w\/posts\/\{id\}\/publish status=409 code=version_conflict$/,
  },
  {
    why: "no answer is written with the client's error, without its ids",
    answer: { status: 0, body: "", error: `Post "${POSTS}/${POST_ID}/publish": EOF` },
    want: /status=0 code=none error=Post "\/api\/v1\/workspaces\/w\/posts\/\{id\}\/publish": EOF$/,
  },
];

for (const row of FAILURES) {
  test(`a failed request of a stress load leaves a line: ${row.why}`, async (t) => {
    const script = await loadScript();
    globalThis.__ENV.LOG_FAILED = "true";
    const warn = t.mock.method(console, "warn", () => undefined);
    globalThis.k6Request = (_method, url) => ({
      timings: { duration: 1, blocked: 0 },
      ...(url.endsWith("/publish") ? row.answer : { status: 201, body: `{"data":{"id":"${POST_ID}"}}` }),
    });
    script.publishing();
    assert.equal(warn.mock.calls.length, 1);
    assert.match(warn.mock.calls[0].arguments[0], row.want);
  });
}

test("a load writes no failure line unless asked, and one user writes 50 at most", async (t) => {
  const script = await loadScript({
    x: { stages: [{ duration: "10s", target: 1 }], maxVus: 2 },
    y: { stages: [], maxVus: 1 },
  });
  const warn = t.mock.method(console, "warn", () => undefined);
  globalThis.k6Request = () => ({ status: 503, body: "", timings: { duration: 1, blocked: 0 } });
  script.publishing();
  assert.equal(warn.mock.calls.length, 0);
  globalThis.__ENV.LOG_FAILED = "true";
  for (let at = 0; at < 60; at += 1) script.publishing();
  assert.equal(warn.mock.calls.length, 50);
});

test("the failure lines of a run are asked of k6 and kept, however much it says after them", async () => {
  const base = {
    image: "k6",
    scenario: "case1",
    plan: {},
    baseUrl: "b",
    origin: "o",
    workDir: "w",
    outDir: "r",
    scriptDir: "s",
    name: "n",
  };
  assert.ok(k6Args({ ...base, logFailed: true }).includes("LOG_FAILED=true"));
  assert.ok(!k6Args(base).includes("LOG_FAILED=true"));
  const folder = mkdtempSync(join(tmpdir(), "measure-k6-"));
  const says = `for (let at = 0; at < 60; at += 1) process.stderr.write('msg="failed request ' + at + '"\\n');
    process.stderr.write('x'.repeat(200000));`;
  try {
    await runScenario({
      command: process.execPath,
      args: ["-e", says],
      name: "measure-k6-test",
      read: () => MIXED_RESULT,
      outputFile: join(folder, "k6.log"),
      abort: false,
    });
    const kept = readFileSync(join(folder, "k6.log"), "utf8")
      .split("\n")
      .filter((line) => line.includes("failed request"));
    assert.equal(kept.length, 50);
    assert.match(kept[0], /failed request 0"/);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

// The write burst is a fixed rate of the scheduling session (a post made, then scheduled: two commits that each wake the
// stream readers), measured in its second stage so the ramp up from one a second is not in the numbers.
test("the write burst warms up for ten seconds and then holds one rate as its own scenario", () => {
  const plan = writeBurstPlan({ rate: 30, seconds: 45 });
  assert.deepEqual(Object.keys(plan), ["writeBurst"]);
  assert.deepEqual(plan.writeBurst.stages, [
    { duration: "10s", target: 30 },
    { duration: "45s", target: 30 },
  ]);
  assert.equal(plan.writeBurst.maxVus, maxVusFor("writeBurst", 30));
  assert.ok(!RUNNABLE.some((one) => one.name === "writeBurst"), "the capacity ramps do not run it");
});

const BURST_RESULT = {
  stages: [
    { requests: 100, p95: 900, failureRate: 0.5 },
    { requests: 2700, p95: 41.5, failureRate: 0.002 },
  ],
  raw: { metrics: { writeBurst_latency_stage_1: { values: { med: 12.25, "p(95)": 41.5, max: 380 } } } },
};
const BURST_WAITS = {
  waits: {
    "api|Lock|object": 4,
    "worker|Lock|object": 3,
    "api|IO|DataFileRead": 9,
    "api|Lock|transactionid": 5,
  },
};
const BURST_NAMES = [
  "write burst request p50",
  "write burst request p95",
  "write burst request max",
  "write burst failure rate",
  "write burst requests per second",
  "write burst NOTIFY lock samples",
  "write burst notification queue peak",
];

const BURST_ROWS = [
  {
    why: "a complete hold stage gives its median, p95, maximum, failure rate and request rate",
    given: { result: BURST_RESULT, sampled: { ...BURST_WAITS, notificationQueuePeak: 0.5 }, seconds: 45 },
    want: [12.25, 41.5, 380, 0.002, 60, 7, 0.5],
  },
  {
    why: "a result with no hold stage is not measured, with the reason, for every k6 row",
    given: { result: { stages: [BURST_RESULT.stages[0]], raw: { metrics: {} } }, sampled: null, seconds: 45 },
    want: BURST_NAMES.map(() => null),
  },
];

for (const row of BURST_ROWS) {
  test(`writeBurstRows: ${row.why}`, () => {
    const rows = writeBurstRows(row.given);
    for (const [at, name] of BURST_NAMES.entries()) {
      const found = rows.find((one) => one.name === name);
      assert.ok(found, `${name} has a row`);
      assert.equal(found.value, row.want[at], name);
      assert.equal(found.info, true, `${name} is measured, not judged`);
      assert.equal(typeof found.notRun === "string", row.want[at] === null, `${name} says why it has none`);
    }
  });
}

test("the write burst without NOTIFY is not run, and the row says how it could be", () => {
  const row = writeBurstRows(BURST_ROWS[0].given).find((one) => one.name === "write burst without NOTIFY");
  assert.equal(row.value, null);
  assert.match(row.notRun, /outbox_notify_trigger/);
  assert.match(row.notRun, /notifications_notify_trigger/);
});

test("every write of the load that the API keys carries an Idempotency-Key", async () => {
  const sent = [];
  globalThis.k6Request = (method, url, _body, { headers }) => {
    sent.push({ method, path: url.replace("undefined", ""), key: headers["idempotency-key"] });
    return { status: 201, body: '{"data":{"id":"i","url":"/put"}}', timings: { duration: 1, blocked: 0 } };
  };
  const script = await loadScript(WITH_UPLOADS);
  for (const scenario of [script.publishing, script.scheduling, script.uploads]) scenario();
  const posts = sent.filter((one) => one.method === "POST");
  assert.equal(posts.length, 6, "a create and a publish, a create and a schedule, a register and a complete");
  assert.deepEqual(
    posts.filter((one) => !one.key).map((one) => one.path),
    [],
  );
});
