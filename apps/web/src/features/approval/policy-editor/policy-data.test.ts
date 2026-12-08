import { describe, expect, it } from "vitest";
import {
  bodyOf,
  canSave,
  type Draft,
  type DraftStep,
  inactiveContacts,
  moveStep,
  startDraft,
  stepProblem,
} from "./policy-data";

const step = (change: Partial<DraftStep> = {}): DraftStep => ({
  key: "k",
  kind: "members",
  role_key: "approver",
  approver_ids: ["u2", "u3"],
  contact_ids: [],
  min_approvals: 1,
  ...change,
});
const draft = (change: Partial<Draft> = {}): Draft => ({ ...startDraft(), steps: [step()], ...change });

describe("what the editor sends", () => {
  it("sends null when every origin is ticked and the ticked ones, in the fixed order, otherwise", () => {
    expect(bodyOf(draft(), 3).covered_origins).toBeNull();
    expect(bodyOf(draft({ origins: ["evergreen", "ui"] }), 3).covered_origins).toEqual(["ui", "evergreen"]);
  });

  it("sends a members step with its approvers and a role step with its role, and the version it read", () => {
    const sent = bodyOf(draft({ steps: [step(), step({ kind: "role", role_key: "admin" })] }), 7);
    expect(sent.expected_version).toBe(7);
    expect(sent.steps).toEqual([
      { kind: "members", min_approvals: 1, approver_ids: ["u2", "u3"] },
      { kind: "role", min_approvals: 1, role_key: "admin" },
    ]);
  });

  it("sends a client step with its contacts and no members", () => {
    const sent = bodyOf(
      draft({ steps: [step({ kind: "portal", approver_ids: ["u2"], contact_ids: ["c1"] })] }),
      7,
    );
    expect(sent.steps).toEqual([{ kind: "portal", min_approvals: 1, contact_ids: ["c1"] }]);
  });
});

describe("what keeps a draft from being sent", () => {
  it.each([
    ["a members step with nobody", step({ approver_ids: [] }), "no_approvers"],
    ["more approvals than members", step({ min_approvals: 3 }), "min_above"],
    ["zero approvals", step({ min_approvals: 0 }), "min_low"],
    ["a fraction of an approval", step({ min_approvals: 1.5 }), "min_low"],
    ["26 members", step({ approver_ids: Array.from({ length: 26 }, (_, at) => `u${at}`) }), "too_many"],
    ["a role step", step({ kind: "role", approver_ids: [] }), null],
    ["a members step with enough members", step({ min_approvals: 2 }), null],
    ["kind portal with no contacts", step({ kind: "portal", contact_ids: [] }), "no_contacts"],
    [
      "kind portal needing more approvals than contacts",
      step({ kind: "portal", contact_ids: ["c1"], min_approvals: 2 }),
      "min_above",
    ],
    ["kind portal with a contact", step({ kind: "portal", contact_ids: ["c1"] }), null],
  ])("%s", (_name, one, problem) => {
    expect(stepProblem(one)).toBe(problem);
  });

  it("a client step that names a contact who is not active is a problem, and an unread list is not", () => {
    const one = step({ kind: "portal", contact_ids: ["c1", "c3"] });
    const contacts = [
      { id: "c1", email: "one@client.example", display_name: null, status: "active" },
      { id: "c3", email: "three@client.example", display_name: null, status: "disabled" },
    ];
    expect(stepProblem(one, inactiveContacts(one, contacts))).toBe("contact_inactive");
    expect(stepProblem(one, inactiveContacts(one, null))).toBeNull();
  });

  it.each([
    ["no origin", draft({ origins: [] }), false],
    ["no step", draft({ steps: [] }), false],
    ["six steps", draft({ steps: Array.from({ length: 6 }, () => step()) }), false],
    ["a bad step", draft({ steps: [step({ approver_ids: [] })] }), false],
    ["five steps", draft({ steps: Array.from({ length: 5 }, () => step()) }), true],
    ["one origin", draft({ origins: ["ui"] }), true],
  ])("%s", (_name, one, ok) => {
    expect(canSave(one)).toBe(ok);
  });
});

describe("moving a step", () => {
  const rows = ["a", "b", "c"].map((key) => step({ key }));
  it.each([
    [0, 2, ["b", "c", "a"]],
    [2, 0, ["c", "a", "b"]],
    [1, 1, ["a", "b", "c"]],
    [0, 3, ["a", "b", "c"]],
    [-1, 0, ["a", "b", "c"]],
  ])("from %i to %i gives %j", (from, to, order) => {
    expect(moveStep(rows, from, to).map((one) => one.key)).toEqual(order);
  });
});
