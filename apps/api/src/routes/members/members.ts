import { ROLE_PERMISSIONS } from "@shoutory/core/authz";
import { z } from "zod";
import { callDefiner } from "../../errors/definer-refusal.js";
import { Refusal } from "../../errors/refusal.js";
import { type App, defineRoute } from "../../http/define-route.js";
import { pageAnswer, pageQuery } from "../../http/input.js";

const uuid = z.uuid().transform((id) => id.toLowerCase());
const workspaceParams = z.strictObject({ workspace_id: uuid });
const memberParams = z.strictObject({ workspace_id: uuid, user_id: uuid });
const roleBody = z.strictObject({ role_key: z.string().min(1).max(32) });

type IpHmac = (address: string) => Buffer;

// The names come from the directory definer (the app role reads no user row); the role joins by user id inside the
// same scope transaction. Implicit organization admins hold no row and are not listed. An Owner or Admin, by the
// workspace seat or by the organization role, never needs approval.
const LIST = `
  SELECT d.user_id, d.name, d.image, r.key AS role, r.name AS role_name, r.permissions, m.status,
    m.needs_approval AND NOT x.exempt AS needs_approval, $4::boolean AND NOT x.exempt AS switchable
  FROM app.member_directory($1, $2, $3) AS d
  JOIN app.workspace_members AS m ON m.workspace_id = $1 AND m.user_id = d.user_id
  JOIN app.roles AS r ON r.id = m.role_id
  CROSS JOIN LATERAL (SELECT $5::text[] <@ r.permissions OR EXISTS (SELECT 1 FROM app.workspaces AS w
      JOIN app.organization_members AS om ON om.organization_id = w.organization_id
      WHERE w.id = $1 AND om.user_id = d.user_id AND om.org_role IN ('owner', 'admin')) AS exempt) AS x
  ORDER BY d.user_id`;

const switchBody = z.strictObject({ needs_approval: z.boolean() });

function registerList(app: App): void {
  defineRoute(app, {
    method: "get",
    path: "/api/v1/workspaces/{workspace_id}/members",
    policy: "session",
    access: { workspace: "workspace_id", permission: "settings.manage" },
    params: workspaceParams,
    query: pageQuery,
    handler: async ({ c, tx, scope, query }) => {
      const administers = ROLE_PERMISSIONS.admin.every((code) => scope.permissions.has(code));
      const found = await tx.query(LIST, [
        scope.workspaceId,
        query.limit,
        query.cursor ?? null,
        administers,
        ROLE_PERMISSIONS.admin,
      ]);
      return pageAnswer(c, found.rows, query.limit, "user_id");
    },
  });
}

function registerChanges(app: App, ipHmac: IpHmac): void {
  defineRoute(app, {
    method: "patch",
    path: "/api/v1/workspaces/{workspace_id}/members/{user_id}",
    policy: "step_up",
    access: { workspace: "workspace_id", permission: "settings.manage" },
    params: memberParams,
    body: roleBody,
    handler: async ({ c, params, body, clientAddress, tx }) => {
      await callDefiner(tx, "SELECT app.member_role_set($1, $2, $3, $4, $5)", [
        params.workspace_id,
        params.user_id,
        body.role_key,
        c.get("requestId"),
        ipHmac(clientAddress),
      ]);
      return { user_id: params.user_id, role: body.role_key };
    },
  });
  defineRoute(app, {
    method: "delete",
    path: "/api/v1/workspaces/{workspace_id}/members/{user_id}",
    policy: "step_up",
    access: { workspace: "workspace_id", permission: "settings.manage" },
    params: memberParams,
    handler: async ({ c, params, clientAddress, tx }) => {
      if (params.user_id === c.get("session").userId) {
        throw new Refusal("conflict", "removing yourself is leaving", { details: { reason: "use_leave" } });
      }
      await callDefiner(tx, "SELECT app.member_remove($1, $2, $3, $4)", [
        params.workspace_id,
        params.user_id,
        c.get("requestId"),
        ipHmac(clientAddress),
      ]);
    },
  });
}

function registerSwitch(app: App, ipHmac: IpHmac): void {
  defineRoute(app, {
    method: "put",
    path: "/api/v1/workspaces/{workspace_id}/members/{user_id}/needs-approval",
    policy: "session",
    access: { workspace: "workspace_id", permission: "settings.manage" },
    params: memberParams,
    body: switchBody,
    handler: async ({ c, params, body, clientAddress, tx }) => {
      await callDefiner(tx, "SELECT app.member_needs_approval_set($1, $2, $3, $4, $5)", [
        params.workspace_id,
        params.user_id,
        body.needs_approval,
        c.get("requestId"),
        ipHmac(clientAddress),
      ]);
      return { user_id: params.user_id, needs_approval: body.needs_approval };
    },
  });
}

// The caller's own id goes to the same definer, which lets anyone but the Owner leave at any rank.
function registerLeave(app: App, ipHmac: IpHmac): void {
  defineRoute(app, {
    method: "post",
    path: "/api/v1/workspaces/{workspace_id}/members/me/leave",
    policy: "session",
    access: "user",
    params: workspaceParams,
    handler: ({ c, params, clientAddress, inUserTx }) =>
      inUserTx(async (tx) => {
        await tx.query("SELECT app.member_remove($1, $2, $3, $4)", [
          params.workspace_id,
          c.get("session").userId,
          c.get("requestId"),
          ipHmac(clientAddress),
        ]);
      }),
  });
}

export function registerMembers(app: App, ipHmac: IpHmac): void {
  registerList(app);
  registerChanges(app, ipHmac);
  registerSwitch(app, ipHmac);
  registerLeave(app, ipHmac);
}
