import { type StorageDriver, StorageError } from "@shoutory/core/storage";
import type { AppPool } from "@shoutory/db/pool";
import { HOUSEKEEPING_QUEUES } from "../jobs/registry.js";
import { isRestoredCopy } from "../restore/mark.js";

// What is wrong with the installation as a whole, as data. No entry names a workspace, a person or any other subject.
export type Cause =
  | {
      readonly cause:
        | "restored_copy"
        | "ledger_unreadable"
        | "no_worker"
        | "outbox_lag"
        | "jobs_not_installed"
        | "job_lag"
        | "partitions_short";
    }
  | { readonly cause: "purge_overdue"; readonly count: number };

export interface StatusDeps {
  readonly pool: AppPool;
  /** Where the restore records are kept; absent, only a running restore is seen. */
  readonly ledger?: StorageDriver | undefined;
  readonly now: Date;
}

// A worker counts as stale after 90 s inside `app.worker_status()`.
const OUTBOX_LAG_SECONDS = 60;
const JOB_LAG_SECONDS = 120;
/** A purge is late a day after it was due: until then it may still be waiting for work in flight. */
const PURGE_LATE_MS = 24 * 60 * 60_000;
/** A partitioned table needs this many leaves that start after now, or a late write finds no partition. */
const MIN_FUTURE_LEAVES = 2;

// Every range-partitioned table of the `app` schema whose key is a timestamptz, from the catalog, so a table added
// later is covered without a list; a hash or list table has no time runway. The lower bound is read from the bound
// expression, which prints its own UTC offset, so the session zone is moot.
const SHORT_TABLES = `
  SELECT parent.relname AS name
  FROM pg_partitioned_table pt
  JOIN pg_class parent ON parent.oid = pt.partrelid
  JOIN pg_namespace ns ON ns.oid = parent.relnamespace AND ns.nspname = 'app'
  JOIN pg_attribute key ON key.attrelid = parent.oid AND key.attnum = pt.partattrs[0]
  LEFT JOIN pg_inherits inh ON inh.inhparent = parent.oid
  LEFT JOIN pg_class leaf ON leaf.oid = inh.inhrelid
  LEFT JOIN LATERAL (
    SELECT substring(pg_get_expr(leaf.relpartbound, leaf.oid) FROM 'FROM \\(''([^'']+)''')::timestamptz AS lower
  ) bound ON true
  WHERE pt.partstrat = 'r' AND key.atttypid = 'timestamptz'::regtype
  GROUP BY parent.relname
  HAVING count(*) FILTER (WHERE bound.lower > now()) < $1`;

async function rows<R>(pool: AppPool, sql: string, values: unknown[] = []): Promise<R[]> {
  return (await pool.query(sql, values)).rows as R[];
}

async function restoreCauses({ pool, ledger }: StatusDeps): Promise<Cause[]> {
  try {
    return (await isRestoredCopy(pool, ledger)) ? [{ cause: "restored_copy" }] : [];
  } catch (error) {
    if (!(error instanceof StorageError)) throw error;
    return [{ cause: "ledger_unreadable" }];
  }
}

// A stale worker row beside a fresh one is ignored: worker ids are per process and a dead worker's row stays for days.
async function workerCauses({ pool }: StatusDeps): Promise<Cause[]> {
  const workers = await rows<{ stale: boolean }>(pool, "SELECT stale FROM app.worker_status()");
  return workers.some((worker) => !worker.stale) ? [] : [{ cause: "no_worker" }];
}

async function outboxCauses({ pool }: StatusDeps): Promise<Cause[]> {
  const [outbox] = await rows<{ lag: number }>(pool, "SELECT app.outbox_lag() AS lag");
  return (outbox?.lag ?? 0) > OUTBOX_LAG_SECONDS ? [{ cause: "outbox_lag" }] : [];
}

async function jobCauses({ pool }: StatusDeps): Promise<Cause[]> {
  const [jobs] = await rows<{ installed: boolean; lag_seconds: number | null }>(
    pool,
    "SELECT installed, lag_seconds FROM app.job_lag($1)",
    [HOUSEKEEPING_QUEUES],
  );
  if (!jobs?.installed) return [{ cause: "jobs_not_installed" }];
  return (jobs.lag_seconds ?? 0) > JOB_LAG_SECONDS ? [{ cause: "job_lag" }] : [];
}

async function partitionCauses({ pool }: StatusDeps): Promise<Cause[]> {
  const short = await rows(pool, SHORT_TABLES, [MIN_FUTURE_LEAVES]);
  return short.length > 0 ? [{ cause: "partitions_short" }] : [];
}

async function purgeCauses({ pool, now }: StatusDeps): Promise<Cause[]> {
  const [late] = await rows<{ count: string }>(pool, "SELECT app.purge_overdue_count($1) AS count", [
    new Date(now.getTime() - PURGE_LATE_MS),
  ]);
  const count = Number(late?.count ?? 0);
  return count > 0 ? [{ cause: "purge_overdue", count }] : [];
}

/** Every cause there is now, in a fixed order; an empty list means nothing is wrong. */
export async function statusCauses(deps: StatusDeps): Promise<Cause[]> {
  const checks = [restoreCauses, workerCauses, outboxCauses, jobCauses, partitionCauses, purgeCauses];
  const found: Cause[] = [];
  for (const check of checks) found.push(...(await check(deps)));
  return found;
}
