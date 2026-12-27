import { randomUUID } from "node:crypto";
import { type StorageDriver, StorageError } from "@shoutory/core/storage";
import { type TenantTx, withTenant } from "@shoutory/db/context";
import { withSystem } from "@shoutory/db/context/system";
import type { AppPool } from "@shoutory/db/pool";
import type { Logger } from "../../logging/logger.js";
import { FS_UPLOAD_ID, partKey } from "../../media/shared.js";
import { beforeDeadline, removalDeadline } from "../../storage/deadline.js";
import type { S3Multipart } from "../../storage/s3-driver.js";

// The database decides what may go: `media_gc_take` reads the rule again under the row lock, and the job deletes only the
// keys it answers, outside any transaction. A failed delete leaves the asset deleted without the removal record, so the
// 30-day arm offers it again; a missing key is a no-op for both drivers, so the retry removes what is left.

const BATCH = 200;
const MAX_BATCHES = 50;
const DEFAULT_DEADLINE_MS = 10 * 60_000;

export interface GcDeps {
  readonly pool: AppPool;
  readonly storage: StorageDriver;
  /** Set when the storage is S3: gives up an upload in parts that was never finished. */
  readonly multipart?: Pick<S3Multipart, "abort"> | undefined;
  readonly logger: Logger;
}
interface GcRun extends GcDeps {
  /** Ends when the run's time does. */
  readonly deadline: AbortSignal;
}
export interface GcResult {
  taken: number;
  removed: number;
  failed: number;
  cut: boolean;
}
interface Candidate {
  workspace_id: string;
  asset_id: string;
  arm: string;
}

const asJobOf = <T>(pool: AppPool, workspaceId: string, work: (tx: TenantTx) => Promise<T>) =>
  withTenant(pool, { principalKind: "job", principalId: randomUUID(), workspaceIds: [workspaceId] }, work);

interface OpenParts {
  upload_id: string;
  object_key: string;
  count: number;
}
const OPEN_PARTS = `SELECT u.multipart_upload_id AS upload_id, a.object_key,
    ceil(u.declared_size::numeric / u.part_size)::int AS count
  FROM app.media_uploads AS u JOIN app.media_assets AS a ON a.workspace_id = u.workspace_id AND a.id = u.media_id
  WHERE u.workspace_id = $1 AND u.media_id = $2 AND u.multipart_upload_id IS NOT NULL AND u.completed_at IS NULL`;

const take = (pool: AppPool, candidate: Candidate) =>
  asJobOf(pool, candidate.workspace_id, async (tx) => {
    const found = await tx.query<{ object_key: string }>(
      "SELECT object_key FROM app.media_gc_take($1, $2, $3)",
      [candidate.workspace_id, candidate.asset_id, candidate.arm],
    );
    const keys = found.rows.map((row) => row.object_key);
    if (keys.length === 0) return { keys, open: undefined };
    const parts = await tx.query<OpenParts>(OPEN_PARTS, [candidate.workspace_id, candidate.asset_id]);
    return { keys, open: parts.rows[0] };
  });

// On the filesystem the parts are objects of their own; in S3 the storage upload that holds them is aborted.
const partKeys = ({ workspace_id: ws, asset_id: id }: Candidate, open: OpenParts | undefined): string[] =>
  open?.upload_id === FS_UPLOAD_ID
    ? Array.from({ length: open.count }, (_, at) => partKey(ws, id, at + 1))
    : [];

async function abortParts(deps: GcRun, mediaId: string, open: OpenParts): Promise<number> {
  try {
    await deps.multipart?.abort(open.object_key, open.upload_id);
    return 0;
  } catch (error) {
    if (!(error instanceof StorageError)) throw error;
    const what = { mediaId, storageError: error.kind, storageCode: error.cause };
    deps.logger.warn(what, "a multipart upload could not be aborted");
    return 1;
  }
}

