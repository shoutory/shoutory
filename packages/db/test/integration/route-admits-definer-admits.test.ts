import { describe, expect, it } from "vitest";
import { approvalDb, FACTS, IP, requestId } from "../support/approval-db.js";
import {
  freshWorkspace,
  markNeedsApproval,
  plantPolicy,
  plantPost,
  plantRequest,
  seat,
} from "../support/approval-seed.js";
import { only, plantHolderOf } from "../support/custom-roles-seed.js";

const t = approvalDb();

// The rows of the other families are in route-admits-families.test.ts; these are the approval rows that need a
// request of their own.

describe("the requester row: whoever opened a request withdraws it without publish.resolve", () => {
  const WITHDRAW = "SELECT app.withdraw_approval_request($1, $2, $3, $4)";
  const PLAIN = ["posts.view", "posts.edit"];

  async function open(requesterCodes: string[]) {
    return t.admin(async (client) => {
      const ws = await freshWorkspace(client);
      const requester = await plantHolderOf(client, ws, requesterCodes, "requester");
      const { policy, plan } = await plantPolicy(client, ws);
      const planted = await plantPost(client, ws);
      const request = await plantRequest(client, ws, { planted, policy, plan, requestedBy: requester.id });
      return { ws, request, requester: requester.id };
    });
  }
  const withdraw = (who: string, ws: string, request: string) =>
    t.exec(seat(who, ws), WITHDRAW, [ws, request, requestId(), IP]);

  it("the requester withdraws their own request", async () => {
    const home = await open(PLAIN);
    expect((await withdraw(home.requester, home.ws, home.request)).error).toBeUndefined();
  });

  it("another member without publish.resolve is refused, and one holding it withdraws", async () => {
    const home = await open(PLAIN);
    const plain = await t.admin((client) => plantHolderOf(client, home.ws, PLAIN, "plain"));
    const resolver = await t.admin((client) =>
      plantHolderOf(client, home.ws, [...PLAIN, "publish.resolve"], "resolver"),
    );
    const refused = await withdraw(plain.id, home.ws, home.request);
    expect({ code: refused.error?.code, message: refused.error?.message }).toEqual({
      code: "SH403",
      message: "approval: not_requester",
    });
    expect((await withdraw(resolver.id, home.ws, home.request)).error).toBeUndefined();
  });
});

describe("self-approval stays refused for a custom role", () => {
  const DECIDE = "SELECT * FROM app.decide_approval_step($1, $2, $3, $4, $5::jsonb, $6, $7)";

  async function open(authorIsDecider: boolean) {
    return t.admin(async (client) => {
      const ws = await freshWorkspace(client);
      const decider = await plantHolderOf(client, ws, [...only("posts.edit"), "approval.decide"], "decider");
      const { policy, plan } = await plantPolicy(client, ws, {
        steps: [{ step_no: 1, kind: "members", min_approvals: 1, approvers: [decider.id] }],
      });
      const planted = await plantPost(client, ws, authorIsDecider ? { author: decider.id } : {});
      const request = await plantRequest(client, ws, { planted, policy, plan });
      if (authorIsDecider) await markNeedsApproval(client, ws, decider.id);
      return { ws, request, decider: decider.id };
    });
  }
  const decide = (home: { ws: string; request: string; decider: string }) =>
    t.exec(seat(home.decider, home.ws), DECIDE, [
      home.ws,
      home.request,
      "approve",
      null,
      FACTS,
      requestId(),
      IP,
    ]);

  it("a custom role holding approval.decide approves a post it did not author", async () => {
    const answer = await decide(await open(false));
    expect(answer.error).toBeUndefined();
    expect(answer.rows[0]).toMatchObject({ outcome: "approved" });
  });

  it("the same role is refused on its own post", async () => {
    const answer = await decide(await open(true));
    expect({ code: answer.error?.code, message: answer.error?.message }).toEqual({
      code: "SH403",
      message: "approval: self_approval_forbidden",
    });
  });
});
