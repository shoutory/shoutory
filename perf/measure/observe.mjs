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

// ---------------------------------------------------------------------------------------------------------------------
// The audit: what the database shows once the run's load is over. Each part answers `{ value }` or, when the database
// would not say, `{ notMeasured: <the reason> }`, so one missing part never hides the others.

export const HOT_TABLES = [
  "operations",
  "posts",
  "post_variants",
  "outbox",
  "email_outbox",
  "notifications",
  "notification_deliveries",
  "rate_buckets",
  "audit_logs",
];

const measured = async (work) => {
  try {
    return { value: await work() };
  } catch (error) {
    return { notMeasured: error.message };
  }
};

/** The policies per table and command, from rows of {name, cmd, n}; the table with most policies first. */
export function policyCounts(rows) {
  const tables = new Map();
  for (const one of rows) {
    const entry = tables.get(one.name) ?? { table: one.name, total: 0, commands: {} };
    entry.total += Number(one.n);
    entry.commands[one.cmd] = Number(one.n);
    tables.set(one.name, entry);
  }
  return [...tables.values()].sort((a, b) => b.total - a.total || a.table.localeCompare(b.table));
}

const policiesOf = async (client) =>
  policyCounts(
    (
      await client.query(
        `WITH counted AS (
           SELECT schemaname || '.' || tablename AS name, cmd, count(*)::int AS n FROM pg_policies
            WHERE 'shoutory_definer' = ANY (roles) OR 'public' = ANY (roles) GROUP BY 1, 2),
         top AS (SELECT name FROM counted GROUP BY name ORDER BY sum(n) DESC, name LIMIT 20)
         SELECT name, cmd, n FROM counted WHERE name IN (SELECT name FROM top) ORDER BY name, cmd`,
      )
    ).rows,
  );

const indexKind = (one) => {
  if (one.is_primary) return "primary key";
  return one.is_unique ? "unique" : "plain";
};

/** Every index by size with its scans, and the ones with no scan; rows of {table, index, idx_scan, bytes, is_unique, is_primary}. */
export function indexReport(rows) {
  const bySize = rows
    .map((one) => ({
      table: one.table,
      index: one.index,
      scans: Number(one.idx_scan),
      bytes: Number(one.bytes),
      kind: indexKind(one),
    }))
    .sort((a, b) => b.bytes - a.bytes);
  return {
    bySize,
    unused: bySize.filter((one) => one.scans === 0),
    note: "idx_scan counts scans a query made: the unique and primary-key indexes also check a constraint on each write, which may not count as a scan, so a zero on one of those is no proof it is unused",
  };
}

const indexesOf = async (client) =>
  indexReport(
    (
      await client.query(
        `SELECT s.schemaname || '.' || s.relname AS "table", s.indexrelname AS index, s.idx_scan,
                pg_relation_size(s.indexrelid) AS bytes, i.indisunique AS is_unique, i.indisprimary AS is_primary
           FROM pg_stat_user_indexes AS s JOIN pg_index AS i ON i.indexrelid = s.indexrelid`,
      )
    ).rows,
  );

/** The update, hot-update and tuple counts of each wanted table of schema app, from rows of {name, ...counters}. */
export function hotTableRows(found, wanted) {
  return wanted.map((table) => {
    const one = found.find((row) => row.name === `app.${table}`);
    if (!one) return { table, notMeasured: "no such table in the database statistics" };
    const [updated, hot] = [Number(one.n_tup_upd), Number(one.n_tup_hot_upd)];
    return {
      table,
      n_tup_upd: updated,
      n_tup_hot_upd: hot,
      hotShare: updated === 0 ? null : hot / updated,
      n_dead_tup: Number(one.n_dead_tup),
      n_live_tup: Number(one.n_live_tup),
    };
  });
}

// A partitioned table has no counters of its own: its leaves' counters are added under its name.
const hotTablesOf = async (client) =>
  hotTableRows(
    (
      await client.query(
        `SELECT 'app.' || coalesce(parent.relname, s.relname) AS name, sum(s.n_tup_upd) AS n_tup_upd,
                sum(s.n_tup_hot_upd) AS n_tup_hot_upd, sum(s.n_dead_tup) AS n_dead_tup, sum(s.n_live_tup) AS n_live_tup
           FROM pg_stat_user_tables AS s
           LEFT JOIN pg_inherits AS i ON i.inhrelid = s.relid LEFT JOIN pg_class AS parent ON parent.oid = i.inhparent
          WHERE s.schemaname = 'app' GROUP BY 1`,
      )
    ).rows,
    HOT_TABLES,
  );

