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

// A post a key wrote is the key's, not its holder's: the person who made the key is a person like any other approver
// of it, and sees it in their inbox.
const t = approvalDb();

const STEP = (approvers: string[]): Step[] => [{ step_no: 1, kind: "members", min_approvals: 1, approvers }];

async function keyPost(creator: string) {
  return t.admin(async (client) => {
    const ws = await freshWorkspace(client);
    const { policy, plan } = await plantPolicy(client, ws, { steps: STEP([U.approver, U.admin]) });
    const key = await plantKey(client, { createdBy: creator, workspaces: [ws] });
    const planted = await plantPost(client, ws, { author: key });
    await client.query("UPDATE app.posts SET author_kind = 'service' WHERE id = $1", [planted.post]);
    const request = await plantRequest(client, ws, { planted, policy, plan });
    return { ws, request, ...planted };
  });
}

const DECIDE = "SELECT * FROM app.decide_approval_step($1, $2, 'approve', NULL, $3::jsonb, $4, $5)";

describe("a key-created post: deciding it", () => {
  it("lets the person who made the key decide it, and shows it in their inbox", async () => {
    const p = await keyPost(U.approver);
    const inbox = await t.exec(
      seat(U.approver, p.ws),
      "SELECT request_id FROM app.approval_inbox($1, NULL, 50)",
      [p.ws],
    );
    expect(inbox.rows).toEqual([{ request_id: p.request }]);
    const own = await t.exec(seat(U.approver, p.ws), DECIDE, [
      p.ws,
      p.request,
      FACTS,
      `req-${randomUUID()}`,
      IP,
    ]);
    expect(own.error).toBeUndefined();
  });
});
