import type { Client } from "pg";
import { describe, expect, it } from "vitest";
import type { TenantCtx } from "../../src/context/with-tenant.js";
import { plantAgent, plantCounter } from "../support/agent-seed.js";
import { approvalDb, IP, requestId, SCHEDULE } from "../support/approval-db.js";
import {
  askerOf,
  freshWorkspace,
  makeAgentPost,
  markAsked,
  markNeedsApproval,
  type Planted,
  plantGrant,
  plantPolicy,
  plantPost,
  plantRequest,
  type Step,
  seat,
} from "../support/approval-seed.js";
import { plantHolder, plantHolderOf } from "../support/custom-roles-seed.js";
import { keySeat } from "../support/key-seed.js";
import { U } from "../support/members-seed.js";

// Taking the ask back: who may cancel it, what the cancel leaves behind in each state, and what turning the policy off
// does to each kind of waiting post.
const t = approvalDb();

const CANCEL = "SELECT app.post_approval_cancel($1, $2, $3, $4)";
const DEACTIVATE = "SELECT * FROM app.deactivate_approval_policy($1, 1, $2)";
const { admit } = t;

const ONE: Step[] = [{ step_no: 1, kind: "members", min_approvals: 1, approvers: [U.approver] }];

interface Home extends Planted {
  ws: string;
  request?: string;
  key?: string;
}
interface Options {
  author?: "editor" | "agent" | "supervised";
  asked?: false;
  request?: { state?: string; kind?: string } | false;
  state?: "draft" | "scheduled" | "needs_approval";
  dueInSeconds?: number;
}

async function agentOf(client: Client, ws: string, mode: "bounded" | "supervised") {
  return plantAgent(client, {
    ws,
    createdBy: U.editor,
    scopes: ["posts:schedule", "drafts:create"],
    policy: { mode, cap: 1 },
  });
}

async function writer(client: Client, ws: string, o: Options): Promise<string | undefined> {
  if (o.author !== "agent" && o.author !== "supervised") return undefined;
  return (await agentOf(client, ws, o.author === "agent" ? "bounded" : "supervised")).key;
}

async function plant(client: Client, ws: string, o: Options, key: string | undefined): Promise<Planted> {
  const planted = await plantPost(client, ws, {
    state: o.state ?? "needs_approval",
    ...(o.dueInSeconds === undefined ? {} : { dueInSeconds: o.dueInSeconds }),
    ...(key ? { author: key } : {}),
  });
  if (key) await makeAgentPost(client, planted.post, key);
  if (o.asked !== false) await markAsked(client, planted.post, key ?? U.editor);
  return planted;
}

// An asked post in the state given, planted with its request so that no definer under test makes the setup.
async function home(o: Options = {}): Promise<Home> {
  return t.admin(async (client) => {
    const ws = await freshWorkspace(client);
    const made = await plantPolicy(client, ws, { steps: ONE });
    const key = await writer(client, ws, o);
    const planted = await plant(client, ws, o, key);
    const extra = key ? { key } : {};
    if (o.request === false) return { ws, ...planted, ...extra };
    const by = key ?? U.editor;
    const request = await plantRequest(client, ws, { planted, ...made, requestedBy: by, ...o.request });
    return { ws, ...planted, request, ...extra };
  });
}

const cancel = (h: Home, ctx: TenantCtx) => t.exec(ctx, CANCEL, [h.ws, h.post, requestId(), IP]);
const asker = (post: string) => t.admin((client) => askerOf(client, post));
const requestsOf = (post: string) =>
  t.rows("SELECT kind, state FROM app.approval_requests WHERE post_id = $1 ORDER BY created_at, id", [post]);
const variantsOf = async (post: string) =>
  (await t.rows("SELECT schedule_state FROM app.post_variants WHERE post_id = $1 ORDER BY id", [post])).map(
    (row) => row.schedule_state,
  );
const operationsOf = async (post: string) =>
  (
    await t.rows(
      `SELECT count(*)::int AS n FROM app.operations o JOIN app.post_variants v ON v.id = o.variant_id
       WHERE v.post_id = $1`,
      [post],
    )
  )[0]?.n;
const cancelAudits = async (ws: string) =>
  (
    await t.rows(
      "SELECT count(*)::int AS n FROM app.audit_logs WHERE workspace_id = $1 AND action = 'approval.ask_cancelled'",
      [ws],
    )
  )[0]?.n;

