import { describe, expect, it } from "vitest";
import { plantAgent } from "../support/agent-seed.js";
import { approvalDb, FACTS, IP, requestId } from "../support/approval-db.js";
import {
  freshWorkspace,
  makeAgentPost,
  markNeedsApproval,
  plantPolicy,
  plantPost,
  plantRequest,
  type Step,
  seat,
} from "../support/approval-seed.js";
import { keySeat } from "../support/key-seed.js";
import { U } from "../support/members-seed.js";

// An agent whose key holds approvals:decide may decide, as its holder's role allows; a person never decides their own
// post; an agent and its holder are one decider of a request. Every post here is written by the key.
const t = approvalDb();

const DECIDE = "SELECT * FROM app.decide_approval_step($1, $2, 'approve', NULL, $3::jsonb, $4, $5)";
const WITH_SCOPE = ["posts:schedule", "drafts:create", "approvals:decide"];
const members = (...approvers: string[]): Step[] => [
  { step_no: 1, kind: "members", min_approvals: 1, approvers },
];

interface Home {
  ws: string;
  key: string;
  request: string;
  post: string;
}
async function home(o: {
  holder?: string;
  scopes?: string[];
  steps?: Step[];
  revoked?: boolean;
  plain?: boolean;
}): Promise<Home> {
  return t.admin(async (client) => {
    const ws = await freshWorkspace(client);
    const holder = o.holder ?? U.approver;
    const { key } = await plantAgent(client, {
      ws,
      createdBy: holder,
      scopes: o.scopes ?? (o.plain ? ["posts:schedule"] : WITH_SCOPE),
      policy: o.plain ? null : { mode: "bounded" },
    });
    if (o.revoked) await client.query("UPDATE app.api_keys SET revoked_at = now() WHERE id = $1", [key]);
    const { policy, plan } = await plantPolicy(client, ws, {
      steps: o.steps ?? members(U.approver, U.admin),
    });
    const planted = await plantPost(client, ws, { author: key });
    await client.query("UPDATE app.posts SET author_kind = 'service', origin_principal = $2 WHERE id = $1", [
      planted.post,
      key,
    ]);
    const request = await plantRequest(client, ws, { planted, policy, plan, requestedBy: key });
    return { ws, key, request, post: planted.post };
  });
}
const byKey = (h: Home) => t.exec(keySeat(h.key, h.ws), DECIDE, [h.ws, h.request, FACTS, requestId(), IP]);
const byUser = (user: string, h: Home) =>
  t.exec(seat(user, h.ws), DECIDE, [h.ws, h.request, FACTS, requestId(), IP]);
const stateOf = async (h: Home) =>
  (await t.rows("SELECT state, current_step FROM app.approval_requests WHERE id = $1", [h.request]))[0];
const decisions = (h: Home) =>
  t.rows(
    "SELECT step_no, decider_kind, decider_id FROM app.approval_decisions WHERE request_id = $1 ORDER BY step_no, decider_kind",
    [h.request],
  );

describe("an agent deciding the post its own key wrote", () => {
  it("approves it when the key holds approvals:decide and its holder's role may decide, and records the agent and its key", async () => {
    const h = await home({});
    const answer = await byKey(h);
    expect(answer.error).toBeUndefined();
    expect(answer.rows[0]).toMatchObject({ outcome: "approved", request_state: "approved" });
    expect(await decisions(h)).toEqual([{ step_no: 1, decider_kind: "agent", decider_id: h.key }]);
    const audit = await t.rows(
      "SELECT actor_kind, actor_ref::text AS actor FROM app.audit_logs WHERE action = 'approval.decided' AND resource_id = $1",
      [h.request],
    );
    expect(audit).toEqual([{ actor_kind: "service", actor: h.key }]);
  });

  it("refuses a key without the scope and decides nothing", async () => {
    const h = await home({ scopes: ["posts:schedule"] });
    const answer = await byKey(h);
    expect(answer.error?.code).toBe("SH403");
    expect(await stateOf(h)).toMatchObject({ state: "open" });
  });

  it("refuses a key whose holder's role cannot decide, even with the scope", async () => {
    const h = await home({ holder: U.viewer, steps: members(U.approver) });
    const answer = await byKey(h);
    expect(answer.error?.code).toBe("SH403");
    expect(await stateOf(h)).toMatchObject({ state: "open" });
  });

  it("refuses a revoked key at call time", async () => {
    const h = await home({ revoked: true });
    expect((await byKey(h)).error?.code).toBe("42501");
    expect(await stateOf(h)).toMatchObject({ state: "open" });
  });

  it("refuses a key whose holder left the workspace after the key was made", async () => {
    const h = await home({});
    await t.rows("DELETE FROM app.workspace_members WHERE workspace_id = $1 AND user_id = $2", [
      h.ws,
      U.approver,
    ]);
    expect((await byKey(h)).error?.code).toMatch(/^(42501|SH403)$/);
    expect(await stateOf(h)).toMatchObject({ state: "open" });
  });

  it("refuses a key of another workspace", async () => {
    const h = await home({});
    const other = await home({});
    const answer = await t.exec(keySeat(other.key, other.ws), DECIDE, [
      h.ws,
      h.request,
      FACTS,
      requestId(),
      IP,
    ]);
    expect(answer.error?.code).toBe("42501");
    expect(await stateOf(h)).toMatchObject({ state: "open" });
  });
});

