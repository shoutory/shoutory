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

// A partition class takes the same lock as `ensurePartitions`, so a purge never races it on one parent.
export async function purgeExpired(pool: AppPool, retentionClass: string, logger: Logger): Promise<number> {
  let total = 0;
  const partitioned = (PARTITION_CLASSES as readonly string[]).includes(retentionClass);
  const purge = (tx: SystemTx) =>
    tx.query<{ removed: string; skipped: string[] }>("SELECT removed, skipped FROM app.purge_expired($1)", [
      retentionClass,
    ]);
  for (let call = 0; call < MAX_PURGE_CALLS; call++) {
    const result = await (partitioned
      ? underPartitionLock(pool, purge)
      : withSystem(pool, "maintenance", purge));
    const row = result.rows[0];
    const removed = Number(row?.removed ?? 0);
    total += removed;
    if (row?.skipped.length) {
      logger.warn(
        { class: retentionClass, skipped: row.skipped },
        "purge kept leaves that hold undispatched events",
      );
    }
    if (removed < PURGE_BATCH) return total;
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
