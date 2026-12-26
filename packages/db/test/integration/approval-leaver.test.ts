import type { Client } from "pg";
import { describe, expect, it } from "vitest";
import { plantAgent } from "../support/agent-seed.js";
import { approvalDb, IP, requestId } from "../support/approval-db.js";
import {
  freshWorkspace,
  markNeedsApproval,
  plantPolicy,
  plantPost,
  plantRequest,
  seat,
} from "../support/approval-seed.js";
import { jobAs, SQL, subjectHmac } from "../support/erasure-seed.js";
import { asUser, OA, U } from "../support/members-seed.js";
import { openTx, waitsForLock } from "../support/race.js";

// What would go on copying a person's text after they leave: a recurrence on a template and an evergreen pool.
const t = approvalDb();

const REMOVE = "SELECT app.member_remove($1, $2, $3, $4)";
const ORG_REMOVE = "SELECT app.organization_member_remove($1, $2, $3, $4)";

interface Case {
  saver?: "person" | "agent";
  unmarked?: true;
  origins?: string[];
  policy?: false;
}
interface Sources {
  ws: string;
  post: string;
  rule: string;
  item: string;
}

// A rule and a pool of the Admin, both over the Admin's post whose current version the editor or their agent saved.
async function plantSources(client: Client, ws: string, savedBy: string): Promise<Sources> {
  const planted = await plantPost(client, ws, { state: "draft", author: U.admin, editedBy: savedBy });
  const id = async (sql: string, params: unknown[]) =>
    (await client.query(`${sql} RETURNING id`, params)).rows[0].id as string;
  const rule = await id(
    `INSERT INTO app.recurrence_rules (workspace_id, template_post_id, name, rule, local_time, tz, starts_on, created_by)
     VALUES ($1, $2, 'weekly', 'FREQ=WEEKLY', '09:00', 'UTC', '2099-01-01', $3)`,
    [ws, planted.post, U.admin],
  );
  const queue = await id("INSERT INTO app.queues (workspace_id, name, tz) VALUES ($1, 'q', 'UTC')", [ws]);
  const pool = await id(
    "INSERT INTO app.evergreen_pools (workspace_id, queue_id, min_gap_days, created_by) VALUES ($1, $2, 30, $3)",
    [ws, queue, U.admin],
  );
  const item = await id(
    `INSERT INTO app.evergreen_items (workspace_id, pool_id, post_id, source_version_id, last_used_at)
     VALUES ($1, $2, $3, $4, clock_timestamp())`,
    [ws, pool, planted.post, planted.version],
  );
  return { ws, post: planted.post, rule, item };
}

async function home(o: Case = {}): Promise<Sources> {
  return t.admin(async (client) => {
    const ws = await freshWorkspace(client);
    if (o.policy !== false) {
      const { policy } = await plantPolicy(client, ws);
      if (o.origins)
        await client.query("UPDATE app.approval_policies SET covered_origins = $2 WHERE id = $1", [
          policy,
          o.origins,
        ]);
    }
    if (!o.unmarked) await markNeedsApproval(client, ws, U.editor);
    const savedBy =
      o.saver === "agent"
        ? (await plantAgent(client, { ws, createdBy: U.editor, scopes: ["drafts:create"] })).key
        : U.editor;
    return plantSources(client, ws, savedBy);
  });
}

async function stateOf(s: Sources) {
  const [rule] = await t.rows(
    "SELECT active, pause_reason, version FROM app.recurrence_rules WHERE id = $1",
    [s.rule],
  );
  const items = await t.rows("SELECT 1 FROM app.evergreen_items WHERE id = $1", [s.item]);
  const posts = await t.rows("SELECT 1 FROM app.posts WHERE id = $1 AND deleted_at IS NULL", [s.post]);
  return { ...rule, items: items.length, posts: posts.length };
}

const STOPPED = { active: false, pause_reason: "author_unavailable", version: 2, items: 0, posts: 1 };
const GOES_ON = { active: true, pause_reason: null, version: 1, items: 1, posts: 1 };

const LEAVERS: [string, Case, typeof STOPPED | typeof GOES_ON][] = [
  ["a marked person who saved it", {}, STOPPED],
  ["a marked person whose agent saved it", { saver: "agent" }, STOPPED],
  ["a marked person, the policy covering only the copies", { origins: ["recurrence", "evergreen"] }, STOPPED],
  ["an unmarked person", { unmarked: true }, GOES_ON],
  ["a marked person with no active policy", { policy: false }, GOES_ON],
  ["a marked person, the policy leaving the copies out", { origins: ["ui"] }, GOES_ON],
];

describe("a person who leaves and whose saved text is still being copied", () => {
  it.each(LEAVERS)("%s", async (_name, o, expected) => {
    const s = await home(o);
    const answer = await t.exec(seat(U.owner, s.ws), REMOVE, [s.ws, U.editor, requestId(), IP]);
    expect(answer.error?.message).toBeUndefined();
    expect(await stateOf(s)).toEqual(expected);
  });

  it("leaves another workspace's rule and pool alone", async () => {
    const left = await home();
    const stayed = await home();
    await t.exec(seat(U.owner, left.ws), REMOVE, [left.ws, U.editor, requestId(), IP]);
    expect([await stateOf(left), await stateOf(stayed)]).toEqual([STOPPED, GOES_ON]);
  });
});

