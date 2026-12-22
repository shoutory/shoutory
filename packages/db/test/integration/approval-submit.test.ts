import type { Client } from "pg";
import { describe, expect, it } from "vitest";
import { plantAgent } from "../support/agent-seed.js";
import { approvalDb } from "../support/approval-db.js";
import {
  freshWorkspace,
  makeAgentPost,
  markNeedsApproval,
  plantChannel,
  plantPolicy,
  plantPost,
  plantRequest,
  plantVersion,
  seat,
} from "../support/approval-seed.js";
import { U } from "../support/members-seed.js";

const t = approvalDb();

// Scheduling is the submit: the definer answers the targets, whether they were scheduled or wait for approval, and the
// request that holds them.
const SCHEDULE = `SELECT * FROM app.post_schedule($1, $2, $3::uuid[], '2099-07-01 10:00', 'UTC',
  '2099-07-01T10:00:00Z', false, $4, NULL)`;

interface Home {
  ws: string;
  post: string;
  version: string;
  variants: string[];
}
async function home(o: { covered?: boolean; channels?: number; approvers?: string[] } = {}): Promise<Home> {
  return t.admin(async (client) => {
    const ws = await freshWorkspace(client);
    if (o.covered !== false) {
      await plantPolicy(client, ws, {
        steps: [{ step_no: 1, kind: "members", min_approvals: 1, approvers: o.approvers ?? [U.approver] }],
      });
      await markNeedsApproval(client, ws, U.editor);
    }
    const channels = [];
    for (let at = 0; at < (o.channels ?? 1); at++) channels.push(await plantChannel(client, ws));
    const planted = await plantPost(client, ws, { state: "draft", channels });
    return { ws, post: planted.post, version: planted.version, variants: planted.variants };
  });
}
const schedule = (h: Home, variants: string[] | null = null, version = h.version) =>
  t.exec(seat(U.editor, h.ws), SCHEDULE, [h.ws, h.post, variants, version]);
const requestsOf = (post: string) =>
  t.rows(
    "SELECT state, closed_reason, cycle, kind, version_id, variant_fingerprints, step_plan, policy_version FROM app.approval_requests WHERE post_id = $1 ORDER BY created_at, id",
    [post],
  );
const stateOf = async (post: string) =>
  (await t.rows("SELECT status FROM app.posts WHERE id = $1", [post]))[0]?.status;
const variantStates = async (post: string) =>
  (await t.rows("SELECT schedule_state FROM app.post_variants WHERE post_id = $1 ORDER BY id", [post])).map(
    (row) => row.schedule_state,
  );

type Writer = "editor" | "owner" | "admin";
interface Written {
  title: string;
  author?: Writer;
  versionBy?: Writer | "approver" | "agent";
  agent?: { holder: "editor" | "admin"; mode: "bounded" | "supervised" };
  marked?: ("editor" | "owner" | "admin" | "approver")[];
  policy?: false;
  origins?: string[];
  postOrigin?: "rss";
  waits: boolean;
}
const WRITERS: Written[] = [
  { title: "an unmarked member's post", waits: false },
  { title: "a marked member's post", marked: ["editor"], waits: true },
  // A feed's draft is its creator's post, so it follows their switch.
  { title: "a marked member's RSS post", marked: ["editor"], postOrigin: "rss", waits: true },
  { title: "an unmarked member's RSS post", postOrigin: "rss", waits: false },
  { title: "a marked member's post with no policy", marked: ["editor"], policy: false, waits: false },
  { title: "a marked Owner's post", author: "owner", marked: ["owner"], waits: false },
  { title: "a marked Admin's post", author: "admin", marked: ["admin"], waits: false },
  { title: "a version a marked person saved", versionBy: "approver", marked: ["approver"], waits: true },
  {
    title: "a marked author's post saved by an unmarked person",
    versionBy: "approver",
    marked: ["editor"],
    waits: true,
  },
  {
    title: "a direct agent of an unmarked person",
    agent: { holder: "editor", mode: "bounded" },
    waits: false,
  },
  {
    title: "a direct agent of a marked person",
    agent: { holder: "editor", mode: "bounded" },
    marked: ["editor"],
    waits: true,
  },
  {
    title: "a direct agent of a marked Admin",
    agent: { holder: "admin", mode: "bounded" },
    marked: ["admin"],
    waits: false,
  },
  { title: "a supervised agent", agent: { holder: "editor", mode: "supervised" }, waits: true },
  {
    title: "a supervised agent's version of a person's draft with no policy",
    agent: { holder: "editor", mode: "supervised" },
    versionBy: "agent",
    author: "editor",
    policy: false,
    waits: true,
  },
  {
    title: "a marked person's direct agent from an origin the policy leaves out",
    agent: { holder: "editor", mode: "bounded" },
    marked: ["editor"],
    origins: ["ui"],
    waits: false,
  },
  {
    title: "a supervised agent from an origin the policy leaves out",
    agent: { holder: "editor", mode: "supervised" },
    origins: ["ui"],
    waits: true,
  },
];

