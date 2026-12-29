import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { apiRows } from "./api.mjs";
import { approvalRows } from "./approval-verdict.mjs";
import { baselineRow, drainRow } from "./guarantees.mjs";
import { mixedRows } from "./k6.mjs";
import { neighbourRows } from "./neighbour.mjs";
import { conduct, createRun, exitCode, outOfTime, phase, report } from "./phases.mjs";
import { growthRows, soakRows } from "./soak.mjs";
import { streamRows } from "./streams.mjs";
import { brokenRows, buildSummary, judgeK6, slowRows } from "./summary.mjs";
import { judgeWeb } from "./web.mjs";

const speed = (value) => ({ name: "s", value, limit: 1, unit: "ms", pass: false, kind: "speed" });

test("a missed speed reads 'slow'; one never measured, and a row of no kind, read 'miss'", () => {
  const rows = [speed(9), speed(null), speed(Number.NaN), { ...speed(9), kind: undefined }];
  assert.deepEqual(
    buildSummary({ rows, phases: [] }).rows.map((one) => one.verdict),
    ["slow", "miss", "miss", "miss"],
  );
  assert.deepEqual(slowRows(rows), [rows[0]]);
  assert.deepEqual(brokenRows(rows), rows.slice(1));
});

const namesOf = (rows) => rows.filter((one) => one.kind === "speed").map((one) => one.name);

test("each suite marks its time bounds as speeds and nothing else", () => {
  assert.deepEqual(namesOf(judgeK6({ metrics: {} })), ["http_req_duration p95"]);
  assert.deepEqual(
    namesOf(soakRows({ windows: [{ start: 0, p95: 100, errorRate: 0 }], samples: [], windowSeconds: 10 })),
    ["soak API p95 (10 s windows)"],
  );
  assert.deepEqual(namesOf(growthRows({ samples: [], seconds: 1200 })), [
    "soak claim statement mean time, last 10 min against twice the first",
  ]);
  assert.deepEqual(namesOf(neighbourRows({ alone: [], beside: [], windowSeconds: 300 })), [
    "neighbour small workspaces p95 alone (300 s windows)",
    "neighbour small workspaces p95 beside the large one (300 s windows)",
  ]);
  assert.deepEqual(
    namesOf(judgeWeb({})).sort(),
    ["inp", "lcp"],
    "the layout shift is no time, so it stays a guarantee",
  );
  assert.deepEqual(
    namesOf(mixedRows({ heldRate: 1, failedScenarios: [], perScenario: [{ name: "browsing", p95: 9 }] })),
    ["k6 mixed browsing p95"],
  );
  assert.deepEqual(namesOf(apiRows([{ route: "r", p95: 9, limitMs: 1, pass: false }], "")), ["api r"]);
});

test("a stream step that lost events is no speed, however late the rest were", () => {
  const step = (misses) => ({ asked: 10, opened: 10, lag: { p95: 9000 }, misses });
  const lag = (misses) =>
    streamRows({ steps: [step(misses)], overflow: { status: 429 } }).find((one) => one.name.includes("lag"));
  assert.equal(brokenRows([lag(0)]).length, 0);
  assert.equal(brokenRows([lag(2)]).length, 1);
});

const BOUNDS = { readMs: 300, claimSeconds: 120, due: 50 };
const answered = {
  reads: { list: { p95: 100 }, shell: { p95: 100 }, request: { p95: 100 } },
  claim: { due: 50, published: 50, maxDelaySeconds: 5 },
};

test("the approval measurement: a slow read or a late post is a speed; no answer or a post not sent is broken", () => {
  for (const [label, change, broken, slow] of [
    ["all well", {}, 0, 0],
    ["a slow read", { reads: { ...answered.reads, list: { p95: 900 } } }, 0, 1],
    ["a read with no answer", { reads: { ...answered.reads, list: null } }, 1, 0],
    ["late claims", { claim: { due: 50, published: 50, maxDelaySeconds: 500 } }, 0, 1],
    ["a post not sent", { claim: { due: 50, published: 49, maxDelaySeconds: 5 } }, 1, 0],
  ]) {
    const rows = approvalRows({ ...answered, ...change }, BOUNDS);
    assert.deepEqual([brokenRows(rows).length, slowRows(rows).length], [broken, slow], label);
  }
});

const broken = {
  name: "soak app + worker memory, largest sum",
  value: 2000,
  limit: 1024,
  unit: "MiB",
  pass: false,
};