interface Caller {
  who: string;
  ctx: (h: Home) => Promise<TenantCtx>;
  author?: "agent";
  marked?: true;
  may: boolean;
}
const member = (user: string) => async (h: Home) => seat(user, h.ws);
const CALLERS: Caller[] = [
  { who: "the asker", ctx: member(U.editor), may: true },
  { who: "an Admin", ctx: member(U.admin), may: true },
  { who: "an Owner", ctx: member(U.owner), may: true },
  { who: "the asker, now marked", ctx: member(U.editor), marked: true, may: false },
  {
    who: "another Editor",
    ctx: async (h) => seat((await t.admin((client) => plantHolder(client, h.ws, "editor"))).id, h.ws),
    may: false,
  },
  {
    who: "a custom role that may resolve publishing",
    ctx: async (h) => {
      const codes = ["posts.view", "posts.edit", "publish.resolve"];
      return seat((await t.admin((client) => plantHolderOf(client, h.ws, codes))).id, h.ws);
    },
    may: false,
  },
  {
    who: "an agent's own key",
    ctx: async (h) => keySeat(h.key as string, h.ws),
    author: "agent",
    may: false,
  },
  { who: "an agent's holder", ctx: member(U.editor), author: "agent", may: true },
  {
    who: "another key",
    ctx: async (h) => {
      const other = await t.admin((client) => agentOf(client, h.ws, "bounded"));
      return keySeat(other.key, h.ws);
    },
    may: false,
  },
];

describe("who may cancel the ask", () => {
  it.each(CALLERS)("$who: $may", async (row) => {
    const h = await home(row.author ? { author: row.author } : {});
    if (row.marked) await t.admin((client) => markNeedsApproval(client, h.ws, U.editor));
    const answer = await cancel(h, await row.ctx(h));
    expect([answer.error?.code, await asker(h.post), await cancelAudits(h.ws)]).toEqual(
      row.may ? [undefined, null, 1] : ["42501", row.author ? h.key : U.editor, 0],
    );
  });

  it("does not find a post of another workspace", async () => {
    const h = await home();
    const other = await home();
    const answer = await t.exec(seat(U.owner, other.ws), CANCEL, [other.ws, h.post, requestId(), IP]);
    expect([answer.error?.code, await asker(h.post), await variantsOf(h.post)]).toEqual([
      "42501",
      U.editor,
      ["needs_approval"],
    ]);
  });
});

async function approved(client: Client, h: Home) {
  await client.query("UPDATE app.approval_requests SET state = 'approved' WHERE id = $1", [h.request]);
  await plantGrant(client, h.ws, { request: h.request as string, variant: h.variants[0] as string });
  await client.query("UPDATE app.post_variants SET schedule_state = 'scheduled' WHERE post_id = $1", [
    h.post,
  ]);
}

interface State {
  title: string;
  options: Options;
  arrange?: (client: Client, h: Home) => Promise<unknown>;
}
const STATES: State[] = [
  { title: "an open request", options: {} },
  { title: "a request waiting for changes", options: { request: { state: "changes_requested" } } },
  { title: "a request with no eligible approver", options: { request: { state: "no_eligible_approver" } } },
  { title: "a draft with no request", options: { state: "draft", request: false } },
  {
    title: "a publish now",
    options: { dueInSeconds: -5 },
    arrange: (client, h) =>
      client.query("UPDATE app.post_variants SET publish_now = true WHERE post_id = $1", [h.post]),
  },
];

async function arranged(state: State): Promise<Home> {
  const h = await home(state.options);
  const { arrange } = state;
  if (arrange) await t.admin((client) => arrange(client, h));
  return h;
}

describe("what a cancel leaves behind", () => {
  it.each(STATES)("from $title: no ask, a draft, nothing published", async (state) => {
    const h = await arranged(state);
    expect((await cancel(h, seat(U.editor, h.ws))).error).toBeUndefined();
    await admit();
    const live = (await requestsOf(h.post)).filter((r) =>
      ["open", "changes_requested"].includes(r.state as string),
    );
    expect([await asker(h.post), await variantsOf(h.post), live, await operationsOf(h.post)]).toEqual([
      null,
      ["draft"],
      [],
      0,
    ]);
  });

  it("keeps an approved channel and drafts the waiting one when no one is left to approve", async () => {
    const h = await t.admin(async (client) => {
      const ws = await freshWorkspace(client);
      const made = await plantPolicy(client, ws, { steps: ONE });
      const channels = [];
      for (let at = 0; at < 2; at++) channels.push((await plantPost(client, ws)).channels[0] as string);
      const planted = await plantPost(client, ws, { channels });
      await markAsked(client, planted.post, U.editor);
      const request = await plantRequest(client, ws, { planted, ...made, state: "no_eligible_approver" });
      await plantGrant(client, ws, { request, variant: planted.variants[0] as string });
      await client.query("UPDATE app.post_variants SET schedule_state = 'scheduled' WHERE id = $1", [
        planted.variants[0],
      ]);
      return { ws, ...planted };
    });
    expect((await cancel(h, seat(U.editor, h.ws))).error).toBeUndefined();
    expect([await asker(h.post), (await variantsOf(h.post)).toSorted()]).toEqual([
      null,
      ["draft", "scheduled"],
    ]);
  });
});

