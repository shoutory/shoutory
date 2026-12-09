// What the database shows during a measurement phase, all from PostgreSQL's own views (PostgreSQL 18 monitoring-stats,
// pg_stat_statements, view-pg-locks and the NOTIFY pages, read 2026-12-07 in docs/research/performance-capacity-2026-12-07.md).
// Every function takes a connected `pg` client of the superuser: the views show other sessions' rows to it only.
import { leaksIn } from "../../e2e/support/canary.ts";

// The settings the measurement run adds with ALTER SYSTEM; the shipped compose file keeps its defaults. Parameters are
// never logged (a statement's values are customer content).
export const OVERLAY = {
  shared_preload_libraries: ["pg_stat_statements"],
  "pg_stat_statements.track": "all",
  "pg_stat_statements.track_utility": "off",
  "pg_stat_statements.track_planning": "on",
  compute_query_id: "on",
  track_io_timing: "on",
  log_min_duration_statement: "200ms",
  log_lock_waits: "on",
  deadlock_timeout: "100ms",
  logging_collector: "on",
  log_destination: "jsonlog",
  log_parameter_max_length: "0",
  log_parameter_max_length_on_error: "0",
};

// What a diagnosis run adds (the workflow's explain input): every statement over 200 ms is logged with its plan, those
// inside database functions too, since the ledger's work runs there. The plan carries row counts but no per-node timing.
// Even so, log_analyze instruments every statement, nested ones included, which adds time to each of them, so a run that
// is read for its timings leaves it out. https://www.postgresql.org/docs/18/auto-explain.html (read 2026-12-09)
export const EXPLAIN_OVERLAY = {
  shared_preload_libraries: ["pg_stat_statements", "auto_explain"],
  "auto_explain.log_min_duration": "200ms",
  "auto_explain.sample_rate": "1",
  "auto_explain.log_nested_statements": "on",
  "auto_explain.log_analyze": "on",
  "auto_explain.log_timing": "off",
  "auto_explain.log_parameter_max_length": "0",
};

// A list setting takes one quoted name per item: a single quoted "a,b" is read as one library called "a,b".
// https://www.postgresql.org/docs/18/sql-altersystem.html (read 2026-12-08)
export const overlaySql = (explain = false) =>
  Object.entries(explain ? { ...OVERLAY, ...EXPLAIN_OVERLAY } : OVERLAY).map(
    ([name, value]) =>
      `ALTER SYSTEM SET ${name} = ${[value]
        .flat()
        .map((one) => `'${one}'`)
        .join(", ")}`,
  );

const TABLE_COUNTERS = ["n_tup_ins", "n_tup_upd", "n_tup_del", "n_tup_hot_upd"];
const WAL_COUNTERS = ["wal_records", "wal_fpi", "wal_bytes", "wal_buffers_full"];
const DATABASE_COUNTERS = [
  "xact_commit",
  "xact_rollback",
  "blks_read",
  "blks_hit",
  "deadlocks",
  "temp_files",
  "temp_bytes",
];
const IO_COUNTERS = ["reads", "writes", "hits", "evictions", "fsyncs"];
const numbers = (record, names) => Object.fromEntries(names.map((name) => [name, Number(record[name] ?? 0)]));

/** The cumulative counters now: per table, WAL, the database, I/O by backend type, and the NOTIFY queue's fill. */
export async function snapshot(client) {
  const tables = await client.query(
    `SELECT format('%I.%I', schemaname, relname) AS name, ${TABLE_COUNTERS.join(", ")}, n_live_tup, n_dead_tup
       FROM pg_stat_user_tables`,
  );
  const wal = await client.query(`SELECT ${WAL_COUNTERS.join(", ")} FROM pg_stat_wal`);
  const database = await client.query(
    `SELECT ${DATABASE_COUNTERS.join(", ")} FROM pg_stat_database WHERE datname = current_database()`,
  );
  const io = await client.query(
    `SELECT backend_type || '/' || object || '/' || context AS name, ${IO_COUNTERS.join(", ")} FROM pg_stat_io`,
  );
  const queue = await client.query("SELECT pg_notification_queue_usage() AS used");
  return {
    tables: Object.fromEntries(
      tables.rows.map((one) => [
        one.name,
        {
          ...numbers(one, TABLE_COUNTERS),
          n_live_tup: Number(one.n_live_tup),
          n_dead_tup: Number(one.n_dead_tup),
        },
      ]),
    ),
    wal: numbers(wal.rows[0], WAL_COUNTERS),
    database: numbers(database.rows[0], DATABASE_COUNTERS),
    io: Object.fromEntries(io.rows.map((one) => [one.name, numbers(one, IO_COUNTERS)])),
    notificationQueueUsed: Number(queue.rows[0].used),
  };
}

