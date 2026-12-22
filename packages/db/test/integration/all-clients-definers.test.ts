import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { TenantCtx } from "../../src/context/with-tenant.js";
import { approvalDb } from "../support/approval-db.js";
import {
  freshWorkspace,
  markAsked,
  markNeedsApproval,
  plantPolicy,
  plantPost,
  plantRequest,
  type Step,
} from "../support/approval-seed.js";
import { plantChannelRow, plantToken } from "../support/clients-seed.js";
import { asUser, U } from "../support/members-seed.js";

const t = approvalDb();

// A read-only reach over the given workspaces, the way the all-clients scope sets it.
const reach = (user: string, ...workspaceIds: string[]): TenantCtx => ({ ...asUser(user), workspaceIds });
const job = (...workspaceIds: string[]): TenantCtx => ({
  principalKind: "job",
  principalId: randomUUID(),
  jobPurpose: "ledger",
  workspaceIds,
});

const APPROVERS: Step[] = [
  { step_no: 1, kind: "members", min_approvals: 1, approvers: [U.approver, U.admin] },
];
const ADMIN_ONLY: Step[] = [{ step_no: 1, kind: "members", min_approvals: 1, approvers: [U.admin] }];

async function request(plan: Step[], author?: string): Promise<{ ws: string; id: string }> {
  return t.admin(async (admin) => {
    const ws = await freshWorkspace(admin);
    const { policy } = await plantPolicy(admin, ws, { steps: plan });
    // Only a marked author is barred from deciding their own post.
    if (author !== undefined) await markNeedsApproval(admin, ws, author);
    const planted = await plantPost(admin, ws, author === undefined ? {} : { author });
    return { ws, id: await plantRequest(admin, ws, { planted, policy, plan }) };
  });
}

const OPEN = "SELECT * FROM app.approval_open_all(NULL::jsonb, 50)";
interface OpenRow {
  workspace_id: string;
  request_id: string;
  may_decide: boolean;
  created_at: Date;
}
const open = async (ctx: TenantCtx) => {
  const answer = await t.exec(ctx, OPEN);
  expect(answer.error).toBeUndefined();
  return answer.rows as unknown as OpenRow[];
};

describe("approval_open_all", () => {
  it("lists the open requests of the reachable workspaces with the caller's may_decide, and nothing else", async () => {
    const decidable = await request(APPROVERS);
    const others = await request(ADMIN_ONLY);
    const unreachable = await request(APPROVERS);
    const rows = await open(reach(U.approver, decidable.ws, others.ws));
    const byId = new Map(rows.map((row) => [row.request_id, row.may_decide]));
    expect(byId.get(decidable.id)).toBe(true);
    expect(byId.get(others.id)).toBe(false);
    expect(byId.has(unreachable.id)).toBe(false);
  });

  it("answers may_decide false for a viewer of a workspace and still lists the request", async () => {
    const one = await request(APPROVERS);
    const rows = await open(reach(U.viewer, one.ws));
    expect(rows.filter((row) => row.request_id === one.id).map((row) => row.may_decide)).toEqual([false]);
  });

  it("decides may_decide as approval_inbox does: the author of the post is never a decider", async () => {
    const own = await request(APPROVERS, U.approver);
    const other = await request(APPROVERS);
    const ctx = reach(U.approver, own.ws, other.ws);
    const rows = await open(ctx);
    const decidable = new Set(rows.filter((row) => row.may_decide).map((row) => row.request_id));
    for (const one of [own, other]) {
      const inbox = await t.exec(ctx, "SELECT request_id FROM app.approval_inbox($1, NULL::jsonb, 50)", [
        one.ws,
      ]);
      const listed = inbox.rows.map((row) => row.request_id);
      expect(decidable.has(one.id), one.id).toBe(listed.includes(one.id));
    }
    expect(decidable.has(own.id)).toBe(false);
    expect(decidable.has(other.id)).toBe(true);
  });
});

describe("approval_open_all over a post that was sent for approval", () => {
  it("answers may_decide false for the Admin who asked and true for another approver", async () => {
    const one = await request(APPROVERS);
    await t.admin(async (admin) => {
      const post = await admin.query("SELECT post_id FROM app.approval_requests WHERE id = $1", [one.id]);
      await markAsked(admin, post.rows[0].post_id as string, U.admin);
    });
    const decides = async (user: string) =>
      (await open(reach(user, one.ws))).find((row) => row.request_id === one.id)?.may_decide;
    expect([await decides(U.admin), await decides(U.approver)]).toEqual([false, true]);
  });
});

