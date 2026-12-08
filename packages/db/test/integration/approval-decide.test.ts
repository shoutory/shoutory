import { describe, expect, it } from "vitest";
import { approvalDb, FACTS, IP, requestId } from "../support/approval-db.js";
import {
  freshWorkspace,
  plantChannel,
  plantPolicy,
  plantPost,
  plantRequest,
  type Step,
  seat,
} from "../support/approval-seed.js";
import { U } from "../support/members-seed.js";

const t = approvalDb();

const DECIDE = "SELECT * FROM app.decide_approval_step($1, $2, $3, $4, $5::jsonb, $6, $7)";
const UNDO = "SELECT app.undo_approval_decision($1, $2, $3, $4)";

interface Home {
  ws: string;
  post: string;
  variants: string[];
  request: string;
}
async function home(steps: Step[], channels = 1): Promise<Home> {
  return t.admin(async (client) => {
    const ws = await freshWorkspace(client);
    const { policy, plan } = await plantPolicy(client, ws, { steps });
    const list = [];
    for (let at = 0; at < channels; at++) list.push(await plantChannel(client, ws));
    const planted = await plantPost(client, ws, { channels: list });
    const request = await plantRequest(client, ws, { planted, policy, plan });
    return { ws, post: planted.post, variants: planted.variants, request };
  });
}
const decide = (who: string, h: Home, decision = "approve", note: string | null = null) =>
  t.exec(seat(who, h.ws), DECIDE, [h.ws, h.request, decision, note, FACTS, requestId(), IP]);
const undo = (who: string, h: Home) => t.exec(seat(who, h.ws), UNDO, [h.ws, h.request, requestId(), IP]);
const requestOf = async (h: Home) =>
  (
    await t.rows(
      "SELECT state, closed_reason, current_step, cycle FROM app.approval_requests WHERE id = $1",
      [h.request],
    )
  )[0];
const postOf = async (h: Home) => ({
  status: (await t.rows("SELECT status FROM app.posts WHERE id = $1", [h.post]))[0]?.status,
  variants: (
    await t.rows("SELECT schedule_state FROM app.post_variants WHERE post_id = $1 ORDER BY id", [h.post])
  ).map((row) => row.schedule_state),
});
const grantCount = async (h: Home) =>
  (await t.rows("SELECT count(*)::int AS n FROM app.approval_grants WHERE request_id = $1", [h.request]))[0]
    ?.n;

const ONE: Step[] = [{ step_no: 1, kind: "members", min_approvals: 1, approvers: [U.approver] }];
const TWO_APPROVALS: Step[] = [
  { step_no: 1, kind: "members", min_approvals: 2, approvers: [U.approver, U.admin] },
];
const TWO_STEPS: Step[] = [
  { step_no: 1, kind: "members", min_approvals: 1, approvers: [U.approver] },
  { step_no: 2, kind: "role", min_approvals: 1, role_key: "admin" },
];

describe("the last approval of the last step", () => {
  it("grants every covered variant, schedules them and the post, and closes the request", async () => {
    const h = await home(ONE, 2);
    const done = await decide(U.approver, h);
    expect(done.error).toBeUndefined();
    expect(done.rows[0]).toMatchObject({ outcome: "approved", request_state: "approved" });
    expect(await requestOf(h)).toMatchObject({ state: "approved", cycle: 0 });
    expect(await postOf(h)).toEqual({ status: "scheduled", variants: ["scheduled", "scheduled"] });
    const grants = await t.rows(
      "SELECT variant_id, kind FROM app.approval_grants WHERE request_id = $1 ORDER BY variant_id",
      [h.request],
    );
    expect(grants).toEqual(
      [...h.variants].sort().map((variant) => ({ variant_id: variant, kind: "publish" })),
    );
  });
});

