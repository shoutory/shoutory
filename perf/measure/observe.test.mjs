import { strict as assert } from "node:assert";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import {
  boundedServiceLog,
  EXPLAIN_OVERLAY,
  explainHottest,
  explainStatement,
  HOT_TABLES,
  hotTableRows,
  indexReport,
  logOrRefusal,
  OVERLAY,
  overlaySql,
  policyCounts,
  recordLoss,
  stackSecrets,
  takeAudit,
} from "./observe.mjs";

const PLANTED = "planted-session-secret-for-test-1";

test("the stack's secret values are picked by their names from its environment, and short or unrelated ones are not", () => {
  const secrets = stackSecrets({
    SHOUTORY_SESSION_SECRET: PLANTED,
    SHOUTORY_POSTGRES_PASSWORD: "planted-database-password-1",
    SHOUTORY_ACTIVE_KEY_ID: "k1-long-enough-but-an-id",
    SHOUTORY_MAIL_FROM: "Shoutory <noreply@e2e.test>",
    SHOUTORY_HMAC_PEPPER: "short",
    PATH: "/usr/bin:/bin:/usr/local/bin",
  });
  assert.deepEqual(Object.keys(secrets).sort(), ["SHOUTORY_POSTGRES_PASSWORD", "SHOUTORY_SESSION_SECRET"]);
});

test("a log that holds a secret is refused by name and form, and the value is not in the answer", () => {
  const secrets = { SHOUTORY_SESSION_SECRET: PLANTED };
  const refused = logOrRefusal(`{"msg":"started ${PLANTED}"}\n`, secrets);
  assert.match(refused, /^refused: the log holds SHOUTORY_SESSION_SECRET \(raw\)[^\n]*\n$/);
  assert.ok(!refused.includes(PLANTED));
  const clean = '{"msg":"started"}\n';
  assert.equal(logOrRefusal(clean, secrets), clean);
});

const REQUEST = '{"level":"info","requestId":"r-1","method":"GET","path":"/api/v1/workspaces","status":200}';
const FAILURE = '{"level":"error","requestId":"r-2","method":"POST","path":"/api/v1/x","status":500}';
const WORKER = '{"level":"warn","event":"retry_wait","operation":"op-1"}';

test("a service log keeps what is not an access line, the newest lines and no more than its byte bound", () => {
  const text = [REQUEST, WORKER, REQUEST, FAILURE, REQUEST].join("\n");
  assert.equal(boundedServiceLog(text, { lines: 10, bytes: 10_000 }), `${WORKER}\n${FAILURE}\n`);
  assert.equal(boundedServiceLog(text, { lines: 1, bytes: 10_000 }), `${FAILURE}\n`);
  const bounded = boundedServiceLog(text, { lines: 10, bytes: FAILURE.length + 1 });
  assert.equal(bounded, `${FAILURE}\n`);
  assert.equal(boundedServiceLog("", { lines: 10, bytes: 10 }), "");
});

// A client the server ends while it is idle emits 'error'; an emitter with no listener throws it and ends the process.
test("a connection the server ends is recorded with its message and the process goes on", () => {
  const client = new EventEmitter();
  const lost = [];
  recordLoss(client, lost, () => 1234);
  assert.doesNotThrow(() =>
    client.emit("error", new Error("terminating connection due to administrator command")),
  );
  assert.deepEqual(lost, [{ at: 1234, message: "terminating connection due to administrator command" }]);
});

// The ledger tick spends its time waiting on statements that run inside database functions, so a plan is wanted for
// every statement over 200 ms, nested ones included, not for a sample of the ones over 500 ms.
test("a diagnosis run logs each statement over 200 ms with its plan, those inside functions too", () => {
  assert.equal(OVERLAY.log_min_duration_statement, "200ms");
  assert.equal(EXPLAIN_OVERLAY["auto_explain.log_min_duration"], "200ms");
  assert.equal(EXPLAIN_OVERLAY["auto_explain.sample_rate"], "1");
  assert.equal(EXPLAIN_OVERLAY["auto_explain.log_nested_statements"], "on");
  assert.equal(EXPLAIN_OVERLAY["auto_explain.log_analyze"], "on");
  assert.equal(EXPLAIN_OVERLAY["auto_explain.log_timing"], "off");
});

// auto_explain with log_analyze instruments every statement, nested ones too, so it adds time to each: a run that is read
// for its timings leaves it out, and a diagnosis run asks for it.
test("auto_explain is loaded and configured only when the run asks for it", () => {
  const plain = overlaySql();
  assert.ok(plain.every((sql) => !sql.includes("auto_explain")));
  assert.ok(plain.includes("ALTER SYSTEM SET shared_preload_libraries = 'pg_stat_statements'"));
  const asked = overlaySql(true);
  assert.ok(asked.includes("ALTER SYSTEM SET auto_explain.log_min_duration = '200ms'"));
  assert.ok(asked.includes("ALTER SYSTEM SET pg_stat_statements.track = 'all'"));
});

