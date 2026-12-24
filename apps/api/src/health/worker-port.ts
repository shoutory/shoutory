import type { Server } from "node:http";
import { serve } from "@hono/node-server";
import type { AppPool } from "@shoutory/db/pool";
import { Hono } from "hono";
import { errorResponse, Refusal, toRefusal } from "../errors/refusal.js";
import type { Logger } from "../logging/logger.js";
import type { AppEnv } from "../routes/define-route.js";
import { closeServer } from "../shutdown.js";
import { type ReadinessDeps, readiness } from "./health.js";

export interface WorkerPortDeps extends Omit<ReadinessDeps, "jobsInstalled"> {
  readonly logger: Logger;
  readonly port: number;
  /** Absent: every address. */
  readonly host?: string | undefined;
}

export interface WorkerPort {
  close(): Promise<void>;
}

async function workerSeesJobTables(pool: AppPool): Promise<boolean> {
  const found = await pool.query("SELECT to_regclass('pgboss.job') IS NOT NULL AS installed");
  return (found.rows[0] as { installed: boolean } | undefined)?.installed === true;
}

// Two addresses and nothing else: a worker has no API.
function routes({ logger, ...deps }: WorkerPortDeps): Hono<AppEnv> {
  const ready = readiness({ ...deps, jobsInstalled: () => workerSeesJobTables(deps.pool) });
  const app = new Hono<AppEnv>();
  app.get("/healthz", (c) => c.json({ data: { status: "ok" } }));
  app.get("/readyz", async (c) => {
    await ready();
    return c.json({ data: { status: "ready" } });
  });
  app.notFound((c) => errorResponse(c, new Refusal("not_found", "no such address")));
  app.onError((error, c) => {
    const refusal = toRefusal(error);
    logger.error({ code: refusal.code, details: refusal.details, err: error }, "request failed");
    return errorResponse(c, refusal);
  });
  return app;
}

export function openWorkerPort(deps: WorkerPortDeps): Promise<WorkerPort> {
  const app = routes(deps);
  const { port, host } = deps;
  return new Promise((done, fail) => {
    const server = serve({ fetch: app.fetch, port, ...(host ? { hostname: host } : {}) }, () => {
      server.off("error", fail);
      done({ close: () => closeServer(server as Server) });
    });
    server.once("error", fail);
  });
}
