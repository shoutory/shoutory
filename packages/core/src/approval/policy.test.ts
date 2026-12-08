import { describe, expect, it } from "vitest";
import { type ApprovalStep, approvalPolicyInput, stepPlan } from "./policy.js";

const A = "0191a000-0000-7000-8000-00000000000a";
const B = "0191a000-0000-7000-8000-00000000000b";
const members = (ids: string[], min = 1): ApprovalStep => ({
  kind: "members",
  min_approvals: min,
  approver_ids: ids,
});
const ids = (count: number) =>
  Array.from({ length: count }, (_, n) => `0191a000-0000-7000-8000-${String(n).padStart(12, "0")}`);
const portal = (list: string[], min = 1) => ({ kind: "portal", min_approvals: min, contact_ids: list });
const policy = (overrides: Record<string, unknown>) => ({
  expected_version: null,
  allow_owner_override: false,
  deletes_need_approval: true,
  covered_origins: null,
  steps: [members([A])],
  ...overrides,
});

describe("the step plan of the editor preview", () => {
  it("a member in steps 1 and 2 appears in both; a duplicate within one step counts once", () => {
    const plan = stepPlan([
      members([A, A, B]),
      members([A]),
      { kind: "role", min_approvals: 1, role_key: "admin" },
    ]);
    expect(plan.map((step) => [step.stepNo, step.approverIds, step.roleKey])).toEqual([
      [1, [A, B], null],
      [2, [A], null],
      [3, null, "admin"],
    ]);
  });

  it("a client step lists its contacts once and no members", () => {
    const [step] = stepPlan([{ kind: "portal", min_approvals: 1, contact_ids: [B, B, A] }]);
    expect([step?.contactIds, step?.approverIds, step?.roleKey]).toEqual([[B, A], null, null]);
  });
});

describe("the policy input", () => {
  it.each([
    ["no steps", { steps: [] }],
    ["six steps", { steps: Array.from({ length: 6 }, () => members([A])) }],
    [
      "26 approvers in one step",
      {
        steps: [
          members(
            Array.from({ length: 26 }, (_, n) => `0191a000-0000-7000-8000-${String(n).padStart(12, "0")}`),
          ),
        ],
      },
    ],
    ["min approvals above the listed members", { steps: [members([A, A], 2)] }],
    ["min approvals of zero", { steps: [members([A], 0)] }],
    ["an empty origin set", { covered_origins: [] }],
    ["an unknown origin", { covered_origins: ["kanban"] }],
    ["a repeated origin", { covered_origins: ["ui", "ui"] }],
    ["a role step needing 26 approvals", { steps: [{ kind: "role", min_approvals: 26, role_key: "admin" }] }],
    ["a portal step", { steps: [{ kind: "portal", min_approvals: 1 }] }],
    ["a role key of the wrong shape", { steps: [{ kind: "role", min_approvals: 1, role_key: "Not A Key" }] }],
    [
      "a built-in role that never decides",
      { steps: [{ kind: "role", min_approvals: 1, role_key: "viewer" }] },
    ],
    [
      "a custom role key of the wrong length",
      { steps: [{ kind: "role", min_approvals: 1, role_key: "custom_0f1e2d3c4b5a69788796a5b4c3d2e1f0" }] },
    ],
    ["an unknown key", { workspace_id: A }],
    ["a portal step with no contacts", { steps: [{ kind: "portal", min_approvals: 1, contact_ids: [] }] }],
    ["a portal step with more approvals than contacts", { steps: [portal([A], 2)] }],
    ["a portal step with one contact named twice and two approvals", { steps: [portal([A, A], 2)] }],
    ["a portal step with 26 contacts", { steps: [portal(ids(26))] }],
    ["a portal step with a contact that is not an id", { steps: [portal(["a client"], 1)] }],
    ["a portal step carrying a role key", { steps: [{ ...portal([A], 1), role_key: "admin" }] }],
  ])("refuses %s", (_title, overrides) => {
    expect(approvalPolicyInput.safeParse(policy(overrides)).success).toBe(false);
  });

  it.each([
    ["every origin as null", { covered_origins: null }],
    ["a subset of origins", { covered_origins: ["ui", "csv"] }],
    ["a members step then a portal step", { steps: [members([A]), portal([A, B], 2)] }],
    ["a portal step with 25 contacts", { steps: [portal(ids(25), 25)] }],
    ["a portal step naming a contact twice beside another", { steps: [portal([A, A, B], 2)] }],
    ["five steps", { steps: Array.from({ length: 5 }, () => members([A])) }],
    ["a role step needing 25 approvals", { steps: [{ kind: "role", min_approvals: 25, role_key: "admin" }] }],
    [
      "a custom role key",
      { steps: [{ kind: "role", min_approvals: 1, role_key: "custom_0f1e2d3c4b5a69788796a5b4c" }] },
    ],
  ])("accepts %s", (_title, overrides) => {
    expect(approvalPolicyInput.safeParse(policy(overrides)).success).toBe(true);
  });
});
