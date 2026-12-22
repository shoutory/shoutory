import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Pool, type PoolClient } from "pg";
import { withAdvisoryLock } from "../locks.js";
import { isBaselineFile, lintMigration, NO_TRANSACTION_MARKER } from "./lint.js";

export const migrationsDir = fileURLToPath(new URL("../../migrations", import.meta.url));

export interface Migration {
  name: string;
  sql: string;
  /** SHA-256 of the file bytes; an applied file that no longer matches is never run again. */
  checksum: string;
  /** The first line is the marker: the file runs alone, outside a transaction (for CONCURRENTLY). */
  noTransaction: boolean;
  /** The first line is the baseline marker: the file builds objects in an empty database and obeys no lock rule. */
  baseline: boolean;
}

/** A comment-only revision of an applied file: accepted only when the stored sum is `from` and the file's is `to`. */
export interface AcceptedRevision {
  readonly name: string;
  readonly from: string;
  readonly to: string;
}

/** Entries are added only for revisions that change comment lines; the SQL of an applied file never changes. */
export const ACCEPTED_REVISIONS: readonly AcceptedRevision[] = [];

export class MigrationChecksumError extends Error {
  constructor(name: string) {
    super(`migration ${name} was applied with different content; an applied file is never edited`);
    this.name = "MigrationChecksumError";
  }
}

export class MigrationLintError extends Error {
  constructor(findings: string[]) {
    super(`unsafe statements, nothing was applied:\n${findings.join("\n")}`);
    this.name = "MigrationLintError";
  }
}

export class MigrationFolderError extends Error {
  constructor(problem: string) {
    super(`the migrations folder is not valid, nothing was applied: ${problem}`);
    this.name = "MigrationFolderError";
  }
}

export class MigrationOldSetError extends Error {
  constructor(missing: string[]) {
    super(
      `this database was built from an older migration set; recreate it (recorded files not in the folder: ${missing.join(", ")})`,
    );
    this.name = "MigrationOldSetError";
  }
}

export class MigrationBaselineError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "MigrationBaselineError";
  }
}

export class MigrationInvalidIndexError extends Error {
  constructor(indexes: string[]) {
    super(
      `invalid indexes left by a failed concurrent build: ${indexes.join(", ")}; drop them and run again`,
    );
    this.name = "MigrationInvalidIndexError";
  }
}

export class MigrationLockTimeoutError extends Error {
  constructor() {
    super("a lock was not available in time, so the run stopped; nothing past the last recorded file ran");
    this.name = "MigrationLockTimeoutError";
  }
}

/** Waits for the migrate lock (default 15 minutes) and for each file's table locks (default 5 seconds). */
export interface MigrateLimits {
  lockWaitMs?: number;
  fileLockTimeoutMs?: number;
}

// The number of the last file of the shipped baseline: later files are ordinary files whatever their first line says.
const LAST_BASELINE_NUMBER = "0017";
const FILE_NAME = /^\d{4}_[a-z0-9_]+\.sql$/;
const CONNECT_TIMEOUT_MS = 10_000;
const LOCK_WAIT_MS = 15 * 60_000;
const FILE_LOCK_TIMEOUT_MS = 5_000;
const LOCK_NOT_AVAILABLE = "55P03";

// Numbers run 0001, 0002, ... with no gap and no repeat; any other .sql name is refused, not skipped.
function assertFolderNames(names: string[]): void {
  const odd = names.filter((name) => !FILE_NAME.test(name));
  if (odd.length > 0) throw new MigrationFolderError(`unexpected file name ${odd.join(", ")}`);
  names.forEach((name, index) => {
    const expected = String(index + 1).padStart(4, "0");
    if (name.slice(0, 4) !== expected) {
      throw new MigrationFolderError(`expected number ${expected} at position ${index + 1}, found ${name}`);
    }
  });
}

export async function loadMigrations(dir: string = migrationsDir): Promise<Migration[]> {
  const names = (await readdir(dir)).filter((name) => name.endsWith(".sql")).sort();
  assertFolderNames(names);
  return Promise.all(
    names.map(async (name) => {
      const bytes = await readFile(`${dir}/${name}`);
      const sql = bytes.toString("utf8");
      return {
        name,
        sql,
        checksum: createHash("sha256").update(bytes).digest("hex"),
        noTransaction: sql.split(/\r?\n/, 1)[0]?.trim() === NO_TRANSACTION_MARKER,
        baseline: isBaselineFile(sql),
      };
    }),
  );
}

// A failed concurrent build leaves an invalid index, and "IF NOT EXISTS" skips it on the rerun, so a marked file
// is never recorded while any invalid index exists.
async function assertNoInvalidIndex(client: PoolClient): Promise<void> {
  const invalid = await client.query(
    "SELECT indexrelid::regclass::text AS name FROM pg_index WHERE NOT indisvalid",
  );
  if (invalid.rows.length > 0)
    throw new MigrationInvalidIndexError(invalid.rows.map((row) => row.name as string));
}

