import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { test } from "node:test";

// The observers import the stack file, whose TypeScript imports the baseline helpers' loader hook resolves.
await import("../baseline/api-latency.mjs");
const { plantStatements } = await import("../calendar-kit.mjs");
const { SUITE_MINUTES } = await import("./phases.mjs");
const { copyFigures, leasedElsewhere, LOAD_SECONDS, receiptOf, streamClient, UNWRITTEN } = await import(
  "./stress-cases.mjs"
);
const { manifestOf } = await import("./stress-world.mjs");
const {
  allConnections,
  askForRefusals,
  EVENT_NOTES_SQL,
  eventsSeen,
  HANDLED,
  UNREAD,
  unreadLines,
  FAULT_LOAD_SECONDS,
  invite,
  lockedAdmission,
} = await import("./stress-cases-b.mjs");
const {
  atRate,
  BASE_LOAD_SECONDS,
  establishedOn,
  exchange,
  floodSummary,
  limitFigures,
  limitsOf,
  plannedArrivals,
  SEEN_GRACE_MS,
  SPIKE_STAGES,
  signUpStages,
  spikeFigures,
  USER_STAGES,
  watchSockets,
} = await import("./stress-cases-c.mjs");
const {
  besideProbe,
  burstLines,
  burstShares,
  cancelledIn,
  explained,
  failedSteps,
  filteredReads,
  LARGE_LOAD_SECONDS,
  planOf,
  receipts,
  searchesAtOnce,
  TICK_FAILED,
  watching,
} = await import("./stress-cases-d.mjs");

const { EXPIRED_TABLES, expiredCounts, expiredDue, expiredStatements, operationsFor, tableSeconds } =
  await import("./expired-rows.mjs");
const { planted } = await import("./planting.mjs");
const { settledWorkspace } = await import("./stress-cases-d.mjs");
const { createRun, phase } = await import("./phases.mjs");
const {
  heldUploads,
  LIMITS_LOAD_SECONDS,
  noSpaceSaid,
  paddedVideo,
  partsOf,
  readBack,
  serverErrors,
  throttledOf,
} = await import("./stress-cases-e.mjs");
const { FAULT_CASE_SECONDS, LOCK_REFUSED, passedRows } = await import("./stress-cases-f.mjs");

test("a video of a set size is the clip with a box after it that players skip", () => {
  const made = paddedVideo(Buffer.from("clip"), 100);
  assert.equal(made.length, 100);
  assert.equal(made.subarray(0, 4).toString(), "clip");
  assert.equal(made.readUInt32BE(4), 96);
  assert.equal(made.subarray(8, 12).toString(), "free");
});

test("an upload's parts are the file cut at the part size, each with its own digest", () => {
  const parts = partsOf(Buffer.from("abcde"), 2);
  assert.deepEqual(
    parts.map((one) => [one.number, one.body.toString()]),
    [
      [1, "ab"],
      [2, "cd"],
      [3, "e"],
    ],
  );
  assert.equal(parts[2].sha256, createHash("sha256").update("e").digest("hex"));
});

test("the periods a container was held back are read from its own count", () => {
  assert.equal(throttledOf("usage_usec 10\nnr_periods 90\nnr_throttled 41\nthrottled_usec 7\n"), 41);
  // No controller, no count: nothing can be proved from it.
  assert.equal(throttledOf("usage_usec 10\n"), null);
});

// A stack whose uploads arrive at the provider after `after` looks, one of each worker's.
function arriving(after) {
  let looks = 0;
  const holding = () => looks > after;
  return {
    slept: () => looks,
    sleep: async () => {
      looks += 1;
    },
    control: async () => ({ bluesky: { held: holding() ? 2 : 0 } }),
    client: {
      query: async () => ({
        rows: holding()
          ? [
              { client: "10.0.0.1", count: 1 },
              { client: "10.0.0.2", count: 1 },
            ]
          : [],
      }),
    },
  };
}

test("the uploads are waited for past the tick that admits the posts, and counted by worker", async () => {
  const late = arriving(100);
  assert.deepEqual(await heldUploads(late, ["p-1"]), { held: 2, workers: 2, mostByOne: 1 });
  assert.equal(late.slept(), 101);
  const never = arriving(1000);
  assert.deepEqual(await heldUploads(never, ["p-1"]), { held: 0, workers: 0, mostByOne: 0 });
  // Two looks a second for 75 seconds.
  assert.equal(never.slept(), 150);
});

test("only a copy's answers of 500 count as server errors, each with its path", () => {
  const log = [
    line(1, JSON.stringify({ msg: "request", method: "POST", path: "http://h/api/v1/a?x=1", status: 500 })),
    line(2, JSON.stringify({ msg: "request", method: "GET", path: "http://h/api/v1/b", status: 503 })),
    line(3, JSON.stringify({ msg: "something else", status: 500 })),
  ].join("\n");
  assert.deepEqual(serverErrors(log), ["POST /api/v1/a answered 500"]);
});
const {
  commitSenders,
  gaugesOf,
  heldCommit,
  logOf,
  observing,
  publishEveryMs,
  publishing,
  receivedOf,
  requestTimes,
  steadyPlan,
  underLoad,
  untilDeadline,
  WIND_DOWN_MS,
} = await import("./stress-world.mjs");

const EXPIRED = { workspace: "a-workspace", author: "an-author" };
const rowsOf = (statements, table) =>
  statements
    .filter(([sql]) => sql.startsWith(`INSERT INTO app.${table} `))
    .map(([, values]) => values.filter((value) => typeof value === "number").slice(0, 2));

test("expired rows are planted many to a statement, with a value for each place the statement names", () => {
  const statements = expiredStatements(EXPIRED, 250_000);
  for (const [sql, values] of statements) {
    const places = [...sql.matchAll(/\$(\d+)/g)].map((found) => Number(found[1]));
    assert.deepEqual(
      [...new Set(places)].sort(),
      values.map((_, at) => at + 1),
      sql,
    );
  }
  const batches = [
    [1, 100_000],
    [100_001, 200_000],
    [200_001, 250_000],
  ];
  // Attempts: the expired ones, then as many that stay, which the expired ledger rows hang from.
  assert.deepEqual(rowsOf(statements, "operation_attempts"), [...batches, ...batches]);
  assert.deepEqual(rowsOf(statements, "provider_quota_ledger"), [...batches, [1, 1000]]);
  for (const table of ["idempotency_keys", "notifications", "rate_buckets"])
    assert.deepEqual(rowsOf(statements, table), [...batches.slice(0, 2), [200_001, 251_000]], table);
  assert.equal(operationsFor(250_000), 250);
});

// The planner counts one row where none was analysed, and a join of what was just planted then grows with its square.
test("what a planting statement joins is analysed after it is planted and before the join", () => {
  const order = expiredStatements(EXPIRED, 250_000).map(([sql]) =>
    sql.startsWith("ANALYZE") ? sql : (/^INSERT INTO (app\.\w+)/.exec(sql)?.[1] ?? "UPDATE"),
  );
  assert.deepEqual(order.slice(0, 3), ["UPDATE", "ANALYZE app.operations", "app.operation_attempts"]);
  const attemptsAnalysed = order.indexOf("ANALYZE app.operation_attempts");
  assert.ok(order.lastIndexOf("app.operation_attempts") < attemptsAnalysed, order.join());
  assert.ok(attemptsAnalysed < order.indexOf("app.provider_quota_ledger"), order.join());
});

