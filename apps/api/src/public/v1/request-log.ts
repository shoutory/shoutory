import { createHash } from "node:crypto";
import type { AppPool } from "@shoutory/db/pool";
import type { MiddlewareHandler } from "hono";
import { z } from "zod";
import type { AuthSession } from "../../auth/session-check.js";
import type { Logger } from "../../logging/logger.js";
import type { AppEnv } from "../../routes/define-route.js";

// The log is a record, not part of the answer: a slow or failing write never reaches the caller, and a database that is
// struggling is not given an unbounded queue of log writes on top. A slot is freed only when its query settles; the
// pool's statement timeout is what ends a stuck one.
const MAX_IN_FLIGHT = 32;

interface Entry {
  readonly requestId: string;
  readonly workspaceId: string | undefined;
  readonly userId: string | undefined;
  /** The key that made the call, when one did; a call is made by a user or by a key, never both. */
  readonly keyId?: string | undefined;
  /** The route template, never the path the client sent. */
  readonly route: string;
  readonly method: string;
  readonly status: number;
  readonly durationMs: number;
  /** The `Idempotency-Key` the request sent; only its SHA-256 is written. */
  readonly idempotencyKey?: string | undefined;
  /** The registry name of the MCP tool a `tools/call` ran; the database refuses any other value. */
  readonly tool?: string | undefined;
}

export interface RequestLog {
  /** One row for a request, written after its answer; the caller does not wait for it. */
  record(entry: Entry): void;
  /**
   * Resolves once every write started so far has ended, whether it succeeded or failed; it never rejects. A pool that
   * ends first never serves a write still waiting for a connection, so shutdown waits here before it ends the pool.
   * Call it after the server has stopped taking requests: a write recorded after the call is not waited for.
   */
  settled(): Promise<void>;
}

export function createRequestLog(pool: AppPool, logger: Logger): RequestLog {
  const inFlight = new Set<Promise<void>>();
  return {
    async settled() {
      await Promise.allSettled(inFlight);
    },
    record(entry) {
      if (inFlight.size >= MAX_IN_FLIGHT) {
        logger.warn(
          { requestId: entry.requestId, event: "request_log_dropped" },
          "too many log writes in flight",
        );
        return;
      }
      const principal = entry.keyId ?? entry.userId;
      const kind = entry.keyId === undefined ? "user" : "service";
      const write = pool.query("SELECT app.api_log_write($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)", [
        principal === undefined ? null : kind,
        principal ?? null,
        entry.workspaceId ?? null,
        entry.route,
        entry.method,
        entry.status,
        entry.durationMs,
        entry.requestId,
        entry.idempotencyKey === undefined
          ? null
          : createHash("sha256").update(entry.idempotencyKey).digest(),
        entry.tool ?? null,
      ]);
      const ended: Promise<void> = write
        .then(
          () => undefined,
          (error: unknown) => {
            logger.error(
              { requestId: entry.requestId, event: "request_log_failed", err: error },
              "the request log write failed",
            );
          },
        )
        .finally(() => {
          inFlight.delete(ended);
        });
      inFlight.add(ended);
    },
  };
}

// The workspace a key's call names, whatever refused the call: the database decides whether the key reaches it. Text
// that is no id names no workspace, and would fail the write.
const namedWorkspace = z.uuid().transform((id) => id.toLowerCase());

/**
 * Wraps a publicApi route from the outside, so every answer is recorded: refusals before authentication included.
 * `workspaceParam` is the path parameter of a route that names a workspace.
 */
export const logRequests =
  (log: RequestLog, template: string, workspaceParam?: string): MiddlewareHandler<AppEnv> =>
  async (c, next) => {
    const started = performance.now();
    await next();
    if (c.get("addressRefused")) return;
    const session: AuthSession | undefined = c.get("session");
    const keyId = c.get("apiKey")?.keyId;
    const named = workspaceParam === undefined ? undefined : c.req.param(workspaceParam);
    log.record({
      requestId: c.get("requestId"),
      workspaceId:
        c.get("workspaceId") ?? (keyId === undefined ? undefined : namedWorkspace.safeParse(named).data),
      userId: session?.userId,
      keyId,
      route: template,
      method: c.req.method,
      status: c.res.status,
      durationMs: Math.round(performance.now() - started),
      idempotencyKey: c.req.header("idempotency-key"),
      tool: c.get("tool"),
    });
  };