describe("a step that needs more than one approval", () => {
  it("counts one member once and finishes with the second member", async () => {
    const h = await home(TWO_APPROVALS);
    expect((await decide(U.approver, h)).rows[0]).toMatchObject({ outcome: "recorded" });
    const again = await decide(U.approver, h);
    expect([again.error?.code, again.error?.message]).toEqual([
      "SH409",
      expect.stringContaining("already_decided"),
    ]);
    expect(await requestOf(h)).toMatchObject({ state: "open", current_step: 1 });
    expect(await grantCount(h)).toBe(0);
    expect((await decide(U.admin, h)).rows[0]).toMatchObject({ outcome: "approved" });
    expect(await grantCount(h)).toBe(1);
  });

  it("moves to the next step and grants nothing until the last one approves", async () => {
    const h = await home(TWO_STEPS);
    expect((await decide(U.approver, h)).rows[0]).toMatchObject({ outcome: "recorded" });
    expect(await requestOf(h)).toMatchObject({ state: "open", current_step: 2 });
    expect(await grantCount(h)).toBe(0);
    const skipped = await decide(U.approver, h);
    expect(skipped.error?.message).toContain("not_in_step");
    expect((await decide(U.admin, h)).rows[0]).toMatchObject({ outcome: "approved" });
    expect(await postOf(h)).toEqual({ status: "scheduled", variants: ["scheduled"] });
  });
});

describe("a decision that does not approve", () => {
  it.each([
    { decision: "request_changes", note: null, error: "22023" },
    { decision: "request_changes", note: "   ", error: "22023" },
    { decision: "reject", note: null, error: undefined },
    { decision: "request_changes", note: "the date is wrong", error: undefined },
  ])("$decision with note $note answers $error", async ({ decision, note, error }) => {
    const h = await home(ONE);
    const done = await decide(U.approver, h, decision, note);
    expect(done.error?.code).toBe(error);
    if (error !== undefined) {
      expect(await requestOf(h)).toMatchObject({ state: "open" });
      return;
    }
    expect(await requestOf(h)).toMatchObject({
      state: "changes_requested",
      closed_reason: decision === "reject" ? "rejected" : "changes_requested",
    });
    expect(await postOf(h)).toEqual({ status: "changes_requested", variants: ["needs_approval"] });
    expect(await grantCount(h)).toBe(0);
  });

  it("is refused for an unknown decision value", async () => {
    const h = await home(ONE);
    expect((await decide(U.approver, h, "maybe")).error?.code).toBe("22023");
  });
});

describe("a request that is no longer open", () => {
  it.each([
    { state: "withdrawn", reason: "request_not_open" },
    { state: "invalidated", reason: "request_not_open" },
    { state: "approved", reason: "already_decided" },
    { state: "changes_requested", reason: "already_decided" },
  ])("a decision on a $state request answers $reason", async ({ state, reason }) => {
    const h = await home(ONE);
    await t.rows("UPDATE app.approval_requests SET state = $2 WHERE id = $1", [h.request, state]);
    const done = await decide(U.approver, h);
    expect([done.error?.code, done.error?.message]).toEqual(["SH409", expect.stringContaining(reason)]);
  });
});

describe("a decision after the member list changed", () => {
  it("is decided under the steps the request froze", async () => {
    const h = await home(ONE);
    await t.rows("DELETE FROM app.approval_step_approvers WHERE workspace_id = $1", [h.ws]);
    expect((await decide(U.approver, h)).error).toBeUndefined();
  });
});

describe("undoing a decision", () => {
  it("opens the next cycle at the first step and lets the same decider decide again", async () => {
    const h = await home(ONE);
    await decide(U.approver, h);
    expect((await undo(U.approver, h)).error).toBeUndefined();
    expect(await requestOf(h)).toMatchObject({ state: "open", current_step: 1, cycle: 1 });
    expect(await postOf(h)).toEqual({ status: "in_review", variants: ["needs_approval"] });
    const second = await decide(U.approver, h);
    expect(second.rows[0]).toMatchObject({ outcome: "approved" });
    const grants = await t.rows(
      "SELECT revoke_reason FROM app.approval_grants WHERE request_id = $1 ORDER BY revoked_at NULLS LAST",
      [h.request],
    );
    expect(grants).toEqual([{ revoke_reason: "decision_undone" }, { revoke_reason: null }]);
  });

  it("is refused when the caller never decided", async () => {
    const h = await home(ONE);
    expect((await undo(U.approver, h)).error?.message).toContain("not_decider");
  });
});
