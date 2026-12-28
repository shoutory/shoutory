import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  argsFor,
  call,
  idemKey,
  keyFor,
  type McpWorld,
  rpc,
  startMcpWorld,
  tokenFor,
  UNKNOWN_ID,
  waitingRequest,
} from "../../support/mcp-world.js";
import { bearer, postsPath, send, variantOf } from "../../support/public-posts-world.js";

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
      c.query("SELECT count(*)::int AS n FROM app.agent_post_units WHERE policy_id = $1", [policy]),
    )
  ).rows[0].n as number;

describe("the approval tool", () => {
  it("is decide_approval, with a description that tells the agent to show the person the post and ask first", async () => {
    const answer = await rpc(w, "tools/list", {}, { auth: writer.key });
    const tools = ((await answer.json()) as { result?: { tools?: { name: string; description: string }[] } })
      .result?.tools;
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

const ownKey = () => keyFor(w, ["posts:read", "posts:schedule", "drafts:create", "channels:read"]);
const rowsFor = (answer: { data?: unknown }) =>
  answer.data as {
    hold_reason?: string;
    approval_request?: { id: string; kind: string };
    posts?: { id: string; approval_request?: { id: string; kind: string } }[];
  };

describe("what an agent is told about the request that holds a post", () => {
  it("says over_budget on the write that goes over the cap, names the request in both reads, and replays", async () => {
    const own = await ownKey();
    const policy = (await policyOf(own.id)) as { id: string };
    await w.fx.admin((c) =>
      c.query("UPDATE app.agent_policies SET daily_post_cap = 1 WHERE id = $1", [policy.id]),
    );
    const [a, b] = [await draft(own.key), await draft(own.key)];
    const schedule = (post: string) => ({
      ...argsFor("schedule_post", w.ws, w.channel),
      post_id: post,
      at: "2099-09-03T09:00:00",
    });
    const [under, over] = [schedule(a), schedule(b)];
    const first = await call(w, own.key, "schedule_post", under);
    const held = await call(w, own.key, "schedule_post", over);
    const again = await call(w, own.key, "schedule_post", over);
    expect(rowsFor(first).hold_reason).toBeUndefined();
    expect(rowsFor(held).hold_reason).toBe("over_budget");
    expect(again.data).toEqual(held.data);
    const open = (
      await w.fx.admin((c) =>
        c.query("SELECT id FROM app.approval_requests WHERE post_id = $1 AND state = 'open'", [b]),
      )
    ).rows[0].id as string;
    const status = await call(w, own.key, "get_post_status", { workspace_id: w.ws, post_id: b });
    expect(rowsFor(status).approval_request).toMatchObject({ id: open, kind: "budget" });
    const listed = await call(w, own.key, "list_posts", { workspace_id: w.ws, limit: 50 });
    const entry = (post: string) => rowsFor(listed).posts?.find((one) => one.id === post);
    expect(entry(b)?.approval_request).toMatchObject({ id: open, kind: "budget" });
    expect(entry(a)?.approval_request).toBeUndefined();
  });

  it("gives the id that decide_approval takes", async () => {
    const decider = await keyFor(w, [...DECIDING] as never);
    const request = await waiting();
    const post = (
      await w.fx.admin((c) => c.query("SELECT post_id FROM app.approval_requests WHERE id = $1", [request]))
    ).rows[0].post_id as string;
    const status = await call(w, decider.key, "get_post_status", { workspace_id: w.ws, post_id: post });
    const named = rowsFor(status).approval_request;
    expect(named).toMatchObject({ id: request, kind: "publish" });
    const decided = await call(w, decider.key, "decide_approval", {
      workspace_id: w.ws,
      idempotency_key: idemKey("decide-named"),
      request_id: named?.id,
      decision: "approve",
    });
    expect(decided.isError).toBe(false);
  });
});

// Every way a decision must not happen. Each row answers the key that tries, the request and the workspace named.
type Refused = () => Promise<{ key: string; request: string; workspace: string }>;
const decisionsOf = async (request: string) =>
  (
    await w.fx.admin((c) =>
      c.query("SELECT count(*)::int AS n FROM app.approval_decisions WHERE request_id = $1", [request]),
    )
  ).rows[0].n as number;
const NOT_DECIDED: [string, Refused][] = [
  [
    "a request of another workspace",
    async () => ({
      key: (await keyFor(w, [...DECIDING] as never, { workspaces: [w.wsA, w.wsB] })).key,
      request: await waiting(),
      workspace: w.wsB,
    }),
  ],
  [
    "a request that is already decided",
    async () => {
      const { key } = await keyFor(w, [...DECIDING] as never);
      const request = await waiting();
      await call(w, key, "decide_approval", {
        workspace_id: w.ws,
        idempotency_key: idemKey("decide-first"),
        request_id: request,
        decision: "approve",
      });
      return { key, request, workspace: w.ws };
    },
  ],
  [
    "a connected app whose grant was revoked",
    async () => {
      const key = await tokenFor(w, w.owner, [w.ws], [...DECIDING] as never);
      const grant = (
        await w.fx.admin((c) => c.query("SELECT id FROM app.oauth_workspace_grants ORDER BY id DESC LIMIT 1"))
      ).rows[0].id as string;
      const revoked = await send(w, "DELETE", `/api/me/connected-apps/grants/${grant}`, {
        headers: { cookie: w.owner.cookie },
      });
      expect(revoked.status).toBe(200);
      return { key, request: await waiting(), workspace: w.ws };
    },
  ],
  [
    "a holder who has been demoted to a viewer",
    async () => {
      const { key } = await keyFor(w, [...DECIDING] as never, { creator: w.admin });
      const request = await waiting();
      await w.fx.admin((c) =>
        c.query(
          `UPDATE app.workspace_members SET role_id =
             (SELECT id FROM app.roles WHERE key = 'viewer' AND workspace_id IS NULL)
           WHERE workspace_id = $1 AND user_id = $2`,
          [w.ws, w.admin.id],
        ),
      );
      return { key, request, workspace: w.ws };
    },
  ],
];

describe("a decision that must not happen", () => {
  it.each(NOT_DECIDED)("is refused and stores nothing: %s", async (_what, arrange) => {
    const { key, request, workspace } = await arrange();
    const before = await decisionsOf(request);
    const answer = await call(w, key, "decide_approval", {
      workspace_id: workspace,
      idempotency_key: idemKey("decide-refused"),
      request_id: request,
      decision: "approve",
    });
    expect(answer.status >= 400 || answer.isError).toBe(true);
    expect(await decisionsOf(request)).toBe(before);
  });
});

const waiting = () => waitingRequest(w);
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
