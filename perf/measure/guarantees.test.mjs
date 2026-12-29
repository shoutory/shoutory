import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { burstWork } from "../queue-load.mjs";
import {
  baselineRow,
  burstRows,
  drainRow,
  dueOpen,
  faultLandedRow,
  faultRows,
  faultStep,
  neverResentRow,
  neverTwiceRow,
  recoveredAfter,
  recoveryRows,
  resentAfterPossible,
  windowsOf,
  workerBackAfter,
} from "./guarantees.mjs";
import { SUITE_MINUTES, wholeGuaranteesMinutes } from "./phases.mjs";

const byName = (rows, name) => rows.find((one) => one.name === name);

const BURST = [
  {
    why: "lateness is reported as p50, p95 and max in seconds against the two-hour window",
    given: {
      lateness: { n: 100, p50: 1.2, p95: 9.5, max: 20 },
      scheduled: 100,
      published: 100,
      missed: 0,
      failed: 0,
    },
    want: {
      "burst lateness p95": [9.5, true],
      "burst lateness max": [20, true],
      "burst started": [100, true],
      "burst published": [100, true],
    },
  },
  {
    why: "a post that ended in any other state than published is a miss even when none is missed or failed",
    given: {
      lateness: { n: 100, p50: 1, p95: 9, max: 20 },
      scheduled: 100,
      published: 98,
      missed: 0,
      failed: 0,
    },
    want: { "burst published": [98, false], "burst missed": [0, true] },
  },
  {
    why: "a max past the window is a miss",
    given: { lateness: { n: 100, p50: 1, p95: 9, max: 7300 }, scheduled: 100, missed: 0, failed: 0 },
    want: { "burst lateness max": [7300, false], "burst lateness p95": [9, true] },
  },
  {
    why: "any missed post fails the burst",
    given: { lateness: { n: 99, p50: 1, p95: 9, max: 20 }, scheduled: 100, missed: 1, failed: 0 },
    want: { "burst missed": [1, false], "burst failed": [0, true], "burst started": [99, false] },
  },
  {
    why: "any failed post fails the burst",
    given: { lateness: { n: 99, p50: 1, p95: 9, max: 20 }, scheduled: 100, missed: 0, failed: 1 },
    want: { "burst failed": [1, false], "burst missed": [0, true] },
  },
  {
    why: "no observed lateness is a miss, never a pass",
    given: { lateness: null, scheduled: 100, missed: 0, failed: 0 },
    want: { "burst lateness p95": [null, false], "burst started": [null, false] },
  },
];

for (const row of BURST) {
  test(`burst: ${row.why}`, () => {
    const rows = burstRows(row.given);
    for (const [name, [value, pass]] of Object.entries(row.want)) {
      assert.deepEqual([byName(rows, name)?.value, byName(rows, name)?.pass], [value, pass], name);
    }
  });
}

test("burst lateness is read from each operation's first commit attempt, so a retry is not a second sample", async () => {
  const due = new Date("2026-12-08T10:00:00Z");
  const asked = [];
  const rows = (sql) => {
    asked.push(sql);
    return sql.includes("GROUP BY state")
      ? [["published", "3"]]
      : [
          ["op-a", "2", "90.0"],
          ["op-a", "1", "5.0"],
          ["op-b", "1", "3.0"],
          ["op-c", "1", ""],
          ["op-c", "2", "7.0"],
        ];
  };
  const work = await burstWork({ rows }, due, { scheduled: 3 });
  assert.deepEqual(work.claimDelaySeconds, { n: 3, p50: 5, p95: 7, max: 7 });
  assert.deepEqual(work.operationStates, { published: 3 });
});

