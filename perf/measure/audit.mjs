// What the database shows once a measurement's load is over. Each part answers `{ value }` or, when the database would not
// say, `{ notMeasured: <the reason> }`, so one missing part never hides the others. Every function takes a connected `pg`
// client of the superuser.

import { asAppSession } from "./app-session.mjs";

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

/** `work`'s answer, or `notMeasured` when none came within `ms`; a database that no longer answers would hold the run. */
export async function within(work, ms) {
  let timer;
  const late = new Promise((done) => {
    timer = setTimeout(
      () => done({ notMeasured: `not measured: the audit gave no answer within ${ms / 1000} s` }),
      ms,
    );
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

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

const POLICIES_SQL = `WITH counted AS (
    SELECT schemaname || '.' || tablename AS name, cmd, count(*)::int AS n FROM pg_policies
     WHERE 'shoutory_definer' = ANY (roles) OR 'public' = ANY (roles) GROUP BY 1, 2),
  top AS (SELECT name FROM counted GROUP BY name ORDER BY sum(n) DESC, name LIMIT 20)
  SELECT name, cmd, n FROM counted WHERE name IN (SELECT name FROM top) ORDER BY name, cmd`;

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

const INDEXES_SQL = `SELECT s.schemaname || '.' || s.relname AS "table", s.indexrelname AS index, s.idx_scan,
    pg_relation_size(s.indexrelid) AS bytes, i.indisunique AS is_unique, i.indisprimary AS is_primary
  FROM pg_stat_user_indexes AS s JOIN pg_index AS i ON i.indexrelid = s.indexrelid`;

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
const HOT_TABLES_SQL = `SELECT 'app.' || coalesce(parent.relname, s.relname) AS name, sum(s.n_tup_upd) AS n_tup_upd,
    sum(s.n_tup_hot_upd) AS n_tup_hot_upd, sum(s.n_dead_tup) AS n_dead_tup, sum(s.n_live_tup) AS n_live_tup
  FROM pg_stat_user_tables AS s
  LEFT JOIN pg_inherits AS i ON i.inhrelid = s.relid LEFT JOIN pg_class AS parent ON parent.oid = i.inhparent
  WHERE s.schemaname = 'app' GROUP BY 1`;

// Planning and JIT columns of the twenty statements that took the most time, planning included.
const STATEMENTS_SQL = `SELECT left(query, 200) AS text, calls, plans, round(total_plan_time::numeric, 1) AS total_plan_ms,
    round(total_exec_time::numeric, 1) AS total_exec_ms, jit_functions,
    round(jit_generation_time::numeric, 1) AS jit_generation_ms, round(jit_inlining_time::numeric, 1) AS jit_inlining_ms,
    round(jit_optimization_time::numeric, 1) AS jit_optimization_ms, round(jit_emission_time::numeric, 1) AS jit_emission_ms
  FROM pg_stat_statements WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
  ORDER BY total_exec_time + total_plan_time DESC LIMIT 20`;

const numbered = (row) =>
  Object.fromEntries(
    Object.entries(row).map(([name, value]) => [name, name === "text" ? value : Number(value)]),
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
// The roles the app connects as. The harness's own statements run as the superuser and are not the app's.
const APP_ROLES = ["shoutory_app", "shoutory_worker", "shoutory_auth"];
const CANDIDATES_PER_PLAN = 4;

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
      options: "GENERIC_PLAN",
      sql: text,
      binding: `no sample value from the seed for a parameter of type ${missing.join(", ")}: the generic plan, the statement was not run`,
    };
  return { sql: `EXECUTE ${PREPARED}(${literals.join(", ")})`, binding: BINDING };
}

/**
 * The plan of one statement under the role that ran it, with the seeded workspace as the tenant. EXPLAIN (ANALYZE) runs
 * the statement, so it runs in a transaction that is rolled back.
 */
export async function explainStatement(client, text, samples, role = APP_ROLES[0]) {
  if (!UUID.test(samples.workspace)) return { notMeasured: "the sample workspace id is not a uuid" };
  if (!APP_ROLES.includes(role)) return { notMeasured: `${role} is not a role of the app` };
  try {
    await client.query("BEGIN");
    await asAppSession(client);
    await client.query(`SET LOCAL ROLE ${role}`);
    await client.query(`SET LOCAL statement_timeout = '${EXPLAIN_TIMEOUT}'`);
    await client.query(
      "SELECT set_config('app.workspace_ids', $1, true), set_config('app.write_workspace_id', $2, true)",
      [`{${samples.workspace}}`, samples.workspace],
    );
    const bound = await bindParameters(client, text, samples);
    const plan = await client.query(`EXPLAIN (${bound.options ?? "ANALYZE, BUFFERS, SUMMARY"}) ${bound.sql}`);
    return { plan: plan.rows.map((line) => line["QUERY PLAN"]), binding: bound.binding };
  } catch (error) {
    return { notMeasured: error.message };
  } finally {
    await client.query("ROLLBACK");
    await client.query("DEALLOCATE ALL");
  }
}

// Top level only: a statement from inside a function names the function's variables and cannot be planned on its own.
const hottestSql = (limit) => `SELECT s.queryid::text AS queryid, s.query, s.calls, r.rolname AS role
  FROM pg_stat_statements AS s JOIN pg_roles AS r ON r.oid = s.userid
  WHERE s.dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
    AND s.toplevel AND r.rolname IN (${APP_ROLES.map((role) => `'${role}'`).join(", ")})
    AND s.query !~* '^\\s*(explain|prepare|execute|deallocate|set|begin|commit|rollback|select set_config)'
    AND s.query !~* 'pg_stat_|pg_polic[a-z]+|pg_index|pg_class|pg_prepared'
  ORDER BY s.total_exec_time + s.total_plan_time DESC LIMIT ${Number(limit)}`;

/**
 * The plans of the `count` app statements that took the most time and can be planned. One that cannot is listed with the
 * server's reason and the next one takes its place.
 */
export async function explainHottest(client, { count, samples }) {
  const hottest = await client.query(hottestSql(count * CANDIDATES_PER_PLAN));
  const found = [];
  for (const one of hottest.rows) {
    if (found.filter((entry) => entry.plan).length >= count) break;
    found.push({
      queryId: one.queryid,
      text: one.query.slice(0, 1000),
      calls: Number(one.calls),
      ...(await explainStatement(client, one.query, samples, one.role)),
    });
  }
  return found;
}

/** Everything the audit asks of the database, each part on its own. `samples.workspace` is a seeded workspace id. */
export async function takeAudit(client, { samples }) {
  const rows = async (sql) => (await client.query(sql)).rows;
  return {
    policies: await measured(async () => policyCounts(await rows(POLICIES_SQL))),
    indexes: await measured(async () => indexReport(await rows(INDEXES_SQL))),
    hotTables: await measured(async () => hotTableRows(await rows(HOT_TABLES_SQL), HOT_TABLES)),
    statements: await measured(async () => (await rows(STATEMENTS_SQL)).map(numbered)),
    explain: await measured(() => explainHottest(client, { count: 5, samples })),
  };
}