// How often one of the two asked who stands behind a saved text, with the planner kept from reading by id.
async function askedWho(name: string, ws: string): Promise<number> {
  return t.admin(async (client) => {
    await client.query("BEGIN");
    await client.query("SET LOCAL track_functions = 'all'");
    await client.query("SET LOCAL enable_nestloop = off");
    await client.query(`SELECT app.${name}($1::uuid[], $2)`, [[ws], U.editor]);
    const [seen] = (
      await client.query("SELECT calls::int FROM pg_stat_xact_user_functions WHERE funcname = 'acting_user'")
    ).rows;
    await client.query("ROLLBACK");
    return (seen?.calls as number | undefined) ?? 0;
  });
}

describe("who saved a text", () => {
  it.each(["marked_stop_sources", "marked_close_open_requests"])(
    "%s asks it only of the texts it acts on, whatever plan is chosen",
    async (name) => {
      const s = await home();
      await t.admin(async (client) => {
        const elsewhere = await freshWorkspace(client);
        for (let n = 0; n < 100; n += 1) await plantPost(client, elsewhere, { state: "draft", channels: [] });
        await client.query("ANALYZE app.posts, app.post_versions");
      });
      const calls = await askedWho(name, s.ws);
      expect(calls).toBeGreaterThan(0);
      expect(calls).toBeLessThanOrEqual(8);
    },
  );
});

// The request of an Admin's post that waits for approval.
async function plantWaiting(client: Client, ws: string, post: Awaited<ReturnType<typeof plantPost>>) {
  const [made] = (
    await client.query("SELECT id AS policy FROM app.approval_policies WHERE workspace_id = $1 AND active", [
      ws,
    ])
  ).rows as [{ policy: string }];
  const plan = [{ step_no: 1, kind: "members" as const, min_approvals: 1, approvers: [U.admin] }];
  return plantRequest(client, ws, { planted: post, ...made, plan, requestedBy: U.admin });
}

// Holds the request as a decision would, and while the removal waits for it, takes the post as that decision would next.
async function removalWaitsBeforeThePost(ws: string, request: string, post: string): Promise<void> {
  const holder = await t.adminPool().connect();
  const removal = await openTx(t.pool("app"), seat(U.owner, ws));
  try {
    await holder.query("BEGIN");
    await holder.query("SELECT 1 FROM app.approval_requests WHERE id = $1 FOR UPDATE", [request]);
    const pid = (await removal.query("SELECT pg_backend_pid() AS pid")).rows[0].pid as number;
    const pending = removal.query(REMOVE, [ws, U.editor, requestId(), IP]);
    await waitsForLock(t.rows, pid, 3000);
    await holder.query("SELECT 1 FROM app.posts WHERE id = $1 FOR NO KEY UPDATE NOWAIT", [post]);
    await holder.query("COMMIT");
    await pending;
    await removal.query("COMMIT");
  } finally {
    await holder.query("ROLLBACK");
    holder.release();
    await removal.query("ROLLBACK");
    removal.release();
  }
}

describe("removing a person in the ways that reach further", () => {
  // A later step of the removal locks further requests, so posts held before the requests would deadlock a decision.
  it("waits for any open request of the workspace before it takes a post", async () => {
    const s = await home();
    const planted = await t.admin(async (client) => {
      const theirs = await plantPost(client, s.ws, { author: U.editor });
      const other = await plantPost(client, s.ws, { author: U.admin });
      return { post: theirs.post, request: await plantWaiting(client, s.ws, other) };
    });
    await removalWaitsBeforeThePost(s.ws, planted.request, planted.post);
  });

  // Taking the item out of the pool writes its copies.
  it("waits for a waiting copy's request before it takes the item out of the pool", async () => {
    const s = await home();
    const planted = await t.admin(async (client) => {
      const copy = await plantPost(client, s.ws, { author: U.admin });
      await client.query("UPDATE app.posts SET evergreen_item_id = $2 WHERE id = $1", [copy.post, s.item]);
      return { post: copy.post, request: await plantWaiting(client, s.ws, copy) };
    });
    await removalWaitsBeforeThePost(s.ws, planted.request, planted.post);
    expect(await stateOf(s)).toEqual(STOPPED);
  });

  // The last two: one takes the editor out of the organization, the other erases them.
  it("does the same when they are removed from the organization", async () => {
    const s = await home();
    await t.rows(
      `INSERT INTO app.organization_members (organization_id, user_id, org_role) VALUES ($1, $2, 'member')
       ON CONFLICT DO NOTHING`,
      [OA, U.editor],
    );
    const answer = await t.exec(asUser(U.orgOwner), ORG_REMOVE, [OA, U.editor, requestId(), IP]);
    expect(answer.error?.message).toBeUndefined();
    expect(await stateOf(s)).toEqual(STOPPED);
  });

  it("does the same when their account is erased", async () => {
    const s = await home();
    const [request] = await t.rows(
      `INSERT INTO app.erasure_requests (subject_kind, subject_id, requested_by, subject_hmac, state, created_at)
       VALUES ('user', $1, $1, $2, 'queued', now()) RETURNING id`,
      [U.editor, subjectHmac(U.editor)],
    );
    const answer = await t.exec(jobAs("erasure"), SQL.applyErasure, [request?.id, new Date()], "worker");
    expect(answer.error?.message).toBeUndefined();
    expect(await stateOf(s)).toEqual(STOPPED);
  });
});