test("each planting statement says which table it plants and how many rows", () => {
  const rows = {};
  for (const [sql, , statement] of expiredStatements(EXPIRED, 250_000))
    if (!sql.startsWith("ANALYZE") && !sql.startsWith("UPDATE"))
      rows[statement.name] = (rows[statement.name] ?? 0) + statement.rows;
  assert.deepEqual(rows, {
    "app.operation_attempts": 500_000,
    "app.provider_quota_ledger": 251_000,
    "app.idempotency_keys": 251_000,
    "app.notifications": 251_000,
    "app.rate_buckets": 251_000,
  });
});

// A session that cancels the statement `slow`, as the database does past `statement_timeout`.
function planter(slow) {
  const session = { asked: [], ended: false };
  session.query = async (sql) => {
    session.asked.push(sql);
    if (sql === slow)
      throw Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" });
    return { rows: [] };
  };
  session.end = async () => {
    session.ended = true;
  };
  return { session, world: { connect: async () => session } };
}
const PLANTING = [
  ["first a", [], { name: "app.a", rows: 100_000 }],
  ["second a", [], { name: "app.a", rows: 5000 }],
  ["only b", [], { name: "app.b", rows: 7 }],
];

test("a planting statement over its limit fails with its table and its rows", async () => {
  const { session, world } = planter("second a");
  await assert.rejects(
    planted(world, PLANTING, { limitMs: 2000, log: () => undefined }),
    /planting app\.a: a statement for 5000 rows passed its limit of 2 s/,
  );
  assert.deepEqual(session.asked.slice(0, 2), ["SET statement_timeout = 2000", "first a"]);
  assert.equal(session.ended, true);
});

test("planting says each table once, with its rows and its seconds", async () => {
  const { session, world } = planter(null);
  const lines = [];
  const done = await planted(world, PLANTING, { replica: true, log: (line) => lines.push(line) });
  // The run keeps these as the machine's own speed.
  assert.equal(done.rows, 105_007);
  assert.ok(done.seconds >= 0 && done.seconds < 5);
  assert.equal(session.asked[1], "SET session_replication_role = replica");
  assert.deepEqual(
    lines.map((line) => line.replace(/\d+ s$/, "N s")),
    ["planted app.a: 105000 rows in N s", "planted app.b: 7 rows in N s"],
  );
});

// The triggers on posts write the events of a new post; a post of long ago has none left waiting.
test("a workspace of long ago is planted past the triggers, so no event waits for it", async () => {
  const sessions = [];
  const world = {
    newWorkspace: async () => ({ workspace: "w", channel: "c" }),
    client: { query: async () => ({ rows: [{ user_id: "u" }] }) },
    connect: async () => {
      const { session } = planter(null);
      sessions.push(session);
      return session;
    },
  };
  await settledWorkspace(world, "stress long ago", 1, 2, "test");
  const posting = sessions.filter((one) => one.asked.some((sql) => sql.includes("INSERT INTO app.posts")));
  assert.equal(posting.length, 1);
  assert.ok(posting[0].asked.includes("SET session_replication_role = replica"));
});