describe("an agent deciding a post its holder wrote", () => {
  it("approves it and records the decision and the audit row as the agent's", async () => {
    const h = await t.admin(async (client) => {
      const ws = await freshWorkspace(client);
      const { key } = await plantAgent(client, {
        ws,
        createdBy: U.approver,
        scopes: WITH_SCOPE,
        policy: { mode: "bounded" },
      });
      const { policy, plan } = await plantPolicy(client, ws, { steps: members(U.approver, U.admin) });
      const planted = await plantPost(client, ws, { author: U.approver });
      const request = await plantRequest(client, ws, { planted, policy, plan, requestedBy: U.approver });
      return { ws, key, request, post: planted.post };
    });
    const answer = await byKey(h);
    expect(answer.error).toBeUndefined();
    expect(answer.rows[0]).toMatchObject({ outcome: "approved", request_state: "approved" });
    expect(await decisions(h)).toEqual([{ step_no: 1, decider_kind: "agent", decider_id: h.key }]);
    const audit = await t.rows(
      "SELECT actor_kind, actor_ref::text AS actor FROM app.audit_logs WHERE action = 'approval.decided' AND resource_id = $1",
      [h.request],
    );
    expect(audit).toEqual([{ actor_kind: "service", actor: h.key }]);
  });
});

describe("a person deciding", () => {
  it("lets the holder decide the post their agent wrote, as a person", async () => {
    const h = await home({ plain: true });
    const answer = await byUser(U.approver, h);
    expect(answer.error).toBeUndefined();
    expect(await decisions(h)).toEqual([{ step_no: 1, decider_kind: "member", decider_id: U.approver }]);
  });

  it("refuses a marked person their own post", async () => {
    const h = await t.admin(async (client) => {
      const ws = await freshWorkspace(client);
      const { policy, plan } = await plantPolicy(client, ws, { steps: members(U.approver, U.admin) });
      const planted = await plantPost(client, ws, { author: U.approver });
      const request = await plantRequest(client, ws, { planted, policy, plan, requestedBy: U.approver });
      await markNeedsApproval(client, ws, U.approver);
      return { ws, key: "", request, post: planted.post };
    });
    const answer = await byUser(U.approver, h);
    expect(answer.error?.message).toBe("approval: self_approval_forbidden");
  });
});

describe("the person an agent's decision stood for", () => {
  it("is still the one named after the key is given to another", async () => {
    const h = await home({});
    expect((await byKey(h)).error).toBeUndefined();
    await t.rows("UPDATE app.api_keys SET created_by_actor_ref = $2 WHERE id = $1 RETURNING id", [
      h.key,
      U.admin,
    ]);
    const answer = await t.exec(seat(U.viewer, h.ws), "SELECT app.approval_request_view($1, $2) AS view", [
      h.ws,
      h.request,
    ]);
    const view = answer.rows[0]?.view as { decisions: { name: string | null }[] };
    expect(view.decisions.map((one) => one.name)).toEqual(["m06a-approver"]);
  });
});

