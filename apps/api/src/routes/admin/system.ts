import type { AppPool } from "@shoutory/db/pool";
import { migrationStatus } from "../../health/migrations.js";
import { type App, defineRoute } from "../../http/define-route.js";
import { readVersion } from "../../telemetry/version.js";
import { asAdmin } from "./admin.js";

export function registerSystem(app: App, pool: AppPool, channel: string): void {
  const version = readVersion();
  defineRoute(app, {
    method: "get",
    path: "/api/v1/admin/system",
    policy: "session",
    access: "user",
    handler: async ({ inUserTx }) => {
      await asAdmin(inUserTx, async () => undefined);
      return { version, channel, migrations: await migrationStatus(pool) };
    },
  });
}
