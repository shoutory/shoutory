import { type ApprovalStep, approvalPolicyInput } from "@shoutory/core/approval/policy";
import type { AuditAction } from "@shoutory/core/audit/actions";
import type { TenantTx } from "@shoutory/db/context";
import type { Context } from "hono";
import { z } from "zod";
import type { AuthService } from "../../auth/auth.js";
import { Refusal } from "../../errors/refusal.js";
import { type App, type AppEnv, defineRoute } from "../define-route.js";
import { callDefiner } from "../definer-refusal.js";

// The approval policy of a workspace. Every route needs settings.manage, so only Owner and Admin read or edit it. The
// definers check the caller again. A step that names clients also needs portal.manage. Turning the override on or off needs a fresh step-up; the definer reports the change
// and a refusal here rolls the whole write back, so a refused toggle leaves no policy and no audit row.
const params = z.strictObject({ workspace_id: z.uuid().transform((id) => id.toLowerCase()) });
const deactivateBody = z.strictObject({ expected_version: z.int().min(1), confirm: z.boolean() });
const BASE = "/api/v1/workspaces/{workspace_id}/approval-policy";
const MANAGE = { workspace: "workspace_id", permission: "settings.manage" } as const;

const POLICY = `SELECT p.id, p.version, p.allow_owner_override, p.deletes_need_approval, p.covered_origins, p.updated_at,
    coalesce((SELECT jsonb_agg(jsonb_build_object('step_no', s.step_no, 'kind', s.kind, 'role_key', s.role_key,
        'min_approvals', s.min_approvals, 'approver_ids', coalesce((SELECT jsonb_agg(a.user_id ORDER BY a.user_id)
          FROM app.approval_step_approvers AS a WHERE a.workspace_id = s.workspace_id AND a.step_id = s.id), '[]'::jsonb),
        'contact_ids', coalesce((SELECT jsonb_agg(c.portal_contact_id ORDER BY c.portal_contact_id)
          FROM app.approval_step_portal_contacts AS c WHERE c.workspace_id = s.workspace_id AND c.step_id = s.id), '[]'::jsonb))
        ORDER BY s.step_no)
      FROM app.approval_policy_steps AS s WHERE s.workspace_id = p.workspace_id AND s.policy_id = p.id), '[]'::jsonb) AS steps
  FROM app.approval_policies AS p WHERE p.workspace_id = $1 AND p.active`;

// The definer names the people of a members step `approvers` and the contacts of a client step `contacts`.
function definerStep(step: ApprovalStep) {
  if (step.kind === "members") {
    return { kind: step.kind, min_approvals: step.min_approvals, approvers: step.approver_ids };
  }
  if (step.kind === "portal") {
    return { kind: step.kind, min_approvals: step.min_approvals, contacts: step.contact_ids };
  }
  return step;
}

async function readPolicy(tx: TenantTx, workspaceId: string) {
  const policy = (await tx.query(POLICY, [workspaceId])).rows[0] ?? null;
  const required = (
    await tx.query<{ required: boolean }>("SELECT app.workspace_approval_required($1) AS required", [
      workspaceId,
    ])
  ).rows[0]?.required;
  return { policy, approval_required: required === true };
}

const audited = (
  tx: TenantTx,
  c: Context<AppEnv>,
  auth: AuthService,
  action: AuditAction,
  policyId: string,
  version: number,
) =>
  tx.query("SELECT app.audit_insert($1, 'approval_policy', $2, $3, $4, $5::jsonb)", [
    action,
    policyId,
    c.get("requestId"),
    auth.ipHmac(c.get("clientAddress")),
    JSON.stringify({ version }),
  ]);

function registerRead(app: App): void {
  defineRoute(app, {
    method: "get",
    path: BASE,
    policy: "session",
    access: MANAGE,
    params,
    handler: ({ tx, scope }) => readPolicy(tx, scope.workspaceId),
  });
}

function registerSave(app: App, auth: AuthService): void {
  defineRoute(app, {
    method: "put",
    path: BASE,
    policy: "session",
    access: MANAGE,
    params,
    body: approvalPolicyInput,
    handler: async ({ c, tx, scope, body }) => {
      if (body.steps.some((step) => step.kind === "portal") && !scope.permissions.has("portal.manage")) {
        throw new Refusal("forbidden", "binding clients to an approval step needs portal.manage");
      }
      const steps = body.steps.map(definerStep);
      const saved = await callDefiner<{ policy_id: string; version: number; override_changed: boolean }>(
        tx,
        "SELECT * FROM app.save_approval_policy($1, $2, $3, $4, $5, $6::jsonb)",
        [
          scope.workspaceId,
          body.expected_version,
          body.allow_owner_override,
          body.deletes_need_approval,
          body.covered_origins,
          JSON.stringify(steps),
        ],
      );
      if (saved.override_changed) await auth.requireStepUp(c.get("session"));
      await audited(
        tx,
        c,
        auth,
        saved.override_changed ? "approval.owner_override_changed" : "approval.policy_saved",
        saved.policy_id,
        saved.version,
      );
      return readPolicy(tx, scope.workspaceId);
    },
  });
}

function registerDeactivate(app: App, auth: AuthService): void {
  defineRoute(app, {
    method: "post",
    path: `${BASE}/deactivate`,
    policy: "session",
    access: MANAGE,
    params,
    body: deactivateBody,
    handler: async ({ c, tx, scope, body }) => {
      const answer = await callDefiner<{
        policy_id: string;
        version: number;
        waiting: number;
        deactivated: boolean;
      }>(tx, "SELECT * FROM app.deactivate_approval_policy($1, $2, $3)", [
        scope.workspaceId,
        body.expected_version,
        body.confirm,
      ]);
      if (answer.deactivated) {
        await audited(tx, c, auth, "approval.policy_deactivated", answer.policy_id, answer.version);
      }
      return { waiting: answer.waiting, deactivated: answer.deactivated };
    },
  });
}

export function registerApprovalPolicy(app: App, auth: AuthService): void {
  registerRead(app);
  registerSave(app, auth);
  registerDeactivate(app, auth);
}
