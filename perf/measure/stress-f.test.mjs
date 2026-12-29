import { strict as assert } from "node:assert";
import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import { test } from "node:test";
import { judge } from "./stress.mjs";
import { brokenRows } from "./summary.mjs";

await import("../baseline/api-latency.mjs");
const {
  claimedAt,
  endedFailed,
  events,
  leftRefused,
  lineDelays,
  lockRefused,
  outOfOrder,
  overRate,
  plantLines,
  rateOfLine,
  rateSeconds,
  standingFirst,
  refusalsByChannel,
  refusalWaitOver,
  signedBy,
  sinceOwnRefusal,
  worstSinceRefusal,
  standingInLine,
  timesRefused,
  unpublished,
  wear,
} = await import("./stress-cases-f.mjs");

const PUBLISHED_IN_TIME =
  "every post was published within 361 s and the network's rate of its due time and its channel's last refusal";
const ALL_PUBLISHED = "every post was published after its refusals";
const NONE_LOST = "no post ended failed and no refused post was left";

test("the rate's part of the limit is what one channel's posts of the case take at the network's rate", () => {
  const found = ["c-1", "c-1", "c-1", "c-2"].map((channel) => ({ channel }));
  assert.equal(rateSeconds(found, [{ max: 5, windowSeconds: 2 }]).toFixed(1), "1.2");
});

test("each post not published at the end is kept with its state, its refusals and its next time", () => {
  const found = [
    { operation: "o-1", state: "published", next: null },
    { operation: "o-2", state: "retry_wait", next: "2026-12-26T10:00:00.000Z" },
    { operation: "o-3", state: "failed", next: null },
  ];
  assert.deepEqual(unpublished(found, [{ operation_id: "o-2", times: 3 }]), [
    { state: "retry_wait", refusals: 3, next: "2026-12-26T10:00:00.000Z" },
    { state: "failed", refusals: 0, next: null },
  ]);
});

const refusal = (channel, seconds, operation = `load on ${channel}`, state = "published") => ({
  operation,
  channel,
  state,
  at: seconds * 1000,
});
const post = (channel, state, seconds, due = 0) => ({ channel, state, due: due * 1000, at: seconds * 1000 });
const open = (channel, due = 0) => post(channel, "pending", 0, due);
const done = (channel) => post(channel, "published", 0);

// The wait follows the latest refusal: one armed before the network stopped refusing can still land long after.
test("case F2 waits until the limit after the latest refusal is past, or every post has ended", () => {
  const at = (seconds) => ({
    found: [post("c-1", "retry_wait", 0)],
    refusals: [refusal("c-1", 0), refusal("c-1", 100)],
    now: seconds * 1000,
    limitSeconds: 362.2,
  });
  assert.equal(refusalWaitOver(at(462)), false);
  assert.equal(refusalWaitOver(at(466)), true);
  assert.equal(refusalWaitOver({ ...at(101), found: [done("c-1")] }), true);
});

const TWO = [refusal("c-1", 0), refusal("c-2", 100)];
const LEFT = [refusal("c-1", 0), refusal("c-2", 100, "load-2", "pending")];

// [case, the case's posts, the refusals, now in seconds, whether the wait is over]
const WAITS = [
  ["one line is still inside its limit", [open("c-1"), open("c-2")], TWO, 464, false],
  ["both lines are past theirs", [open("c-1"), open("c-2")], TWO, 466, true],
  ["a channel refused later holds no ended post", [open("c-1")], TWO, 366, true],
  ["a channel never refused is waited for by the due time", [open("c-3", 100)], TWO, 464, false],
  ["a channel never refused is waited for no longer than that", [open("c-3", 100)], TWO, 466, true],
  ["a post due after the last refusal is waited for by its due time", [open("c-1", 100)], TWO, 464, false],
  ["a refused post of the load is not ended and inside its limit", [done("c-1")], LEFT, 464, false],
  ["a refused post of the load is past its limit", [done("c-1")], LEFT, 466, true],
  ["every post has ended, the load's too", [done("c-1")], TWO, 101, true],
];

test("the wait lasts while a post, the case's or a refused one of the load, is inside its limit", () => {
  for (const [name, found, refusals, now, over] of WAITS) {
    assert.equal(refusalWaitOver({ found, refusals, now: now * 1000, limitSeconds: 362.2 }), over, name);
  }
});

