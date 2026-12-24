import type { Pool, PoolClient } from "pg";

// A code path takes classes in the order listed here.
const CLASS_IDS = { migrate: 1, channel: 2, maintenance: 3, instance_admins: 4, restore: 5 } as const;
export type LockClass = keyof typeof CLASS_IDS;

export interface QueryOnly {
  query(text: string, values?: unknown[]): Promise<{ rowCount: number | null }>;
}

/**
 * The migrate class is instance-wide and held at session level on its own connection, so a migration file that
 * must run outside a transaction stays covered; the callback gets that connection.
 */
export function withAdvisoryLock<T>(
  pool: Pool,
  lockClass: "migrate",
  run: (client: PoolClient) => Promise<T>,
): Promise<T>;
// The restore class is instance-wide and held at session level for the whole command. It is not waited for: while
// another holds it, `run` is not called and the answer is undefined.
export function withAdvisoryLock<T>(
  pool: Pool,
  lockClass: "restore",
  run: () => Promise<T>,
): Promise<T | undefined>;
// Transaction-scoped: `tx` must already be inside a transaction, which releases the lock.
export function withAdvisoryLock<T>(
  tx: QueryOnly,
  lockClass: "channel" | "maintenance" | "instance_admins",
  run: () => Promise<T>,
  key: string,
): Promise<T>;
export function withAdvisoryLock<T>(
  db: Pool | QueryOnly,
  lockClass: LockClass,
  run: (client: PoolClient) => Promise<T>,
  key = "",
): Promise<T | undefined> {
  const id = CLASS_IDS[lockClass];
  if (lockClass === "migrate" || lockClass === "restore")
    return withSessionLock(db as Pool, { id, key, wait: lockClass === "migrate" }, run);
  return withTransactionLock(db as QueryOnly, id, key, run as () => Promise<T>);
}

/**
 * Runs `work` on a client taken from the pool. A pool takes its own error listener off a client while it is checked out,
 * so a connection the server ends between two statements would be an uncaught exception that stops the process: the
 * listener here keeps it from being one, and the work rejects with it when the work ends. A connection lost after the
 * work succeeded rejects as well, which `withTenant` does not do: it cannot be shown that the result reached the caller
 * safely, so the call reports failure, the safe direction. `doom` marks a client in doubt, which is destroyed instead
 * of returned to the pool.
 */
export async function withHeldClient<T>(
  pool: Pool,
  work: (client: PoolClient, doom: () => void) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let lost: Error | undefined;
  let doomed = false;
  const onError = (error: Error): void => {
    lost ??= error;
  };
  client.on("error", onError);
  try {
    const result = await work(client, () => {
      doomed = true;
    });
    if (lost) throw lost;
    return result;
  } finally {
    client.off("error", onError);
    client.release(lost ?? doomed);
  }
}

interface SessionLock {
  readonly id: number;
  readonly key: string;
  readonly wait: boolean;
}

// Whether the lock was taken; a waited-for one is, or the call throws.
async function takeSessionLock(client: PoolClient, { id, key, wait }: SessionLock): Promise<boolean> {
  const call = wait ? "pg_advisory_lock($1, hashtext($2))" : "pg_try_advisory_lock($1, hashtext($2))";
  const answer = await client.query<{ taken: unknown }>(`SELECT ${call} AS taken`, [id, key]);
  return wait || answer.rows[0]?.taken === true;
}

// A connection in doubt (a failed lock or unlock call) is destroyed: closing the session frees any lock it holds.
function withSessionLock<T>(
  pool: Pool,
  lock: SessionLock,
  run: (client: PoolClient) => Promise<T>,
): Promise<T | undefined> {
  return withHeldClient(pool, async (client, doom) => {
    const unlock = () => client.query("SELECT pg_advisory_unlock($1, hashtext($2))", [lock.id, lock.key]);
    let taken: boolean;
    try {
      taken = await takeSessionLock(client, lock);
    } catch (error) {
      doom();
      throw error;
    }
    if (!taken) return undefined;
    let result: T;
    try {
      result = await run(client);
    } catch (error) {
      // The callback's error is the one the caller needs; a failed unlock only costs the connection.
      await unlock().catch(doom);
      throw error;
    }
    await unlock().catch((error: unknown) => {
      doom();
      throw error;
    });
    return result;
  });
}

async function withTransactionLock<T>(
  tx: QueryOnly,
  id: number,
  key: string,
  run: () => Promise<T>,
): Promise<T> {
  await tx.query("SELECT pg_advisory_xact_lock($1, hashtext($2))", [id, key]);
  // Outside a transaction the lock is already gone; refuse instead of running unprotected.
  const held = await tx.query(
    `SELECT 1 FROM pg_locks WHERE pid = pg_backend_pid() AND locktype = 'advisory'
       AND objsubid = 2 AND classid = $1 AND objid = hashtext($2)::oid`,
    [id, key],
  );
  if (held.rowCount === 0) throw new Error("withAdvisoryLock needs an open transaction for this lock class");
  return run();
}