async function policyFor(client: Client, ws: string, row: Written): Promise<void> {
  if (row.policy === false) return;
  const { policy } = await plantPolicy(client, ws);
  if (!row.origins) return;
  await client.query("UPDATE app.approval_policies SET covered_origins = $2 WHERE id = $1", [
    policy,
    row.origins,
  ]);
}

async function keyFor(client: Client, ws: string, row: Written): Promise<string | undefined> {
  if (!row.agent) return undefined;
  const { holder, mode } = row.agent;
  return (await plantAgent(client, { ws, createdBy: U[holder], policy: { mode } })).key;
}

// A row that names an author keeps the person as the author; otherwise an agent row is the agent's post.
function writersOf(row: Written, key: string | undefined) {
  const author = U[row.author ?? "editor"];
  const agentWrote = key !== undefined && row.author === undefined;
  let editedBy = agentWrote ? key : author;
  if (row.versionBy) editedBy = row.versionBy === "agent" ? (key as string) : U[row.versionBy];
  return { author, editedBy, agentKey: agentWrote ? key : undefined };
}

async function written(row: Written): Promise<Home> {
  return t.admin(async (client) => {
    const ws = await freshWorkspace(client);
    await policyFor(client, ws, row);
    const { author, editedBy, agentKey } = writersOf(row, await keyFor(client, ws, row));
    const planted = await plantPost(client, ws, { state: "draft", author, editedBy });
    if (agentKey !== undefined) await makeAgentPost(client, planted.post, agentKey);
    if (row.postOrigin)
      await client.query("UPDATE app.posts SET origin = $2 WHERE id = $1", [planted.post, row.postOrigin]);
    if (row.marked) await markNeedsApproval(client, ws, ...row.marked.map((name) => U[name]));
    return { ws, post: planted.post, version: planted.version, variants: planted.variants };
  });
}

describe("a post waits for approval by who wrote it", () => {
  it.each(WRITERS)("$title: waits is $waits", async (row) => {
    const h = await written(row);
    const done = await schedule(h);
    expect(done.error).toBeUndefined();
    expect(done.rows[0]?.outcome).toBe(row.waits ? "needs_approval" : "scheduled");
    expect((await requestsOf(h.post)).map((r) => r.state)).toEqual(row.waits ? ["open"] : []);
  });

  it.each([
    { title: "a marked author who is the only approver", marked: "editor", versionBy: "editor", stuck: true },
    {
      title: "an unmarked author who is the only approver, of a marked person's version",
      marked: "approver",
      versionBy: "approver",
      stuck: false,
    },
  ] as const)("$title: refused is $stuck", async ({ marked, versionBy, stuck }) => {
    const h = await t.admin(async (client) => {
      const ws = await freshWorkspace(client);
      await plantPolicy(client, ws, {
        steps: [{ step_no: 1, kind: "members", min_approvals: 1, approvers: [U.editor] }],
      });
      const planted = await plantPost(client, ws, { state: "draft", editedBy: U[versionBy] });
      await markNeedsApproval(client, ws, U[marked]);
      return { ws, post: planted.post, version: planted.version, variants: planted.variants };
    });
    const done = await schedule(h);
    expect(done.error?.message).toBe(stuck ? "approval: no_eligible_approver" : undefined);
    if (!stuck) expect(done.rows[0]?.outcome).toBe("needs_approval");
  });
});

