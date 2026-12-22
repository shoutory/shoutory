import { describe, expect, it } from "vitest";
import { plantAgent } from "../support/agent-seed.js";
import { approvalDb, FACTS, IP, LEDGER, requestId } from "../support/approval-db.js";
import {
  freshWorkspace,
  makeAgentPost,
  markNeedsApproval,
  plantGrant,
  plantPolicy,
  plantPost,
  plantRequest,
  type Step,
  seat,
} from "../support/approval-seed.js";
import { plantUser } from "../support/custom-roles-seed.js";
import { jobAs, SQL, seatIn, subjectHmac } from "../support/erasure-seed.js";
import { asUser, OA, U } from "../support/members-seed.js";

const t = approvalDb();
const MEMBER_REMOVE = "SELECT app.member_remove($1, $2, $3, $4)";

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

type Posts = Record<"waiting" | "unapproved" | "agents" | "approved" | "others", string>;

// A marked editor with a waiting post, a post scheduled before the switch, a post of their agent, an approved post, and
// an unmarked person's waiting post beside them.
async function markedPerson() {
  return t.admin(async (client) => {
    const ws = await freshWorkspace(client);
    const person = (await plantUser(client, "leaver")).id;
    await client.query(
      "INSERT INTO app.organization_members (organization_id, user_id, org_role) VALUES ($1, $2, 'member')",
      [OA, person],
    );
    await client.query(
      `INSERT INTO app.workspace_members (workspace_id, user_id, role_id)
       VALUES ($1, $2, (SELECT id FROM app.roles WHERE workspace_id IS NULL AND key = 'editor'))`,
      [ws, person],
    );
    const made = await plantPolicy(client, ws);
    const { key } = await plantAgent(client, { ws, createdBy: person, policy: { mode: "bounded" } });
    const post = async (author: string, state: "needs_approval" | "scheduled", request?: string) => {
      const planted = await plantPost(client, ws, { author, state });
      if (author === key) await makeAgentPost(client, planted.post, key);
      if (request) {
        const id = await plantRequest(client, ws, { planted, ...made, state: request, requestedBy: author });
        if (request === "approved")
          await plantGrant(client, ws, { request: id, variant: planted.variants[0] as string });
      }
      return planted.post;
    };
    const posts: Posts = {
      waiting: await post(person, "needs_approval", "open"),
      unapproved: await post(person, "scheduled"),
      agents: await post(key, "needs_approval", "open"),
      approved: await post(person, "scheduled", "approved"),
      others: await post(U.editor, "needs_approval", "open"),
    };
    await markNeedsApproval(client, ws, person);
    return { ws, person, posts };
  });
}
type Leaving = Awaited<ReturnType<typeof markedPerson>>;

const endOf = async (post: string) => {
  const variant = (
    await t.rows("SELECT schedule_state FROM app.post_variants WHERE post_id = $1", [post])
  )[0];
  const open = await t.rows(
    "SELECT count(*)::int AS n FROM app.approval_requests WHERE post_id = $1 AND state = 'open'",
    [post],
  );
  return [variant?.schedule_state, open[0]?.n];
};

const WAYS: [string, (w: Leaving) => Promise<{ error: unknown }>][] = [
  ["is removed", (w) => t.exec(seat(U.owner, w.ws), MEMBER_REMOVE, [w.ws, w.person, requestId(), IP])],
  ["leaves", (w) => t.exec(seat(w.person, w.ws), MEMBER_REMOVE, [w.ws, w.person, requestId(), IP])],
  [
    "is removed from the organization",
    (w) =>
      t.exec(asUser(U.orgOwner), "SELECT app.organization_member_remove($1, $2, $3, $4)", [
        OA,
        w.person,
        requestId(),
        IP,
      ]),
  ],
  [
    "is erased",
    async (w) => {
      const scene = { org: OA, ws: w.ws };
      const asked = await t.exec(seatIn(scene, w.person), SQL.requestErasure, [
        "user",
        w.person,
        w.ws,
        requestId(),
        IP,
        subjectHmac(w.person),
      ]);
      expect(asked.error).toBeUndefined();
      return t.exec(jobAs("erasure"), SQL.applyErasure, [asked.rows[0]?.id, new Date()], "worker");
    },
  ],
];

describe("a marked person who", () => {
  it.each(WAYS)("%s leaves no post of theirs waiting or unapproved in the schedule", async (_way, go) => {
    const w = await markedPerson();
    expect((await go(w)).error).toBeUndefined();
    expect({
      waiting: await endOf(w.posts.waiting),
      unapproved: await endOf(w.posts.unapproved),
      agents: await endOf(w.posts.agents),
      approved: await endOf(w.posts.approved),
      others: await endOf(w.posts.others),
    }).toEqual({
      waiting: ["draft", 0],
      unapproved: ["draft", 0],
      agents: ["draft", 0],
      approved: ["scheduled", 0],
      others: ["needs_approval", 1],
    });
  });
});

describe("an unmarked person who is removed", () => {
  it("has their scheduled post published at its time", async () => {
    const w = await t.admin(async (client) => {
      const ws = await freshWorkspace(client);
      await plantPolicy(client, ws);
      const planted = await plantPost(client, ws, { state: "scheduled", dueInSeconds: -60 });
      return { ws, post: planted.post };
    });
    const removed = await t.exec(seat(U.owner, w.ws), MEMBER_REMOVE, [w.ws, U.editor, requestId(), IP]);
    expect(removed.error).toBeUndefined();
    await t.exec(LEDGER, "SELECT * FROM app.admit_due_targets(500, $1::jsonb)", [FACTS], "worker");
    const operations = await t.rows("SELECT kind FROM app.operations WHERE workspace_id = $1", [w.ws]);
    expect(operations).toEqual([{ kind: "publish" }]);
  });
});