describe("approval_open_all paging and refusals", () => {
  it("pages oldest request first by created_at and id", async () => {
    const first = await request(APPROVERS);
    const second = await request(APPROVERS);
    await t.rows("UPDATE app.approval_requests SET created_at = now() - interval '2 days' WHERE id = $1", [
      second.id,
    ]);
    await t.rows("UPDATE app.approval_requests SET created_at = now() - interval '1 day' WHERE id = $1", [
      first.id,
    ]);
    const ctx = reach(U.approver, first.ws, second.ws);
    const page = await t.exec(
      ctx,
      "SELECT *, created_at::text AS created_text FROM app.approval_open_all(NULL::jsonb, 1)",
    );
    expect(page.rows.map((row) => row.request_id)).toEqual([second.id]);
    const last = page.rows[0] as { created_text: string; request_id: string };
    const after = JSON.stringify({ created_at: last.created_text, id: last.request_id });
    const next = await t.exec(ctx, "SELECT * FROM app.approval_open_all($1::jsonb, 1)", [after]);
    expect(next.rows.map((row) => row.request_id)).toEqual([first.id]);
  });

  it("refuses a non-user principal and a limit outside 1 to 100", async () => {
    const one = await request(APPROVERS);
    expect((await t.exec(job(one.ws), OPEN)).error?.code).toBe("42501");
    const limit = await t.exec(
      reach(U.approver, one.ws),
      "SELECT * FROM app.approval_open_all(NULL::jsonb, 101)",
    );
    expect(limit.error?.code).toBe("22023");
  });

  it("returns nothing for a caller whose reach is empty", async () => {
    await request(APPROVERS);
    expect(await open(reach(U.approver))).toEqual([]);
  });
});

const DECIDABLE = "SELECT app.approval_decidable_count($1) AS decidable";

describe("approval_decidable_count", () => {
  it("counts the open requests of one reachable workspace that the caller may decide, and no other", async () => {
    const mine = await request(APPROVERS);
    const barred = await request(ADMIN_ONLY);
    const own = await request(APPROVERS, U.approver);
    const ctx = reach(U.approver, mine.ws, barred.ws, own.ws);
    const counts = new Map<string, unknown>();
    for (const one of [mine, barred, own]) {
      const answer = await t.exec(ctx, DECIDABLE, [one.ws]);
      expect(answer.error).toBeUndefined();
      counts.set(one.ws, answer.rows[0]?.decidable);
    }
    expect([counts.get(mine.ws), counts.get(barred.ws), counts.get(own.ws)]).toEqual([1, 0, 0]);
  });

  it("refuses a workspace outside the reach and a non-user principal", async () => {
    const one = await request(APPROVERS);
    const outside = await request(APPROVERS);
    const refused = await t.exec(reach(U.approver, one.ws), DECIDABLE, [outside.ws]);
    expect(refused.error?.code).toBe("42501");
    expect((await t.exec(job(one.ws), DECIDABLE, [one.ws])).error?.code).toBe("42501");
  });
});

describe("approval_decidable_count agrees with approval_may_decide on every request kind of one workspace", () => {
  it("counts exactly the open requests the caller may decide, whatever their steps, authors and decisions", async () => {
    const twoSteps: Step[] = [
      { step_no: 1, kind: "members", min_approvals: 1, approvers: [U.admin] },
      { step_no: 2, kind: "members", min_approvals: 1, approvers: [U.approver] },
    ];
    const made = await t.admin(async (admin) => {
      const ws = await freshWorkspace(admin);
      const { policy } = await plantPolicy(admin, ws, { steps: APPROVERS });
      const open = async (plan: Step[], o: { author?: string; state?: string } = {}) => {
        const planted = await plantPost(admin, ws, o.author === undefined ? {} : { author: o.author });
        return plantRequest(admin, ws, { planted, policy, plan, ...(o.state ? { state: o.state } : {}) });
      };
      const listed = await open(APPROVERS);
      await markNeedsApproval(admin, ws, U.approver);
      const own = await open(APPROVERS, { author: U.approver });
      const other = await open(ADMIN_ONLY);
      const decided = await open(APPROVERS);
      await admin.query(
        `INSERT INTO app.approval_decisions (workspace_id, request_id, step_no, decider_kind, decider_id, decision, cycle)
         VALUES ($1, $2, 1, 'member', $3, 'approve', 0)`,
        [ws, decided, U.approver],
      );
      const second = await open(twoSteps);
      await admin.query("UPDATE app.approval_requests SET current_step = 2 WHERE id = $1", [second]);
      const closed = await open(APPROVERS, { state: "approved" });
      return { ws, listed, own, other, decided, second, closed };
    });
    const ctx = reach(U.approver, made.ws);
    const rows = await open(ctx);
    const decidable = rows.filter((row) => row.may_decide).map((row) => row.request_id);
    expect(decidable.sort()).toEqual([made.listed, made.second].sort());
    const counted = await t.exec(ctx, DECIDABLE, [made.ws]);
    expect(counted.error).toBeUndefined();
    expect(counted.rows[0]?.decidable).toBe(decidable.length);
  });
});

const EXPIRING = "SELECT * FROM app.channels_expiring_unrefreshable()";
interface Expiring {
  workspace_id: string;
  channel_id: string;
  access_expires_at: Date;
}

