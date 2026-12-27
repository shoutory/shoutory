import { z } from "zod";
import type { AuthService } from "../../auth/auth.js";
import { callDefiner, callDefinerRows } from "../../errors/definer-refusal.js";
import { Refusal } from "../../errors/refusal.js";
import { type App, defineRoute } from "../../http/define-route.js";
import { pageAnswer, pageQuery } from "../../http/input.js";

const uuid = z.uuid().transform((id) => id.toLowerCase());
const workspaceParams = z.strictObject({ workspace_id: uuid });
const policyParams = z.strictObject({ workspace_id: uuid, policy_id: uuid });
const requestParams = z.strictObject({ workspace_id: uuid, request_id: uuid });
const ACCESS = { workspace: "workspace_id", permission: "developers.manage" } as const;
const KINDS = ["create_draft", "schedule", "publish_now", "delete"] as const;

const saveBody = z.strictObject({
  expected_version: z.number().int().positive(),
  mode: z.enum(["supervised", "bounded"]),
  daily_post_cap: z.number().int().min(0).max(1000),
  allowed_kinds: z.array(z.enum(KINDS)).max(KINDS.length),
});
const budgetBody = z.strictObject({ decision: z.enum(["approve", "reject"]) });

function registerList(app: App, now: () => number): void {
  defineRoute(app, {
    method: "get",
    path: "/api/v1/workspaces/{workspace_id}/agent-policies",
    policy: "session",
    access: ACCESS,
    params: workspaceParams,
    query: pageQuery,
    handler: async ({ c, tx, scope, query }) => {
      const rows = await callDefinerRows(tx, "SELECT * FROM app.agent_policy_list($1, $2, $3, $4)", [
        scope.workspaceId,
        query.limit,
        query.cursor ?? null,
        new Date(now()).toISOString(),
      ]);
      return pageAnswer(c, rows, query.limit);
    },
  });
}

const budgetOutput = z.object({
  daily_post_cap: z.number().int(),
  posts_used_today: z.number().int(),
  posts_left_today: z.number().int(),
  resets_at: z.string(),
});

// The agent's own daily limit: how many posts it may still publish today and when the count starts again.
function registerOwnBudget(app: App, now: () => number): void {
  defineRoute(app, {
    method: "get",
    path: "/api/v1/workspaces/{workspace_id}/agent-budget",
    policy: "bearer",
    scope: "posts:read",
    publicApi: true,
    output: budgetOutput,
    access: { workspace: "workspace_id", permission: "posts.view" },
    params: workspaceParams,
    handler: async ({ tx, scope }) => {
      const rows = await callDefinerRows(tx, "SELECT * FROM app.agent_budget_status($1, $2)", [
        scope.workspaceId,
        new Date(now()).toISOString(),
      ]);
      const row = rows[0];
      if (!row) throw new Refusal("forbidden", "no policy row");
      const cap = Number(row.daily_post_cap);
      const used = Number(row.posts_used_today);
      return {
        daily_post_cap: cap,
        posts_used_today: used,
        posts_left_today: Math.max(0, cap - used),
        resets_at: new Date(String(row.resets_at)).toISOString(),
      };
    },
  });
}

function registerChange(app: App, auth: AuthService): void {
  defineRoute(app, {
    method: "put",
    path: "/api/v1/workspaces/{workspace_id}/agent-policies/{policy_id}",
    policy: "step_up",
    access: ACCESS,
    params: policyParams,
    body: saveBody,
    handler: ({ c, tx, scope, params, body }) =>
      callDefiner(tx, "SELECT * FROM app.save_agent_policy($1, $2, $3, $4, $5::text[], $6, $7, $8)", [
        scope.workspaceId,
        params.policy_id,
        body.mode,
        body.daily_post_cap,
        body.allowed_kinds,
        c.get("requestId"),
        auth.ipHmac(c.get("clientAddress")),
        body.expected_version,
      ]),
  });
}

// An agent's post over its daily cap waits for an Admin or the Owner, who may let it take one more unit.
function registerBudgetDecision(app: App, auth: AuthService): void {
  defineRoute(app, {
    method: "post",
    path: "/api/v1/workspaces/{workspace_id}/budget-requests/{request_id}/decide",
    policy: "step_up",
    access: ACCESS,
    params: requestParams,
    body: budgetBody,
    handler: ({ c, tx, scope, params, body }) =>
      callDefiner(tx, "SELECT * FROM app.decide_budget_request($1, $2, $3, $4, $5)", [
        scope.workspaceId,
        params.request_id,
        body.decision,
        c.get("requestId"),
        auth.ipHmac(c.get("clientAddress")),
      ]),
  });
}

export function registerAgentPolicies(app: App, auth: AuthService, now: () => number): void {
  registerList(app, now);
  registerOwnBudget(app, now);
  registerChange(app, auth);
  registerBudgetDecision(app, auth);
}
