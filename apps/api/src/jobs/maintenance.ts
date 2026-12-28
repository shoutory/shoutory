import {
  HEAD_OBJECT_FOLDER,
  headObjectKey,
  INSTANCE_CHAIN,
  parseHeadObjectKey,
} from "@shoutory/core/audit/signing";
import { listedPages, type StorageDriver } from "@shoutory/core/storage";
import { withSystem } from "@shoutory/db/context/system";
import { withAdvisoryLock } from "@shoutory/db/locks";
import type { AppPool } from "@shoutory/db/pool";
import type { Logger } from "../logging/logger.js";
import { sweepStaleFiles } from "../storage/fs-sweep.js";
import { PARTITION_CLASSES } from "./registry.js";

// A purge call removes at most this many rows; the job calls again while one comes back full, and stops after
// MAX_PURGE_CALLS so one run cannot hold a connection for ever: the next night continues.
const PURGE_BATCH = 5_000;
const MAX_PURGE_CALLS = 1_000;

// One instance-wide key for every statement that takes ACCESS EXCLUSIVE on a partitioned parent.
const PARTITION_LOCK_KEY = "partitions";

type SystemTx = Parameters<Parameters<typeof withSystem>[2]>[0];
const underPartitionLock = <T>(pool: AppPool, run: (tx: SystemTx) => Promise<T>): Promise<T> =>
  withSystem(pool, "maintenance", (tx) =>
    withAdvisoryLock(tx, "maintenance", () => run(tx), PARTITION_LOCK_KEY),
  );

export function ensurePartitions(pool: AppPool): Promise<number> {
  return underPartitionLock(
    pool,
    async (tx) =>
      (await tx.query<{ made: number }>("SELECT app.ensure_partitions() AS made")).rows[0]?.made ?? 0,
  );
}

// A bulk import that stopped moving: a commit with no live event goes back to validated, and a fetch past its two hours
// ends with a row reason, so a job never waits for ever on work that was lost.
export function sweepImports(pool: AppPool): Promise<number> {
  return withSystem(
    pool,
    "maintenance",
    async (tx) => (await tx.query<{ n: number }>("SELECT app.import_sweep() AS n")).rows[0]?.n ?? 0,
  );
}

interface DroppedHead {
  readonly workspace_id: string | null;
  readonly day: string;
}

// The heads of a dropped leaf are gone from the database; their copies outside it go after the transaction. A delete
// that fails is tried for every day and then fails the job, so the operator sees it.
async function deleteHeadObjects(
  storage: StorageDriver,
  dropped: readonly DroppedHead[],
  logger: Logger,
): Promise<void> {
  let failure: unknown;
  for (const head of dropped) {
    try {
      await storage.delete(headObjectKey(head.workspace_id ?? INSTANCE_CHAIN, head.day));
    } catch (error) {
      logger.error({ err: error, day: head.day }, "an audit head object was not deleted");
      failure ??= error;
    }
  }
  if (failure !== undefined) throw failure;
}

// Head objects whose day is past the longest window and has neither a head nor a row left: what a delete that failed
// after its leaf was dropped left behind. The keys come sorted by day, oldest first, so the old ones are reached first.
async function sweepHeadObjects(pool: AppPool, storage: StorageDriver, now: Date): Promise<void> {
  for await (const keys of listedPages(storage, HEAD_OBJECT_FOLDER)) {
    const named = keys.flatMap((key) => {
      const found = parseHeadObjectKey(key);
      return found === undefined
        ? []
        : [{ key, day: found.day, workspace_id: found.chain === INSTANCE_CHAIN ? null : found.chain }];
    });
    if (named.length === 0) continue;
    const days = JSON.stringify(named.map(({ day, workspace_id }) => ({ day, workspace_id })));
    const gone = await withSystem(pool, "maintenance", (tx) =>
      tx.query<{ workspace_id: string | null; day: string }>(
        "SELECT workspace_id, day::text AS day FROM app.audit_heads_gone($1::jsonb, $2)",
        [days, now],
      ),
    );
    const goneKeys = new Set(
      gone.rows.map((row) => headObjectKey(row.workspace_id ?? INSTANCE_CHAIN, row.day)),
    );
    for (const { key } of named) if (goneKeys.has(key)) await storage.delete(key);
  }
}

export async function purgeExpired(
  pool: AppPool,
  retentionClass: string,
  logger: Logger,
  storage?: StorageDriver,
  now: Date = new Date(),
  /** Asked between batches: a run whose time is up leaves the rest of the class to the next one. */
  over: () => boolean = () => false,
): Promise<number> {
  const total = await purgeCalls(pool, retentionClass, logger, storage, over);
  if (storage && retentionClass === "audit_logs") await sweepHeadObjects(pool, storage, now);
  return total;
}

// A partition class takes the same lock as `ensurePartitions`, so a purge never races it on one parent.
async function purgeCalls(
  pool: AppPool,
  retentionClass: string,
  logger: Logger,
  storage: StorageDriver | undefined,
  over: () => boolean,
): Promise<number> {
  let total = 0;
  const partitioned = (PARTITION_CLASSES as readonly string[]).includes(retentionClass);
  const purge = (tx: SystemTx) =>
    tx.query<{ removed: string; skipped: string[]; dropped: DroppedHead[] }>(
      "SELECT removed, skipped, dropped FROM app.purge_expired($1)",
      [retentionClass],
    );
  for (let call = 0; call < MAX_PURGE_CALLS; call++) {
    const result = await (partitioned
      ? underPartitionLock(pool, purge)
      : withSystem(pool, "maintenance", purge));
    const row = result.rows[0];
    const removed = Number(row?.removed ?? 0);
    total += removed;
    if (storage && row?.dropped.length) await deleteHeadObjects(storage, row.dropped, logger);
    if (row?.skipped.length) {
      logger.warn(
        { class: retentionClass, skipped: row.skipped },
        "purge kept leaves that hold undispatched events",
      );
    }
    if (removed < PURGE_BATCH || over()) return total;
  }
  logger.warn(
    { class: retentionClass, removed: total },
    "purge stopped at its call limit; the next run continues",
  );
  return total;
}

export async function sweepUploadParts(root: string, logger: Logger): Promise<void> {
  const { removed, visited, cut } = await sweepStaleFiles(root, new Date());
  if (cut) logger.warn({ removed, visited }, "the sweep of upload parts stopped at its deadline");
  else logger.info({ removed, visited }, "the sweep of upload parts finished");
}