const PUBLISH_NOW = "SELECT * FROM app.post_publish_now($1, $2, NULL, $3)";
const publishNow = (h: Home) => t.exec(seat(U.editor, h.ws), PUBLISH_NOW, [h.ws, h.post, h.version]);
const operationCount = async (h: Home) =>
  (await t.rows("SELECT 1 FROM app.operations WHERE variant_id = ANY ($1::uuid[])", [h.variants])).length;

describe("publishing now waits by who wrote the post", () => {
  it.each(
    WRITERS.filter((row) =>
      [
        "an unmarked member's post",
        "a marked member's post",
        "a version a marked person saved",
        "a direct agent of a marked person",
      ].includes(row.title),
    ),
  )("$title: waits is $waits", async (row) => {
    const h = await written(row);
    const done = await publishNow(h);
    expect(done.error).toBeUndefined();
    expect(done.rows[0]?.outcome).toBe(row.waits ? "needs_approval" : "scheduled");
    expect([(await requestsOf(h.post)).map((r) => r.state), await operationCount(h)]).toEqual([
      row.waits ? ["open"] : [],
      0,
    ]);
  });
});

describe("the stored switch of a person who becomes exempt", () => {
  it("is ignored while they are an Admin and applies again once they are an Editor", async () => {
    const h = await written({ title: "a marked member's post", marked: ["editor"], waits: true });
    const role = (key: string) =>
      t.rows(
        `UPDATE app.workspace_members SET role_id = (SELECT id FROM app.roles WHERE workspace_id IS NULL AND key = $3)
         WHERE workspace_id = $1 AND user_id = $2`,
        [h.ws, U.editor, key],
      );
    await role("admin");
    expect((await publishNow(h)).rows[0]?.outcome).toBe("scheduled");
    await role("editor");
    expect((await publishNow(h)).rows[0]?.outcome).toBe("needs_approval");
  });
});

describe("scheduling a covered post is a submit", () => {
  it("freezes the plan and the fingerprints, puts the post in review and answers needs_approval", async () => {
    const h = await home();
    const done = await schedule(h);
    expect(done.error).toBeUndefined();
    expect(done.rows[0]).toMatchObject({ variant_ids: h.variants, outcome: "needs_approval" });
    const [request] = await requestsOf(h.post);
    expect(request).toMatchObject({ state: "open", cycle: 0, kind: "publish", version_id: h.version });
    expect(request?.step_plan).toEqual([
      { step_no: 1, kind: "members", min_approvals: 1, approvers: [U.approver] },
    ]);
    const prints = await t.rows("SELECT app.approval_fingerprint_for($1, $2, 'publish', NULL) AS fp", [
      h.ws,
      h.variants[0],
    ]);
    expect(request?.variant_fingerprints).toEqual({ [h.variants[0] as string]: prints[0]?.fp });
    expect(done.rows[0]?.request_id).toBe(
      (await t.rows("SELECT id FROM app.approval_requests WHERE post_id = $1", [h.post]))[0]?.id,
    );
    expect([await stateOf(h.post), await variantStates(h.post)]).toEqual(["in_review", ["needs_approval"]]);
  });

  it("schedules as before when no policy covers the post, and opens no request", async () => {
    const h = await home({ covered: false });
    const done = await schedule(h);
    expect(done.rows[0]).toMatchObject({ outcome: "scheduled", request_id: null });
    expect([await requestsOf(h.post), await stateOf(h.post), await variantStates(h.post)]).toEqual([
      [],
      "scheduled",
      ["scheduled"],
    ]);
  });

  it("refuses a post with no due time and writes nothing", async () => {
    const h = await home();
    const done = await t.exec(
      seat(U.editor, h.ws),
      "SELECT * FROM app.post_schedule($1, $2, NULL, NULL, NULL, NULL, false, $3, NULL)",
      [h.ws, h.post, h.version],
    );
    expect(done.error?.code).toBe("22023");
    expect([await requestsOf(h.post), await variantStates(h.post)]).toEqual([[], ["draft"]]);
  });

  it("refuses with no_eligible_approver when nobody but the author can decide, and writes nothing", async () => {
    const h = await home({ approvers: [U.editor] });
    const done = await schedule(h);
    expect([done.error?.code, done.error?.message]).toEqual([
      "SH409",
      expect.stringContaining("no_eligible_approver"),
    ]);
    expect([await requestsOf(h.post), await variantStates(h.post)]).toEqual([[], ["draft"]]);
  });
});

