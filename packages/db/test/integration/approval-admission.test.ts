import { describe, expect, it } from "vitest";
import { plantAgent } from "../support/agent-seed.js";
import { approvalDb, FACTS, IP, LEDGER, requestId } from "../support/approval-db.js";
import {
  freshWorkspace,
  makeAgentPost,
  markNeedsApproval,
  plantPolicy,
  plantPost,
  plantRequest,
  seat,
} from "../support/approval-seed.js";
import { U } from "../support/members-seed.js";

const t = approvalDb();

const admit = () => t.exec(LEDGER, "SELECT * FROM app.admit_due_targets(500, $1::jsonb)", [FACTS], "worker");

// A request waiting for its one approver, on a target that is `late` seconds past its due time.
async function waiting(late: number) {
  return t.admin(async (client) => {
    const ws = await freshWorkspace(client);
    const { policy, plan } = await plantPolicy(client, ws);
    await markNeedsApproval(client, ws, U.editor);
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

interface Held {
  title: string;
  author?: "removed" | "agent";
  marked?: "editor" | "approver";
  savedBy?: "approver";
  // The editor's account is suspended for the length of the row.
  suspended?: true;
  // Who the notice reaches; none means the post is admitted.
  told?: ("editor" | "owner" | "admin")[];
}
const AT_DUE: Held[] = [
  { title: "an author marked after scheduling", marked: "editor", told: ["editor"] },
  { title: "the direct agent of a marked person", author: "agent", marked: "editor", told: ["editor"] },
  { title: "a version a marked person saved", savedBy: "approver", marked: "approver", told: ["editor"] },
  {
    title: "a marked person's version of a removed member's post",
    author: "removed",
    savedBy: "approver",
    marked: "approver",
    told: ["owner", "admin"],
  },
  { title: "a suspended author's held post", marked: "editor", suspended: true, told: ["owner", "admin"] },
  { title: "an unmarked member's post" },
  { title: "an unmarked member's post, the member since removed", author: "removed" },
];

// A scheduled post with no grant, past its due time, under an active policy.
async function dueWithNoGrant(row: Held) {
  return t.admin(async (client) => {
    const ws = await freshWorkspace(client);
    await plantPolicy(client, ws);
    const key =
      row.author === "agent"
        ? (await plantAgent(client, { ws, createdBy: U.editor, policy: { mode: "bounded" } })).key
        : undefined;
    const planted = await plantPost(client, ws, {
      state: "scheduled",
      dueInSeconds: -60,
      ...(row.savedBy ? { editedBy: U[row.savedBy] } : {}),
    });
    if (key) await makeAgentPost(client, planted.post, key);
    if (row.marked) await markNeedsApproval(client, ws, U[row.marked]);
    if (row.author === "removed")
      await client.query("DELETE FROM app.workspace_members WHERE workspace_id = $1 AND user_id = $2", [
        ws,
        U.editor,
      ]);
    return { ws, post: planted.post, variant: planted.variants[0] as string };
  });
}

const toldOf = async (ws: string) => {
  const events = await t.rows(
    "SELECT id, payload FROM app.outbox WHERE workspace_id = $1 AND type = 'approval.admission_blocked'",
    [ws],
  );
  for (const event of events) {
    const sent = await t.exec(
      LEDGER,
      "SELECT app.notification_fan_out('approval.admission_blocked', $1, $2, $3::jsonb)",
      [event.id, ws, JSON.stringify(event.payload)],
      "worker",
    );
    expect(sent.error).toBeUndefined();
  }
  const told = await t.rows("SELECT user_id FROM app.notifications WHERE workspace_id = $1", [ws]);
  return told.map((row) => row.user_id).sort();
};

const suspendEditor = (at: Date | null) =>
  t.admin((client) => client.query(`UPDATE auth."user" SET suspended_at = $2 WHERE id = $1`, [U.editor, at]));

describe("at the due time a scheduled post with no approval", () => {
  it.each(AT_DUE)("$title is held for its people, or admitted: told $told", async (row) => {
    const w = await dueWithNoGrant(row);
    if (row.suspended) await suspendEditor(new Date("2026-11-20T10:00:00Z"));
    try {
      await admit();
      const operations = await operationsOf(w.variant);
      const state = await t.rows("SELECT schedule_state FROM app.post_variants WHERE id = $1", [w.variant]);
      expect([state[0]?.schedule_state, operations.length, await toldOf(w.ws)]).toEqual(
        row.told ? ["needs_approval", 0, row.told.map((name) => U[name]).sort()] : ["in_progress", 1, []],
      );
    } finally {
      if (row.suspended) await suspendEditor(null);
    }
  });
});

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
