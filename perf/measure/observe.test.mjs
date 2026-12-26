import { strict as assert } from "node:assert";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import {
  boundedServiceLog,
  logOrRefusal,
  observed,
  overlaySql,
  recordLoss,
  stackSecrets,
  startSampler,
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

const CLOSED = "Client was closed and is not queryable";
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
// A client that answers until it is closed, as the run's teardown closes it under a case still at work.
function closable() {
  const state = { closed: false };
  const query = async () => {
    if (state.closed) throw new Error(CLOSED);
    return { rows: [{}] };
  };
  return { state, query };
}

test("a sampler whose client closes says it stopped early and why, and the process goes on", async () => {
  const client = closable();
  client.state.closed = true;
  const sampler = startSampler(client, 1);
  await pause(30);
  const sampled = await sampler.stop();
  assert.deepEqual([sampled.stoppedEarly, sampled.samples], [CLOSED, 0]);
});

for (const row of [
  { why: "open to the end passes its row", closes: false, pass: true },
  { why: "closed under it keeps its file and misses its row", closes: true, pass: false },
]) {
  test(`a watched piece of work whose client is ${row.why}`, async () => {
    const client = closable();
    const written = {};
    const run = { statements: [], rows: [], freeGiB: () => 1 };
    run.write = (name, value) => Object.assign(written, { [name]: value });
    const done = await observed(run, { watch: client }, "case-17", async () => {
      client.state.closed = row.closes;
      await pause(1100);
      return "done";
    });
    assert.equal(done, "done");
    const [judged] = run.rows;
    assert.deepEqual([judged.name, judged.pass], ["case-17: the database was watched to the end", row.pass]);
    const file = written["db-case-17.json"];
    assert.equal(file.sampled.stoppedEarly, row.closes ? CLOSED : undefined);
    assert.equal(file.unread, row.closes ? CLOSED : undefined);
  });
}

test("the preloaded libraries are given to ALTER SYSTEM as two separate names", () => {
  const statement = overlaySql().find((sql) => sql.includes("shared_preload_libraries"));
  assert.equal(statement, "ALTER SYSTEM SET shared_preload_libraries = 'pg_stat_statements', 'auto_explain'");
});

test("every other overlay setting is a single quoted value", () => {
  const others = overlaySql().filter((sql) => !sql.includes("shared_preload_libraries"));
  assert.ok(others.length > 0);
  for (const sql of others) assert.match(sql, /^ALTER SYSTEM SET [\w.]+ = '[^',]+'$/);
});
