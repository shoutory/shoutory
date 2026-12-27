import { z } from "zod";
import { type App, defineRoute } from "../../http/define-route.js";

// What the workspace's files use beside the instance's cap, for whoever manages the workspace's settings.
const params = z.strictObject({ workspace_id: z.uuid().transform((id) => id.toLowerCase()) });

export function registerStorageUsage(app: App, cap: number | null): void {
  defineRoute(app, {
    method: "get",
    path: "/api/v1/workspaces/{workspace_id}/storage",
    policy: "session",
    access: { workspace: "workspace_id", permission: "settings.manage" },
    params,
    handler: async ({ tx, scope }) => {
      const found = await tx.query<{ bytes: string }>("SELECT app.stored_bytes_sum($1) AS bytes", [
        scope.workspaceId,
      ]);
      return { used_bytes: Number(found.rows[0]?.bytes), max_bytes: cap };
    },
  });
}
