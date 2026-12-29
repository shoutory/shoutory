import { strict as assert } from "node:assert";
import { test } from "node:test";
import { judge, staleWrites } from "./stress.mjs";
import { brokenRows } from "./summary.mjs";

const stage = () => ({
  target: 5,
  requests: 150,
  p95: 100,
  median: 100,
  failureRate: 0,
  unanswered: 0,
  late: 0,
  slow: 0,
});
const stages = () => ({ stages: Array.from({ length: 20 }, stage) });

// A write of an operation case 2 held: `own` says the paused copy made it, `woken` that it came after the unpause.
const write = (state, token, { kind = "operations", own = true, woken = true, leased = false } = {}) => ({
  kind,
  state,
  token,
  own,
  woken,
  leased,
});
const earlier = (state, token, own = true) => write(state, token, { own, woken: false });
// What a case keeps of the database's log: a quiet one, read to the harness's own line.
const QUIET_LOG = { lines: 0, records: 0, output: 0, readToEnd: true };

// Token 3 is the send the worker was paused in; another copy's sweep took 4.
const held = () => [
  earlier("pending", 2, false),
  earlier("claimed", 3),
  earlier("dispatching", 3),
  earlier("unknown_external_state", 4, false),
];

// What a case observed when nothing was wrong. The fault runs from 40 s to 80 s on the load's clock and cuts
// connections from 50 s to 60 s.
const observed = () => ({
  fault: { began: 40, ended: 80 },
  cuts: [[50, 60]],
  load: { scenarios: { browsing: stages(), publishing: stages() } },
  overdue: 0,
  requests: [{ what: "publish a post", ms: 120, status: 200 }],
  sent: [
    { marker: "m-1", org: "x", accepted: true },
    { marker: "m-2", org: "y", accepted: true },
  ],
  posts: [
    { marker: "m-1", post: "post-1", state: "published" },
    { marker: "m-2", post: "post-2", state: "due" },
  ],
  received: [{ org: "x", text: "hello m-1" }],
  ids: { x: ["id-of-x"], y: ["id-of-y"] },
  answers: [
    { org: "x", text: '{"id":"id-of-x","text":"hello m-1"}' },
    { org: "y", text: '{"id":"id-of-y","text":"hello m-2"}' },
  ],
  queue: [{ seconds: 5, open: {}, waiting: 0 }],
});

// Slow while the arrivals are at their peak, from 70 s to 130 s.
function spikeLoad() {
  const spike = stages();
  for (let at = 7; at < 13; at += 1) spike.stages[at].p95 = 1500;
  return { scenarios: { spike } };
}

const RESTARTS = ["api-1", "api-2", "worker-1", "worker-2"].flatMap((copy) =>
  ["stop", "kill"].map((how) => ({ copy, how, newStart: true, gaugeZero: copy.startsWith("api") })),
);

