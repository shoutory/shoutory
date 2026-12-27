import { describe, expect, it } from "vitest";
import { approvalDb, LEDGER } from "../support/approval-db.js";
import {
  freshWorkspace,
  plantChannel,
  plantGrant,
  plantPolicy,
  plantPost,
  plantRequest,
  type Step,
} from "../support/approval-seed.js";
import { U } from "../support/members-seed.js";
import { lookSql } from "../support/notice-look.js";

const t = approvalDb();

const FAN_OUT = "SELECT app.notification_fan_out($1, $2, $3, $4::jsonb) AS written";
const MOVE = `UPDATE app.post_variants SET local_due = local_due + interval '1 hour',
  due_at = due_at + interval '1 hour' WHERE post_id = $1 RETURNING id`;
const REARM =
  "UPDATE app.approval_grants SET revoked_at = NULL, revoke_reason = NULL WHERE request_id = $1 RETURNING id";

const STEPS: Step[] = [{ step_no: 1, kind: "members", min_approvals: 1, approvers: [U.approver] }];

interface Approved {
  ws: string;
  post: string;
  request: string;
  policy: string;
  plan: Step[];
}

// A post of the Editor on so many channels, each target holding its approval.
async function approved(channels: number, beside?: Approved): Promise<Approved> {
  return t.admin(async (client) => {
    const ws = beside?.ws ?? (await freshWorkspace(client));
    const made: string[] = [];
    for (let n = 0; n < channels; n += 1) made.push(await plantChannel(client, ws));
    const planted = await plantPost(client, ws, { channels: made, state: "scheduled" });
    const { policy, plan } = beside ?? (await plantPolicy(client, ws, { steps: STEPS }));
    const request = await plantRequest(client, ws, { planted, policy, plan, state: "approved" });
    for (const variant of planted.variants) await plantGrant(client, ws, { request, variant });
    return { ws, post: planted.post, request, policy, plan };
  });
}

// Every event the workspace holds of a type, handed to the fan-out as the ledger job hands it.
async function fanOut(ws: string, type: string): Promise<number> {
  const events = await t.rows(
    "SELECT id, payload FROM app.outbox WHERE workspace_id = $1 AND type = $2 ORDER BY id",
    [ws, type],
  );
  for (const event of events) {
    const answer = await t.exec(LEDGER, FAN_OUT, [type, event.id, ws, event.payload], "worker");
    expect(answer.error).toBeUndefined();
  }
  return events.length;
}

const told = async (ws: string) => {
  const [counted] = await t.rows(
    `SELECT (SELECT count(*) FROM app.notifications WHERE workspace_id = $1 AND kind = 'approval_grant_revoked')::int AS notices,
      (SELECT count(*) FROM app.email_outbox WHERE workspace_id = $1 AND template = 'approval_grant_revoked')::int AS mails`,
    [ws],
  );
  return counted;
};

describe("one change that ends the approval of a post is told once, whatever number of channels it has", () => {
  it("a post on three channels gives one notice and one mail", async () => {
    const a = await approved(3);
    await t.rows(MOVE, [a.post]);
    expect(await fanOut(a.ws, "approval.grant_revoked")).toBe(3);
    expect(await told(a.ws)).toEqual({ notices: 1, mails: 1 });
  });

  it("two posts moved by one change give two", async () => {
    const first = await approved(2);
    const second = await approved(2, first);
    await t.rows(MOVE.replace("post_id = $1", "post_id = ANY ($1::uuid[])"), [[first.post, second.post]]);
    expect(await fanOut(first.ws, "approval.grant_revoked")).toBe(4);
    expect(await told(first.ws)).toEqual({ notices: 2, mails: 2 });
  });

  it("the same post losing its approval again later is told again", async () => {
    const a = await approved(2);
    await t.rows(MOVE, [a.post]);
    await t.rows(REARM, [a.request]);
    await t.rows(MOVE, [a.post]);
    expect(await fanOut(a.ws, "approval.grant_revoked")).toBe(4);
    expect(await told(a.ws)).toEqual({ notices: 2, mails: 2 });
  });
});

describe("the mail of a notice carries the ids its link needs, and no text of the post", () => {
  it("of an approval: the post and the request", async () => {
    const a = await approved(1);
    await t.rows(
      "INSERT INTO app.outbox (workspace_id, type, payload) VALUES ($1, 'approval.invalidated', $2::jsonb) RETURNING id",
      [a.ws, JSON.stringify({ request_id: a.request, reason: "policy_changed" })],
    );
    await fanOut(a.ws, "approval.invalidated");
    const mails = await t.rows("SELECT vars FROM app.email_outbox WHERE workspace_id = $1", [a.ws]);
    expect(mails.map((mail) => mail.vars)).toEqual([
      { level: "policy_changed", post_id: a.post, request_id: a.request },
    ]);
  });

  it("of a reminder: the post and the request", async () => {
    const a = await approved(1);
    await t.rows("UPDATE app.approval_requests SET state = 'open' WHERE id = $1 RETURNING id", [a.request]);
    await t.rows(
      `UPDATE app.post_variants SET schedule_state = 'needs_approval', due_at = now() + interval '1 hour'
       WHERE post_id = $1 RETURNING id`,
      [a.post],
    );
    await t.rows(
      "UPDATE app.approval_requests SET created_at = now() - interval '3 days' WHERE id = $1 RETURNING id",
      [a.request],
    );
    const answer = await t.exec(LEDGER, lookSql(500), [], "worker");
    const found = answer.rows.filter((row) => row.subject_id === a.request);
    expect(found.map((row) => row.vars)).toEqual([{ post_id: a.post, request_id: a.request }]);
  });
});