const SWITCH = "SELECT app.member_needs_approval_set($1, $2, $3, $4, $5)";
const switchMember = (ws: string, user: string, on: boolean) =>
  t.exec(seat(U.owner, ws), SWITCH, [ws, user, on, requestId(), IP]);

describe("the switch and what is already decided or waiting", () => {
  it("ends an open request whose only decider is the person switched on, with one notice", async () => {
    const w = await t.admin(async (client) => {
      const ws = await freshWorkspace(client);
      const { policy, plan } = await plantPolicy(client, ws, { steps: ONE_APPROVER });
      const planted = await plantPost(client, ws, { author: U.approver });
      const request = await plantRequest(client, ws, { planted, policy, plan, requestedBy: U.approver });
      return { ws, request };
    });
    expect((await switchMember(w.ws, U.approver, true)).error).toBeUndefined();
    expect((await requestOf(w.request))?.state).toBe("no_eligible_approver");
    expect(await noticesOf(w.ws)).toEqual([w.request]);
  });

  it("revokes no grant when switched on and leaves an open request open when switched off", async () => {
    const w = await markedPerson();
    expect((await switchMember(w.ws, w.person, false)).error).toBeUndefined();
    expect(await endOf(w.posts.waiting)).toEqual(["needs_approval", 1]);
    expect((await switchMember(w.ws, w.person, true)).error).toBeUndefined();
    const revoked = await t.rows(
      "SELECT count(*)::int AS n FROM app.approval_grants WHERE workspace_id = $1 AND revoked_at IS NOT NULL",
      [w.ws],
    );
    expect([revoked[0]?.n, await endOf(w.posts.approved)]).toEqual([0, ["scheduled", 0]]);
  });
});

describe("a two-approval step after a decider is gone", () => {
  const TWO: Step[] = [{ step_no: 1, kind: "members", min_approvals: 2, approvers: [U.approver, U.admin] }];
  const remove = (ws: string) => t.exec(seat(U.owner, ws), MEMBER_REMOVE, [ws, U.approver, requestId(), IP]);
  const DECIDE = "SELECT * FROM app.decide_approval_step($1, $2, 'approve', NULL, $3::jsonb, $4, $5)";

  it("with one eligible person and nothing recorded ends with no eligible approver and one notice", async () => {
    const w = await waiting(TWO);
    expect((await remove(w.ws)).error).toBeUndefined();
    expect(await requestOf(w.request)).toMatchObject({ state: "no_eligible_approver" });
    expect(await noticesOf(w.ws)).toEqual([w.request]);
  });

  it("stays open when the recorded approval and the person left still reach the two", async () => {
    const w = await waiting(TWO);
    const facts = '{"approval-floor":{"margin_seconds":300,"lease_seconds":{"publish":60}}}';
    const first = await t.exec(seat(U.approver, w.ws), DECIDE, [w.ws, w.request, facts, requestId(), IP]);
    expect(first.error).toBeUndefined();
    expect((await remove(w.ws)).error).toBeUndefined();
    expect(await requestOf(w.request)).toMatchObject({ state: "open" });
    const last = await t.exec(seat(U.admin, w.ws), DECIDE, [w.ws, w.request, facts, requestId(), IP]);
    expect(last.rows[0]?.request_state).toBe("approved");
  });
});

describe("turning the approval policy off with a supervised agent and a budget request", () => {
  it("drafts the agent's waiting post, which is then not admitted, and keeps the budget request open", async () => {
    const w = await t.admin(async (client) => {
      const ws = await freshWorkspace(client);
      const made = await plantPolicy(client, ws);
      const { key } = await plantAgent(client, { ws, createdBy: U.editor, policy: { mode: "supervised" } });
      const post = async (kind: "publish" | "budget") => {
        const planted = await plantPost(client, ws, { dueInSeconds: -60 });
        if (kind === "publish") await makeAgentPost(client, planted.post, key);
        const request = await plantRequest(client, ws, { planted, ...made, kind, requestedBy: key });
        return { post: planted.post, variant: planted.variants[0] as string, request };
      };
      return { ws, agents: await post("publish"), budget: await post("budget") };
    });
    const off = await t.exec(
      seat(U.owner, w.ws),
      "SELECT * FROM app.deactivate_approval_policy($1, 1, true)",
      [w.ws],
    );
    expect(off.error).toBeUndefined();
    await t.exec(LEDGER, "SELECT * FROM app.admit_due_targets(500, $1::jsonb)", [FACTS], "worker");
    const variant = await t.rows("SELECT schedule_state FROM app.post_variants WHERE id = $1", [
      w.agents.variant,
    ]);
    const operations = await t.rows("SELECT 1 FROM app.operations WHERE variant_id = $1", [w.agents.variant]);
    expect([variant[0]?.schedule_state, operations.length]).toEqual(["draft", 0]);
    expect(await requestOf(w.agents.request)).toMatchObject({ state: "invalidated" });
    expect(await requestOf(w.budget.request)).toMatchObject({ state: "open" });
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