const TWICE = [
  {
    why: "effects equal to published variants, one attempt each, pass",
    given: { effects: 10, effectOps: 10, published: 10, doubleOps: [], exact: true },
    pass: true,
  },
  {
    why: "a simulator that saw more effects than there were published variants fails",
    given: { effects: 11, effectOps: 10, published: 10, doubleOps: [], exact: true },
    pass: false,
  },
  {
    why: "two commit attempts that may have taken effect on one operation fail",
    given: { effects: 10, effectOps: 10, published: 10, doubleOps: ["op-1"], exact: true },
    pass: false,
  },
  {
    why: "under trouble, fewer published than effects is fine while each effect has its own operation",
    given: { effects: 9, effectOps: 10, published: 8, doubleOps: [], exact: false },
    pass: true,
  },
  {
    why: "under trouble, more effects than operations that may have taken effect fails",
    given: { effects: 11, effectOps: 10, published: 8, doubleOps: [], exact: false },
    pass: false,
  },
];

const AGREEING = { effects: 2, effectOps: 2, published: 2, doubleOps: [], exact: true, ownTexts: true };
const sent = (...texts) => ({ effects: texts.length, stored: texts.map((text) => ({ text })) });
const STORED = [
  {
    why: "a text a network stored twice fails although every count agrees",
    seen: { discord: sent("now 1", "now 1") },
    want: [false, ['1 texts stored more than once: discord "now 1" x2']],
  },
  {
    why: "the same text on two networks is one post on each",
    seen: { discord: sent("a"), telegram: sent("a") },
    want: [true, []],
  },
  {
    why: "effects with no stored post leave nothing to check, which is a miss",
    seen: { discord: { effects: 2, stored: [] } },
    want: [false, ["discord: 2 effects but no stored post to read"]],
  },
  {
    why: "a network nothing was sent to is no miss",
    seen: { discord: sent("a", "b"), mastodon: sent() },
    want: [true, []],
  },
  {
    why: "a caller whose texts repeat does not ask, and is not failed",
    seen: { discord: sent("now 1", "now 1") },
    over: { ownTexts: false },
    want: [true, []],
  },
];

for (const row of STORED) {
  test(`never twice: ${row.why}`, () => {
    const verdict = neverTwiceRow("x", { ...AGREEING, ...row.over, seen: row.seen });
    assert.deepEqual([verdict.pass, verdict.failures], row.want);
  });
}

test("never twice: the row counts what each network stored, pass or fail", () => {
  const seen = { discord: sent("a", "a", "b") };
  assert.deepEqual(neverTwiceRow("x", { ...AGREEING, seen }).stored, { discord: { posts: 3, texts: 2 } });
});

test("never twice: at most twenty repeated texts are listed, and the total is named", () => {
  const texts = Array.from({ length: 25 }, (_, at) => `t${at}`);
  const seen = { discord: sent(...texts, ...texts) };
  const [listed] = neverTwiceRow("x", { ...AGREEING, seen }).failures.filter((one) =>
    one.includes("more than once"),
  );
  assert.match(listed, /^25 texts stored more than once: /);
  assert.equal(listed.match(/ x2/g).length, 20);
});

for (const row of TWICE) {
  test(`never twice: ${row.why}`, () => {
    const verdict = neverTwiceRow("x", row.given);
    assert.equal(verdict.pass, row.pass);
    const { effects, effectOps, published } = row.given;
    assert.deepEqual(
      [verdict.effects, verdict.effectOps, verdict.published],
      [effects, effectOps, published],
    );
  });
}

const attempt = (operation, number, effect, step = "commit") => ({ operation, number, step, effect });
const RESENT = [
  {
    why: "a commit after one with effect possible is a resend",
    attempts: [attempt("a", 1, "possible"), attempt("a", 2, "none")],
    want: ["a"],
  },
  {
    why: "a commit after one with no effect is a retry, not a resend",
    attempts: [attempt("a", 1, "none"), attempt("a", 2, "confirmed")],
    want: [],
  },
  {
    why: "an operation that stops at an unclear outcome, with no later commit, passes",
    attempts: [attempt("a", 1, "possible"), attempt("a", 2, "none", "read_back")],
    want: [],
  },
  {
    why: "operations are judged one by one",
    attempts: [attempt("a", 1, "possible"), attempt("b", 1, "none"), attempt("b", 2, "possible")],
    want: [],
  },
];

for (const row of RESENT) {
  test(`never resent: ${row.why}`, () => {
    assert.deepEqual(resentAfterPossible(row.attempts), row.want);
    assert.equal(neverResentRow(row.want).pass, row.want.length === 0);
  });
}

