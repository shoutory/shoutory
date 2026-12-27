import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

// The observers import the stack file, whose TypeScript imports the baseline helpers' loader hook resolves.
await import("../baseline/api-latency.mjs");
const { commitWaitRows, databaseErrors, readErrorsScript, slowestPlans } = await import("./database-log.mjs");
const { observing } = await import("./stress-world.mjs");
const { cancelledIn, cancelledSince } = await import("./stress-cases-d.mjs");

const FROM = Date.parse("2026-12-26T10:00:00Z");

// One line of PostgreSQL's JSON log, keys as
// https://www.postgresql.org/docs/18/runtime-config-logging.html#RUNTIME-CONFIG-LOGGING-JSONLOG names them.
const line = (time, severity, message, more = {}) =>
  JSON.stringify({
    timestamp: `2026-12-26 ${time} UTC`,
    user: "shoutory_app",
    dbname: "shoutory",
    pid: 7,
    error_severity: severity,
    state_code: "53100",
    message,
    ...more,
    backend_type: "client backend",
  });

const FULL = line("10:00:01.000", "ERROR", 'could not extend file "base/1/2": No space left on device', {
  detail: "the first line\nthe second",
  context: 'SQL statement "INSERT"',
  statement: "ALTER ROLE someone PASSWORD 'not-a-real-value'",
});
const carried = (lines, summary = `#read lines=${lines.length} unparsed=0 cut=0 marked=1`) =>
  [...lines, summary].join("\n");
const unmarked = (lines) => carried(lines, `#read lines=${lines.length} unparsed=0 cut=0 marked=0`);
const MARK = "harness: end of case-9 0a1b2c3d";

test("a record of the JSON log says its code, message, detail, context and statement, without a password", () => {
  const found = databaseErrors(carried([FULL]), "", FROM);
  assert.equal(found.records.length, 1);
  assert.match(
    found.records[0],
    /2026-12-26 10:00:01\.000 UTC ERROR 53100: could not extend file "base\/1\/2"/,
  );
  assert.match(
    found.records[0],
    /DETAIL: the first line\nthe second\nCONTEXT: SQL statement "INSERT"\nSTATEMENT:/,
  );
  assert.doesNotMatch(found.records[0], /not-a-real-value/);
  assert.deepEqual(found.read, { lines: 1, unparsed: 0 });
  assert.equal(found.note, undefined);
});

const planned = (ms, query) =>
  line(
    "10:00:01.000",
    "LOG",
    `duration: ${ms} ms  plan:\nQuery Text: ${query}\nSeq Scan on t  (cost=0.00..1.00 rows=1)`,
  );

test("the slowest plan of each statement of the whole run is kept, by its text without values", () => {
  const log = [
    planned("900.000", "SELECT a FROM t\n WHERE id = 'aaa' AND n = 1"),
    planned("250.000", "SELECT a FROM t\n WHERE id = 'bb''b' AND n = 22"),
    planned("300.000", "UPDATE t SET n = $1"),
    line("10:00:01.000", "LOG", "duration: 999.000 ms  statement: SELECT 1"),
    "not a json line",
  ].join("\n");
  const kept = slowestPlans(log, 100_000).split("\n");
  assert.deepEqual(
    kept.map((one) => /duration: ([\d.]+)/.exec(one)[1]),
    ["900.000", "300.000"],
  );
  assert.equal(slowestPlans(log, kept[0].length + 1), kept[0], "the file is bounded, the slowest kept");
});

test("the database's errors are bounded in number and in length, what was cut in the container counted", () => {
  const long = line("10:00:01.000", "FATAL", "x".repeat(5000));
  const summary = "#read lines=70 unparsed=0 cut=4 marked=1";
  const found = databaseErrors(carried(Array(60).fill(long), summary), "", FROM);
  assert.equal(found.records.length, 50);
  assert.equal(found.left, 14);
  assert.ok(found.records.every((one) => one.length <= 2000));
});

