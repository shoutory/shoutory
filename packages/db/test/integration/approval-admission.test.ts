import { describe, expect, it } from "vitest";
import { approvalDb, FACTS, IP, LEDGER, requestId } from "../support/approval-db.js";
import { freshWorkspace, plantPolicy, plantPost, plantRequest, seat } from "../support/approval-seed.js";
import { U } from "../support/members-seed.js";

const t = approvalDb();

const admit = () => t.exec(LEDGER, "SELECT * FROM app.admit_due_targets(500, $1::jsonb)", [FACTS], "worker");

// A request waiting for its one approver, on a target that is `late` seconds past its due time.
async function waiting(late: number) {
  return t.admin(async (client) => {
    const ws = await freshWorkspace(client);
    const { policy, plan } = await plantPolicy(client, ws);
    const planted = await plantPost(client, ws, { dueInSeconds: -late });
    const request = await plantRequest(client, ws, { planted, policy, plan });
    return { ws, request, variant: planted.variants[0] as string };
  });
}
const approve = (w: { ws: string; request: string }) =>
  t.exec(
    seat(U.approver, w.ws),
    "SELECT * FROM app.decide_approval_step($1, $2, 'approve', NULL, $3::jsonb, $4, $5)",
    [w.ws, w.request, FACTS, requestId(), IP],
  );
const operationsOf = (variant: string) =>
  t.rows("SELECT state, approval_grant_id FROM app.operations WHERE variant_id = $1", [variant]);
const grantOf = async (ws: string) =>
  (
    await t.rows("SELECT id, consumed_by_operation_id FROM app.approval_grants WHERE workspace_id = $1", [ws])
  )[0];

describe("a post approved after its due time", () => {
  it.each([
    { title: "inside the lateness window it is dispatched", late: 60, state: "pending" },
    { title: "past the window it is held as missed and nothing is sent", late: 3 * 3600, state: "missed" },
  ])("$title", async ({ late, state }) => {
    const w = await waiting(late);
    expect((await approve(w)).error).toBeUndefined();
    await admit();
    const [operation, ...more] = await operationsOf(w.variant);
    expect([operation?.state, more.length]).toEqual([state, 0]);
    const grant = await grantOf(w.ws);
    expect(operation?.approval_grant_id).toBe(grant?.id);
    expect(grant?.consumed_by_operation_id).toBeTruthy();
  });
});