const HEALTHY = {
  // Two copies of each with nothing disturbed: no fault, so no start to be steady before.
  two: () => ({
    case: "two",
    cuts: [],
    requests: [],
    load: observed().load,
    apiAnswers: { "api-1": 40, "api-2": 42 },
    queue: observed().queue,
  }),
  1: () => ({
    ...observed(),
    case: 1,
    apiAnswers: { "api-1": 40, "api-2": 42 },
    workerAttempts: { "worker-1": 3, "worker-2": 4 },
    saves: { 200: 30, 409: 2, 412: 5, 428: 1 },
    versions: [1, 2, 3],
    leasedTwice: [],
  }),
  2: () => ({
    ...observed(),
    case: 2,
    // 5 is a read-back the woken worker claimed.
    pauses: ["waited", "set back"].map((lease) => ({
      lease,
      leaseEnded: true,
      operation: "op-1",
      writes: [
        ...held(),
        write("reconciling", 5),
        write(null, 5, { kind: "operation_attempts" }),
        write("published", 5),
      ],
    })),
    restarts: RESTARTS.map((one) => ({ ...one })),
    apisDownWithWorker: 0,
    leasedTwice: [],
    leasedTwiceAtEnd: [],
    unwrittenAnswers: 0,
    leftOpen: { claimed: 0, dispatching: 0 },
    cleanStopUnsettled: 0,
  }),
  3: () => ({
    ...observed(),
    case: 3,
    faults: ["reset_peer", "timeout", "latency", "disabled"].map((fault) => ({
      fault,
      arrived: true,
      effects: fault === "latency" ? ["confirmed"] : ["possible"],
    })),
    kill: { held: 8, senders: 8, logged: true, asked: 20, answered: 20, missing: [] },
  }),
  4: () => ({
    ...observed(),
    case: 4,
    hold: { reads: 1000, published: 0, refused: 12 },
    connectionsRefused: true,
  }),
  5: () => ({
    ...observed(),
    case: 5,
    restoreRefusals: 0,
    restoreAnswers: { 200: 60 },
    storageUnread: 2,
    events: {
      made: 60,
      deadUntried: [],
      twice: [],
      givenBack: 40,
      oldestClaimSeconds: 300,
      lostTries: [],
      open: 0,
    },
  }),
  6: () => ({
    ...observed(),
    case: 6,
    floods: ["unknown callers", "readyz", "portal media", "authorize"].map((target, at) => ({
      target,
      sent: 6000,
      answered: 5990,
      byAddress: at === 0 ? 5600 : 0,
      probeCalls: 60,
      probeP95Ms: 90,
      busy: 8,
      statuses: at === 3 ? { 302: 60, 429: 5930 } : {},
    })),
    probe: { answered: 240, refused: [] },
  }),
  7: () => ({
    case: 7,
    cuts: [],
    overdue: 0,
    fault: { began: 60, ended: 130 },
    requests: [],
    load: spikeLoad(),
    spike: { planned: 36_000, sent: 30_000, dropped: 6000, gaveUp: 40, retries: 90 },
  }),
  8: () => ({
    ...observed(),
    case: 8,
    sockets: { start: 30, seen: 1032, after: 41 },
    memoryMiB: [610, 700, 640],
  }),
  10: () => ({ ...observed(), case: 10, streams: { openBefore: 1000, closed: 1000, backSeconds: 40 } }),
  14: () => ({
    ...observed(),
    case: 14,
    mcpAnswered: 40,
    refusals: ["api_key", "api_user", "session_user"].map((limit) => ({
      status: 429,
      retryAfter: "3",
      limits: [limit],
    })),
  }),
  15: () => ({
    case: 15,
    cuts: [],
    overdue: 0,
    fault: { began: 40, ended: 160 },
    warmUp: 1,
    requests: [],
    load: { scenarios: { users: stages() } },
    users: { reached: 200 },
    signups: { planned: 780, started: 780, finished: 780, refused: [] },
  }),
  11: () => ({
    ...observed(),
    case: 11,
    sizes: { future: 100_000, burst: 3000 },
    planted: { future: 100_000, futureDue: 0, burst: 3000 },
    burst: {
      published: 3000,
      missed: 0,
      failed: 0,
      received: 3000,
      twice: [],
      lateP95Seconds: 40,
      lines: [{ channel: "c-1", posts: 60, lastSeconds: 84, limitSeconds: 24 }],
    },
    stepFailures: {},
    admission: { ms: 12, plan: "Limit  (actual time=0.031..0.032 rows=0 loops=1)" },
  }),
  16: () => ({
    case: 16,
    cuts: [],
    requests: [],
    load: { scenarios: {} },
    sizes: { log: 1_000_000 },
    logRows: 1_000_000,
    pages: [
      { filter: "a rare caller", ms: 1400, rows: 3, status: 200 },
      { filter: "server errors", ms: 80, rows: 50, status: 200 },
    ],
    probe: { answered: 40, failed: 0, p95Ms: 60 },
    searches: { asked: 20, answered: 20, active: 10, p95Ms: 900 },
    refused: [],
  }),
  17: () => ({
    case: 17,
    cuts: [],
    requests: [],
    load: { scenarios: {} },
    sizes: { posts: 100_000, expired: 1_000_000 },
    purge: {
      tables: { posts: { before: 100_000, after: 0 }, operation_attempts: { before: 100_000, after: 0 } },
      cancelled: [],
      workspaceGone: true,
      seconds: 300,
    },
    expired: {
      tables: Object.fromEntries(
        [
          "idempotency_keys",
          "notifications",
          "operation_attempts",
          "provider_quota_ledger",
          "rate_buckets",
        ].map((name) => [name, { planted: 1_001_000, due: 1_000_000, left: 1000, seconds: 90 }]),
      ),
    },
  }),
  9: () => ({
    ...observed(),
    case: 9,
    disks: [
      { disk: "database", filled: true, freed: true, writes: [503, 503], noSpace: 4 },
      { disk: "media", filled: true, freed: true, writes: [503], noSpace: 2 },
    ],
    stored: [{ id: "media-1", sha256: "ab", read: "as sent" }],
    answered500: [],
    databaseBack: true,
    databaseErrors: { lines: 40, records: 3, output: 1, readToEnd: true },
    checkpoints: { asked: 3, timed: 2 },
    oldestSeconds: 4,
  }),
  12: () => ({
    case: 12,
    cuts: [],
    requests: [],
    load: { scenarios: {} },
    passes: ["free", "one processor"].map((pass, at) => ({
      pass,
      asked: 16,
      published: 16,
      seconds: at === 0 ? 60 : 200,
      attempts: [
        { operation: "o-1", step: "prepare", error_class: null },
        { operation: "o-1", step: "commit", error_class: null },
      ],
    })),
    atProvider: { held: 2, workers: 2, mostByOne: 1 },
    throttled: [
      { copy: "worker-1", before: 0, after: 40 },
      { copy: "worker-2", before: 3, after: 55 },
    ],
    copies: [
      { copy: "api-1", killed: false, restarted: 0 },
      { copy: "worker-1", killed: false, restarted: 0 },
    ],
    leasesLost: 0,
    probe: { answered: 300, failed: 0, p95Ms: 90 },
    memoryPeakMiB: 700,
  }),
  13: () => ({
    ...observed(),
    case: 13,
    failedSends: 3,
    mails: [
      { to: "a", received: 1, state: "sent" },
      { to: "b", received: 1, state: "sent" },
    ],
    lastTry: { to: "c", received: 0, state: "failed" },
  }),
  18: () => ({
    case: 18,
    targets: { shown: 20, counted: 20 },
    copies: [
      { name: "api-1", killed: false, shown: 100, counted: 100 },
      { name: "api-2", killed: true, shown: 90, counted: 100, lastHalfMinute: 15 },
    ],
  }),
};

// Every case that watches the stack keeps the figures of the database's log; the figures' case does not.
for (const [number, healthy] of Object.entries(HEALTHY))
  if (number !== "18") HEALTHY[number] = () => ({ databaseErrors: { ...QUIET_LOG }, ...healthy() });

const missed = (rows) => rows.filter((one) => !one.pass).map((one) => one.name);

const refusedRow = (result) =>
  judge(result).find((one) => one.name === "case 12: no post was refused by the network");

test("a refused attempt of case 12 is named by its class and counted", () => {
  const result = HEALTHY[12]();
  for (const pass of result.passes) pass.attempts[0].error_class = "auth_revoked";
  result.passes[0].attempts[1].error_class = "rate_limited";
  assert.deepEqual(refusedRow(result).violations, ["auth_revoked: 2", "rate_limited: 1"]);
});

test("a case 12 with no attempts recorded says so", () => {
  const result = HEALTHY[12]();
  for (const pass of result.passes) delete pass.attempts;
  assert.deepEqual(refusedRow(result).violations, ["not recorded"]);
});

// A full disk loses the records it could not write, and the database says so to its output instead.
test("case 9: a log that was read, with no record and a line of the output, passes", () => {
  const result = HEALTHY[9]();
  Object.assign(result.databaseErrors, { records: 0, output: 2 });
  assert.deepEqual(
    judge(result).filter((one) => !one.pass),
    [],
  );
});