const delta = (after, before, names) =>
  Object.fromEntries(names.map((name) => [name, (after?.[name] ?? 0) - (before?.[name] ?? 0)]));
const changed = (entries) =>
  Object.fromEntries(entries.filter(([, one]) => Object.values(one).some((value) => value !== 0)));

/** What changed between two snapshots: counters as differences, tables and I/O rows that moved, gauges as they are now. */
export function diff(before, after) {
  const tables = Object.entries(after.tables).map(([name, one]) => [
    name,
    {
      ...delta(one, before.tables[name], TABLE_COUNTERS),
      n_live_tup: one.n_live_tup,
      n_dead_tup: one.n_dead_tup,
    },
  ]);
  const moved = tables.filter(([, one]) => TABLE_COUNTERS.some((name) => one[name] !== 0));
  return {
    tables: Object.fromEntries(moved),
    wal: delta(after.wal, before.wal, WAL_COUNTERS),
    database: delta(after.database, before.database, DATABASE_COUNTERS),
    io: changed(
      Object.entries(after.io).map(([name, one]) => [name, delta(one, before.io[name], IO_COUNTERS)]),
    ),
    notificationQueueUsed: after.notificationQueueUsed,
  };
}

/** The wait graph: one edge from each session that waits for a lock to each session that blocks it. */
export async function lockGraph(client) {
  const found = await client.query(
    `SELECT a.pid AS waiter_pid, a.application_name AS waiter_name, b.pid AS blocker_pid, b.application_name AS blocker_name
       FROM pg_stat_activity AS a
       CROSS JOIN LATERAL unnest(pg_blocking_pids(a.pid)) AS holder(pid)
       JOIN pg_stat_activity AS b ON b.pid = holder.pid
      WHERE a.datname = current_database() AND a.pid <> pg_backend_pid()
        AND EXISTS (SELECT 1 FROM pg_locks AS l WHERE l.pid = a.pid AND NOT l.granted)`,
  );
  return found.rows.map((one) => ({
    waiterPid: one.waiter_pid,
    waiterName: one.waiter_name,
    blockerPid: one.blocker_pid,
    blockerName: one.blocker_name,
  }));
}

/** The sessions that hold a LISTEN right now, by process name: the run-time beside the static listen map. */
export async function liveListeners(client) {
  const found = await client.query(
    `SELECT application_name, regexp_replace(query, '^\\s*listen\\s+', '', 'i') AS channel
       FROM pg_stat_activity WHERE datname = current_database() AND query ~* '^\\s*listen\\s'`,
  );
  return found.rows.map((one) => ({ application: one.application_name, channel: one.channel.trim() }));
}

/**
 * Samples pg_stat_activity once a second by process name and wait event, with the lock edges and the NOTIFY queue's
 * fill, until stopped. `stop()` answers the counts and the distinct edges seen.
 */
