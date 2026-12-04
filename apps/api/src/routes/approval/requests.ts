import { z } from "zod";
import type { AuthService } from "../../auth/auth.js";
import type { HealthProvider } from "../../channels/health.js";
import { type App, defineRoute } from "../define-route.js";
import { callDefiner } from "../definer-refusal.js";
import { factsOf } from "../posts/publish.js";

// What a person does to one approval request outside a decision. The Owner override needs a fresh step-up and a
// reason; both routes act on the request's state alone, so neither takes an Idempotency-Key and a resend answers
// that the request is no longer open.
const params = z.strictObject({
  workspace_id: z.uuid().transform((id) => id.toLowerCase()),
  request_id: z.uuid().transform((id) => id.toLowerCase()),
});
const overrideBody = z.strictObject({ reason: z.string().trim().min(1).max(2000) });
const BASE = "/api/v1/workspaces/{workspace_id}/approval-requests/{request_id}";

function registerOverride(
  app: App,
  auth: AuthService,
  providers: Readonly<Record<string, HealthProvider>>,
): void {
  defineRoute(app, {
    method: "post",
    path: `${BASE}/override`,
    policy: "step_up",
    access: { workspace: "workspace_id", permission: "approval.decide" },
    params,
    body: overrideBody,
    handler: async ({ c, tx, scope, params: ids, body }) => {
      await callDefiner(tx, "SELECT app.owner_override_publish($1, $2, $3, $4::jsonb, $5, $6) AS outcome", [
        scope.workspaceId,
        ids.request_id,
        body.reason,
        factsOf(providers),
        c.get("requestId"),
        auth.ipHmac(c.get("clientAddress")),
      ]);
      return { request_id: ids.request_id, state: "approved" };
    },
  });
}

function registerWithdraw(app: App, auth: AuthService): void {
  defineRoute(app, {
    method: "post",
    path: `${BASE}/withdraw`,
    policy: "session",
    access: { workspace: "workspace_id", permission: "posts.edit" },
    params,
    handler: async ({ c, tx, scope, params: ids }) => {
      await callDefiner(tx, "SELECT app.withdraw_approval_request($1, $2, $3, $4)", [
        scope.workspaceId,
        ids.request_id,
        c.get("requestId"),
        auth.ipHmac(c.get("clientAddress")),
      ]);
      return { request_id: ids.request_id, state: "withdrawn" };
    },
  });
}

export function registerApprovalRequests(
  app: App,
  auth: AuthService,
  providers: Readonly<Record<string, HealthProvider>>,
): void {
  registerOverride(app, auth, providers);
  registerWithdraw(app, auth);
}
