import { describe, expect, it } from "vitest";
import { approvalDb, IP, requestId } from "../support/approval-db.js";
import { freshWorkspace, plantPolicy, plantPost, plantRequest, seat } from "../support/approval-seed.js";
import { U } from "../support/members-seed.js";

const t = approvalDb();

async function waiting(state: string) {
  return t.admin(async (client) => {
    const ws = await freshWorkspace(client);
    const { policy, plan } = await plantPolicy(client, ws);
    const planted = await plantPost(client, ws);
    const request = await plantRequest(client, ws, { planted, policy, plan, state });
    return { ws, request };
  });
}
const withdraw = (who: string, w: { ws: string; request: string }) =>
  t.exec(seat(who, w.ws), "SELECT app.withdraw_approval_request($1, $2, $3, $4)", [
    w.ws,
    w.request,
    requestId(),
    IP,
  ]);
const stateOf = async (request: string) =>
  (await t.rows("SELECT state, closed_reason FROM app.approval_requests WHERE id = $1", [request]))[0];

describe("withdrawing an approval request", () => {
  it.each([
    { who: "editor", state: "open", ends: "withdrawn", why: undefined },
    { who: "admin", state: "open", ends: "withdrawn", why: undefined },
    { who: "owner", state: "changes_requested", ends: "withdrawn", why: undefined },
    { who: "approver", state: "open", ends: "open", why: "SH403" },
    { who: "editor", state: "approved", ends: "approved", why: "SH409" },
    { who: "editor", state: "withdrawn", ends: "withdrawn", why: "SH409" },
  ])("$who from $state: the request is $ends ($why)", async ({ who, state, ends, why }) => {
    const w = await waiting(state);
    const answer = await withdraw(U[who as keyof typeof U], w);
    expect(answer.error?.code).toBe(why);
    expect((await stateOf(w.request))?.state).toBe(ends);
  });

  it("writes its audit row and outbox row when it withdraws", async () => {
    const w = await waiting("open");
    expect((await withdraw(U.editor, w)).error).toBeUndefined();
    const audit = await t.rows(
      "SELECT count(*)::int AS n FROM app.audit_logs WHERE workspace_id = $1 AND action = 'approval.withdrawn'",
      [w.ws],
    );
    const outbox = await t.rows(
      "SELECT count(*)::int AS n FROM app.outbox WHERE workspace_id = $1 AND type = 'approval.withdrawn'",
      [w.ws],
    );
    expect([audit[0]?.n, outbox[0]?.n]).toEqual([1, 1]);
  });
});
