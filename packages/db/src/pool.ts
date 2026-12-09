import { drizzle } from "drizzle-orm/node-postgres";
import { Pool, type PoolClient } from "pg";

export type AppPool = Pool;
export type AppPoolClient = PoolClient;

export const createAuthDb = (pool: AppPool) => drizzle(pool);
export type AuthDb = ReturnType<typeof createAuthDb>;

const MAX_CONNECTIONS = 10;
// A publish loop can hold two connections at once (its turn and the heartbeat of its lease), and the relays, the tick
// and the jobs hold a few more: twice the providers' declared concurrency plus those must fit.
export const WORKER_POOL_MAX = 40;
const CONNECT_TIMEOUT_MS = 5_000;
// A new backend compiles each PL/pgSQL function and plans each statement again, so idle connections outlive the 30 s
// worker tick and two are never closed.
const IDLE_TIMEOUT_MS = 60_000;
const MIN_CONNECTIONS = 2;
const STATEMENT_TIMEOUT_MS = 30_000;

// Every wait is bounded: without a connect timeout node-postgres waits forever, and an idle client that fails with
// no `error` listener crashes the process.
export function createAppPool(
  url: string,
  onError: (error: Error) => void,
  max = MAX_CONNECTIONS,
  name?: string,
): AppPool {
  const pool = new Pool({
    connectionString: url,
    max,
    min: MIN_CONNECTIONS,
    // The name shows in pg_stat_activity, so an operator can tell which process holds a connection.
    ...(name === undefined ? {} : { application_name: name }),
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    idleTimeoutMillis: IDLE_TIMEOUT_MS,
    options: `-c statement_timeout=${STATEMENT_TIMEOUT_MS}`,
  });
  pool.on("error", onError);
  return pool;
}
