import type { AppPool } from "@shoutory/db/pool";
import { causesBlock, type MonitoringDeps, monitoringPage } from "../../health/monitoring.js";
import { databaseNow } from "../../health/status.js";
import { type App, defineRoute } from "../../http/define-route.js";
import { asAdmin } from "./admin.js";

export interface MonitoringOptions extends Omit<MonitoringDeps, "now" | "pool"> {
  readonly pool: AppPool;
  /** Only a test sets it; otherwise the time is the database's. */
  readonly clock?: (() => number) | undefined;
}

export function registerMonitoring(app: App, options: MonitoringOptions): void {
  const { clock, ...deps } = options;
  const read = (path: string, answer: (at: MonitoringDeps) => Promise<object>) =>
    defineRoute(app, {
      method: "get",
      path,
      policy: "session",
      access: "user",
      handler: async ({ inUserTx }) => {
        await asAdmin(inUserTx, async () => undefined);
        return answer({ ...deps, now: clock ? new Date(clock()) : await databaseNow(deps.pool) });
      },
    });
  read("/api/v1/admin/monitoring", monitoringPage);
  // The dot's own, so that a failure of the page never costs the shell its admin entry.
  read("/api/v1/admin/monitoring/attention", causesBlock);
}
