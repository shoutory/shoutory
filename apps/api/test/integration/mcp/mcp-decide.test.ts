import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  argsFor,
  call,
  idemKey,
  keyFor,
  type McpWorld,
  rpc,
  startMcpWorld,
  UNKNOWN_ID,
} from "../../support/mcp-world.js";
import { bearer, plantPost, postsPath, send, variantOf } from "../../support/public-posts-world.js";

// What an agent's policy does on the two doors, REST and MCP, and the sixteenth tool. The key is made with the real
// definer, so its policy row is the one a new key gets; a test that needs another row changes it by SQL.
let w: McpWorld;
let writer: { id: string; key: string };
beforeAll(async () => {
  w = await startMcpWorld();
  writer = await keyFor(w, ["posts:read", "posts:schedule", "drafts:create", "channels:read"]);
}, 120_000);
afterAll(() => w.fx.close());

const policyOf = async (keyId: string) =>
  (
    await w.fx.admin((c) =>
      c.query(
        "SELECT id, mode, daily_post_cap FROM app.agent_policies WHERE api_key_id = $1 AND workspace_id = $2",
        [keyId, w.ws],
      ),
    )
  ).rows[0] as { id: string; mode: string; daily_post_cap: number } | undefined;
const draft = async (key: string) => {
  const made = await call(w, key, "create_draft", {
    ...argsFor("create_draft", w.ws, w.channel),
    text: `a draft of the daily cap ${crypto.randomUUID()}`,
    idempotency_key: idemKey("draft"),
  });
  return made.data?.post_id as string;
};
const unitsHeld = async (policy: string) =>
  (
    await w.fx.admin((c) =>
      c.query("SELECT count(*)::int AS n FROM app.posts WHERE budget_policy_id = $1", [policy]),
    )
  ).rows[0].n as number;

describe("the sixteenth tool", () => {
  it("is decide_approval, with a description that tells the agent to show the person the post and ask first", async () => {
    const answer = await rpc(w, "tools/list", {}, { auth: writer.key });
    const tools = ((await answer.json()) as { result?: { tools?: { name: string; description: string }[] } })
      .result?.tools;
    expect(tools).toHaveLength(16);
    const tool = tools?.find((entry) => entry.name === "decide_approval");
    expect(tool?.description).toMatch(/ask/i);
    expect(tool?.description).toMatch(/not for/i);
  });

  it("is refused to a key without approvals:decide", async () => {
    const answer = await call(w, writer.key, "decide_approval", {
      workspace_id: w.ws,
      idempotency_key: idemKey("decide"),
      request_id: UNKNOWN_ID,
      decision: "approve",
    });
    expect(answer.isError).toBe(true);
    expect(answer.error?.code).toBe("forbidden");
  });
});

describe("a key with no policy row", () => {
  it("is refused every write on both doors with agent_policy_required and still reads", async () => {
    const lone = await keyFor(w, ["posts:read", "posts:schedule", "drafts:create", "channels:read"]);
    const own = await policyOf(lone.id);
    expect(own).toBeDefined();
    await w.fx.admin((c) => c.query("DELETE FROM app.agent_policies WHERE api_key_id = $1", [lone.id]));
    const viaMcp = await call(w, lone.key, "create_draft", {
      ...argsFor("create_draft", w.ws, w.channel),
      idempotency_key: idemKey("lone"),
    });
    expect([viaMcp.isError, viaMcp.error?.code]).toEqual([true, "agent_policy_required"]);
    const viaRest = await send(w, "POST", postsPath(w.ws), {
      headers: { ...bearer(lone.key), "idempotency-key": idemKey("lone-rest") },
      body: { draft: { variants: [variantOf(w.channel, "a write without a policy row")] } },
    });
    expect(viaRest.status).toBe(403);
    expect(await viaRest.text()).toContain("agent_policy_required");
    const read = await call(w, lone.key, "list_posts", { workspace_id: w.ws });
    expect(read.isError).toBe(false);
  });
});

describe("the daily cap on the two doors", () => {
  it("is one counter: a schedule over MCP and a schedule over REST share the one unit of a cap of one", async () => {
    const own = await keyFor(w, ["posts:read", "posts:schedule", "drafts:create", "channels:read"]);
    const policy = (await policyOf(own.id)) as { id: string };
    await w.fx.admin((c) =>
      c.query("UPDATE app.agent_policies SET daily_post_cap = 1 WHERE id = $1", [policy.id]),
    );
    const [a, b] = [await draft(own.key), await draft(own.key)];
    const viaMcp = await call(w, own.key, "schedule_post", {
      ...argsFor("schedule_post", w.ws, w.channel),
      post_id: a,
      at: "2099-09-01T09:00:00",
    });
    expect(viaMcp.isError).toBe(false);
    const version = (
      await w.fx.admin((c) => c.query("SELECT current_version_id AS v FROM app.posts WHERE id = $1", [b]))
    ).rows[0].v as string;
    const viaRest = await send(w, "POST", postsPath(w.ws, `/${b}/schedule`), {
      headers: { ...bearer(own.key), "idempotency-key": idemKey("cap-rest"), "if-match": `"${version}"` },
      body: { local_due: "2099-09-01T09:00:00", due_tz: "UTC" },
    });
    expect(viaRest.status).toBe(200);
    expect(await unitsHeld(policy.id)).toBe(1);
    const requests = await w.fx.admin((c) =>
      c.query("SELECT post_id FROM app.approval_requests WHERE post_id = ANY($1) AND kind = 'budget'", [
        [a, b],
      ]),
    );
    expect(requests.rows).toEqual([{ post_id: b }]);
  });

  it("holds the post that goes over the cap for a person: status in_review with the reason over_budget", async () => {
    const own = await keyFor(w, ["posts:read", "posts:schedule", "drafts:create", "channels:read"]);
    const policy = (await policyOf(own.id)) as { id: string };
    await w.fx.admin((c) =>
      c.query("UPDATE app.agent_policies SET daily_post_cap = 1 WHERE id = $1", [policy.id]),
    );
    const [a, b] = [await draft(own.key), await draft(own.key)];
    for (const post of [a, b])
      await call(w, own.key, "schedule_post", {
        ...argsFor("schedule_post", w.ws, w.channel),
        post_id: post,
        at: "2099-09-02T09:00:00",
      });
    const status = await call(w, own.key, "get_post_status", { workspace_id: w.ws, post_id: b });
    const text = JSON.stringify(status.data);
    expect(text).toContain("in_review");
    expect(text).toContain("over_budget");
  });
});

