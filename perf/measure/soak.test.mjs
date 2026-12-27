import { strict as assert } from "node:assert";
import { test } from "node:test";
import { windowsOf } from "./guarantees.mjs";
import {
  chooseSoakRate,
  DEAD_TUPLES_SQL,
  growthRows,
  largestMemory,
  memorySlope,
  parseMemoryBytes,
  soakPhase,
  soakRateOf,
  soakRows,
} from "./soak.mjs";

const NOTE = "no calibration rate held the limits down to 0.5 a second";

test("soak rows carry the note they are given on every row, and none when they are given none", () => {
  const rows = soakRows({ windows: [window(0, 100, 0)], samples: [], windowSeconds: 10, note: NOTE });
  assert.ok(rows.every((one) => one.note === NOTE));
  const plain = soakRows({ windows: [window(0, 100, 0)], samples: [], windowSeconds: 10 });
  assert.ok(plain.every((one) => one.note === undefined));
});

test("soak rate: a calibration that held nothing down to the floor says so, and one that held does not", async () => {
  const slow = { requests: 50, p95: 400, failureRate: 0 };
  const quick = { ...slow, p95: 40 };
  const worldFor = (stage) => ({
    recoveryRate: 40,
    stopK6: () => undefined,
    k6Invoke: async () => ({ scenarios: { browsing: { stages: [stage, stage, stage] } } }),
    write: () => undefined,
  });
  for (const [stage, held] of [
    [slow, false],
    [quick, true],
  ]) {
    const world = worldFor(stage);
    await chooseSoakRate({ write: () => undefined }, world);
    assert.equal(world.soak.held, held);
  }
});

test("soak phase: no calibrated rate is a clear error, before anything is started or written", async () => {
  const written = [];
  const run = {
    scale: { soak: { stageSeconds: 10, stages: 1 } },
    rows: [],
    write: (...one) => written.push(one),
  };
  await assert.rejects(soakPhase(run, {}), /no soak rate: the rate phase did not complete/);
  assert.deepEqual(written, []);
});

test("soak phase: a k6 run that throws still writes the file with the sampler's series and leaves a failed row", async () => {
  const written = [];
  const stopped = [];
  const run = {
    scale: { soak: { stageSeconds: 10, stages: 1 } },
    rows: [],
    write: (name, body) => written.push([name, body]),
  };
  const world = {
    soak: { rate: 10, source: "input" },
    app: "app-1",
    worker: "worker-1",
    database: "database-1",
    watch: { query: async () => Promise.reject(new Error("no database in this test")) },
    stopK6: (scenario) => stopped.push(scenario),
    k6Invoke: async () => Promise.reject(new Error("k6 ended with 1")),
  };
  await assert.rejects(soakPhase(run, world), /k6 ended with 1/);
  const file = written.find(([name]) => name === "soak.json")[1];
  assert.equal(file.failed, "k6 ended with 1");
  assert.ok(Array.isArray(file.series) && file.series.length >= 1, "the sampler's first sample is kept");
  assert.deepEqual(stopped, ["soak"]);
  assert.deepEqual(
    run.rows.map((one) => [one.name, one.pass]),
    [["soak failed", false]],
  );
});

const MIB = 2 ** 20;
const GIB = 2 ** 30;

// Windows as `windowsOf` makes them from a k6 result: one stage per window.
const window = (start, p95, errorRate) => ({ start, p95, errorRate });
const byName = (rows, name) => rows.find((one) => one.name === name);
const sample = (app, worker, database = 0) => ({ memory: { app, worker, database } });

test("windowsOf starts each window where its stage starts, for any stage length", () => {
  const stage = { requests: 10, p95: 100, failureRate: 0 };
  const result = { scenarios: { browsing: { stages: [stage, stage, stage] } } };
  assert.deepEqual(
    windowsOf(result).map((one) => one.start),
    [0, 10, 20],
  );
  assert.deepEqual(
    windowsOf(result, 300).map((one) => one.start),
    [0, 300, 600],
  );
});

