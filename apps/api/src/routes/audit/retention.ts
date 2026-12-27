import { z } from "zod";
import { definerRefusal } from "../../errors/definer-refusal.js";
import { Refusal } from "../../errors/refusal.js";
import { type App, defineRoute } from "../../http/define-route.js";

type IpHmac = (address: string) => Buffer;

const uuid = z.uuid().transform((id) => id.toLowerCase());
const workspaceParams = z.strictObject({ workspace_id: uuid });
const orgParams = z.strictObject({ organization_id: uuid });
const body = z.strictObject({ months: z.number().int().min(12).max(84) });

const refused = (error: unknown): never => {
  throw definerRefusal(error) ?? error;
};

// Shortening the trail is a change to the security record, so it takes both the settings permission and the audit
// permission, and a recent step-up.
function registerWorkspaceRetention(app: App, ipHmac: IpHmac): void {
  defineRoute(app, {
    method: "get",
    path: "/api/v1/workspaces/{workspace_id}/audit-retention",
    policy: "session",
    access: { workspace: "workspace_id", permission: "audit.read" },
    params: workspaceParams,
    handler: async ({ tx, scope }) => {
      const found = await tx.query<{ months: number; floor_months: number; effective_months: number }>(
        "SELECT months, floor_months, effective_months FROM app.audit_retention_get($1)",
        [scope.workspaceId],
      );
      return found.rows[0];
    },
  });
  defineRoute(app, {
    method: "put",
    path: "/api/v1/workspaces/{workspace_id}/audit-retention",
    policy: "step_up",
    access: { workspace: "workspace_id", permission: "settings.manage" },
    params: workspaceParams,
    body,
    handler: async ({ c, tx, scope, body: change, clientAddress }) => {
      if (!scope.permissions.has("audit.read"))
        throw new Refusal("forbidden", "this role may not read the audit log");
      await tx
        .query("SELECT app.audit_retention_set($1, $2, $3, $4)", [
          scope.workspaceId,
          change.months,
          c.get("requestId"),
          ipHmac(clientAddress),
        ])
        .catch(refused);
      return { months: change.months };
    },
  });
}

// The floor is the organization's own decision: only one of its owners sets it.
function registerFloor(app: App, ipHmac: IpHmac): void {
  defineRoute(app, {
    method: "get",
    path: "/api/v1/organizations/{organization_id}/audit-retention-floor",
    policy: "session",
    access: "user",
    params: orgParams,
    handler: ({ params, inUserTx }) =>
      inUserTx(async (tx) => {
        const found = await tx
          .query<{ floor_months: number }>("SELECT app.audit_retention_floor_get($1) AS floor_months", [
            params.organization_id,
          ])
          .catch(refused);
        return { floor_months: found.rows[0]?.floor_months };
      }),
  });
  defineRoute(app, {
    method: "put",
    path: "/api/v1/organizations/{organization_id}/audit-retention-floor",
    policy: "step_up",
    access: "user",
    params: orgParams,
    body,
    handler: ({ c, params, body: change, clientAddress, inUserTx }) =>
      inUserTx(async (tx) => {
        await tx
          .query("SELECT app.audit_retention_floor_set($1, $2, $3, $4)", [
            params.organization_id,
            change.months,
            c.get("requestId"),
            ipHmac(clientAddress),
          ])
          .catch(refused);
        return { months: change.months };
      }),
  });
}

export function registerAuditRetention(app: App, ipHmac: IpHmac): void {
  registerWorkspaceRetention(app, ipHmac);
  registerFloor(app, ipHmac);
}