// [case, the published posts, the refusals, the seconds judged]
const JUDGED = [
  [
    "a post behind a load post refused late is not judged late",
    [post("c-1", "published", 700)],
    [refusal("c-1", 100, "o-1"), refusal("c-1", 400)],
    300,
  ],
  [
    "a post late after its own channel's refusal is late though another channel was refused later",
    [post("c-1", "published", 400), post("c-2", "published", 420)],
    [refusal("c-1", 0), refusal("c-2", 390)],
    400,
  ],
  [
    "a refusal after a post went out does not count for it",
    [post("c-1", "published", 50, 10)],
    [refusal("c-1", 90)],
    40,
  ],
  ["a channel was never refused", [post("c-3", "published", 500)], [refusal("c-1", 90)], 500],
  [
    "a post due after the last refusal on its channel",
    [post("c-1", "published", 500, 450)],
    [refusal("c-1", 90)],
    50,
  ],
  ["a post not published is not timed", [post("c-1", "pending", 900)], [refusal("c-1", 90)], 0],
];

test("each published post is timed from the later of its due time and its channel's last refusal", () => {
  for (const [name, found, refusals, seconds] of JUDGED) {
    assert.equal(sinceOwnRefusal(found, refusals, () => 1.2).secondsAfterRefusals, seconds, name);
  }
});

// The record of a failed limit names the post the judge timed, with the refusal it was timed from.
test("the worst post is named with its operation, its channel and the refusal it is timed from", () => {
  const found = [
    { operation: "op-1", ...post("c-1", "published", 364) },
    { operation: "op-2", ...post("c-2", "published", 365) },
    { operation: "op-3", ...post("c-2", "pending", 900) },
  ];
  const refusals = [refusal("c-1", 10), refusal("c-2", 20), refusal("c-2", 500)];
  assert.deepEqual(
    worstSinceRefusal(found, refusals, () => 1.2),
    {
      operation: "op-1",
      channel: "c-1",
      due: found[0].due,
      at: found[0].at,
      refusedAt: refusals[0].at,
    },
  );
  assert.equal(
    worstSinceRefusal([found[2]], refusals, () => 1.2),
    null,
  );
});

test("the post judged is the one furthest past its own channel's rate", () => {
  const found = [post("c-1", "published", 364), post("c-2", "published", 365)];
  const rates = { "c-1": 1.2, "c-2": 4 };
  assert.deepEqual(
    sinceOwnRefusal(found, [refusal("c-1", 0), refusal("c-2", 0)], (channel) => rates[channel]),
    { secondsAfterRefusals: 364, rateSeconds: 1.2 },
  );
});

test("a channel's line holds what was due by the case's last there and not yet out at its first", () => {
  const own = [
    { channel: "c-1", due: 60_000 },
    { channel: "c-1", due: 65_000 },
  ];
  const row = (operation, due, at, state = "published", channel = "c-1") => ({
    operation,
    due,
    at,
    state,
    channel,
  });
  const line = [
    row("gone before", 10_000, 11_000),
    row("out after the first fell due", 55_000, 90_000),
    row("never sent", 62_000, null, "pending"),
    row("ended unsent", 62_000, null, "failed"),
    row("own", 65_000, 300_000),
    row("due later", 66_000, 67_000),
    row("another channel", 62_000, null, "pending", "c-2"),
  ];
  assert.deepEqual(
    standingInLine(line, own).map((one) => one.operation),
    ["out after the first fell due", "never sent", "own"],
  );
});

test("a post that took a refusal and ended failed counts, the load's too, each once", () => {
  const found = [
    { operation: "o-1", state: "failed" },
    { operation: "o-2", state: "published" },
  ];
  const taken = (operation, state) => ({ ...refusal("c-1", 1, operation), state });
  const refusals = [taken("o-1", "failed"), taken("load-1", "failed"), taken("load-1", "failed")];
  assert.equal(endedFailed(found, [...refusals, taken("load-2", "published")]), 2);
});

// [case, the state of each refused operation, how many were left]
const LEFTOVERS = [
  ["all of them ended", ["published", "failed", "missed", "needs_human"], 0],
  ["one waits and one is paused", ["pending", "paused", "published"], 2],
];

test("a refused post that has not ended is left, each once", () => {
  for (const [name, states, left] of LEFTOVERS) {
    const refusals = states.map((state, at) => refusal("c-1", 1, `load-${at}`, state));
    assert.equal(leftRefused([...refusals, ...refusals]), left, name);
  }
});

