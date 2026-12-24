import { assertKeyIdsLoaded, KeyError, type KeyProvider } from "@shoutory/core/keys";
import { type StorageDriver, StorageError } from "@shoutory/core/storage";
import type { AppPool } from "@shoutory/db/pool";
import { sealedKeyIds } from "@shoutory/db/startup";
import { isUnavailable, Refusal } from "../errors/refusal.js";
import { isRestoredCopy, RESTORED_COPY } from "../restore/mark.js";
import { type App, defineRoute } from "../routes/define-route.js";
import { migrationStatus } from "./migrations.js";

/** What one process needs to say whether it can do its own work. */
export interface ReadinessDeps {
  readonly pool: AppPool;
  readonly keys: KeyProvider;
  readonly ledger?: StorageDriver | undefined;
  /** Given by a process that runs the worker: whether the job tables are installed. */
  readonly jobsInstalled?: (() => Promise<boolean>) | undefined;
}

/** For the app role, which cannot read the queue library's schema itself. */
export async function appSeesJobTables(pool: AppPool): Promise<boolean> {
  const found = await pool.query("SELECT installed FROM app.job_lag('{}')");
  return (found.rows[0] as { installed: boolean } | undefined)?.installed === true;
}

async function assertKeysHeld(pool: AppPool, keys: KeyProvider): Promise<void> {
  try {
    assertKeyIdsLoaded(await sealedKeyIds(pool), keys);
  } catch (error) {
    if (error instanceof KeyError) {
      throw new Refusal("service_unavailable", "a key id in use has no loaded key", {
        cause: error,
        details: { cause: "key_missing" },
      });
    }
    if (isUnavailable(error)) {
      throw new Refusal("service_unavailable", "database unreachable", {
        cause: error,
        details: { cause: "database_unreachable" },
      });
    }
    throw error;
  }
}

async function assertNotRestored(pool: AppPool, ledger: StorageDriver | undefined): Promise<void> {
  const details = { reason: "restore" };
  let restored: boolean;
  try {
    restored = await isRestoredCopy(pool, ledger);
  } catch (error) {
    if (!(error instanceof StorageError)) throw error;
    throw new Refusal("service_unavailable", "the ledger storage cannot be read", { cause: error, details });
  }
  if (restored) {
    const message = `${RESTORED_COPY}: run \`shoutory restore\``;
    throw new Refusal("service_unavailable", message, { details });
  }
}

/** Speaks for this process alone: what other processes do or leave undone is `/statusz`'s to say. */
export function readiness({ pool, keys, ledger, jobsInstalled }: ReadinessDeps): () => Promise<void> {
  let inFlight: Promise<void> | undefined;

  async function probe(): Promise<void> {
    if ((await migrationStatus(pool)).pending.length > 0) {
      throw new Refusal("service_unavailable", "a shipped migration is not applied", {
        details: { cause: "migrations_missing" },
      });
    }
    await assertNotRestored(pool, ledger);
    await assertKeysHeld(pool, keys);
    if (jobsInstalled !== undefined && !(await jobsInstalled())) {
      throw new Refusal("service_unavailable", "the job queue is not installed", {
        details: { cause: "jobs_not_installed" },
      });
    }
  }

  // Concurrent probes share one in-flight promise, so a burst costs one round trip.
  return () => {
    inFlight ??= probe().finally(() => {
      inFlight = undefined;
    });
    return inFlight;
  };
}

export function registerHealth(app: App, deps: ReadinessDeps): void {
  const ready = readiness(deps);
  defineRoute(app, {
    method: "get",
    path: "/healthz",
    policy: "public",
    access: "none",
    handler: () => ({ status: "ok" }),
  });
  defineRoute(app, {
    method: "get",
    path: "/readyz",
    policy: "public",
    access: "none",
    handler: async () => {
      await ready();
      return { status: "ready" };
    },
  });
}