// The phase gives a case a minute short of its limit to write down what it saw.
test("a case past its time still leaves its file, the database's errors and its miss", async () => {
  const written = {};
  const run = createRun({ scale: {}, out: ".", disk: ".", freeGiB: () => 100, build: () => ({}) });
  run.write = (name, value) => Object.assign(written, { [name]: value });
  run.flush = () => undefined;
  const world = { client: { query: async () => ({ rows: [{ count: "0" }] }) } };
  const evidence = { case: 17, seen: "half" };
  const forever = () => new Promise(() => undefined);
  await phase(run, "case-17", 61 / 60, () => observing({ run, world }, "case-17", evidence, forever));
  assert.equal(written["case-17-observed.json"]?.seen, "half");
  assert.match(written["case-17-observed.json"].failed, /the case's time ran out/);
  assert.ok(written["case-17-database-errors.json"]);
  assert.deepEqual([run.phases[0].status, run.rows[0]?.pass], ["failed", false]);
});

// Hex digits padded with a digit they can hold give two numbers one key: 0xe and 0xee, padded with "e".
test("no two planted rate buckets share a key, and each is told from the app's own", () => {
  const [sql] = expiredStatements(EXPIRED, 1000).find(([one]) => one.includes("app.rate_buckets"));
  const [, mark, width] = /'(e+)' \|\| lpad\(to_hex\(n\), (\d+), '0'\)/.exec(sql) ?? [];
  assert.deepEqual([mark?.length, Number(width)], [16, 48], sql);
});

// A database that answers the retention classes and counts, noting what was asked.
function retained(asked) {
  const query = async (sql, values) => {
    asked.push([sql, values]);
    if (!sql.includes("app.retention_classes")) return { rows: [{ n: asked.length }] };
    const name = values[0];
    const rule = { event_column: `event_of(${name})`, scan_filter: "started < $1", cutoff: `before ${name}` };
    return { rows: [rule] };
  };
  return { client: { query } };
}

test("the due rows of a table are those its own retention class would remove, among the case's", async () => {
  const asked = [];
  const due = await expiredDue(retained(asked), "a-workspace");
  assert.deepEqual(Object.keys(due), EXPIRED_TABLES);
  const counts = asked.filter(([sql]) => !sql.includes("app.retention_classes"));
  for (const [at, table] of EXPIRED_TABLES.entries()) {
    const [sql, values] = counts[at];
    assert.ok(sql.includes(`FROM app.${table} WHERE`), sql);
    assert.ok(sql.includes("(started < $1)") && sql.includes(`(event_of(app.${table})) < $1`), sql);
    assert.equal(values[0], `before app.${table}`);
  }
});

test("only the case's own rows are counted, whatever the app writes beside them", async () => {
  const asked = [];
  await expiredCounts(retained(asked), "a-workspace");
  const marks = {
    idempotency_keys: "key LIKE 'stress-expired-%'",
    notifications: "level = 'stress'",
    operation_attempts: "workspace_id = $1",
    provider_quota_ledger: "provider_account_id = 'stress-expired'",
    rate_buckets: "key LIKE 'eeeeeeeeeeeeeeee%'",
  };
  for (const [at, table] of EXPIRED_TABLES.entries()) assert.ok(asked[at][0].includes(marks[table]), table);
});

test("a table's purge is timed from its last look before any row went to its first with none due left", () => {
  const due = { rows: 10 };
  const at = (second, rows) => ({ at: second * 1000, counts: { rows } });
  assert.deepEqual(tableSeconds([at(0, 15), at(5, 15), at(10, 12), at(15, 5), at(20, 5)], due), { rows: 10 });
  assert.deepEqual(tableSeconds([at(0, 15), at(5, 5)], due), { rows: 5 });
  assert.deepEqual(tableSeconds([at(0, 15), at(5, 12)], due), { rows: null });
});

test("posts are planted a thousand to a statement, each number once, with the labels made beforehand", () => {
  const plant = { workspace: "w", channel: "c", author: "a", count: 2500, from: 1, to: 60 };
  const [labels, ...batches] = plantStatements({ ...plant, labels: 2 });
  assert.match(labels, /INSERT INTO app\.labels/);
  assert.deepEqual(
    batches.map((sql) =>
      sql
        .match(/generate_series\((\d+), (\d+)\) AS n/)
        .slice(1)
        .map(Number),
    ),
    [
      [1, 1000],
      [1001, 2000],
      [2001, 2500],
    ],
  );
  assert.ok(batches.every((sql) => !sql.includes("INSERT INTO app.labels")));
  assert.equal(plantStatements({ ...plant, count: 5, labels: 0 }).length, 1);
});

// The worker sends what the frozen version holds for the target's channel; without one it ends the post unsent.
test("a planted post is frozen at its version, which names its channel in draft and resolved text", () => {
  const plant = { workspace: "w", channel: "c-1", author: "a", count: 1, labels: 0, from: 1, to: 2 };
  const [sql] = plantStatements(plant);
  assert.match(sql, /frozen_version_id\)\s+SELECT [^;]*, version_id FROM g/);
  assert.match(sql, /'draft', jsonb_build_object\('variants'/);
  assert.match(sql, /'resolved', jsonb_build_object\('variants'/);
  assert.match(sql, /'channel_id', 'c-1', 'locale', NULL, 'text'/);
  assert.match(sql, /'media', '\[\]'::jsonb/);
  assert.match(sql, /'settings', '\{\}'::jsonb/);
});

// The notices of one call of admission, cut short, as the database sent them.
const NOTICES = [
  "duration: 0.266 ms  plan:\nQuery Text: SELECT clock_timestamp()\nResult  (cost=0.00..0.01 rows=1 width=8)",
  "duration: 170.780 ms  plan:\nQuery Text: SELECT coalesce(array_agg(s.id ORDER BY s.due_at, s.id), '{}') FROM (\n" +
    "      SELECT v.id, v.due_at FOR UPDATE OF v SKIP LOCKED) AS s\n" +
    "Aggregate  (cost=2161.60..2161.61 rows=1 width=32) (actual time=170.771..170.776 rows=1.00 loops=1)\n" +
    "  Buffers: shared hit=241526",
];

test("the plan of a tick is the one of the statement that picks its posts, with its time", () => {
  const found = planOf(NOTICES, "array_agg(s.id");
  assert.equal(found.ms, 170.78);
  assert.match(found.plan, /Buffers: shared hit=241526/);
});

test("a plan that was not found keeps how many notices came and how each began", () => {
  const found = planOf(NOTICES, "no such statement");
  assert.deepEqual([found.ms, found.plan, found.notices], [null, "", 2]);
  assert.equal(found.heads[0], "duration: 0.266 ms  plan:\nQuery Text: SELECT clock_timestamp()");
  assert.match(found.heads[1], /^duration: 170\.780 ms {2}plan:\nQuery Text: SELECT coalesce/);
});

test("the statements of a plan are all reported, whatever share the server samples", async () => {
  const asked = [];
  const quiet = () => undefined;
  const session = { on: quiet, query: async (sql) => asked.push(sql), end: async () => quiet() };
  await explained({ connect: async () => session }, {}, "SELECT 'the statement'", []);
  const sampled = asked.indexOf("SET auto_explain.sample_rate = 1");
  assert.ok(sampled >= 0 && sampled < asked.indexOf("SELECT 'the statement'"), asked.join("; "));
});

// A server that answers every call with `status`, and keeps who called.
async function answering(t, status) {
  const callers = [];
  const server = createServer((request, response) => {
    callers.push(request.headers.cookie);
    response.statusCode = status;
    response.end('{"data":[1]}');
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  return { callers, publicHost: "app.test", port: server.address().port };
}

const napping = (ms) => new Promise((done) => setTimeout(done, ms));

test("each reader of the log pages is a person of its own that reads under a person's limit", async (t) => {
  const { callers, ...where } = await answering(t, 200);
  const evidence = { pages: [], requests: [], refused: [] };
  await filteredReads({ ...where, sleep: napping }, "w-1", evidence, ["a=1", "a=2"], 1);
  const calls = Map.groupBy(callers, (one) => one);
  assert.deepEqual([...calls.keys()].sort(), ["a=1", "a=2"]);
  // A person may make 20 calls a second; a reader keeps to 15, plus the two pages read first.
  for (const one of calls.values()) assert.ok(one.length >= 5 && one.length <= 19, `${one.length} calls`);
  assert.deepEqual(evidence.refused, []);
});

test("a page or a search the limit refused is kept, so that no miss of the harness passes", async (t) => {
  const { callers, ...where } = await answering(t, 429);
  const client = { query: async () => ({ rows: [{ active: 11 }] }) };
  const world = { ...where, sleep: napping, client };
  const evidence = { pages: [], requests: [], refused: [], searches: {} };
  await filteredReads(world, "w-1", evidence, ["a=1"], 0.2);
  await searchesAtOnce(world, "w-1", evidence, "a=searcher");
  const refused = Object.groupBy(evidence.refused, (one) => one.what);
  assert.ok(refused["log page"].length >= 1 && refused["log page"].every((one) => one.status === 429));
  assert.equal(refused.search.length, evidence.searches.asked);
  assert.equal(callers.filter((one) => one === "a=searcher").length, evidence.searches.asked);
});

test("a network's copies of the burst are counted, and the markers it holds twice named", () => {
  const seen = { discord: { stored: [{ text: "m-1" }, { text: "m-1" }, { text: "hello" }] } };
  assert.deepEqual(receipts(seen, ["m-1", "m-2"]), { received: 1, twice: ["m-1"] });
});

// A line of the database's log after `docker logs --timestamps`, as a statement past its time is written.
test("only the cancelled statements written since the purge began are its own", () => {
  const cancel = "UTC [1179] ERROR:  canceling statement due to statement timeout";
  const line = `2026-12-25T18:32:09.033489193Z 2026-12-25 18:32:09.033 ${cancel}`;
  const earlier = `2026-12-25T09:00:00.000000000Z 2026-12-25 09:00:00.000 ${cancel}`;
  assert.deepEqual(cancelledIn(`${line}\n${earlier}\n`, Date.parse("2026-12-25T18:00:00Z")), [line]);
});

test("a cancelled statement is found in the app's log, by a code of its own or the error's", () => {
  const at = "2026-12-25T18:32:09.033Z";
  const head = `{"level":"error","time":"${at}"`;
  const own = `${at} ${head},"step":"notices","error":"error","errorCode":"57014","msg":"ledger tick step failed"}`;
  const err = `${at} ${head},"err":{"type":"error","code":"57014","message":"stopped"},"msg":"request failed"}`;
  const other = `${at} ${head},"step":"notices","error":"error","errorCode":"57P01","msg":"ledger tick step failed"}`;
  const found = cancelledIn([own, err, other].join("\n"), Date.parse("2026-12-25T18:00:00Z"));
  assert.deepEqual(found, [own, err]);
});

test("the burst is spread evenly over the channels of one workspace, the rest over the others", () => {
  const sizes = { burst: 300, inOne: 270, channels: 4, others: 3 };
  assert.deepEqual(burstShares(sizes), { inOne: [68, 68, 67, 67], others: [10, 10, 10] });
});

test("a copy's log that could not be read whole is an error, never a shorter count", () => {
  assert.equal(logOf({ status: 0, stdout: "a line\n", stderr: "" }), "a line\n");
  const cut = { status: null, stdout: "a li", stderr: "", error: { code: "ENOBUFS" } };
  assert.throws(() => logOf(cut), /ENOBUFS/);
  assert.throws(() => logOf({ status: 1, stdout: "", stderr: "No such container" }), /No such container/);
});

test("a marked text is read on every network, and belongs to whoever owns the channel it arrived on", () => {
  const marked = (at) => `m-00000000-0000-4000-8000-00000000000${at}`;
  const leak = [
    { name: "x", network: "discord", address: "900" },
    { name: "y", network: "telegram", address: "-100" },
  ];
  const seen = {
    discord: {
      stored: [
        { externalId: "1", text: marked(1) },
        { externalId: "2", text: marked(2) },
        { externalId: "3", text: "load text" },
      ],
      channels: { 1: "900", 2: "901", 3: "901" },
    },
    telegram: { stored: [{ externalId: "t:1", text: marked(3) }], channels: { "t:1": "-100" } },
    mastodon: { stored: [{ externalId: "9", text: marked(4) }] },
  };
  assert.deepEqual(receivedOf(seen, leak), [
    { org: "x", text: marked(1) },
    { org: "discord channel 901", text: marked(2) },
    { org: "y", text: marked(3) },
    { org: "mastodon channel unknown", text: marked(4) },
  ]);
});

// A k6 that asks whether to stop, once at its start and once a moment later, and ends.
const askedTwice = {
  k6Invoke: async ({ shouldStop = async () => false }) => {
    const first = await shouldStop();
    await new Promise((done) => setTimeout(done, 20));
    return { startedAt: 1, asked: [first, await shouldStop()] };
  },
  stopK6: () => undefined,
};

// The simulator counts a request only once the gate lets it go on.
test("a held commit is seen by the gate's own count, though the network has counted no request", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response('{"data":{"id":"p"}}', { status: 201 }));
  const commit = { id: "op" };
  const world = {
    control: async () => ({ discord: { requestsSeen: 0, held: 1 } }),
    client: { query: async () => ({ rows: [commit] }) },
    sleep: async () => undefined,
  };
  const org = { name: "x", target: { workspace: "w", channel: "c" } };
  const seen = { requests: [], answers: [], sent: [], ids: { x: [] } };
  assert.equal(await heldCommit(world, seen, org), commit);
  // Its marker is one of those the markers' rules read.
  assert.equal(seen.sent.length, 1);
});

test("a paused operation's receipt is read with its time and whether it came after the wake", async () => {
  const asked = [];
  const at = new Date(90_000);
  const answering = (found) => ({
    client: { query: async (sql, values) => (asked.push({ sql, values }), { rows: found }) },
  });
  assert.deepEqual(await receiptOf(answering([{ at, woken: true }]), "op", 60_000), {
    at: 90_000,
    woken: true,
  });
  assert.equal(await receiptOf(answering([]), "op", 60_000), null);
  assert.match(asked[0].sql, /app\.operation_evidence[^;]+kind = 'accepted' AND level = 'receipt'/);
  assert.deepEqual(asked[0].values, ["op", 60]);
});

const soon = () => new Promise((done) => setTimeout(done, 20));
const leakOrg = { name: "x", target: { workspace: "w", channel: "c" } };

test("the stream of the burst case stays open while the case works, and every event it got is counted", async () => {
  const opened = [];
  const open = async () => {
    const stream = { state: { events: 2, resets: 0, ended: false }, closed: false };
    stream.close = () => {
      stream.closed = true;
    };
    opened.push(stream);
    return stream;
  };
  const record = {};
  await watching({ sleep: soon }, streamClient("w", "c", open), record, async () => {
    // The server ends the first stream: the next one is opened while the work goes on.
    opened[0].state.ended = true;
    while (opened.length < 2) await soon();
  });
  assert.deepEqual(record, { events: 4, resets: 0, reopened: 1 });
  assert.equal(opened[1].closed, true);
});

// With no handler until the case's work is over, such a failure ends the whole process.
test("a publish loop that fails while the case goes on fails the case, not the process", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response("not json", { status: 201 }));
  const seen = { requests: [], answers: [], sent: [], ids: { x: [] } };
  await assert.rejects(publishing({ leak: [leakOrg], sleep: soon }, seen, soon), SyntaxError);
});

