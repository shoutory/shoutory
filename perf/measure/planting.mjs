// The statements that plant a case's rows, on a session of the harness's own.

/**
 * How long one planting statement may take before it is a fault. A batch of a full run takes well under a minute; the
 * statements that settle the planted rows are not batched, and each takes all of its rows at once.
 */
export const PLANT_LIMIT_MS = 600_000;
const CANCELLED = "57014";

const toStderr = (line) => process.stderr.write(`${line}\n`);

// The statements of one table that follow each other, so that the table is said once.
function byTable(statements) {
  const runs = [];
  for (const statement of statements) {
    const name = statement[2]?.name;
    if (runs.length > 0 && runs.at(-1).name === name) runs.at(-1).statements.push(statement);
    else runs.push({ name, statements: [statement] });
  }
  return runs;
}

async function plantedTable(session, { name, statements }, limitMs) {
  for (const [sql, values, planting] of statements) {
    try {
      await session.query(sql, values);
    } catch (error) {
      if (error.code !== CANCELLED) throw error;
      const what = `planting ${name}: a statement for ${planting?.rows} rows`;
      throw new Error(`${what} passed its limit of ${limitMs / 1000} s`, { cause: error });
    }
  }
}

/**
 * Runs `[sql, values, { name, rows }]` in order, each under the time limit, and says each table with its rows and
 * seconds; a statement that plants nothing has no third element. With `replica` the rows pass the database's guards.
 */
export async function planted(
  world,
  statements,
  { replica = false, limitMs = PLANT_LIMIT_MS, log = toStderr } = {},
) {
  const session = await world.connect();
  const started = Date.now();
  let written = 0;
  try {
    await session.query(`SET statement_timeout = ${limitMs}`);
    if (replica) await session.query("SET session_replication_role = replica");
    for (const table of byTable(statements)) {
      const began = Date.now();
      await plantedTable(session, table, limitMs);
      if (table.name === undefined) continue;
      const rows = table.statements.reduce((sum, [, , planting]) => sum + planting.rows, 0);
      written += rows;
      log(`planted ${table.name}: ${rows} rows in ${Math.round((Date.now() - began) / 1000)} s`);
    }
  } finally {
    await session.end();
  }
  return { rows: written, seconds: Math.round((Date.now() - started) / 1000) };
}
