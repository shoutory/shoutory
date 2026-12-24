import { listedPages, type StorageDriver, StorageError } from "@shoutory/core/storage";
import { z } from "zod";

// A restored database is an older one. It holds a number the worker raises, and every number is also written to the
// ledger storage, which a restore does not take back: a database that is behind the storage is a restored copy.

/** A pool or one of its clients. */
export interface Queries {
  readonly query: (sql: string, values?: unknown[]) => Promise<{ rows: unknown[] }>;
}

export const RESTORED_COPY = "the database is a restored copy, or a restore is running";

const FOLDER = "marks/";
const KEY = /^marks\/(\d{20})$/;
const KEPT = 3;
const keyOf = (mark: bigint): string => `${FOLDER}${String(mark).padStart(20, "0")}`;

const stateRow = z.object({ mark: z.coerce.bigint(), holding: z.boolean(), stored: z.boolean() });
const raisedRow = z.object({ mark: z.coerce.bigint() });

export async function readRestoreState(db: Queries): Promise<z.output<typeof stateRow>> {
  const found = await db.query("SELECT mark, holding, stored FROM app.restore_state_read()");
  return stateRow.parse(found.rows[0]);
}

// In the storage, oldest first.
async function storedMarks(ledger: StorageDriver): Promise<bigint[]> {
  const found: bigint[] = [];
  for await (const keys of listedPages(ledger, FOLDER)) {
    for (const key of keys) {
      const digits = KEY.exec(key)?.[1];
      if (digits !== undefined) found.push(BigInt(digits));
    }
  }
  return found.sort((a, b) => (a < b ? -1 : 1));
}

/**
 * Whether the database may not be used: a restore is running, or the storage holds a later number than the database,
 * or it holds none although one has reached it. Without a ledger only the running restore is seen.
 */
export async function isRestoredCopy(db: Queries, ledger: StorageDriver | undefined): Promise<boolean> {
  // The storage is read first: an object follows the commit of its number, so a live database is never behind it.
  const marks = ledger ? await storedMarks(ledger) : undefined;
  const state = await readRestoreState(db);
  if (state.holding) return true;
  if (marks === undefined) return false;
  const newest = marks.at(-1);
  return newest === undefined ? state.stored : newest > state.mark;
}

// False when the storage already holds the number. The key is read first, for a store that ignores the condition.
async function writeMark(db: Queries, ledger: StorageDriver, mark: bigint): Promise<boolean> {
  const key = keyOf(mark);
  if ((await ledger.head(key)) !== null) return false;
  try {
    const body = new Blob([String(mark)]).stream() as ReadableStream<Uint8Array>;
    await ledger.put(key, body, 32, { ifAbsent: true });
  } catch (error) {
    if (error instanceof StorageError && error.kind === "exists") return false;
    throw error;
  }
  await db.query("SELECT app.restore_mark_stored()");
  for (const old of (await storedMarks(ledger)).slice(0, -KEPT)) await ledger.delete(keyOf(old));
  return true;
}

/** Raises the number and stores it. Undefined when the storage already held it, which only a copy can meet. */
export async function raiseMark(db: Queries, ledger: StorageDriver): Promise<bigint | undefined> {
  const raised = await db.query("SELECT app.restore_mark_raise() AS mark");
  const { mark } = raisedRow.parse(raised.rows[0]);
  return (await writeMark(db, ledger, mark)) ? mark : undefined;
}

/** Ends a restore with a number later than any the database or the storage has held, which makes the copy current. */
export async function finishRestore(db: Queries, ledger: StorageDriver): Promise<void> {
  const newest = (await storedMarks(ledger)).at(-1) ?? 0n;
  const { mark } = await readRestoreState(db);
  let next = mark + 1n;
  if (newest >= next) next = newest + 1n;
  await db.query("SELECT app.restore_finish($1)", [String(next)]);
  if (!(await writeMark(db, ledger, next)))
    throw new Error("the ledger storage already holds the next number");
}