test("a reader that fails under the held lock fails the case, not the process", async () => {
  const world = {
    connect: async () => ({ query: async () => undefined, end: async () => undefined }),
    people: async () => {
      throw new Error("the people could not be seeded");
    },
    client: { query: async () => ({ rows: [{ count: "0", at: new Date() }] }) },
    sleep: soon,
  };
  await assert.rejects(lockedAdmission(world, { requests: [] }), /could not be seeded/);
});

test("a case that stops early says why in its evidence", async () => {
  const written = {};
  const run = { write: (name, value) => Object.assign(written, { [name]: value }) };
  const work = async () => {
    throw new Error("a commit in flight did not happen");
  };
  const made = (status) => ({ what: "publish a post", status });
  const seen = { requests: [made(200), made(200), made(503)], sent: [{ accepted: true }, {}], answers: [] };
  const world = { client: { query: async () => ({ rows: [{ count: "0" }] }) } };
  await assert.rejects(observing({ run, seen, world }, "case-3", { case: 3 }, work), /in flight/);
  const file = written["case-3-observed.json"];
  assert.equal(file.failed, "a commit in flight did not happen");
  assert.deepEqual(file.requests, { "publish a post 200": 2, "publish a post 503": 1 });
  assert.deepEqual(file.sent, { made: 2, accepted: 1 });
});

const QUEUE_WAITS = [
  {
    why: "the work waits until nothing is due and unsent",
    counts: [3, 1, 0],
    want: { seconds: 10, left: 0 },
  },
  { why: "after ten minutes the work runs with what is left", counts: [4], want: { seconds: 600, left: 4 } },
];

for (const row of QUEUE_WAITS) {
  test(`before a case's load, ${row.why}`, async (t) => {
    t.mock.timers.enable({ apis: ["Date"] });
    const counts = [...row.counts];
    const asked = [];
    const client = {
      query: async (sql) => {
        asked.push(sql);
        return { rows: [{ count: String(counts.length > 1 ? counts.shift() : counts[0]) }] };
      },
    };
    const world = { client, sleep: async (ms) => t.mock.timers.tick(ms) };
    const evidence = {};
    let waited;
    await observing({ run: { write: () => undefined }, world }, "case-1", evidence, async () => {
      waited = evidence.queueWait;
    });
    assert.deepEqual(waited, row.want);
    assert.match(asked[0], /retry_wait/);
    assert.doesNotMatch(asked[0], /next_attempt_at/);
  });
}

test("a load that ends with its work is stopped its tail after the work, and no other is stopped", async () => {
  const done = () => Promise.resolve();
  const ending = await underLoad(askedTwice, "ending", 10, done, { stopAfterSeconds: 0 });
  assert.deepEqual(ending.asked, [false, true]);
  const fixed = await underLoad(askedTwice, "fixed", 10, done);
  assert.deepEqual(fixed.asked, [false, false]);
});

// Left to run its whole length, the load outlasts the phase and the cause is never printed.
test("a load whose work failed is stopped at once, and the failure is the work's", {
  timeout: 2000,
}, async () => {
  const stopped = [];
  let end;
  // A load that only a stop ends.
  const running = {
    k6Invoke: () =>
      new Promise((done) => {
        end = () => done({ startedAt: 1 });
      }),
    stopK6: (scenario) => {
      stopped.push(scenario);
      end();
    },
  };
  const failing = () => Promise.reject(new Error("the work broke"));
  await assert.rejects(underLoad(running, "failing", 10, failing), /the work broke/);
  assert.deepEqual(stopped, ["failing"]);
});

