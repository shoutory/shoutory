import { z } from "zod";

// The approval policy of a workspace: ordered steps, each naming who decides. The stored rows live behind the definers of
// the database package; this file holds the shape both sides read and the preview the editor shows.

export const APPROVAL_LIMITS = { steps: 5, approversPerStep: 25 } as const;
/** The origins a policy can cover. A policy that names none covers every origin, including later ones. */
export const APPROVAL_ORIGINS = ["ui", "csv", "rss", "recurrence", "evergreen", "api", "mcp"] as const;
export type ApprovalOrigin = (typeof APPROVAL_ORIGINS)[number];
// A role key: one of the built-in roles that can decide, or the key of a custom role (`custom_` and 25 hex digits).
// Whether that role exists in the workspace and may decide is the database's check.
const roleKey = z.string().regex(/^(?:owner|admin|approver|editor|custom_[0-9a-f]{25})$/);

const minApprovals = z.number().int().min(1).max(APPROVAL_LIMITS.approversPerStep);
const membersStep = z
  .object({
    kind: z.literal("members"),
    min_approvals: minApprovals,
    approver_ids: z.array(z.uuid()).min(1).max(APPROVAL_LIMITS.approversPerStep),
  })
  .strict()
  .refine((step) => step.min_approvals <= new Set(step.approver_ids).size, {
    path: ["min_approvals"],
    message: "min_approvals exceeds the listed members",
  });
const roleStep = z
  .object({ kind: z.literal("role"), min_approvals: minApprovals, role_key: roleKey })
  .strict();

// A client step lists portal contacts the way a members step lists members: the same bound, and a contact named twice
// counts once. Whether each contact is active in this workspace is the database's check.
const portalStep = z
  .object({
    kind: z.literal("portal"),
    min_approvals: minApprovals,
    contact_ids: z.array(z.uuid()).min(1).max(APPROVAL_LIMITS.approversPerStep),
  })
  .strict()
  .refine((step) => step.min_approvals <= new Set(step.contact_ids).size, {
    path: ["min_approvals"],
    message: "min_approvals exceeds the listed contacts",
  });

const approvalStepSchema = z.union([membersStep, roleStep, portalStep]);
export type ApprovalStep = z.infer<typeof approvalStepSchema>;

/** `covered_origins` is null when every origin is covered, otherwise a non-empty set of distinct origins. */
export const approvalPolicyInput = z
  .object({
    expected_version: z.number().int().min(1).nullable(),
    allow_owner_override: z.boolean(),
    deletes_need_approval: z.boolean(),
    covered_origins: z
      .array(z.enum(APPROVAL_ORIGINS))
      .min(1)
      .refine((origins) => new Set(origins).size === origins.length)
      .nullable(),
    steps: z.array(approvalStepSchema).min(1).max(APPROVAL_LIMITS.steps),
  })
  .strict();
export type ApprovalPolicyInput = z.infer<typeof approvalPolicyInput>;

/** What the policy route answers to a read and to a save: no active policy is `policy: null`. */
export const approvalPolicyAnswer = z.object({
  policy: z
    .object({
      id: z.string(),
      version: z.number().int(),
      allow_owner_override: z.boolean(),
      deletes_need_approval: z.boolean(),
      covered_origins: z.array(z.enum(APPROVAL_ORIGINS)).nullable(),
      updated_at: z.string(),
      steps: z.array(
        z.object({
          step_no: z.number().int(),
          kind: z.enum(["members", "role", "portal"]),
          role_key: roleKey.nullable(),
          min_approvals: z.number().int(),
          approver_ids: z.array(z.string()),
          contact_ids: z.array(z.string()),
        }),
      ),
    })
    .nullable(),
  approval_required: z.boolean(),
});

/** What turning the policy off answers: the posts that were waiting, and whether it is now off. */
export const approvalTurnOffAnswer = z.object({
  waiting: z.number().int().min(0),
  deactivated: z.boolean(),
});

export interface PlannedStep {
  readonly stepNo: number;
  readonly minApprovals: number;
  /** The members who may decide, each once; null for a role step, which names a role instead. */
  readonly approverIds: readonly string[] | null;
  readonly roleKey: string | null;
  /** The client contacts who may decide, each once; null unless the step is a client step. */
  readonly contactIds: readonly string[] | null;
}

/** The steps a post would pass, in order. A member listed in two steps decides in both; one listed twice counts once. */
export function stepPlan(steps: readonly ApprovalStep[]): PlannedStep[] {
  return steps.map((step, index) => ({
    stepNo: index + 1,
    minApprovals: step.min_approvals,
    approverIds: step.kind === "members" ? [...new Set(step.approver_ids)] : null,
    roleKey: step.kind === "role" ? step.role_key : null,
    contactIds: step.kind === "portal" ? [...new Set(step.contact_ids)] : null,
  }));
}