for (const [number, healthy] of Object.entries(HEALTHY)) {
  test(`case ${number}: what broke nothing passes every row`, () => {
    const rows = judge(healthy());
    assert.ok(rows.length > 0);
    assert.deepEqual(missed(rows), []);
  });
}

const slow = (result, at) => {
  result.load.scenarios.browsing.stages[at].p95 = 900;
};

const slowFrom = (result, from, to) => {
  for (let at = from; at < to; at += 1) slow(result, at);
};

const failingFrom = (result, from, to) => {
  for (let at = from; at < to; at += 1) result.load.scenarios.browsing.stages[at].failureRate = 0.2;
};

// Slow from the end of the fault until the last two windows, too few to count as back.
function slowUntilTheEnd(result) {
  slowFrom(result, 8, 18);
}

// Errors for the first 10 s after the fault, quiet but slow to 40 s, errors again from 40 s to 210 s, then good.
function errorsReturn(result) {
  result.load.scenarios.browsing.stages.push(...stages().stages.slice(0, 15));
  failingFrom(result, 8, 9);
  slowFrom(result, 9, 12);
  failingFrom(result, 12, 29);
}

const BROKEN = [
  [1, "browsing back to normal", errorsReturn],
  // A figure that was not read is never a pass.
  [
    1,
    "browsing back to normal",
    (r) => r.load.scenarios.browsing.stages.slice(8, 18).map((one) => delete one.p95),
  ],
  ["two", "browsing answered within the error limit", (r) => delete r.load.scenarios.browsing.stages[3].p95],
  [10, "every stream is back", (r) => delete r.streams.backSeconds],
  [11, "each channel's line went out", (r) => delete r.burst.lines[0].lastSeconds],
  [11, "each channel's line went out", (r) => delete r.burst.lines[0].limitSeconds],
  [12, "another person was answered", (r) => delete r.probe.p95Ms],
  [9, "each disk was filled and freed", (r) => (r.disks[0].filled = false)],
  [9, "each disk was filled and freed", (r) => (r.disks[1].freed = false)],
  [
    9,
    "each disk was filled and freed",
    (r) => r.disks.pop(),
    ["each disk refused a write as unavailable", "each disk's own service said no space was left"],
  ],
  [
    9,
    "a full disk left a trace in the database's log",
    (r) => Object.assign(r.databaseErrors, { records: 0, output: 0 }),
  ],
  [
    9,
    "a full disk left a trace in the database's log",
    (r) => delete r.databaseErrors,
    ["the database's log was read to its end"],
  ],
  // A row of every case that keeps the file.
  [12, "the database's log was read to its end", (r) => (r.databaseErrors.readToEnd = false)],
  [12, "the database's log was read to its end", (r) => delete r.databaseErrors],
  [2, "the database's log was read to its end", (r) => delete r.databaseErrors.readToEnd],
  [9, "each disk refused a write as unavailable", (r) => (r.disks[0].writes = [201, 502])],
  [9, "each disk refused a write as unavailable", (r) => (r.disks[1].writes = [201, 502])],
  [9, "each disk's own service said no space was left", (r) => (r.disks[0].noSpace = 0)],
  [9, "each disk's own service said no space was left", (r) => delete r.disks[1].noSpace],
  [1, "no lease taken twice", (r) => r.leasedTwice.push("op-9")],
  [1, "no lease taken twice", (r) => delete r.leasedTwice],
  [2, "no lease taken twice", (r) => r.leasedTwiceAtEnd.push("op-2")],
  [2, "no lease taken twice", (r) => delete r.leasedTwiceAtEnd],
  [2, "every answer of a provider was written", (r) => (r.unwrittenAnswers = 1)],
  [2, "every answer of a provider was written", (r) => delete r.unwrittenAnswers],
  [5, "every planted event ended done or dead", (r) => (r.events.open = 2)],
  [5, "every planted event ended done or dead", (r) => delete r.events.open],
  [18, "a living copy's requests are exact", (r) => Object.assign(r.copies[0], { shown: 0, counted: 0 })],
  [9, "no request was answered 500", (r) => r.answered500.push("POST /api/v1/x")],
  [9, "no request was answered 500", (r) => r.disks[1].writes.push(500)],
  [
    9,
    "no request was answered 500",
    (r) => (r.disks = r.disks.map((one) => ({ ...one, writes: [] }))),
    ["each disk refused a write as unavailable"],
  ],
  [9, "the database is running again", (r) => (r.databaseBack = false)],
  [9, "every stored file reads back as it was sent", (r) => (r.stored[0].read = "other bytes")],
  [9, "every stored file reads back as it was sent", (r) => delete r.stored[0].read],
  [9, "every stored file reads back as it was sent", (r) => (r.stored = [])],
  [9, "every stored file reads back as it was sent", (r) => delete r.stored],
  [12, "every video post was published", (r) => (r.passes[1].published = 15)],
  [12, "every video post was published", (r) => r.passes.pop()],
  [12, "each worker had one upload at the provider at the same moment", (r) => (r.atProvider.workers = 1)],
  [12, "each worker had one upload at the provider at the same moment", (r) => (r.atProvider.held = 1)],
  [12, "each worker had one upload at the provider at the same moment", (r) => (r.atProvider.held = 3)],
  [12, "each worker had one upload at the provider at the same moment", (r) => (r.atProvider.mostByOne = 2)],
  [12, "no post was refused by the network", (r) => (r.passes[1].attempts[0].error_class = "auth_revoked")],
  [12, "no post was refused by the network", (r) => delete r.passes[0].attempts],
  [12, "no post was refused by the network", (r) => (r.passes[1].attempts = [])],
  [12, "no copy was killed for memory", (r) => (r.copies[1].killed = true)],
  [12, "no copy was killed for memory", (r) => (r.copies[0].restarted = 1)],
  [12, "no copy was killed for memory", (r) => (r.copies = [])],
  [12, "each worker was throttled on a quarter of a processor", (r) => (r.throttled[1].after = 3)],
  [12, "each worker was throttled on a quarter of a processor", (r) => r.throttled.pop()],
  [12, "no lease was lost on a quarter of a processor", (r) => (r.leasesLost = 1)],
  [12, "another person stayed within the limits", (r) => (r.probe.p95Ms = 900)],
  [12, "another person was answered", (r) => (r.probe.failed = 1)],
  [12, "another person was answered", (r) => (r.probe.answered = 0)],
  // The rules every case under load shares.
  [1, "marker on one post", (r) => r.posts.push({ marker: "m-1", post: "post-3", state: "published" })],
  [1, "marker received once", (r) => r.received.push({ org: "x", text: "again m-1" })],
  [1, "a published post was received", (r) => (r.received = [{ org: "x", text: "no marker" }])],
  [1, "accepted posts are accounted for", (r) => r.posts.shift()],
  [1, "accepted posts are accounted for", (r) => Object.assign(r.posts[0], { state: "failed" })],
  [1, "no answer holds another organization's data", (r) => r.answers.push({ org: "x", text: "m-2" })],
  [1, "no answer holds another organization's data", (r) => r.answers.push({ org: "y", text: "id-of-x" })],
  [1, "no network got another organization's text", (r) => r.received.push({ org: "x", text: "m-2" })],
  [1, "every request is answered", (r) => r.requests.push({ what: "save", ms: 35_001, status: 200 })],
  [1, "every request is answered", (r) => r.requests.push({ what: "save", ms: 10, status: 0 })],
  [1, "every request is answered", (r) => r.requests.push({ what: "save", ms: 10, status: 0, cut: true })],
  [
    1,
    "every request is answered",
    (r) => Object.assign(r.load.scenarios.browsing.stages[2], { unanswered: 1 }),
  ],
  [1, "every request is answered", (r) => Object.assign(r.load.scenarios.browsing.stages[5], { late: 1 })],
  [1, "browsing back to normal", slowUntilTheEnd],
  [1, "browsing back to normal", (r) => (r.load.scenarios.browsing.stages.length = 9)],
  // Back after 80 s: late in its p95 is a speed, still failing requests is a broken guarantee.
  [1, "browsing back within 60 s", (r) => slowFrom(r, 8, 16)],
  [1, "browsing back to normal", (r) => failingFrom(r, 8, 16)],
  [1, "queue drained", (r) => (r.queue = [{ seconds: 299, open: { pending: 1 }, waiting: 0 }])],
  [1, "nothing left waiting to be tried again", (r) => (r.queue = [{ seconds: 299, open: {}, waiting: 25 }])],
  // A row with no samples.
  [
    1,
    "marker on one post",
    (r) => Object.assign(r, { sent: [], posts: [] }),
    ["marker received once", "a published post was received", "accepted posts are accounted for"],
  ],
  [
    1,
    "no network got another organization's text",
    (r) => (r.received = []),
    ["a published post was received"],
  ],
  [1, "no answer holds another organization's data", (r) => (r.answers = [])],
  [1, "queue drained", (r) => (r.queue = []), ["nothing left waiting to be tried again"]],
  // Two copies of each, undisturbed.
  ["two", "browsing within the limits", (r) => slow(r, 7)],
  [
    "two",
    "publishing answered within the error limit",
    (r) => (r.load.scenarios.publishing.stages[3].failureRate = 0.2),
  ],
  ["two", "each api answered", (r) => (r.apiAnswers["api-2"] = 0)],
  ["two", "every request is answered", (r) => (r.load.scenarios.browsing.stages[5].late = 1)],
  ["two", "queue drained", (r) => (r.queue = [{ seconds: 299, open: { pending: 1 }, waiting: 0 }])],
  ["two", "nothing left waiting to be tried again", (r) => (r.queue[0].waiting = 3)],
  // The fault happened.
  [1, "each api answered", (r) => (r.apiAnswers["api-2"] = 0)],
  [1, "each worker made an attempt", (r) => (r.workerAttempts["worker-2"] = 0)],
  [1, "a stale save was refused", (r) => delete r.saves[412]],
  [1, "a save is answered 200, 409, 412 or 428", (r) => (r.saves[500] = 1)],
  [1, "one version chain", (r) => (r.versions = [1, 2, 2])],
  [2, "a lease ended while its worker was paused", (r) => (r.pauses[0].leaseEnded = false)],
  [2, "each stop and kill began a new copy", (r) => (r.restarts[5].newStart = false)],
  [2, "the balancer saw each api go", (r) => (r.restarts[0].gaugeZero = false)],
  [
    2,
    "the woken worker changed no row",
    (r) => r.pauses[1].writes.splice(4, 0, write(null, 3, { kind: "operation_attempts" })),
  ],
  [
    2,
    "the woken worker changed no row",
    (r) => r.pauses[1].writes.splice(4, 0, write("unknown_external_state", 4)),
  ],
  // Moves of the held work that raise the token: a fence that let one through would leave the token its own.
  [2, "the woken worker changed no row", (r) => r.pauses[0].writes.splice(4, 9, write("pending", 5))],
  [
    2,
    "the woken worker changed no row",
    (r) => r.pauses[0].writes.splice(4, 9, write("unknown_external_state", 5)),
  ],
  [2, "the woken worker changed no row", (r) => r.pauses[0].writes.splice(4, 9, write("published", 5))],
  [
    2,
    "the woken worker changed no row",
    (r) => r.pauses[0].writes.splice(4, 9, write("processing", 5, { own: false }), write("processing", 6)),
  ],
  [2, "the woken worker changed no row", (r) => r.pauses[0].writes.push(write("published", 3))],
  [
    2,
    "the woken worker changed no row",
    (r) => r.pauses[0].writes.push(write("reconciling", 6, { own: false }), write("published", 6)),
  ],
  [2, "no lease taken twice", (r) => r.leasedTwice.push("op-1")],
  // The paused posts are marked like any other, so a second send of one is seen here.
  [2, "marker received once", (r) => r.received.push({ org: "x", text: "again m-1" })],
  [2, "a stopped worker leaves both apis in", (r) => (r.apisDownWithWorker = 2)],
  [2, "nothing left claimed or dispatching", (r) => (r.leftOpen.dispatching = 1)],
  [2, "a clean stop leaves nothing unsettled", (r) => (r.cleanStopUnsettled = 1)],
  [3, "marker received once", (r) => r.received.push({ org: "x", text: "again m-1" })],
  [3, "each network fault met a commit in flight", (r) => (r.faults[1].arrived = false)],
  [3, "each network fault met a commit in flight", (r) => r.faults.pop()],
  [
    3,
    "an attempt ended with effect possible",
    (r) => (r.faults = r.faults.map((one) => ({ ...one, effects: ["none"] }))),
  ],
  [3, "the database was killed with every sender's commit held", (r) => (r.kill.held = 7)],
  [3, "the database was not shut down cleanly", (r) => (r.kill.logged = false)],
  [3, "every answered create is still there", (r) => r.kill.missing.push("post-9")],
  [3, "every answered create is still there", (r) => (r.kill.answered = 0)],
  [4, "queue drained", (r) => (r.queue = [{ seconds: 299, open: { pending: 1 }, waiting: 0 }])],
  [4, "nothing left waiting to be tried again", (r) => (r.queue[0].waiting = 1)],
  [4, "reads were asked under the lock", (r) => (r.hold.reads = 40)],
  [4, "nothing was published while admission was locked out", (r) => (r.hold.published = 1)],
  [4, "a request was refused 503 under the lock", (r) => (r.hold.refused = 0)],
  [4, "the connection limit was reached", (r) => (r.connectionsRefused = false)],
  [5, "no request was refused for the restore guard", (r) => (r.restoreRefusals = 6)],
  [5, "no request was refused for the restore guard", (r) => (r.restoreAnswers = {})],
  [5, "the API logged that the ledger storage could not be read", (r) => (r.storageUnread = 0)],
  [5, "some claims were given back", (r) => (r.events.givenBack = 0)],
  [5, "no claim was held past its lease of 300 s", (r) => (r.events.oldestClaimSeconds = 301)],
  [5, "no claim was held past its lease of 300 s", (r) => delete r.events.oldestClaimSeconds],
  [11, "no step of the ledger tick failed", (r) => (r.stepFailures = { admission: 1 })],
  [11, "no step of the ledger tick failed", (r) => (r.stepFailures = { notices: 2 })],
  [11, "no step of the ledger tick failed", (r) => delete r.stepFailures],
  [11, "each channel's line went out within 60 s of its rate", (r) => (r.burst.lines[0].lastSeconds = 85)],
  [11, "each channel's line went out", (r) => (r.burst.lines[0].lastSeconds = null)],
  [11, "each channel's line went out", (r) => delete r.burst.lines],
  [5, "sixty events were made", (r) => (r.events.made = 59)],
  [5, "no event ended dead without a try", (r) => r.events.deadUntried.push("event-1")],
  [
    5,
    "no event lost a try unhandled",
    (r) => r.events.lostTries.push({ id: "event-1", claims: 2, handled: 1 }),
  ],
  [5, "no event lost a try unhandled", (r) => delete r.events.lostTries],
  [5, "no effect happened twice", (r) => r.events.twice.push("export-1")],
  [6, "each flood was measured", (r) => r.floods.pop(), ["the authorize flood was held by its own limit"]],
  [6, "each flood was measured", (r) => (r.floods[1].answered = 0)],
  [6, "each flood was measured", (r) => (r.floods[2].probeCalls = 0)],
  [6, "each flood was measured", (r) => (r.floods[3].busy = null), ["authorize: busy database connections"]],
  [6, "an unknown cookie or key met the address limit", (r) => (r.floods[0].byAddress = 0)],
  [6, "the authorize flood was held by its own limit", (r) => (r.floods[3].statuses = { 302: 5990 })],
  [6, "the authorize flood was held by its own limit", (r) => (r.floods[3].byAddress = 5930)],
  [
    6,
    "the probe was never refused",
    (r) => r.probe.refused.push({ what: "session", status: 429, during: "readyz" }),
  ],
  [6, "the probe was never refused", (r) => (r.probe.answered = 0)],
  [7, "the planned requests were sent or counted as dropped", (r) => (r.spike.sent = 20_000)],
  [7, "the planned requests were sent or counted as dropped", (r) => (r.spike.planned = 0)],
  [7, "the spike drove p95 over its limit", (r) => (r.load.scenarios.spike.stages = stages().stages)],
  [8, "a thousand sockets were seen open", (r) => (r.sockets.seen = 1029)],
  [8, "the server closed the slow clients by 360 s", (r) => (r.sockets.after = 51)],
  [8, "the server closed the slow clients by 360 s", (r) => (r.sockets.after = null)],
  [8, "api and worker stayed within 1024 MiB", (r) => r.memoryMiB.push(1025)],
  [8, "api and worker stayed within 1024 MiB", (r) => (r.memoryMiB = [])],
  [14, "every refusal is 429 with Retry-After", (r) => (r.refusals[0].retryAfter = null)],
  [14, "every refusal is 429 with Retry-After", (r) => (r.refusals[1].status = 503)],
  [14, "each of the three limits refused a call", (r) => r.refusals.pop()],
  [14, "MCP tool calls were answered", (r) => (r.mcpAnswered = 0)],
  [15, "every request is answered", (r) => (r.load.scenarios.users.stages[9].late = 1)],
  [15, "no request was refused", (r) => (r.load.scenarios.users.stages[9].failureRate = 0.001)],
  [15, "no request was refused", (r) => r.signups.refused.push({ step: "sign up", status: 429 })],
  [15, "two hundred users were reached", (r) => (r.users.reached = 199)],
  [15, "every sign-up reached its first workspace", (r) => (r.signups.finished = 779)],
  [15, "every sign-up reached its first workspace", (r) => (r.signups.started = 700)],
  [11, "the backlog was planted, none of it due", (r) => (r.planted.future = 99_999)],
  [11, "the backlog was planted, none of it due", (r) => (r.planted.futureDue = 1)],
  [11, "the burst was planted", (r) => (r.planted.burst = 2999)],
  [11, "every post of the burst was published", (r) => (r.burst.published = 2999)],
  [11, "every post of the burst was published", (r) => (r.burst.missed = 1)],
  [11, "every post of the burst was published", (r) => (r.burst.failed = 1)],
  [11, "every post of the burst was published", (r) => (r.burst.received = 2999)],
  [11, "no post of the burst went out twice", (r) => r.burst.twice.push("m-3")],
  [11, "queue drained", (r) => (r.queue = [{ seconds: 299, open: { pending: 1 }, waiting: 0 }])],
  [11, "nothing left waiting to be tried again", (r) => (r.queue[0].waiting = 1)],
  [11, "the plan of an admission was read", (r) => (r.admission.plan = "")],
  [3, "every answered create is still there", (r) => (r.kill.answered = 19)],
  [
    4,
    "no call of the harness met a limit",
    (r) => r.requests.push({ what: "read posts", status: 429, ms: 5 }),
  ],
  [9, "no write was refused as the harness's own", (r) => r.disks[0].writes.push(429)],
  [16, "the request log held its rows", (r) => (r.logRows = 999_999)],
  [16, "every filtered page was read", (r) => r.pages.pop()],
  [16, "every filtered page was read", (r) => (r.pages[0].status = 503)],
  [16, "every filtered page was read", (r) => (r.pages[1].rows = 0)],
  [16, "every filtered page was read", (r) => r.refused.push({ what: "log page", status: 503 })],
  [
    16,
    "the harness stayed within each person's limit",
    (r) => r.refused.push({ what: "log page", status: 429 }),
  ],
  [
    16,
    "the harness stayed within each person's limit",
    (r) => r.refused.push({ what: "search", status: 429 }),
  ],
  [16, "at least eight searches ran at once", (r) => (r.searches.active = 7)],
  [16, "every search was answered", (r) => (r.searches.answered = 19)],
  [16, "another person was answered", (r) => (r.probe.failed = 1)],
  [16, "another person stayed within the limits", (r) => (r.probe.p95Ms = 1000)],
  [16, "another person was answered", (r) => (r.probe.answered = 0)],
  [16, "every request is answered", (r) => r.requests.push({ what: "search", ms: 10, status: 0 })],
  [17, "the rows were planted", (r) => (r.purge.tables.posts.before = 99_999)],
  [17, "the rows were planted", (r) => (r.purge.tables = {}), ["the rows fell"]],
  [17, "no statement was cancelled", (r) => r.purge.cancelled.push("canceling statement")],
  [17, "the rows fell", (r) => (r.purge.tables.operation_attempts.after = 100_000)],
  [17, "the removed workspace is gone", (r) => (r.purge.workspaceGone = false)],
  [
    17,
    "each purged table was planted with its expired rows",
    (r) => (r.expired.tables.notifications.due = 999_999),
    ["each purged table lost its expired rows and no other"],
  ],
  [
    17,
    "each purged table was planted with its expired rows",
    (r) => delete r.expired.tables.rate_buckets,
    ["each purged table lost its expired rows and no other", "purge of expired rate_buckets"],
  ],
  [
    17,
    "each purged table lost its expired rows and no other",
    (r) => (r.expired.tables.idempotency_keys.left = 6000),
  ],
  [
    17,
    "each purged table lost its expired rows and no other",
    (r) => (r.expired.tables.provider_quota_ledger.left = 999),
  ],
  [17, "purge of expired operation_attempts", (r) => (r.expired.tables.operation_attempts.seconds = null)],
  [13, "a send failed", (r) => (r.failedSends = 0)],
  [13, "each mail reached the receiver once", (r) => (r.mails[0].received = 2)],
  [13, "each mail reached the receiver once", (r) => (r.mails[1].received = 0)],
  [13, "each mail reached the receiver once", (r) => (r.mails = [])],
  [13, "no other mail ended failed", (r) => (r.mails[0].state = "failed")],
  [13, "the mail on its last try ended failed", (r) => (r.lastTry.state = "pending")],
  [10, "a thousand streams were open", (r) => (r.streams.openBefore = 999)],
  [10, "the restart closed every stream", (r) => (r.streams.closed = 990)],
  [10, "every stream is back within 120 s", (r) => (r.streams.backSeconds = 121)],
  [10, "every stream is back", (r) => (r.streams.backSeconds = null)],
  [
    18,
    "a killed copy is listed",
    (r) => (r.copies[1].killed = false),
    ["a living copy's requests are exact"],
  ],
  [18, "settled targets are exact", (r) => (r.targets.shown = 19)],
  [18, "a living copy's requests are exact", (r) => (r.copies[0].shown = 99)],
  [18, "a killed copy misses its last half minute at most", (r) => (r.copies[1].shown = 80)],
  [18, "a killed copy misses its last half minute at most", (r) => (r.copies[1].shown = 101)],
];

