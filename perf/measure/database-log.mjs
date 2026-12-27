// The database's own log of a case. The measurement stack writes it as JSON, one record a line, and leaves out a field
// that is null: https://www.postgresql.org/docs/18/runtime-config-logging.html#RUNTIME-CONFIG-LOGGING-JSONLOG

const CARRIED_BYTES = 900_000;
const MOST_ERRORS = 50;
const LONGEST_ERROR = 2000;
const A_PASSWORD = /password\s+'[^']*'/gi;

// Run inside the container, so that a long log is never carried out whole: every line since `from` is counted, and the
// newest error records that fit are printed whole. A line that is not one whole record is counted as unparsed. The
// harness's own line, whose message is `mark`, only says that the log was read that far.
const CUT = `
index($0, "{\\"timestamp\\":\\"") != 1 || substr($0, length($0)) != "}" { bad++; next }
substr($0, 15, 23) < from { next }
index($0, "\\"message\\":\\"" mark "\\"") { marked = 1; next }
{ seen++ }
/"error_severity":"(ERROR|FATAL|PANIC)"/ { kept[++errors] = $0 }
END {
  for (first = errors; first > 0; first--) { size += length(kept[first]) + 1; if (size > most) break }
  for (at = first + 1; at <= errors; at++) print kept[at]
  printf "#read lines=%d unparsed=%d cut=%d marked=%d\\n", seen, bad, first, marked
}`;

/** The script that reads the log files of the database for what it wrote since `from`, the line `mark` included. */
export function readErrorsScript(from, mark) {
  const since = new Date(from).toISOString().replace("T", " ").replace("Z", "");
  const set = `-v from="${since}" -v mark="${mark}" -v most=${CARRIED_BYTES}`;
  return `cat "$PGDATA"/log/*.json 2>/dev/null | awk ${set} '${CUT}'`;
}

const clean = (text) => text.replace(A_PASSWORD, "PASSWORD '***'").slice(0, LONGEST_ERROR);

function parsed(line) {
  try {
    return JSON.parse(line);
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

const saidOf = (one) =>
  clean(
    [
      `${one.timestamp} ${one.error_severity} ${one.state_code}: ${one.message}`,
      one.detail && `DETAIL: ${one.detail}`,
      one.context && `CONTEXT: ${one.context}`,
      one.statement && `STATEMENT: ${one.statement}`,
    ]
      .filter(Boolean)
      .join("\n"),
  );

// The container's output holds what the database could not write to its file, as plain text.
function outputSince(output, from, mark) {
  const times = new Map();
  for (const line of output.split("\n")) {
    const [, at, text] = /^(\S+) (.*)$/.exec(line) ?? [];
    if (!(Date.parse(at) >= from) || (mark && text.includes(mark))) continue;
    const said = clean(text);
    times.set(said, (times.get(said) ?? 0) + 1);
  }
  return [...times].slice(0, MOST_ERRORS).map(([line, count]) => ({ line, times: count }));
}

function noteOf({ lines, unparsed }, readToEnd) {
  const said = [
    !readToEnd && lines === 0 && "no log line was read since the case began",
    !readToEnd && "the harness's own line was not found",
    unparsed > 0 && `${unparsed} lines could not be read`,
  ].filter(Boolean);
  return said.join("; ");
}

// A plan as auto_explain writes it: the duration, the statement and then the plan, whose first node names its cost.
// https://www.postgresql.org/docs/18/auto-explain.html (read 2026-12-26)
const PLAN_MESSAGE = /^duration: ([\d.]+) ms {2}plan:\nQuery Text: ([\s\S]*?)\n[^\n]*\(cost=/;
const VALUES = /'(?:[^']|'')*'|\b\d+(?:\.\d+)?\b/g;

/**
 * The log line of the slowest plan of each statement, told apart by its text without values, slowest first and no more
 * than `bytes` in all.
 */
export function slowestPlans(log, bytes) {
  const slowest = new Map();
  for (const line of log.split("\n")) {
    const found = PLAN_MESSAGE.exec(parsed(line)?.message ?? "");
    if (found === null) continue;
    const key = found[2].replace(VALUES, "?").replace(/\s+/g, " ");
    const ms = Number(found[1]);
    if (ms > (slowest.get(key)?.ms ?? -1)) slowest.set(key, { ms, line });
  }
  const kept = [];
  let size = 0;
  for (const { line } of [...slowest.values()].sort((a, b) => b.ms - a.ms)) {
    size += Buffer.byteLength(line) + 1;
    if (size > bytes + 1) break;
    kept.push(line);
  }
  return kept.join("\n");
}

// A transaction that sent a NOTIFY commits behind one lock on the shared object 0 of pg_database, class 1262 (`async.c`
// and `lmgr.c`, REL_18_STABLE, read 2026-12-26). The log says the wait once it outlasts deadlock_timeout, and a commit
// once it outlasts log_min_duration_statement.
const NOTIFY_WAIT =
  /"message":"process \d+ still waiting for AccessExclusiveLock on object 0 of class 1262 of database 0 after /;
const SLOW_COMMIT = /"message":"duration: [\d.]+ ms {2}(?:statement|execute [^:"]*): commit;?"/i;

/** The figures of commits held up, counted in the database's log; null is a log that was not read. */
export function commitWaitRows(log) {
  const lines = log?.split("\n");
  const row = (name, pattern, unit) => {
    const value = lines ? lines.filter((line) => pattern.test(line)).length : null;
    return { name, value, unit, info: true, ...(!lines && { notRun: "the database's log was not read" }) };
  };
  return [
    row("waits for the lock of NOTIFY", NOTIFY_WAIT, "waits"),
    row("slow commits", SLOW_COMMIT, "commits"),
  ];
}

/**
 * What was read of the database's log since `from`: how many lines, the first fifty errors and how many more there were,
 * and what the container said. `carried` is what `readErrorsScript` printed; `readToEnd` says the line `mark` was in
 * the log, so a log with no other line was quiet, not unread.
 */
export function databaseErrors(carried, output, from, mark) {
  const [, lines = 0, unread = 0, cut = 0, marked = 0] =
    /^#read lines=(\d+) unparsed=(\d+) cut=(\d+) marked=([01])$/m.exec(carried) ?? [];
  const found = carried
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map(parsed);
  const records = found.filter(Boolean);
  const read = { lines: Number(lines), unparsed: Number(unread) + found.length - records.length };
  const readToEnd = marked === "1";
  const note = noteOf(read, readToEnd);
  return {
    ...(note && { note }),
    readToEnd,
    read,
    records: records.slice(0, MOST_ERRORS).map(saidOf),
    left: Math.max(0, records.length - MOST_ERRORS) + Number(cut),
    output: outputSince(output, from, mark),
  };
}