describe("a submit leaves the open requests of other kinds alone", () => {
  it.each(["edit", "delete"])("scheduling a post keeps its open %s request open", async (kind) => {
    const h = await home();
    const waiting = await t.admin(async (client) => {
      const policy = (
        await client.query("SELECT id FROM app.approval_policies WHERE workspace_id = $1", [h.ws])
      ).rows[0].id as string;
      const plan = [{ step_no: 1, kind: "members" as const, min_approvals: 1, approvers: [U.approver] }];
      return plantRequest(client, h.ws, {
        planted: { post: h.post, version: h.version, variants: h.variants, channels: [] },
        policy,
        plan,
        kind,
      });
    });
    expect((await schedule(h)).rows[0]).toMatchObject({ outcome: "needs_approval" });
    const states = await t.rows(
      "SELECT id, kind, state, closed_reason FROM app.approval_requests WHERE post_id = $1 ORDER BY kind",
      [h.post],
    );
    expect(states.map((row) => [row.kind, row.state, row.closed_reason, row.id === waiting])).toEqual(
      [
        [kind, "open", null, true],
        ["publish", "open", null, false],
      ].sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    );
  });
});

describe("a later submit replaces the open request", () => {
  it("scheduling a second variant withdraws the request and opens one over the waiting variants and the new one", async () => {
    const h = await home({ channels: 2 });
    const [first, second] = h.variants as [string, string];
    await schedule(h, [first]);
    const done = await schedule(h, [second]);
    expect(done.rows[0]).toMatchObject({ variant_ids: [second], outcome: "needs_approval" });
    const requests = await requestsOf(h.post);
    expect(requests.map((r) => [r.state, r.closed_reason])).toEqual([
      ["withdrawn", "superseded_by_new_version"],
      ["open", null],
    ]);
    expect(Object.keys(requests[1]?.variant_fingerprints as object).sort()).toEqual([first, second].sort());
  });

  it("a new version withdraws the previous request and opens its own at cycle 0", async () => {
    const h = await home();
    await schedule(h);
    const newer = await t.admin(async (client) => {
      const version = await plantVersion(client, h.ws, h.post, 2, U.editor);
      await client.query("UPDATE app.posts SET current_version_id = $2 WHERE id = $1", [h.post, version]);
      return version;
    });
    const done = await schedule(h, null, newer);
    expect(done.error).toBeUndefined();
    const requests = await requestsOf(h.post);
    expect(requests.map((r) => [r.state, r.closed_reason, r.cycle, r.version_id])).toEqual([
      ["withdrawn", "superseded_by_new_version", 0, h.version],
      ["open", null, 0, newer],
    ]);
  });
});
