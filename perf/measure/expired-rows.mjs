// The expired rows of the five tables that grow with every request or publish, and what a purge of them left.

export const EXPIRED_TABLES = [
  "idempotency_keys",
  "notifications",
  "operation_attempts",
  "provider_quota_ledger",
  "rate_buckets",
];
// Rows of each table that are not due, which the purge must leave.
const KEPT = 1000;
const ROWS_A_STATEMENT = 100_000;
const ATTEMPTS_AN_OPERATION = 1000;
// No key the app writes, a SHA-256, starts like these.
const RATE_KEY_MARK = "e".repeat(16);

/** The operations the expired attempts hang from; as many more hold the attempts that stay. */
export const operationsFor = (size) => Math.ceil(size / ATTEMPTS_AN_OPERATION);

const batches = (total) =>
  Array.from({ length: Math.ceil(total / ROWS_A_STATEMENT) }, (_, at) => [
    at * ROWS_A_STATEMENT + 1,
    Math.min((at + 1) * ROWS_A_STATEMENT, total),
  ]);

// The first half of the settled operations settled long enough ago that their attempts are due.
const AGE_SQL = `UPDATE app.operations SET settled_at = now() - interval '2 years',
    created_at = now() - interval '2 years', updated_at = now() - interval '2 years'
  WHERE id IN (SELECT id FROM app.operations WHERE workspace_id = $1 ORDER BY id LIMIT $2)`;

// Row n of a set is attempt (n - 1) % 1000 + 2 of the set's operation (n - 1) / 1000: settling made attempt 1.
const numbered = (settled) => `(SELECT id, (row_number() OVER (ORDER BY id) - 1)::int AS k FROM app.operations
    WHERE workspace_id = $1 AND settled_at ${settled} now() - interval '1 year') AS o
  JOIN generate_series($2::int, $3::int) AS n ON o.k = (n - 1) / ${ATTEMPTS_AN_OPERATION}`;
const NUMBER = `(n - 1) % ${ATTEMPTS_AN_OPERATION} + 2`;

const attemptsSql = (settled, age) => `INSERT INTO app.operation_attempts (workspace_id, operation_id,
    attempt_no, step, fencing_token, started_at, finished_at, effect)
  SELECT $1, o.id, ${NUMBER}, 'poll', 0, now() - interval '${age}', now() - interval '${age}', 'none'
  FROM ${numbered(settled)}`;

// The ledger's rows hang from attempts that stay: purging an attempt takes its ledger rows with it.
const ledgerSql = (quota, age) => `INSERT INTO app.provider_quota_ledger (workspace_id, provider_id,
    provider_account_id, quota_key, operation_id, attempt_id, state, at)
  SELECT $1, 'discord', 'stress-expired', '${quota}', a.operation_id, a.id, 'booked', now() - interval '${age}'
  FROM ${numbered(">")}
  JOIN app.operation_attempts AS a
    ON a.workspace_id = $1 AND a.operation_id = o.id AND a.attempt_no = ${NUMBER}`;

// The planner takes what was just planted for one row until it is analysed, and then walks one side of a join once for
// every row of the other: the time of planting grows with the square of its rows.
const analysed = (table) => [`ANALYZE app.${table}`, []];

// In these three, rows up to $4 are past their time and the rest are not.
const KEYS_SQL = `INSERT INTO app.idempotency_keys (workspace_id, principal_kind, principal_id, key, request_hash,
    state, response_status, in_flight_until, expires_at)
  SELECT $1, 'user', $5, 'stress-expired-' || n, sha256(convert_to('stress-' || n, 'UTF8')), 'done', 201,
    now() - interval '2 days', now() + CASE WHEN n <= $4 THEN interval '-2 days' ELSE interval '1 day' END
  FROM generate_series($2::int, $3::int) AS n`;
const NOTIFICATIONS_SQL = `INSERT INTO app.notifications (workspace_id, user_id, kind, subject_id, level,
    created_at)
  SELECT $1, $5, 'post_published', gen_random_uuid(), 'stress',
    now() - CASE WHEN n <= $4 THEN interval '100 days' ELSE interval '0' END
  FROM generate_series($2::int, $3::int) AS n`;
const BUCKETS_SQL = `INSERT INTO app.rate_buckets (scope, key, tokens, refilled_at)
  SELECT 'ip', '${RATE_KEY_MARK}' || lpad(to_hex(n), ${64 - RATE_KEY_MARK.length}, '0'), 1,
    now() - CASE WHEN n <= $3 THEN interval '60 days' ELSE interval '0' END
  FROM generate_series($1::int, $2::int) AS n`;