const window = (start, p95, errorRate) => ({ start, p95, errorRate });
const RECOVERY = [
  {
    why: "the first good window after the bad ones is when it is back",
    windows: [
      window(0, 40, 0),
      window(10, 40, 0),
      window(20, 900, 0),
      window(30, 800, 0),
      window(40, 50, 0),
      window(50, 50, 0),
      window(60, 50, 0),
    ],
    since: 15,
    want: { seconds: 25, impact: true },
  },
  {
    why: "errors above the limit are a bad window too",
    windows: [window(0, 40, 0), window(10, 40, 0.2), window(20, 40, 0), window(30, 40, 0), window(40, 40, 0)],
    since: 10,
    want: { seconds: 10, impact: true },
  },
  {
    why: "a window with no answers at all is a bad window",
    windows: [
      window(0, 40, 0),
      window(10, null, null),
      window(20, 40, 0),
      window(30, 40, 0),
      window(40, 40, 0),
    ],
    since: 5,
    want: { seconds: 15, impact: true },
  },
  {
    why: "one good window between bad ones is not back",
    windows: [window(0, 900, 0), window(10, 40, 0), window(20, 900, 0), window(30, 900, 0)],
    since: 0,
    want: null,
  },
  {
    why: "no bad window after the disturbance means no visible impact",
    windows: [window(0, 40, 0), window(10, 40, 0), window(20, 40, 0)],
    since: 5,
    want: { seconds: 0, impact: false },
  },
  {
    why: "windows that never come back give no time",
    windows: [window(0, 40, 0), window(10, 900, 0), window(20, 900, 0)],
    since: 5,
    want: null,
  },
];

for (const row of RECOVERY) {
  test(`recovery: ${row.why}`, () => {
    assert.deepEqual(recoveredAfter(row.windows, row.since), row.want);
  });
}

// The worker's recovery is judged on the windows that ended a window before the database restart: the window the restart falls
// in and the one before it are the database's, not the worker's. The restart is stamped a moment after its planned second.
const RESTART = [window(30, 900, 0.03), window(40, 900, 0.03)];
const WORKER_BACK = [
  {
    why: "the API never left the limits after the kill, and the only bad window is the restart's: 0 s",
    windows: [window(0, 40, 0), window(10, 40, 0), window(20, 40, 0), ...RESTART],
    want: { seconds: 0, impact: false },
  },
  {
    why: "a bad window the worker's kill caused, then back before the restart: the seconds it took",
    windows: [
      window(0, 40, 0),
      window(10, 900, 0),
      window(20, 40, 0),
      window(30, 40, 0),
      window(40, 40, 0),
      window(50, 900, 0.03),
      window(60, 900, 0.03),
    ],
    restarted: 60.04,
    want: { seconds: 15, impact: true },
  },
  {
    why: "bad from the kill to the restart and never back: null",
    windows: [window(0, 40, 0), window(10, 900, 0), window(20, 900, 0), ...RESTART],
    want: null,
  },
];

for (const row of WORKER_BACK) {
  test(`worker back: ${row.why}`, () => {
    assert.deepEqual(workerBackAfter(row.windows, 5, row.restarted ?? 40.04), row.want);
  });
}

// The worker was killed at 30 s and the database restarted at 87 s: the windows from 30 s to 60 s are the ones judged,
// and the ones after them already show the restart. p95 in ms.
const afterKill = (...judged) => [40, 40, 40, ...judged, 900, 900].map((p95, at) => window(at * 10, p95, 0));
const workerRow = (judged) =>
  byName(
    recoveryRows({
      workerBack: workerBackAfter(afterKill(...judged), 30, 40 + judged.length * 10 + 7),
      firstClaimSeconds: 2,
      databaseBack: { seconds: 0, impact: false },
    }),
    "recovery worker back to normal",
  );

const TOO_FEW = [
  { why: "two good windows after the slow one, with no error", judged: [128, 345, 130, 121], good: 2 },
  { why: "one good window after the slow one", judged: [128, 345, 130], good: 1 },
];