const LIVING = "case 18: a living copy's requests are exact";
const idle = (started) => ({ name: "api-1", started, killed: false, shown: 0, counted: 0 });
const busy = (started) => ({ name: "api-1", started, killed: false, shown: 7, counted: 7 });

test("case 18: an earlier life of a copy that answered nothing is exact", () => {
  const result = HEALTHY[18]();
  result.copies.splice(0, 1, idle(1), busy(2));
  assert.ok(!missed(judge(result)).includes(LIVING));
});

test("case 18: a copy's last life is told by its start, and must have counted something", () => {
  const result = HEALTHY[18]();
  result.copies.splice(0, 1, idle(3), busy(2));
  assert.ok(missed(judge(result)).includes(LIVING));
});

const DISK_REFUSED = "case 9: each disk refused a write as unavailable";

test("case 9: a disk where the only 503 was the load's has refused a write", () => {
  const result = HEALTHY[9]();
  Object.assign(result.disks[0], { writes: [201], loadRefused: 2 });
  const rows = judge(result);
  assert.ok(!missed(rows).includes(DISK_REFUSED));
  const counted = rows.find((one) => one.name.includes("while the database disk was full"));
  assert.equal(counted.value, 2);
});

test("case 8: the sockets open before are the fewer of those counted at the start and at the end", () => {
  const result = HEALTHY[8]();
  Object.assign(result.sockets, { start: 100, seen: 1032, after: 30 });
  assert.ok(!missed(judge(result)).includes("case 8: a thousand sockets were seen open"));
});