test("a quiet log read to the harness's line is not blind", () => {
  const found = databaseErrors(carried([]), "", FROM);
  assert.equal(found.readToEnd, true);
  assert.equal(found.note, undefined);
});

test("a log without the harness's line was not read to its end, and says so", () => {
  const found = databaseErrors(unmarked([FULL]), "", FROM);
  assert.equal(found.readToEnd, false);
  assert.match(found.note, /the harness's own line was not found/);
  assert.equal(found.records.length, 1);
});

test("a log of which no line was read, or not every line, says so", () => {
  assert.match(databaseErrors(unmarked([]), "", FROM).note, /no log line was read/);
  assert.match(databaseErrors("", "", FROM).note, /no log line was read/);
  const garbled = databaseErrors(carried([FULL, '{"timestamp":"2026-12-26 10:00:02.000 UTC",}']), "", FROM);
  assert.equal(garbled.records.length, 1);
  assert.equal(garbled.read.unparsed, 1);
  assert.match(garbled.note, /1 lines? could not be read/);
});

test("the container's output since the case began is read, each line's text once with how often", () => {
  const said = "could not write to log file: No space left on device";
  const output = [
    `2026-12-26T09:59:59.000000000Z an earlier line`,
    `2026-12-26T10:00:01.000000000Z ${said}`,
    `2026-12-26T10:00:02.000000000Z ${said}`,
    `2026-12-26T10:00:03.000000000Z LOG:  ${MARK}`,
    "",
  ].join("\n");
  assert.deepEqual(databaseErrors(carried([]), output, FROM, MARK).output, [{ line: said, times: 2 }]);
});

test("the cut in the container carries the case's error lines whole, and counts every line it read", (t) => {
  const data = mkdtempSync(join(tmpdir(), "database-log-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  mkdirSync(join(data, "log"));
  const lines = [
    line("09:00:00.000", "ERROR", "of an earlier case"),
    line("10:00:00.500", "LOG", "checkpoint starting"),
    FULL,
    line("10:00:02.000", "LOG", 'statement: says "error_severity":"ERROR"'),
    "not a record",
    line("10:00:03.000", "PANIC", "could not write"),
    line("10:00:04.000", "LOG", MARK, { statement: `DO $$ BEGIN RAISE LOG '${MARK}'; END $$` }),
  ];
  writeFileSync(join(data, "log", "postgresql.json"), `${lines.join("\n")}\n`);
  const read = (mark) => {
    const ran = spawnSync("sh", ["-c", readErrorsScript(FROM, mark)], {
      env: { ...process.env, PGDATA: data.replaceAll("\\", "/") },
      encoding: "utf8",
    });
    assert.equal(ran.status, 0, ran.stderr);
    return ran.stdout.trim().split("\n");
  };
  // The harness's own line is in no figure.
  assert.deepEqual(read(MARK), [FULL, lines[5], "#read lines=4 unparsed=1 cut=0 marked=1"]);
  assert.deepEqual(read(`${MARK}f`), [FULL, lines[5], "#read lines=5 unparsed=1 cut=0 marked=0"]);
});

// Runs a case whose database's log shows the harness's line from the read numbered `shows` on.
async function observed({ shows = 1, asking = async () => undefined } = {}) {
  const [written, asked, scripts] = [{}, [], []];
  const world = {
    stack: { project: "p" },
    client: {
      query: async (query) => {
        if (typeof query === "string") return { rows: [{ count: "0" }] };
        asked.push(query);
        return asking();
      },
    },
    docker: (verb, ...rest) => {
      if (verb === "ps") return "db";
      scripts.push(rest.at(-1));
      return scripts.length >= shows ? carried([FULL]) : unmarked([FULL]);
    },
    logsOfBoth: () => "",
    sleep: async () => undefined,
  };
  const run = { write: (name, value) => Object.assign(written, { [name]: value }) };
  const evidence = { case: 9 };
  await observing({ run, world }, "case-9", evidence, async () => undefined);
  return { evidence, file: written["case-9-database-errors.json"], asked, scripts };
}

test("a case has the database log a line of its own and reads until that line is there", async () => {
  const { evidence, file, asked, scripts } = await observed({ shows: 3 });
  const [, mark] = /^DO \$\$ BEGIN RAISE LOG '(harness: end of case-9 \w+)'; END \$\$$/.exec(asked[0].text);
  assert.ok(asked[0].query_timeout > 0);
  assert.equal(scripts.length, 3);
  assert.ok(scripts[0].includes(mark));
  assert.deepEqual(evidence.databaseErrors, { lines: 1, records: 1, output: 0, readToEnd: true });
  assert.equal(file.readToEnd, true);
  assert.equal(file.records.length, 1);
});

test("a line that never comes is waited for a few seconds at most, and the file says so", async () => {
  const { evidence, file, scripts } = await observed({ shows: Number.POSITIVE_INFINITY });
  assert.equal(scripts.length, 10);
  assert.equal(evidence.databaseErrors.readToEnd, false);
  assert.match(file.note, /the harness's own line was not found/);
});

test("a database that cannot be asked at a case's end leaves the case's result and says why", async () => {
  const refused = () => Promise.reject(new Error("Connection terminated"));
  const { evidence, file, scripts } = await observed({ shows: Number.POSITIVE_INFINITY, asking: refused });
  assert.equal(scripts.length, 1);
  assert.equal(evidence.databaseErrors.readToEnd, false);
  assert.equal(file.unasked, "Connection terminated");
});

const WAIT = (object) =>
  `process 7 still waiting for AccessExclusiveLock on object 0 of class ${object} of database 0 after 100.071 ms`;

test("the waits for the lock of NOTIFY and the slow commits of the database's log are counted", () => {
  const log = [
    line("10:00:01.000", "LOG", WAIT(1262)),
    line("10:00:01.100", "LOG", WAIT(1262)),
    // Another lock, the end of the same wait, a slow statement and the parse of a commit count as neither.
    line("10:00:01.200", "LOG", WAIT(1260)),
    line("10:00:01.300", "LOG", WAIT(1262).replace("still waiting for", "acquired")),
    line("10:00:02.000", "LOG", "duration: 412.000 ms  statement: COMMIT"),
    line("10:00:02.100", "LOG", "duration: 250.000 ms  execute <unnamed>: commit;"),
    line("10:00:02.200", "LOG", "duration: 900.000 ms  statement: SELECT 'COMMIT'"),
    line("10:00:02.300", "LOG", "duration: 300.000 ms  parse <unnamed>: COMMIT"),
  ].join("\n");
  assert.deepEqual(commitWaitRows(log), [
    { name: "waits for the lock of NOTIFY", value: 2, unit: "waits", info: true },
    { name: "slow commits", value: 2, unit: "commits", info: true },
  ]);
});

test("a database log that was not read counts nothing, and says so", () => {
  assert.deepEqual(
    commitWaitRows(null).map((row) => [row.value, row.notRun]),
    [
      [null, "the database's log was not read"],
      [null, "the database's log was not read"],
    ],
  );
});

const CANCEL = "canceling statement due to statement timeout";

test("a cancelled statement is read from a line of the database's JSON log too, from the case's start", () => {
  const own = line("10:00:01.000", "ERROR", CANCEL, { state_code: "57014" });
  const earlier = line("09:00:00.000", "ERROR", CANCEL, { state_code: "57014" });
  assert.deepEqual(cancelledIn(`${own}\n${earlier}\n`, FROM), [own.slice(0, 400)]);
});

test("the purge's cancelled statements are read from the database's log files", () => {
  const own = line("10:00:01.000", "ERROR", CANCEL, { state_code: "57014" });
  const world = {
    stack: { project: "p" },
    docker: (verb, ...rest) => {
      if (verb === "ps") return rest.at(-1).endsWith("=postgres") ? "db" : "";
      return own;
    },
    logsOfBoth: () => "",
  };
  assert.deepEqual(cancelledSince(world, FROM), [own.slice(0, 400)]);
});
