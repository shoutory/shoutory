import { randomUUID } from "node:crypto";
import type { Client } from "pg";
import { describe, expect, it } from "vitest";
import { plantAgent } from "../support/agent-seed.js";
import { approvalDb, FACTS, IP, requestId } from "../support/approval-db.js";
import {
  freshWorkspace,
  makeAgentPost,
  type Planted,
  plantPolicy,
  plantPost,
  plantRequest,
  seat,
} from "../support/approval-seed.js";
import { asUser, U } from "../support/members-seed.js";
import {
  PORTAL_DECIDE,
  plantContact,
  plantGrant,
  plantPortalPolicy,
  portalCtx,
  portalDecideParams,
  portalExec,
} from "../support/portal-seed.js";

// An approval that is taken back after the agent's key has ended does not put the agent's request up again.
const t = approvalDb();

type Decider = "member" | "contact";

async function approvers(client: Client, ws: string, planted: Planted, by: Decider) {
  if (by === "member") return { ...(await plantPolicy(client, ws)), grant: "" };
  const contact = await plantContact(client, ws);
  const made = await plantPortalPolicy(client, ws, [contact]);
  const items = [{ post: planted.post, version: planted.version }];
  const { grant } = await plantGrant(client, ws, contact, { items });
  return { ...made, grant };
}

// A queue slot the post waits in, written past the foreign keys: the queue itself plays no part here.
async function claimSlot(client: Client, ws: string, post: string) {
  await client.query("BEGIN");
  await client.query("SET LOCAL session_replication_role = replica");
  await client.query(
    `UPDATE app.posts SET queue_id = $3,
       queue_slot_at = (SELECT v.due_at FROM app.post_variants AS v WHERE v.post_id = $2)
     WHERE workspace_id = $1 AND id = $2`,
    [ws, post, randomUUID()],
  );
  await client.query(
    `INSERT INTO app.queue_slot_claims (workspace_id, queue_id, slot_at, post_id)
     SELECT workspace_id, queue_id, queue_slot_at, id FROM app.posts WHERE workspace_id = $1 AND id = $2`,
    [ws, post],
  );
  await client.query("COMMIT");
}

// An agent's post that waits for one approval, by a member or by a client's contact.
const waiting = (by: Decider) =>
  t.admin(async (client) => {
    const ws = await freshWorkspace(client);
    const { key, policy: agent } = await plantAgent(client, { ws, createdBy: U.editor });
    const planted = await plantPost(client, ws, { author: key });
    await makeAgentPost(client, planted.post, key);
    const { policy, plan, grant } = await approvers(client, ws, planted, by);
    const request = await plantRequest(client, ws, { planted, policy, plan, requestedBy: key });
    await client.query("UPDATE app.approval_requests SET agent_policy_id = $2 WHERE id = $1", [
      request,
      agent,
    ]);
    await claimSlot(client, ws, planted.post);
    return { ws, key, post: planted.post, request, grant };
  });

type Waiting = Awaited<ReturnType<typeof waiting>>;

const DECIDERS = {
  member: {
    approve: (w: Waiting) =>
      t.exec(
        seat(U.approver, w.ws),
        "SELECT * FROM app.decide_approval_step($1, $2, $3, $4, $5::jsonb, $6, $7)",
        [w.ws, w.request, "approve", null, FACTS, requestId(), IP],
      ),
    undo: (w: Waiting) =>
      t.exec(seat(U.approver, w.ws), "SELECT app.undo_approval_decision($1, $2, $3, $4)", [
        w.ws,
        w.request,
        requestId(),
        IP,
      ]),
  },
  contact: {
    approve: (w: Waiting) =>
      portalExec(
        t.pool("app"),
        portalCtx(w.ws, w.grant),
        "review",
        PORTAL_DECIDE,
        portalDecideParams(w.ws, w.request, FACTS, requestId(), IP),
      ),
    undo: (w: Waiting) =>
      portalExec(
        t.pool("app"),
        portalCtx(w.ws, w.grant),
        "review",
        "SELECT app.portal_undo($1, $2, $3, $4)",
        [w.ws, w.request, requestId(), IP],
      ),
  },
};

async function standing(w: Waiting) {
  const [found] = await t.rows(
    `SELECT r.state, r.closed_reason AS why, p.status, v.schedule_state AS channel, v.due_at IS NOT NULL AS due,
        (SELECT count(*)::int FROM app.queue_slot_claims AS c WHERE c.post_id = p.id) AS slots,
        (SELECT count(*)::int FROM app.approval_grants AS g
           WHERE g.request_id = r.id AND g.revoked_at IS NULL) AS grants
      FROM app.approval_requests AS r JOIN app.posts AS p ON p.id = r.post_id
      JOIN app.post_variants AS v ON v.post_id = p.id WHERE r.id = $1`,
    [w.request],
  );
  return found;
}

const sentOf = (w: Waiting) =>
  t.rows(
    `SELECT o.id FROM app.operations AS o JOIN app.post_variants AS v ON v.id = o.variant_id
      WHERE v.post_id = $1`,
    [w.post],
  );

async function approvedAndUndone(by: Decider, ended: boolean) {
  const w = await waiting(by);
  expect((await DECIDERS[by].approve(w)).error?.message).toBeUndefined();
  expect(await standing(w)).toMatchObject({ state: "approved", channel: "scheduled", grants: 1 });
  if (ended) {
    const args = [w.key, requestId(), IP];
    const gone = await t.exec(asUser(U.owner), "SELECT app.revoke_api_key($1, $2, $3)", args);
    expect(gone.error?.message).toBeUndefined();
  }
  const undone = await DECIDERS[by].undo(w);
  expect(undone.error?.message).toBeUndefined();
  return { ...w, answer: undone.rows };
}

describe("a client's contact who takes an approval back", () => {
  it.each([
    ["ended", true, "withdrawn"],
    ["live", false, "open"],
  ])("is told the state the request has, for an agent whose key is %s", async (_key, ended, state) => {
    expect((await approvedAndUndone("contact", ended)).answer).toEqual([{ portal_undo: state }]);
  });
});

describe.each(["member", "contact"] as const)("an approval taken back by a %s", (by) => {
  it("closes the request of an agent whose key has ended and leaves its channel a draft", async () => {
    const w = await approvedAndUndone(by, true);
    expect(await standing(w)).toEqual({
      state: "withdrawn",
      why: "agent_revoked",
      status: "draft",
      channel: "draft",
      due: false,
      slots: 0,
      grants: 0,
    });
    await t.admit();
    expect(await sentOf(w)).toEqual([]);
  });

  it("puts the request of an agent with a live key up again", async () => {
    const w = await approvedAndUndone(by, false);
    expect(await standing(w)).toEqual({
      state: "open",
      why: null,
      status: "in_review",
      channel: "needs_approval",
      due: true,
      slots: 1,
      grants: 0,
    });
  });
});