describe("cancelling the ask of a published or approved post, or of one over its budget", () => {
  it("withdraws an open edit of a published post and leaves the post published", async () => {
    const h = await home({ state: "scheduled", request: false });
    await t.admin(async (client) => {
      await client.query(
        "UPDATE app.post_variants SET schedule_state = 'settled', published_at = now() WHERE post_id = $1",
        [h.post],
      );
      await client.query("UPDATE app.posts SET status = 'published' WHERE id = $1", [h.post]);
      const policy = (
        await client.query("SELECT id FROM app.approval_policies WHERE workspace_id = $1", [h.ws])
      ).rows[0].id as string;
      await plantRequest(client, h.ws, { planted: h, policy, plan: ONE, kind: "edit" });
    });
    expect((await cancel(h, seat(U.admin, h.ws))).error).toBeUndefined();
    expect([await asker(h.post), await requestsOf(h.post), await variantsOf(h.post)]).toEqual([
      null,
      [{ kind: "edit", state: "withdrawn" }],
      ["settled"],
    ]);
  });

  it("answers 409 for an approved post and keeps the ask", async () => {
    const h = await home();
    await t.admin((client) => approved(client, h));
    const answer = await cancel(h, seat(U.editor, h.ws));
    expect([answer.error?.code, await asker(h.post)]).toEqual(["SH409", U.editor]);
  });
});

// The post went out after its approval used the grant, and an edit of it was then rejected.
async function rejectedEdit(client: Client, h: Home) {
  await approved(client, h);
  await client.query("UPDATE app.approval_grants SET consumed_at = now() WHERE request_id = $1", [h.request]);
  await client.query(
    "UPDATE app.post_variants SET schedule_state = 'settled', published_at = now() WHERE post_id = $1",
    [h.post],
  );
  await client.query("UPDATE app.posts SET status = 'published' WHERE id = $1", [h.post]);
  const policy = (await client.query("SELECT id FROM app.approval_policies WHERE workspace_id = $1", [h.ws]))
    .rows[0].id as string;
  const edit = await plantRequest(client, h.ws, { planted: h, policy, plan: ONE, kind: "edit" });
  await client.query(
    "UPDATE app.approval_requests SET state = 'changes_requested', closed_reason = 'rejected' WHERE id = $1",
    [edit],
  );
}

describe("cancelling after a rejected edit of a published post", () => {
  it("answers 409 and keeps the ask and the requests", async () => {
    const h = await home();
    await t.admin((client) => rejectedEdit(client, h));
    const before = await requestsOf(h.post);
    const answer = await cancel(h, seat(U.editor, h.ws));
    expect([answer.error?.code, await asker(h.post), await cancelAudits(h.ws)]).toEqual([
      "SH409",
      U.editor,
      0,
    ]);
    expect(await requestsOf(h.post)).toEqual(before);
  });
});

describe("after a cancel", () => {
  it("answers 409 not_asked to a second cancel and writes no second audit row", async () => {
    const h = await home();
    expect((await cancel(h, seat(U.editor, h.ws))).error).toBeUndefined();
    const second = await cancel(h, seat(U.editor, h.ws));
    expect([second.error?.code, second.error?.message, await cancelAudits(h.ws)]).toEqual([
      "SH409",
      "approval: not_asked",
      1,
    ]);
    expect(await variantsOf(h.post)).toEqual(["draft"]);
  });

  it.each([
    { marked: false, outcome: "scheduled" },
    { marked: true, outcome: "needs_approval" },
  ])("then scheduling with a marked writer $marked answers $outcome", async ({ marked, outcome }) => {
    const h = await home();
    expect((await cancel(h, seat(U.admin, h.ws))).error).toBeUndefined();
    if (marked) await t.admin((client) => markNeedsApproval(client, h.ws, U.editor));
    const answer = await t.exec(seat(U.editor, h.ws), SCHEDULE, [h.ws, h.post, null, h.version]);
    expect(answer.rows[0]).toMatchObject({ outcome });
  });

  it("leaves the budget request of an agent over its cap, which can still be decided", async () => {
    const h = await home({ author: "agent", request: { kind: "budget" } });
    expect((await cancel(h, seat(U.editor, h.ws))).error).toBeUndefined();
    expect(await requestsOf(h.post)).toEqual([{ kind: "budget", state: "open" }]);
    const done = await t.exec(
      seat(U.owner, h.ws),
      "SELECT * FROM app.decide_budget_request($1, $2, 'approve', $3, $4)",
      [h.ws, h.request, requestId(), IP],
    );
    expect([done.error, done.rows[0]?.outcome]).toEqual([undefined, "approved"]);
  });
});