// A storage failure of one key is logged with the asset and its class, never the key, and the others are still tried.
// After the deadline none is started: on a hung disk each would hold a thread of the file pool.
async function removeKeys(
  { storage, logger, deadline }: GcRun,
  keys: readonly string[],
  mediaId: string,
): Promise<number> {
  let failed = 0;
  for (const [at, key] of keys.entries()) {
    if (deadline.aborted) {
      logger.warn({ mediaId }, "media objects were not started: the run's deadline had passed");
      return failed + keys.length - at;
    }
    try {
      if (await beforeDeadline(storage.delete(key), deadline)) continue;
      failed++;
      logger.warn({ mediaId }, "a media object was not deleted before the run's deadline");
    } catch (error) {
      if (!(error instanceof StorageError)) throw error;
      failed++;
      const what = { mediaId, storageError: error.kind, storageCode: error.cause };
      logger.warn(what, "a media object could not be deleted");
    }
  }
  return failed;
}

async function collectOne(deps: GcRun, candidate: Candidate): Promise<"skipped" | "removed" | "failed"> {
  const { keys, open } = await take(deps.pool, candidate);
  if (keys.length === 0) return "skipped";
  let failed = await removeKeys(deps, [...keys, ...partKeys(candidate, open)], candidate.asset_id);
  if (open && open.upload_id !== FS_UPLOAD_ID) failed += await abortParts(deps, candidate.asset_id, open);
  if (failed > 0) return "failed";
  await asJobOf(deps.pool, candidate.workspace_id, (tx) =>
    tx.query("SELECT app.media_object_removed($1, $2)", [candidate.workspace_id, candidate.asset_id]),
  );
  return "removed";
}

const candidatesOf = (pool: AppPool, limit: number, after: string | null) =>
  withSystem(
    pool,
    "maintenance",
    async (tx) =>
      (
        await tx.query<Candidate>("SELECT workspace_id, asset_id, arm FROM app.media_gc_candidates($1, $2)", [
          limit,
          after,
        ])
      ).rows,
  );

// An unused medium's 30 days run from the first run that finds it unused, so each run starts and clears those clocks
// before it lists what is due.
async function markUnreferenced(pool: AppPool): Promise<void> {
  for (let batch = 0; batch < MAX_BATCHES; batch++) {
    const changed = await withSystem(
      pool,
      "maintenance",
      async (tx) =>
        (await tx.query<{ changed: number }>("SELECT app.media_mark_unreferenced($1) AS changed", [BATCH]))
          .rows[0]?.changed ?? 0,
    );
    if (changed < BATCH) return;
  }
}

// Each list starts after the last id of the one before, so a candidate whose delete keeps failing is tried once and
// never holds the run back; what a cut run leaves is offered again the next night.
export async function collectMedia(
  deps: GcDeps,
  { limit = BATCH, deadlineMs = DEFAULT_DEADLINE_MS }: { limit?: number; deadlineMs?: number } = {},
): Promise<GcResult> {
  const stopAt = Date.now() + deadlineMs;
  const run = { ...deps, deadline: removalDeadline(deadlineMs) };
  const result: GcResult = { taken: 0, removed: 0, failed: 0, cut: false };
  await markUnreferenced(deps.pool);
  let after: string | null = null;
  for (let batch = 0; batch < MAX_BATCHES; batch++) {
    const listed = await candidatesOf(deps.pool, limit, after);
    if (listed.length === 0) return finished(deps.logger, result);
    for (const candidate of listed) {
      if (Date.now() >= stopAt) return finished(deps.logger, { ...result, cut: true });
      tally(result, await collectOne(run, candidate));
    }
    after = listed[listed.length - 1]?.asset_id ?? null;
  }
  return finished(deps.logger, { ...result, cut: true });
}

function tally(result: GcResult, outcome: "skipped" | "removed" | "failed"): void {
  if (outcome === "skipped") return;
  result.taken++;
  if (outcome === "removed") result.removed++;
  else result.failed++;
}

function finished(logger: Logger, result: GcResult): GcResult {
  if (result.cut) logger.warn(result, "the media collection stopped before it ran out of work");
  else logger.info(result, "the media collection finished");
  return result;
}
