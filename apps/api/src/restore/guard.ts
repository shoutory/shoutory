import { type StorageDriver, StorageError } from "@shoutory/core/storage";
import type { AppPool } from "@shoutory/db/pool";
import type { MiddlewareHandler } from "hono";
import { matchedRoutes } from "hono/route";
import { Refusal } from "../errors/refusal.js";
import { scanLedger } from "../jobs/restore-replay.js";
import type { Logger } from "../logging/logger.js";
import type { AppEnv } from "../routes/define-route.js";
import { isRestoredCopy, RESTORED_COPY } from "./mark.js";

// The probes of the load balancer and the orchestrator still answer while the instance replays, and so does the status
// address, which is how an operator reads that it does.
const EXEMPT = new Set(["/healthz", "/readyz", "/statusz"]);
const CHECK_MS = 10_000;

const REFUSALS = {
  restored: `${RESTORED_COPY}: run \`shoutory restore\``,
  replaying: "the instance is replaying its erasure ledger after a restore: run `shoutory restore`",
  unreadable: "the ledger storage cannot be read",
};

type State = "clear" | keyof typeof REFUSALS;

// The pages and their files need no database, so they stay reachable and can say what is wrong. Every other route has
// a path of its own besides the catch-all, the app-wide middleware included.
const onlyTheShell = (matched: ReturnType<typeof matchedRoutes>) =>
  matched.some((route) => route.method === "GET" && route.path === "/*") &&
  matched.every((route) => route.path === "/*");

/**
 * Refuses traffic while the database is behind the ledger storage: an older copy, a restore that has not finished, or
 * an erasure ledger entry the database lacks, until `shoutory restore` has run. A check reads only the entries after
 * the last one it found known, requests that arrive during a check wait for it, and the answer is remembered for a few
 * seconds. A store that cannot be read is refused the same way, since an erasure could be waiting in it.
 */
export function restoreGuard(deps: {
  readonly pool: AppPool;
  readonly ledger: StorageDriver;
  readonly checkMs?: number;
  readonly logger?: Logger;
}): MiddlewareHandler<AppEnv> {
  let checkedAt = Number.NEGATIVE_INFINITY;
  let state: State = "clear";
  let mark: string | undefined;
  let inFlight: Promise<void> | undefined;

  async function look(): Promise<State> {
    if (await isRestoredCopy(deps.pool, deps.ledger)) {
      // An older copy may lack entries the last check found known.
      mark = undefined;
      return "restored";
    }
    const scan = await scanLedger(deps, { limit: 1, ...(mark === undefined ? {} : { after: mark }) });
    mark = scan.lastKey;
    // An object that cannot be read may hold an erasure; `shoutory restore` names it.
    return scan.entries.length + scan.unread.length > 0 ? "replaying" : "clear";
  }

  async function check(): Promise<void> {
    try {
      state = await look();
    } catch (error) {
      // Anything else, a database outage above all, is the request's own failure and is checked again next time.
      if (!(error instanceof StorageError)) throw error;
      deps.logger?.error({ err: error }, "the ledger storage could not be read");
      state = "unreadable";
    }
    checkedAt = Date.now();
  }

  return async (c, next) => {
    if (EXEMPT.has(c.req.path) || onlyTheShell(matchedRoutes(c))) return next();
    if (Date.now() - checkedAt >= (deps.checkMs ?? CHECK_MS)) {
      inFlight ??= check().finally(() => {
        inFlight = undefined;
      });
    }
    await inFlight;
    if (state !== "clear") {
      throw new Refusal("service_unavailable", REFUSALS[state], { details: { reason: "restore" } });
    }
    return next();
  };
}
