import {
  APPROVAL_LIMITS,
  APPROVAL_ORIGINS,
  type ApprovalOrigin,
  type ApprovalPolicyInput,
  type ApprovalStep,
  type approvalPolicyAnswer,
  stepPlan,
} from "@shoutory/core/approval/policy";
import type { z } from "zod";
import { uuidv7 } from "../../../http/client";
import type { Member } from "../../../settings/members";

// The draft the editor changes before it is saved. The server decides what is valid; the checks here only keep an
// obviously wrong draft from being sent.
export type PolicyAnswer = z.infer<typeof approvalPolicyAnswer>;
type Policy = NonNullable<PolicyAnswer["policy"]>;

/** A role decides a step when it holds approval.decide or posts.edit, as the server checks; a Viewer never does. */
export const mayDecide = (codes: readonly string[]) =>
  codes.includes("approval.decide") || codes.includes("posts.edit");
export const canDecide = (member: Member) => member.status === "active" && mayDecide(member.permissions);

export interface DraftStep {
  /** Identity on screen only: it keeps a step's row through a reorder and is never sent. */
  readonly key: string;
  kind: "members" | "role";
  role_key: string;
  approver_ids: string[];
  min_approvals: number;
}
export interface Draft {
  allow_owner_override: boolean;
  deletes_need_approval: boolean;
  origins: ApprovalOrigin[];
  steps: DraftStep[];
}

export const newStep = (): DraftStep => ({
  key: uuidv7(),
  kind: "role",
  role_key: "approver",
  approver_ids: [],
  min_approvals: 1,
});

export const startDraft = (): Draft => ({
  allow_owner_override: false,
  deletes_need_approval: true,
  origins: [...APPROVAL_ORIGINS],
  steps: [newStep()],
});

export const draftOf = (policy: Policy): Draft => ({
  allow_owner_override: policy.allow_owner_override,
  deletes_need_approval: policy.deletes_need_approval,
  origins: [...(policy.covered_origins ?? APPROVAL_ORIGINS)],
  steps: policy.steps.map((step) => ({
    key: uuidv7(),
    kind: step.kind,
    role_key: step.role_key ?? "approver",
    approver_ids: [...step.approver_ids],
    min_approvals: step.min_approvals,
  })),
});

export type StepProblem = "no_approvers" | "too_many" | "min_above" | "min_low";

export function stepProblem(step: DraftStep): StepProblem | null {
  if (!Number.isInteger(step.min_approvals) || step.min_approvals < 1) return "min_low";
  if (step.min_approvals > APPROVAL_LIMITS.approversPerStep) return "min_above";
  if (step.kind === "role") return null;
  if (step.approver_ids.length === 0) return "no_approvers";
  if (step.approver_ids.length > APPROVAL_LIMITS.approversPerStep) return "too_many";
  return step.min_approvals > step.approver_ids.length ? "min_above" : null;
}

export const canSave = (draft: Draft) =>
  draft.origins.length > 0 &&
  draft.steps.length >= 1 &&
  draft.steps.length <= APPROVAL_LIMITS.steps &&
  draft.steps.every((step) => stepProblem(step) === null);

const stepOf = (step: DraftStep): ApprovalStep =>
  step.kind === "members"
    ? { kind: "members", min_approvals: step.min_approvals, approver_ids: [...step.approver_ids] }
    : { kind: "role", min_approvals: step.min_approvals, role_key: step.role_key };

/** Every origin ticked is sent as null, so an origin added later is covered too. */
export const bodyOf = (draft: Draft, expectedVersion: number | null): ApprovalPolicyInput => ({
  expected_version: expectedVersion,
  allow_owner_override: draft.allow_owner_override,
  deletes_need_approval: draft.deletes_need_approval,
  covered_origins:
    draft.origins.length === APPROVAL_ORIGINS.length
      ? null
      : APPROVAL_ORIGINS.filter((origin) => draft.origins.includes(origin)),
  steps: draft.steps.map(stepOf),
});

/** What a change would send, without the on-screen keys: two drafts with the same text are the same draft. */
export const fingerprint = (draft: Draft) => JSON.stringify(bodyOf(draft, null));

export function moveStep(steps: readonly DraftStep[], from: number, to: number): DraftStep[] {
  if (from === to || from < 0 || to < 0 || from >= steps.length || to >= steps.length) return [...steps];
  const next = [...steps];
  const [moved] = next.splice(from, 1);
  if (moved) next.splice(to, 0, moved);
  return next;
}

export const planOf = (steps: readonly DraftStep[]) => stepPlan(steps.map(stepOf));
