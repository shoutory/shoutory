import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { plantRequest } from "../support/activity-request.js";
import { call, keyFor, type McpWorld, startMcpWorld } from "../support/mcp-world.js";
import { issue, seedClient } from "../support/oauth-world.js";
import {
  idem,
  mintKey,
  type Planted,
  plantOperation,
  plantPost,
  postsPath,
  send,
  variantOf,
} from "../support/public-posts-world.js";
import { versionRead } from "../support/version-read.js";

// The activity of a post: which entries it holds, in which order, who each is by, and where it stops.
let w: McpWorld;
beforeAll(async () => {
  w = await startMcpWorld();
}, 120_000);
afterAll(() => w.fx.close());

interface Entry {
  at: string;
  action: string;
  actor: { type: string; name: string | null };
  decision?: string;
}
interface Activity {
  entries: Entry[];
  older_removed: boolean;
  has_more: boolean;
}

async function activityOf(post: string): Promise<Activity> {
  const answer = await send(w, "GET", postsPath(w.wsA, `/${post}`), { headers: { cookie: w.owner.cookie } });
  return ((await answer.json()) as { data: { activity: Activity } }).data.activity;
}
const actionsOf = (activity: Activity) => activity.entries.map((entry) => entry.action);

interface Audit {
  post: string;
  action: string;
  kind?: string;
  resource?: string;
  actorKind?: string;
  actorRef?: string;
  decision?: string;
  age?: string;
}
const plant = (row: Audit) =>
  w.fx.admin((a) =>
    a.query(
      `INSERT INTO app.audit_logs (at, workspace_id, organization_id, actor_kind, actor_ref, action, resource_kind,
         resource_id, metadata, prev_hash, hash)
       VALUES (clock_timestamp() - $9::interval, $1, $2, $3, $4, $5, $6, $7, $8::jsonb,
         decode(repeat('00', 32), 'hex'), decode(repeat('00', 32), 'hex'))`,
      [
        w.wsA,
        w.org,
        row.actorKind ?? "user",
        row.actorRef ?? w.owner.id,
        row.action,
        row.kind ?? "post",
        row.resource ?? row.post,
        JSON.stringify({ post_id: row.post, ...(row.decision ? { decision: row.decision } : {}) }),
        row.age ?? "0",
      ],
    ),
  );
async function saveAndSchedule(): Promise<string> {
  const { post, version } = await plantPost(w, "draft", { author: w.editor });
  const headers = { cookie: w.editor.cookie };
  const saved = await send(w, "POST", postsPath(w.wsA, `/${post}/save`), {
    headers: { ...headers, ...idem(), "if-match": `"${version}"` },
    body: { draft: { variants: [variantOf(w.channel, "a second wording")] } },
  });
  expect(saved.status).toBeLessThan(300);
  const scheduled = await send(w, "POST", postsPath(w.wsA, `/${post}/schedule`), {
    headers: { ...headers, ...idem(), ...(await versionRead(w.fx, postsPath(w.wsA, `/${post}/schedule`))) },
    body: { local_due: "2099-01-05T09:00", due_tz: "UTC" },
  });
  expect(scheduled.status).toBeLessThan(300);
  return post;
}

describe("the entries of a post's activity", () => {
  it("are newest first, with an edit kept after scheduling", async () => {
    const activity = await activityOf(await saveAndSchedule());
    expect(actionsOf(activity)).toEqual(["post.scheduled", "post.edited", "post.created"]);
    expect([activity.older_removed, activity.has_more]).toEqual([false, false]);
  });

  it("put the creation last when another entry carries the same time", async () => {
    const { post } = await plantPost(w, "draft");
    await plant({ post, action: "post.queued" });
    await w.fx.admin((a) =>
      a.query(
        `UPDATE app.posts SET created_at = (SELECT at FROM app.audit_logs
           WHERE resource_id = $1::text AND action = 'post.queued') WHERE id = $1::uuid`,
        [post],
      ),
    );
    expect(actionsOf(await activityOf(post))).toEqual(["post.queued", "post.created"]);
  });
});

const editorNeedsApproval = (held: boolean) =>
  w.fx.admin((a) =>
    a.query("UPDATE app.workspace_members SET needs_approval = $3 WHERE workspace_id = $1 AND user_id = $2", [
      w.wsA,
      w.editor.id,
      held,
    ]),
  );

const posted = async (path: string, cookie: string, body: unknown, headers: Record<string, string> = {}) => {
  const named = { cookie, ...idem(), ...(await versionRead(w.fx, path)), ...headers };
  const answer = await send(w, "POST", path, { headers: named, body });
  expect(answer.status, await answer.clone().text()).toBeLessThan(300);
};

