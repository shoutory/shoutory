import type { StorageDriver } from "@shoutory/core/storage";
import { withSystem } from "@shoutory/db/context/system";
import type { AppPool } from "@shoutory/db/pool";
import type { Logger } from "../logging/logger.js";
import { purgeExpired } from "./maintenance.js";
import { RETENTION_CLASSES } from "./registry.js";
import { runOver } from "./run-over.js";

export interface RetentionDeps {
  readonly pool: AppPool;
  readonly logger: Logger;
  readonly storage?: StorageDriver;
  readonly now: () => number;
  readonly signal?: AbortSignal;
}

// What the job leaves in the database for its own next run.
const NOTE = "job_retention_next";

// The first class the last run did not reach comes first, so a run that is cut short never starves the ones behind it.
async function inOrder(pool: AppPool): Promise<readonly string[]> {
  const found = await pool.query("SELECT app.job_note_read($1) AS value", [NOTE]);
  const next = (found.rows[0] as { value: unknown } | undefined)?.value;
  const at = Math.max(0, (RETENTION_CLASSES as readonly unknown[]).indexOf(next));
  return [...RETENTION_CLASSES.slice(at), ...RETENTION_CLASSES.slice(0, at)];
}

/** One run over every retention class: one that fails does not keep the others waiting, and the run ends naming it. */
export async function runRetention(deps: RetentionDeps): Promise<void> {
  const over = runOver(deps.now, deps.signal);
  const failed: string[] = [];
  let next = "";
  for (const name of await inOrder(deps.pool)) {
    if (over()) {
      next = name;
      break;
    }
    // A class cut between two of its batches is where the next run starts.
    let cut = false;
    const stop = () => {
      cut = over();
      return cut;
    };
    try {
      await purgeExpired(deps.pool, name, deps.logger, deps.storage, new Date(), stop);
    } catch (error) {
      deps.logger.error({ err: error, class: name }, "a retention purge failed");
      failed.push(name);
    }
    if (cut) {
      next = name;
      break;
    }
  }
  await withSystem(deps.pool, "maintenance", (tx) =>
    tx.query("SELECT app.job_note_write($1, $2::jsonb)", [NOTE, JSON.stringify(next)]),
  );
  if (failed.length > 0) throw new Error(`purge_expired failed for ${failed.join(", ")}`);
}
