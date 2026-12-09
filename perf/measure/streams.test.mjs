import { strict as assert } from "node:assert";
import { test } from "node:test";
import { PER_USER_STREAMS, planStreams, spreadUsers, streamRows, streamsPhase } from "./streams.mjs";

test("streams phase: a step that throws still writes what was measured and leaves a failed row for the rest", async () => {
  const written = [];
  const run = { rows: [], write: (name, body) => written.push([name, body]) };
  // No person can sign in, so the first step throws before any stream opens.
  const world = { streamWorld: { workspaces: [], emails: [], targets: new Map() }, app: "app-1" };
  await assert.rejects(
    streamsPhase(run, world, { origin: "https://app.test", steps: [100], notRunReason: null }),
  );
  const file = written.find(([name]) => name === "streams.json")[1];
  assert.equal(typeof file.failed, "string");
  assert.deepEqual(
    run.rows.map((one) => [one.name, one.pass, typeof one.notRun]),
    [
      ["streams 1,001st refused", undefined, "string"],
      ["streams failed", false, "undefined"],
    ],
  );
});

const PER_PERSON_PER_WORKSPACE = 5;
const PER_PERSON = 10;
const PER_PROCESS = 1000;

test("the users: 200 spread 20 over each of 10 workspaces and one more in the first, the 201st", () => {
  const users = spreadUsers();
  assert.equal(users.length, 201);
  const sizes = new Map();
  for (const one of users) sizes.set(one.workspace, (sizes.get(one.workspace) ?? 0) + 1);
  assert.equal(sizes.size, 10);
  assert.equal(sizes.get(0), 21);
  assert.deepEqual(
    [...sizes.entries()].filter(([workspace]) => workspace !== 0).map(([, count]) => count),
    Array(9).fill(20),
  );
});

for (const total of [100, 500, 1000]) {
  test(`the plan for ${total} open streams stays within the per-person and per-process caps, and reaches ${total}`, () => {
    const plan = planStreams(total);
    assert.equal(
      plan.reduce((sum, one) => sum + one.streams, 0),
      total,
    );
    assert.ok(plan.every((one) => one.streams <= PER_PERSON_PER_WORKSPACE && one.streams <= PER_PERSON));
    assert.equal(new Set(plan.map((one) => one.user)).size, plan.length, "a person is planned once");
    assert.ok(total <= PER_PROCESS);
    assert.equal(PER_USER_STREAMS, PER_PERSON_PER_WORKSPACE);
  });
}

test("the plan for 1,000 streams holds 200 people, and the 201st person is left for the stream past the process cap", () => {
  const plan = planStreams(1000);
  assert.equal(plan.length, 200);
  assert.ok(!plan.some((one) => one.user === 200));
});

const ROWS = [
  {
    why: "an event lag p95 of 2 s passes",
    steps: [{ asked: 100, opened: 100, lag: { p95: 2000 } }],
    name: "streams event lag p95, 100 open",
    expected: { value: 2000, pass: true },
  },
  {
    why: "an event lag p95 of 2.01 s misses",
    steps: [{ asked: 100, opened: 100, lag: { p95: 2010 } }],
    name: "streams event lag p95, 100 open",
    expected: { value: 2010, pass: false },
  },
  {
    why: "no event delivered at all is a miss with no value",
    steps: [{ asked: 500, opened: 500, lag: null }],
    name: "streams event lag p95, 500 open",
    expected: { value: null, pass: false },
  },
  {
    why: "an event that never arrived on an open stream is a miss even when the others were fast",
    steps: [{ asked: 100, opened: 100, lag: { p95: 10 }, misses: 3 }],
    name: "streams event lag p95, 100 open",
    expected: { value: 10, pass: false },
  },
  {
    why: "fewer streams opened than asked is a miss that carries the count",
    steps: [{ asked: 1000, opened: 998, lag: { p95: 10 } }],
    name: "streams opened, 1000 asked",
    expected: { value: 998, pass: false },
  },
  {
    why: "every stream opened is a pass",
    steps: [{ asked: 500, opened: 500, lag: { p95: 10 } }],
    name: "streams opened, 500 asked",
    expected: { value: 500, pass: true },
  },
];

for (const { why, steps, name, expected } of ROWS) {
  test(`streams judge: ${why}`, () => {
    const found = streamRows({ steps, overflow: { notRun: "not asked" } }).find((one) => one.name === name);
    assert.deepEqual({ value: found?.value, pass: found?.pass }, expected);
  });
}

test("streams judge: the 1,001st stream answering 429 passes its row and any other answer misses", () => {
  const rowOf = (status) =>
    streamRows({ steps: [], overflow: { status } }).find((one) => one.name === "streams 1,001st refused");
  assert.equal(rowOf(429).pass, true);
  assert.equal(rowOf(200).pass, false);
  assert.equal(rowOf(null).pass, false);
});

test("streams judge: a step that did not run is a not-run row with its reason, never a pass", () => {
  const rows = streamRows({
    steps: [{ asked: 500, notRun: "smoke runs 100 only" }],
    overflow: { notRun: "smoke runs 100 only" },
  });
  assert.deepEqual(
    rows.map((one) => [one.name, one.value, one.notRun]),
    [
      ["streams event lag p95, 500 open", null, "smoke runs 100 only"],
      ["streams 1,001st refused", null, "smoke runs 100 only"],
    ],
  );
});
