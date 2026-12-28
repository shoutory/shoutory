import { type StorageDriver, StorageError } from "@shoutory/core/storage";
import type { AppPool } from "@shoutory/db/pool";
import type { Manifest } from "@shoutory/provider-sdk/manifest";
import { HOUSEKEEPING_QUEUES } from "../jobs/registry.js";
import type { Logger } from "../logging/logger.js";
import type { RestoreCheck } from "../restore/guard.js";
import { isRestoredCopy } from "../restore/mark.js";
import { versionCauses } from "./version-causes.js";

// What is wrong with the installation as a whole, as data. No entry names a workspace, a person, a copy or any other
// subject: a network or a count at most. A late, missed or waiting post is a figure, never a cause.
type CauseCode =
  | "restored_copy"
  | "ledger_unreadable"
  | "no_worker"
  | "copy_vanished"
  | "figures_old"
  | "storage_low"
  | "memory_high"
  | "outbox_lag"
  | "jobs_not_installed"
  | "job_lag"
  | "partitions_short"
  | "purge_overdue"
  | "post_overdue"
  | "stuck_operation"
  | "reconcile_overdue"
  | "connections_high"
  | "network_failing"
  | "token_refresh_config"
  | "api_version_ending";

interface Cause {
  readonly cause: CauseCode;
  readonly count?: number;
  readonly provider_id?: string;
}

// What one check found: a cause, or one whose figure a copy could not read.
type Found = Cause & { readonly unread?: true };

export interface CauseReport {
  readonly causes: Cause[];
  /** The causes whose own read failed: not known, which is never the same as not there. */
  readonly unavailable: CauseCode[];
}

export interface StatusDeps {
  readonly pool: AppPool;
  /** Required of every evaluator: one without them would clear a cause the next one raises again. */
  readonly manifests: readonly Manifest[];
  /** Where the restore records are kept; absent, only a running restore is seen. */
  readonly ledger?: StorageDriver | undefined;
  /** The app's own look at them, shared with its requests, so the status address never waits long for the storage. */
  readonly restore?: RestoreCheck | undefined;
  readonly logger?: Logger | undefined;
  /** Only a test sets it. Otherwise the time is the database's, which every copy shares whatever its own clock says. */
  readonly now?: Date | undefined;
  /** Once it fires, no further check is started: the process is stopping. */
  readonly signal?: AbortSignal | undefined;
}

type Timed = StatusDeps & { readonly now: Date };

// A copy silent for this long is not running; `app.worker_status()` holds the same limit for workers.
const SILENT_MS = 90_000;
/** A silent copy stops being named after a day, or once a person dismisses it. */
const VANISHED_MS = 24 * 60 * 60_000;
const FIGURE_OLD_MS = 120_000;
const OUTBOX_LAG_SECONDS = 60;
const JOB_LAG_SECONDS = 120;
/** A purge is late a day after it was due: until then it may still be waiting for work in flight. */
const PURGE_LATE_MS = 24 * 60 * 60_000;
const POST_OVERDUE_SECONDS = 300;
const GIB = 1024 ** 3;
// Disk space is low under a tenth free and under 20 GiB, so that a large disk is not named early, or under 2 GiB.
const STORAGE_FLOOR = 2 * GIB;
const STORAGE_LOW = 20 * GIB;
const STORAGE_LOW_SHARE = 0.1;
const MEMORY_HIGH_SHARE = 0.9;
const CONNECTIONS_HIGH_SHARE = 0.8;
/** A partitioned table needs this many leaves that start after now, or a late write finds no partition. */
const MIN_FUTURE_LEAVES = 2;
/** The stored answer is read this long; an older one is worked out by the reader. */
const STORED_MS = 120_000;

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

export async function rows<R>(pool: AppPool, sql: string, values: unknown[] = []): Promise<R[]> {
  return (await pool.query(sql, values)).rows as R[];
}

