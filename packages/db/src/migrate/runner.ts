import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Pool, type PoolClient } from "pg";
import { withAdvisoryLock } from "../locks.js";
import {
  concurrentIndex,
  isBaselineFile,
  type LintRule,
  lintMigration,
  NO_TRANSACTION_MARKER,
} from "./lint.js";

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
  /** `newer`: every unknown file is numbered above this release's last, so a later release recorded it. */
  constructor(missing: string[], newer: boolean) {
    const files = `(recorded files not in this release: ${missing.join(", ")})`;
    super(
      newer
        ? `this database is from a newer release than this one ${files}; nothing was changed. Start that newer ` +
            "release again, or restore the backup taken before the update. If its notes say that it only added to " +
            "the database, this release also runs without migrating: docker compose up -d --no-deps shoutory worker"
        : `this database was built from a different set of migration files ${files}; nothing was changed. Start ` +
            "the release that last updated it, or restore the backup taken before the update",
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
  constructor(file?: string, cause?: unknown) {
    const where = file ? ` for ${file}` : "";
    super(
      `a lock was not available in time${where}, so the run stopped; nothing past the last recorded file ran`,
      { cause },
    );
    this.name = "MigrationLockTimeoutError";
  }
}

/**
 * Waits for the migrate lock (default 15 minutes) and for each file's table locks (default 5 seconds); a file that
 * meets a busy table is tried again after each pause. A file run outside a transaction waits without limit. `tell` is
 * given a line before such a wait and before each new try.
 */
export interface MigrateLimits {
  lockWaitMs?: number;
  fileLockTimeoutMs?: number;
  retryPausesMs?: readonly number[];
  tell?: (line: string) => void;
}

type FileRun = Required<Pick<MigrateLimits, "fileLockTimeoutMs" | "retryPausesMs" | "tell">>;

// The number of the last file of the shipped baseline: later files are ordinary files whatever their first line says.
const LAST_BASELINE_NUMBER = "0017";
// The rule of one table's policies a file binds from this number on: earlier files that break it are already applied
// somewhere, and an applied file is never edited.
const FIRST_ONE_POLICY_TABLE_NUMBER = "0053";
// Likewise the rule that SQL writing a due time converts no person's zone itself.
const FIRST_APP_TIME_NUMBER = "0067";
const FIRST_OF_RULE: Partial<Record<LintRule, string>> = {
  "policies-of-two-tables": FIRST_ONE_POLICY_TABLE_NUMBER,
  "person-zone-in-due-time": FIRST_APP_TIME_NUMBER,
};
const FILE_NAME = /^\d{4}_[a-z0-9_]+\.sql$/;
const CONNECT_TIMEOUT_MS = 10_000;
const LOCK_WAIT_MS = 15 * 60_000;
const FILE_LOCK_TIMEOUT_MS = 5_000;
const LOCK_NOT_AVAILABLE = "55P03";
const DEADLOCK_DETECTED = "40P01";
// Four pauses: a file is tried at most five times.
const RETRY_PAUSES_MS = [1_000, 2_000, 4_000, 8_000];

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

// A build that stopped part way left its index invalid under this file's own name, and the file is not yet recorded.
async function dropOwnInvalidIndex(client: PoolClient, index: string, table: string): Promise<void> {
  const found = await client.query(
    `SELECT i.indexrelid::regclass::text AS name FROM pg_index AS i JOIN pg_class AS c ON c.oid = i.indexrelid
     WHERE NOT i.indisvalid AND i.indrelid = to_regclass($1) AND c.relname = $2`,
    [table, index],
  );
  for (const { name } of found.rows as { name: string }[]) {
    await client.query(`DROP INDEX CONCURRENTLY IF EXISTS ${name}`);
  }
}

// A concurrent build waits for every older transaction, and a lock limit would cut that wait and leave the index
// invalid; it blocks no reads or writes meanwhile, so it waits as long as it takes, and says so.
async function runWithoutLockLimit(client: PoolClient, migration: Migration, limits: FileRun): Promise<void> {
  const built = concurrentIndex(migration.sql);
  await client.query("SET lock_timeout = 0");
  try {
    limits.tell(
      built
        ? `building index ${built.index} (${migration.name}); it waits for older transactions, with no time limit`
        : `running ${migration.name}; it waits for older transactions, with no time limit`,
    );
    if (built) await dropOwnInvalidIndex(client, built.index, built.table);
    await client.query(migration.sql);
  } finally {
    await client.query(`SET lock_timeout = ${limits.fileLockTimeoutMs}`);
  }
}

// A marked file is one statement run on its own, so it must be safe to run again if the process stops before the
// record is written; an unmarked file and its record commit together.
async function applyOne(client: PoolClient, migration: Migration, limits: FileRun): Promise<void> {
  const record = () =>
    client.query("INSERT INTO app.schema_migrations (name, checksum) VALUES ($1, $2)", [
      migration.name,
      migration.checksum,
    ]);
  if (migration.noTransaction) {
    await runWithoutLockLimit(client, migration, limits);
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

// A busy lock or a deadlock leaves nothing behind: the transaction rolled back, and a concurrent build's invalid
// index is dropped at the start of the next try. Any other error is the file's own and ends the run at once.
async function applyWithRetries(client: PoolClient, migration: Migration, limits: FileRun): Promise<void> {
  const tries = limits.retryPausesMs.length + 1;
  for (let attempt = 1; ; attempt += 1) {
    try {
      await applyOne(client, migration, limits);
      return;
    } catch (error) {
      const { code } = error as { code?: string };
      if (code !== LOCK_NOT_AVAILABLE && code !== DEADLOCK_DETECTED) throw error;
      const pause = limits.retryPausesMs[attempt - 1];
      if (pause === undefined) throw new MigrationLockTimeoutError(migration.name, error);
      limits.tell(
        `${migration.name} met a busy table; trying again in ${pause / 1000} s (try ${attempt + 1} of ${tries})`,
      );
      await delay(pause);
    }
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
  limits: FileRun,
  accepted: readonly AcceptedRevision[],
): Promise<string[]> {
  // The client is dedicated to this run and discarded with its pool, so the setting never reaches other work.
  await client.query(`SET lock_timeout = ${limits.fileLockTimeoutMs}`);
  const applied = await readLedger(client);
  const shipped = new Set(migrations.map(({ name }) => name));
  const gone = [...applied.keys()].filter((name) => !shipped.has(name));
  const last = migrations.at(-1)?.name.slice(0, 4) ?? "";
  const newer = gone.every((name) => name.slice(0, 4) > last);
  if (gone.length > 0) throw new MigrationOldSetError(gone, newer);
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
    lintMigration(sql)
      .filter(({ rule }) => name.slice(0, 4) >= (FIRST_OF_RULE[rule] ?? ""))
      .map((found) => `${name}: ${found.rule}`),
  );
  if (unsafe.length > 0) throw new MigrationLintError(unsafe);
  for (const migration of pending) await applyWithRetries(client, migration, limits);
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
  const run: FileRun = {
    fileLockTimeoutMs: Math.trunc(limits.fileLockTimeoutMs ?? FILE_LOCK_TIMEOUT_MS),
    retryPausesMs: limits.retryPausesMs ?? RETRY_PAUSES_MS,
    tell: limits.tell ?? (() => undefined),
  };
  // The pool-wide lock_timeout bounds the wait for the migrate lock; applyPending then sets the file limit.
  const pool = new Pool({
    connectionString: url,
    max: 1,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    options: `-c lock_timeout=${Math.trunc(limits.lockWaitMs ?? LOCK_WAIT_MS)}`,
  });
  try {
    return await withAdvisoryLock(pool, "migrate", (client) =>
      applyPending(client, migrations, run, accepted),
    );
  } catch (error) {
    if ((error as { code?: string }).code === LOCK_NOT_AVAILABLE) throw new MigrationLockTimeoutError();
    throw error;
  } finally {
    await pool.end();
  }
}
