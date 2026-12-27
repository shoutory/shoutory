import { strict as assert } from "node:assert";
import { test } from "node:test";
import * as auditing from "./audit.mjs";
import {
  explainHottest,
  explainStatement,
  HOT_TABLES,
  hotTableRows,
  indexReport,
  policyCounts,
  takeAudit,
} from "./audit.mjs";

test("an audit that answers too late is not measured, one in time is kept", async () => {
  assert.deepEqual(await auditing.within(Promise.resolve({ policies: 1 }), 1000), { policies: 1 });
  let release;
  const never = new Promise((done) => {
    release = done;
  });
  assert.deepEqual(await auditing.within(never, 20), {
    notMeasured: "not measured: the audit gave no answer within 0.02 s",
  });
  release();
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

const index = (table, name, scans, bytes, kind = {}) => ({
  table,
  index: name,
  idx_scan: scans,
  bytes,
  is_unique: kind.unique ?? false,
  is_primary: kind.primary ?? false,
});
const INDEX_ROWS = [
  index("app.posts", "posts_pkey", "0", "900", { unique: true, primary: true }),
  index("app.posts", "posts_slug_key", "0", "300", { unique: true }),
  index("app.audit_logs", "audit_logs_actor_idx", "0", "5000"),
  index("app.operations", "operations_variant_idx", "12", "700"),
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
  const given = [];
  return {
    seen,
    given,
    async query(text, values) {
      seen.push(text);
      given.push(values);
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
      assert.ok(client.seen.some((sql) => /set_config\('app\.workspace_ids'/.test(sql)));
    },
  },
  {
    why: "a parameter of a type with no seeded sample is not guessed: the generic plan is taken and nothing is run",
    text: "SELECT 1 FROM app.posts WHERE id = $1 AND n > $2",
    script: [
      [/pg_prepared_statements/, [{ types: ["uuid", "integer"] }]],
      [/^EXPLAIN/, PLAN],
    ],
    check(client, found) {
      const explained = client.seen.filter((sql) => sql.startsWith("EXPLAIN"));
      assert.deepEqual(explained, [`EXPLAIN (GENERIC_PLAN) ${this.text}`]);
      assert.match(found.binding, /integer.*not run/);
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

test("a statement is explained under the app's session options, before the audit's own time limit", async () => {
  const client = scripted([[/^EXPLAIN/, PLAN]]);
  await explainStatement(client, "SELECT 1 FROM app.posts", SAMPLES);
  const jit = client.given.findIndex((values) => values?.[0] === "jit" && values[1] === "off");
  assert.ok(jit !== -1 && jit < client.seen.findIndex((sql) => sql.startsWith("EXPLAIN")));
  assert.ok(jit < client.seen.indexOf("SET LOCAL statement_timeout = '20s'"));
});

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
  assert.ok(client.seen.find((sql) => sql.includes("pg_stat_statements")).includes("LIMIT 20"));
});

// A statement from inside a function names the function's variables, so it cannot be planned on its own.
test("only the app's own top-level statements are asked for, and each is planned as the role that ran it", async () => {
  const one = { queryid: "1", query: "SELECT 1 FROM app.outbox", calls: "3", role: "shoutory_worker" };
  const client = scripted([
    [/pg_stat_statements/, [one]],
    [/^EXPLAIN/, PLAN],
  ]);
  await explainHottest(client, { count: 5, samples: SAMPLES });
  const asked = client.seen.find((sql) => sql.includes("pg_stat_statements"));
  assert.match(asked, /\btoplevel\b/);
  assert.match(asked, /rolname IN \('shoutory_app', 'shoutory_worker', 'shoutory_auth'\)/);
  assert.ok(client.seen.includes("SET LOCAL ROLE shoutory_worker"));
});

test("a statement that cannot be planned does not take a place: the next one is planned until the count is met", async () => {
  const hottest = [0, 1, 2, 3].map((at) => ({ queryid: String(at), query: `SELECT ${at}`, calls: "1" }));
  const client = scripted([
    [/pg_stat_statements/, hottest],
    [/^EXPLAIN.*SELECT 0$/, new Error("could not determine data type of parameter $1")],
    [/^EXPLAIN/, PLAN],
  ]);
  const found = await explainHottest(client, { count: 2, samples: SAMPLES });
  assert.deepEqual(
    found.map((entry) => [entry.queryId, "plan" in entry]),
    [
      ["0", false],
      ["1", true],
      ["2", true],
    ],
  );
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