const WINDOW_JUDGES = [
  {
    why: "a flat series under both limits passes",
    windows: [window(0, 120, 0), window(300, 130, 0), window(600, 125, 0.002)],
    p95: true,
    errors: true,
  },
  {
    why: "one window over 300 ms breaks the p95 row though the others are fine",
    windows: [window(0, 120, 0), window(300, 340, 0), window(600, 125, 0)],
    p95: false,
    errors: true,
  },
  {
    why: "one window with 1 percent errors breaks the error row",
    windows: [window(0, 120, 0), window(300, 130, 0.01), window(600, 125, 0)],
    p95: true,
    errors: false,
  },
  {
    why: "a window nobody answered in is a miss, not a pass",
    windows: [window(0, 120, 0), window(300, null, null)],
    p95: false,
    errors: false,
  },
];

for (const row of WINDOW_JUDGES) {
  test(`soak window judges: ${row.why}`, () => {
    const rows = soakRows({ windows: row.windows, samples: [sample(MIB, MIB)], windowSeconds: 300 });
    assert.equal(byName(rows, "soak API p95 (300 s windows)").pass, row.p95);
    assert.equal(byName(rows, "soak API errors (300 s windows)").pass, row.errors);
  });
}

test("soak memory is judged on the largest app + worker sum, which an average would hide", () => {
  const windows = [window(0, 100, 0)];
  const spike = [sample(300 * MIB, 200 * MIB), sample(700 * MIB, 400 * MIB), sample(300 * MIB, 200 * MIB)];
  const average = spike.reduce((sum, one) => sum + one.memory.app + one.memory.worker, 0) / spike.length;
  assert.ok(average < GIB, "the average of the spike stays under 1 GiB");
  const row = byName(
    soakRows({ windows, samples: spike, windowSeconds: 300 }),
    "soak app + worker memory, largest sum",
  );
  assert.equal(row.value, 1100);
  assert.equal(row.pass, false);
  const flat = soakRows({ windows, samples: [sample(400 * MIB, 300 * MIB)], windowSeconds: 300 });
  assert.equal(byName(flat, "soak app + worker memory, largest sum").pass, true);
});

test("a sample with no worker reading is not a sum, and no sum at all is a miss", () => {
  const partial = [{ memory: { app: 500 * MIB, worker: null, database: 100 * MIB } }];
  assert.equal(largestMemory(partial), null);
  const rows = soakRows({ windows: [window(0, 100, 0)], samples: partial, windowSeconds: 300 });
  assert.deepEqual(
    [
      byName(rows, "soak app + worker memory, largest sum").value,
      byName(rows, "soak app + worker memory, largest sum").pass,
    ],
    [null, false],
  );
});

const HELD_FULL = { machine: { scale: "full" }, breakpoints: { mixed: { heldRate: 40 } } };

const SOAK_RATES = [
  {
    why: "the input wins over a summary",
    given: { input: "12", summary: HELD_FULL },
    want: { rate: 12, source: "input" },
  },
  {
    why: "an empty input (the workflow's unset value) is no input",
    given: { input: "", summary: HELD_FULL },
    want: { rate: 20, source: "summary" },
  },
  {
    why: "half the held mixed rate of a full summary, in hundredths",
    given: { summary: { ...HELD_FULL, breakpoints: { mixed: { heldRate: 5 } } } },
    want: { rate: 2.5, source: "summary" },
  },
  {
    why: "a smoke summary is never used",
    given: { summary: { ...HELD_FULL, machine: { scale: "smoke" } } },
    want: null,
  },
  { why: "no summary leaves the calibration to answer", given: { summary: null }, want: null },
  {
    why: "a full summary whose mixed run held nothing is not a rate",
    given: { summary: { ...HELD_FULL, breakpoints: { mixed: { heldRate: null } } } },
    want: null,
  },
  { why: "an input is taken as it is", given: { input: "1" }, want: { rate: 1, source: "input" } },
  {
    why: "half of a held 1 a second is half of one",
    given: { summary: { ...HELD_FULL, breakpoints: { mixed: { heldRate: 1 } } } },
    want: { rate: 0.5, source: "summary" },
  },
];

for (const row of SOAK_RATES) {
  test(`soak rate: ${row.why}`, () => {
    assert.deepEqual(soakRateOf(row.given), row.want);
  });
}

test("soak rate: an input that is not a whole number above zero is refused", () => {
  for (const input of ["0", "2.5", "fast"]) assert.throws(() => soakRateOf({ input }), /SOAK_RATE/);
});