// The balancer answers 503 itself once no copy is ready, so the guard's words are read from the copy.
test("the restore guard's refusals are asked of a copy, and every answer is tallied", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const said = ["503 restore\n", "200 \n", "503 restore\n", "0 ECONNREFUSED\n"];
  const ran = [];
  const world = {
    stack: { project: "p" },
    helper: "session=1",
    targets: [{ workspace: "w" }],
    docker: (verb, ...args) => {
      if (verb === "ps") return "copy-1\n";
      ran.push([verb, args[0], args.at(-1)]);
      return said.shift();
    },
    sleep: async (ms) => t.mock.timers.tick(ms),
  };
  const evidence = { restoreRefusals: 0 };
  await askForRefusals(world, evidence, 4000);
  assert.equal(evidence.restoreRefusals, 2);
  assert.deepEqual(evidence.restoreAnswers, { "503 restore": 2, 200: 1, "0 ECONNREFUSED": 1 });
  assert.deepEqual(ran[0].slice(0, 2), ["exec", "copy-1"]);
  assert.match(ran[0][2], /127\.0\.0\.1:3000\/api\/v1\/workspaces\/w\/posts/);
});

test("the lines of both api copies that the ledger storage could not be read are counted", () => {
  const said = '{"level":50,"msg":"the ledger storage could not be read"}';
  const logs = { "copy-1": `{"msg":"request"}\n${said}\n${said}\n`, "copy-2": `${said}\n` };
  const asked = [];
  const world = {
    stack: { project: "p" },
    docker: (_verb, ...args) => (args.join(" ").includes("shoutory2") ? "copy-2\n" : "copy-1\n"),
    logsOfBoth: (id) => {
      asked.push(id);
      return logs[id];
    },
  };
  assert.equal(unreadLines(world), 3);
  assert.deepEqual(asked, ["copy-1", "copy-2"]);
});

test("a case's load is asked to leave a line for each failed request", async () => {
  let asked;
  const world = {
    k6Invoke: async (options) => {
      asked = options;
      return { startedAt: 1 };
    },
    stopK6: () => undefined,
  };
  await underLoad(world, "case1", 10, () => Promise.resolve());
  assert.equal(asked.logFailed, true);
});

// The phase's own timer only stops waiting for a case: what ends the case is that every one of its loops waits here.
test("a case is told its time is over while it waits, early enough to wind down inside its phase", async () => {
  const slept = [];
  const sleep = (ms) => new Promise((done) => setTimeout(done, ms, slept.push(ms)));
  const world = { sleep };
  const forever = async () => {
    for (;;) await world.sleep(200_000);
  };
  const deadline = Date.now() + WIND_DOWN_MS + 30;
  await assert.rejects(untilDeadline(world, deadline, forever), /time is over/);
  assert.ok(
    slept.every((ms) => ms <= 30),
    `a wait ran past the case's time: ${slept}`,
  );
  assert.equal(world.sleep, sleep);
  assert.equal(world.deadline, undefined);
});

for (const when of ["while the next case runs", "when no case runs"]) {
  test(`a cut case that waits again ${when} fails there, and a later case waits normally`, async () => {
    const world = { sleep: (ms) => new Promise((done) => setTimeout(done, ms)) };
    const goOn = Promise.withResolvers();
    let left;
    const cut = async () => {
      left = goOn.promise.then(() => world.sleep(1));
      left.catch(() => undefined);
      await new Promise((done) => setTimeout(done, 20));
      throw new Error("cut");
    };
    await assert.rejects(untilDeadline(world, Date.now() + WIND_DOWN_MS + 5, cut), /cut/);
    const waitsAgain = () => {
      goOn.resolve();
      return assert.rejects(left, /time is over/);
    };
    if (when === "when no case runs") await waitsAgain();
    await untilDeadline(world, Date.now() + WIND_DOWN_MS + 60_000, async () => {
      if (when === "while the next case runs") await waitsAgain();
      await world.sleep(1);
    });
  });
}

test("a load still running when its case's time is over is stopped", async () => {
  const world = { ...askedTwice, deadline: Date.now() };
  const load = await underLoad(world, "over", 10, () => Promise.resolve());
  assert.deepEqual(load.asked, [true, true]);
});

// A worker has as many commits in flight as its provider's manifest allows, so no more can be held.
test("the senders whose commits the killed database waits for are the manifest's, on every worker", () => {
  assert.equal(commitSenders("discord"), 8);
});

// Faster than its channel's own limit, an organization of the leak check only piles up posts that no case can drain.
test("each organization of the leak check publishes under its own network's limit", async (t) => {
  assert.equal(publishEveryMs("telegram"), 4000);
  assert.equal(publishEveryMs("discord"), 1000);
  t.mock.method(globalThis, "fetch", async () => new Response('{"data":{"id":"p"}}', { status: 201 }));
  const waits = [];
  const sleep = (ms) => {
    waits.push(ms);
    return soon();
  };
  const seen = { requests: [], answers: [], sent: [], ids: { x: [] } };
  await publishing({ leak: [{ ...leakOrg, everyMs: 4000 }], sleep }, seen, soon);
  assert.ok(waits[0] > 3000 && waits[0] <= 4000, `waited ${waits[0]} ms`);
});

// A case's limit holds its load at its longest, then its queue's drain (5 minutes) and k6's start and end (1), once for
// each pass, and at the end the wind-down it is told to stop for. A case that follows another also waits, before each
// pass, for the queue it was left.
const FAULTS = Object.keys(FAULT_CASE_SECONDS);
const DRAINED = new Set(["two", "case1", "case2", "case3", "case4", "case11", "case9", ...FAULTS]);
const FIRST = new Set(["two", "case3", "case6", "case11", "case9", "caseF1"]);
const TWO_SECONDS = { full: 600, smoke: 60 };
const LOADS = {
  ...LOAD_SECONDS,
  ...FAULT_LOAD_SECONDS,
  ...BASE_LOAD_SECONDS,
  ...LARGE_LOAD_SECONDS,
  ...LIMITS_LOAD_SECONDS,
  ...FAULT_CASE_SECONDS,
};

// The cases with no load of their own: case 18 waits for the copies to report, on the base stack after the killed one
// is ready again, and case 16 reads a log it plants.
const UNLOADED = {
  "stress-a": { case18: 95 },
  "stress-c": { case18: 120 + 95 },
  "stress-d": { case16: 600 + 30 },
  // Case 12 waits for the queue, for its video to be ready and for each of its two passes to publish.
  "stress-e": { case12: 600 + 300 + 2 * 600 },
};

// Case 17 waits for the queue, plants (its full run plants 1.1 million posts in 40 minutes and the expired rows in 5),
// waits once for the expired rows and once for each of its two removed workspaces.
const PURGE_CASE_SECONDS = {
  full: 600 + 2400 + 300 + 2400 + 2 * 2400,
  smoke: 600 + 60 + 300 + 2 * 600,
};

function caseSeconds(suite, name, scale) {
  if (name === "case17") return PURGE_CASE_SECONDS[scale] + WIND_DOWN_MS / 1000;
  const waits = UNLOADED[suite]?.[name];
  if (waits !== undefined) return waits + WIND_DOWN_MS / 1000;
  const load = name === "two" ? TWO_SECONDS[scale] : LOADS[name];
  const pass = (FIRST.has(name) ? 0 : 600) + load + (DRAINED.has(name) ? 300 : 0) + 60;
  return (name === "case4" ? 2 : 1) * pass + WIND_DOWN_MS / 1000;
}

const casesOf = (suite) =>
  Object.entries(SUITE_MINUTES[suite]).flatMap(([scale, minutes]) =>
    Object.entries(minutes)
      .filter(([name]) => name !== "setup")
      .map(([name, allowed]) => ({ suite, scale, name, allowed })),
  );

test("each stress case's limit covers its parts, at both scales", () => {
  const short = ["stress-a", "stress-b", "stress-c", "stress-d", "stress-e", "stress-f"]
    .flatMap(casesOf)
    .filter((one) => !(one.allowed * 60 >= caseSeconds(one.suite, one.name, one.scale)));
  assert.deepEqual(short, []);
});