// A post of the Editor that waits for the Owner's decision under an approval policy of the workspace.
async function waiting(): Promise<string> {
  const planted = await plantPost(w, "scheduled");
  return w.fx.admin(async (c) => {
    let policy = (
      await c.query("SELECT id FROM app.approval_policies WHERE workspace_id = $1 AND active", [w.ws])
    ).rows[0]?.id as string | undefined;
    if (policy === undefined) {
      policy = (
        await c.query(
          "INSERT INTO app.approval_policies (workspace_id, allow_owner_override) VALUES ($1, false) RETURNING id",
          [w.ws],
        )
      ).rows[0].id as string;
      const step = (
        await c.query(
          `INSERT INTO app.approval_policy_steps (workspace_id, policy_id, step_no, kind, min_approvals)
           VALUES ($1, $2, 1, 'members', 1) RETURNING id`,
          [w.ws, policy],
        )
      ).rows[0].id as string;
      await c.query(
        "INSERT INTO app.approval_step_approvers (workspace_id, step_id, user_id) VALUES ($1, $2, $3)",
        [w.ws, step, w.owner.id],
      );
    }
    await c.query("UPDATE app.post_variants SET schedule_state = 'needs_approval' WHERE id = $1", [
      planted.variant,
    ]);
    await c.query("UPDATE app.posts SET status = 'in_review' WHERE id = $1", [planted.post]);
    const print = (
      await c.query("SELECT app.approval_fingerprint_for($1, $2, 'publish', NULL) AS fp", [
        w.ws,
        planted.variant,
      ])
    ).rows[0].fp as string;
    return (
      await c.query(
        `INSERT INTO app.approval_requests (workspace_id, post_id, version_id, kind, policy_id, policy_version,
           step_plan, variant_fingerprints, requested_by)
         VALUES ($1, $2, $3, 'publish', $4, 1,
           jsonb_build_array(jsonb_build_object('step_no', 1, 'kind', 'members', 'min_approvals', 1,
             'approvers', jsonb_build_array($6::text))),
           jsonb_build_object($5::text, $7::text), $8) RETURNING id`,
        [w.ws, planted.post, planted.version, policy, planted.variant, w.owner.id, print, w.editor.id],
      )
    ).rows[0].id as string;
  });
}
const DECIDING = ["posts:read", "approvals:decide"] as const;

describe("an agent deciding an approval request", () => {
  it("makes one decision and one audit row when the same call is sent twice", async () => {
    const decider = await keyFor(w, [...DECIDING] as never);
    const request = await waiting();
    const args = {
      workspace_id: w.ws,
      idempotency_key: idemKey("decide-replay"),
      request_id: request,
      decision: "approve",
    };
    const first = await call(w, decider.key, "decide_approval", args);
    const second = await call(w, decider.key, "decide_approval", args);
    expect([first.isError, second.isError]).toEqual([false, false]);
    const rows = await w.fx.admin(async (c) => ({
      decisions: (
        await c.query("SELECT count(*)::int AS n FROM app.approval_decisions WHERE request_id = $1", [
          request,
        ])
      ).rows[0].n,
      audits: (
        await c.query(
          "SELECT count(*)::int AS n FROM app.audit_logs WHERE action = 'approval.decided' AND resource_id = $1",
          [request],
        )
      ).rows[0].n,
    }));
    expect(rows).toEqual({ decisions: 1, audits: 1 });
  });

  it("is accepted by the REST decide route for a key with approvals:decide and refused for one without", async () => {
    const [allowed, plain] = [
      await keyFor(w, [...DECIDING] as never),
      await keyFor(w, ["posts:read", "drafts:create"]),
    ];
    const decide = (key: string, request: string) =>
      send(w, "POST", `/api/v1/workspaces/${w.ws}/approval-requests/${request}/decide`, {
        headers: { ...bearer(key), "idempotency-key": idemKey("decide-rest") },
        body: { decision: "approve" },
      });
    const refused = await decide(plain.key, await waiting());
    expect(refused.status).toBe(403);
    const request = await waiting();
    const done = await decide(allowed.key, request);
    expect(done.status).toBe(200);
    const state = await w.fx.admin((c) =>
      c.query("SELECT state FROM app.approval_requests WHERE id = $1", [request]),
    );
    expect(state.rows).toEqual([{ state: "approved" }]);
  });
});
