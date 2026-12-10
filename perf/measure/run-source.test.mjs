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

// A diagnosis run that ends healthy still has to leave the service logs to read, so the save does not wait for a failure.
test("the stack's logs are saved whether or not a phase failed, before the stack is removed", () => {
  const body = bodyOf("withStack");
  const save = body.search(/saveStackLogs\(run, world\)/);
  assert.notEqual(save, -1, "withStack saves the logs");
  assert.match(
    body.slice(0, save).split("\n").at(-1),
    /^\s*if \(world\.stack\) $/,
    "on no condition but the stack existing",
  );
  assert.ok(save < body.indexOf("world.stack?.down()"), "and before the stack goes down");
});

// The 400-line tail of the database log is mostly other lines on a busy run, so the statements over 200 ms and their
// plans are kept in a file of their own, under the cap of the service logs and behind the same secret check.
// A profile is written only when the app process exits by itself; a stack that is removed while the run's last restart is
// still draining, or killed, leaves none. So the app containers are stopped with time to drain before anything is read.
test("the app containers are stopped gracefully before the logs are saved and the stack is removed", () => {
  const body = bodyOf("withStack");
  const stop = body.search(/stopApps\(world\)/);
  assert.notEqual(stop, -1, "withStack stops the app containers");
  assert.ok(stop < body.search(/saveStackLogs\(run, world\)/), "before it saves the logs");
  const stopper = bodyOf("stopApps");
  assert.match(stopper, /"stop", "--time", "30"/, "with the time the override gives them to exit");
  assert.match(stopper, /world\.app/);
  assert.match(stopper, /world\.worker/, "the worker included");
  assert.doesNotMatch(stopper, /"kill"/);
});

// A database on two vCPUs that is short of cores and one that waits look alike in the statement totals, so the artifact
// carries what the containers used, sampled from the end of the setup to the stop of the apps.
test("the containers' CPU is sampled after the setup and written, with the core count, before the apps stop", () => {
  const body = bodyOf("withStack");
  const start = body.search(/startCpuSampler\(world\)/);
  assert.notEqual(start, -1, "withStack starts the sampler");
  assert.ok(start > body.search(/"setup", minutes\.setup/), "after the setup");
  const save = body.search(/saveContainerCpu\(run, world\)/);
  assert.ok(save > start && save < body.search(/stopApps\(world\)/), "and writes it before the apps stop");
  const writer = bodyOf("saveContainerCpu");
  assert.match(writer, /container-cpu\.json/);
  assert.match(writer, /logOrRefusal\(/);
  const starter = bodyOf("startCpuSampler");
  assert.match(starter, /NCPU/, "the core count is the machine's");
  assert.match(starter, /startContainerSampler\(/);
  for (const role of ["database", "app", "worker"]) assert.match(starter, new RegExp(role));
});

test("the database overlay turns auto_explain on only when the explain input is on", () => {
  assert.match(bodyOf("applyOverlay"), /overlaySql\(process\.env\.EXPLAIN === "on"\)/);
});

test("the database's slow statements and plans are kept in their own bounded, secret-checked file", () => {
  const body = bodyOf("saveSlowStatements");
  assert.match(body, /duration: /, "the lines that carry a duration are taken");
  assert.match(body, /still waiting for/, "and the line that starts a lock wait");
  assert.match(body, /acquired/, "and the line that ends it");
  assert.match(body, /database-slow\.log/);
  assert.match(body, /boundedServiceLog\([^)]*SERVICE_LOG_BOUND\)/);
  assert.match(body, /logOrRefusal\(/);
  assert.match(bodyOf("saveStackLogs"), /saveSlowStatements\(/);
});

// The per-phase lists hold the ten heaviest statements and are reset at each phase, so the statement that costs the ledger
// tick its time can fall out of both. The whole run's thirty heaviest are written once, while the database is still up.
test("the heaviest hundred statements of the run are written before the stack stops, behind the secret check", () => {
  const body = bodyOf("saveStatementTotals");
  assert.match(body, /pg_stat_statements/);
  assert.match(
    body,
    /ORDER BY pg_stat_statements\.total_exec_time \+ pg_stat_statements\.total_plan_time DESC LIMIT 100/,
  );
  for (const column of [
    "calls",
    "mean_exec_time",
    "total_plan_time",
    "mean_plan_time",
    "plans",
    "rows",
    "shared_blks_hit",
    "shared_blks_read",
  ])
    assert.match(body, new RegExp(column), `the file carries ${column}`);
  assert.match(body, /pg-stat-statements\.json/);
  assert.match(body, /logOrRefusal\(/);
  assert.match(bodyOf("saveStackLogs"), /saveStatementTotals\(/);
});

// The audit reads the cumulative statistics (index scans, table updates), which the apps' stop and the stack's removal end,
// and what it holds reaches the public summary, so it passes the same secret check as the logs.
test("the database audit is taken before the apps stop, on a connection of its own, behind the secret check", () => {
  const body = bodyOf("withStack");
  const audit = body.search(/saveAudit\(run, world\)/);
  assert.notEqual(audit, -1, "withStack takes the audit");
  assert.match(body.slice(0, audit).split("\n").at(-1), /^\s*if \(world\.stack\) await $/);
  assert.ok(audit < body.search(/stopApps\(world\)/), "before the apps stop");
  const taker = bodyOf("saveAudit");
  assert.match(taker, /connect\(world, /, "a connection of its own, as the observer's may be lost");
  assert.match(taker, /takeAudit\(/);
  assert.match(taker, /world\.targets/, "the sample workspace is a seeded one");
  assert.match(taker, /logOrRefusal\(/);
  assert.match(taker, /run\.audit = /);
});

test("the write burst runs in the capacity suite before the k6 phase, so the last statement totals are the mixed run's", () => {
  const from = source.indexOf("const capacityPhases =");
  assert.notEqual(from, -1, "run.mjs lists the capacity phases");
  const body = source.slice(from, source.indexOf("\n];", from));
  const burst = body.search(/"write-burst", minutes\.writeBurst/);
  assert.notEqual(burst, -1, "the capacity suite has the phase");
  assert.ok(burst < body.search(/"k6", /), "ahead of the k6 phase");
  const phase = bodyOf("writeBurstPhase");
  assert.match(phase, /observed\(run, world, "write-burst"/);
  assert.match(phase, /writeBurstPlan\(/);
  assert.match(phase, /abort: false/, "a fixed rate has no abort rule");
  assert.match(phase, /writeBurstRows\(/);
});

test("the volume sources belong to a third person, never to the helper who owns the load targets", () => {
  const body = bodyOf("slimSources");
  assert.doesNotMatch(body, /world\.helper/);
  assert.match(body, /helperPerson\("measure volume"\)/);
});