// Utility statements (BEGIN, SET, COMMIT) are the most frequent calls and would crowd the heaviest planned statements out
// of the top list. https://www.postgresql.org/docs/18/pgstatstatements.html (read 2026-12-09)
test("pg_stat_statements counts every statement, nested ones too, and no utility statement", () => {
  assert.equal(OVERLAY["pg_stat_statements.track"], "all");
  assert.equal(OVERLAY["pg_stat_statements.track_utility"], "off");
});

// Planning time is what a statement spends before it runs; without this setting total_plan_time stays zero and a slow plan
// is read as a slow execution. https://www.postgresql.org/docs/18/pgstatstatements.html (read 2026-12-10)
test("pg_stat_statements also records planning time", () => {
  assert.equal(OVERLAY["pg_stat_statements.track_planning"], "on");
});

// A lock wait is logged once it lasts as long as deadlock_timeout, whose default of 1 s hides every wait under it.
// https://www.postgresql.org/docs/18/runtime-config-logging.html (read 2026-12-09)
test("a lock wait of 100 ms is logged, when it starts and when it ends", () => {
  assert.equal(OVERLAY.log_lock_waits, "on");
  assert.equal(OVERLAY.deadlock_timeout, "100ms");
});

test("the preloaded libraries are given to ALTER SYSTEM as two separate names", () => {
  const statement = overlaySql(true).find((sql) => sql.includes("shared_preload_libraries"));
  assert.equal(statement, "ALTER SYSTEM SET shared_preload_libraries = 'pg_stat_statements', 'auto_explain'");
});

test("every other overlay setting is a single quoted value", () => {
  for (const asked of [false, true]) {
    const others = overlaySql(asked).filter((sql) => !sql.includes("shared_preload_libraries"));
    assert.ok(others.length > 0);
    for (const sql of others) assert.match(sql, /^ALTER SYSTEM SET [\w.]+ = '[^',]+'$/);
  }
});

test("the policies of the definer role are counted per table and command, the table with most policies first", () => {
  const found = policyCounts([
    { name: "app.operations", cmd: "SELECT", n: 3 },
    { name: "app.workspaces", cmd: "SELECT", n: 40 },
    { name: "app.workspaces", cmd: "UPDATE", n: 58 },
    { name: "app.operations", cmd: "UPDATE", n: 2 },
  ]);
  assert.deepEqual(found, [
    { table: "app.workspaces", total: 98, commands: { SELECT: 40, UPDATE: 58 } },
    { table: "app.operations", total: 5, commands: { SELECT: 3, UPDATE: 2 } },
  ]);
});

const INDEX_ROWS = [
  { table: "app.posts", index: "posts_pkey", idx_scan: "0", bytes: "900", is_unique: true, is_primary: true },
  {
    table: "app.posts",
    index: "posts_slug_key",
    idx_scan: "0",
    bytes: "300",
    is_unique: true,
    is_primary: false,
  },
  {
    table: "app.audit_logs",
    index: "audit_logs_actor_idx",
    idx_scan: "0",
    bytes: "5000",
    is_unique: false,
    is_primary: false,
  },
  {
    table: "app.operations",
    index: "operations_variant_idx",
    idx_scan: "12",
    bytes: "700",
    is_unique: false,
    is_primary: false,
  },
];

test("indexes are listed by size, and those never scanned say whether a constraint holds them", () => {
  const report = indexReport(INDEX_ROWS);
  assert.deepEqual(
    report.bySize.map((one) => [one.index, one.scans, one.bytes]),
    [
      ["audit_logs_actor_idx", 0, 5000],
      ["posts_pkey", 0, 900],
      ["operations_variant_idx", 12, 700],
      ["posts_slug_key", 0, 300],
    ],
  );
  assert.deepEqual(
    report.unused.map((one) => [one.index, one.kind]),
    [
      ["audit_logs_actor_idx", "plain"],
      ["posts_pkey", "primary key"],
      ["posts_slug_key", "unique"],
    ],
  );
  assert.match(report.note, /unique and primary-key indexes/);
});

test("a hot table with no row in the statistics is not measured, and the hot-update share needs an update", () => {
  const rows = hotTableRows(
    [
      { name: "app.posts", n_tup_upd: "200", n_tup_hot_upd: "50", n_dead_tup: "7", n_live_tup: "900" },
      { name: "app.outbox", n_tup_upd: "0", n_tup_hot_upd: "0", n_dead_tup: "0", n_live_tup: "10" },
    ],
    ["posts", "outbox", "rate_buckets"],
  );
  assert.deepEqual(rows[0], {
    table: "posts",
    n_tup_upd: 200,
    n_tup_hot_upd: 50,
    hotShare: 0.25,
    n_dead_tup: 7,
    n_live_tup: 900,
  });
  assert.equal(rows[1].hotShare, null);
  assert.match(rows[2].notMeasured, /no such table/);
  assert.ok(HOT_TABLES.includes("notification_deliveries"));
  assert.equal(HOT_TABLES.length, 9);
});

