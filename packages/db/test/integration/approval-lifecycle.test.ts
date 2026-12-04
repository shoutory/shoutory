import { describe, expect, it } from "vitest";
import { approvalDb, IP, requestId } from "../support/approval-db.js";
import {
  freshWorkspace,
  plantPolicy,
  plantPost,
  plantRequest,
  type Step,
  seat,
} from "../support/approval-seed.js";
import { U } from "../support/members-seed.js";

const t = approvalDb();

const ONE_APPROVER: Step[] = [{ step_no: 1, kind: "members", min_approvals: 1, approvers: [U.approver] }];
const TWO_APPROVERS: Step[] = [
  { step_no: 1, kind: "members", min_approvals: 1, approvers: [U.approver, U.admin] },
];

async function waiting(steps: Step[]) {
  return t.admin(async (client) => {
    const ws = await freshWorkspace(client);
    const { policy, plan } = await plantPolicy(client, ws, { steps });
    const planted = await plantPost(client, ws);
    const request = await plantRequest(client, ws, { planted, policy, plan });
    return { ws, request, post: planted.post, variant: planted.variants[0] as string };
  });
}
const requestOf = async (request: string) =>
  (await t.rows("SELECT state, closed_reason FROM app.approval_requests WHERE id = $1", [request]))[0];
const noticesOf = async (ws: string) =>
  (
    await t.rows(
      "SELECT payload ->> 'request_id' AS request FROM app.outbox WHERE workspace_id = $1 AND type = 'approval.no_eligible_approver'",
      [ws],
    )
  ).map((row) => row.request);

describe("the last decider of a waiting step losing the right", () => {
  const remove = (ws: string, user: string) =>
    t.exec(seat(U.owner, ws), "SELECT app.member_remove($1, $2, $3, $4)", [ws, user, requestId(), IP]);
  const demote = (ws: string, user: string, role: string) =>
    t.exec(seat(U.owner, ws), "SELECT app.member_role_set($1, $2, $3, $4, $5)", [
      ws,
      user,
      role,
      requestId(),
      IP,
    ]);

  it.each([
    {
      title: "removing the only approver",
      steps: ONE_APPROVER,
      act: (ws: string) => remove(ws, U.approver),
      stuck: true,
    },
    {
      title: "changing the only approver to a Viewer",
      steps: ONE_APPROVER,
      act: (ws: string) => demote(ws, U.approver, "viewer"),
      stuck: true,
    },
    {
      title: "removing one of two approvers",
      steps: TWO_APPROVERS,
      act: (ws: string) => remove(ws, U.approver),
      stuck: false,
    },
    {
      title: "removing a member the step does not name",
      steps: ONE_APPROVER,
      act: (ws: string) => remove(ws, U.viewer),
      stuck: false,
    },
  ])("$title", async ({ steps, act, stuck }) => {
    const w = await waiting(steps);
    expect((await act(w.ws)).error).toBeUndefined();
    expect(await requestOf(w.request)).toEqual(
      stuck
        ? { state: "no_eligible_approver", closed_reason: "no_eligible_approver" }
        : { state: "open", closed_reason: null },
    );
    expect(await noticesOf(w.ws)).toEqual(stuck ? [w.request] : []);
  });
});

describe("turning the approval policy off", () => {
  const deactivate = (ws: string, confirm: boolean) =>
    t.exec(seat(U.owner, ws), "SELECT * FROM app.deactivate_approval_policy($1, 1, $2)", [ws, confirm]);

  it("moves a waiting variant and its post into the schedule and ends the open request with policy_changed", async () => {
    const w = await waiting(TWO_APPROVERS);
    expect((await deactivate(w.ws, true)).error).toBeUndefined();
    expect(await requestOf(w.request)).toEqual({ state: "invalidated", closed_reason: "policy_changed" });
    const variant = (
      await t.rows("SELECT schedule_state FROM app.post_variants WHERE id = $1", [w.variant])
    )[0];
    const post = (await t.rows("SELECT status FROM app.posts WHERE id = $1", [w.post]))[0];
    expect([variant?.schedule_state, post?.status]).toEqual(["scheduled", "scheduled"]);
  });
});