test("the refusals are counted by operation, and kept by channel with whose posts took them", () => {
  const refusals = [refusal("c-1", 5, "o-1"), refusal("c-1", 9, "load-1"), refusal("c-1", 7, "load-1")];
  assert.deepEqual(timesRefused(refusals), [
    { operation_id: "o-1", times: 1 },
    { operation_id: "load-1", times: 2 },
  ]);
  assert.deepEqual(refusalsByChannel(refusals, ["o-1"]), [
    {
      channel: "c-1",
      count: 3,
      last: new Date(9000).toISOString(),
      planted: { "o-1": 1 },
      load: { "load-1": 2 },
    },
  ]);
});

test("an event the app did not take is not counted as made", async (t) => {
  let asked = 0;
  const server = createServer((request, response) => {
    asked += 1;
    request.resume();
    response.statusCode = asked % 2 ? 201 : 429;
    response.end('{"data":{"id":"p-1"}}');
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  const where = { publicHost: "app.test", port: server.address().port };
  const world = { ...where, origin: "http://app.test", helper: "a=helper", sleep: async () => undefined };
  const target = { workspace: "w-1", channel: "c-1" };
  assert.deepEqual(await events(world, [target]), { asked: 200, made: 100 });
});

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
const underLoad = (number) => ({
  case: number,
  fault: { began: 40, ended: 80 },
  cuts: [],
  requests: [],
  overdue: 0,
  load: { scenarios: { browsing: stages(), publishing: stages() } },
});

const line = (name, asked, limitSeconds) => ({
  name,
  asked,
  published: asked,
  missed: 0,
  seenWaiting: 25,
  outOfOrder: 0,
  overRate: 0,
  unclaimed: 0,
  lastSeconds: limitSeconds,
  limitSeconds,
});

const HEALTHY = {
  F1: () => ({
    ...underLoad("F1"),
    others: { asked: 30, published: 30, latestSeconds: 4 },
    connectTimeouts: 0,
    probe: { answered: 100, unavailable: 0, refused: 0 },
    events: { asked: 50, made: 50 },
    dnsAsked: true,
    delivered: 0,
  }),
  F2: () => ({
    ...underLoad("F2"),
    posts: { asked: 60, published: 60, failed: 0, left: 0, secondsAfterRefusals: 362, rateSeconds: 1.2 },
    overRate: 0,
    unclaimed: 0,
    plantedRefusedAgain: 10,
    mostRefusals: 4,
  }),
  F3: () => ({
    ...underLoad("F3"),
    startsAfterUpload: 3,
    marked: { state: "failed", reason: "worker_stopped", claimedAfter: 0 },
    others: { asked: 20, published: 20, twice: 0 },
  }),
  F4: () => ({
    ...underLoad("F4"),
    xidListed: true,
    posts: { asked: 30, published: 30, latestSeconds: 5 },
    lagShown: true,
    uploads: { asked: 5, ready: 5, latestSecondsAfter: 20 },
    lockLogged: true,
    partitions: { dropped: 9, made: 9 },
  }),
  F5: () => ({
    ...underLoad("F5"),
    sockets: { one: 8, many: 32 },
    events: { asked: 2200, made: 2200 },
    signed: { asked: 20, received: 20, unsigned: 0, latestSeconds: 6 },
  }),
  F6: () => ({
    ...underLoad("F6"),
    lines: [line("discord", 60, 24), line("telegram", 30, 90)],
    others: { asked: 5, published: 5, latestSeconds: 8 },
  }),
  F7: () => ({
    ...underLoad("F7"),
    held: true,
    others: { asked: 20, published: 20, latestSeconds: 9 },
  }),
};

const BROKEN = [
  ["F1", "every event asked for was made", (r) => (r.events.made = 49)],
  ["F1", "the probe was never refused", (r) => (r.probe.refused = 1)],
  ["F5", "every event asked for was made", (r) => (r.events.made = 2199)],
  ["F1", "every other post was published within 60 s", (r) => (r.others.latestSeconds = 61)],
  ["F1", "every other post was published", (r) => (r.others.published = 29)],
  ["F1", "every other post was published", (r) => delete r.others.latestSeconds],
  ["F1", "no attempt at a provider ran out of time to connect", (r) => (r.connectTimeouts = 1)],
  ["F1", "the probe was never answered 503", (r) => (r.probe.unavailable = 1)],
  ["F1", "the probe was never answered 503", (r) => (r.probe.answered = 0)],
  ["F1", "the DNS server was asked for the name", (r) => (r.dnsAsked = false)],
  ["F1", "no delivery reached the name", (r) => (r.delivered = 1)],
  ["F2", NONE_LOST, (r) => (r.posts.failed = 1)],
  ["F2", NONE_LOST, (r) => (r.posts.left = 1)],
  ["F2", NONE_LOST, (r) => delete r.posts.left],
  ["F2", ALL_PUBLISHED, (r) => (r.posts.published = 59)],
  ["F2", PUBLISHED_IN_TIME, (r) => (r.posts.secondsAfterRefusals = 363)],
  ["F2", ALL_PUBLISHED, (r) => delete r.posts.rateSeconds],
  ["F2", "the network was never sent more than its rate", (r) => (r.overRate = 1)],
  ["F2", "the network was never sent more than its rate", (r) => (r.unclaimed = 1)],
  ["F2", "a post with four refusals was refused once more", (r) => (r.plantedRefusedAgain = 0)],
  ["F2", "one post was refused three times", (r) => (r.mostRefusals = 2)],
  ["F3", "the worker started anew after each held upload", (r) => (r.startsAfterUpload = 2)],
  ["F3", "the marked post ended failed and was claimed no more", (r) => (r.marked.state = "pending")],
  ["F3", "the marked post ended failed and was claimed no more", (r) => (r.marked.claimedAfter = 1)],
  [
    "F3",
    "the marked post ended failed and was claimed no more",
    (r) => (r.marked.reason = "provider_not_accepting"),
  ],
  ["F3", "the marked post ended failed and was claimed no more", (r) => delete r.marked.reason],
  ["F3", "every other post was published once", (r) => (r.others.published = 19)],
  ["F3", "every other post was published once", (r) => (r.others.twice = 1)],
  ["F4", "the open transaction was listed with its id", (r) => (r.xidListed = false)],
  ["F4", "every post was published on time", (r) => (r.posts.latestSeconds = 61)],
  ["F4", "the status page showed the outbox lag", (r) => (r.lagShown = false)],
  ["F4", "every upload was ready within 60 s of its end", (r) => (r.uploads.latestSecondsAfter = 61)],
  ["F4", "every upload was ready", (r) => (r.uploads.ready = 4)],
  ["F4", "the worker logged the lock it could not take", (r) => (r.lockLogged = false)],
  ["F4", "the dropped partitions were made again", (r) => (r.partitions.made = 8)],
  ["F4", "the dropped partitions were made again", (r) => (r.partitions = { dropped: 0, made: 0 })],
  ["F5", "the hanging receiver held its sockets", (r) => (r.sockets.one = 7)],
  ["F5", "the hanging receiver held its sockets", (r) => (r.sockets.many = 31)],
  ["F5", "every signed event arrived within 60 s", (r) => (r.signed.received = 19)],
  ["F5", "every signed event arrived within 60 s", (r) => (r.signed.latestSeconds = 61)],
  ["F5", "every delivery was signed", (r) => (r.signed.unsigned = 1)],
  ["F6", "twenty posts were seen waiting in each line", (r) => (r.lines[1].seenWaiting = 19)],
  ["F6", "each line went out in the order it fell due", (r) => (r.lines[0].outOfOrder = 1)],
  ["F6", "no line went above the network's rate", (r) => (r.lines[0].overRate = 1)],
  ["F6", "no line went above the network's rate", (r) => (r.lines[1].unclaimed = 1)],
  ["F6", "each line's last post was in time", (r) => (r.lines[0].lastSeconds = 85)],
  ["F6", "each line sent every post", (r) => (r.lines[1].missed = 1)],
  // A figure that was not read is never a pass.
  ["F6", "each line sent every post", (r) => delete r.lines[0].lastSeconds],
  ["F6", "each line sent every post", (r) => delete r.lines[0].limitSeconds],
  ["F4", "every upload was ready", (r) => delete r.uploads.latestSecondsAfter],
  ["F6", "the posts of other channels were not held up", (r) => (r.others.latestSeconds = 61)],
  ["F7", "the commit was still held when the last was out", (r) => (r.held = false)],
  ["F7", "every other post was published within 60 s", (r) => (r.others.latestSeconds = 61)],
];

const missed = (rows) => rows.filter((one) => !one.pass).map((one) => one.name);

// Every case keeps the figures of the database's log, here a quiet one read to the harness's own line.
for (const [number, healthy] of Object.entries(HEALTHY))
  HEALTHY[number] = () => ({
    databaseErrors: { lines: 0, records: 0, output: 0, readToEnd: true },
    ...healthy(),
  });

for (const [number, healthy] of Object.entries(HEALTHY)) {
  test(`case ${number}: what broke nothing passes every row`, () => {
    const rows = judge(healthy());
    assert.ok(rows.length > 2);
    assert.deepEqual(missed(rows), []);
  });
}

// The rows that are speeds. A late post in F4 and F6, and a late event in F5, are the only trace of their faults, so
// those stay guarantees.
const SPEEDS = new Set([
  "F1: every other post was published within 60 s",
  `F2: ${PUBLISHED_IN_TIME}`,
  "F4: every upload was ready within 60 s of its end",
  "F6: each line's last post was in time",
  "F7: every other post was published within 60 s",
]);

for (const [number, rule, spoil] of BROKEN) {
  test(`case ${number}: "${rule}" is missed when ${spoil}`, () => {
    const result = HEALTHY[number]();
    spoil(result);
    const rows = judge(result);
    assert.deepEqual(missed(rows), [`case ${number}: ${rule}`]);
    assert.equal(brokenRows(rows).length, SPEEDS.has(`${number}: ${rule}`) ? 0 : 1);
  });
}

test("a post is out of order when one that fell due far earlier went out after it", () => {
  const posts = (order) => order.map((at, due) => ({ due, at }));
  assert.equal(outOfOrder(posts([1, 2, 3, 4, 5]), 1), 0);
  // Two places apart at most is within two senders' reach.
  assert.equal(outOfOrder(posts([2, 1, 3, 4, 5]), 2), 0);
  assert.equal(outOfOrder(posts([4, 2, 3, 1, 5]), 2), 1);
});

// [case, places, [start of the send, its end] in the order the posts fell due, how many count]
const SENDS = [
  [
    "a send in flight together with the one five places before it, as a run recorded them",
    4,
    [
      [16_450.742, 16_456.177],
      [14_454.413, 14_461.178],
      [15_445.956, 15_450.725],
      [15_445.956, 15_452.412],
      // Not in the run's record: the post between, which passed nothing.
      [16_460, 16_465],
      [16_450.109, 16_454.835],
    ],
    0,
  ],
  [
    "one that ended before the other started",
    4,
    [
      [90, 100],
      [1, 2],
      [3, 4],
      [5, 6],
      [7, 8],
      [70, 80],
    ],
    1,
  ],
  [
    "one that ended in the very instant the other started",
    0,
    [
      [90, 100],
      [80, 90],
    ],
    1,
  ],
  [
    "one that ended a millisecond after the other started",
    0,
    [
      [90, 100],
      [80, 91],
    ],
    0,
  ],
  [
    "one that ended before a post with no recorded start ended",
    0,
    [
      [null, 100],
      [80, 95],
    ],
    1,
  ],
];

test("only a send that ended before an earlier post's own send started has passed it", () => {
  for (const [name, places, sends, counted] of SENDS) {
    const posts = sends.map(([started, at], due) => ({ due, started, at }));
    assert.equal(outOfOrder(posts, places), counted, name);
  }
});

test("a line tells the most times a post was put back and the longest a passed one waited", () => {
  const post = (started, at, ...putBacks) => ({ started, at, putBacks });
  // The first is passed at 2 000 ms and goes out at 9 000 ms; the last passes nothing.
  const posts = [post(9000, 9100, 1, 2, 3), post(1900, 2000, 1), post(3900, 4000), post(9500, 9600)];
  assert.deepEqual(lineDelays(posts), { mostPutBacks: 3, longestPassedSeconds: 7 });
  assert.deepEqual(lineDelays(posts.slice(1)), { mostPutBacks: 1, longestPassedSeconds: 0 });
});

// A send whose sender took its place as the send started, unless told otherwise.
const sends = (times) => times.map((at) => ({ at, claimed: at }));

test("a rate is broken by a send that no burst and refill since an earlier one allows", () => {
  const limits = [{ max: 2, windowSeconds: 1 }];
  assert.equal(overRate(sends([0, 500, 1000, 1500]), limits), 0);
  assert.equal(overRate(sends([0, 100, 200]), limits), 1);
});

const writes = (...list) => list.map(([at, state]) => ({ at, state }));

test("a try's claim is the first claimed write since the post last had another state", () => {
  for (const [why, list, claimed] of [
    ["two claimed rows in one try", writes([100, "pending"], [423, "claimed"], [504, "claimed"]), 423],
    ["an earlier try is not this one's", writes([100, "claimed"], [200, "pending"], [504, "claimed"]), 504],
    [
      "the state moved on before the send",
      writes([423, "claimed"], [504, "claimed"], [510, "dispatching"]),
      423,
    ],
    ["no claim recorded", writes([100, "pending"]), null],
    ["nothing recorded", null, null],
  ])
    assert.equal(claimedAt(list), claimed, why);
});

test("a span starts at the earliest claim among its sends, which may start out of claim order", () => {
  const limits = [{ max: 1, windowSeconds: 1 }];
  const first = { at: 600, claimed: 500 };
  assert.equal(overRate([first, { at: 1000, claimed: 0 }], limits), 0);
  assert.equal(overRate([first, { at: 1000, claimed: 900 }], limits), 1);
});

// The bucket counts from when a sender takes its place, the row from when the send starts.
test("the refill is counted from the first send's claim to the later send's start", () => {
  const limits = [{ max: 1, windowSeconds: 1 }];
  const later = { at: 1200, claimed: 1200 };
  assert.equal(overRate([{ at: 700, claimed: 100 }, later], limits), 0);
  assert.equal(overRate([{ at: 700, claimed: 650 }, later], limits), 1);
  assert.equal(overRate([{ at: 700, claimed: null }, later], limits), 0, "nothing is guessed for it");
});

test("a publish-now post that left before the late one is in its line, and no other post due later", () => {
  const row = (operation, due, at, priority = false) => ({
    operation,
    channel: "c-1",
    state: "published",
    due,
    at,
    priority,
  });
  const own = [row("own", 60_000, 400_000)];
  const line = [
    ...own,
    row("now, out before", 90_000, 100_000, true),
    row("now, out after", 90_000, 500_000, true),
    row("due later, out before", 90_000, 100_000),
  ];
  const rateOf = rateOfLine(line, own, [{ max: 1, windowSeconds: 2 }]);
  assert.equal(rateOf("c-1", own[0]), 4);
  assert.equal(rateOf("c-1"), 6, "for the wait, one not yet out has every publish-now post before it");
  const limit = 361 + rateOf("c-1", own[0]);
  const late = sinceOwnRefusal([{ ...own[0], at: 60_000 + (limit + 1) * 1000 }], [], rateOf);
  assert.ok(late.secondsAfterRefusals > 361 + late.rateSeconds);
});

test("the four refusals go to the post that stands first on each channel, in the claim's order", () => {
  const waiting = (operation, channel, next, priority = false, due = next) => ({
    operation,
    channel,
    priority,
    next,
    due,
  });
  assert.deepEqual(
    standingFirst([
      waiting("case", "c-1", 50),
      waiting("load, publish now", "c-1", 90, true),
      waiting("load, next earlier", "c-2", 10, false, 30),
      waiting("case 2", "c-2", 20),
      waiting("due later", "c-3", 5, false, 9),
      waiting("due first", "c-3", 5, false, 8),
    ]),
    ["load, publish now", "due first", "load, next earlier"],
  );
});

// A database whose two posts both stand untried when read; only those in `free` can still be locked afterwards.
function wearWorld(free, failing) {
  const asked = [];
  const waiting = ["o-1", "o-2"].map((operation, at) => ({
    operation,
    channel: `c-${at}`,
    next: at,
    due: at,
  }));
  const query = async (sql, values) => {
    asked.push({ sql, values });
    if (failing && sql.includes(failing)) throw new Error("the statement failed");
    if (sql.includes("SKIP LOCKED"))
      return { rows: values[0].filter((id) => free.includes(id)).map((id) => ({ id })) };
    return { rows: sql.includes("next_attempt_at") ? waiting : [] };
  };
  const said = () => asked.map((one) => one.sql.trim().split(/\s+/)[0]);
  return { world: { client: { query } }, asked, said };
}
const MADE = [{ channel: "c-0" }, { channel: "c-1" }];

test("a post claimed between the reading and the planting is left out, and the others are planted", async () => {
  const { world, asked, said } = wearWorld(["o-2"]);
  assert.deepEqual(await wear(world, MADE), ["o-2"]);
  assert.deepEqual(said(), ["BEGIN", "SELECT", "SELECT", "UPDATE", "INSERT", "COMMIT"]);
  assert.match(asked[2].sql, /state = 'pending'[\s\S]*NOT EXISTS[\s\S]*FOR UPDATE SKIP LOCKED/);
  assert.deepEqual(
    asked.slice(3, 5).map((one) => one.values),
    [[["o-2"]], [["o-2"]]],
  );
});

test("nothing is written when no chosen post is left to plant on", async () => {
  const { world, said } = wearWorld([]);
  assert.deepEqual(await wear(world, MADE), []);
  assert.deepEqual(said(), ["BEGIN", "SELECT", "SELECT", "COMMIT"]);
});

test("the planting is rolled back when a statement of it fails", async () => {
  const { world, said } = wearWorld(["o-1", "o-2"], "INSERT INTO");
  await assert.rejects(wear(world, MADE), /the statement failed/);
  assert.deepEqual(said(), ["BEGIN", "SELECT", "SELECT", "UPDATE", "INSERT", "ROLLBACK"]);
});

const BUCKET = [{ max: 5, windowSeconds: 2 }];

test("a whole burst with its refill is within the rate", () => {
  assert.equal(overRate(sends([0, 0, 0, 0, 0, 400, 800, 1200]), BUCKET), 0);
});

test("twice the rate held for ten windows is over it", () => {
  // Five a second for twenty seconds against a bucket of five that refills two and a half a second.
  const times = Array.from({ length: 100 }, (_, at) => at * 200);
  assert.equal(overRate(sends(times), BUCKET), 91);
});

test("every one of the network's limits is asked", () => {
  const limits = [
    { max: 1, windowSeconds: 1 },
    { max: 3, windowSeconds: 60 },
  ];
  assert.equal(overRate(sends([0, 1000, 2000]), limits), 0);
  assert.equal(overRate(sends([0, 1000, 2000, 3000]), limits), 1);
});

test("a refused lock of the partition job is found by its queue and message", () => {
  const line = (queue, message) =>
    `2026-12-25T21:02:39Z {"level":50,"queue":"${queue}","err":{"message":"${message}"},"msg":"job failed"}`;
  const refused = "canceling statement due to lock timeout";
  assert.ok(lockRefused(`{"msg":"request"}\n${line("ensure_partitions", refused)}\n`));
  assert.ok(!lockRefused(line("retention", refused)));
  assert.ok(!lockRefused(line("ensure_partitions", "connection terminated")));
  assert.ok(!lockRefused(`${line("ensure_partitions", "x")}\n${line("retention", refused)}`));
});

test("both lines are planted within five seconds, the other channels' posts ten seconds later", async () => {
  const targets = Array.from({ length: 8 }, (_, at) => ({ workspace: `w${at}`, channel: `c${at}` }));
  const world = { targets, leak: [{ target: targets[6] }, { target: targets[7] }] };
  const asked = [];
  const plant = async (_world, own, inSeconds, overSeconds = 1) => {
    asked.push([own.length, own[0].count, inSeconds, overSeconds]);
    return [`post-${asked.length}`];
  };
  const planted = await plantLines(world, plant);
  assert.deepEqual(asked, [
    [1, 60, 20, 5],
    [1, 30, 20, 5],
    [5, 1, 30, 1],
  ]);
  assert.deepEqual(
    planted.lines.map((one) => [one.network, one.ids, one.seenWaiting]),
    [
      ["discord", ["post-1"], 0],
      ["telegram", ["post-2"], 0],
    ],
  );
  assert.deepEqual(planted.others, ["post-3"]);
});

test("a delivery is signed by the endpoint's secret over its time and body", () => {
  const value = createHmac("sha256", "a-test-secret").update("12.{}").digest("hex");
  assert.ok(signedBy("a-test-secret", { signature: `t=12,v1=${value}`, body: "{}" }));
  assert.ok(!signedBy("another-secret", { signature: `t=12,v1=${value}`, body: "{}" }));
  assert.ok(!signedBy("a-test-secret", { signature: undefined, body: "{}" }));
});
