import { strict as assert } from "node:assert";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import {
  boundedServiceLog,
  EXPLAIN_OVERLAY,
  logOrRefusal,
  OVERLAY,
  overlaySql,
  recordLoss,
  stackSecrets,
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
