import { strict as assert } from "node:assert";
import { test } from "node:test";
import { report } from "./phases.mjs";
import {
  alongside,
  burstPhase,
  faultPhase,
  finish,
  ledgerVerdicts,
  recoveryPhase,
  sampleDrain,
  secondNetwork,
} from "./trouble.mjs";

// Columns: state, open, waiting out a back-off (not late), past its time and waiting for a later try.
const DRAINS = [
  {
    why: "a sample with nothing due ends the wait, whatever waits",
    options: undefined,
    want: [{ open: {}, waiting: 2 }],
  },
  {
    why: "asked to, the wait goes on until nothing waits",
    options: { untilNoneWaits: true },
    want: [
      { open: {}, waiting: 2 },
      { open: { pending: 1 }, waiting: 0 },
      { open: {}, waiting: 0 },
    ],
  },
];

for (const row of DRAINS) {
  test(`the drain's samples count who waits for a later try: ${row.why}`, async () => {
    const answers = [[["retry_wait", "2", "2", "2"]], [["pending", "1", "0", "0"]], []];
    const asked = [];
    const world = {
      rows: (sql) => {
        asked.push(sql);
        return answers[Math.min(asked.length, answers.length) - 1];
      },
      sleep: async () => undefined,
    };
    const samples = [];
    await sampleDrain(world, Date.now(), samples, row.options);
    assert.deepEqual(
      samples.map(({ open, waiting }) => ({ open, waiting })),
      row.want,
    );
    assert.match(asked[0], /state = 'pending' AND next_attempt_at > clock_timestamp\(\)/);
  });
}