// A policy whose one step the Owner answers.
const ownerDecides = () =>
  w.fx.admin((a) =>
    a.query(
      `WITH policy AS (INSERT INTO app.approval_policies (workspace_id) VALUES ('${w.wsA}') RETURNING id),
         step AS (INSERT INTO app.approval_policy_steps (workspace_id, policy_id, step_no, kind, min_approvals)
           SELECT '${w.wsA}', id, 1, 'members', 1 FROM policy RETURNING id)
       INSERT INTO app.approval_step_approvers (workspace_id, step_id, user_id)
         SELECT '${w.wsA}', id, '${w.owner.id}' FROM step`,
    ),
  );

// The editor asks by scheduling, and the Owner answers the request that made.
async function askAndDecide(post: string, decision: string) {
  await posted(postsPath(w.wsA, `/${post}/schedule`), w.editor.cookie, {
    local_due: "2099-01-05T09:00",
    due_tz: "UTC",
  });
  const open = await w.fx.admin((a) =>
    a.query("SELECT id FROM app.approval_requests WHERE post_id = $1 AND state = 'open'", [post]),
  );
  const root = `/api/v1/workspaces/${w.wsA}/approval-requests/${(open.rows[0] as { id: string }).id}`;
  await posted(`${root}/decide`, w.owner.cookie, {
    decision,
    ...(decision === "approve" ? {} : { note: "no" }),
  });
}

describe("the entries the real writers leave", () => {
  afterEach(() => editorNeedsApproval(false));

  // Asking by scheduling leaves two entries: the schedule and the request it opened.
  it("show each ask, each send back and the approval", async () => {
    await ownerDecides();
    await editorNeedsApproval(true);
    const { post } = await plantPost(w, "draft", { author: w.editor });
    for (const decision of ["request_changes", "reject", "approve"]) await askAndDecide(post, decision);
    const { entries } = await activityOf(post);
    expect(entries.map((entry) => [entry.action, entry.decision])).toEqual([
      ["approval.decided", "approve"],
      ["approval.requested", undefined],
      ["post.scheduled", undefined],
      ["approval.decided", "reject"],
      ["approval.requested", undefined],
      ["post.scheduled", undefined],
      ["approval.decided", "request_changes"],
      ["approval.requested", undefined],
      ["post.scheduled", undefined],
      ["post.created", undefined],
    ]);
  });

  it("show the request to edit a published post", async () => {
    const { post, version } = await plantPost(w, "published", { author: w.editor });
    await posted(
      postsPath(w.wsA, `/${post}/edit`),
      w.owner.cookie,
      { draft: { variants: [variantOf(w.channel, "the published words, edited")] } },
      { "if-match": `"${version}"` },
    );
    // The edit also writes the new version of the post.
    expect(actionsOf(await activityOf(post))).toEqual(["post.edit_requested", "post.edited", "post.created"]);
  });
});

describe("which rows are a post's", () => {
  it("take a decision by the request it is of, not by the post its row names", async () => {
    const asked = (await plantPost(w, "draft")).post;
    const named = (await plantPost(w, "draft")).post;
    const request = await plantRequest(w, asked);
    await plant({
      post: named,
      action: "approval.decided",
      kind: "approval_request",
      resource: request,
      decision: "approve",
    });
    expect(actionsOf(await activityOf(named))).toEqual(["post.created"]);
    expect(actionsOf(await activityOf(asked))).toEqual(["approval.decided", "post.created"]);
  });

  it("hold a cancel and a resolution of the post's operations", async () => {
    const planted: Planted = await plantPost(w, "published");
    const operation = await plantOperation(w, planted, w.channel, "cancelled");
    for (const action of ["operation.cancelled", "operation.resolved"]) {
      await plant({ post: planted.post, action, kind: "operation", resource: operation });
    }
    expect(actionsOf(await activityOf(planted.post))).toEqual([
      "operation.resolved",
      "operation.cancelled",
      "post.created",
    ]);
  });
});

describe("what a member said after a restore", () => {
  it("is in the post's activity, by that member", async () => {
    const { post } = await plantPost(w, "published");
    await plant({ post, action: "post.went_out" });
    const entry = (await activityOf(post)).entries.find((one) => one.action === "post.went_out");
    expect(entry?.actor).toMatchObject({ type: "member" });
  });
});