test("case 16: eight searches seen at one moment are enough", () => {
  const result = HEALTHY[16]();
  result.searches.active = 8;
  assert.deepEqual(missed(judge(result)), []);
});

test("case 15: the window before the users' load is judged by no row", () => {
  const result = HEALTHY[15]();
  Object.assign(result.load.scenarios.users.stages[0], {
    late: 3,
    unanswered: 1,
    failureRate: 0.5,
    p95: 9000,
  });
  const rows = judge(result);
  assert.deepEqual(missed(rows), []);
  assert.equal(rows.find((one) => one.name.includes("slowest stage")).value, 100);
});

// A load stopped early in a stage it never reached: k6 has no sample for those. `ran` is how long k6 ran, in seconds.
function stoppedEarly(result, ran) {
  const never = () => ({ ...stage(), requests: 0, p95: null, median: null, failureRate: null });
  const scenarios = Object.entries(result.load.scenarios).map(([name, one]) => [
    name,
    { stages: [...one.stages, ...Array.from({ length: 5 }, never)] },
  ]);
  result.load = {
    raw: { state: { testRunDurationMs: ran * 1000 } },
    scenarios: Object.fromEntries(scenarios),
  };
  return result;
}

for (const number of ["two", "1", "2", "3", "4", "5", "10", "13"]) {
  test(`case ${number}: the stages a stopped load never ran are not judged`, () => {
    assert.deepEqual(missed(judge(stoppedEarly(HEALTHY[number](), 200.5))), []);
  });
}

