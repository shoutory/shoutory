import {
  APPROVAL_LIMITS,
  APPROVAL_ORIGINS,
  type ApprovalOrigin,
  type ApprovalPolicyInput,
  type ApprovalStep,
  type approvalPolicyAnswer,
  stepPlan,
} from "@shoutory/core/approval/policy";
import { z } from "zod";
import { uuidv7 } from "../../../http/client";
import type { Member } from "../../../settings/members";

/** A client contact a step can name; only an active one can decide. */
export const contactsSchema = z.array(
  z.object({ id: z.string(), email: z.string(), display_name: z.string().nullable(), status: z.string() }),
);
export type Contact = z.infer<typeof contactsSchema>[number];
export const isActiveContact = (contact: Contact) => contact.status === "active";
export const contactLabel = (contact: Contact) => contact.display_name ?? contact.email;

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
  kind: "members" | "role" | "portal";
  role_key: string;
  approver_ids: string[];
  contact_ids: string[];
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
  contact_ids: [],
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
    contact_ids: [...step.contact_ids],
    min_approvals: step.min_approvals,
  })),
});

export type StepProblem =
  | "no_approvers"
  | "no_contacts"
  | "contact_inactive"
  | "too_many"
  | "min_above"
  | "min_low";

const NONE: ReadonlySet<string> = new Set();

/** The contacts a client step names that can no longer decide; none while the contacts are not read. */
export function inactiveContacts(step: DraftStep, contacts: readonly Contact[] | null): ReadonlySet<string> {
  if (step.kind !== "portal" || contacts === null) return NONE;
  const active = new Set(contacts.filter(isActiveContact).map((contact) => contact.id));
  return new Set(step.contact_ids.filter((id) => !active.has(id)));
}

export function stepProblem(step: DraftStep, inactive: ReadonlySet<string> = NONE): StepProblem | null {
  if (!Number.isInteger(step.min_approvals) || step.min_approvals < 1) return "min_low";
  if (step.min_approvals > APPROVAL_LIMITS.approversPerStep) return "min_above";
  if (step.kind === "role") return null;
  const listed = step.kind === "portal" ? step.contact_ids : step.approver_ids;
  if (listed.length === 0) return step.kind === "portal" ? "no_contacts" : "no_approvers";
  if (listed.length > APPROVAL_LIMITS.approversPerStep) return "too_many";
  if (inactive.size > 0) return "contact_inactive";
  return step.min_approvals > listed.length ? "min_above" : null;
}

export const canSave = (draft: Draft, contacts: readonly Contact[] | null = null) =>
  draft.origins.length > 0 &&
  draft.steps.length >= 1 &&
  draft.steps.length <= APPROVAL_LIMITS.steps &&
  draft.steps.every((step) => stepProblem(step, inactiveContacts(step, contacts)) === null);

function stepOf(step: DraftStep): ApprovalStep {
  if (step.kind === "members") {
    return { kind: "members", min_approvals: step.min_approvals, approver_ids: [...step.approver_ids] };
  }
  if (step.kind === "portal") {
    return { kind: "portal", min_approvals: step.min_approvals, contact_ids: [...step.contact_ids] };
  }
  return { kind: "role", min_approvals: step.min_approvals, role_key: step.role_key };
}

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