describe("where the activity of a post stops", () => {
  it("keep the creation and the newest nineteen, and say there are more", async () => {
    const { post } = await plantPost(w, "draft");
    await plant({ post, action: "post.unscheduled", age: "1 hour" });
    for (let step = 0; step < 19; step += 1) await plant({ post, action: "post.queued" });
    const full = await activityOf(post);
    expect([full.entries.length, full.has_more]).toEqual([20, true]);
    expect(actionsOf(full).at(-1)).toBe("post.created");
    expect(actionsOf(full)).not.toContain("post.unscheduled");
  });

  it("stop at the audit retention and say older ones were removed, keeping the creation", async () => {
    const { post } = await plantPost(w, "draft");
    // Only the coming months have partitions, so the row from ten years ago needs one of its own.
    await w.fx.admin((a) =>
      a.query(`DO $$
        DECLARE first date := date_trunc('month', now() - interval '10 years') - interval '1 month';
        BEGIN
          EXECUTE format('CREATE TABLE app.audit_logs_long_ago PARTITION OF app.audit_logs FOR VALUES FROM (%L) TO (%L)',
            first, first + interval '3 months');
        END $$`),
    );
    await plant({ post, action: "post.queued", age: "10 years" });
    await plant({ post, action: "post.scheduled" });
    await w.fx.admin((a) =>
      a.query("UPDATE app.posts SET created_at = now() - interval '10 years' WHERE id = $1", [post]),
    );
    const activity = await activityOf(post);
    expect(actionsOf(activity)).toEqual(["post.scheduled", "post.created"]);
    expect([activity.older_removed, activity.has_more]).toEqual([true, false]);
  });
});

const GONE = randomUUID();
// [who, actor kind and reference of one planted row, what the entry says]
const ACTORS: [
  string,
  () => Promise<{ actorKind: string; actorRef: string }>,
  Entry["actor"]["type"],
  boolean,
][] = [
  ["a member who left", () => member("Left Person", "leave"), "member", true],
  ["an erased member", () => member("Erased Person", "erase"), "member", false],
  ["a revoked key", revokedKey, "api_key", true],
  ["a key or app that is gone", async () => ({ actorKind: "service", actorRef: GONE }), "removed", false],
  // Never the person's email in place of the name the app does not have.
  ["an app with no name", namelessApp, "app", false],
  ["an app whose grant was revoked", revokedGrant, "app", true],
];

async function appGrant() {
  const clientId = await seedClient(w, { scopes: ["posts:read", "offline_access"] });
  await issue(w, w.owner, { clientId, workspaceIds: [w.wsA], scope: "posts:read" });
  const found = await w.fx.admin((a) =>
    a.query("SELECT id FROM app.oauth_workspace_grants WHERE client_id = $1", [clientId]),
  );
  return { clientId, grant: (found.rows[0] as { id: string }).id };
}

async function namelessApp() {
  const { clientId, grant } = await appGrant();
  await w.fx.admin((a) =>
    a.query("UPDATE auth.oauth_client SET name = NULL WHERE client_id = $1", [clientId]),
  );
  return { actorKind: "service", actorRef: grant };
}

async function revokedGrant() {
  const { grant } = await appGrant();
  const answer = await send(w, "DELETE", `/api/me/connected-apps/grants/${grant}`, {
    headers: { cookie: w.owner.cookie },
  });
  expect(answer.status).toBeLessThan(300);
  return { actorKind: "service", actorRef: grant };
}

async function member(name: string, what: "leave" | "erase") {
  const id = randomUUID();
  await w.fx.admin(async (a) => {
    await a.query(`INSERT INTO auth."user" (id, name, email) VALUES ($1, $2, $3)`, [
      id,
      name,
      `${id}@example.test`,
    ]);
    if (what === "erase") await a.query(`DELETE FROM auth."user" WHERE id = $1`, [id]);
  });
  return { actorKind: "user", actorRef: id };
}

async function revokedKey() {
  const key = await mintKey(w, ["posts:read"]);
  await w.fx.admin((a) => a.query("UPDATE app.api_keys SET revoked_at = now() WHERE id = $1", [key.id]));
  return { actorKind: "service", actorRef: key.id };
}

describe("who an entry is by", () => {
  it.each(ACTORS)("says it for %s", async (_who, make, type, named) => {
    const { post } = await plantPost(w, "draft");
    await plant({ post, action: "post.queued", ...(await make()) });
    const entry = (await activityOf(post)).entries.find((one) => one.action === "post.queued");
    expect(entry?.actor.type).toBe(type);
    expect(entry?.actor.name === null).toBe(!named);
  });
});

describe("the post status over MCP", () => {
  it("carries the activity the post itself answers", async () => {
    const { post } = await plantPost(w, "draft");
    const key = await keyFor(w, ["posts:read"]);
    const status = await call(w, key.key, "get_post_status", { workspace_id: w.wsA, post_id: post });
    const { activity } = status.data as unknown as { activity: Activity };
    expect(activity).toEqual(await activityOf(post));
    expect(actionsOf(activity)).toEqual(["post.created"]);
  });
});