// Planning and JIT columns of the twenty statements that took the most time, planning included.
const statementsOf = async (client) =>
  (
    await client.query(
      `SELECT left(query, 200) AS text, calls, plans, round(total_plan_time::numeric, 1) AS total_plan_ms,
              round(total_exec_time::numeric, 1) AS total_exec_ms, jit_functions,
              round(jit_generation_time::numeric, 1) AS jit_generation_ms, round(jit_inlining_time::numeric, 1) AS jit_inlining_ms,
              round(jit_optimization_time::numeric, 1) AS jit_optimization_ms, round(jit_emission_time::numeric, 1) AS jit_emission_ms
         FROM pg_stat_statements WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
        ORDER BY total_exec_time + total_plan_time DESC LIMIT 20`,
    )
  ).rows.map((one) =>
    Object.fromEntries(
      Object.entries(one).map(([name, value]) => [name, name === "text" ? value : Number(value)]),
    ),
  );

const EXPLAIN_TIMEOUT = "20s";
const PREPARED = "audit_target";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// The only parameter types with a sample from the seed. Any other is named in the answer, never given a made-up value.
const SAMPLE_OF = {
  uuid: (samples) => `'${samples.workspace}'::uuid`,
  "timestamp with time zone": () => "now()",
};
const BINDING = "uuid parameters are the seeded workspace id and timestamp parameters are now()";

async function bindParameters(client, text, samples) {
  if (!/\$\d/.test(text)) return { sql: text, binding: "the statement has no parameters" };
  await client.query(`PREPARE ${PREPARED} AS ${text}`);
  const asked = await client.query(
    "SELECT parameter_types::text[] AS types FROM pg_prepared_statements WHERE name = $1",
    [PREPARED],
  );
  const types = asked.rows[0].types;
  const literals = types.map((type) => SAMPLE_OF[type]?.(samples));
  const missing = [...new Set(types.filter((_, at) => literals[at] === undefined))];
  if (missing.length > 0)
    return {
      notMeasured: `no sample value from the seed for a parameter of type ${missing.join(", ")}: the statement was not run`,
    };
  return { sql: `EXECUTE ${PREPARED}(${literals.join(", ")})`, binding: BINDING };
}

/**
 * EXPLAIN (ANALYZE, BUFFERS, SUMMARY) of one statement as the app's role, with the seeded workspace as the tenant. ANALYZE
 * runs the statement, so it runs in a transaction that is rolled back. The tenant context is the workspace ids only.
 */
export async function explainStatement(client, text, samples) {
  if (!UUID.test(samples.workspace)) return { notMeasured: "the sample workspace id is not a uuid" };
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE shoutory_app");
    await client.query(`SET LOCAL statement_timeout = '${EXPLAIN_TIMEOUT}'`);
    await client.query(
      "SELECT set_config('app.workspace_ids', $1, true), set_config('app.write_workspace_id', $2, true)",
      [`{${samples.workspace}}`, samples.workspace],
    );
    const bound = await bindParameters(client, text, samples);
    if (bound.notMeasured) return bound;
    const plan = await client.query(`EXPLAIN (ANALYZE, BUFFERS, SUMMARY) ${bound.sql}`);
    return { plan: plan.rows.map((line) => line["QUERY PLAN"]), binding: bound.binding };
  } catch (error) {
    return { notMeasured: error.message };
  } finally {
    await client.query("ROLLBACK");
    await client.query("DEALLOCATE ALL");
  }
}

/** The `count` statements that took the most time over the run, each explained; a failure is that statement's answer only. */
export async function explainHottest(client, { count, samples }) {
  const hottest = await client.query(
    `SELECT queryid::text AS queryid, query, calls FROM pg_stat_statements
      WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
        AND query !~* '^\\s*(explain|prepare|execute|deallocate|set|begin|commit|rollback|select set_config)'
        AND query !~* 'pg_stat_|pg_polic[a-z]+|pg_index|pg_class|pg_prepared'
      ORDER BY total_exec_time + total_plan_time DESC LIMIT ${Number(count)}`,
  );
  const found = [];
  for (const one of hottest.rows)
    found.push({
      queryId: one.queryid,
      text: one.query.slice(0, 1000),
      calls: Number(one.calls),
      ...(await explainStatement(client, one.query, samples)),
    });
  return found;
}

/** Everything the audit asks of the database, each part on its own. `samples.workspace` is a seeded workspace id. */
export async function takeAudit(client, { samples }) {
  return {
    policies: await measured(() => policiesOf(client)),
    indexes: await measured(() => indexesOf(client)),
    hotTables: await measured(() => hotTablesOf(client)),
    statements: await measured(() => statementsOf(client)),
    explain: await measured(() => explainHottest(client, { count: 5, samples })),
  };
}