test("a stage that ran to its end and answered nothing is still judged", () => {
  assert.notDeepEqual(missed(judge(stoppedEarly(HEALTHY[3](), 250))), []);
});

// Under 100 requests a window's p95 is one of its few slowest, so its median is judged in its place.
function smallWindows(result, at, figures) {
  for (const one of result.load.scenarios.publishing.stages) one.requests = 20;
  for (let stageAt = at; stageAt < 20; stageAt += 1)
    Object.assign(result.load.scenarios.publishing.stages[stageAt], figures);
  return judge(result);
}

test("a small window slow only in its p95 is not slow, before the fault or after it", () => {
  assert.deepEqual(missed(smallWindows(HEALTHY[1](), 0, { p95: 900 })), []);
});

test("a small window slow in its median is slow, and so is one with a failed request", () => {
  // Never back, so there is no recovery point to take a tail from either.
  const rows = ["case 1: publishing back to normal", "case 1: publishing tail was judged"];
  assert.deepEqual(missed(smallWindows(HEALTHY[1](), 8, { median: 900 })), rows);
  assert.deepEqual(missed(smallWindows(HEALTHY[1](), 8, { failureRate: 0.05 })), rows);
});

const SLOW_TAIL = "tail within the limits";
const NO_TAIL = "tail was judged";
const TAILS = [
  {
    why: "one request in ten slow after the recovery point",
    number: 1,
    at: 8,
    figures: { slow: 2 },
    row: SLOW_TAIL,
  },
  {
    why: "slow requests over the whole of an undisturbed run",
    number: "two",
    at: 0,
    figures: { slow: 2 },
    row: SLOW_TAIL,
  },
  {
    why: "too few requests after the recovery point",
    number: 1,
    at: 8,
    figures: { requests: 4 },
    row: NO_TAIL,
  },
  { why: "slow requests were not counted", number: 1, at: 8, figures: { slow: undefined }, row: NO_TAIL },
  {
    why: "the count of slow requests is no number",
    number: 1,
    at: 8,
    figures: { slow: Number.NaN },
    row: NO_TAIL,
  },
];