export function startSampler(client, intervalMs = 1000) {
  const waits = new Map();
  const edges = new Map();
  let queuePeak = 0;
  let samples = 0;
  const sample = async () => {
    const activity = await client.query(
      `SELECT application_name, coalesce(wait_event_type, 'none') AS type, coalesce(wait_event, 'none') AS event, count(*)::int AS n
         FROM pg_stat_activity WHERE datname = current_database() AND state = 'active' AND pid <> pg_backend_pid()
        GROUP BY 1, 2, 3`,
    );
    for (const one of activity.rows) {
      const key = `${one.application_name}|${one.type}|${one.event}`;
      waits.set(key, (waits.get(key) ?? 0) + one.n);
    }
    for (const edge of await lockGraph(client)) {
      const key = `${edge.waiterName}->${edge.blockerName}`;
      edges.set(key, (edges.get(key) ?? 0) + 1);
    }
    queuePeak = Math.max(
      queuePeak,
      Number((await client.query("SELECT pg_notification_queue_usage() AS used")).rows[0].used),
    );
    samples += 1;
  };
  let running = Promise.resolve();
  const timer = setInterval(() => {
    running = running.then(sample);
  }, intervalMs);
  return {
    async stop() {
      clearInterval(timer);
      await running;
      return {
        samples,
        waits: Object.fromEntries(waits),
        lockWaits: Object.fromEntries(edges),
        notificationQueuePeak: queuePeak,
      };
    },
  };
}

/**
 * Writes down each time the server ends a client that sits idle (a restart of the database does). The driver emits that as an
 * 'error' event, and an emitter with no listener throws it and ends the process; the list keeps the loss for the report, and
 * the holder of the client reconnects before it queries again.
 */
export function recordLoss(client, lost, now = Date.now) {
  client.on("error", (error) => lost.push({ at: now(), message: error.message }));
}

const SECRET_NAME = /^SHOUTORY_.*(PASSWORD|TOKEN|SECRET|PEPPER|KEK|SIGNING_KEY|DATABASE_URL)/;
const MIN_SECRET_LENGTH = 12;

/** The secret values of the stack's environment, by name: the ones a log must never hold. */
export function stackSecrets(env) {
  return Object.fromEntries(
    Object.entries(env).filter(
      ([name, value]) =>
        SECRET_NAME.test(name) && !name.endsWith("_ID") && value?.length >= MIN_SECRET_LENGTH,
    ),
  );
}

/** The text, or a refusal naming each secret found in it and its form; the value is never written. */
export function logOrRefusal(text, secrets) {
  const found = leaksIn(text, secrets);
  return found.length === 0 ? text : `refused: the log holds ${found.join(", ")}\n`;
}

const isAccessLine = (line) =>
  line.includes('"level":"info"') && line.includes('"requestId"') && line.includes('"method"');

/**
 * A service's log, kept for reading what a failed phase did: the access lines of the API are dropped (one per request, they
 * would fill the file), then the newest `lines` lines are kept and the oldest go until the text fits `bytes`.
 */
export function boundedServiceLog(text, { lines, bytes }) {
  const kept = text
    .split("\n")
    .filter((line) => line !== "" && !isAccessLine(line))
    .slice(-lines);
  let size = kept.reduce((sum, line) => sum + Buffer.byteLength(line) + 1, 0);
  let from = 0;
  while (size > bytes && from < kept.length) size -= Buffer.byteLength(kept[from++]) + 1;
  return kept
    .slice(from)
    .map((line) => `${line}\n`)
    .join("");
}

/** Zeroes pg_stat_statements so the next phase's numbers are its own. */
export const resetStatements = (client) => client.query("SELECT pg_stat_statements_reset()");

// The worker's own statements are the ledger definers and the queue tables; everything else is the API's.
export const classOfStatement = (text) =>
  /pgboss\.|app\.(?:claim_|admit_due|ledger_)/.test(text) ? "worker" : "api";

/** The heaviest statements of the phase by total time, with their class; a statement's text carries no values. */
export async function topStatements(client, limit = 10) {
  const found = await client.query(
    `SELECT left(query, 200) AS text, calls, round(total_exec_time::numeric, 1) AS total_ms,
            round(mean_exec_time::numeric, 3) AS mean_ms, rows
       FROM pg_stat_statements WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
      ORDER BY total_exec_time DESC LIMIT $1`,
    [limit],
  );
  return found.rows.map((one) => ({
    text: one.text,
    class: classOfStatement(one.text),
    calls: Number(one.calls),
    totalMs: Number(one.total_ms),
    meanMs: Number(one.mean_ms),
    rows: Number(one.rows),
  }));
}