describe("channels_expiring_unrefreshable", () => {
  it("lists a connected channel whose token ends within 7 days and holds no refresh token, in a reachable workspace only", async () => {
    const seen = await t.admin(async (admin) => {
      const ws = await freshWorkspace(admin);
      const other = await freshWorkspace(admin);
      const plant = async (
        workspace: string,
        o: { state?: string; expiresIn: string; digest: string | null },
      ) => {
        const channel = await plantChannelRow(admin, workspace, { state: o.state ?? "connected" });
        await plantToken(admin, workspace, channel, { expiresIn: o.expiresIn, refreshDigest: o.digest });
        return channel;
      };
      return {
        ws,
        due: await plant(ws, { expiresIn: "3 days", digest: null }),
        refreshable: await plant(ws, { expiresIn: "3 days", digest: "digest-clients-floor" }),
        later: await plant(ws, { expiresIn: "10 days", digest: null }),
        ended: await plant(ws, { expiresIn: "-1 hour", digest: null }),
        waiting: await plant(ws, { state: "needs_reconnect", expiresIn: "3 days", digest: null }),
        foreign: await plant(other, { expiresIn: "3 days", digest: null }),
      };
    });
    const answer = await t.exec(reach(U.admin, seen.ws), EXPIRING);
    expect(answer.error).toBeUndefined();
    const rows = answer.rows as unknown as Expiring[];
    expect(rows.map((row) => row.channel_id)).toEqual([seen.due]);
    expect(rows[0]?.workspace_id).toBe(seen.ws);
    expect(rows.map((row) => row.channel_id)).not.toContain(seen.foreign);
  });

  it("refuses a non-user principal", async () => {
    const ws = await t.admin((admin) => freshWorkspace(admin));
    expect((await t.exec(job(ws), EXPIRING)).error?.code).toBe("42501");
  });
});

interface Use {
  ws: string;
  channel: string;
  other: string;
  otherChannel: string;
}
// The same provider account connected in two workspaces, each with ledger rows, written past the foreign keys.
async function plantUse(): Promise<Use> {
  return t.admin(async (admin) => {
    const ws = await freshWorkspace(admin);
    const other = await freshWorkspace(admin);
    const account = `account-${randomUUID()}`;
    const channel = await plantChannelRow(admin, ws, { state: "connected", account });
    const otherChannel = await plantChannelRow(admin, other, { state: "connected", account });
    const put = (workspace: string, state: string, age: string, key = "posts") =>
      admin.query(
        `INSERT INTO app.provider_quota_ledger (workspace_id, provider_id, provider_account_id, quota_key, operation_id,
           attempt_id, state, at)
         VALUES ($1, 'clients-floor', $2, $3, $4, $5, $6, now() - $7::interval)`,
        [workspace, account, key, randomUUID(), randomUUID(), state, age],
      );
    await admin.query("SET session_replication_role = replica");
    try {
      await put(ws, "booked", "10 minutes");
      await put(ws, "reserved", "5 minutes");
      await put(ws, "refunded", "5 minutes");
      await put(ws, "booked", "2 hours");
      await put(ws, "booked", "5 minutes", "other");
      await put(other, "booked", "5 minutes");
      await put(other, "booked", "6 minutes");
    } finally {
      await admin.query("SET session_replication_role = origin");
    }
    return { ws, channel, other, otherChannel };
  });
}

const USED = "SELECT app.channel_quota_used($1, $2, $3, $4) AS used";

describe("channel_quota_used", () => {
  it("H-04 quota refuses another workspace's rows for the same provider account", async () => {
    const p = await plantUse();
    const ctx = reach(U.admin, p.ws);
    const own = await t.exec(ctx, USED, [p.ws, p.channel, "posts", 3600]);
    expect(own.error).toBeUndefined();
    expect(own.rows[0]?.used).toBe(2);
    expect((await t.exec(ctx, USED, [p.other, p.otherChannel, "posts", 3600])).error?.code).toBe("42501");
    expect((await t.exec(ctx, USED, [p.ws, p.otherChannel, "posts", 3600])).error?.code).toBe("42501");
  });

  it("counts reserved and booked rows of the quota inside its window and never a refunded row", async () => {
    const p = await plantUse();
    const ctx = reach(U.admin, p.ws, p.other);
    const rows = [
      ["posts", 3600, 2],
      ["posts", 86_400, 3],
      ["other", 3600, 1],
      ["missing", 3600, 0],
    ] as const;
    for (const [key, window, expected] of rows) {
      const answer = await t.exec(ctx, USED, [p.ws, p.channel, key, window]);
      expect([key, window, answer.rows[0]?.used]).toEqual([key, window, expected]);
    }
  });

  it("refuses a non-user principal and a window outside 1 to 86400 seconds", async () => {
    const p = await plantUse();
    expect((await t.exec(job(p.ws), USED, [p.ws, p.channel, "posts", 3600])).error?.code).toBe("42501");
    for (const window of [0, 86_401]) {
      const answer = await t.exec(reach(U.admin, p.ws), USED, [p.ws, p.channel, "posts", window]);
      expect(answer.error?.code).toBe("22023");
    }
  });
});