// A scripted client: each answer is picked by the first pattern the statement matches; every statement is kept in order.
function scripted(script) {
  const seen = [];
  return {
    seen,
    async query(text) {
      seen.push(text);
      const hit = script.find(([pattern]) => pattern.test(text));
      if (hit?.[1] instanceof Error) throw hit[1];
      return { rows: hit?.[1] ?? [] };
    },
  };
}
const SAMPLES = { workspace: "00000000-0000-4000-8000-000000000001" };
const PLAN = [{ "QUERY PLAN": "Seq Scan on posts (actual time=0.010..0.020 rows=1 loops=1)" }];

const EXPLAINS = [
  {
    why: "a statement with no parameter runs as the app role and its transaction is rolled back",
    text: "SELECT 1 FROM app.posts",
    script: [[/^EXPLAIN/, PLAN]],
    check(client, found) {
      assert.deepEqual(found.plan, [PLAN[0]["QUERY PLAN"]]);
      assert.equal(client.seen[0], "BEGIN");
      assert.ok(client.seen.some((sql) => /^SET LOCAL ROLE shoutory_app$/.test(sql)));
      assert.ok(client.seen.includes("EXPLAIN (ANALYZE, BUFFERS, SUMMARY) SELECT 1 FROM app.posts"));
      assert.ok(client.seen.indexOf("ROLLBACK") > client.seen.findIndex((sql) => sql.startsWith("EXPLAIN")));
    },
  },
  {
    why: "uuid and timestamp parameters take the seed's workspace id and the clock, and the answer says so",
    text: "SELECT 1 FROM app.posts WHERE workspace_id = $1 AND due < $2",
    script: [
      [/pg_prepared_statements/, [{ types: ["uuid", "timestamp with time zone"] }]],
      [/^EXPLAIN/, PLAN],
    ],
    check(client, found) {
      assert.ok(client.seen.some((sql) => sql.startsWith("PREPARE ")));
      const executed = client.seen.find((sql) => sql.startsWith("EXPLAIN"));
      assert.match(executed, /EXECUTE \w+\('00000000-0000-4000-8000-000000000001'::uuid, now\(\)\)$/);
      assert.match(found.binding, /uuid.*workspace/);
      assert.ok(client.seen.some((sql) => /^set_config|set_config\('app\.workspace_ids'/.test(sql)));
    },
  },
  {
    why: "a parameter of a type with no seeded sample is not guessed: the type is named and nothing is run",
    text: "SELECT 1 FROM app.posts WHERE id = $1 AND n > $2",
    script: [[/pg_prepared_statements/, [{ types: ["uuid", "integer"] }]]],
    check(client, found) {
      assert.match(found.notMeasured, /integer/);
      assert.ok(!client.seen.some((sql) => sql.startsWith("EXPLAIN")));
      assert.ok(client.seen.includes("ROLLBACK"));
    },
  },
  {
    why: "a statement the server refuses is recorded with the server's words, and the transaction is rolled back",
    text: "SELECT 1 FROM app.nowhere",
    script: [[/^EXPLAIN/, new Error('relation "app.nowhere" does not exist')]],
    check(client, found) {
      assert.match(found.notMeasured, /does not exist/);
      assert.ok(client.seen.includes("ROLLBACK"));
      assert.ok(client.seen.includes("DEALLOCATE ALL"));
    },
  },
];

for (const row of EXPLAINS) {
  test(`explainStatement: ${row.why}`, async () => {
    const client = scripted(row.script);
    row.check(client, await explainStatement(client, row.text, SAMPLES));
  });
}

test("the five hottest statements are explained one by one, and one that fails does not stop the others", async () => {
  const hottest = Array.from({ length: 3 }, (_, at) => ({
    queryid: String(at),
    query: `SELECT ${at} FROM app.posts`,
    calls: String(10 - at),
  }));
  const client = scripted([
    [/pg_stat_statements/, hottest],
    [/^EXPLAIN.*SELECT 1 FROM/, new Error("boom")],
    [/^EXPLAIN/, PLAN],
  ]);
  const found = await explainHottest(client, { count: 5, samples: SAMPLES });
  assert.equal(found.length, 3);
  assert.deepEqual(
    found.map((one) => [one.queryId, one.calls, "plan" in one ? "plan" : "no plan"]),
    [
      ["0", 10, "plan"],
      ["1", 9, "no plan"],
      ["2", 8, "plan"],
    ],
  );
  assert.match(found[1].notMeasured, /boom/);
  assert.ok(client.seen.find((sql) => sql.includes("pg_stat_statements")).includes("LIMIT 5"));
});

test("each part of the audit is its own answer, and one that cannot be read says why without hiding the rest", async () => {
  const client = scripted([[/pg_policies/, new Error("permission denied for view pg_policies")]]);
  const audit = await takeAudit(client, { samples: SAMPLES });
  assert.match(audit.policies.notMeasured, /permission denied/);
  for (const part of ["indexes", "hotTables", "statements", "explain"]) {
    assert.ok("value" in audit[part], `${part} was still taken`);
  }
  assert.equal(audit.hotTables.value.length, HOT_TABLES.length);
});