for (const row of TOO_FEW) {
  test(`worker back: ${row.why} leave the row not run, with what was seen and what is needed`, () => {
    const found = workerRow(row.judged);
    assert.deepEqual([found.value, found.finding, found.pass], [null, true, undefined]);
    assert.match(
      found.notRun,
      new RegExp(`${row.good} good windows? seen after the last slow or failing one, 3 are needed`),
    );
  });
}

const STILL_JUDGED = [
  { why: "a span that ends over the limits is a broken guarantee", judged: [128, 345, 400], value: null },
  { why: "good, bad, good, good, bad is a broken guarantee", judged: [128, 345, 130, 121, 345], value: null },
  { why: "three good windows after the slow one are a time", judged: [128, 345, 130, 121, 125], value: 20 },
];

for (const row of STILL_JUDGED) {
  test(`worker back: ${row.why}`, () => {
    const found = workerRow(row.judged);
    assert.deepEqual([found.value, found.pass, found.notRun], [row.value, row.value !== null, undefined]);
  });
}

// The windows of a full guarantees run on a hosted runner, from 170 s to 430 s (p95 in ms): the worker was killed at 180 s and the
// database restarted at 420 s. The only bad window is the one that starts at 410 s, where the restart already reached the
// API (2.2 percent errors); the worker had been back for a long time.
const RUN_P95 = [
  181.9, 157, 136.6, 155.3, 214.9, 134.3, 158, 181.5, 150.6, 146.1, 222, 148.6, 146.3, 178.8, 139.2, 138.1,
  216.3, 153.1, 127, 245.5, 172.2, 144.4, 257.9, 139.2, 126.4, 669.4, 218.9,
];
const RUN_WINDOWS = RUN_P95.map((p95, at) => window(170 + at * 10, p95, 170 + at * 10 === 410 ? 0.0225 : 0));

test("worker back: the window the database restart already hits is not the worker's, this run reads 0 s with no impact", () => {
  assert.deepEqual(workerBackAfter(RUN_WINDOWS, 180, 420), { seconds: 0, impact: false });
});

test("windows take the worst p95 and error rate over the scenarios that answered, and none when no one did", () => {
  const stage = (requests, p95, failureRate) => ({ requests, p95, failureRate });
  const result = {
    scenarios: {
      browsing: { stages: [stage(50, 40, 0), stage(50, 70, 0.02), stage(0, null, null)] },
      uploads: { stages: [stage(50, 90, 0), stage(50, 20, 0), stage(0, null, null)] },
    },
  };
  assert.deepEqual(windowsOf(result), [
    { start: 0, p95: 90, errorRate: 0 },
    { start: 10, p95: 70, errorRate: 0.02 },
    { start: 20, p95: null, errorRate: null },
  ]);
});

const WINDOW_STAGES = [
  {
    why: "a scenario that planned sessions and answered none leaves the window unobserved",
    publishing: { target: 5, requests: 0, p95: null, failureRate: null },
    want: { start: 0, p95: null, errorRate: null },
  },
  {
    why: "a scenario that planned none in the window is left out of it",
    publishing: { target: 0, requests: 0, p95: null, failureRate: null },
    want: { start: 0, p95: 40, errorRate: 0 },
  },
];

for (const row of WINDOW_STAGES) {
  test(`windows: ${row.why}`, () => {
    const browsing = { target: 5, requests: 50, p95: 40, failureRate: 0 };
    const result = {
      scenarios: { browsing: { stages: [browsing] }, publishing: { stages: [row.publishing] } },
    };
    assert.deepEqual(windowsOf(result), [row.want]);
  });
}

// The 18 windows before the kill of the failed full run 48306432008, as the p95 of its worst scenario: one window at 309 ms.
const FAILED_RUN_BEFORE_KILL = [
  166, 178, 215, 189, 220, 179, 169, 172, 175, 220, 143, 293, 170, 219, 309, 178, 203, 181,
];
const resultOf = (p95s, failureRate = 0) => ({
  scenarios: { browsing: { stages: p95s.map((p95) => ({ requests: 50, p95, failureRate })) } },
});