const line = (second, body) => `2026-01-01T00:00:${String(second).padStart(2, "0")}.000000000Z ${body}`;
// The app's request line as it logs it: `path` is the whole URL, without its query.
const request = (path) =>
  JSON.stringify({
    level: "info",
    time: "2026-01-01T00:00:00.000Z",
    requestId: "d8be8d8d-8061-4d2a-9399-3832f145ed42",
    method: "GET",
    path: `http://127.0.0.1:3000${path}`,
    status: 200,
    msg: "request",
  });
const at = (second) => Date.parse(`2026-01-01T00:00:${String(second).padStart(2, "0")}.000Z`);

test("a copy's counted requests are those of the API and the agents, never a health check or another line", () => {
  const log = [
    line(1, request("/api/v1/workspaces")),
    line(2, request("/readyz")),
    line(3, request("/mcp")),
    line(4, JSON.stringify({ msg: "this copy's report failed", path: "/api/x" })),
    "a line that is not the app's",
  ].join("\n");
  assert.deepEqual(requestTimes(log), [at(1), at(3)]);
});

test("the balancer's figure is read for each copy, by its service", () => {
  const metrics = [
    "# TYPE caddy_reverse_proxy_upstreams_healthy gauge",
    'caddy_reverse_proxy_upstreams_healthy{upstream="shoutory2:3000"} 0',
    'caddy_reverse_proxy_upstreams_healthy{upstream="shoutory:3000"} 1',
  ].join("\n");
  assert.deepEqual(gaugesOf(metrics), { shoutory2: 0, shoutory: 1 });
});

test("each copy is counted over its own life, and one replaced with no sign-off was killed", () => {
  const rows = [
    { name: "api-1", started_at: new Date(at(0)), stopped_at: new Date(at(9)), shown: 2 },
    { name: "api-1", started_at: new Date(at(10)), stopped_at: null, shown: 1 },
    { name: "api-1", started_at: new Date(at(50)), stopped_at: null, shown: 1 },
  ];
  const times = [at(1), at(2), at(11), at(45), at(55)];
  assert.deepEqual(
    copyFigures(rows, () => times),
    [
      { name: "api-1", started: at(0), killed: false, shown: 2, counted: 2, lastHalfMinute: 2 },
      { name: "api-1", started: at(10), killed: true, shown: 1, counted: 2, lastHalfMinute: 1 },
      { name: "api-1", started: at(50), killed: false, shown: 1, counted: 1, lastHalfMinute: 1 },
    ],
  );
});

const noted = (id, kind, seconds) => ({ id, kind, at: new Date(seconds * 1000) });

// What the database noted of one planted event, "e", whose export is "x", and what the workers logged.
const EVENTS = [
  {
    why: "ended at its first claim",
    notes: [noted("e", "claimed", 0), noted("x", "ready", 20), noted("e", "done", 40)],
    logs: "",
    seen: { deadUntried: [], twice: [], oldestClaimSeconds: 40 },
  },
  {
    why: "was claimed again while it was still held",
    notes: [noted("e", "claimed", 0), noted("e", "claimed", 310), noted("e", "done", 320)],
    logs: "",
    seen: { deadUntried: [], twice: [], oldestClaimSeconds: 310, lost: [2, 1] },
  },
  {
    why: "is still in its first claim",
    notes: [noted("e", "claimed", 0)],
    logs: "",
    seen: { deadUntried: [], twice: [], oldestClaimSeconds: 0, open: 1 },
  },
  {
    why: "had every try logged by the worker that made it",
    notes: [noted("e", "claimed", 0), noted("e", "claimed", 301), noted("e", "dead", 700)],
    logs: 'outbox handler failed {"id":"e"}\noutbox claim was lost before the mark {"id":"e"}',
    seen: { deadUntried: [], twice: [], oldestClaimSeconds: 0 },
  },
  {
    why: "failed, waited its lease out and ended dead",
    notes: [noted("e", "claimed", 0), noted("e", "claimed", 301), noted("e", "dead", 700)],
    logs: 'outbox handler failed {"id":"e"}',
    seen: { deadUntried: [], twice: [], oldestClaimSeconds: 0, lost: [2, 1] },
  },
  {
    why: "ended dead and no worker says it tried",
    notes: [noted("e", "claimed", 0), noted("e", "dead", 300)],
    logs: "",
    seen: { deadUntried: ["e"], twice: [], oldestClaimSeconds: 0, lost: [1, 0] },
  },
  {
    why: "made its export ready twice",
    notes: [noted("e", "claimed", 0), noted("x", "ready", 1), noted("x", "ready", 2), noted("e", "done", 3)],
    logs: "",
    seen: { deadUntried: [], twice: ["x"], oldestClaimSeconds: 3 },
  },
  {
    why: "was given back unbegun and claimed again",
    notes: [
      noted("e", "claimed", 0),
      noted("e", "returned", 5),
      noted("e", "claimed", 10),
      noted("e", "done", 12),
    ],
    logs: "",
    seen: { deadUntried: [], twice: [], oldestClaimSeconds: 5, givenBack: 1 },
  },
  {
    why: "was given back only after its lease",
    notes: [noted("e", "claimed", 0), noted("e", "returned", 400)],
    logs: "",
    seen: { deadUntried: [], twice: [], oldestClaimSeconds: 400, givenBack: 1, open: 1 },
  },
];

for (const one of EVENTS) {
  test(`an outbox event that ${one.why} is told as it was`, () => {
    const { lost, ...seen } = one.seen;
    const lostTries = lost ? [{ id: "e", claims: lost[0], handled: lost[1] }] : [];
    const want = { made: 1, givenBack: 0, open: 0, ...seen, lostTries };
    assert.deepEqual(eventsSeen([{ id: "e", export: "x" }], one.notes, one.logs), want);
  });
}

test("an event planted on its last try that is neither done nor dead is still open", () => {
  const notes = [noted("e", "claimed", 0), noted("e", "done", 40), noted("l", "claimed", 0)];
  const told = eventsSeen([{ id: "e", export: "x" }], notes, "", [{ id: "l", export: "y" }]);
  assert.equal(told.open, 1);
  assert.equal(told.made, 1);
});

test("an event planted on its last try that ended dead is not open", () => {
  const notes = [noted("e", "done", 40), noted("l", "claimed", 0), noted("l", "dead", 30)];
  const told = eventsSeen([{ id: "e", export: "x" }], notes, "", [{ id: "l", export: "y" }]);
  assert.equal(told.open, 0);
});

// The harness counts these lines of the product by their words: a reworded line would leave its rule blind.
const COUNTED_LINES = [
  [UNWRITTEN, "errors/until-reached.ts"],
  [TICK_FAILED, "jobs/ledger/tick.ts"],
  ...HANDLED.map((said) => [said, "jobs/outbox-relay.ts"]),
  [UNREAD, "restore/guard.ts"],
  ["job failed", "jobs/worker.ts"],
  ["request", "logging/logger.ts"],
];

for (const [words, file] of COUNTED_LINES) {
  test(`the product still logs "${words}", which the harness counts`, () => {
    const source = readFileSync(new URL(`../../apps/api/src/${file}`, import.meta.url), "utf8");
    assert.match(source, new RegExp(`logger\\??\\.(error|warn|info)\\([^;]*?"${words}"`));
  });
}

