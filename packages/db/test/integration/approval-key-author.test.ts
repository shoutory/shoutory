import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { approvalDb, FACTS, IP } from "../support/approval-db.js";
import {
  freshWorkspace,
  plantPolicy,
  plantPost,
  plantRequest,
  type Step,
  seat,
} from "../support/approval-seed.js";
import { plantKey } from "../support/key-seed.js";
import { U } from "../support/members-seed.js";

// A post a key created counts as its creator's own: the person who made the key can never approve what the key wrote,
// whichever way the approval is reached. Every row plants the post with the key as its author and the key's creator
// as an approver, and keeps one other approver as the control that the post can be decided at all.
const t = approvalDb();

const STEP = (approvers: string[]): Step[] => [{ step_no: 1, kind: "members", min_approvals: 1, approvers }];

async function keyPost(creator: string, o: { approvers?: string[] } = {}) {
  return t.admin(async (client) => {
    const ws = await freshWorkspace(client);
    const { policy, plan } = await plantPolicy(client, ws, {
      steps: STEP(o.approvers ?? [U.approver, U.admin]),
    });
    const key = await plantKey(client, { createdBy: creator, workspaces: [ws] });
    const planted = await plantPost(client, ws, { author: key });
    await client.query("UPDATE app.posts SET author_kind = 'service' WHERE id = $1", [planted.post]);
    const request = await plantRequest(client, ws, { planted, policy, plan });
    return { ws, key, request, ...planted };
  });
}
type KeyPost = Awaited<ReturnType<typeof keyPost>>;

const DECIDE = "SELECT * FROM app.decide_approval_step($1, $2, 'approve', NULL, $3::jsonb, $4, $5)";
const BULK = "SELECT * FROM app.approval_bulk_decide($1, $2::uuid[], $3, $4)";
const reqId = () => `req-${randomUUID()}`;
const stateOf = async (p: KeyPost) =>
  (await t.rows("SELECT state FROM app.approval_requests WHERE id = $1", [p.request]))[0];
const decide = (user: string, p: KeyPost) =>
  t.exec(seat(user, p.ws), DECIDE, [p.ws, p.request, FACTS, reqId(), IP]);

describe("a key-created post: deciding it", () => {
  it("refuses the creator's single decision with self_approval_forbidden and lets another approver decide", async () => {
    const p = await keyPost(U.approver);
    const own = await decide(U.approver, p);
    expect([own.error?.code, own.error?.message]).toEqual(["SH403", "approval: self_approval_forbidden"]);
    expect((await decide(U.admin, p)).error).toBeUndefined();
  });

  it("refuses the creator's bulk decision on the item and decides nothing", async () => {
    const p = await keyPost(U.approver);
    const answer = await t.exec(seat(U.approver, p.ws), BULK, [p.ws, [p.request], reqId(), IP]);
    expect(answer.rows.map((row) => [row.outcome, row.sqlstate])).toEqual([["refused", "SH403"]]);
    expect(answer.rows[0]?.message).toContain("self_approval_forbidden");
    expect(await stateOf(p)).toEqual({ state: "open" });
  });
});

describe("a key-created post: who is offered it", () => {
  it("keeps the request out of the creator's inbox and decidable count, and in the other approver's", async () => {
    const p = await keyPost(U.approver);
    const inbox = (user: string) =>
      t.exec(seat(user, p.ws), "SELECT request_id FROM app.approval_inbox($1, NULL, 50)", [p.ws]);
    const count = (user: string) =>
      t.exec(seat(user, p.ws), "SELECT app.approval_decidable_count($1) AS n", [p.ws]);
    expect((await inbox(U.approver)).rows).toEqual([]);
    expect((await inbox(U.admin)).rows).toEqual([{ request_id: p.request }]);
    expect((await count(U.approver)).rows).toEqual([{ n: 0 }]);
    expect((await count(U.admin)).rows).toEqual([{ n: 1 }]);
  });

  it("says the key's creator may not decide the request and another approver may", async () => {
    const p = await keyPost(U.approver);
    const may = (user: string) =>
      t.admin(async (client) => {
        const sql = "SELECT app.approval_may_decide($1, $2, $3) AS may";
        return (await client.query(sql, [p.ws, p.request, user])).rows[0]?.may as boolean;
      });
    expect([await may(U.approver), await may(U.admin)]).toEqual([false, true]);
  });

  it("counts a step whose only approver is the key's creator as having no eligible approver", async () => {
    const p = await keyPost(U.approver, { approvers: [U.approver] });
    const stuck = (plan: Step[]) =>
      t.admin(async (client) => {
        const sql = "SELECT app.approval_no_eligible($1, $2::jsonb, $3, $4) AS step";
        const found = await client.query(sql, [p.ws, JSON.stringify(plan), p.post, p.version]);
        return found.rows[0]?.step as number | null;
      });
    expect(await stuck(STEP([U.approver]))).toBe(1);
    expect(await stuck(STEP([U.approver, U.admin]))).toBeNull();
  });
});