const BASELINES = [
  {
    why: "one window at 309 ms among 18 does not fail the period, whose p95 is under the limit",
    result: resultOf(FAILED_RUN_BEFORE_KILL),
    pass: true,
  },
  {
    why: "a period whose p95 is over the limit fails",
    result: resultOf(FAILED_RUN_BEFORE_KILL.map(() => 400)),
    pass: false,
  },
  {
    why: "a period with 2 percent of requests failing fails",
    result: resultOf(FAILED_RUN_BEFORE_KILL, 0.02),
    pass: false,
  },
  {
    why: "a period that answered nothing is a miss, never a pass",
    result: { scenarios: { browsing: { stages: [{ requests: 0, p95: null, failureRate: null }] } } },
    pass: false,
  },
];

for (const { why, result, pass } of BASELINES) {
  test(`recovery baseline: ${why}`, () => {
    assert.equal(baselineRow(result, 180).pass, pass);
  });
}

test("recovery baseline: with 20 windows one over the limit passes and two over the limit fail", () => {
  const windows = (over) => Array.from({ length: 20 }, (_, at) => (at < over ? 400 : 100));
  assert.equal(baselineRow(resultOf(windows(1)), 200).pass, true);
  assert.equal(baselineRow(resultOf(windows(2)), 200).pass, false);
});

test("recovery baseline: only the windows that ended before the kill are judged", () => {
  const result = resultOf([100, 100, 100, 900, 900, 900]);
  assert.equal(baselineRow(result, 30).pass, true);
  assert.equal(baselineRow(result, 60).pass, false);
});

test("recovery rows: a run row that never came back is a guarantee miss, a slow return is only a finding", () => {
  const never = recoveryRows({
    workerBack: { seconds: 5, impact: true },
    firstClaimSeconds: 2,
    databaseBack: null,
  });
  const row = byName(never, "recovery database back to normal");
  assert.deepEqual([row.pass, row.finding ?? false], [false, false]);
  assert.equal(byName(never, "recovery worker back to normal").finding, true);
});

test("recovery rows: a time that never came back, or a missing claim, is a miss", () => {
  const rows = recoveryRows({
    workerBack: { seconds: 20, impact: true },
    firstClaimSeconds: null,
    databaseBack: null,
  });
  assert.equal(byName(rows, "recovery worker back to normal").pass, true);
  assert.equal(byName(rows, "recovery worker first claim after start").pass, false);
  assert.equal(byName(rows, "recovery database back to normal").pass, false);
});

test("a back-to-normal time of 0 s says the API never left the limits", () => {
  const rows = recoveryRows({
    workerBack: { seconds: 0, impact: false },
    firstClaimSeconds: 3,
    databaseBack: { seconds: 8, impact: true },
  });
  assert.equal(byName(rows, "recovery worker back to normal").detail, "never left the limits");
  assert.equal(byName(rows, "recovery database back to normal").detail, undefined);
});

const LOOP = { seconds: 60, holdAt: 20, holdSeconds: 10 };
const step = (given) => faultStep({ ...LOOP, requests: 0, armedAtRequests: null, arms: 0, ...given });
const faultOf = (found) => found.calls.find((body) => body.do === "arm")?.fault;

test("the fault loop arms 429 with a retry-after and a 5xx in turn, on the faulted network's commits", () => {
  const first = step({ at: 0 });
  assert.deepEqual(
    first.calls.filter((body) => body.do === "arm").map((body) => [body.provider, body.operation]),
    [["discord", "commit"]],
  );
  assert.equal(first.armed, true);
  assert.equal(faultOf(first).status, 429);
  assert.match(faultOf(first).retryAfter, /^\d+$/);
  assert.equal(faultOf(step({ at: 1, requests: 3, armedAtRequests: 0, arms: 1 })).status, 503);
});