// A marked file is one statement run on its own, so it must be safe to run again if the process stops before the
// record is written; an unmarked file and its record commit together.
async function applyOne(client: PoolClient, migration: Migration): Promise<void> {
  const record = () =>
    client.query("INSERT INTO app.schema_migrations (name, checksum) VALUES ($1, $2)", [
      migration.name,
      migration.checksum,
    ]);
  if (migration.noTransaction) {
    await client.query(migration.sql);
    await assertNoInvalidIndex(client);
    await record();
    return;
  }
  await client.query("BEGIN");
  try {
    await client.query(migration.sql);
    await record();
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

// The accepted revisions are checked before any is stored, so one refused file leaves every record as it was.
async function recordRevisions(client: PoolClient, revised: Migration[]): Promise<void> {
  if (revised.length === 0) return;
  await client.query("BEGIN");
  try {
    for (const { name, checksum } of revised) {
      await client.query("UPDATE app.schema_migrations SET checksum = $2 WHERE name = $1", [name, checksum]);
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

// The ledger is read once, before any file runs, so every rule below judges the same list.
async function readLedger(client: PoolClient): Promise<Map<string, string>> {
  await client.query("CREATE SCHEMA IF NOT EXISTS app");
  await client.query(
    `CREATE TABLE IF NOT EXISTS app.schema_migrations (
       name text PRIMARY KEY,
       checksum text NOT NULL,
       applied_at timestamptz NOT NULL DEFAULT now()
     )`,
  );
  const rows = (await client.query("SELECT name, checksum FROM app.schema_migrations")).rows as {
    name: string;
    checksum: string;
  }[];
  return new Map(rows.map((row) => [row.name, row.checksum]));
}

function revisedFiles(
  applied: Map<string, string>,
  migrations: Migration[],
  accepted: readonly AcceptedRevision[],
): Migration[] {
  const revised: Migration[] = [];
  for (const migration of migrations) {
    const recorded = applied.get(migration.name);
    if (recorded === undefined || recorded === migration.checksum) continue;
    const listed = accepted.some(
      ({ name, from, to }) => name === migration.name && from === recorded && to === migration.checksum,
    );
    if (!listed) throw new MigrationChecksumError(migration.name);
    revised.push(migration);
  }
  return revised;
}

// A baseline file builds objects in an empty database, so it may follow only baseline files: after any other recorded
// file the lock rules it skips would matter again. The marker counts only on the leading run of marked files of the
// folder, up to the last file of the shipped baseline: a marked file after an unmarked one, or after the last baseline
// file, would skip the lock rules on a database that holds live tables.
function assertBaselineAllowed(
  applied: Map<string, string>,
  migrations: Migration[],
  pending: Migration[],
): void {
  const marked = pending.filter(({ baseline }) => baseline);
  if (marked.length === 0) return;
  const prefix = new Set<string>();
  for (const { name, baseline } of migrations) {
    if (!baseline || name.slice(0, 4) > LAST_BASELINE_NUMBER) break;
    prefix.add(name);
  }
  const stray = marked.map(({ name }) => name).filter((name) => !prefix.has(name));
  if (stray.length > 0) {
    throw new MigrationBaselineError(
      `a baseline marker counts only on the leading run of baseline files up to number ${LAST_BASELINE_NUMBER}; marked outside it: ${stray.join(", ")}`,
    );
  }
  const baselineNames = new Set(migrations.filter(({ baseline }) => baseline).map(({ name }) => name));
  const unmarked = [...applied.keys()].filter((name) => !baselineNames.has(name));
  if (unmarked.length > 0) {
    throw new MigrationBaselineError(
      `a baseline file runs only on an empty database or one built from baseline files; recorded files that are not baseline files: ${unmarked.join(", ")}`,
    );
  }
}

// Runs under the migrate lock: the bootstrap and the read of what is applied must not race another runner.
async function applyPending(
  client: PoolClient,
  migrations: Migration[],
  fileLockTimeoutMs: number,
  accepted: readonly AcceptedRevision[],
): Promise<string[]> {
  // The client is dedicated to this run and discarded with its pool, so the setting never reaches other work.
  await client.query(`SET lock_timeout = ${Math.trunc(fileLockTimeoutMs)}`);
  const applied = await readLedger(client);
  const shipped = new Set(migrations.map(({ name }) => name));
  const gone = [...applied.keys()].filter((name) => !shipped.has(name));
  if (gone.length > 0) throw new MigrationOldSetError(gone);
  await recordRevisions(client, revisedFiles(applied, migrations, accepted));
  const pending = migrations.filter((migration) => !applied.has(migration.name));
  const highest = [...applied.keys()].sort().at(-1) ?? "";
  const behind = pending.filter(({ name }) => name < highest);
  if (behind.length > 0) {
    throw new MigrationFolderError(
      `pending ${behind.map(({ name }) => name).join(", ")} is numbered below the applied ${highest}`,
    );
  }
  assertBaselineAllowed(applied, migrations, pending);
  const unsafe = pending.flatMap(({ name, sql }) =>
    lintMigration(sql).map((found) => `${name}: ${found.rule}`),
  );
  if (unsafe.length > 0) throw new MigrationLintError(unsafe);
  for (const migration of pending) await applyOne(client, migration);
  return pending.map((migration) => migration.name);
}

/** Applies every pending file of `dir` as the connected role and returns the names it applied. */
export async function migrateDatabase(
  url: string,
  dir: string = migrationsDir,
  limits: MigrateLimits = {},
  accepted: readonly AcceptedRevision[] = ACCEPTED_REVISIONS,
): Promise<string[]> {
  const migrations = await loadMigrations(dir);
  // The pool-wide lock_timeout bounds the wait for the migrate lock; applyPending then sets the file limit.
  const pool = new Pool({
    connectionString: url,
    max: 1,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    options: `-c lock_timeout=${Math.trunc(limits.lockWaitMs ?? LOCK_WAIT_MS)}`,
  });
  try {
    return await withAdvisoryLock(pool, "migrate", (client) =>
      applyPending(client, migrations, limits.fileLockTimeoutMs ?? FILE_LOCK_TIMEOUT_MS, accepted),
    );
  } catch (error) {
    if ((error as { code?: string }).code === LOCK_NOT_AVAILABLE) throw new MigrationLockTimeoutError();
    throw error;
  } finally {
    await pool.end();
  }
}