describe("an agent and its holder are one decider", () => {
  const TWO_STEPS: Step[] = [
    { step_no: 1, kind: "members", min_approvals: 1, approvers: [U.approver] },
    { step_no: 2, kind: "members", min_approvals: 1, approvers: [U.approver, U.admin] },
  ];

  it("refuses the agent on step 2 after its holder decided step 1, and leaves step 2 open", async () => {
    const h = await home({ steps: TWO_STEPS });
    expect((await byUser(U.approver, h)).error).toBeUndefined();
    expect((await byKey(h)).error?.code).toBe("SH403");
    expect(await stateOf(h)).toMatchObject({ state: "open", current_step: 2 });
  });

  it("refuses the holder on step 2 after the agent decided step 1", async () => {
    const h = await home({ steps: TWO_STEPS });
    expect((await byKey(h)).error).toBeUndefined();
    expect((await byUser(U.approver, h)).error?.code).toBe("SH403");
    expect(await stateOf(h)).toMatchObject({ state: "open", current_step: 2 });
  });

  it("lets another approver finish step 2 after the agent decided step 1", async () => {
    const h = await home({ steps: TWO_STEPS });
    expect((await byKey(h)).error).toBeUndefined();
    expect((await byUser(U.admin, h)).error).toBeUndefined();
    expect(await stateOf(h)).toMatchObject({ state: "approved" });
  });

  it("counts the agent and its holder once toward a step that needs two approvals", async () => {
    const h = await home({
      steps: [{ step_no: 1, kind: "members", min_approvals: 2, approvers: [U.approver, U.admin] }],
    });
    expect((await byKey(h)).error).toBeUndefined();
    expect((await byUser(U.approver, h)).error?.code).toBe("SH403");
    expect(await stateOf(h)).toMatchObject({ state: "open" });
    expect((await byUser(U.admin, h)).error).toBeUndefined();
    expect(await stateOf(h)).toMatchObject({ state: "approved" });
  });
});

describe("an agent's decision counts for the person it was made for, after its key is given away", () => {
  const give = async (h: Home, to: string) => {
    const given = await t.exec(seat(U.owner, h.ws), "SELECT app.reassign_api_key($1, $2, $3, $4)", [
      h.key,
      to,
      requestId(),
      IP,
    ]);
    expect(given.error).toBeUndefined();
  };

  it("counts it once toward a step that needs two approvals, and the new holder as the second", async () => {
    const h = await home({
      steps: [{ step_no: 1, kind: "members", min_approvals: 2, approvers: [U.approver, U.admin] }],
    });
    expect((await byKey(h)).error).toBeUndefined();
    await give(h, U.admin);
    expect((await byUser(U.approver, h)).error?.code).toBe("SH403");
    expect(await stateOf(h)).toMatchObject({ state: "open" });
    expect((await byUser(U.admin, h)).error).toBeUndefined();
    expect(await stateOf(h)).toMatchObject({ state: "approved" });
  });

  it("refuses that person the next step", async () => {
    const h = await home({
      steps: [
        { step_no: 1, kind: "members", min_approvals: 1, approvers: [U.approver] },
        { step_no: 2, kind: "members", min_approvals: 1, approvers: [U.approver, U.admin] },
      ],
    });
    expect((await byKey(h)).error).toBeUndefined();
    await give(h, U.admin);
    expect((await byUser(U.approver, h)).error?.code).toBe("SH403");
    expect(await stateOf(h)).toMatchObject({ state: "open", current_step: 2 });
  });
});

