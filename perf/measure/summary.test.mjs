import { strict as assert } from "node:assert";
import { test } from "node:test";
import { buildSummary, compare, firstSaturated, judgeK6 } from "./summary.mjs";

test("a row that was not run reads 'not run' with its reason, never pass or miss", () => {
  const built = buildSummary({
    rows: [
      { name: "api sign-in", value: 120, limit: 250, unit: "ms", pass: true },
      { name: "k6 sync breakpoint", value: null, notRun: "no sync route exists yet" },
    ],
    phases: [],
  });
  assert.deepEqual(
    built.rows.map((one) => [one.name, one.verdict]),
    [
      ["api sign-in", "pass"],
      ["k6 sync breakpoint", "not run"],
    ],
  );
  assert.deepEqual(built.notRun, [{ name: "k6 sync breakpoint", reason: "no sync route exists yet" }]);
});

test("a run that shared cores between the load generator and the app says it is constrained and why", () => {
  const reason = "k6 shares the app's cores";
  assert.deepEqual(buildSummary({ rows: [], phases: [], constrained: reason }).constrained, {
    value: true,
    reason,
  });
  assert.deepEqual(buildSummary({ rows: [], phases: [] }).constrained, { value: false, reason: null });
});

test("a finding row that missed reads 'finding', never 'miss', and one that held reads 'pass'", () => {
  const built = buildSummary({
    rows: [
      { name: "burst lateness p95", value: 9000, limit: 7200, unit: "s", pass: false, finding: true },
      { name: "fault API p95", value: 100, limit: 300, unit: "ms", pass: true, finding: true },
      { name: "burst missed", value: 1, limit: 1, unit: "posts", pass: false },
    ],
    phases: [],
  });
  assert.deepEqual(
    built.rows.map((one) => one.verdict),
    ["finding", "pass", "miss"],
  );
});

test("a figure that is measured and not judged reads 'measured', or 'not run' with its reason when it has no value", () => {
  const built = buildSummary({
    rows: [
      { name: "write burst request p95", value: 40, unit: "ms", info: true },
      { name: "write burst without NOTIFY", value: null, info: true, notRun: "needs two triggers off" },
    ],
    phases: [],
  });
  assert.deepEqual(
    built.rows.map((one) => one.verdict),
    ["measured", "not run"],
  );
});

test("the database audit goes into the summary as it was taken, and a run with none says it was not measured", () => {
  const audit = { policies: { value: [] }, indexes: { notMeasured: "the connection was lost" } };
  assert.deepEqual(buildSummary({ rows: [], phases: [], audit }).audit, audit);
  assert.match(buildSummary({ rows: [], phases: [] }).audit.notMeasured, /^not measured: /);
});

test("a mixed breakpoint measured while k6 shared the app's cores reads as a floor, not a ceiling", () => {
  const rows = [
    { name: "k6 mixed breakpoint", value: 40, pass: true, floorIfConstrained: true },
    { name: "k6 browsing breakpoint", value: 80, pass: true },
  ];
  const constrained = buildSummary({ rows, phases: [], constrained: "k6 shares the app's cores" }).rows;
  assert.match(constrained[0].floor, /floor, not the product's ceiling/);
  assert.equal(constrained[1].floor, undefined);
  assert.equal(buildSummary({ rows, phases: [] }).rows[0].floor, undefined);
});

test("a mixed run that did not run reads 'not run' with its reason", () => {
  const built = buildSummary({
    rows: [{ name: "k6 mixed breakpoint", value: null, notRun: "the phase deadline passed first" }],
    phases: [],
  });
  assert.deepEqual(built.notRun, [
    { name: "k6 mixed breakpoint", reason: "the phase deadline passed first" },
  ]);
});

const SHARES = { database: 200, app: 200 };
test("the bottleneck is the first container to reach 90 percent of its share, and none when no one did", () => {
  const samples = [
    { second: 5, name: "database", cpuPercent: 120 },
    { second: 5, name: "app", cpuPercent: 150 },
    { second: 10, name: "app", cpuPercent: 185 },
    { second: 10, name: "database", cpuPercent: 190 },
  ];
  assert.deepEqual(firstSaturated(samples, SHARES), { name: "app", second: 10 });
  assert.equal(firstSaturated(samples.slice(0, 2), SHARES), null);
  assert.equal(firstSaturated([{ second: 5, name: "app", cpuPercent: 179 }], SHARES), null);
});

// The shape is the `data` object k6 hands to handleSummary: `metrics.<name>.values.<aggregation>`.
const k6 = (p95, rate) => ({
  metrics: {
    http_req_duration: { type: "trend", values: { "p(95)": p95 } },
    http_req_failed: { type: "rate", values: { rate } },
  },
});
const LIMITS = { p95Ms: 300, errorRate: 0.01 };
const verdicts = (data) => Object.fromEntries(judgeK6(data, LIMITS).map((row) => [row.name, row.pass]));

const judged = [
  ["p95 and error rate inside their limits pass", k6(250, 0.002), { p95: true, errors: true }],
  ["a p95 over its limit is a miss", k6(310, 0.002), { p95: false, errors: true }],
  ["a p95 exactly at the limit is a miss, the limit is strict", k6(300, 0.002), { p95: false, errors: true }],
  ["an error rate of 1.2 percent is a miss", k6(250, 0.012), { p95: true, errors: false }],
  [
    "an error rate of exactly 1 percent is a miss, the limit is strict",
    k6(250, 0.01),
    { p95: true, errors: false },
  ],
];

for (const [name, data, expected] of judged) {
  test(name, () => {
    const got = verdicts(data);
    assert.equal(got["http_req_duration p95"], expected.p95);
    assert.equal(got["http_req_failed rate"], expected.errors);
  });
}

test("a metric the run did not report is a miss with no value, never a pass", () => {
  const rows = judgeK6({ metrics: {} }, LIMITS);
  assert.ok(rows.length > 0);
  for (const row of rows) {
    assert.equal(row.pass, false, row.name);
    assert.equal(row.value, null, row.name);
  }
});

const rows = (...pairs) => ({ rows: pairs.map(([name, value]) => ({ name, value })) });

test("no previous summary reads first run", () => {
  assert.deepEqual(compare(rows(["api p95", 300]), null), { firstRun: true, deltas: [] });
});

const deltas = [
  ["a slower previous run gives a negative delta", 400, -100],
  ["a faster previous run gives a positive delta", 200, 100],
  ["an equal previous run gives zero", 300, 0],
];

for (const [name, before, expected] of deltas) {
  test(name, () => {
    const answer = compare(rows(["api p95", 300]), rows(["api p95", before]));
    assert.equal(answer.firstRun, false);
    assert.deepEqual(answer.deltas, [{ name: "api p95", delta: expected }]);
  });
}

test("a row the previous summary did not have has a null delta", () => {
  const answer = compare(rows(["api p95", 300], ["new row", 5]), rows(["api p95", 400]));
  assert.deepEqual(
    answer.deltas.find((one) => one.name === "new row"),
    { name: "new row", delta: null },
  );
});