const MEMORY = [
  ["5.629MiB / 1.952GiB", 5.629 * MIB],
  ["1.5GiB / 1.952GiB", 1.5 * GIB],
  ["196KiB / 1.952GiB", 196 * 1024],
  ["0B / 0B", 0],
  ["512B / 1GiB", 512],
  ["38.21 MiB / 1.5 GiB", 38.21 * MIB],
];

for (const [text, bytes] of MEMORY) {
  test(`memory parse: "${text}"`, () => {
    assert.equal(Math.round(parseMemoryBytes(text)), Math.round(bytes));
  });
}

test("memory parse: a text that is not a docker stats MemUsage is refused, not read as zero", () => {
  assert.throws(() => parseMemoryBytes("--"), /MemUsage/);
});

// Twenty minutes of soak: two samples in its first ten minutes, two in its last ten. The tables' live rows let
// autovacuum wait for 200 dead ones.
const grown = (dead, claims) =>
  [0, 570, 630, 1200].map((second, at) => ({
    second,
    deadTuples: dead[at],
    deadLimit: 200,
    claims: claims[at],
  }));
const claimed = (calls, totalMs) => ({ calls, totalMs });
const STEADY_CLAIMS = [claimed(0, 0), claimed(100, 200), claimed(200, 400), claimed(300, 600)];

const GROWTH = [
  { why: "a steady soak passes", dead: [100, 100, 120, 120], claims: STEADY_CLAIMS, pass: [true, true] },
  {
    why: "exactly autovacuum's trigger is allowed, though it tripled since the start",
    dead: [60, 60, 200, 200],
    claims: STEADY_CLAIMS,
    pass: [true, true],
  },
  {
    why: "dead rows that pile up are a miss",
    dead: [100, 100, 300, 300],
    claims: STEADY_CLAIMS,
    pass: [false, true],
  },
  {
    why: "claims three times as slow are a miss",
    dead: [100, 100, 100, 100],
    claims: [claimed(0, 0), claimed(100, 200), claimed(200, 400), claimed(300, 1000)],
    pass: [true, false],
  },
  {
    why: "statistics reset in the last ten minutes give no claim time",
    dead: [100, 100, 100, 100],
    claims: [claimed(0, 0), claimed(100, 200), claimed(200, 400), claimed(10, 20)],
    pass: [true, false],
  },
];

for (const one of GROWTH) {
  test(`soak growth: ${one.why}`, () => {
    const rows = growthRows({ samples: grown(one.dead, one.claims), seconds: 1200 });
    assert.deepEqual(
      rows.map((row) => row.pass),
      one.pass,
    );
    // Dead rows break no guarantee, as autovacuum works in growing steps; the claim time is judged.
    assert.deepEqual(
      rows.map((row) => row.finding === true),
      [true, false],
    );
  });
}

test("soak growth: the dead rows' limit is autovacuum's trigger over the last ten minutes", () => {
  const samples = grown([1, 1, 1, 1], STEADY_CLAIMS).map((one, at) => ({ ...one, deadLimit: at * 100 }));
  const [dead] = growthRows({ samples, seconds: 1200 });
  assert.equal(dead.limit, 250);
});

test("the dead rows and the rows autovacuum waits for are read in one statement", () => {
  assert.match(DEAD_TUPLES_SQL, /sum\(n_dead_tup\)/);
  assert.match(DEAD_TUPLES_SQL, /sum\(50 \+ 0\.2 \* n_live_tup\)/);
});

test("soak growth: a long soak with no sample in its last ten minutes is a miss", () => {
  const rows = growthRows({ samples: grown([1, 1, 1, 1], STEADY_CLAIMS).slice(0, 2), seconds: 1200 });
  assert.deepEqual(
    rows.map((row) => [row.value, row.pass]),
    [
      [null, false],
      [null, false],
    ],
  );
});

test("soak growth: a soak too short for two spans of ten minutes is not run", () => {
  const rows = growthRows({ samples: grown([1, 1, 9, 9], STEADY_CLAIMS), seconds: 180 });
  assert.deepEqual(
    rows.map((row) => [Boolean(row.notRun), row.value]),
    [
      [true, null],
      [true, null],
    ],
  );
});

test("soak memory slope is the fitted growth of app and worker in MiB an hour, and null for one reading", () => {
  const rising = [0, 60, 120].map((second, at) => ({ second, ...sample((100 + at) * MIB, 50 * MIB) }));
  assert.equal(memorySlope(rising), 60);
  assert.equal(memorySlope(rising.slice(0, 1)), null);
});
