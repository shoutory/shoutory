import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { test } from "node:test";

// The run's setup needs a stack, so what it must do is read from its source: the body of a top-level function, from its
// declaration to the closing brace at the start of a line.
const source = readFileSync(new URL("./run.mjs", import.meta.url), "utf8");
const bodyOf = (name) => {
  const start = source.search(new RegExp(`^(?:async )?function ${name}\\(`, "m"));
  assert.notEqual(start, -1, `${name} is declared in run.mjs`);
  return source.slice(start, source.indexOf("\n}\n", start));
};

// A connected target made after the volume phase belongs to a person who reaches every copy, which the access resolution
// refuses; so every suite that loads targets makes them in its setup, with the helper person.
for (const name of ["setup", "setupSoak", "setupScale"]) {
  test(`the load targets are made in ${name}, not later`, () => {
    assert.match(bodyOf(name), /connectedTargets\(world\)/);
  });
}

// Every suite may send requests under the public name, so it is set where the stack is started.
test("setup gives the world of every suite the stack's public name", () => {
  assert.match(bodyOf("setup"), /^ {2}Object\.assign\(world, publicName\(APP_ORIGIN\)\);$/m);
});

// The stack's file is imported inside the functions that need it, so the name exists nowhere else.
test("every top-level declaration that names APP_ORIGIN imports it", () => {
  const declared = source.split(/^(?=(?:export )?(?:async )?(?:function|const) )/m);
  const lacking = declared.filter(
    (one) => /\bAPP_ORIGIN\b/.test(one) && !/\bAPP_ORIGIN\b[^}]*\} = await import\(/.test(one),
  );
  assert.deepEqual(
    lacking.map((one) => one.split("(")[0]),
    [],
  );
});

// A diagnosis run that ends healthy still has to leave the service logs to read, so the save does not wait for a failure.
test("the stack's logs are saved whether or not a phase failed, before the stack is removed", () => {
  const body = bodyOf("withStack");
  const save = body.search(/saveStackLogs\(run, world\)/);
  assert.notEqual(save, -1, "withStack saves the logs");
  assert.match(body.slice(0, save).split("\n").at(-1), /^\s*if \(world\.stack\) $/);
  assert.ok(save < body.indexOf("world.stack?.down()"), "and before the stack goes down");
});

// A database that no longer answers must cost the audit only, never the logs that say why or the stack's removal.
test("the logs are saved before the audit, whose connection and whole run are both bounded", () => {
  const body = bodyOf("withStack");
  assert.ok(body.indexOf("saveStackLogs(run, world)") < body.indexOf("saveAudit(run, world)"));
  assert.match(source, /^const connect = async [^\n]*\n(?: {2}[^\n]*\n)*? {2}[^\n]*connectionTimeoutMillis/m);
  assert.match(bodyOf("saveAudit"), /run\.audit = await within\(taken\(\), AUDIT_LIMIT_MS\)/);
});

test("the database overlay turns auto_explain on only when the explain input is on", () => {
  assert.match(bodyOf("applyOverlay"), /overlaySql\(process\.env\.EXPLAIN === "on"\)/);
});

