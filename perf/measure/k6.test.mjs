import { strict as assert } from "node:assert";
import { test } from "node:test";
import { dataFrom } from "./k6/answer.js";
import { signInRequest } from "./k6/sign-in.js";
import { endsOf, withDrops } from "./k6/stages.js";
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
  writeBurstPlan,
  writeBurstRows,
} from "./k6.mjs";

const stage = (target, p95, failureRate, requests = 50, dropped = 0) => ({
  target,
  p95,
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
    why: "a stage with dropped iterations and a good p95 is a breakpoint",
    stages: [stage(5, 40, 0), stage(10, 50, 0, 50, 7)],
    want: { heldRate: 5, failedRate: 10, reachedBreakpoint: true },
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
      note: "generator-limited after 40/s: the load generator ran out of VUs, not a breakpoint",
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
  { total: 10, want: [7, 1, 1, 1, 1] },
  { total: 100, want: [68, 8, 8, 8, 8] },
  { total: 1280, want: [870, 102, 102, 102, 102] },
];

for (const row of SHARE_ROWS) {
  test(`mixed plan: a total of ${row.total}/s is split by share, each at least 1/s, in whole numbers`, () => {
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
    why: "drops in one scenario name that scenario",
    result: mixed([{ total: 10 }, { total: 20, uploads: [40, 0, 4] }]),
    want: { heldRate: 10, failedRate: 20, reachedBreakpoint: true, failedScenarios: ["uploads"] },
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

const DROPS = [
  { why: "drops at 23 s are the third stage's", elapsed: 23, dropped: 5, at: 2 },
  { why: "an end exactly on a boundary belongs to the next stage", elapsed: 20, dropped: 5, at: 2 },
  { why: "a run past its end puts them on the last stage", elapsed: 90, dropped: 5, at: 3 },
  {
    why: "drops in the first stage stay there, whatever stage last had requests",
    elapsed: 4,
    dropped: 2,
    at: 0,
  },
];

for (const row of DROPS) {
  test(`drops are put on the stage the run was in: ${row.why}`, () => {
    const stages = Array.from({ length: 4 }, (_, at) => ({ target: at, duration: "10s", requests: 50 }));
    const found = withDrops(stages, endsOf(stages), row.dropped, row.elapsed).map((one) => one.dropped);
    assert.deepEqual(
      found,
      stages.map((_, at) => (at === row.at ? row.dropped : 0)),
    );
  });
}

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

const BURST_ROWS = [
  {
    why: "a complete hold stage gives its median, p95, maximum, failure rate and request rate",
    given: { result: BURST_RESULT, sampled: { ...BURST_WAITS, notificationQueuePeak: 0.5 }, seconds: 45 },
    want: {
      "write burst request p50": 12.25,
      "write burst request p95": 41.5,
      "write burst request max": 380,
      "write burst failure rate": 0.002,
      "write burst requests per second": 60,
      "write burst NOTIFY lock samples": 7,
      "write burst notification queue peak": 0.5,
    },
  },
  {
    why: "a result with no hold stage is not measured, with the reason, for every k6 row",
    given: { result: { stages: [BURST_RESULT.stages[0]], raw: { metrics: {} } }, sampled: null, seconds: 45 },
    want: {
      "write burst request p50": null,
      "write burst request p95": null,
      "write burst request max": null,
      "write burst failure rate": null,
      "write burst requests per second": null,
      "write burst NOTIFY lock samples": null,
      "write burst notification queue peak": null,
    },
  },
];

for (const row of BURST_ROWS) {
  test(`writeBurstRows: ${row.why}`, () => {
    const rows = writeBurstRows(row.given);
    for (const [name, value] of Object.entries(row.want)) {
      const found = rows.find((one) => one.name === name);
      assert.ok(found, `${name} has a row`);
      assert.equal(found.value, value, name);
      assert.equal(found.info, true, `${name} is measured, not judged`);
      assert.equal(typeof found.notRun === "string", value === null, `${name} says why when it has no value`);
    }
  });
}

test("the write burst without NOTIFY is not run, and the row says how it could be", () => {
  const row = writeBurstRows(BURST_ROWS[0].given).find((one) => one.name === "write burst without NOTIFY");
  assert.equal(row.value, null);
  assert.match(row.notRun, /outbox_notify_trigger/);
  assert.match(row.notRun, /notifications_notify_trigger/);
});
