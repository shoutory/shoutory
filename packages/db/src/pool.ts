import { drizzle } from "drizzle-orm/node-postgres";
import { type ClientBase, Pool, type PoolClient } from "pg";

export type AppPool = Pool;
export type AppPoolClient = PoolClient;
/** A connection as the pool first makes it, before anyone holds it. */
export type AppConnection = ClientBase;

export const createAuthDb = (pool: AppPool) => drizzle(pool);
export type AuthDb = ReturnType<typeof createAuthDb>;

export const POOL_MAX_CONNECTIONS = 10;
// A publish loop can hold two connections at once (its turn and the heartbeat of its lease), and the relays, the tick
// and the jobs hold a few more: twice the providers' declared concurrency plus those must fit.
export const WORKER_POOL_MAX = 40;
const CONNECT_TIMEOUT_MS = 5_000;
// A new backend compiles each PL/pgSQL function and plans each statement again, so idle connections outlive the 30 s
// worker tick and two are never closed.
const IDLE_TIMEOUT_MS = 60_000;
const MIN_CONNECTIONS = 2;
const STATEMENT_TIMEOUT_MS = 30_000;
const IDLE_IN_TRANSACTION_TIMEOUT_MS = 60_000;

// Sent in the startup packet, so it works against any PostgreSQL with no superuser. The idle bound ends a session that
// leaked an open transaction, which would otherwise hold its locks and the vacuum horizon for good.
// JIT is off because PostgreSQL's cost estimate misjudges when it pays: a claim of a few ms spent over 500 ms compiling.
// https://www.postgresql.org/docs/19/release-19.html
export const SESSION_OPTIONS = `-c statement_timeout=${STATEMENT_TIMEOUT_MS} -c idle_in_transaction_session_timeout=${IDLE_IN_TRANSACTION_TIMEOUT_MS} -c jit=off`;

// Every wait is bounded: without a connect timeout node-postgres waits forever, and an idle client that fails with
// no `error` listener crashes the process.
export function createAppPool(
  url: string,
  onError: (error: Error) => void,
  max = POOL_MAX_CONNECTIONS,
  name?: string,
  // Run on each new connection before it is handed out; a rejection ends the connection and fails the request for it.
  onConnect?: (client: AppConnection) => Promise<void>,
): AppPool {
  const pool = new Pool({
    connectionString: url,
    max,
    min: MIN_CONNECTIONS,
    // The name shows in pg_stat_activity, so an operator can tell which process holds a connection.
    ...(name === undefined ? {} : { application_name: name }),
    ...(onConnect === undefined ? {} : { onConnect }),
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    idleTimeoutMillis: IDLE_TIMEOUT_MS,
    options: SESSION_OPTIONS,
  });
  pool.on("error", onError);
  return pool;
}