const ARMING = [
  {
    why: "nothing is seen since the last arm",
    given: { at: 5, requests: 4, armedAtRequests: 4, arms: 3 },
    armed: false,
  },
  {
    why: "the network saw a request since the last arm",
    given: { at: 5, requests: 5, armedAtRequests: 4, arms: 3 },
    armed: true,
  },
  {
    why: "the first second always arms",
    given: { at: 0, requests: 0, armedAtRequests: null, arms: 0 },
    armed: true,
  },
  { why: "the fault is over", given: { at: 60, requests: 99, armedAtRequests: 4, arms: 3 }, armed: false },
];

for (const row of ARMING) {
  test(`a fault is armed only while the network is seen: ${row.why}`, () => {
    const found = step(row.given);
    assert.equal(found.armed, row.armed);
    assert.equal(
      found.calls.some((body) => body.do === "arm"),
      row.armed,
    );
  });
}

test("one stretch of the provider's posts is held and released, and the fault ends released", () => {
  const rule = { host: "discord.com", method: "POST", path: "/api/webhooks/" };
  const holds = (at) =>
    step({ at, armedAtRequests: 0, requests: 0 }).calls.filter((body) => body.do === "hold");
  assert.deepEqual(holds(20), [{ do: "hold", rule }]);
  assert.deepEqual(holds(30), [{ do: "hold", rule: null }]);
  assert.deepEqual(holds(60), [{ do: "hold", rule: null }]);
  assert.deepEqual(holds(21), []);
});

const FAULT = [
  {
    why: "the API's worst window and the second network's p95 within their limits pass",
    given: {
      other: { p95Seconds: 4.2 },
      windows: [
        { p95: 80, errorRate: 0 },
        { p95: 120, errorRate: 0.004 },
      ],
    },
    want: {
      "fault other network publish p95": [4.2, true],
      "fault API p95": [120, true],
      "fault API errors": [0.004, true],
    },
  },
  {
    why: "one slow window is the API's p95",
    given: {
      other: { p95Seconds: 4.2 },
      windows: [
        { p95: 80, errorRate: 0 },
        { p95: 450, errorRate: 0 },
      ],
    },
    want: { "fault API p95": [450, false] },
  },
  {
    why: "a window with no answers, or no windows, is not observed and is a miss",
    given: { other: null, windows: [{ p95: null, errorRate: null }] },
    want: { "fault API p95": [null, false], "fault other network publish p95": [null, false] },
  },
  {
    why: "no windows at all is a miss",
    given: { other: { p95Seconds: 1 }, windows: [] },
    want: { "fault API errors": [null, false] },
  },
];

for (const row of FAULT) {
  test(`fault: ${row.why}`, () => {
    const rows = faultRows(row.given);
    for (const [name, [value, pass]] of Object.entries(row.want)) {
      assert.deepEqual([byName(rows, name)?.value, byName(rows, name)?.pass], [value, pass], name);
    }
  });
}

const LANDED = [
  { why: "both kinds of answer count together", given: { 429: 3, 503: 2 }, value: 5, pass: true },
  { why: "one kind is enough", given: { 503: 1 }, value: 1, pass: true },
  { why: "none is a fault that did not land", given: {}, value: 0, pass: false },
];

for (const row of LANDED) {
  test(`fault landed: ${row.why}`, () => {
    const found = faultLandedRow(row.given);
    assert.deepEqual([found.value, found.pass], [row.value, row.pass]);
  });
}

const sample = (seconds, open = {}) => ({ seconds, open });

const DRAINS = [
  {
    why: "the first sample with nothing open, within five minutes, is the time to drain",
    samples: [sample(0, { pending: 40 }), sample(60, { pending: 12, retry_wait: 1 }), sample(120)],
    expected: { value: 120, pass: true },
  },
  {
    why: "still open at the five-minute sample fails with no time",
    samples: [sample(0, { pending: 40 }), sample(300, { pending: 3 })],
    expected: { value: null, pass: false },
  },
  {
    why: "empty only after five minutes fails and says when",
    samples: [sample(301)],
    expected: { value: 301, pass: false },
  },
  {
    why: "no sample at all is no proof of a drain",
    samples: [],
    expected: { value: null, pass: false },
  },
  {
    why: "open operations in any state keep the queue from being drained",
    samples: [sample(10, { claimed: 1 })],
    expected: { value: null, pass: false },
  },
];