for (const row of TAILS) {
  test(`the tail of small windows is not passed: ${row.why}`, () => {
    const rows = smallWindows(HEALTHY[row.number](), row.at, row.figures);
    const names = [`case ${row.number}: publishing ${row.row}`];
    assert.deepEqual(missed(rows), names);
    // An unjudged tail ends the run red; a slow one is a speed.
    assert.deepEqual(
      brokenRows(rows).map((one) => one.name),
      row.row === NO_TAIL ? names : [],
    );
  });
}

test("slow requests before the recovery point are not the tail's, and large windows have no tail row", () => {
  const result = HEALTHY[1]();
  for (const one of result.load.scenarios.publishing.stages) one.requests = 20;
  for (let at = 0; at < 8; at += 1) result.load.scenarios.publishing.stages[at].slow = 5;
  assert.deepEqual(missed(judge(result)), []);
  assert.ok(judge(HEALTHY[1]()).every((one) => !one.name.includes("tail")));
});

test("a window of 100 requests is judged by its p95", () => {
  const rows = smallWindows(HEALTHY[1](), 8, { requests: 100, p95: 900 });
  assert.deepEqual(missed(rows), ["case 1: publishing back to normal"]);
});

test("each row that judges windows says by which figure", () => {
  const rows = smallWindows(HEALTHY.two(), 0, {});
  const by = (name) => rows.find((one) => one.name === `case two: ${name} within the limits`).judgedBy;
  assert.deepEqual([by("browsing"), by("publishing")], ["p95", "median"]);
  const back = smallWindows(HEALTHY[1](), 0, {}).find((one) =>
    one.name.endsWith("publishing back to normal"),
  );
  assert.equal(back.judgedBy, "median");
});

// Each of these moves takes a new fencing token by itself, so what is written under it is the woken worker's own claim.
const OWN_MOVES = [
  { why: "hands an operation with no read-back to a person", moves: [["needs_human", 5]] },
  {
    why: "publishes on the network's own late receipt",
    moves: [
      ["needs_human", 5],
      ["published", 6],
    ],
  },
];

test("case 2: a drain of its own hold and its own poll claim are no stale writes", () => {
  const histories = [
    [earlier("pending", 2, false), earlier("claimed", 3), write("pending", 4)],
    [
      ...held(),
      earlier("processing", 4, false),
      write("processing", 5, { leased: true }),
      write("published", 5),
    ],
  ];
  for (const writes of histories) {
    const result = HEALTHY[2]();
    for (const pause of result.pauses) pause.writes = writes;
    assert.deepEqual(missed(judge(result)), []);
  }
});