interface Excluded {
  title: string;
  holder: "approver" | "admin";
  mode: "bounded" | "supervised";
  marked?: true;
  decider: "holder" | "agent" | "sibling agent" | "another person";
  may: boolean;
}
const EXCLUDED: Excluded[] = [
  {
    title: "a supervised agent's post",
    holder: "approver",
    mode: "supervised",
    decider: "holder",
    may: false,
  },
  {
    title: "a supervised agent's post",
    holder: "approver",
    mode: "supervised",
    decider: "agent",
    may: false,
  },
  {
    title: "a supervised agent's post",
    holder: "approver",
    mode: "supervised",
    decider: "sibling agent",
    may: false,
  },
  {
    title: "a supervised agent's post",
    holder: "approver",
    mode: "supervised",
    decider: "another person",
    may: true,
  },
  {
    title: "an exempt holder's supervised agent",
    holder: "admin",
    mode: "supervised",
    decider: "holder",
    may: true,
  },
  {
    title: "an exempt holder's supervised agent",
    holder: "admin",
    mode: "supervised",
    decider: "agent",
    may: false,
  },
  {
    title: "an exempt holder's supervised agent",
    holder: "admin",
    mode: "supervised",
    decider: "sibling agent",
    may: false,
  },
  {
    title: "the direct agent of a marked person",
    holder: "approver",
    mode: "bounded",
    marked: true,
    decider: "holder",
    may: false,
  },
  {
    title: "the direct agent of a marked person",
    holder: "approver",
    mode: "bounded",
    marked: true,
    decider: "agent",
    may: false,
  },
  {
    title: "the direct agent of an unmarked person",
    holder: "approver",
    mode: "bounded",
    decider: "agent",
    may: true,
  },
];

async function excluded(row: Excluded) {
  return t.admin(async (client) => {
    const ws = await freshWorkspace(client);
    const holder = U[row.holder];
    const agent = () =>
      plantAgent(client, { ws, createdBy: holder, scopes: WITH_SCOPE, policy: { mode: row.mode } });
    const { key } = await agent();
    const sibling = (await agent()).key;
    const { policy, plan } = await plantPolicy(client, ws, { steps: members(U.approver, U.admin) });
    const planted = await plantPost(client, ws, { author: key });
    await makeAgentPost(client, planted.post, key);
    const request = await plantRequest(client, ws, { planted, policy, plan, requestedBy: key });
    if (row.marked) await markNeedsApproval(client, ws, holder);
    return { home: { ws, key, request, post: planted.post }, sibling };
  });
}

describe("who may decide an agent's post", () => {
  it.each(EXCLUDED)("$title, decided by $decider: may is $may", async (row) => {
    const { home: h, sibling } = await excluded(row);
    const decider = {
      holder: () => byUser(U[row.holder], h),
      agent: () => byKey(h),
      "sibling agent": () => byKey({ ...h, key: sibling }),
      "another person": () => byUser(row.holder === "admin" ? U.approver : U.admin, h),
    }[row.decider];
    const answer = await decider();
    expect([answer.error === undefined, (await decisions(h)).length]).toEqual(
      row.may ? [true, 1] : [false, 0],
    );
  });
});

describe("a request an agent policy raised with no approval policy", () => {
  async function bare(holder: string): Promise<Home> {
    return t.admin(async (client) => {
      const ws = await freshWorkspace(client);
      const { key, policy } = await plantAgent(client, {
        ws,
        createdBy: holder,
        scopes: WITH_SCOPE,
        policy: { mode: "supervised" },
      });
      const planted = await plantPost(client, ws, { author: key });
      await client.query(
        "UPDATE app.posts SET author_kind = 'service', origin_principal = $2 WHERE id = $1",
        [planted.post, key],
      );
      const request = (
        await client.query(
          `INSERT INTO app.approval_requests (workspace_id, post_id, version_id, kind, policy_id, agent_policy_id,
             policy_version, step_plan, variant_fingerprints, requested_by)
           VALUES ($1, $2, $3, 'publish', NULL, $4, 1,
             '[{"step_no":1,"kind":"owner_or_admin","min_approvals":1}]'::jsonb, '{}'::jsonb, $5) RETURNING id`,
          [ws, planted.post, planted.version, policy, key],
        )
      ).rows[0].id as string;
      return { ws, key, request, post: planted.post };
    });
  }

  it.each([
    ["the owner", true, U.owner],
    ["an admin", true, U.admin],
    ["an editor", false, U.editor],
    ["an approver", false, U.approver],
  ])("is decided by %s: allowed=%s", async (_role, allowed, who) => {
    const h = await bare(U.owner);
    const answer = await byUser(who, h);
    if (allowed) expect(answer.error).toBeUndefined();
    else expect(answer.error?.code).toBe("SH403");
  });

  it("is not decided by the agent that wrote it, even when its holder is an Owner", async () => {
    const h = await bare(U.owner);
    expect((await byKey(h)).error?.code).toBe("SH403");
    expect(await decisions(h)).toEqual([]);
  });
});