// A due retry is claimed by the first tick after its time, so a wait well over the tick's period is a late claim.
test("each drain sample keeps how long the oldest due operation has waited unclaimed, by state", async () => {
  const answers = [
    [
      ["pending", "5", "0", "0", "2"],
      ["retry_wait", "11", "9", "9", "34"],
      ["claimed", "1", "0", "0", ""],
    ],
    [],
  ];
  const asked = [];
  const world = {
    rows: (sql) => {
      asked.push(sql);
      return answers.shift() ?? [];
    },
    sleep: async () => undefined,
  };
  const samples = [];
  await sampleDrain(world, Date.now(), samples);
  assert.deepEqual(
    samples.map((one) => one.oldestDueSeconds),
    [{ pending: 2, retry_wait: 34 }, {}],
  );
  assert.match(
    asked[0],
    /min\(next_attempt_at\)\s+FILTER \(WHERE state IN \('pending', 'retry_wait'\) AND next_attempt_at <= /,
  );
});

// A load that only a stop ends, as k6 does, and it then fails too: the work's error is the one to read.
test("a run whose work fails stops its load at once and throws the work's error", {
  timeout: 2000,
}, async () => {
  const stops = [];
  let end;
  const load = new Promise((_, failed) => {
    end = failed;
  });
  const world = {
    stopK6: (scenario) => {
      stops.push(scenario);
      end(new Error("k6 ended with 137"));
    },
  };
  const work = Promise.reject(new Error("no commit in flight"));
  await assert.rejects(alongside(world, "case2", [load, work]), /no commit in flight/);
  assert.deepEqual(stops, ["case2"]);
});

// The glue of the three phases over a stubbed world: the database answers by what the query asks, the simulators' control
// and Docker write down what they were told, and the waits are shortened so no phase takes more than a second.
const FAULTED = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const stage = (p95, failureRate = 0) => ({ requests: 50, p95, failureRate });

const COMMITS = [
  ["op-1", "1", "commit", "confirmed"],
  ["op-2", "1", "commit", "confirmed"],
];

const seenOf = (...texts) => ({ effects: texts.length, stored: texts.map((text) => ({ text })) });

function worldOf(over = {}) {
  const log = [];
  const asked = [];
  const k6Calls = [];
  const answers = {
    "AND started_at > to_timestamp": [["4"]],
    "a.http_status IN (429, 503)": [
      ["429", "3"],
      ["503", "2"],
    ],
    "FROM app.operation_attempts WHERE step = 'commit'": COMMITS,
    "state = 'published'": [["2"]],
    "state IN": [],
    "min(started_at)": [["3.5"]],
    percentile_cont: [["2", "1.5"]],
    ...over.answers,
  };
  let seenRequests = 0;
  return {
    log,
    asked,
    helper: "cookie",
    targets: [{ workspace: FAULTED, channel: "c1" }],
    otherTargets: [{ workspace: OTHER, channel: "c2" }],
    worker: "worker-1",
    database: "database-1",
    recoveryRate: 5,
    sleep: (ms) => new Promise((done) => setTimeout(done, Math.min(ms, 10))),
    call: async () => ({ json: { data: { id: "post-1" } } }),
    docker: (...args) => log.push(["docker", ...args]),
    stopK6: (scenario) => log.push(["stopK6", scenario]),
    reconnect: async () => log.push(["reconnect"]),
    observed: (_name, work) => work(),
    seen: async () => ({ discord: seenOf("first", "second") }),
    rows: (sql) => {
      asked.push(sql);
      return Object.entries(answers).find(([part]) => sql.includes(part))?.[1] ?? [];
    },
    control: async (body) => {
      log.push(["control", body]);
      seenRequests += 1;
      // `requests` is the simulators' retained list, full and no longer rising; `requestsSeen` is the count of all.
      return body.do === "state" ? { discord: { requests: 1000, requestsSeen: seenRequests } } : {};
    },
    k6Calls,
    k6Invoke: async (options) => {
      k6Calls.push(options);
      log.push(["k6", options.scenario, options.abort]);
      return over.k6
        ? over.k6(options)
        : { stages: [stage(40)], scenarios: { browsing: { stages: [stage(40)] } } };
    },
    burst: burstOf(over),
    people: async () => [{ cookie: "person-1" }, { cookie: "person-2" }],
    ...over.world,
  };
}

const burstOf = (over) => ({
  prepare: async (_state, count) => ({ scheduled: over.scheduled ?? count, errors: ["refused"] }),
  work: async () => ({
    operationStates: over.states ?? { published: 3 },
    claimDelaySeconds: { n: 3, p50: 1, p95: 2, max: 3 },
  }),
});

function runOf(guarantees) {
  const written = [];
  return {
    scale: { guarantees },
    rows: [],
    recoveryFound: null,
    write: (name, body) => written.push([name, body]),
    written,
  };
}

const names = (run) => run.rows.map((one) => one.name);

test("burst: every scheduled post published, started in time and sent once passes and writes its rows", async () => {
  const run = runOf({ burst: 3 });
  const world = worldOf({
    answers: {
      "state = 'published'": [["3"]],
      "FROM app.operation_attempts WHERE step = 'commit'": [...COMMITS, ["op-3", "1", "commit", "confirmed"]],
    },
    world: { seen: async () => ({ a: seenOf("1", "2", "3") }) },
  });
  await burstPhase(run, world);
  assert.deepEqual(names(run).slice(0, 7), [
    "burst lateness p50",
    "burst lateness p95",
    "burst lateness max",
    "burst started",
    "burst published",
    "burst missed",
    "burst failed",
  ]);
  assert.ok(names(run).includes("burst never twice") && names(run).includes("never resent"));
  assert.equal(
    run.rows.every((one) => one.pass),
    true,
  );
  assert.equal(run.written[0][0], "burst.json");
});

test("burst: a lateness over the window is a finding row, and the phase still ends without a broken guarantee", async () => {
  const run = runOf({ burst: 3 });
  const world = worldOf({
    answers: {
      "state = 'published'": [["3"]],
      "FROM app.operation_attempts WHERE step = 'commit'": [...COMMITS, ["op-3", "1", "commit", "confirmed"]],
    },
    world: { seen: async () => ({ a: seenOf("1", "2", "3") }) },
  });
  world.burst.work = async () => ({
    operationStates: { published: 3 },
    claimDelaySeconds: { n: 3, p50: 1, p95: 8000, max: 9000 },
  });
  await burstPhase(run, world);
  const late = run.rows.find((one) => one.name === "burst lateness p95");
  assert.deepEqual([late.pass, late.finding], [false, true]);
});

test("burst: a finding that missed and a guarantee that broke fail the phase naming only the guarantee", async () => {
  const world = worldOf({
    states: { published: 2, cancelled: 1 },
    answers: { "state = 'published'": [["3"]] },
    world: { seen: async () => ({ a: seenOf("1", "2", "3") }) },
  });
  world.burst.work = async () => ({
    operationStates: { published: 2, cancelled: 1 },
    claimDelaySeconds: { n: 3, p50: 1, p95: 8000, max: 9000 },
  });
  await assert.rejects(burstPhase(runOf({ burst: 3 }), world), (error) => {
    assert.match(error.message, /broke a guarantee: burst published/);
    assert.doesNotMatch(error.message, /lateness/);
    return true;
  });
});

test("a phase's line: a slow row is printed with the machine's speed and fails nothing; an unrun one is not held", () => {
  const lines = [];
  const write = process.stderr.write;
  process.stderr.write = (text) => lines.push(String(text));
  const run = { ...runOf({}), planting: { rows: 9000, seconds: 30 } };
  const slow = { name: "p95", value: 2, limit: 1, unit: "violations", pass: false, kind: "speed" };
  try {
    finish(run, "case-x", [{ ...slow, violations: ["at 10 s: p95 900"] }], {});
    finish(run, "case-y", [{ name: "gone", value: null, notRun: "why" }], {});
    assert.throws(
      () => finish(run, "case-z", [slow, { name: "lost", value: 1, limit: 1, pass: false }], {}),
      /case-z broke a guarantee: lost$/,
    );
  } finally {
    process.stderr.write = write;
  }
  assert.match(
    lines[0],
    /^case-x: held \(1 rows\); slow: p95 \[at 10 s: p95 900\]; machine: planted 9000 rows in 30 s/,
  );
  assert.match(lines[1], /^case-y: not judged; not run: gone \(why\)/);
  assert.match(lines[2], /^case-z: broke 1 of 2 rows: lost/);
});

const BURST_BREAKS = [
  {
    why: "posts that could not be scheduled stop the phase before the wait",
    over: { scheduled: 2 },
    error: /2 of 3 posts were scheduled: refused/,
  },
  {
    why: "a post that did not end published fails the burst",
    over: {
      states: { published: 2, cancelled: 1 },
      answers: { "state = 'published'": [["3"]] },
      world: { seen: async () => ({ a: seenOf("1", "2", "3") }) },
    },
    error: /burst broke a guarantee: burst published/,
  },
];

for (const row of BURST_BREAKS) {
  test(`burst: ${row.why}`, async () => {
    await assert.rejects(burstPhase(runOf({ burst: 3 }), worldOf(row.over)), row.error);
  });
}

const RECOVERY = { recoveryMinutes: 1, killAtMinute: 0.5, workerDownSeconds: 0, restartAtMinute: 0.0001 };
const MIXED = { startedAt: Date.now(), scenarios: { browsing: { stages: [stage(40), stage(50)] } } };

test("recovery: the worker is killed and started, then the database restarted and reconnected, under an unjudged k6 run", async () => {
  const run = runOf(RECOVERY);
  const world = worldOf({ k6: () => MIXED });
  await recoveryPhase(run, world);
  assert.deepEqual(
    world.log.filter(([kind]) => kind !== "k6").map((one) => one.join(" ")),
    [
      "docker kill worker-1",
      "docker start worker-1",
      "docker restart database-1",
      "reconnect",
      "stopK6 recovery",
    ],
  );
  assert.deepEqual(
    world.log.filter(([kind]) => kind === "k6"),
    [
      ["k6", "calibration", false],
      ["k6", "recovery", false],
    ],
  );
  assert.deepEqual(names(run).slice(0, 4), [
    "recovery baseline held before the kill",
    "recovery worker back to normal",
    "recovery worker first claim after start",
    "recovery database back to normal",
  ]);
  assert.equal(run.rows.find((one) => one.name === "recovery worker first claim after start").value, 3.5);
});

test("recovery: the verdict is read only after nothing due is open, once the load has ended", async () => {
  const run = runOf(RECOVERY);
  const open = [[["dispatching", "1", "0", "0"]], []];
  const world = worldOf({ k6: () => MIXED });
  const rows = world.rows;
  world.rows = (sql) => (sql.includes("state IN") ? (rows(sql), open.shift() ?? []) : rows(sql));
  await recoveryPhase(run, world);
  const lastSample = world.asked.findLastIndex((sql) => sql.includes("state IN"));
  const verdict = world.asked.findIndex((sql) => sql.startsWith("SELECT operation_id"));
  assert.equal(open.length, 0);
  assert.ok(lastSample < verdict, "the ledger is read after the last sample");
  const drained = run.rows.find((one) => one.name === "recovery queue drained after the load");
  assert.deepEqual([drained.pass, drained.finding], [true, false]);
});

test("recovery: a queue that does not drain within five minutes fails the phase in its own row", async (t) => {
  let waited = 0;
  const now = Date.now.bind(Date);
  t.mock.method(Date, "now", () => now() + waited);
  const run = runOf(RECOVERY);
  const world = worldOf({
    k6: () => MIXED,
    answers: { "state IN": [["pending", "1", "0", "0"]] },
    world: { sleep: async (ms) => (waited += ms) },
  });
  await assert.rejects(
    recoveryPhase(run, world),
    /recovery broke a guarantee: recovery queue drained after the load/,
  );
  const detail = run.written.find(([file]) => file === "recovery.json")[1];
  assert.ok(detail.drainSamples.at(-1).seconds >= 295);
});

test("recovery: the connections the restart ended and the tries to get back are in the phase detail", async () => {
  const run = runOf(RECOVERY);
  const lost = [{ at: 1, message: "terminating connection due to administrator command" }];
  const world = worldOf({ k6: () => MIXED, world: { lost, reconnect: async () => 3 } });
  await recoveryPhase(run, world);
  const detail = run.written.find(([file]) => file === "recovery.json")[1];
  assert.deepEqual(detail.connections, { lost, reconnectTries: 3 });
});

test("recovery: the disturbances are placed on k6's own clock, not the phase's, because k6 starts some seconds later", async () => {
  const run = runOf(RECOVERY);
  const stages = Array.from({ length: 20 }, (_, at) => (at === 10 ? stage(900) : stage(40)));
  const k6 = (options) =>
    options.scenario === "recovery"
      ? { startedAt: Date.now() - 105_000, scenarios: { browsing: { stages } } }
      : MIXED;
  await recoveryPhase(run, worldOf({ k6 }));
  const back = run.rows.find((one) => one.name === "recovery database back to normal");
  assert.equal(back.impact, true);
  assert.ok(
    back.value > 3 && back.value < 6,
    `the restart at about 105 s on k6's clock, back at 110 s: ${back.value}`,
  );
});

const NO_START = [undefined, null, "1796834247633", Number.NaN, Number.POSITIVE_INFINITY];

for (const startedAt of NO_START) {
  test(`recovery: a k6 result with start time ${String(startedAt)} never lets a row pass on NaN`, async () => {
    const world = worldOf({
      k6: (options) => (options.scenario === "recovery" ? { ...MIXED, startedAt } : MIXED),
    });
    await assert.rejects(recoveryPhase(runOf(RECOVERY), world), /k6 start time missing/);
  });
}

test("recovery: no claim after the worker started is a miss, not a claim at zero seconds", async () => {
  const world = worldOf({ k6: () => MIXED, answers: { "min(started_at)": [[""]] } });
  await assert.rejects(
    recoveryPhase(runOf(RECOVERY), world),
    /broke a guarantee: recovery worker first claim/,
  );
});

// A k6 result whose every ten-second window has the p95 that `table` gives for the rate the run was asked for.
const k6By = (table) => (options) => {
  const { stages, totals } = options.plan.browsing;
  return {
    startedAt: Date.now(),
    scenarios: { browsing: { stages: stages.map(() => stage(table[totals[0]] ?? 5000)) } },
  };
};
const rateOf = (world, scenario) =>
  world.k6Calls.filter((one) => one.scenario === scenario).map((one) => one.plan.browsing.totals[0]);

test("recovery: the rate is found by halving from the start rate until a 30 s hold stays within the limits", async () => {
  const run = runOf(RECOVERY);
  const world = worldOf({ world: { recoveryRate: 40 }, k6: k6By({ 10: 100 }) });
  await recoveryPhase(run, world);
  assert.deepEqual(rateOf(world, "calibration"), [40, 20, 10]);
  assert.deepEqual(rateOf(world, "recovery"), [10]);
  const detail = run.written.find(([file]) => file === "recovery.json")[1];
  assert.equal(detail.rate, 10);
  assert.deepEqual(
    detail.calibration.map(({ rate, held }) => [rate, held]),
    [
      [40, false],
      [20, false],
      [10, true],
    ],
  );
  assert.equal(detail.calibration[2].windows.length, 3);
  assert.deepEqual(run.recoveryFound.rate, 10);
});

test("recovery: a rate whose worst window is over 80 percent of the limit is halved, one at exactly 80 percent holds", async () => {
  const run = runOf(RECOVERY);
  // 270 ms is the worst window the failed run's 3 a second showed; it is under the limit but over 240 ms.
  const world = worldOf({ world: { recoveryRate: 40 }, k6: k6By({ 40: 270, 20: 240 }) });
  await recoveryPhase(run, world);
  assert.deepEqual(rateOf(world, "calibration"), [40, 20]);
  assert.equal(run.recoveryFound.rate, 20);
});

test("recovery: the calibration holds as long as the hold runs before the kill, so it judges as many windows", async () => {
  const run = runOf({ ...RECOVERY, killAtMinute: 3 });
  const world = worldOf({ k6: k6By({ 5: 100 }) });
  await recoveryPhase(run, world);
  const detail = run.written.find(([file]) => file === "recovery.json")[1];
  assert.equal(detail.calibration[0].windows.length, 18);
});

test("recovery: a rate that holds for 30 s but not for the whole hold is halved, never returned", async () => {
  const run = runOf({ ...RECOVERY, killAtMinute: 1 });
  // At 40 a second the first three windows are fine and the later ones are not, as the failed run's were.
  const world = worldOf({
    world: { recoveryRate: 40 },
    k6: (options) => {
      const { stages, totals } = options.plan.browsing;
      return {
        startedAt: Date.now(),
        scenarios: {
          browsing: {
            stages: stages.map((_, at) => stage(totals[0] === 40 && at >= 3 ? 400 : 100)),
          },
        },
      };
    },
  });
  await recoveryPhase(run, world);
  assert.deepEqual(rateOf(world, "calibration"), [40, 20]);
  assert.equal(run.recoveryFound.rate, 20);
});

test("recovery: the halving goes under one a second, in hundredths, and stops at half of one", async () => {
  const run = runOf(RECOVERY);
  const world = worldOf({ world: { recoveryRate: 40 }, k6: k6By({}) });
  await recoveryPhase(run, world);
  assert.deepEqual(rateOf(world, "calibration"), [40, 20, 10, 5, 2.5, 1.25, 0.62, 0.5]);
});

test("recovery: a rate that holds only under 2 a second is found and used", async () => {
  const run = runOf(RECOVERY);
  const world = worldOf({ world: { recoveryRate: 40 }, k6: k6By({ 1.25: 100 }) });
  await recoveryPhase(run, world);
  assert.equal(run.recoveryFound.rate, 1.25);
  assert.deepEqual(rateOf(world, "recovery"), [1.25]);
});

const BACK_ROWS = ["recovery worker back to normal", "recovery database back to normal"];
const BASELINE = "recovery baseline held before the kill";

// The calibration holds at 40, but the run itself is over the limits before the kill; or no rate holds at all.
const NO_BASELINE = [
  {
    why: "a baseline that breaks before the kill",
    broken: (options) =>
      options.scenario === "recovery" ? k6By({ 40: 900 })(options) : k6By({ 40: 100 })(options),
    reason: /windows before the kill were outside the limits at 40 a second/,
  },
  {
    why: "no rate down to the floor that holds",
    broken: k6By({}),
    reason: /no rate down to 0\.5 a second held the limits/,
  },
];

for (const row of NO_BASELINE) {
  test(`recovery: ${row.why} is a finding on the baseline row and leaves the back-to-normal rows not run, with the reason`, async () => {
    const run = runOf(RECOVERY);
    const world = worldOf({ world: { recoveryRate: 40 }, k6: row.broken });
    await recoveryPhase(run, world);
    const by = (name) => run.rows.find((one) => one.name === name);
    assert.equal(by(BASELINE).pass, false);
    assert.equal(by(BASELINE).finding, true);
    for (const name of BACK_ROWS) {
      assert.equal(by(name).value, null);
      assert.match(by(name).notRun, row.reason);
      assert.equal(by(name).pass, undefined);
    }
  });
}

test("recovery: a phase left unjudged by the baseline is named as not run, with its reason, on the phase's log line", async () => {
  const lines = [];
  const write = process.stderr.write;
  process.stderr.write = (text) => lines.push(String(text));
  try {
    await recoveryPhase(runOf(RECOVERY), worldOf({ world: { recoveryRate: 40 }, k6: NO_BASELINE[0].broken }));
  } finally {
    process.stderr.write = write;
  }
  const line = lines.find((one) => one.startsWith("recovery:"));
  assert.match(line, /not run: recovery worker back to normal \(.*outside the limits at 40 a second\)/);
  assert.match(line, /recovery database back to normal/);
});

// The worker is killed at 30 s and the database restarted at 87 s of a k6 run whose API was slow once after each, and
// then answered well in only two windows before the judged span ended. The phase's waits move the clock.
test("recovery: too few good windows after the last slow one leave both back-to-normal rows not run, and neither line says held", async (t) => {
  let waited = 0;
  const now = Date.now.bind(Date);
  t.mock.method(Date, "now", () => now() + waited);
  const p95s = [40, 40, 40, 128, 345, 130, 121, 900, 900, 40, 40];
  const run = runOf({ recoveryMinutes: 2, killAtMinute: 0.5, workerDownSeconds: 10, restartAtMinute: 1.45 });
  const world = worldOf({
    k6: (options) =>
      options.scenario === "recovery"
        ? { startedAt: Date.now(), scenarios: { browsing: { stages: p95s.map((p95) => stage(p95)) } } }
        : MIXED,
    world: { sleep: async (ms) => (waited += ms) },
  });
  const lines = [];
  const write = process.stderr.write;
  process.stderr.write = (text) => lines.push(String(text));
  try {
    await recoveryPhase(run, world);
  } finally {
    process.stderr.write = write;
  }
  for (const name of BACK_ROWS) {
    const found = run.rows.find((one) => one.name === name);
    assert.match(found.notRun, /2 good windows seen after the last slow or failing one, 3 are needed/, name);
  }
  const phaseLine = lines.find((one) => one.startsWith("recovery:"));
  assert.match(phaseLine, /^recovery: not judged; not run: recovery worker back to normal \(/);
  assert.doesNotMatch(phaseLine, /held \(/);
  const said = [];
  report({ rows: run.rows, phases: [], failed: null, planting: { rows: 0, seconds: 0 } }, {}, (line) =>
    said.push(line),
  );
  assert.match(said[0], /^guarantees: not judged: recovery worker back to normal \(/);
  assert.match(said[0], /recovery database back to normal \(/);
});

// k6 fails in the run of `scenario`; any other run (the calibration) answers a clean mixed result.
const k6FailsIn = (scenario) => ({
  k6: (options) => {
    if (options.scenario === scenario) throw new Error("k6 ended with 1");
    return MIXED;
  },
});
const K6_FAILS = k6FailsIn("recovery");
const stopped = (world) => world.log.filter(([kind]) => kind === "stopK6").map(([, scenario]) => scenario);

const STOPS = [
  { phase: recoveryPhase, scenario: "recovery", scale: RECOVERY, k6: () => MIXED },
  { phase: faultPhase, scenario: "fault", scale: { leadSeconds: 0, faultSeconds: 1, tailSeconds: 9 } },
];

for (const { phase, scenario, scale, k6 } of STOPS) {
  test(`${scenario}: the k6 container is stopped when the run ends, whether k6 failed or not`, async () => {
    const failing = worldOf(k6FailsIn(scenario));
    await assert.rejects(phase(runOf(scale), failing), /k6 ended with 1/);
    assert.deepEqual(stopped(failing), [scenario]);
    const passing = worldOf({ k6 });
    await phase(runOf(scale), passing);
    assert.deepEqual(stopped(passing), [scenario]);
  });
}

test("recovery: the worker and the database are still brought back when k6 fails, before the phase ends", async () => {
  const world = worldOf(K6_FAILS);
  await assert.rejects(recoveryPhase(runOf(RECOVERY), world), /k6 ended with 1/);
  assert.deepEqual(
    world.log.filter(([kind]) => kind === "docker").map((one) => one.slice(1).join(" ")),
    ["kill worker-1", "start worker-1", "restart database-1"],
  );
});

const FAULT = { leadSeconds: 0, faultSeconds: 1, tailSeconds: 9 };

const NOTHING_AFTER = [
  { phase: recoveryPhase, scale: RECOVERY, k6: () => MIXED, name: "recovery" },
  { phase: faultPhase, scale: FAULT, name: "fault" },
];

for (const { phase, scale, k6, name } of NOTHING_AFTER) {
  test(`${name}: no commit attempt after the disturbance is a failure, not a clean ledger`, async () => {
    const world = worldOf({ k6, answers: { "AND started_at > to_timestamp": [["0"]] } });
    await assert.rejects(
      phase(runOf(scale), world),
      new RegExp(`${name} broke a guarantee: .*${name} commits after the disturbance`),
    );
  });
}

test("fault: the 429 and 503 answers the ledger recorded are counted in the phase detail", async () => {
  const run = runOf(FAULT);
  await faultPhase(run, worldOf());
  const detail = run.written.find(([file]) => file === "fault.json")[1];
  assert.deepEqual(detail.faultsLanded, { 429: 3, 503: 2 });
  assert.equal(run.rows.find((one) => one.name === "fault answers served by the fault").value, 5);
});

test("fault: a moment that has already passed is waited for by no negative sleep", async () => {
  const sleeps = [];
  const base = worldOf();
  const world = worldOf({
    world: {
      sleep: (ms) => {
        sleeps.push(ms);
        return base.sleep(Math.max(0, ms));
      },
      k6Invoke: async () => {
        for (const end = Date.now() + 20; Date.now() < end; );
        return { stages: [stage(40)], scenarios: { browsing: { stages: [stage(40)] } } };
      },
    },
  });
  await faultPhase(runOf(FAULT), world);
  assert.ok(sleeps.length > 0);
  assert.ok(
    sleeps.every((ms) => ms >= 0),
    `slept ${Math.min(...sleeps)} ms`,
  );
});

test("fault: a fault that never answered 429 or 503 did not land, and fails the phase", async () => {
  const world = worldOf({ answers: { "a.http_status IN (429, 503)": [] } });
  await assert.rejects(
    faultPhase(runOf(FAULT), world),
    /fault broke a guarantee: fault answers served by the fault/,
  );
});

// The product lets one workspace hold a bot at a time, so a second network seeded with one bot token cannot be spread over
// several workspaces: the second would answer 409. One workspace holds all of its chats.
test("second network: one workspace holds every chat of the one bot, each connected through the real contract", async () => {
  const sent = [];
  const said = [];
  const world = worldOf({
    world: {
      refill: () => undefined,
      client: { query: async () => ({ rows: [] }) },
      simulatorModule: { simulators: () => ({ telegramTokens: { journey: "bot-token-1" } }) },
      say: async (chat, text) => said.push([chat.id, text]),
      call: async (method, path, body) => {
        sent.push([method, path, body]);
        const answers = {
          "POST /api/v1/organizations": { id: "org-1" },
          "POST /api/v1/workspaces": { id: "ws-1" },
          secret: { word: "word-1", challenge_id: "challenge-1" },
          "GET challenge": { state: "matched" },
          complete: { channel_id: `channel-${sent.length}` },
        };
        const key = path.endsWith("/secret")
          ? "secret"
          : path.endsWith("/complete")
            ? "complete"
            : method === "GET"
              ? "GET challenge"
              : `${method} ${path}`;
        return { json: { data: answers[key] } };
      },
    },
  });
  const targets = await secondNetwork(world, 3);
  const created = sent.filter(([method, path]) => method === "POST" && path === "/api/v1/workspaces");
  assert.equal(created.length, 1, "one workspace for the one bot");
  const secrets = sent.filter(([, path]) => path.endsWith("/connect/telegram/secret"));
  assert.equal(secrets.length, 3);
  assert.ok(
    secrets.every(([, , body]) => body.secret === "bot-token-1"),
    "every secret is the simulator's token",
  );
  assert.ok(secrets.every(([, path]) => path.includes("/workspaces/ws-1/")));
  assert.equal(new Set(targets.map((one) => one.channel)).size, 3);
  assert.ok(targets.every((one) => one.workspace === "ws-1"));
  assert.equal(new Set(said.map(([id]) => id)).size, 3, "each chat is a different chat");
});

test("second network: the connect word is waited for up to 120 s", async () => {
  const connect = (answersAt) => {
    let asked = 0;
    const call = async (method) => {
      const state = method === "GET" && ++asked >= answersAt ? "matched" : "waiting";
      return { json: { data: { id: "id-1", word: "word-1", challenge_id: "challenge-1", state } } };
    };
    const world = worldOf({
      world: {
        refill: () => undefined,
        client: { query: async () => ({ rows: [] }) },
        simulatorModule: { simulators: () => ({ telegramTokens: { journey: "bot-token-1" } }) },
        say: async () => undefined,
        sleep: async () => undefined,
        call,
      },
    });
    return secondNetwork(world, 1);
  };
  assert.equal((await connect(120)).length, 1);
  await assert.rejects(connect(121), /connect word in 120 s/);
});

const controlled = (world) => world.log.filter(([kind]) => kind === "control").map(([, body]) => body);

test("fault: the API's windows, the second network and the drain pass, and the hold is released last", async () => {
  const run = runOf(FAULT);
  const world = worldOf();
  await faultPhase(run, world);
  assert.deepEqual(names(run).slice(0, 5), [
    "fault other network publish p95",
    "fault API p95",
    "fault API errors",
    "fault answers served by the fault",
    "fault queue drained after release",
  ]);
  assert.equal(
    run.rows.every((one) => one.pass),
    true,
  );
  const sent = controlled(world);
  assert.ok(sent.some((body) => body.do === "arm" && body.provider === "discord"));
  assert.deepEqual(sent.at(-1), { do: "hold", rule: null });
  assert.deepEqual(
    world.log.find(([kind]) => kind === "k6"),
    ["k6", "fault", false],
  );
});

test("fault: the arming goes on, 429 then 503, when the simulators' retained request list is full", async () => {
  const world = worldOf();
  await faultPhase(runOf({ leadSeconds: 0, faultSeconds: 3, tailSeconds: 7 }), world);
  const arms = controlled(world).filter((body) => body.do === "arm" && body.provider === "discord");
  assert.ok(arms.length >= 2, "a full retained list does not stop the re-arming");
  assert.deepEqual(
    arms.slice(0, 2).map((body) => body.fault.status),
    [429, 503],
  );
});

test("fault: the drain is sampled beside the load, from the release, and each sample is kept in the detail", async () => {
  const run = runOf(FAULT);
  const open = [
    [
      ["pending", "5", "0"],
      ["retry_wait", "11", "9"],
    ],
    [["pending", "1", "0"]],
    [],
  ];
  let k6Ended = false;
  const sampledBeforeK6Ended = [];
  const world = worldOf({
    k6: async () => {
      await new Promise((done) => setTimeout(done, 400));
      k6Ended = true;
      return { stages: [stage(40)], scenarios: { browsing: { stages: [stage(40)] } } };
    },
  });
  const rows = world.rows;
  world.rows = (sql) => {
    if (!sql.includes("GROUP BY state")) return rows(sql);
    sampledBeforeK6Ended.push(!k6Ended);
    return open.shift() ?? [];
  };
  await faultPhase(run, world);
  assert.equal(sampledBeforeK6Ended[0], true, "the first sample is taken while k6 still runs");
  const detail = run.written.find(([file]) => file === "fault.json")[1];
  assert.deepEqual(
    detail.drainSamples.map((one) => one.open),
    [{ pending: 5, retry_wait: 2 }, { pending: 1 }, {}],
  );
  assert.ok(detail.drainSamples.every((one) => Number.isInteger(one.seconds)));
  assert.equal(detail.drain.pass, true);
});

test("fault: the open operations and the provider pauses are kept at the release and at the end, bounded and without ids", async () => {
  const run = runOf(FAULT);
  const world = worldOf();
  const others = world.rows;
  const snapshotAnswers = [
    [
      "o.attempt_count",
      [
        ["retry_wait", "2", "299", "429 rate_limited"],
        ["pending", "0", "", ""],
      ],
    ],
    ["FROM app.rate_buckets WHERE paused_until", [["provider_send", "2", "rate_limited"]]],
  ];
  world.rows = (sql) => {
    const own = snapshotAnswers.find(([part]) => sql.includes(part));
    if (!own) return others(sql);
    world.asked.push(sql);
    return own[1];
  };
  await faultPhase(run, world);
  const { openOperations } = run.written.find(([file]) => file === "fault.json")[1];
  assert.equal(openOperations.length, 2, "one snapshot at the release and one at the end");
  assert.deepEqual(openOperations[0].operations, [
    { state: "retry_wait", attempts: 2, nextAttemptInSeconds: 299, lastCommit: "429 rate_limited" },
    { state: "pending", attempts: 0, nextAttemptInSeconds: null, lastCommit: null },
  ]);
  assert.deepEqual(openOperations[0].pauses, [
    { scope: "provider_send", endsInSeconds: 2, reason: "rate_limited" },
  ]);
  const asked = world.asked.filter(
    (sql) => sql.includes("o.attempt_count") || sql.includes("paused_until >"),
  );
  for (const sql of asked) {
    assert.match(sql, /LIMIT 300/);
    assert.doesNotMatch(sql, /external_id|permalink|payload|response_excerpt|request_fingerprint|\bkey\b/);
  }
});

test("fault: the lateness is asked only for the operations due since the phase began", async () => {
  const world = worldOf();
  const before = Date.now();
  await faultPhase(runOf(FAULT), world);
  const asked = world.asked.filter((sql) => sql.includes("percentile_cont"));
  assert.equal(asked.length, 2);
  for (const sql of asked) {
    const since = Number(/o\.due_at >= to_timestamp\(([\d.]+)\)/.exec(sql)?.[1]) * 1000;
    assert.ok(since >= before - 1 && since <= Date.now(), "the bound is the phase's start");
  }
});

test("fault: no workspace on the second network asks the database about none and is a missed finding", async () => {
  const world = worldOf({ world: { otherTargets: [] } });
  const run = runOf(FAULT);
  await faultPhase(run, world);
  const other = run.rows.find((one) => one.name === "fault other network publish p95");
  assert.deepEqual([other.value, other.pass, other.finding], [null, false, true]);
  assert.equal(
    world.asked.some((sql) => sql.includes("IN ()")),
    false,
  );
});

test("fault: a failed k6 run keeps the drain samples taken beside it, with the drain judged on them and a failed row", async () => {
  const run = runOf(FAULT);
  await assert.rejects(faultPhase(run, worldOf(k6FailsIn("fault"))), /k6 ended with 1/);
  const detail = run.written.find(([file]) => file === "fault.json")[1];
  assert.equal(detail.failed, "k6 ended with 1");
  assert.ok(detail.drainSamples.length >= 1, "the drain was sampled beside the failed run");
  assert.deepEqual(names(run), ["fault queue drained after release", "fault failed"]);
});

test("fault: a failed k6 run still releases the hold, after the loops have ended", async () => {
  const world = worldOf(k6FailsIn("fault"));
  await assert.rejects(faultPhase(runOf(FAULT), world), /k6 ended with 1/);
  assert.deepEqual(controlled(world).at(-1), { do: "hold", rule: null });
});

// A commit that starts between the verdict's two reads, whichever comes first: its attempt is in the ledger before the
// simulators count it.
function commitInBetween(effects) {
  const attempts = [...COMMITS];
  let started = false;
  const startAfterFirstRead = () => {
    if (started) return;
    started = true;
    attempts.push(["op-3", "1", "commit", "possible"]);
    effects += 1;
  };
  const world = worldOf();
  const rows = world.rows;
  world.rows = (sql) => {
    if (!sql.startsWith("SELECT operation_id")) return rows(sql);
    const read = [...attempts];
    startAfterFirstRead();
    return read;
  };
  world.seen = async () => {
    const read = { discord: { effects } };
    startAfterFirstRead();
    return read;
  };
  return world;
}

const BETWEEN = [
  { why: "is not taken for a second send", effects: 2, pass: true },
  { why: "does not hide a real second send", effects: 3, pass: false },
];

for (const row of BETWEEN) {
  test(`a commit starting between the verdict's two reads ${row.why}`, async () => {
    const [twice] = await ledgerVerdicts(commitInBetween(row.effects), "x", false);
    assert.equal(twice.pass, row.pass);
  });
}

test("a real second send is not passed while commits keep starting during the reads", async () => {
  const attempts = [...COMMITS];
  const world = worldOf();
  const rows = world.rows;
  world.rows = (sql) => (sql.startsWith("SELECT operation_id") ? [...attempts] : rows(sql));
  world.seen = async () => {
    const effects = attempts.length + 1;
    attempts.push([`op-${effects + 1}`, "1", "commit", "possible"]);
    return { discord: { effects } };
  };
  const [twice] = await ledgerVerdicts(world, "x", false);
  assert.equal(twice.pass, false);
});

test("more effects than operations names both, network by network", async () => {
  const world = worldOf({
    answers: {
      "FROM app.operation_attempts WHERE step = 'commit'": [
        ["op-1", "1", "commit", "confirmed", "discord"],
        ["op-2", "1", "commit", "confirmed", "telegram"],
      ],
    },
    world: { seen: async () => ({ discord: { effects: 2 }, telegram: { effects: 1 } }) },
  });
  const [twice] = await ledgerVerdicts(world, "x", false);
  assert.deepEqual(twice.failures, [
    "3 simulator effects for 2 operations that may have taken effect",
    "discord: 2 effects for 1 operations; telegram: 1 effects for 1 operations",
  ]);
});

const THREE_AGREE = {
  "state = 'published'": [["3"]],
  "FROM app.operation_attempts WHERE step = 'commit'": [...COMMITS, ["op-3", "1", "commit", "confirmed"]],
};

for (const [name, phase, scale, k6] of [
  ["burst", burstPhase, { burst: 3 }],
  ["recovery", recoveryPhase, RECOVERY, () => MIXED],
  ["fault", faultPhase, FAULT],
]) {
  test(`${name}: a text a simulator stored twice breaks the guarantee`, async () => {
    const world = worldOf({
      k6,
      answers: THREE_AGREE,
      world: { seen: async () => ({ discord: seenOf("a", "b", "b") }) },
    });
    await assert.rejects(phase(runOf(scale), world), new RegExp(`${name} never twice`));
  });
}

test("recovery: every k6 run tags its texts apart from the others'", async () => {
  const world = worldOf({ world: { recoveryRate: 40 }, k6: k6By({ 10: 100 }) });
  await recoveryPhase(runOf(RECOVERY), world);
  const tags = world.k6Calls.map((one) => one.textTag);
  assert.ok(tags.length > 2 && tags.every(Boolean));
  assert.equal(new Set(tags).size, tags.length);
});

test("fault: no two posts it makes have the same text, on either network", async () => {
  const texts = [];
  const world = worldOf({
    world: {
      call: async (_method, _path, body) => {
        if (body.draft) texts.push(body.draft.variants[0].text);
        return { json: { data: { id: "post-1" } } };
      },
    },
  });
  await faultPhase(runOf(FAULT), world);
  assert.ok(texts.length >= 2);
  assert.equal(new Set(texts).size, texts.length);
});

test("the ledger's attempts are grouped by operation: two that may have taken effect on one fail nothing-twice", async () => {
  const world = worldOf({
    answers: {
      "FROM app.operation_attempts WHERE step = 'commit'": [
        ["op-1", "1", "commit", "possible"],
        ["op-1", "2", "commit", "confirmed"],
      ],
    },
  });
  await assert.rejects(
    faultPhase(runOf(FAULT), world),
    /fault broke a guarantee: fault never twice, never resent/,
  );
});