test("the database's slow statements and lock waits are kept in their own bounded, secret-checked file", () => {
  const body = bodyOf("saveSlowStatements");
  assert.match(body, /duration: /, "the lines that carry a duration are taken");
  assert.match(body, /still waiting for/, "and the line that starts a lock wait");
  assert.match(body, /acquired/, "and the line that ends it");
  assert.match(body, /database-slow\.log/);
  assert.match(body, /boundedServiceLog\([^)]*SERVICE_LOG_BOUND\)/);
  assert.match(body, /logOrRefusal\(/);
  assert.match(body, /run\.rows\.push\(\.\.\.commitWaitRows\(/, "and counted in the summary");
  assert.match(bodyOf("saveStackLogs"), /saveSlowStatements\(/);
});

// The per-phase lists hold the ten heaviest statements and are reset at each phase, so the statement that costs the ledger
// tick its time can fall out of both.
test("the heaviest hundred statements of the run are written before the stack stops, behind the secret check", () => {
  const body = bodyOf("saveStatementTotals");
  assert.match(
    body,
    /ORDER BY pg_stat_statements\.total_exec_time \+ pg_stat_statements\.total_plan_time DESC LIMIT 100/,
  );
  for (const column of ["calls", "mean_exec_time", "total_plan_time", "plans", "shared_blks_read"])
    assert.match(body, new RegExp(column), `the file carries ${column}`);
  assert.match(body, /pg-stat-statements\.json/);
  assert.match(body, /logOrRefusal\(/);
  assert.match(bodyOf("saveStackLogs"), /saveStatementTotals\(/);
});

// The audit reads cumulative statistics, which the stack's removal ends, and what it holds reaches the public summary.
test("the database audit is taken before the stack goes, on a connection of its own, behind the secret check", () => {
  const body = bodyOf("withStack");
  const audit = body.search(/saveAudit\(run, world\)/);
  assert.notEqual(audit, -1, "withStack takes the audit");
  assert.match(body.slice(0, audit).split("\n").at(-1), /^\s*if \(world\.stack\) await $/);
  assert.ok(audit < body.indexOf("world.stack?.down()"));
  const taker = bodyOf("saveAudit");
  // The stress suites have a `world.connect` of their own, by role, so the run's helper is called.
  assert.match(
    taker,
    /await connect\(world, password\)/,
    "a connection of its own, as the observer's may be lost",
  );
  assert.match(taker, /statement_timeout/, "and no read of it is unbounded");
  assert.match(taker, /takeAudit\(/);
  assert.match(taker, /world\.targets/, "the sample workspace is a seeded one");
  assert.match(taker, /logOrRefusal\(/);
  assert.match(taker, /run\.audit = /);
});

const listOf = (name) => {
  const from = source.indexOf(`const ${name} =`);
  assert.notEqual(from, -1, `run.mjs lists ${name}`);
  return source.slice(from, source.indexOf("\n  ]", from));
};

test("the write burst runs in the capacity suite before the k6 phase, so the last statement totals are the mixed run's", () => {
  const body = listOf("capacityPhases");
  const burst = body.search(/"write-burst", minutes\.writeBurst/);
  assert.notEqual(burst, -1, "the capacity suite has the phase");
  assert.ok(burst < body.search(/"k6", /), "ahead of the k6 phase");
  const phase = bodyOf("writeBurstPhase");
  assert.match(phase, /observed\(run, world, "write-burst"/);
  assert.match(phase, /writeBurstPlan\(/);
  assert.match(phase, /abort: false/, "a fixed rate has no abort rule");
  assert.match(phase, /writeBurstRows\(/);
});

test("cases 5 and 13 are watched like cases 11, 16 and 17, for their statements and waits", () => {
  const body = listOf("faultPhases");
  for (const name of ["case-13", "case-5"])
    assert.match(body, new RegExp(`world\\.observed\\("${name}"`), name);
});

test("the containers' CPU is sampled around every phase of a stress suite and written beside it", () => {
  assert.match(bodyOf("withStack"), /sampledPhase\(run, world, suite, name, work\)/);
  const from = source.indexOf("const sampledPhase =");
  const wrap = source.slice(from, source.indexOf("\n};", from));
  assert.match(wrap, /suite\.startsWith\("stress-"\)/);
  assert.match(wrap, /startCpuSamples\(/);
  assert.match(wrap, /cpu-\$\{name\}\.json/);
  assert.doesNotMatch(source, /spawnSync\("docker", \["stats"/, "and never by blocking the run");
});

test("the volume sources belong to a third person, never to the helper who owns the load targets", () => {
  const body = bodyOf("slimSources");
  assert.doesNotMatch(body, /world\.helper/);
  assert.match(body, /helperPerson\("measure volume"\)/);
});