/** What a statement plants, as `planting.mjs` says it: the table it writes and how many rows. */
export const writes = (sql, rows) => ({ name: /^(?:INSERT INTO|UPDATE) (app\.\w+)/.exec(sql)[1], rows });

/**
 * The statements that plant `size` due rows in each table, and a few that are not due, in a workspace whose
 * `2 * operationsFor(size)` operations have settled. Each is `[sql, values, what]`, to be run in this order.
 */
export function expiredStatements({ workspace, author }, size) {
  const each = (total, statement) =>
    batches(total).map(([from, to]) => {
      const [sql, values] = statement(from, to);
      return [sql, values, writes(sql, to - from + 1)];
    });
  const inWorkspace = (sql) => (from, to) => [sql, [workspace, from, to]];
  return [
    [AGE_SQL, [workspace, operationsFor(size)], writes(AGE_SQL, operationsFor(size))],
    analysed("operations"),
    ...each(size, inWorkspace(attemptsSql("<", "2 years"))),
    ...each(size, inWorkspace(attemptsSql(">", "30 days"))),
    analysed("operation_attempts"),
    ...each(size, inWorkspace(ledgerSql("posts", "30 days"))),
    ...each(Math.min(KEPT, size), inWorkspace(ledgerSql("posts-recent", "0 days"))),
    ...each(size + KEPT, (from, to) => [KEYS_SQL, [workspace, from, to, size, author]]),
    ...each(size + KEPT, (from, to) => [NOTIFICATIONS_SQL, [workspace, from, to, size, author]]),
    ...each(size + KEPT, (from, to) => [BUCKETS_SQL, [from, to, size]]),
  ];
}

// What marks each table's rows as the case's own, so what the app writes beside them is never counted. Attempts are
// counted by the workspace, whose settled operations no worker tries again.
const OWN_ROWS = {
  idempotency_keys: "key LIKE 'stress-expired-%'",
  notifications: "level = 'stress'",
  operation_attempts: null,
  provider_quota_ledger: "provider_account_id = 'stress-expired'",
  rate_buckets: `key LIKE '${RATE_KEY_MARK}%'`,
};

// The case's rows of a table, the workspace standing at `place` of the statement's values where the mark needs it.
const ownRows = (table, workspace, place) =>
  OWN_ROWS[table] === null ? [`workspace_id = $${place}`, [workspace]] : [OWN_ROWS[table], []];

const counted = async (world, table, where, values) =>
  (await world.client.query(`SELECT count(*)::int AS n FROM app.${table} WHERE ${where}`, values)).rows[0].n;

/** How many of the case's rows each table still holds. */
export async function expiredCounts(world, workspace) {
  const found = {};
  for (const table of EXPIRED_TABLES) {
    const [where, values] = ownRows(table, workspace, 1);
    found[table] = await counted(world, table, where, values);
  }
  return found;
}

const CLASS_SQL = `SELECT event_column, scan_filter, clock_timestamp() - retain AS cutoff
  FROM app.retention_classes WHERE class = $1`;

/** How many of the case's rows in each table its retention class removes now, by the statement the purge selects with. */
export async function expiredDue(world, workspace) {
  const found = {};
  for (const table of EXPIRED_TABLES) {
    const { rows } = await world.client.query(CLASS_SQL, [`app.${table}`]);
    const [{ event_column, scan_filter, cutoff }] = rows;
    const [own, values] = ownRows(table, workspace, 2);
    const where = `${own} AND (${scan_filter}) AND (${event_column}) < $1`;
    found[table] = await counted(world, table, where, [cutoff, ...values]);
  }
  return found;
}

/**
 * The seconds each table's purge took, from looks of `{ at, counts }`: from the last one before any row went to the
 * first with none of its `due` rows left, or null when that never came.
 */
export function tableSeconds(looks, due) {
  return Object.fromEntries(
    Object.entries(looks[0].counts).map(([table, planted]) => {
      const done = looks.find((look) => look.counts[table] <= planted - due[table]);
      if (!done) return [table, null];
      const fell = looks.findIndex((look) => look.counts[table] < planted);
      return [table, Math.round((done.at - looks[fell - 1].at) / 1000)];
    }),
  );
}