// Rows are [state, open, of them waiting for a next attempt that has not come].
const DUE = [
  {
    why: "operations in retry_wait whose next attempt has not come are not late and are not counted",
    rows: [["retry_wait", "125", "125"]],
    want: {},
  },
  {
    why: "a retry_wait operation whose next attempt has passed is due and is counted",
    rows: [["retry_wait", "10", "4"]],
    want: { retry_wait: 6 },
  },
  {
    why: "pending and in-flight operations are always due",
    rows: [
      ["pending", "39", "0"],
      ["claimed", "2", "0"],
    ],
    want: { pending: 39, claimed: 2 },
  },
];

for (const { why, rows, want } of DUE) {
  test(`fault drain, due operations: ${why}`, () => {
    assert.deepEqual(dueOpen(rows), want);
  });
}

test("fault drain: a due operation stuck to the five-minute sample fails, while operations waiting out their back-off do not", () => {
  const rows = [["retry_wait", "125", "125"]];
  const waiting = [0, 100, 300].map((seconds) => ({ seconds, open: dueOpen(rows) }));
  assert.equal(drainRow({ samples: waiting }).pass, true);
  const stuck = [0, 100, 300].map((seconds) => ({
    seconds,
    open: dueOpen([...rows, ["pending", "39", "0"]]),
  }));
  assert.equal(drainRow({ samples: stuck }).pass, false);
});

for (const { why, samples, expected } of DRAINS) {
  test(`fault drain, judged from the samples: ${why}`, () => {
    const found = drainRow({ samples });
    assert.deepEqual({ value: found.value, pass: found.pass }, expected);
  });
}

const asFindings = (rows) => rows.filter((one) => one.finding).map((one) => one.name);

test("time bounds are finding rows and every other row stays a guarantee", () => {
  const burst = burstRows({
    lateness: { n: 5, p50: 1, p95: 2, max: 3 },
    scheduled: 5,
    published: 5,
    missed: 0,
    failed: 0,
  });
  assert.deepEqual(asFindings(burst), ["burst lateness p50", "burst lateness p95", "burst lateness max"]);
  const fault = faultRows({ other: { p95Seconds: 1 }, windows: [{ p95: 10, errorRate: 0 }] });
  assert.deepEqual(asFindings(fault), ["fault other network publish p95", "fault API p95"]);
  assert.equal(drainRow({ samples: [sample(0)] }).finding, true);
  const backNames = ["recovery worker back to normal", "recovery database back to normal"];
  const back = recoveryRows({
    workerBack: { seconds: 1, impact: true },
    firstClaimSeconds: 2,
    databaseBack: { seconds: 900, impact: true },
  });
  assert.deepEqual(asFindings(back), backNames);
  const parked = recoveryRows({ workerBack: null, firstClaimSeconds: 2, databaseBack: null, notRun: "why" });
  assert.deepEqual(asFindings(parked), backNames);
  assert.equal(baselineRow(resultOf([100]), 10).finding, true);
});

test("the suite input has exactly the suites the run accepts, and the guarantees suite's sums are the ones its timeout was set from", () => {
  const workflow = readFileSync(new URL("../../.github/workflows/measure.yml", import.meta.url), "utf8");
  const options = /suite:[\s\S]*?options: \[([^\]]+)\]/
    .exec(workflow)?.[1]
    .split(",")
    .map((one) => one.trim());
  assert.deepEqual(options, Object.keys(SUITE_MINUTES));
  assert.match(workflow, /SUITE: \$\{\{ inputs\.suite \|\| 'soak' \}\}/);
  assert.match(
    workflow,
    /name: measure-\$\{\{ inputs\.suite \|\| 'soak' \}\}-\$\{\{ inputs\.scale \|\| 'full' \}\}/,
  );
  const { full, smoke } = SUITE_MINUTES.guarantees;
  assert.equal(wholeGuaranteesMinutes(full), 128);
  assert.equal(wholeGuaranteesMinutes(smoke), 50);
  assert.match(workflow, /inputs\.suite == 'guarantees' && \(inputs\.scale == 'full' && 137 \|\| 60\)/);
});