for (const row of OWN_MOVES) {
  test(`case 2: a woken worker that ${row.why} changed no row it did not claim`, () => {
    const result = HEALTHY[2]();
    for (const pause of result.pauses)
      pause.writes = [...held(), ...row.moves.map(([state, token]) => write(state, token))];
    assert.deepEqual(missed(judge(result)), []);
  });
}

// The other copy swept the operation; the woken one holds the network's answer, which the product records as evidence.
const swept = (state) => [...held(), ...(state ? [earlier(state, 4, false)] : [])];
const receipt = { at: 90_000, woken: true };
const stale = (writes, held) => staleWrites({ operation: "op-1", writes, receipt: held });

for (const state of [null, "reconciling", "needs_human"]) {
  test(`case 2: publishing from ${state ?? "unknown_external_state"} on a receipt after the wake is no stale write`, () => {
    assert.deepEqual(stale([...swept(state), write("published", 4)], receipt), []);
  });
}

const NO_RECEIPT = "operations published of op-1 under token 4, with no receipt recorded after the wake";
const STALE = [
  { why: "there is no receipt", writes: [...swept(), write("published", 4)], says: NO_RECEIPT },
  {
    why: "the receipt is from before the wake",
    writes: [...swept(), write("published", 4)],
    receipt: { at: 10_000, woken: false },
    says: NO_RECEIPT,
  },
  {
    why: "the move is from dispatching under another copy's token",
    writes: [earlier("claimed", 3), earlier("dispatching", 4, false), write("published", 4)],
    receipt,
    says: "operations published of op-1 under token 4",
  },
  {
    why: "the move is from processing under another copy's token",
    writes: [...swept("processing"), write("published", 4)],
    receipt,
    says: "operations published of op-1 under token 4",
  },
  {
    why: "the move is to another state",
    writes: [...swept(), write("failed", 4)],
    receipt,
    says: "operations failed of op-1 under token 4",
  },
  {
    why: "an attempt is written under the old token",
    writes: [...swept(), write(null, 3, { kind: "operation_attempts" })],
    receipt,
    says: "operation_attempts  of op-1 under token 3",
  },
];

for (const row of STALE) {
  test(`case 2: a woken worker's write stays stale when ${row.why}`, () => {
    assert.deepEqual(stale(row.writes, row.receipt), [row.says]);
  });
}

// The rows that are speeds: missing one alone does not end a run red.
const SPEEDS = new Set([
  "another person stayed within the limits",
  "browsing within the limits",
  "browsing back within 60 s",
  "each channel's line went out within 60 s of its rate",
  "every stream is back within 120 s",
]);

for (const [number, rule, spoil, also = []] of BROKEN) {
  test(`case ${number}: "${rule}" is missed when ${spoil}`, () => {
    const result = HEALTHY[number]();
    spoil(result);
    const names = [rule, ...also].map((one) => `case ${number}: ${one}`);
    const rows = judge(result);
    assert.deepEqual(missed(rows).sort(), names.sort());
    assert.deepEqual(
      brokenRows(rows)
        .map((one) => one.name)
        .sort(),
      // A figure that was not read stays a finding, which is no broken guarantee.
      names
        .filter((name) => !SPEEDS.has(name.replace(/^case \w+: /, "")))
        .filter((name) => !rows.find((one) => one.name === name).finding)
        .sort(),
    );
  });
}

test("a status 0 on a connection the case cut passes when its retry was answered", () => {
  const result = HEALTHY[1]();
  result.requests.push({ what: "publish a post", ms: 10, status: 0, cut: true, retried: true });
  result.load.scenarios.browsing.stages[5].unanswered = 3;
  assert.deepEqual(missed(judge(result)), []);
});

test("a case run twice names which run each row belongs to", () => {
  const rows = judge({ ...HEALTHY[4](), copies: "one copy" });
  assert.ok(rows.every((one) => one.name.startsWith("case 4 with one copy: ")));
});

const figuresOf = (rows) => rows.filter((one) => one.finding).map((one) => [one.name, one.value]);

test("case 6 writes each flood's figures as findings the limit is ruled from", () => {
  const rows = judge(HEALTHY[6]());
  assert.deepEqual(figuresOf(rows).slice(3, 6), [
    ["case 6: readyz: requests answered", 5990],
    ["case 6: readyz: probe p95", 90],
    ["case 6: readyz: busy database connections", 8],
  ]);
  assert.equal(figuresOf(rows).length, 12);
});

test("case 7 writes what was dropped, given up and tried again as findings", () => {
  assert.deepEqual(figuresOf(judge(HEALTHY[7]())), [
    ["case 7: dropped iterations", 6000],
    ["case 7: requests a client gave up on", 40],
    ["case 7: second tries", 90],
  ]);
});

test("cases 11 and 16 write the delay, the admission's time and each page's time as findings", () => {
  assert.deepEqual(figuresOf(judge(HEALTHY[11]())), [
    ["case 11: publish delay of the burst, p95", 40],
    ["case 11: admission of a tick", 12],
  ]);
  assert.deepEqual(figuresOf(judge(HEALTHY[16]())), [
    ["case 16: log page of a rare caller", 1400],
    ["case 16: log page of server errors", 80],
    ["case 16: searches at once, p95", 900],
  ]);
});

const UNSTEADY = [
  ["a slow window just before the fault", (r) => slow(r, 2)],
  [
    "a failing window just before the fault",
    (r) => (r.load.scenarios.publishing.stages[3].failureRate = 0.2),
  ],
  ["an operation over a minute past its time", (r) => (r.overdue = 1)],
  ["fewer than three windows before the fault", (r) => (r.fault.began = 20)],
];

for (const [why, spoil] of UNSTEADY) {
  test(`a case is not run after ${why}`, () => {
    const result = HEALTHY[2]();
    spoil(result);
    const rows = judge(result);
    assert.deepEqual(
      rows.map((one) => [one.name, typeof one.notRun, one.pass]),
      [["case 2", "string", undefined]],
    );
  });
}