test("the harness's words for a lock the partition job could not take are the job's own", () => {
  const source = readFileSync(new URL("../../apps/api/src/jobs/worker.ts", import.meta.url), "utf8");
  assert.ok(LOCK_REFUSED.includes("job failed"));
  assert.ok(LOCK_REFUSED.includes('"queue":"ensure_partitions"'));
  assert.match(source, /\{ queue: "ensure_partitions", run: \(\) => ensurePartitions\(pool\) \}/);
  assert.match(source, /logged\(logger, queue,/);
});

// Docker's side can be behind the client's: the server's count still climbs after the last client connected.
const laggingReader = (counts) => {
  let at = 0;
  return () => counts[Math.min(at++, counts.length - 1)];
};
// As a real timer does, the clock moves only after what was already waiting has run.
const clock = () => {
  let now = 0;
  const sleep = async (ms) => {
    await null;
    now += ms;
  };
  return { now: () => now, sleep };
};

test("the sockets are read until a thousand over the start are seen, however late", async () => {
  const time = clock();
  const read = laggingReader([44, 500, 934, 1043, 700]);
  const held = await watchSockets({ read, ...time, start: 42, connected: Promise.resolve() });
  assert.equal(held.seen, 1043);
  assert.deepEqual(
    held.samples.map((one) => one.sockets),
    [44, 500, 934, 1043],
  );
  assert.deepEqual(
    held.samples.map((one) => one.ms),
    [0, 500, 1000, 1500],
  );
});

test("the highest count is kept when the server never takes a thousand, some seconds after the last", async () => {
  const time = clock();
  const read = laggingReader([934, 990, 700]);
  const held = await watchSockets({ read, ...time, start: 44, connected: Promise.resolve() });
  assert.equal(held.seen, 990);
  assert.equal(held.samples.at(-1).ms, SEEN_GRACE_MS);
});

test("the sockets are read on while clients are still connecting", async () => {
  const time = clock();
  let connect;
  const connected = new Promise((done) => {
    connect = done;
  });
  const reads = laggingReader([10]);
  const read = () => {
    if (time.now() === 3 * SEEN_GRACE_MS) connect();
    return reads();
  };
  const held = await watchSockets({ read, ...time, start: 0, connected });
  assert.equal(held.samples.at(-1).ms, 4 * SEEN_GRACE_MS);
});

// A relay that cannot begin a claim in its lease gives the try back, which lowers the count.
test("the database notes a claim that is given back", () => {
  assert.match(EVENT_NOTES_SQL[1], /NEW\.attempts < OLD\.attempts THEN\s+INSERT[^;]+'returned'/);
});

test("the users' load starts with a window of 50 more, which signs nobody up", () => {
  assert.deepEqual(
    USER_STAGES.map((stage) => stage.target),
    [50, 50, 50, 50, 100, 100, 100, 100, 100, 100, 200, 200, 200, 200, 200, 200],
  );
  const planned = signUpStages();
  assert.equal(planned[0].at, 1);
  assert.equal(planned.length, USER_STAGES.length - 1);
  assert.equal(
    planned.reduce((sum, one) => sum + one.perSecond * one.seconds, 0),
    750,
  );
});

test("every failed step of the ledger tick is counted by its name, those from before the case left out", () => {
  const line = (step, msg) => JSON.stringify({ level: 50, step, msg });
  const before = line("notices", "ledger tick step failed");
  const logs = [
    before,
    line("notices", "ledger tick step failed"),
    line("admission", "ledger tick step failed"),
    line("notices", "ledger tick step failed"),
    line("admission", "admitted"),
    "not a line of the app",
  ].join("\n");
  assert.deepEqual(failedSteps(logs), { notices: 3, admission: 1 });
  assert.deepEqual(failedSteps(logs, before), { notices: 2, admission: 1 });
  assert.deepEqual(failedSteps(before, before), {});
});

test("each channel's line is measured from the later of its first due time and its planting", () => {
  const channel = (over) => ({ channel: "c-1", provider: "discord", posts: 60, ...over });
  const slowest = Math.max(...manifestOf("discord").rateLimits.map((one) => one.windowSeconds / one.max));
  assert.deepEqual(
    burstLines(
      [
        channel({ first: 1000, last: 91_000 }),
        channel({ channel: "c-2", first: 30_000, last: 91_000 }),
        channel({ channel: "c-3", first: 1000, last: null }),
      ],
      10_000,
    ),
    [
      { channel: "c-1", posts: 60, lastSeconds: 81, limitSeconds: 60 * slowest },
      { channel: "c-2", posts: 60, lastSeconds: 61, limitSeconds: 60 * slowest },
      { channel: "c-3", posts: 60, lastSeconds: null, limitSeconds: 60 * slowest },
    ],
  );
});

test("a line out of order is told post by post: who was passed, and who passed", () => {
  const post = (operation, due, at) => ({ operation, due, at, started: at - 1, putBacks: [] });
  // The first of the line goes out after three that fell due later.
  const line = [post("a", 1, 50), post("b", 2, 20), post("c", 3, 30), post("d", 4, 40), post("e", 5, 60)];
  const told = passedRows(line, 2);
  assert.deepEqual(
    told.map((one) => [one.operation, one.passed]),
    [
      ["a", true],
      ["b", false],
      ["c", false],
      ["d", false],
    ],
  );
  assert.deepEqual(told[0], {
    operation: "a",
    passed: true,
    due: 1,
    commitStarted: 49,
    commitEnded: 50,
    putBack: 0,
    until: [],
  });
  assert.deepEqual(passedRows(line.slice(1), 2), []);
  const many = Array.from({ length: 30 }, (_, at) => post(`p${at}`, at, at === 0 ? 99 : at));
  assert.equal(passedRows(many, 2).length, 20);
});

test("the lease the case set back itself is not counted as taken twice", () => {
  const pauses = [
    { lease: "waited", operation: "op-1" },
    { lease: "set back", operation: "op-2" },
  ];
  assert.deepEqual(leasedElsewhere(["op-1", "op-2", "op-3"], pauses), ["op-1", "op-3"]);
});

test("a full disk's lines are counted in the logs of its own service only", () => {
  const said = "could not extend file: No space left on device";
  const logs = {
    "postgres-1": said,
    "shoutory-1": "ENOSPC: no space left on device, write",
    "shoutory2-1": "ready",
    "worker-1":
      '{"level":"error","err":{"message":"storage refused the operation: failed","cause":"ENOSPC"}}',
  };
  const world = {
    stack: { project: "p" },
    docker: (verb, ...rest) => (verb === "ps" ? `${rest.at(-1).split("=").at(-1)}-1` : `${said}\n${said}`),
    logsOfBoth: (id) => logs[id],
  };
  assert.equal(noSpaceSaid(world, "database"), 3);
  assert.equal(noSpaceSaid(world, "media"), 2);
});

// The measurement turns PostgreSQL's log collector on, so `docker logs` holds only what was said before it started.
test("a refused connection is read from the database's own log files, and only one the case itself caused", async () => {
  const taken = async (before, after) => {
    const counts = [before, after];
    return allConnections({
      stack: { project: "p" },
      docker: (verb) => (verb === "ps" ? "db" : String(counts.shift())),
      logsOfBoth: () => "",
      connect: async () => {
        throw Object.assign(new Error("sorry, too many clients already"), { code: "53300" });
      },
      sleep: async () => undefined,
    });
  };
  assert.equal(await taken(0, 3), true);
  assert.equal(await taken(3, 3), false);
});

// One person may send twenty invitations an hour, and the mail case sends more at once.
test("each invitation of the mail case starts from an empty invitation limit", async (t) => {
  const done = [];
  t.mock.method(globalThis, "fetch", async () => {
    done.push("invite");
    return new Response('{"data":{}}', { status: 201 });
  });
  const world = {
    targets: [{ workspace: "w" }],
    client: { query: async (sql) => done.push(sql) },
  };
  await invite(world, { requests: [], answers: [] }, "a@e2e.test");
  assert.deepEqual(done, ["DELETE FROM app.rate_buckets WHERE scope = 'invite'", "invite"]);
});

test("a flood sends its rate for its whole time, waiting for no answer before the next", async () => {
  let started = 0;
  const answers = await atRate(
    { sleep: async () => undefined },
    { perSecond: 25, seconds: 4, send: async () => (started += 1) },
  );
  assert.equal(answers.length, 100);
  assert.equal(started, 100);
});

test("case 16's other person reads four times a second beside the work", async (t) => {
  const server = createServer((_request, answer) => answer.end("{}"));
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  const rests = [];
  const world = {
    port: server.address().port,
    publicHost: "app.test",
    sleep: (ms) => {
      rests.push(ms);
      return new Promise((done) => setTimeout(done, 1));
    },
  };
  await besideProbe(world, { cookie: "c=1" }, { requests: [] }, async () => {
    while (rests.length === 0) await new Promise((done) => setTimeout(done, 5));
  });
  assert.deepEqual([...new Set(rests)], [250]);
});

// The `RateLimit` header as the app answered it: a refusal for the address, one for a key, and an allowed call.
const BY_ADDRESS = '"ip";a=0;w=60';
const BY_KEY = '"api_key";a=0;w=60';
const ALLOWED = '"api_key";a=18;w=60, "api_user";a=652;w=60';

test("the limits a call was refused by are those its header says are empty", () => {
  assert.deepEqual(limitsOf(BY_ADDRESS), ["ip"]);
  assert.deepEqual(limitsOf(BY_KEY), ["api_key"]);
  assert.deepEqual(limitsOf(ALLOWED), []);
  assert.deepEqual(limitsOf('"api_key";a=3;w=60, "api_user";a=0;w=60'), ["api_user"]);
  assert.deepEqual(limitsOf(undefined), []);
});

const answered = (status, ratelimit, ms = 20) => ({ status, headers: { ratelimit }, ms, text: "" });

test("a flood's figures count the address refusals, the answers and the busiest moment", () => {
  const answers = [answered(401, undefined), answered(429, BY_ADDRESS), answered(429, BY_KEY), answered(0)];
  const found = floodSummary("unknown callers", answers, [answered(200, ALLOWED, 40)], [3, 9, 4]);
  assert.deepEqual(found, {
    target: "unknown callers",
    sent: 4,
    answered: 3,
    statuses: { 0: 1, 401: 1, 429: 2 },
    byAddress: 1,
    probeCalls: 1,
    probeP95Ms: 40,
    busy: 9,
  });
  assert.equal(floodSummary("readyz", [], [], []).busy, null);
});

// Lines of the app container's own socket tables: its listening socket, one closing, one established, and one that only
// reaches port 3000 from inside.
const SOCKETS = `  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 00000000000000000000000000000000:0BB8 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000 65532        0 70692 1 0000000004f1494d 100 0 0 10 0
   1: 0000000000000000FFFF0000074D1EAC:0BB8 0000000000000000FFFF0000014D1EAC:A90A 06 00000000:00000000 03:00000E6E 00000000     0        0 0 3 00000000dc99387b
   4: 0000000000000000FFFF0000074D1EAC:0BB8 0000000000000000FFFF0000014D1EAC:DA8E 01 00000000:00000000 00:00000000 00000000 65532        0 76255 1 0000000093f8a1fa 20 4 30 10 -1
   4: 074D1EAC:8A96 054D1EAC:1538 01 00000000:00000000 00:00000000 00000000 65532        0 35338 1 0000000086b8dad9 20 4 26 10 -1
`;

test("only the established connections to the app's port are counted as held", () => {
  assert.equal(establishedOn(SOCKETS, 3000), 1);
  assert.equal(establishedOn("", 3000), 0);
});

test("the spike climbs after a minute at rest and drops at the end of its minute at the peak", () => {
  const targets = SPIKE_STAGES.map((one) => one.target);
  assert.deepEqual(targets.slice(5, 7), [10, 500]);
  assert.deepEqual(targets.slice(12, 14), [500, 10]);
});

test("the spike's plan is the area under its ramps, and a second try is not an arrival", () => {
  const stages = [
    { duration: "10s", target: 10 },
    { duration: "10s", target: 500 },
  ];
  assert.equal(plannedArrivals(stages), 55 + 2550);
  const load = {
    dropped: 7,
    stages: [
      { requests: 40, retries: 0, gaveUp: 0 },
      { requests: 90, retries: 30, gaveUp: 45 },
    ],
  };
  const { sent, dropped, gaveUp, retries } = spikeFigures(load);
  assert.deepEqual({ sent, dropped, gaveUp, retries }, { sent: 100, dropped: 7, gaveUp: 45, retries: 30 });
});

test("a tool call counts when it gave a result, and every other answer than 200 is a refusal", () => {
  const tool = { status: 200, headers: {}, text: 'data: {"result":{"content":[]}}' };
  const failed = { status: 200, headers: {}, text: 'data: {"error":{"code":-32000}}' };
  const refused = { status: 429, headers: { "retry-after": "1", ratelimit: BY_KEY }, text: "" };
  // A call that got no answer was refused nothing: the rule of unanswered requests has it.
  const lost = { status: 0, headers: {}, text: "", error: "ECONNRESET" };
  assert.deepEqual(limitFigures([refused, answered(200, ALLOWED), lost], [tool, failed, lost]), {
    mcpAnswered: 1,
    refusals: [{ status: 429, retryAfter: "1", limits: ["api_key"] }],
  });
});

test("a kept connection the server closed as it was used again is replaced, not counted unanswered", async (t) => {
  // The first request of a connection is answered; the second finds the connection gone.
  const served = new WeakSet();
  const server = createServer((request, response) => {
    if (served.has(request.socket)) return request.socket.destroy();
    served.add(request.socket);
    return response.end("kept");
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  const world = { publicHost: "app.test", port: server.address().port };
  await exchange(world, { path: "/first" });
  const second = await exchange(world, { path: "/second" });
  assert.deepEqual([second.status, second.text, second.error], [200, "kept", undefined]);
});

test("a stored file is read back byte for byte, and one that differs or is refused says so", async (t) => {
  // Bytes that are not text, as a picture's are.
  const bytes = Buffer.from([0x89, 0x50, 0xff, 0x00, 0xfe]);
  const server = createServer((request, response) => {
    if (request.method === "POST") return response.end("{}");
    if (request.url.includes("/gone/")) return response.writeHead(404).end();
    return response.end(request.url.includes("/short/") ? bytes.subarray(1) : bytes);
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  const world = {
    publicHost: "app.test",
    port: server.address().port,
    origin: "https://app.test",
    helper: "session=1",
    targets: [{ workspace: "w1" }],
  };
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const stored = ["whole", "short", "gone"].map((id) => ({ id, sha256 }));
  await readBack(world, stored);
  assert.deepEqual(
    stored.map((one) => one.read),
    ["as sent", "other bytes", "reading it answered 404"],
  );
});

test("the steady load is browsing and publishing at one rate, a stage for each window", () => {
  const plan = steadyPlan(95);
  assert.deepEqual(Object.keys(plan), ["browsing", "publishing"]);
  for (const one of Object.values(plan)) {
    assert.equal(one.stages.length, 10);
    assert.ok(one.stages.every((stage) => stage.duration === "10s" && stage.target === one.stages[0].target));
  }
});
