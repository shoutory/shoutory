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
