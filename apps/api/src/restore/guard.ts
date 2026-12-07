import type { StorageDriver } from "@shoutory/core/storage";
import type { AppPool } from "@shoutory/db/pool";
import type { MiddlewareHandler } from "hono";
import { Refusal } from "../errors/refusal.js";
import { scanLedger } from "../jobs/restore-replay.js";
import type { Logger } from "../logging/logger.js";
import type { AppEnv } from "../routes/define-route.js";

// The probes of the load balancer and the orchestrator still answer while the instance replays.
const EXEMPT = new Set(["/healthz", "/readyz"]);
const CHECK_MS = 10_000;

const unreachable: (id: string) => Buffer = () => Buffer.alloc(0);

type State = "clear" | "replaying" | "unreadable";

/**
 * Refuses traffic while the storage holds an erasure ledger entry the database lacks, which is what a restore of an
 * older backup looks like, until `shoutory restore` has replayed it. A check reads only the entries after the last one
 * it found known, requests that arrive during a check wait for it, and the answer is remembered for a few seconds. A
 * store that cannot be read is refused the same way, since an erasure could be waiting in it.
 */
export function restoreGuard(deps: {
  readonly pool: AppPool;
  readonly storage: StorageDriver;
  readonly checkMs?: number;
  readonly logger?: Logger;
}): MiddlewareHandler<AppEnv> {
  let checkedAt = Number.NEGATIVE_INFINITY;
  let state: State = "clear";
  let mark: string | undefined;
  let inFlight: Promise<void> | undefined;

  async function check(): Promise<void> {
    try {
      const scan = await scanLedger(
        { ...deps, subjectHmac: unreachable, now: new Date() },
        { limit: 1, ...(mark === undefined ? {} : { after: mark }) },
      );
      state = scan.entries.length > 0 ? "replaying" : "clear";
      mark = scan.lastKey;
    } catch (error) {
      deps.logger?.error({ err: error }, "the erasure ledger could not be read");
      state = "unreadable";
    }
    checkedAt = Date.now();
  }

  return async (c, next) => {
    if (EXEMPT.has(c.req.path)) return next();
    if (Date.now() - checkedAt >= (deps.checkMs ?? CHECK_MS)) {
      inFlight ??= check().finally(() => {
        inFlight = undefined;
      });
    }
    await inFlight;
    if (state !== "clear") {
      throw new Refusal(
        "service_unavailable",
        state === "replaying"
          ? "the instance is replaying its erasure ledger after a restore"
          : "the erasure ledger cannot be read",
        { details: { reason: "restore" } },
      );
    }
    return next();
  };
}