// A queue slot and a unit of the agent's day held by the post, which a return to draft gives back.
async function holding(client: Client, h: Home): Promise<void> {
  const queue = (
    await client.query(
      "INSERT INTO app.queues (workspace_id, name, tz) VALUES ($1, 'q', 'UTC') RETURNING id",
      [h.ws],
    )
  ).rows[0].id as string;
  await client.query(
    `INSERT INTO app.queue_slot_claims (workspace_id, queue_id, slot_at, post_id)
     SELECT $1, $2, due_at, post_id FROM app.post_variants WHERE post_id = $3`,
    [h.ws, queue, h.post],
  );
  await client.query("UPDATE app.posts SET queue_id = $2 WHERE id = $1", [h.post, queue]);
  const policy = (
    await client.query("SELECT id FROM app.agent_policies WHERE workspace_id = $1 AND api_key_id = $2", [
      h.ws,
      h.key,
    ])
  ).rows[0]?.id as string | undefined;
  if (!policy) return;
  await plantCounter(client, h.ws, policy, "2099-08-01", 1);
  await client.query(
    "INSERT INTO app.agent_post_units (workspace_id, post_id, policy_id, day) VALUES ($1, $2, $3, '2099-08-01')",
    [h.ws, h.post, policy],
  );
}

interface Off {
  title: string;
  options: Options;
  marked?: true;
  approve?: true;
  // The posts that will publish at their time, and those that go back to draft.
  counts: [number, number];
  ends: string;
}
const OFF: Off[] = [
  { title: "an asked waiting post", options: {}, counts: [0, 1], ends: "draft" },
  { title: "an asked waiting agent post", options: { author: "agent" }, counts: [0, 1], ends: "draft" },
  {
    title: "a supervised agent's post",
    options: { author: "supervised", asked: false },
    counts: [0, 1],
    ends: "draft",
  },
  {
    title: "a marked member's post",
    options: { asked: false },
    marked: true,
    counts: [1, 0],
    ends: "scheduled",
  },
  {
    title: "a post waiting on its budget",
    options: { author: "agent", asked: false, request: { kind: "budget" } },
    counts: [0, 0],
    ends: "needs_approval",
  },
  {
    title: "an asked post waiting on its budget",
    options: { author: "agent", request: { kind: "budget" } },
    counts: [0, 1],
    ends: "draft",
  },
  { title: "an asked approved post", options: {}, approve: true, counts: [0, 0], ends: "scheduled" },
  { title: "an asked draft", options: { state: "draft", request: false }, counts: [0, 0], ends: "draft" },
];

async function offHome(row: Off): Promise<Home> {
  const h = await home(row.options);
  await t.admin(async (client) => {
    if (row.marked) await markNeedsApproval(client, h.ws, U.editor);
    if (row.approve) await approved(client, h);
    if (row.options.state !== "draft" && !row.approve) await holding(client, h);
  });
  return h;
}

const heldBy = async (post: string) =>
  (
    await t.rows(
      `SELECT EXISTS (SELECT 1 FROM app.agent_post_units u WHERE u.post_id = p.id) AS unit,
         (SELECT count(*)::int FROM app.queue_slot_claims c WHERE c.post_id = p.id) AS claims
       FROM app.posts p WHERE p.id = $1`,
      [post],
    )
  )[0];

describe("turning the approval policy off", () => {
  it.each(OFF)("$title counts $counts and ends $ends", async (row) => {
    const h = await offHome(row);
    const off = (confirm: boolean) => t.exec(seat(U.owner, h.ws), DEACTIVATE, [h.ws, confirm]);
    for (const confirm of [false, true]) {
      const answer = await off(confirm);
      expect([answer.error, answer.rows[0]?.waiting, answer.rows[0]?.drafted]).toEqual([
        undefined,
        ...row.counts,
      ]);
    }
    expect([await variantsOf(h.post), await asker(h.post)]).toEqual([[row.ends], null]);
    if (row.ends === "draft") expect(await heldBy(h.post)).toEqual({ unit: false, claims: 0 });
    const budget = (await requestsOf(h.post)).find((r) => r.kind === "budget");
    if (budget) expect(budget.state === "open").toBe(row.ends !== "draft");
  });

  it("publishes an asked post approved before the turn-off when its time comes", async () => {
    const h = await offHome(OFF.find((row) => row.approve) as Off);
    expect((await t.exec(seat(U.owner, h.ws), DEACTIVATE, [h.ws, true])).error).toBeUndefined();
    await t.admin((client) =>
      client.query("UPDATE app.post_variants SET due_at = now() - interval '1 second' WHERE post_id = $1", [
        h.post,
      ]),
    );
    await admit();
    expect(await operationsOf(h.post)).toBe(1);
  });
});
