import { PERMISSIONS } from "@shoutory/core/authz";
import { z } from "zod";
import type { AuthService } from "../../auth/auth.js";
import { callDefiner } from "../../errors/definer-refusal.js";
import { type App, defineRoute } from "../../http/define-route.js";
import { nameSchema } from "../../http/input.js";

const uuid = z.uuid().transform((id) => id.toLowerCase());
const workspaceParams = z.strictObject({ workspace_id: uuid });
const roleParams = z.strictObject({ workspace_id: uuid, role_id: uuid });
// The closed list of codes: a code this build does not know is refused here, and the database guard refuses it too.
const body = z.strictObject({
  name: nameSchema,
  permissions: z.array(z.enum(PERMISSIONS)).min(1).max(PERMISSIONS.length),
});

const MANAGE = { workspace: "workspace_id", permission: "settings.manage" } as const;

// The built-in roles and the live custom roles of the workspace, with how many members and pending invitations
// hold each, so the screen can show the impact before an archive. At most 5 built-ins and 50 custom roles.
const LIST = `
  SELECT r.id, r.key, r.name, r.permissions, r.workspace_id IS NOT NULL AS custom,
    (SELECT count(*)::integer FROM app.workspace_members AS m
       WHERE m.workspace_id = $1 AND m.role_id = r.id) AS member_count,
    (SELECT count(*)::integer FROM app.invitations AS i
       WHERE i.workspace_id = $1 AND i.role_id = r.id AND i.accepted_at IS NULL AND i.revoked_at IS NULL
         AND i.expires_at > clock_timestamp()) AS invitation_count
  FROM app.roles AS r
  WHERE (r.workspace_id = $1 OR r.workspace_id IS NULL) AND r.archived_at IS NULL
  ORDER BY r.workspace_id NULLS FIRST, r.name, r.id`;

function registerList(app: App): void {
  defineRoute(app, {
    method: "get",
    path: "/api/v1/workspaces/{workspace_id}/roles",
    policy: "session",
    access: MANAGE,
    params: workspaceParams,
    handler: async ({ c, tx, scope }) => {
      const found = await tx.query(LIST, [scope.workspaceId]);
      return c.json({ data: found.rows }, 200);
    },
  });
}

function registerCreate(app: App, auth: Pick<AuthService, "ipHmac">): void {
  defineRoute(app, {
    method: "post",
    path: "/api/v1/workspaces/{workspace_id}/roles",
    policy: "step_up",
    access: MANAGE,
    status: 201,
    params: workspaceParams,
    body,
    handler: async ({ c, tx, scope, body: made, clientAddress }) => {
      const created = await callDefiner<{ id: string }>(
        tx,
        "SELECT app.role_create($1, $2, $3, $4, $5) AS id",
        [scope.workspaceId, made.name, made.permissions, c.get("requestId"), auth.ipHmac(clientAddress)],
      );
      const id = created.id;
      if (!id) throw new Error("role_create returned no id");
      return { id, name: made.name, permissions: made.permissions };
    },
  });
}

function registerEdit(app: App, auth: Pick<AuthService, "ipHmac">): void {
  defineRoute(app, {
    method: "patch",
    path: "/api/v1/workspaces/{workspace_id}/roles/{role_id}",
    policy: "step_up",
    access: MANAGE,
    params: roleParams,
    body,
    handler: async ({ c, tx, scope, params, body: edited, clientAddress }) => {
      await callDefiner(tx, "SELECT app.role_update($1, $2, $3, $4, $5, $6)", [
        scope.workspaceId,
        params.role_id,
        edited.name,
        edited.permissions,
        c.get("requestId"),
        auth.ipHmac(clientAddress),
      ]);
      return { id: params.role_id, name: edited.name, permissions: edited.permissions };
    },
  });
}

function registerArchive(app: App, auth: Pick<AuthService, "ipHmac">): void {
  defineRoute(app, {
    method: "delete",
    path: "/api/v1/workspaces/{workspace_id}/roles/{role_id}",
    policy: "step_up",
    access: MANAGE,
    params: roleParams,
    handler: async ({ c, tx, scope, params, clientAddress }) => {
      await callDefiner(tx, "SELECT app.role_archive($1, $2, $3, $4)", [
        scope.workspaceId,
        params.role_id,
        c.get("requestId"),
        auth.ipHmac(clientAddress),
      ]);
    },
  });
}

export function registerRoles(app: App, auth: Pick<AuthService, "ipHmac">): void {
  registerList(app);
  registerCreate(app, auth);
  registerEdit(app, auth);
  registerArchive(app, auth);
}