export async function databaseNow(pool: AppPool): Promise<Date> {
  const [read] = await rows<{ now: Date }>(pool, "SELECT clock_timestamp() AS now");
  if (!read) throw new Error("the database answered with no time");
  return read.now;
}

const timed = async (deps: StatusDeps): Promise<Timed> => ({
  ...deps,
  now: deps.now ?? (await databaseNow(deps.pool)),
});

// Read live every time, never from the stored answer: a restore changes it at once.
async function restoreCauses({ pool, ledger, restore }: StatusDeps): Promise<Cause[]> {
  if (restore) {
    const state = await restore.live();
    if (state === "unreadable") return [{ cause: "ledger_unreadable" }];
    return state === "restored" ? [{ cause: "restored_copy" }] : [];
  }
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

interface Heard {
  readonly seen_at: Date;
  readonly stopped_at: Date | null;
  readonly dismissed_at: Date | null;
}

/** Nothing for a copy that signed off, was dismissed, or has been silent for a day. */
export function copyState(copy: Heard, now: Date): "running" | "vanished" | undefined {
  if (copy.stopped_at !== null || copy.dismissed_at !== null) return undefined;
  const silent = now.getTime() - copy.seen_at.getTime();
  if (silent < SILENT_MS) return "running";
  return silent < VANISHED_MS ? "vanished" : undefined;
}

/** A minute's figures are complete at its end. A copy that never stored one is measured from its start. */
export const figuresOld = (copy: { minute: Date | null; started_at: Date }, now: Date): boolean =>
  now.getTime() - (copy.minute ?? copy.started_at).getTime() > 60_000 + FIGURE_OLD_MS;

interface Copy extends Heard {
  readonly started_at: Date;
  readonly minute: Date | null;
  readonly figures: {
    storage_free: number | null;
    storage_total: number | null;
    mem_peak: number | null;
    mem_limit: number | null;
    cpu_allowed: number | null;
  } | null;
}

const storageLow = ({ figures }: Copy): boolean => {
  const free = figures?.storage_free ?? null;
  if (free === null) return false;
  const total = figures?.storage_total ?? 0;
  return free < STORAGE_FLOOR || (free < STORAGE_LOW && free < total * STORAGE_LOW_SHARE);
};

const storageUnread = ({ figures }: Copy): boolean =>
  figures?.storage_free === null && figures.storage_total === 0;

// Outside a container there is no figure of one to miss: only a copy that read other figures of its container and
// not its memory failed to read it.
const memoryUnread = ({ figures }: Copy): boolean =>
  figures !== null &&
  figures.mem_peak === null &&
  (figures.cpu_allowed !== null || figures.mem_limit !== null);

async function copyCauses({ pool, now }: Timed): Promise<Found[]> {
  const copies = await rows<Copy>(
    pool,
    "SELECT started_at, seen_at, stopped_at, dismissed_at, minute, figures FROM app.copy_status()",
  );
  const live = copies.filter((copy) => copyState(copy, now) === "running");
  const vanished = copies.filter((copy) => copyState(copy, now) === "vanished");
  const old = live.filter((copy) => figuresOld(copy, now));
  const low = live.some(storageLow);
  return [
    ...(vanished.length ? [{ cause: "copy_vanished" as const, count: vanished.length }] : []),
    ...(old.length ? [{ cause: "figures_old" as const, count: old.length }] : []),
    ...(low ? [{ cause: "storage_low" as const }] : []),
    ...(!low && live.some(storageUnread) ? [{ cause: "storage_low" as const, unread: true as const }] : []),
    ...(live.some(memoryUnread) ? [{ cause: "memory_high" as const, unread: true as const }] : []),
  ];
}

async function memoryCauses({ pool, now }: Timed): Promise<Cause[]> {
  const [read] = await rows<{ memory: number | null; kills: number | null }>(
    pool,
    "SELECT (f ->> 'memory')::float8 AS memory, (f ->> 'kills_day')::int AS kills FROM app.request_figures($1) AS f",
    [now],
  );
  const high = (read?.memory ?? 0) > MEMORY_HIGH_SHARE || (read?.kills ?? 0) > 0;
  return high ? [{ cause: "memory_high" }] : [];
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

async function purgeCauses({ pool, now }: Timed): Promise<Cause[]> {
  const [late] = await rows<{ count: string }>(pool, "SELECT app.purge_overdue_count($1) AS count", [
    new Date(now.getTime() - PURGE_LATE_MS),
  ]);
  const count = Number(late?.count ?? 0);
  return count > 0 ? [{ cause: "purge_overdue", count }] : [];
}

async function postCauses({ pool, now }: Timed): Promise<Cause[]> {
  const [oldest] = await rows<{ seconds: number | null }>(pool, "SELECT app.overdue_oldest($1) AS seconds", [
    now,
  ]);
  return (oldest?.seconds ?? 0) > POST_OVERDUE_SECONDS ? [{ cause: "post_overdue" }] : [];
}

async function operationCauses({ pool, now }: Timed): Promise<Cause[]> {
  const [read] = await rows<{ stuck: string; reconcile_overdue: string }>(
    pool,
    "SELECT stuck, reconcile_overdue FROM app.stuck_figures($1)",
    [now],
  );
  const stuck = Number(read?.stuck ?? 0);
  const late = Number(read?.reconcile_overdue ?? 0);
  return [
    ...(stuck > 0 ? [{ cause: "stuck_operation" as const, count: stuck }] : []),
    ...(late > 0 ? [{ cause: "reconcile_overdue" as const, count: late }] : []),
  ];
}

async function connectionCauses({ pool }: StatusDeps): Promise<Cause[]> {
  const [database] = await rows<{ used: string; max: number }>(
    pool,
    "SELECT connections_used AS used, connections_max AS max FROM app.database_figures()",
  );
  const high =
    Number(database?.used ?? 0) >= (database?.max ?? Number.POSITIVE_INFINITY) * CONNECTIONS_HIGH_SHARE;
  return high ? [{ cause: "connections_high" }] : [];
}

async function networkCauses({ pool, now }: Timed): Promise<Cause[]> {
  const failing = await rows<{ provider_id: string }>(
    pool,
    "SELECT provider_id FROM app.failing_networks($1) ORDER BY provider_id",
    [now],
  );
  return failing.map(({ provider_id }) => ({ cause: "network_failing", provider_id }));
}

async function refreshCauses({ pool }: StatusDeps): Promise<Cause[]> {
  const waiting = await rows<{ provider_id: string; channels: string }>(
    pool,
    "SELECT provider_id, channels FROM app.refresh_config_networks()",
  );
  return waiting.map(({ provider_id, channels }) => ({
    cause: "token_refresh_config",
    provider_id,
    count: Number(channels),
  }));
}

// Each check with the causes it can name, so that a check that fails says which are not known.
const CHECKS: ReadonlyArray<readonly [(deps: Timed) => Promise<Found[]>, readonly CauseCode[]]> = [
  [workerCauses, ["no_worker"]],
  [copyCauses, ["copy_vanished", "figures_old", "storage_low"]],
  [memoryCauses, ["memory_high"]],
  [outboxCauses, ["outbox_lag"]],
  [jobCauses, ["jobs_not_installed", "job_lag"]],
  [partitionCauses, ["partitions_short"]],
  [purgeCauses, ["purge_overdue"]],
  [postCauses, ["post_overdue"]],
  [operationCauses, ["stuck_operation", "reconcile_overdue"]],
  [connectionCauses, ["connections_high"]],
  [networkCauses, ["network_failing"]],
  [refreshCauses, ["token_refresh_config"]],
];

/** Every shared cause there is now, in a fixed order. When nothing at all can be read, the database is out. */
export async function workOutCauses(deps: Timed): Promise<CauseReport> {
  const found: Found[] = [];
  const unavailable: CauseCode[] = [];
  const failures: unknown[] = [];
  for (const [check, codes] of CHECKS) {
    if (deps.signal?.aborted) break;
    try {
      found.push(...(await check(deps)));
    } catch (error) {
      failures.push(error);
      unavailable.push(...codes);
    }
  }
  if (failures.length === CHECKS.length) throw failures[0];
  if (failures.length > 0)
    deps.logger?.error({ err: failures[0], unavailable }, "some causes could not be read");
  // Read from the build, not the database, so it is no part of the count of failed reads above.
  found.push(...versionCauses(deps.manifests, deps.now));
  const causes = found.filter((each) => !each.unread);
  // A cause that is named already is known, whatever else could not be read.
  const unknown = found.filter(({ unread, cause }) => unread && !causes.some((held) => held.cause === cause));
  return { causes, unavailable: [...unavailable, ...unknown.map(({ cause }) => cause)] };
}

interface Stored extends CauseReport {
  readonly evaluated_at: Date;
}

async function storedCauses(pool: AppPool): Promise<Stored | undefined> {
  const [row] = await rows<{ causes: CauseReport | null; evaluated_at: Date | null }>(
    pool,
    "SELECT causes, evaluated_at FROM app.causes_read()",
  );
  return row?.causes && row.evaluated_at ? { ...row.causes, evaluated_at: row.evaluated_at } : undefined;
}

/** What is wrong now: the restore state read live, the rest from the shared answer while it is fresh. */
export async function statusReport(deps: StatusDeps): Promise<CauseReport & { readonly evaluated_at: Date }> {
  const at = await timed(deps);
  const restore = await restoreCauses(at);
  const stored = await storedCauses(at.pool);
  const fresh = stored && at.now.getTime() - stored.evaluated_at.getTime() <= STORED_MS;
  const shared = fresh ? stored : { ...(await workOutCauses(at)), evaluated_at: at.now };
  return { ...shared, causes: [...restore, ...shared.causes] };
}

const named = ({ cause, provider_id }: Cause): string => `${cause}:${provider_id ?? ""}`;

function alertChanges(logger: Logger, before: readonly Cause[], after: readonly Cause[]): void {
  const alert = (cause: Cause, change: "raised" | "cleared") =>
    logger.warn({ ...cause, change }, "operator_alert");
  const held = new Set(before.map(named));
  const current = new Set(after.map(named));
  for (const cause of after) if (!held.has(named(cause))) alert(cause, "raised");
  for (const cause of before) if (!current.has(named(cause))) alert(cause, "cleared");
}

/**
 * Works the causes out for every copy, at most once a minute: the copy that wins the claim stores them and logs one
 * alert for each cause that appeared or cleared since the last answer.
 */
export async function evaluateCauses(deps: StatusDeps & { readonly logger: Logger }): Promise<void> {
  const at = await timed(deps);
  const [claim] = await rows<{ won: boolean }>(at.pool, "SELECT app.causes_claim($1) AS won", [at.now]);
  if (claim?.won) await storeCauses({ ...deps, now: at.now });
}

/** Works the causes out now and stores them over an older answer, whoever holds the minute's claim. */
export async function storeCauses(deps: StatusDeps & { readonly logger: Logger }): Promise<void> {
  const { pool, logger } = deps;
  const at = await timed(deps);
  const found = await workOutCauses(at);
  if (deps.signal?.aborted) return;
  const unread = ({ cause }: Cause) => found.unavailable.includes(cause);
  // A cause that could not be read is kept as it was: it is neither cleared now nor raised again later.
  const causes = [...found.causes, ...((await storedCauses(pool))?.causes ?? []).filter(unread)];
  const [kept] = await rows<{ replaced: CauseReport | null }>(
    pool,
    "SELECT replaced FROM app.causes_store($1, $2::jsonb)",
    [at.now, JSON.stringify({ causes, unavailable: found.unavailable })],
  );
  // No row: a later answer is there already, and that one's copy has said what changed.
  if (kept)
    alertChanges(
      logger,
      (kept.replaced?.causes ?? []).filter((held) => !unread(held)),
      found.causes,
    );
}