function reported(run) {
  const folder = mkdtempSync(join(tmpdir(), "verdicts-"));
  try {
    const said = [];
    const summary = join(folder, "summary.md");
    report(run, { GITHUB_STEP_SUMMARY: summary }, (line) => said.push(line));
    return { output: said.join("\n"), summary: readFileSync(summary, "utf8") };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

const done = { name: "soak", status: "complete" };
const runOf = (over) => ({
  rows: [],
  phases: [done],
  failed: null,
  planting: { rows: 0, seconds: 0 },
  ...over,
});

test("a run prints its two verdicts and the machine's own speed, in the log and the job summary", () => {
  const { output, summary } = reported(runOf({ rows: [speed(9)] }));
  for (const text of [output, summary]) {
    assert.match(text, /guarantees: held/);
    assert.match(text, /speeds: slow: s 9 ms \(bar 1\)/);
    assert.match(text, /machine: planting not measured/);
  }
  assert.doesNotMatch(output, /::warning::/);
  const planted = reported(runOf({ planting: { rows: 1000, seconds: 12 } })).output;
  assert.match(planted, /speeds: none slow/);
  assert.match(planted, /machine: planted 1000 rows in 12 s/);
});

test("a broken guarantee in a run that stays green gives a warning line; a red run needs none", () => {
  const green = reported(runOf({ rows: [broken] }));
  assert.match(green.output, /::warning::broken guarantee: soak app \+ worker memory, largest sum/);
  assert.match(green.summary, /guarantees: broken: soak app \+ worker memory, largest sum/);
  const red = reported(runOf({ rows: [broken], phases: [{ name: "soak", status: "failed" }] }));
  assert.doesNotMatch(red.output, /::warning::/);
});

test("a run that failed reads 'not judged' with why, never 'held'", () => {
  const { output } = reported(runOf({ failed: "the stack did not start" }));
  assert.match(output, /guarantees: not judged: the stack did not start/);
  assert.doesNotMatch(output, /held/);
});

test("a run ended by its watchdog is flushed and prints its verdicts too", () => {
  const said = [];
  let flushed = null;
  const run = runOf({ rows: [speed(9)] });
  run.flush = () => (flushed = run.failed);
  outOfTime(run, {}, (line) => said.push(line));
  assert.equal(flushed, "the run did not end within its limit");
  assert.match(said.join("\n"), /guarantees: not judged: the run did not end within its limit/);
  assert.match(said.join("\n"), /speeds: slow: s 9 ms/);
});

test("a missed finding of the queue's drain or the baseline warns and stands in the summary, and turns nothing red", () => {
  const rows = [
    drainRow({ samples: [{ seconds: 0, open: { pending: 1 } }] }),
    baselineRow({ scenarios: {} }, 0),
    { name: "fault API p95", value: 900, limit: 500, unit: "ms", pass: false, finding: true },
  ];
  const run = runOf({ rows });
  const { output, summary } = reported(run);
  for (const name of ["fault queue drained after release", "recovery baseline held before the kill"]) {
    assert.match(output, new RegExp(`::warning::missed finding: ${name}`));
    assert.match(summary, new RegExp(`findings missed: .*${name}`));
  }
  assert.doesNotMatch(output, /fault API p95/, "a time finding is only kept");
  assert.equal(exitCode(run), 0);
  assert.deepEqual(brokenRows(rows), []);
});

test("the runner counts the planting on the run, keeps the approval rows and prints the verdicts", async () => {
  const folder = mkdtempSync(join(tmpdir(), "conduct-"));
  try {
    const run = createRun({
      scale: {},
      out: folder,
      disk: ".",
      freeGiB: () => 100,
      build: () => ({}),
    });
    const said = [];
    await conduct(run, {
      stack: async (world) => {
        await phase(run, "setup", 1, () => {
          world.planting.rows += 5;
          world.planting.seconds += 2;
        });
      },
      approval: { minutes: 1, measure: () => ({ rows: [speed(9)] }) },
      env: {},
      log: (line) => said.push(line),
    });
    assert.match(said.join("\n"), /machine: planted 5 rows in 2 s/);
    assert.match(said.join("\n"), /speeds: slow: s 9 ms/);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("a skipped or incomplete phase reads 'not judged', never 'held'", () => {
  for (const status of ["skipped", "incomplete"]) {
    const { output } = reported(runOf({ phases: [done, { name: "profile", status }] }));
    assert.match(output, new RegExp(`guarantees: not judged: profile \\(${status}\\)`));
    assert.doesNotMatch(output, /held/);
  }
});
