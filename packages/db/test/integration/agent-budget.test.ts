import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { TenantCtx } from "../../src/context/with-tenant.js";
import { plantAgent, plantCounter, usedOn } from "../support/agent-seed.js";
import { type Answer, approvalDb, FACTS, IP, LEDGER, requestId } from "../support/approval-db.js";
import {
  freshWorkspace,
  markAsked,
  markNeedsApproval,
  plantChannel,
  plantPolicy,
  plantPost,
  plantRequest,
  seat,
} from "../support/approval-seed.js";
import { keySeat } from "../support/key-seed.js";
import { U } from "../support/members-seed.js";
import { holdThenRace, openTx, waitsForLock } from "../support/race.js";

// The daily post cap of an agent is kept by the database: each agent with a channel of its own that is scheduled,
// queued or published now holds one unit of that post, taken by one conditional update of the counter row, so two
// callers can never pass the cap. Days are fixed dates far ahead, so no test reads the clock; the publish-now row
// reads the day the unit itself names.
const t = approvalDb();

const SCHEDULE = `SELECT * FROM app.post_schedule($1, $2, $3::uuid[], $4::timestamp, 'UTC', $5::timestamptz, false, $6, NULL)`;
const RESCHEDULE = "SELECT * FROM app.post_reschedule($1, $2, $3::jsonb)";
const UNSCHEDULE = "SELECT app.post_unschedule($1, $2, $3::uuid[]) AS ids";
const DAY = (n: number) => `2099-08-${String(n).padStart(2, "0")}`;
const at = (day: string) => [`${day} 10:00`, `${day}T10:00:00Z`] as const;

interface Home {
  ws: string;
  key: string;
  policy: string;
  posts: { post: string; version: string; variants: string[] }[];
}
// An agent with a policy of the cap given, and `posts` drafts of `variants` targets each, written by its key.
async function home(o: { cap?: number; posts?: number; variants?: number }): Promise<Home> {
  return t.admin(async (client) => {
    const ws = await freshWorkspace(client);
    const { key, policy } = await plantAgent(client, {
      ws,
      createdBy: U.editor,
      scopes: ["posts:schedule", "drafts:create"],
      policy: { mode: "bounded", cap: o.cap ?? 3 },
    });
    const posts = [];
    for (let n = 0; n < (o.posts ?? 1); n++) {
      const channels = [];
      for (let c = 0; c < (o.variants ?? 1); c++) channels.push(await plantChannel(client, ws));
      const planted = await plantPost(client, ws, { author: key, state: "draft", channels });
      await client.query(
        "UPDATE app.posts SET author_kind = 'service', origin_principal = $2 WHERE id = $1",
        [planted.post, key],
      );
      posts.push({ post: planted.post, version: planted.version, variants: planted.variants });
    }
    return { ws, key, policy: policy as string, posts };
  });
}
type Planted = Home["posts"][number];
const sched = (h: Home, p: Planted, day: string, variants: string[] | null = null) => {
  const [local, instant] = at(day);
  return t.exec(keySeat(h.key, h.ws), SCHEDULE, [h.ws, p.post, variants, local, instant, p.version]);
};
const used = (h: Home, day: string) => t.admin((client) => usedOn(client, h.policy, day));
const unitsOf = (p: Planted) =>
  t.rows(
    "SELECT policy_id, day::text AS day FROM app.agent_post_units WHERE post_id = $1 ORDER BY day, policy_id",
    [p.post],
  );
const unit = (policy: string | null, day: string) => ({ policy_id: policy as string, day });
const budgetRequests = (p: Planted) =>
  t.rows("SELECT state FROM app.approval_requests WHERE post_id = $1 AND kind = 'budget'", [p.post]);

describe("the unit of a post", () => {
  it("is taken by a scheduled post for the day it is due and by no draft", async () => {
    const h = await home({});
    const [p] = h.posts as [Planted];
    expect(await used(h, DAY(1))).toBe(0);
    expect((await sched(h, p, DAY(1))).error).toBeUndefined();
    expect(await used(h, DAY(1))).toBe(1);
    expect(await unitsOf(p)).toEqual([unit(h.policy, DAY(1))]);
  });

  it("is taken by a post published now, for the day the post names", async () => {
    const h = await home({});
    const [p] = h.posts as [Planted];
    const answer = await t.exec(
      keySeat(h.key, h.ws),
      "SELECT * FROM app.post_publish_now($1, $2, NULL, $3)",
      [h.ws, p.post, p.version],
    );
    expect(answer.error).toBeUndefined();
    const [held] = await unitsOf(p);
    expect(held?.policy_id).toBe(h.policy);
    expect(await used(h, held?.day as string)).toBe(1);
  });

  it("is never taken twice by scheduling the same post again", async () => {
    const h = await home({});
    const [p] = h.posts as [Planted];
    await sched(h, p, DAY(1));
    await sched(h, p, DAY(1));
    expect(await used(h, DAY(1))).toBe(1);
  });

  it("is released by an unschedule and by a delete", async () => {
    const h = await home({ posts: 2 });
    const [a, b] = h.posts as [Planted, Planted];
    await sched(h, a, DAY(2));
    await sched(h, b, DAY(2));
    expect(await used(h, DAY(2))).toBe(2);
    const gone = await t.exec(keySeat(h.key, h.ws), UNSCHEDULE, [h.ws, a.post, null]);
    expect(gone.error).toBeUndefined();
    expect(await used(h, DAY(2))).toBe(1);
    expect(await unitsOf(a)).toEqual([]);
    const removed = await t.exec(seat(U.editor, h.ws), "SELECT * FROM app.post_discard($1, $2, $3)", [
      h.ws,
      b.post,
      b.version,
    ]);
    expect(removed.error).toBeUndefined();
    expect(await used(h, DAY(2))).toBe(0);
  });
});

describe("the day of a unit", () => {
  // Winter and summer instants of one zone that has daylight saving: a fixed offset would put one of them on the wrong day.
  it.each([
    ["Asia/Riyadh", "2099-08-20T22:00:00Z", "2099-08-21"],
    ["America/New_York", "2099-07-01T03:30:00Z", "2099-06-30"],
    ["America/New_York", "2099-12-01T04:30:00Z", "2099-11-30"],
    ["Pacific/Chatham", "2099-12-01T10:00:00Z", "2099-12-01"],
    ["Pacific/Chatham", "2099-12-01T10:30:00Z", "2099-12-02"],
  ])("follows the workspace zone %s: %s is the day %s", async (zone, instant, day) => {
    const h = await home({});
    const [p] = h.posts as [Planted];
    await t.rows("UPDATE app.workspaces SET default_tz = $2 WHERE id = $1", [h.ws, zone]);
    const answer = await t.exec(keySeat(h.key, h.ws), SCHEDULE, [
      h.ws,
      p.post,
      null,
      instant.slice(0, 16).replace("T", " "),
      instant,
      p.version,
    ]);
    expect(answer.error).toBeUndefined();
    expect(await unitsOf(p)).toEqual([unit(h.policy, day)]);
  });
});

describe("a bounded agent under a workspace approval policy", () => {
  it.each([
    ["bounded", "scheduled"],
    ["supervised", "needs_approval"],
  ] as const)("a %s agent's post ends %s", async (mode, outcome) => {
    const h = await home({});
    const [p] = h.posts as [Planted];
    await t.admin(async (client) => {
      await client.query("UPDATE app.agent_policies SET mode = $2 WHERE id = $1", [h.policy, mode]);
      await plantPolicy(client, h.ws, {});
    });
    const answer = await sched(h, p, DAY(15));
    expect(answer.error).toBeUndefined();
    expect(answer.rows[0]).toMatchObject({ outcome });
  });
});

describe("a post over the cap", () => {
  it("is made, takes no unit, and opens one budget request that waits for a person", async () => {
    const h = await home({ cap: 2 });
    const [p] = h.posts as [Planted];
    await t.admin(async (client) => {
      await plantCounter(client, h.ws, h.policy, DAY(3), 2);
    });
    const answer = await sched(h, p, DAY(3));
    expect(answer.error).toBeUndefined();
    expect(answer.rows[0]).toMatchObject({ outcome: "needs_approval" });
    expect(await unitsOf(p)).toEqual([]);
    expect(await used(h, DAY(3))).toBe(2);
    expect(await budgetRequests(p)).toEqual([{ state: "open" }]);
  });

  it("applies a lowered cap to new posts only and keeps the units already held", async () => {
    const h = await home({ cap: 3, posts: 3 });
    const [a, b, c] = h.posts as [Planted, Planted, Planted];
    await sched(h, a, DAY(4));
    await sched(h, b, DAY(4));
    await t.rows("UPDATE app.agent_policies SET daily_post_cap = 1 WHERE id = $1", [h.policy]);
    expect(await used(h, DAY(4))).toBe(2);
    expect([await unitsOf(a), await unitsOf(b)]).toEqual([
      [unit(h.policy, DAY(4))],
      [unit(h.policy, DAY(4))],
    ]);
    await sched(h, c, DAY(4));
    expect(await unitsOf(c)).toEqual([]);
    expect(await used(h, DAY(4))).toBe(2);
  });
});

describe("a post with several variants", () => {
  it("keeps its unit through a partial unschedule and releases it with the last variant", async () => {
    const h = await home({ variants: 2 });
    const [p] = h.posts as [Planted];
    await sched(h, p, DAY(5));
    expect(await used(h, DAY(5))).toBe(1);
    const first = p.variants.slice(0, 1);
    expect((await t.exec(keySeat(h.key, h.ws), UNSCHEDULE, [h.ws, p.post, first])).error).toBeUndefined();
    expect(await used(h, DAY(5))).toBe(1);
    expect(await unitsOf(p)).toEqual([unit(h.policy, DAY(5))]);
    const rest = p.variants.slice(1);
    expect((await t.exec(keySeat(h.key, h.ws), UNSCHEDULE, [h.ws, p.post, rest])).error).toBeUndefined();
    expect(await used(h, DAY(5))).toBe(0);
    expect(await unitsOf(p)).toEqual([]);
  });

  it("moves its unit to the day of the earliest variant when the earliest one is rescheduled", async () => {
    const h = await home({ variants: 2 });
    const [p] = h.posts as [Planted];
    const [early, late] = p.variants as [string, string];
    await sched(h, p, DAY(6), [early]);
    await sched(h, p, DAY(9), [late]);
    expect(await unitsOf(p)).toEqual([unit(h.policy, DAY(6))]);
    const [local, instant] = at(DAY(12));
    const moved = await t.exec(keySeat(h.key, h.ws), RESCHEDULE, [
      h.ws,
      early,
      JSON.stringify({ local_due: local, due_tz: "UTC", due_at: instant }),
    ]);
    expect(moved.error).toBeUndefined();
    expect(await unitsOf(p)).toEqual([unit(h.policy, DAY(9))]);
    expect([await used(h, DAY(6)), await used(h, DAY(9)), await used(h, DAY(12))]).toEqual([0, 1, 0]);
  });

  it("moves its unit with a reschedule to another day and makes the post over budget when that day is full", async () => {
    const h = await home({ cap: 1, posts: 2 });
    const [a, b] = h.posts as [Planted, Planted];
    await sched(h, a, DAY(13));
    await sched(h, b, DAY(14));
    const [local, instant] = at(DAY(14));
    const blocked = await t.exec(keySeat(h.key, h.ws), RESCHEDULE, [
      h.ws,
      a.variants[0],
      JSON.stringify({ local_due: local, due_tz: "UTC", due_at: instant }),
    ]);
    expect(blocked.error).toBeUndefined();
    expect(await unitsOf(a)).toEqual([]);
    expect([await used(h, DAY(13)), await used(h, DAY(14))]).toEqual([0, 1]);
    expect(await budgetRequests(a)).toEqual([{ state: "open" }]);
  });
});

// The first of the two free slots of a queue that holds the channels of `posts`, three days ahead.
const firstSlot = () => {
  const first = new Date(Date.now() + 3 * 86_400_000);
  first.setUTCHours(9, 0, 0, 0);
  return first;
};
async function queueFor(h: Home, posts: Planted[]) {
  const queue = await t.admin(async (client) => {
    const q = (
      await client.query(
        "INSERT INTO app.queues (workspace_id, name, tz) VALUES ($1, 'budget-queue', 'UTC') RETURNING id",
        [h.ws],
      )
    ).rows[0].id as string;
    for (const post of posts)
      for (const variant of post.variants) {
        await client.query(
          `INSERT INTO app.queue_channels (workspace_id, queue_id, channel_id)
           SELECT workspace_id, $2, channel_id FROM app.post_variants WHERE id = $1 ON CONFLICT DO NOTHING`,
          [variant, q],
        );
      }
    return q;
  });
  const first = firstSlot();
  const second = new Date(first.getTime() + 3_600_000);
  return (p: Planted) =>
    t.exec(
      keySeat(h.key, h.ws),
      `SELECT * FROM app.allocate_queue_slot($1, $2, $3, 'slot', ARRAY[$5::timestamptz, $6::timestamptz], 0, $4)`,
      [h.ws, queue, p.post, p.version, first.toISOString(), second.toISOString()],
    );
}

describe("the next free slot of a queue", () => {
  it("takes a unit, and over the cap takes none and waits for a person", async () => {
    const h = await home({ cap: 1, posts: 2 });
    const [a, b] = h.posts as [Planted, Planted];
    const claim = await queueFor(h, [a, b]);
    expect((await claim(a)).error).toBeUndefined();
    expect((await unitsOf(a))[0]?.policy_id).toBe(h.policy);
    const over = await claim(b);
    expect(over.error?.message ?? "").not.toContain("agent_policy_required");
    expect(await unitsOf(b)).toEqual([]);
    expect(await budgetRequests(b)).toEqual([{ state: "open" }]);
    expect(await used(h, firstSlot().toISOString().slice(0, 10))).toBe(1);
  });
});

const keyTx = (h: Home) => openTx(t.pool("app"), keySeat(h.key, h.ws));

describe("two callers at the cap", () => {
  it("lets exactly one of two parallel schedules at cap minus one take the last unit", async () => {
    const h = await home({ cap: 3, posts: 2 });
    const [a, b] = h.posts as [Planted, Planted];
    await t.admin((client) => plantCounter(client, h.ws, h.policy, DAY(15), 2));
    const [local, instant] = at(DAY(15));
    const write = (client: Awaited<ReturnType<typeof keyTx>>, n: 1 | 2) => {
      const p = n === 1 ? a : b;
      return client.query(SCHEDULE, [h.ws, p.post, null, local, instant, p.version]);
    };
    const outcome = await holdThenRace(t.rows, await keyTx(h), await keyTx(h), write);
    expect(outcome.secondError).toBeUndefined();
    expect(await used(h, DAY(15))).toBe(3);
    expect([await unitsOf(a), await unitsOf(b)]).toEqual([[unit(h.policy, DAY(15))], []]);
    expect(await budgetRequests(b)).toEqual([{ state: "open" }]);
  });

  it("gives a unit freed by an unschedule to the schedule that waited for the cap", async () => {
    const h = await home({ cap: 1, posts: 2 });
    const [a, b] = h.posts as [Planted, Planted];
    await sched(h, a, DAY(16));
    const [local, instant] = at(DAY(16));
    const write = (client: Awaited<ReturnType<typeof keyTx>>, n: 1 | 2) =>
      n === 1
        ? client.query(UNSCHEDULE, [h.ws, a.post, null])
        : client.query(SCHEDULE, [h.ws, b.post, null, local, instant, b.version]);
    const outcome = await holdThenRace(t.rows, await keyTx(h), await keyTx(h), write);
    expect(outcome.secondError).toBeUndefined();
    expect(await used(h, DAY(16))).toBe(1);
    expect([await unitsOf(a), await unitsOf(b)]).toEqual([[], [unit(h.policy, DAY(16))]]);
  });
});

describe("an agent's work beside other changes", () => {
  it("holds back a change of the policy until what it allowed has ended", async () => {
    const h = await home({});
    const [p] = h.posts as [Planted];
    await sched(h, p, DAY(16));
    const write = (client: Awaited<ReturnType<typeof keyTx>>, n: 1 | 2) =>
      n === 1
        ? client.query(UNSCHEDULE, [h.ws, p.post, null])
        : client.query(
            "SELECT * FROM app.save_agent_policy($1, $2, 'bounded', 0, '{create_draft}'::text[], $3, $4, 1)",
            [h.ws, h.policy, requestId(), IP],
          );
    const admin = await openTx(t.pool("app"), seat(U.admin, h.ws));
    const outcome = await holdThenRace(t.rows, await keyTx(h), admin, write, 4_000);
    expect(outcome.secondError).toBeUndefined();
  });

  it("serialises two reschedules over the same two days without a deadlock", async () => {
    const h = await home({ cap: 3, posts: 2 });
    const [a, b] = h.posts as [Planted, Planted];
    await sched(h, a, DAY(17));
    await sched(h, b, DAY(18));
    const move = (client: Awaited<ReturnType<typeof keyTx>>, n: 1 | 2) => {
      const [local, instant] = at(n === 1 ? DAY(18) : DAY(17));
      const p = n === 1 ? a : b;
      return client.query(RESCHEDULE, [
        h.ws,
        p.variants[0],
        JSON.stringify({ local_due: local, due_tz: "UTC", due_at: instant }),
      ]);
    };
    const outcome = await holdThenRace(t.rows, await keyTx(h), await keyTx(h), move);
    expect(outcome.secondError).toBeUndefined();
    expect([await used(h, DAY(17)), await used(h, DAY(18))]).toEqual([1, 1]);
  });
});

describe("admission against a budget decision", () => {
  it("does not let admission pass a post whose budget request is being decided, and admits it once", async () => {
    const h = await home({ cap: 1, posts: 2 });
    const [a, b] = h.posts as [Planted, Planted];
    await sched(h, a, DAY(19));
    const over = await sched(h, b, DAY(19));
    const request = over.rows[0]?.request_id as string;
    expect(request).toBeTruthy();
    await t.rows("UPDATE app.post_variants SET due_at = now() - interval '1 minute' WHERE post_id = $1", [
      b.post,
    ]);
    const ops = async () =>
      (
        await t.rows("SELECT count(*)::int AS n FROM app.operations WHERE variant_id = $1", [b.variants[0]])
      )[0]?.n;
    const admit = "SELECT * FROM app.admit_due_targets(500, $1::jsonb)";
    const owner = await openTx(t.pool("app"), seat(U.owner, h.ws));
    const worker = await openTx(t.pool("worker"), LEDGER);
    try {
      await owner.query("SELECT * FROM app.decide_budget_request($1, $2, 'approve', $3, $4)", [
        h.ws,
        request,
        requestId(),
        IP,
      ]);
      await worker.query(admit, [FACTS]);
      await worker.query("COMMIT");
      expect(await ops()).toBe(0);
      await owner.query("COMMIT");
    } finally {
      await owner.query("ROLLBACK");
      owner.release();
      await worker.query("ROLLBACK");
      worker.release();
    }
    await t.exec(LEDGER, admit, [FACTS], "worker");
    expect(await ops()).toBe(1);
    // The day is that of the time the channel was moved to above.
    expect(await unitsOf(b)).toEqual([unit(h.policy, await today(h.ws))]);
  });
});

const endOf = (p: Planted) =>
  t.rows(
    `SELECT p.status, v.schedule_state, x.state, x.kind, x.closed_reason FROM app.posts p
     JOIN app.post_variants v ON v.post_id = p.id JOIN app.approval_requests x ON x.post_id = p.id
     WHERE p.id = $1`,
    [p.post],
  );

const DECIDE = "SELECT * FROM app.decide_budget_request($1, $2, $3, $4, $5)";
// A cap of one, the one unit taken by the first post and the second over it, with its budget request open.
async function over() {
  const h = await home({ cap: 1, posts: 2 });
  const [a, b] = h.posts as [Planted, Planted];
  await sched(h, a, DAY(21));
  const answer = await sched(h, b, DAY(21));
  return { h, a, b, request: answer.rows[0]?.request_id as string };
}
const decide = (who: string, w: Awaited<ReturnType<typeof over>>, decision: string, request = w.request) =>
  t.exec(seat(who, w.h.ws), DECIDE, [w.h.ws, request, decision, requestId(), IP]);
const decisionsOf = (request: string) =>
  t.rows("SELECT decider_kind, decider_id FROM app.approval_decisions WHERE request_id = $1", [request]);

describe("the decision of a budget request", () => {
  it("lets an approving Admin give the post a unit over the cap", async () => {
    const w = await over();
    expect((await decide(U.admin, w, "approve")).error).toBeUndefined();
    expect(await unitsOf(w.b)).toEqual([unit(w.h.policy, DAY(21))]);
    expect(await used(w.h, DAY(21))).toBe(2);
    expect(await decisionsOf(w.request)).toEqual([{ decider_kind: "member", decider_id: U.admin }]);
  });

  it("records owner_budget_override when a solo Owner decides with no other Admin", async () => {
    const w = await over();
    await t.rows("DELETE FROM app.workspace_members WHERE workspace_id = $1 AND user_id <> $2", [
      w.h.ws,
      U.owner,
    ]);
    expect((await decide(U.owner, w, "approve")).error).toBeUndefined();
    expect(await decisionsOf(w.request)).toEqual([
      { decider_kind: "owner_budget_override", decider_id: U.owner },
    ]);
  });
});

describe("the undo of a solo Owner's decision over a budget", () => {
  it("lets the solo Owner who decided, and nobody else, undo that decision", async () => {
    const w = await over();
    await t.rows(
      `UPDATE app.workspace_members SET status = 'suspended'
       WHERE workspace_id = $1 AND user_id <> $2`,
      [w.h.ws, U.owner],
    );
    expect((await decide(U.owner, w, "approve")).error).toBeUndefined();
    await t.rows("UPDATE app.workspace_members SET status = 'active' WHERE workspace_id = $1", [w.h.ws]);
    const undoAs = (who: string) => t.exec(seat(who, w.h.ws), UNDO, [w.h.ws, w.request, requestId(), IP]);
    const untilOf = async (who: string) => {
      const [row] = (await t.exec(seat(who, w.h.ws), VIEW, [w.h.ws, w.request])).rows;
      return (row as { view: { undo_until: string | null } }).view.undo_until;
    };
    expect([(await untilOf(U.owner)) !== null, await untilOf(U.admin)]).toEqual([true, null]);
    expect((await undoAs(U.admin)).error?.message).toContain("not_decider");
    expect((await undoAs(U.owner)).error).toBeUndefined();
    expect(await unitsOf(w.b)).toEqual([]);
  });
});

describe("a budget request that is refused or not found", () => {
  it("leaves the post unscheduled with its reason when the request is refused", async () => {
    const w = await over();
    expect((await decide(U.admin, w, "reject")).error).toBeUndefined();
    expect(await unitsOf(w.b)).toEqual([]);
    expect(await used(w.h, DAY(21))).toBe(1);
    expect(await endOf(w.b)).toEqual([
      {
        status: "draft",
        schedule_state: "draft",
        state: "changes_requested",
        kind: "budget",
        closed_reason: "rejected",
      },
    ]);
  });

  it("answers not-found for the request of another workspace and changes nothing", async () => {
    const mine = await over();
    const foreign = await over();
    const answer = await t.exec(seat(U.owner, mine.h.ws), DECIDE, [
      mine.h.ws,
      foreign.request,
      "approve",
      requestId(),
      IP,
    ]);
    expect(answer.error?.code).toBe("42501");
    expect(await decisionsOf(foreign.request)).toEqual([]);
    expect(await unitsOf(foreign.b)).toEqual([]);
  });
});

describe("a budget approval does not replace the approval policy", () => {
  it("sends the over-cap post of a marked person's direct agent on to the policy's first step", async () => {
    const h = await home({ cap: 1 });
    const [p] = h.posts as [Planted];
    await t.admin(async (client) => {
      await plantPolicy(client, h.ws, {});
      await markNeedsApproval(client, h.ws, U.editor);
      await plantCounter(client, h.ws, h.policy, DAY(23), 1);
    });
    const request = (await sched(h, p, DAY(23))).rows[0]?.request_id as string;
    const decided = await t.exec(seat(U.admin, h.ws), DECIDE, [h.ws, request, "approve", requestId(), IP]);
    expect(decided.error).toBeUndefined();
    await t.rows("UPDATE app.post_variants SET due_at = now() - interval '1 minute' WHERE post_id = $1", [
      p.post,
    ]);
    await t.exec(LEDGER, "SELECT * FROM app.admit_due_targets(500, $1::jsonb)", [FACTS], "worker");
    const open = await t.rows(
      "SELECT kind, current_step FROM app.approval_requests WHERE post_id = $1 AND state = 'open'",
      [p.post],
    );
    const operations = await t.rows("SELECT 1 FROM app.operations WHERE variant_id = $1", [p.variants[0]]);
    expect([open, operations.length]).toEqual([[{ kind: "publish", current_step: 1 }], 0]);
  });
});

describe("the Owner's notice of a budget request", () => {
  const events = (request: string) =>
    t.rows(
      "SELECT id, type, payload ->> 'kind' AS kind FROM app.outbox WHERE payload ->> 'request_id' = $1 ORDER BY id",
      [request],
    );

  it("is one outbox event and one notification of its kind for each Owner and Admin, and none for a replayed schedule", async () => {
    const h = await home({ cap: 1, posts: 2 });
    // An organization Admin whose workspace seat is only Viewer holds the admin codes all the same.
    await t.admin((client) =>
      client.query(
        `INSERT INTO app.workspace_members (workspace_id, user_id, role_id)
         SELECT $1, $2, id FROM app.roles WHERE workspace_id IS NULL AND key = 'viewer'`,
        [h.ws, U.viewerOrgAdmin],
      ),
    );
    const [a, b] = h.posts as [Planted, Planted];
    await sched(h, a, DAY(22));
    const request = (await sched(h, b, DAY(22))).rows[0]?.request_id as string;
    await sched(h, b, DAY(22));
    const [event, ...rest] = await events(request);
    expect(rest).toEqual([]);
    expect([event?.type, event?.kind]).toEqual(["approval.requested", "budget"]);
    const written = await t.exec(
      LEDGER,
      "SELECT app.notification_fan_out($1, $2, $3, $4::jsonb) AS written",
      [
        "approval.requested",
        event?.id,
        h.ws,
        JSON.stringify({ request_id: request, post_id: b.post, kind: "budget" }),
      ],
      "worker",
    );
    expect(written.error).toBeUndefined();
    const told = await t.rows("SELECT user_id, kind FROM app.notifications WHERE source_outbox_id = $1", [
      event?.id,
    ]);
    expect(told.map((row) => `${row.kind} ${row.user_id}`).sort()).toEqual(
      [U.owner, U.admin, U.viewerOrgAdmin].map((user) => `agent_budget_request ${user}`).sort(),
    );
  });
});

// A post is taken up to the margin before its time: from then until a worker takes it, nothing has left.
async function admittedAhead() {
  const h = await home({});
  const [p] = h.posts as [Planted];
  const soon = new Date(Date.now() + 200_000).toISOString();
  const args = [h.ws, p.post, null, soon.slice(0, 19), soon, p.version];
  expect((await t.exec(keySeat(h.key, h.ws), SCHEDULE, args)).error).toBeUndefined();
  await t.admit();
  expect(await sendsOf(p)).toEqual(["pending"]);
  return { h, p, day: (await unitsOf(p))[0]?.day as string };
}
const sendsOf = async (p: Planted) =>
  (
    await t.rows(
      `SELECT o.state FROM app.operations o JOIN app.post_variants v ON v.id = o.variant_id WHERE v.post_id = $1`,
      [p.post],
    )
  ).map((row) => row.state as string);
const STOPS = {
  unschedule: (h: Home, p: Planted) => [UNSCHEDULE, [h.ws, p.post, null]] as const,
  delete: (h: Home, p: Planted) =>
    ["SELECT app.post_discard($1, $2, $3)", [h.ws, p.post, p.version]] as const,
};
// The send becomes due and a worker takes it.
async function taken(p: Planted) {
  await t.admin(async (client) => {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query(
      `UPDATE app.operations o SET due_at = now(), next_attempt_at = now() FROM app.post_variants v
       WHERE v.id = o.variant_id AND v.post_id = $1`,
      [p.post],
    );
    await client.query("COMMIT");
  });
}
const claim = () =>
  t.exec(LEDGER, "SELECT * FROM app.claim_operations('publish.approval-floor', 500, 'w1')", [], "worker");

const EDIT = "SELECT * FROM app.post_edit($1, $2, $3, $4::jsonb, $5, $6::jsonb, $7, $8)";
const anotherAgent = (h: Home, cap = 3) =>
  t.admin((client) =>
    plantAgent(client, {
      ws: h.ws,
      createdBy: U.editor,
      scopes: ["posts:schedule", "drafts:create"],
      policy: { mode: "bounded", cap },
    }),
  );

describe("a send admitted ahead of its time that no worker has taken", () => {
  it.each(
    (["unschedule", "delete"] as const).flatMap((stop) =>
      (["another agent", "a person who may not resolve"] as const).map((who) => [stop, who] as const),
    ),
  )("is not %s-d by %s", async (stop, who) => {
    const { h, p } = await admittedAhead();
    const by = who === "another agent" ? keySeat((await anotherAgent(h)).key, h.ws) : seat(U.editor, h.ws);
    const [sql, params] = STOPS[stop](h, p);
    expect((await t.exec(by, sql, [...params])).error?.message).toContain("publish_resolve_needed");
    expect(await sendsOf(p)).toEqual(["pending"]);
  });

  it.each(["unschedule", "delete"] as const)("is out of reach of another workspace's %s", async (stop) => {
    const { h, p } = await admittedAhead();
    const other = await home({});
    // Their own workspace with this post's id.
    const [sql, params] = STOPS[stop]({ ...h, ws: other.ws }, p);
    expect((await t.exec(seat(U.admin, other.ws), sql, [...params])).error?.code).toBe("42501");
    expect(await sendsOf(p)).toEqual(["pending"]);
  });
});

describe("what may still be done with a send admitted ahead of its time", () => {
  it("refuses an edit", async () => {
    const { h, p } = await admittedAhead();
    const [variant] = await t.rows("SELECT channel_id FROM app.post_variants WHERE post_id = $1", [p.post]);
    const snapshot = {
      draft: { variants: [{ channel_id: variant?.channel_id, locale: null, text: "new" }] },
    };
    const params = [h.ws, p.post, p.version, JSON.stringify(snapshot), Buffer.alloc(32), "{}", null, null];
    expect((await t.exec(seat(U.admin, h.ws), EDIT, params)).error?.message).toContain("post_in_flight");
  });

  it("makes exactly one send when it is scheduled again after the cancel", async () => {
    const { h, p } = await admittedAhead();
    expect((await t.exec(keySeat(h.key, h.ws), UNSCHEDULE, [h.ws, p.post, null])).error).toBeUndefined();
    const soon = new Date(Date.now() + 200_000).toISOString();
    const args = [h.ws, p.post, null, soon.slice(0, 19), soon, p.version];
    expect((await t.exec(keySeat(h.key, h.ws), SCHEDULE, args)).error).toBeUndefined();
    await t.admit();
    await t.admit();
    expect((await sendsOf(p)).sort()).toEqual(["cancelled", "pending"]);
  });

  it.each(
    (["unschedule", "delete"] as const).flatMap((stop) =>
      (["the agent that wrote it", "a person"] as const).map((who) => [stop, who] as const),
    ),
  )("is cancelled by %s from %s, never goes out, and gives the budget back", async (stop, who) => {
    const { h, p, day } = await admittedAhead();
    // The agent's post is another author's to the person: they need the right to resolve sends.
    const by = who === "a person" ? seat(U.admin, h.ws) : keySeat(h.key, h.ws);
    const [sql, params] = STOPS[stop](h, p);
    expect((await t.exec(by, sql, [...params])).error).toBeUndefined();
    expect(await sendsOf(p)).toEqual(["cancelled"]);
    await taken(p);
    await claim();
    expect(await sendsOf(p)).toEqual(["cancelled"]);
    expect(await used(h, day)).toBe(0);
  });
});

describe("a worker and a cancel of a send admitted ahead of its time", () => {
  it.each(["unschedule", "delete"] as const)(
    "is left to go out, and %s is refused, once a worker took it",
    async (stop) => {
      const { h, p, day } = await admittedAhead();
      await taken(p);
      await claim();
      const [sql, params] = STOPS[stop](h, p);
      expect((await t.exec(seat(U.admin, h.ws), sql, [...params])).error?.message).toContain(
        "post_in_flight",
      );
      expect(await sendsOf(p)).toEqual(["claimed"]);
      expect(await used(h, day)).toBe(1);
    },
  );

  it("goes to one side only when an unschedule and the claim run at once", async () => {
    const { h, p } = await admittedAhead();
    await taken(p);
    const [stopped] = await Promise.all([
      t.exec(seat(U.admin, h.ws), UNSCHEDULE, [h.ws, p.post, null]),
      claim(),
    ]);
    expect(await sendsOf(p)).toEqual([stopped.error ? "claimed" : "cancelled"]);
  });
});

// A draft a person wrote, with `variants` targets.
async function personsPost(h: Home, variants = 1): Promise<Planted> {
  return t.admin(async (client) => {
    const channels = [];
    for (let c = 0; c < variants; c++) channels.push(await plantChannel(client, h.ws));
    return plantPost(client, h.ws, { author: U.editor, state: "draft", channels });
  });
}
const send = (ctx: TenantCtx, h: Home, p: Planted, day: string, variants: string[] | null = null) => {
  const [local, instant] = at(day);
  return t.exec(ctx, SCHEDULE, [h.ws, p.post, variants, local, instant, p.version]);
};
const move = (ctx: TenantCtx, h: Home, variant: string, day: string, more: object = {}) => {
  const [local, instant] = at(day);
  const to = JSON.stringify({ local_due: local, due_tz: "UTC", due_at: instant, ...more });
  return t.exec(ctx, RESCHEDULE, [h.ws, variant, to]);
};
const usedBy = (policy: string | null, day: string) =>
  t.admin((client) => usedOn(client, policy as string, day));
const statesOf = async (p: Planted) => {
  const states = new Map(
    (await t.rows("SELECT id, schedule_state FROM app.post_variants WHERE post_id = $1", [p.post])).map(
      (row) => [row.id as string, row.schedule_state as string],
    ),
  );
  return p.variants.map((variant) => states.get(variant));
};
// A target as the ledger leaves it once its send has left or may have left.
const wentOut = (variant: string, set: string) =>
  t.admin((client) =>
    client.query(
      `BEGIN; SET LOCAL session_replication_role = replica;
       UPDATE app.post_variants SET ${set} WHERE id = '${variant}'; COMMIT;`,
    ),
  );
const PUBLISHED = "schedule_state = 'settled', published_at = now(), external_id = 'sent-1'";
const UNDO = "SELECT app.undo_approval_decision($1, $2, $3, $4)";
const VIEW = "SELECT app.approval_request_view($1, $2) AS view";

describe("the agent that sends a post out", () => {
  it.each([
    ["a schedule", (ctx: TenantCtx, h: Home, p: Planted) => send(ctx, h, p, DAY(2))],
    [
      "a publish now",
      (ctx: TenantCtx, h: Home, p: Planted) =>
        t.exec(ctx, "SELECT * FROM app.post_publish_now($1, $2, NULL, $3)", [h.ws, p.post, p.version]),
    ],
  ])("with a cap of nothing waits for a person after %s of a person's draft", async (_door, out) => {
    const h = await home({});
    const b = await anotherAgent(h, 0);
    const p = await personsPost(h);
    const answer = await out(keySeat(b.key, h.ws), h, p);
    expect(answer.error).toBeUndefined();
    expect(answer.rows[0]).toMatchObject({ outcome: "needs_approval" });
    expect(await budgetRequests(p)).toEqual([{ state: "open" }]);
    const request = answer.rows[0]?.request_id as string;
    const decided = await t.exec(seat(U.admin, h.ws), DECIDE, [h.ws, request, "approve", requestId(), IP]);
    expect(decided.error).toBeUndefined();
    expect((await unitsOf(p)).map((u) => u.policy_id)).toEqual([b.policy]);
  });

  it("with a cap of nothing puts its words in a person's draft and cannot schedule them", async () => {
    const h = await home({});
    const b = await anotherAgent(h, 0);
    const p = await personsPost(h);
    const [variant] = await t.rows("SELECT channel_id FROM app.post_variants WHERE post_id = $1", [p.post]);
    const words = {
      channel_id: variant?.channel_id,
      locale: null,
      post_type: "text",
      text: "the agent's words",
    };
    const snapshot = { draft: { variants: [{ ...words, parts: [], settings: {}, media: [] }] } };
    const save = [h.ws, p.post, p.version, JSON.stringify(snapshot), Buffer.alloc(32, 7)];
    const saved = await t.exec(
      keySeat(b.key, h.ws),
      "SELECT * FROM app.post_save($1, $2, $3, $4::jsonb, $5)",
      save,
    );
    expect(saved.error).toBeUndefined();
    const [now] = await t.rows("SELECT current_version_id FROM app.posts WHERE id = $1", [p.post]);
    const written = { ...p, version: now?.current_version_id as string };
    const answer = await send(keySeat(b.key, h.ws), h, written, DAY(2));
    expect(answer.error).toBeUndefined();
    expect(answer.rows[0]).toMatchObject({ outcome: "needs_approval" });
    expect(await statesOf(p)).not.toContain("scheduled");
    expect(await budgetRequests(p)).toEqual([{ state: "open" }]);
  });
});

describe("which agent a sent or moved post counts for", () => {
  it("belongs to the agent that sent the channel last, and a move changes no owner", async () => {
    const h = await home({});
    const b = await anotherAgent(h);
    const [p] = h.posts as [Planted];
    const [variant] = p.variants as [string];
    expect((await send(keySeat(b.key, h.ws), h, p, DAY(2))).error).toBeUndefined();
    expect([await used(h, DAY(2)), await usedBy(b.policy, DAY(2))]).toEqual([0, 1]);
    expect((await move(keySeat(h.key, h.ws), h, variant, DAY(3))).error).toBeUndefined();
    expect(await unitsOf(p)).toEqual([unit(b.policy, DAY(3))]);
    expect((await send(keySeat(h.key, h.ws), h, p, DAY(3))).error).toBeUndefined();
    expect(await unitsOf(p)).toEqual([unit(h.policy, DAY(3))]);
    expect([await used(h, DAY(3)), await usedBy(b.policy, DAY(3))]).toEqual([1, 0]);
  });

  it.each([
    ["only the other channel leaves the agent its unit", 1, true],
    ["every channel leaves the agent none", 0, false],
  ])("a person's send of %s", async (_what, from, stays) => {
    const h = await home({});
    const b = await anotherAgent(h);
    const p = await personsPost(h, 2);
    await send(keySeat(b.key, h.ws), h, p, DAY(4), p.variants.slice(0, 1));
    expect(await usedBy(b.policy, DAY(4))).toBe(1);
    expect((await send(seat(U.editor, h.ws), h, p, DAY(5), p.variants.slice(from))).error).toBeUndefined();
    expect((await unitsOf(p)).map((u) => u.policy_id)).toEqual(stays ? [b.policy] : []);
    expect(await usedBy(b.policy, DAY(4))).toBe(stays ? 1 : 0);
  });

  // A guard of the rows above: a move is no send.
  it("is nobody when an agent only moves a post a person sent", async () => {
    const h = await home({});
    const b = await anotherAgent(h, 0);
    const p = await personsPost(h);
    await send(seat(U.editor, h.ws), h, p, DAY(6));
    expect((await move(keySeat(b.key, h.ws), h, p.variants[0] as string, DAY(7))).error).toBeUndefined();
    expect(await unitsOf(p)).toEqual([]);
    expect(await budgetRequests(p)).toEqual([]);
  });
});

describe("a second agent that sends on", () => {
  it("asks a person when another agent over its cap sends on, and leaves the first agent its unit", async () => {
    const h = await home({ variants: 2 });
    const b = await anotherAgent(h, 0);
    const [p] = h.posts as [Planted];
    await sched(h, p, DAY(2), p.variants.slice(0, 1));
    const answer = await send(keySeat(b.key, h.ws), h, p, DAY(2), p.variants.slice(1));
    expect(answer.error).toBeUndefined();
    expect(answer.rows[0]).toMatchObject({ outcome: "needs_approval" });
    expect(await unitsOf(p)).toEqual([unit(h.policy, DAY(2))]);
    expect([await used(h, DAY(2)), await usedBy(b.policy, DAY(2))]).toEqual([1, 0]);
  });

  it("takes one unit when two agents send the same channel at the same time", async () => {
    const h = await home({});
    const b = await anotherAgent(h);
    const c = await anotherAgent(h);
    const p = await personsPost(h);
    const [local, instant] = at(DAY(8));
    const outcome = await holdThenRace(
      t.rows,
      await openTx(t.pool("app"), keySeat(b.key, h.ws)),
      await openTx(t.pool("app"), keySeat(c.key, h.ws)),
      (client) => client.query(SCHEDULE, [h.ws, p.post, null, local, instant, p.version]),
    );
    expect(outcome.secondError).toBeUndefined();
    expect((await usedBy(b.policy, DAY(8))) + (await usedBy(c.policy, DAY(8)))).toBe(1);
  });

  it("takes one unit each when two agents send a channel each at the same time", async () => {
    const h = await home({});
    const b = await anotherAgent(h);
    const c = await anotherAgent(h);
    const p = await personsPost(h, 2);
    const [local, instant] = at(DAY(8));
    const outcome = await holdThenRace(
      t.rows,
      await openTx(t.pool("app"), keySeat(b.key, h.ws)),
      await openTx(t.pool("app"), keySeat(c.key, h.ws)),
      (client, n) => client.query(SCHEDULE, [h.ws, p.post, [p.variants[n - 1]], local, instant, p.version]),
    );
    expect(outcome.secondError).toBeUndefined();
    expect([await usedBy(b.policy, DAY(8)), await usedBy(c.policy, DAY(8))]).toEqual([1, 1]);
  });
});

describe("the unit of a post that has begun to go out", () => {
  it.each([
    [
      "published",
      "the other channel is unscheduled",
      PUBLISHED,
      (h: Home, p: Planted) => t.exec(keySeat(h.key, h.ws), UNSCHEDULE, [h.ws, p.post, p.variants.slice(1)]),
    ],
    [
      "in progress",
      "the other channel moves to another day",
      "schedule_state = 'in_progress'",
      (h: Home, p: Planted) => move(keySeat(h.key, h.ws), h, p.variants[1] as string, DAY(10)),
    ],
    [
      "held",
      "the other channel is unscheduled",
      "schedule_state = 'held'",
      (h: Home, p: Planted) => t.exec(keySeat(h.key, h.ws), UNSCHEDULE, [h.ws, p.post, p.variants.slice(1)]),
    ],
  ])("stays on its day when one channel is %s and %s", async (_state, _then, set, act) => {
    const h = await home({ variants: 2 });
    const [p] = h.posts as [Planted];
    await sched(h, p, DAY(9));
    await wentOut(p.variants[0] as string, set);
    expect((await act(h, p)).error).toBeUndefined();
    expect(await unitsOf(p)).toEqual([unit(h.policy, DAY(9))]);
    expect([await used(h, DAY(9)), await used(h, DAY(10))]).toEqual([1, 0]);
  });
});

describe("the next channel of a post that has begun to go out", () => {
  async function firstWentOut() {
    const h = await home({ variants: 2 });
    const [p] = h.posts as [Planted];
    await sched(h, p, DAY(11), p.variants.slice(0, 1));
    await wentOut(p.variants[0] as string, PUBLISHED);
    return { h, p, rest: p.variants.slice(1) };
  }

  it("takes no second unit when the same agent schedules the next channel", async () => {
    const { h, p, rest } = await firstWentOut();
    expect((await sched(h, p, DAY(12), rest)).rows[0]).toMatchObject({ outcome: "scheduled" });
    expect(await unitsOf(p)).toEqual([unit(h.policy, DAY(11))]);
    expect([await used(h, DAY(11)), await used(h, DAY(12))]).toEqual([1, 0]);
  });

  it("is not another agent's to send on: a person is asked, and approving gives it a unit of its own", async () => {
    const { h, p, rest } = await firstWentOut();
    const b = await anotherAgent(h, 0);
    const answer = await send(keySeat(b.key, h.ws), h, p, DAY(12), rest);
    expect(answer.error).toBeUndefined();
    expect(answer.rows[0]).toMatchObject({ outcome: "needs_approval" });
    expect(await budgetRequests(p)).toEqual([{ state: "open" }]);
    const request = answer.rows[0]?.request_id as string;
    const decided = await t.exec(seat(U.admin, h.ws), DECIDE, [h.ws, request, "approve", requestId(), IP]);
    expect(decided.error).toBeUndefined();
    expect((await statesOf(p))[1]).toBe("scheduled");
    expect([await used(h, DAY(11)), await usedBy(b.policy, DAY(12))]).toEqual([1, 1]);
    expect(await unitsOf(p)).toEqual([unit(h.policy, DAY(11)), unit(b.policy, DAY(12))]);
  });
});

describe("a budget request a person overtakes or takes back", () => {
  it("is closed when a person sends the post, which it no longer holds", async () => {
    const h = await home({});
    const b = await anotherAgent(h, 0);
    const p = await personsPost(h);
    await send(keySeat(b.key, h.ws), h, p, DAY(21));
    expect((await send(seat(U.admin, h.ws), h, p, DAY(21))).error).toBeUndefined();
    expect(await budgetRequests(p)).toEqual([{ state: "withdrawn" }]);
    await t.rows("UPDATE app.post_variants SET due_at = now() - interval '1 minute' WHERE post_id = $1", [
      p.post,
    ]);
    await t.exec(LEDGER, "SELECT * FROM app.admit_due_targets(500, $1::jsonb)", [FACTS], "worker");
    expect(await sendsOf(p)).toEqual(["pending"]);
  });

  it("waits again after its approval is undone, and the unit comes back", async () => {
    const w = await over();
    await decide(U.admin, w, "approve");
    const undone = await t.exec(seat(U.admin, w.h.ws), UNDO, [w.h.ws, w.request, requestId(), IP]);
    expect(undone.error).toBeUndefined();
    expect(await statesOf(w.b)).toEqual(["needs_approval"]);
    expect(await unitsOf(w.b)).toEqual([]);
    expect(await used(w.h, DAY(21))).toBe(1);
    expect(await budgetRequests(w.b)).toEqual([{ state: "open" }]);
  });

  it("is closed when the agent's own later send takes a unit, and the channel goes out", async () => {
    const h = await home({});
    const b = await anotherAgent(h, 1);
    const p = await personsPost(h);
    await t.admin((client) => plantCounter(client, h.ws, b.policy as string, DAY(3), 1));
    expect((await send(keySeat(b.key, h.ws), h, p, DAY(3))).rows[0]).toMatchObject({
      outcome: "needs_approval",
    });
    expect((await send(keySeat(b.key, h.ws), h, p, DAY(4))).rows[0]).toMatchObject({ outcome: "scheduled" });
    expect(await budgetRequests(p)).toEqual([{ state: "withdrawn" }]);
    await comeDue(p.post);
    expect(await sendsOf(p)).toEqual(["pending"]);
  });
});

describe("the undo of an approved budget request", () => {
  const LATER = {
    "is still open": async () => undefined,
    "was withdrawn by an unschedule": async (h: Home, p: Planted) => {
      // The Admin who approved the budget is who the policy's request is asked for.
      expect((await t.exec(seat(U.admin, h.ws), UNSCHEDULE, [h.ws, p.post, null])).error).toBeUndefined();
    },
    "was refused": async (_h: Home, p: Planted) => {
      await t.rows(
        `UPDATE app.approval_requests SET state = 'changes_requested', closed_reason = 'rejected'
         WHERE post_id = $1 AND kind = 'publish'`,
        [p.post],
      );
    },
  };

  it.each(Object.keys(LATER) as (keyof typeof LATER)[])(
    "cannot be undone once the policy has asked in its turn, when that request %s",
    async (end) => {
      const h = await home({ cap: 0 });
      const [p] = h.posts as [Planted];
      await t.admin(async (client) => {
        await plantPolicy(client, h.ws, {});
        await markNeedsApproval(client, h.ws, U.editor);
      });
      const request = (await sched(h, p, DAY(23))).rows[0]?.request_id as string;
      const decided = await t.exec(seat(U.admin, h.ws), DECIDE, [h.ws, request, "approve", requestId(), IP]);
      expect(decided.error).toBeUndefined();
      await LATER[end](h, p);
      const undone = await t.exec(seat(U.admin, h.ws), UNDO, [h.ws, request, requestId(), IP]);
      expect(undone.error?.message ?? "undone").toContain("request_replaced");
    },
  );
});

// A person's post of two channels, the first scheduled by the person, the second sent by an agent with a cap of nothing.
async function halfHeld() {
  const h = await home({});
  const b = await anotherAgent(h, 0);
  const p = await personsPost(h, 2);
  const [first, second] = p.variants as [string, string];
  await send(seat(U.editor, h.ws), h, p, DAY(22), [first]);
  const asked = await send(keySeat(b.key, h.ws), h, p, DAY(22), [second]);
  return { h, b, p, first, second, request: asked.rows[0]?.request_id as string };
}
const comeDue = async (post: string) => {
  await t.rows("UPDATE app.post_variants SET due_at = now() - interval '1 minute' WHERE post_id = $1", [
    post,
  ]);
  await t.exec(LEDGER, "SELECT * FROM app.admit_due_targets(500, $1::jsonb)", [FACTS], "worker");
};
const admittedOf = async (variant: string) =>
  (await t.rows("SELECT count(*)::int AS n FROM app.operations WHERE variant_id = $1", [variant]))[0]?.n;

describe("a budget request beside a channel it does not name", () => {
  it("lets that channel be sent at its time, and holds the one it names", async () => {
    const w = await halfHeld();
    expect(w.request).toBeTruthy();
    await comeDue(w.p.post);
    expect([await admittedOf(w.first), await admittedOf(w.second)]).toEqual([1, 0]);
    expect((await statesOf(w.p))[1]).toBe("needs_approval");
  });

  it("holds the one it names also after its approval was undone", async () => {
    const w = await halfHeld();
    const decided = await t.exec(seat(U.admin, w.h.ws), DECIDE, [
      w.h.ws,
      w.request,
      "approve",
      requestId(),
      IP,
    ]);
    expect(decided.error).toBeUndefined();
    const undone = await t.exec(seat(U.admin, w.h.ws), UNDO, [w.h.ws, w.request, requestId(), IP]);
    expect(undone.error).toBeUndefined();
    await comeDue(w.p.post);
    expect([await admittedOf(w.first), await admittedOf(w.second)]).toEqual([1, 0]);
  });
});

const revoke = (h: Home) =>
  t.exec(seat(U.owner, h.ws), "SELECT app.revoke_api_key($1, $2, $3)", [h.key, requestId(), IP]);

describe("closing an agent's request beside what others wait for", () => {
  it("leaves a person's open request and its channel waiting when the agent is revoked", async () => {
    const h = await home({});
    const p = await personsPost(h, 2);
    const [sent, waiting] = p.variants as [string, string];
    await wentOut(sent, PUBLISHED);
    await wentOut(waiting, "schedule_state = 'needs_approval'");
    await t.admin(async (client) => {
      const { policy, plan } = await plantPolicy(client, h.ws, {});
      const ask = (kind: string, variant: string, requestedBy: string) =>
        plantRequest(client, h.ws, {
          planted: { ...p, variants: [variant], channels: [] },
          policy,
          plan,
          kind,
          requestedBy,
        });
      await ask("publish", waiting, U.editor);
      const theirs = await ask("edit", sent, h.key);
      await client.query("UPDATE app.approval_requests SET agent_policy_id = $2 WHERE id = $1", [
        theirs,
        h.policy,
      ]);
    });
    expect((await revoke(h)).error).toBeUndefined();
    const requests = await t.rows(
      "SELECT kind, state FROM app.approval_requests WHERE post_id = $1 ORDER BY kind",
      [p.post],
    );
    expect(requests).toEqual([
      { kind: "edit", state: "withdrawn" },
      { kind: "publish", state: "open" },
    ]);
    expect(await statesOf(p)).toEqual(["settled", "needs_approval"]);
  });

  it.each(["revoke", "reject"])(
    "drafts only the waiting channel of a post that has begun to go out, after a %s",
    async (how) => {
      const h = await home({ cap: 0, variants: 2 });
      const [p] = h.posts as [Planted];
      await wentOut(p.variants[0] as string, PUBLISHED);
      const request = (await sched(h, p, DAY(13), p.variants.slice(1))).rows[0]?.request_id as string;
      const answer =
        how === "revoke"
          ? await revoke(h)
          : await t.exec(seat(U.admin, h.ws), DECIDE, [h.ws, request, "reject", requestId(), IP]);
      expect(answer.error).toBeUndefined();
      expect(await statesOf(p)).toEqual(["settled", "draft"]);
      expect(await t.rows("SELECT status FROM app.posts WHERE id = $1", [p.post])).toEqual([
        { status: "published" },
      ]);
    },
  );
});

describe("the queue slot of a post over the cap", () => {
  it.each([
    ["a person rejects the request", "reject"],
    ["the agent's key is revoked", "revoke"],
  ])("is free again once %s", async (_what, how) => {
    const h = await home({ cap: 0 });
    const [p] = h.posts as [Planted];
    const claim = await queueFor(h, [p]);
    expect((await claim(p)).error).toBeUndefined();
    const [request] = await t.rows("SELECT id FROM app.approval_requests WHERE post_id = $1", [p.post]);
    const answer =
      how === "reject"
        ? await t.exec(seat(U.admin, h.ws), DECIDE, [h.ws, request?.id, "reject", requestId(), IP])
        : await t.exec(seat(U.owner, h.ws), "SELECT app.revoke_api_key($1, $2, $3)", [
            h.key,
            requestId(),
            IP,
          ]);
    expect(answer.error).toBeUndefined();
    expect(await t.rows("SELECT 1 FROM app.queue_slot_claims WHERE post_id = $1", [p.post])).toEqual([]);
    expect(await t.rows("SELECT queue_slot_at FROM app.posts WHERE id = $1", [p.post])).toEqual([
      { queue_slot_at: null },
    ]);
    if (how === "revoke") {
      const notices = await t.rows(
        "SELECT payload ->> 'reason' AS reason FROM app.outbox WHERE type = 'approval.withdrawn' AND payload ->> 'request_id' = $1",
        [request?.id],
      );
      expect(notices).toEqual([{ reason: "agent_revoked" }]);
    }
  });
});

const setRows = (sql: string) =>
  t.admin((client) => client.query(`BEGIN; SET LOCAL session_replication_role = replica; ${sql}; COMMIT;`));
// The time of one channel comes and it is admitted.
async function admitted(variant: string) {
  await t.rows("UPDATE app.post_variants SET due_at = now() - interval '1 minute' WHERE id = $1", [variant]);
  await t.exec(LEDGER, "SELECT * FROM app.admit_due_targets(500, $1::jsonb)", [FACTS], "worker");
  expect(await admittedOf(variant)).toBe(1);
}
async function receipt(ws: string, op: string) {
  const worker: TenantCtx = { principalKind: "job", principalId: randomUUID(), workspaceIds: [ws] };
  const refs = { source: "fixture", external_id: "sent-1", permalink: "https://example.test/p/1" };
  const answer = await t.exec(
    worker,
    "SELECT * FROM app.record_evidence($1::uuid, $2::uuid, 'accepted', 'receipt', 'post', $3::jsonb)",
    [ws, op, JSON.stringify(refs)],
    "worker",
  );
  expect(answer.error).toBeUndefined();
}
// A send that fails with nothing sent, with the ledger's triggers on, so that the failure reaches the units.
const FAILED = `UPDATE app.operations SET state = 'failed', last_actor = 'W', effect = 'none', settled_at = now(),
  lease_owner = NULL, lease_expires_at = NULL, heartbeat_at = NULL WHERE`;
// The provider answers the admitted send of a channel with a receipt, so the ledger's own triggers run.
async function goesOut(ws: string, variant: string) {
  await setRows(
    `UPDATE app.post_variants SET schedule_state = 'in_progress' WHERE id = '${variant}';
     UPDATE app.operations SET state = 'dispatching', effect = 'possible', fencing_token = 1, lease_owner = 'w1',
       lease_expires_at = now() + interval '1 minute', heartbeat_at = now() WHERE variant_id = '${variant}'`,
  );
  const [op] = await t.rows("SELECT id FROM app.operations WHERE variant_id = $1", [variant]);
  await receipt(ws, op?.id as string);
  expect(
    (await t.rows("SELECT published_at FROM app.post_variants WHERE id = $1", [variant]))[0],
  ).not.toEqual({ published_at: null });
}
const sendThenGoOut = async (ws: string, variant: string) => {
  await admitted(variant);
  await goesOut(ws, variant);
};
const usedEver = async (policy: string) =>
  (
    await t.rows(
      "SELECT coalesce(sum(posts_used), 0)::int AS n FROM app.agent_budget_counters WHERE policy_id = $1",
      [policy],
    )
  )[0]?.n;
const decided = async (h: Home, request: string, decision: "approve" | "reject") => {
  const answer = await t.exec(seat(U.admin, h.ws), DECIDE, [h.ws, request, decision, requestId(), IP]);
  expect(answer.error).toBeUndefined();
};
const stop = async (h: Home, key: string, p: Planted, variant: string) => {
  const answer = await t.exec(keySeat(key, h.ws), UNSCHEDULE, [h.ws, p.post, [variant]]);
  expect(answer.error).toBeUndefined();
};

describe("an agent over its cap beside a channel a person sent", () => {
  const AGAIN = {
    "after its request was refused": async (w: Awaited<ReturnType<typeof halfHeld>>, key: string) => {
      await decided(w.h, w.request, "reject");
      await sendThenGoOut(w.h.ws, w.first);
      return send(keySeat(key, w.h.ws), w.h, w.p, DAY(23), [w.second]);
    },
    "when it moves its channel while the request is open": async (
      w: Awaited<ReturnType<typeof halfHeld>>,
      key: string,
    ) => {
      await sendThenGoOut(w.h.ws, w.first);
      return move(keySeat(key, w.h.ws), w.h, w.second, DAY(23), { confirm_approval_reset: true });
    },
    "when it unschedules and schedules its channel while the request is open": async (
      w: Awaited<ReturnType<typeof halfHeld>>,
      key: string,
    ) => {
      await sendThenGoOut(w.h.ws, w.first);
      await stop(w.h, key, w.p, w.second);
      return send(keySeat(key, w.h.ws), w.h, w.p, DAY(23), [w.second]);
    },
  };

  it.each(Object.keys(AGAIN) as (keyof typeof AGAIN)[])(
    "still asks a person %s, once the person's channel has gone out",
    async (how) => {
      const w = await halfHeld();
      const answer = await AGAIN[how](w, w.b.key);
      expect(answer.error).toBeUndefined();
      expect(answer.rows[0]).toMatchObject({ outcome: "needs_approval" });
      expect((await statesOf(w.p))[1]).toBe("needs_approval");
    },
  );

  it("is charged nothing when the person's channel goes out", async () => {
    const w = await halfHeld();
    await sendThenGoOut(w.h.ws, w.first);
    expect(await usedEver(w.b.policy as string)).toBe(0);
    expect(await unitsOf(w.p)).toEqual([]);
  });

  it("is asked for the day of its own channel, not for the earlier day of the person's", async () => {
    const h = await home({});
    const b = await anotherAgent(h, 1);
    const p = await personsPost(h, 2);
    const [first, second] = p.variants as [string, string];
    await t.admin((client) => plantCounter(client, h.ws, b.policy as string, DAY(3), 1));
    await send(seat(U.editor, h.ws), h, p, DAY(2), [first]);
    const answer = await send(keySeat(b.key, h.ws), h, p, DAY(3), [second]);
    expect(answer.rows[0]).toMatchObject({ outcome: "needs_approval" });
    expect(await usedBy(b.policy, DAY(2))).toBe(0);
  });
});

// A person's post of two channels, each sent by its own agent: A sends the first, then B the second.
async function twoAgents(capOfB = 0, capOfA = 1) {
  const h = await home({});
  const a = await anotherAgent(h, capOfA);
  const b = await anotherAgent(h, capOfB);
  const p = await personsPost(h, 2);
  const [first, second] = p.variants as [string, string];
  await send(keySeat(a.key, h.ws), h, p, DAY(22), [first]);
  const asked = await send(keySeat(b.key, h.ws), h, p, DAY(25), [second]);
  return { h, a, b, p, first, second, request: asked.rows[0]?.request_id as string };
}

describe("the second agent's request refused beside the first agent's waiting channel", () => {
  it("leaves the first agent its unit on its day and its channel as it was", async () => {
    const w = await twoAgents();
    await decided(w.h, w.request, "reject");
    expect(await usedBy(w.a.policy, DAY(22))).toBe(1);
    expect(await unitsOf(w.p)).toEqual([unit(w.a.policy, DAY(22))]);
    expect((await statesOf(w.p))[0]).toBe("scheduled");
  });
});

describe("the units of a post two agents send", () => {
  it.each([
    ["first", [0, 1]],
    ["second", [1, 0]],
  ] as const)(
    "are one for each, on their own days, and stopping the %s leaves the other's",
    async (who, left) => {
      const w = await twoAgents(1);
      expect([await usedBy(w.a.policy, DAY(22)), await usedBy(w.b.policy, DAY(25))]).toEqual([1, 1]);
      expect(await unitsOf(w.p)).toEqual([unit(w.a.policy, DAY(22)), unit(w.b.policy, DAY(25))]);
      if (who === "first") await stop(w.h, w.a.key, w.p, w.first);
      else await stop(w.h, w.b.key, w.p, w.second);
      expect([await usedBy(w.a.policy, DAY(22)), await usedBy(w.b.policy, DAY(25))]).toEqual(left);
    },
  );

  it("count once each where one of them wrote the post", async () => {
    const h = await home({ variants: 2 });
    const b = await anotherAgent(h);
    const [p] = h.posts as [Planted];
    await sched(h, p, DAY(22), p.variants.slice(0, 1));
    await send(keySeat(b.key, h.ws), h, p, DAY(25), p.variants.slice(1));
    expect([await used(h, DAY(22)), await usedBy(b.policy, DAY(25))]).toEqual([1, 1]);
    expect(await unitsOf(p)).toEqual([unit(h.policy, DAY(22)), unit(b.policy, DAY(25))]);
  });

  it("are spent each by the agent's own channels only", async () => {
    const w = await twoAgents(1);
    await sendThenGoOut(w.h.ws, w.first);
    await stop(w.h, w.b.key, w.p, w.second);
    expect([await usedEver(w.a.policy as string), await usedEver(w.b.policy as string)]).toEqual([1, 0]);
    expect(await unitsOf(w.p)).toEqual([unit(w.a.policy, DAY(22))]);
  });

  it("do not include one for a person's channel going out: an agent's goes back with its channel", async () => {
    const h = await home({});
    const a = await anotherAgent(h, 1);
    const p = await personsPost(h, 2);
    const [first, second] = p.variants as [string, string];
    await send(seat(U.editor, h.ws), h, p, DAY(22), [first]);
    await send(keySeat(a.key, h.ws), h, p, DAY(22), [second]);
    await sendThenGoOut(h.ws, first);
    await stop(h, a.key, p, second);
    expect(await usedEver(a.policy as string)).toBe(0);
    expect(await unitsOf(p)).toEqual([]);
  });

  it("follow an agent's channel to another day while the other agent only asks", async () => {
    const w = await twoAgents();
    const confirmed = { confirm_approval_reset: true };
    expect((await move(keySeat(w.a.key, w.h.ws), w.h, w.first, DAY(24), confirmed)).error).toBeUndefined();
    expect([await usedBy(w.a.policy, DAY(22)), await usedBy(w.a.policy, DAY(24))]).toEqual([0, 1]);
    expect(await unitsOf(w.p)).toEqual([unit(w.a.policy, DAY(24))]);
  });
});

const today = async (ws: string) =>
  (
    await t.rows(
      "SELECT (now() AT TIME ZONE default_tz)::date::text AS day FROM app.workspaces WHERE id = $1",
      [ws],
    )
  )[0]?.day as string;

type Two = Awaited<ReturnType<typeof twoAgents>>;
// What happens to the post between the first agent's send being lost and it being found.
const MEANWHILE = {
  "while the second agent only asks": {
    capOfB: 0,
    run: async (w: Two) => decided(w.h, w.request, "reject"),
  },
  "after a person sent the other channel": {
    capOfB: 0,
    run: async (w: Two) => {
      await decided(w.h, w.request, "reject");
      const sent = await send(seat(U.editor, w.h.ws), w.h, w.p, DAY(25), [w.second]);
      expect(sent.error).toBeUndefined();
    },
  },
  "while the second agent holds a unit of its own": {
    capOfB: 1,
    run: async (w: Two) => {
      await stop(w.h, w.b.key, w.p, w.second);
      await send(keySeat(w.b.key, w.h.ws), w.h, w.p, DAY(25), [w.second]);
    },
  },
  "over a cap of nothing": {
    capOfB: 0,
    run: async (w: Two) => {
      await decided(w.h, w.request, "reject");
      await t.rows("UPDATE app.agent_policies SET daily_post_cap = 0 WHERE id = $1", [w.a.policy]);
    },
  },
};

describe("a send found late to have gone out, after its agent's unit went back", () => {
  it.each(Object.keys(MEANWHILE) as (keyof typeof MEANWHILE)[])(
    "is charged to the channel's owner today, %s",
    async (how) => {
      const w = await twoAgents(MEANWHILE[how].capOfB);
      // The send was admitted and its channel settled with nothing published.
      await admitted(w.first);
      await setRows(`UPDATE app.post_variants SET schedule_state = 'settled' WHERE id = '${w.first}'`);
      await MEANWHILE[how].run(w);
      expect(await usedEver(w.a.policy as string)).toBe(0);
      await goesOut(w.h.ws, w.first);
      const day = await today(w.h.ws);
      expect([await usedBy(w.a.policy, day), await usedEver(w.a.policy as string)]).toEqual([1, 1]);
      expect(await usedEver(w.b.policy as string)).toBe(MEANWHILE[how].capOfB);
      const theirs = MEANWHILE[how].capOfB ? [unit(w.b.policy, DAY(25))] : [];
      expect(await unitsOf(w.p)).toEqual([unit(w.a.policy, day), ...theirs]);
    },
  );

  // A guard: an agent whose policy row is gone is not charged.
  it("charges nobody once the policy row of the channel's owner is gone", async () => {
    const w = await twoAgents();
    await admitted(w.first);
    await t.rows("DELETE FROM app.agent_policies WHERE id = $1", [w.a.policy]);
    await goesOut(w.h.ws, w.first);
    expect(await usedEver(w.b.policy as string)).toBe(0);
  });

  // A guard: a post counts for the agent that wrote it, whoever sends it.
  it("is charged to the agent that wrote the post when a person sent it", async () => {
    const h = await home({});
    const [p] = h.posts as [Planted];
    const [variant] = p.variants as [string];
    await send(seat(U.editor, h.ws), h, p, DAY(22));
    expect((await unitsOf(p)).map((u) => u.policy_id)).toEqual([h.policy]);
    await admitted(variant);
    await setRows(`DELETE FROM app.agent_post_units WHERE post_id = '${p.post}'`);
    await goesOut(h.ws, variant);
    expect((await unitsOf(p)).map((u) => u.policy_id)).toEqual([h.policy]);
  });
});

const openRequests = (p: Planted) =>
  t.rows(
    `SELECT kind, agent_policy_id, ARRAY(SELECT jsonb_object_keys(variant_fingerprints) ORDER BY 1) AS variants
      FROM app.approval_requests WHERE post_id = $1 AND state = 'open'`,
    [p.post],
  );

describe("an agent that moves its channel to a day where its cap is full, on a post two agents send", () => {
  it.each(["is still open", "was refused"])(
    "is asked there and the channel does not go out, while the other agent's request %s",
    async (request) => {
      const w = await twoAgents();
      if (request === "was refused") await decided(w.h, w.request, "reject");
      await t.admin((client) => plantCounter(client, w.h.ws, w.a.policy as string, DAY(24), 1));
      const confirmed = { confirm_approval_reset: true };
      const moved = await move(keySeat(w.a.key, w.h.ws), w.h, w.first, DAY(24), confirmed);
      expect(moved.rows[0]).toMatchObject({ outcome: "needs_approval" });
      expect((await statesOf(w.p))[0]).toBe("needs_approval");
      expect((await openRequests(w.p))[0]?.variants).toContain(w.first);
      expect([await usedBy(w.a.policy, DAY(22)), await usedBy(w.a.policy, DAY(24))]).toEqual([0, 1]);
      await comeDue(w.p.post);
      expect(await admittedOf(w.first)).toBe(0);
    },
  );
});

// An agent with a cap of one and a post of its own: one channel on a day with room, which holds the post's unit, and a
// second on a day where the cap is already full.
async function piled() {
  const h = await home({ cap: 1, variants: 2 });
  const [p] = h.posts as [Planted];
  const [first, second] = p.variants as [string, string];
  await t.admin((client) => plantCounter(client, h.ws, h.policy, DAY(24), 1));
  await sched(h, p, DAY(22), [first]);
  await sched(h, p, DAY(24), [second]);
  expect(await used(h, DAY(22))).toBe(1);
  expect(await unitsOf(p)).toEqual([unit(h.policy, DAY(22))]);
  return { h, p, first, second };
}

describe("a channel of an agent left on a day where its cap is full", () => {
  type Piled = Awaited<ReturnType<typeof piled>>;
  const unschedule = (ctx: TenantCtx, w: Piled) => t.exec(ctx, UNSCHEDULE, [w.h.ws, w.p.post, [w.first]]);
  const LEFT = {
    "when the agent unschedules the channel before it": (w: Piled) => unschedule(keySeat(w.h.key, w.h.ws), w),
    "when a person unschedules the channel before it": (w: Piled) => unschedule(seat(U.editor, w.h.ws), w),
    "when the agent moves the channel before it past that day": (w: Piled) =>
      move(keySeat(w.h.key, w.h.ws), w.h, w.first, DAY(26)),
    "when the agent sends the channel before it again for a later day": (w: Piled) =>
      sched(w.h, w.p, DAY(26), [w.first]),
  };

  it.each(Object.keys(LEFT) as (keyof typeof LEFT)[])("waits for a budget, %s", async (how) => {
    const w = await piled();
    const answer = await LEFT[how](w);
    expect(answer.error).toBeUndefined();
    expect((await statesOf(w.p))[1]).toBe("needs_approval");
    expect(await openRequests(w.p)).toMatchObject([{ kind: "budget", agent_policy_id: w.h.policy }]);
    expect((await openRequests(w.p))[0]?.variants).toContain(w.second);
    expect(await used(w.h, DAY(24))).toBe(1);
    await comeDue(w.p.post);
    expect(await admittedOf(w.second)).toBe(0);
  });
});

const WITHDRAW = "SELECT app.withdraw_approval_request($1, $2, $3, $4)";
const CANCEL = "SELECT app.post_approval_cancel($1, $2, $3, $4)";
const channelsAsked = async (p: Planted) => (await openRequests(p))[0]?.variants;

describe("a channel left unpaid on other roads", () => {
  it("waits when an agent with a unit unschedules its earlier channel beside another agent's request", async () => {
    const h = await home({});
    const a = await anotherAgent(h, 1);
    const b = await anotherAgent(h, 0);
    const p = await personsPost(h, 3);
    const [first, second, third] = p.variants as [string, string, string];
    await t.admin((client) => plantCounter(client, h.ws, a.policy as string, DAY(24), 1));
    await send(keySeat(a.key, h.ws), h, p, DAY(22), [first]);
    await send(keySeat(a.key, h.ws), h, p, DAY(24), [third]);
    await send(keySeat(b.key, h.ws), h, p, DAY(25), [second]);
    // A person: an agent may not unschedule beside a request another agent is waiting on.
    const stopped = await t.exec(seat(U.admin, h.ws), UNSCHEDULE, [h.ws, p.post, [first]]);
    expect(stopped.error).toBeUndefined();
    expect((await statesOf(p))[2]).toBe("needs_approval");
    expect(await channelsAsked(p)).toEqual([second, third].sort());
  });

  it("waits when a withdrawn request takes the earlier channel back to draft", async () => {
    const w = await piled();
    await t.admin(async (client) => {
      await plantPolicy(client, w.h.ws, {});
      await markNeedsApproval(client, w.h.ws, U.editor);
      await client.query("UPDATE app.agent_policies SET mode = 'supervised' WHERE id = $1", [w.h.policy]);
    });
    const request = (await sched(w.h, w.p, DAY(22), [w.first])).rows[0]?.request_id as string;
    const back = [w.h.ws, request, requestId(), IP];
    expect((await t.exec(seat(U.admin, w.h.ws), WITHDRAW, back)).error).toBeUndefined();
    expect(await statesOf(w.p)).toEqual(["draft", "needs_approval"]);
    expect(await openRequests(w.p)).toMatchObject([{ kind: "budget", variants: [w.second] }]);
  });

  it("waits when a missed send is rescheduled onto a full day", async () => {
    const h = await home({ cap: 1 });
    const [p] = h.posts as [Planted];
    const [channel] = p.variants as [string];
    await sched(h, p, DAY(22));
    await admitted(channel);
    // With the ledger's triggers on, so that the miss reaches the units.
    await t.rows(
      "UPDATE app.operations SET state = 'missed', last_actor = 'S', settled_at = now() WHERE variant_id = $1",
      [channel],
    );
    await t.admin((client) => plantCounter(client, h.ws, h.policy, DAY(24), 1));
    const [op] = await t.rows("SELECT id FROM app.operations WHERE variant_id = $1", [channel]);
    const [local, instant] = at(DAY(24));
    const to = JSON.stringify({ local_due: local, due_tz: "UTC", due_at: instant });
    const resolve = "SELECT * FROM app.resolve_operation($1::uuid, $2::uuid, 'reschedule', $3::jsonb)";
    expect((await t.exec(seat(U.owner, h.ws), resolve, [h.ws, op?.id, to])).error).toBeUndefined();
    expect(await statesOf(p)).toEqual(["needs_approval"]);
    expect(await openRequests(p)).toMatchObject([{ kind: "budget", variants: [channel] }]);
    expect(await used(h, DAY(24))).toBe(1);
  });
});

// Every Owner and Admin of the workspace is suspended, so no budget request can be opened.
const noApprover = (ws: string) =>
  t.rows(
    `UPDATE app.workspace_members AS m SET status = 'suspended' FROM app.roles AS r
     WHERE r.id = m.role_id AND m.workspace_id = $1 AND app.admin_codes() <@ r.permissions`,
    [ws],
  );

describe("a channel left unpaid when its unit is stopped or taken back", () => {
  it("goes back to draft, and the unschedule goes through, when nobody can be asked", async () => {
    const w = await piled();
    await noApprover(w.h.ws);
    await stop(w.h, w.h.key, w.p, w.first);
    expect(await statesOf(w.p)).toEqual(["draft", "draft"]);
    expect(await openRequests(w.p)).toEqual([]);
    expect(await used(w.h, DAY(24))).toBe(1);
  });

  it("waits again with the rest when the budget approval it was scheduled on is undone", async () => {
    const h = await home({ cap: 0, variants: 2 });
    const [p] = h.posts as [Planted];
    const [first, second] = p.variants as [string, string];
    const request = (await sched(h, p, DAY(22), [first])).rows[0]?.request_id as string;
    await decided(h, request, "approve");
    expect((await sched(h, p, DAY(24), [second])).rows[0]).toMatchObject({ outcome: "scheduled" });
    const undone = await t.exec(seat(U.admin, h.ws), UNDO, [h.ws, request, requestId(), IP]);
    expect(undone.error).toBeUndefined();
    expect(await statesOf(p)).toEqual(["needs_approval", "needs_approval"]);
    expect(await channelsAsked(p)).toEqual([first, second].sort());
    // A new request takes the undone one's place, because it names a channel the undone one did not.
    await decided(h, await openBudget(p), "approve");
    expect(await statesOf(p)).toEqual(["scheduled", "scheduled"]);
  });
});

const openBudget = async (p: Planted) =>
  (
    await t.rows(
      "SELECT id FROM app.approval_requests WHERE post_id = $1 AND state = 'open' AND kind = 'budget'",
      [p.post],
    )
  )[0]?.id as string;
const byAdmin = async (w: Two, sql: string, params: unknown[]) => {
  expect((await t.exec(seat(U.admin, w.h.ws), sql, params)).error).toBeUndefined();
};
// The send of a channel is admitted and then fails with nothing sent.
const failsUnsent = async (variant: string) => {
  await admitted(variant);
  await setRows(
    `UPDATE app.post_variants SET schedule_state = 'in_progress' WHERE id = '${variant}';
     UPDATE app.operations SET state = 'dispatching', fencing_token = 1, lease_owner = 'w1',
       lease_expires_at = now() + interval '1 minute', heartbeat_at = now() WHERE variant_id = '${variant}'`,
  );
  await t.rows(`${FAILED} variant_id = $1`, [variant]);
};

describe("an agent with no room beside a second agent that has room", () => {
  const THEN = {
    "is unscheduled": (w: Two) => byAdmin(w, UNSCHEDULE, [w.h.ws, w.p.post, [w.second]]),
    "has the open request refused": async (w: Two) => decided(w.h, await openBudget(w.p), "reject"),
    "has the open request withdrawn": async (w: Two) =>
      byAdmin(w, WITHDRAW, [w.h.ws, await openBudget(w.p), requestId(), IP]),
    "fails with nothing sent": (w: Two) => failsUnsent(w.second),
    "is sent again by a person": async (w: Two) => {
      const sent = await send(seat(U.editor, w.h.ws), w.h, w.p, DAY(26), [w.second]);
      expect(sent.error).toBeUndefined();
    },
  };

  it.each(Object.keys(THEN) as (keyof typeof THEN)[])(
    "never goes out unasked, when the second agent's channel then %s",
    async (then) => {
      const w = await twoAgents(1, 0);
      expect((await statesOf(w.p))[0]).toBe("needs_approval");
      await THEN[then](w);
      await comeDue(w.p.post);
      expect(await admittedOf(w.first)).toBe(0);
      expect(["needs_approval", "draft"]).toContain((await statesOf(w.p))[0]);
      expect(await usedEver(w.a.policy as string)).toBe(0);
    },
  );
});

describe("the one budget request of a post two agents with no room send", () => {
  const ANSWERS = {
    approved: {
      run: async (w: Two, request: string) => decided(w.h, request, "approve"),
      states: ["scheduled", "scheduled"],
      used: [1, 1],
    },
    refused: {
      run: async (w: Two, request: string) => decided(w.h, request, "reject"),
      states: ["draft", "draft"],
      used: [0, 0],
    },
    "approved and then undone": {
      run: async (w: Two, request: string) => {
        await decided(w.h, request, "approve");
        await byAdmin(w, UNDO, [w.h.ws, request, requestId(), IP]);
      },
      states: ["needs_approval", "needs_approval"],
      used: [0, 0],
    },
  };

  it.each(Object.keys(ANSWERS) as (keyof typeof ANSWERS)[])(
    "names both channels and answers for both agents, when %s",
    async (answer) => {
      const w = await twoAgents(0, 0);
      const both = [w.first, w.second].sort();
      expect(await openRequests(w.p)).toMatchObject([{ kind: "budget", variants: both }]);
      await ANSWERS[answer].run(w, await openBudget(w.p));
      expect(await statesOf(w.p)).toEqual(ANSWERS[answer].states);
      expect([await usedEver(w.a.policy as string), await usedEver(w.b.policy as string)]).toEqual(
        ANSWERS[answer].used,
      );
    },
  );
});

const requestsOf = (p: Planted) =>
  t.rows("SELECT id, state FROM app.approval_requests WHERE post_id = $1 ORDER BY id", [p.post]);

describe("a person's channel stopped beside a request that does not name it", () => {
  it.each(["an active Admin", "no active Admin"])(
    "is stopped by an Editor, with %s, and the same request stays open",
    async (admins) => {
      const w = await halfHeld();
      if (admins === "no active Admin") await noApprover(w.h.ws);
      const before = await requestsOf(w.p);
      const stopped = await t.exec(seat(U.editor, w.h.ws), UNSCHEDULE, [w.h.ws, w.p.post, [w.first]]);
      expect(stopped.error).toBeUndefined();
      expect(await statesOf(w.p)).toEqual(["draft", "needs_approval"]);
      expect(await requestsOf(w.p)).toEqual(before);
    },
  );

  it("does not let the Editor stop the channel the request names", async () => {
    const w = await halfHeld();
    const stopped = await t.exec(seat(U.editor, w.h.ws), UNSCHEDULE, [w.h.ws, w.p.post, [w.second]]);
    expect(stopped.error?.message).toContain("not_requester");
    expect(await statesOf(w.p)).toEqual(["scheduled", "needs_approval"]);
  });
});

describe("one of two agents revoked while their one budget request is open", () => {
  it.each(["the recorded agent", "the other agent"])(
    "drafts the channel of %s, and an approval sends the living agent's only",
    async (which) => {
      const w = await twoAgents(0, 0);
      const [asked] = await openRequests(w.p);
      const agents = [
        { ...w.a, channel: w.first },
        { ...w.b, channel: w.second },
      ];
      const recorded = agents.findIndex((agent) => agent.policy === asked?.agent_policy_id);
      const gone = agents[which === "the recorded agent" ? recorded : 1 - recorded] as (typeof agents)[0];
      const living = agents.find((agent) => agent !== gone) as (typeof agents)[0];
      const revoked = await t.exec(seat(U.owner, w.h.ws), "SELECT app.revoke_api_key($1, $2, $3)", [
        gone.key,
        requestId(),
        IP,
      ]);
      expect(revoked.error).toBeUndefined();
      expect(await openRequests(w.p)).toMatchObject([
        { kind: "budget", agent_policy_id: living.policy, variants: [living.channel] },
      ]);
      await decided(w.h, await openBudget(w.p), "approve");
      await comeDue(w.p.post);
      expect([await admittedOf(gone.channel), await admittedOf(living.channel)]).toEqual([0, 1]);
      expect([await usedEver(gone.policy as string), await usedEver(living.policy as string)]).toEqual([
        0, 1,
      ]);
    },
  );
});

describe("an agent with no room beside a person's channel", () => {
  it("is asked again after the undo of its approval, though the person's channel went out", async () => {
    const w = await halfHeld();
    await decided(w.h, w.request, "approve");
    await sendThenGoOut(w.h.ws, w.first);
    const undone = await t.exec(seat(U.admin, w.h.ws), UNDO, [w.h.ws, w.request, requestId(), IP]);
    expect(undone.error).toBeUndefined();
    expect(await usedEver(w.b.policy as string)).toBe(0);
    const again = await send(keySeat(w.b.key, w.h.ws), w.h, w.p, DAY(23), [w.second]);
    expect(again.rows[0]).toMatchObject({ outcome: "needs_approval" });
  });

  it.each([0, 1])(
    "leaves a person's move alone once the agent, of a cap of %i, unscheduled its channel",
    async (cap) => {
      const h = await home({});
      const b = await anotherAgent(h, cap);
      const p = await personsPost(h, 2);
      const [first, second] = p.variants as [string, string];
      await send(seat(U.editor, h.ws), h, p, DAY(22), [first]);
      await send(keySeat(b.key, h.ws), h, p, DAY(22), [second]);
      await stop(h, b.key, p, second);
      expect((await move(seat(U.editor, h.ws), h, first, DAY(24))).error).toBeUndefined();
      expect(await statesOf(p)).toEqual(["scheduled", "draft"]);
      expect(await openRequests(p)).toEqual([]);
      expect(await usedEver(b.policy as string)).toBe(0);
    },
  );

  it("lets the person send their channel again beside the agent's open request", async () => {
    const w = await halfHeld();
    const answer = await send(seat(U.editor, w.h.ws), w.h, w.p, DAY(24), [w.first]);
    expect(answer.error).toBeUndefined();
    expect(answer.rows[0]).toMatchObject({ outcome: "scheduled" });
    expect(await statesOf(w.p)).toEqual(["scheduled", "needs_approval"]);
    expect(await openRequests(w.p)).toMatchObject([{ kind: "budget", variants: [w.second] }]);
  });
});

describe("an agent beside another agent's channels", () => {
  it("is asked at its full day after the other agent's policy is gone", async () => {
    const w = await twoAgents(1);
    await t.rows("DELETE FROM app.agent_policies WHERE id = $1", [w.b.policy]);
    await t.admin((client) => plantCounter(client, w.h.ws, w.a.policy as string, DAY(24), 1));
    const confirmed = { confirm_approval_reset: true };
    const moved = await move(keySeat(w.a.key, w.h.ws), w.h, w.first, DAY(24), confirmed);
    expect(moved.rows[0]).toMatchObject({ outcome: "needs_approval" });
    expect(await openRequests(w.p)).toMatchObject([{ agent_policy_id: w.a.policy, variants: [w.first] }]);
    await comeDue(w.p.post);
    expect(await admittedOf(w.first)).toBe(0);
  });

  it("keeps its waiting channel scheduled when the other agent is refused after its first went out", async () => {
    const h = await home({});
    const a = await anotherAgent(h, 1);
    const b = await anotherAgent(h, 0);
    const p = await personsPost(h, 3);
    const [first, second, third] = p.variants as [string, string, string];
    await send(keySeat(a.key, h.ws), h, p, DAY(22), [first, third]);
    await sendThenGoOut(h.ws, first);
    await send(keySeat(b.key, h.ws), h, p, DAY(23), [second]);
    await decided(h, await openBudget(p), "reject");
    expect(await statesOf(p)).toEqual(["settled", "draft", "scheduled"]);
    expect(await openRequests(p)).toEqual([]);
    expect([await usedEver(a.policy as string), await usedEver(b.policy as string)]).toEqual([1, 0]);
  });
});

const SAVE = "SELECT * FROM app.post_save($1, $2, $3, $4::jsonb, $5)";
// The post saved once more by a person, with other words for every one of its channels.
async function savedAgain(h: Home, p: Planted, by: string = U.editor): Promise<Planted> {
  const channels = await t.rows("SELECT channel_id FROM app.post_variants WHERE post_id = $1 ORDER BY id", [
    p.post,
  ]);
  const words = { locale: null, post_type: "text", text: "other words", parts: [], settings: {}, media: [] };
  const snapshot = { draft: { variants: channels.map((row) => ({ channel_id: row.channel_id, ...words })) } };
  const saved = await t.exec(seat(by, h.ws), SAVE, [
    h.ws,
    p.post,
    p.version,
    JSON.stringify(snapshot),
    Buffer.alloc(32, 9),
  ]);
  expect(saved.error).toBeUndefined();
  const [now] = await t.rows("SELECT current_version_id FROM app.posts WHERE id = $1", [p.post]);
  return { ...p, version: now?.current_version_id as string };
}
const frozenOn = async (variant: string) =>
  (await t.rows("SELECT frozen_version_id FROM app.post_variants WHERE id = $1", [variant]))[0]
    ?.frozen_version_id;

describe("a channel waiting for a budget on an earlier version", () => {
  it.each(["the same agent", "another agent", "a person"])(
    "never takes the text of a later one that %s sends",
    async (who) => {
      const h = await home({});
      const a = await anotherAgent(h, 0);
      const p = await personsPost(h, 2);
      const [first, second] = p.variants as [string, string];
      await send(keySeat(a.key, h.ws), h, p, DAY(22), [first]);
      const later = await savedAgain(h, p);
      const by = {
        "the same agent": keySeat(a.key, h.ws),
        "another agent": keySeat((await anotherAgent(h, 0)).key, h.ws),
        "a person": seat(U.editor, h.ws),
      }[who] as TenantCtx;
      expect((await send(by, h, later, DAY(23), [second])).error).toBeUndefined();
      expect(await frozenOn(first)).not.toBe(later.version);
      await comeDue(p.post);
      expect(await admittedOf(first)).toBe(0);
    },
  );
});

const REMOVE = "SELECT app.member_remove($1, $2, $3, $4)";
// A save of the approval policy holds the policy and then takes requests, so a road that reaches a new request must
// hold the policy before it locks one.
describe("closing an agent's requests while the approval policy is being saved", () => {
  const ROADS = {
    "its key is revoked": (w: Awaited<ReturnType<typeof halfHeld>>) =>
      ["SELECT app.revoke_api_key($1, $2, $3)", [w.b.key, requestId(), IP]] as const,
    "the marked member behind it is removed": (w: Awaited<ReturnType<typeof halfHeld>>) =>
      [REMOVE, [w.h.ws, U.editor, requestId(), IP]] as const,
  };

  it.each(Object.keys(ROADS) as (keyof typeof ROADS)[])(
    "waits for the policy before it locks a request, when %s",
    async (road) => {
      const w = await halfHeld();
      await t.admin(async (client) => {
        await plantPolicy(client, w.h.ws, {});
        await markNeedsApproval(client, w.h.ws, U.editor);
      });
      const [sql, params] = ROADS[road](w);
      const closing = await openTx(t.pool("app"), seat(U.owner, w.h.ws));
      try {
        await t.admin(async (saving) => {
          await saving.query("BEGIN");
          await saving.query("SELECT 1 FROM app.approval_policies WHERE workspace_id = $1 FOR UPDATE", [
            w.h.ws,
          ]);
          const pid = (await closing.query("SELECT pg_backend_pid() AS pid")).rows[0].pid as number;
          const pending = closing.query(sql, [...params]).then(
            () => undefined,
            (error: unknown) => error,
          );
          try {
            await waitsForLock(t.rows, pid, 4_000);
            const free = "SELECT 1 FROM app.approval_requests WHERE post_id = $1 FOR UPDATE NOWAIT";
            await saving.query(free, [w.p.post]);
          } finally {
            await saving.query("ROLLBACK");
            await pending;
          }
          expect(await pending).toBeUndefined();
        });
      } finally {
        await closing.query("ROLLBACK");
        closing.release();
      }
    },
  );
});

const undo = (h: Home, request: string) =>
  t.exec(seat(U.admin, h.ws), UNDO, [h.ws, request, requestId(), IP]);

describe("the undo of a budget approval after its channel was sent again", () => {
  it("shows the version the channel is frozen on now, and an approval sends that one", async () => {
    const h = await home({ cap: 0 });
    const [p] = h.posts as [Planted];
    const request = (await sched(h, p, DAY(22))).rows[0]?.request_id as string;
    await decided(h, request, "approve");
    const second = await savedAgain(h, p);
    expect((await sched(h, second, DAY(22))).rows[0]).toMatchObject({ outcome: "scheduled" });
    expect((await undo(h, request)).error).toBeUndefined();
    const shown = await t.rows(
      "SELECT version_id FROM app.approval_requests WHERE post_id = $1 AND state = 'open'",
      [p.post],
    );
    expect(shown).toEqual([{ version_id: second.version }]);
    await decided(h, await openBudget(p), "approve");
    expect(
      await t.rows("SELECT schedule_state, frozen_version_id FROM app.post_variants WHERE post_id = $1", [
        p.post,
      ]),
    ).toEqual([{ schedule_state: "scheduled", frozen_version_id: second.version }]);
  });

  it("leaves a channel a person sent again scheduled and in no request", async () => {
    const h = await home({});
    const b = await anotherAgent(h, 0);
    const p = await personsPost(h);
    const request = (await send(keySeat(b.key, h.ws), h, p, DAY(22))).rows[0]?.request_id as string;
    await decided(h, request, "approve");
    expect((await send(seat(U.editor, h.ws), h, p, DAY(23))).error).toBeUndefined();
    expect((await undo(h, request)).error).toBeUndefined();
    expect(await statesOf(p)).toEqual(["scheduled"]);
    expect(await openRequests(p)).toEqual([]);
    expect(await usedEver(b.policy as string)).toBe(0);
  });
});

// A person's post: agent A sends the first channel; agent B, of a cap of one, holds a unit on day 25 for the second
// and has the third on day 26, where its cap is full. The second then fails with nothing sent.
async function secondFailed(capOfA: number) {
  const h = await home({});
  const a = await anotherAgent(h, capOfA);
  const b = await anotherAgent(h, 1);
  const p = await personsPost(h, 3);
  const [first, second, third] = p.variants as [string, string, string];
  await send(keySeat(a.key, h.ws), h, p, DAY(22), [first]);
  await send(keySeat(b.key, h.ws), h, p, DAY(25), [second]);
  await t.admin((client) => plantCounter(client, h.ws, b.policy as string, DAY(26), 1));
  await send(keySeat(b.key, h.ws), h, p, DAY(26), [third]);
  await failsUnsent(second);
  return { h, a, b, p, first, second, third };
}

describe("the unit another agent holds, on a day other than its waiting channel's", () => {
  it("stays when the send of the first agent's only channel fails", async () => {
    const w = await secondFailed(1);
    await failsUnsent(w.first);
    expect((await unitsOf(w.p)).filter((u) => u.policy_id === w.b.policy)).toEqual([
      unit(w.b.policy, DAY(25)),
    ]);
  });

  it("is asked for, not dropped, when the first agent's budget request is approved", async () => {
    const w = await secondFailed(0);
    await decided(w.h, await openBudget(w.p), "approve");
    expect((await statesOf(w.p))[2]).toBe("needs_approval");
    expect(await openRequests(w.p)).toMatchObject([{ kind: "budget", variants: [w.third] }]);
    await comeDue(w.p.post);
    expect(await admittedOf(w.third)).toBe(0);
  });
});

describe("what bars a stop", () => {
  it("is not a refused budget request: an Editor stops the channel they then sent", async () => {
    const h = await home({});
    const b = await anotherAgent(h, 0);
    const p = await personsPost(h);
    const request = (await send(keySeat(b.key, h.ws), h, p, DAY(22))).rows[0]?.request_id as string;
    await decided(h, request, "reject");
    expect((await send(seat(U.editor, h.ws), h, p, DAY(22))).error).toBeUndefined();
    const stopped = await t.exec(seat(U.editor, h.ws), UNSCHEDULE, [h.ws, p.post, null]);
    expect(stopped.error).toBeUndefined();
    expect(await statesOf(p)).toEqual(["draft"]);
  });

  it("is not a refused policy request once the post has a later request", async () => {
    const h = await home({});
    const p = await personsPost(h);
    await t.admin(async (client) => {
      const { policy, plan } = await plantPolicy(client, h.ws, {});
      const ask = (requestedBy: string, state: string) =>
        plantRequest(client, h.ws, { planted: { ...p, channels: [] }, policy, plan, requestedBy, state });
      await ask(h.key, "changes_requested");
      await ask(U.admin, "withdrawn");
    });
    await wentOut(p.variants[0] as string, "schedule_state = 'scheduled'");
    const stopped = await t.exec(seat(U.editor, h.ws), UNSCHEDULE, [h.ws, p.post, null]);
    expect(stopped.error).toBeUndefined();
  });

  it("is not another agent's name on the shared request, for an agent that owns what it stops", async () => {
    const w = await twoAgents(0, 0);
    const [asked] = await t.rows(
      "SELECT requested_by FROM app.approval_requests WHERE post_id = $1 AND state = 'open'",
      [w.p.post],
    );
    const agents = [
      { ...w.a, channel: w.first },
      { ...w.b, channel: w.second },
    ];
    const named = agents.find((agent) => agent.key === asked?.requested_by) as (typeof agents)[0];
    const other = agents.find((agent) => agent !== named) as (typeof agents)[0];
    await stop(w.h, other.key, w.p, other.channel);
    expect((await statesOf(w.p))[agents.indexOf(other)]).toBe("draft");
    expect(await openRequests(w.p)).toMatchObject([{ kind: "budget", variants: [named.channel] }]);
  });
});

describe("turning the policy off after a budget request found nobody to ask", () => {
  it("asks again for the agent's channel instead of letting it go with no unit", async () => {
    const h = await home({ cap: 0 });
    const [p] = h.posts as [Planted];
    await t.admin((client) => plantPolicy(client, h.ws, {}));
    await sched(h, p, DAY(22));
    await t.rows(
      `UPDATE app.approval_requests SET state = 'no_eligible_approver', closed_reason = 'no_eligible_approver'
       WHERE post_id = $1`,
      [p.post],
    );
    const off = await t.exec(seat(U.owner, h.ws), "SELECT * FROM app.deactivate_approval_policy($1, 1, $2)", [
      h.ws,
      true,
    ]);
    expect(off.error).toBeUndefined();
    expect(await statesOf(p)).toEqual(["needs_approval"]);
    expect(await openRequests(p)).toMatchObject([{ kind: "budget", variants: p.variants }]);
  });
});

describe("a channel over the cap, held after a restore and answered as gone out", () => {
  it("is counted once and leaves its open request", async () => {
    const h = await home({ cap: 0 });
    const [p] = h.posts as [Planted];
    const [variant] = p.variants as [string];
    await sched(h, p, DAY(22));
    await setRows(`UPDATE app.post_variants SET restore_held_at = now() WHERE id = '${variant}'`);
    const answer = await t.exec(seat(U.owner, h.ws), "SELECT app.restore_went_out($1, $2, $3)", [
      h.ws,
      p.post,
      variant,
    ]);
    expect(answer.error).toBeUndefined();
    expect(await usedEver(h.policy)).toBe(1);
    expect(await openRequests(p)).toEqual([]);
  });
});

describe("a budget request that names no channel of the revoked agent", () => {
  it("is not ended by its revocation, though it was asked in that agent's name", async () => {
    const h = await home({});
    const b = await anotherAgent(h, 0);
    const p = await personsPost(h);
    await send(keySeat(b.key, h.ws), h, p, DAY(22));
    await t.rows("UPDATE app.approval_requests SET agent_policy_id = $2 WHERE post_id = $1", [
      p.post,
      h.policy,
    ]);
    expect((await revoke(h)).error).toBeUndefined();
    expect(await openRequests(p)).toMatchObject([{ kind: "budget", variants: p.variants }]);
    expect(await statesOf(p)).toEqual(["needs_approval"]);
  });
});

describe("a stop beside a channel the policy holds, when nobody can give it", () => {
  it("goes through, and the channel that stays goes back to draft", async () => {
    const h = await home({});
    const p = await personsPost(h, 2);
    await t.admin(async (client) => {
      const only = { step_no: 1, kind: "members" as const, min_approvals: 1, approvers: [U.admin] };
      await plantPolicy(client, h.ws, { steps: [only] });
      await markNeedsApproval(client, h.ws, U.editor);
    });
    expect((await send(seat(U.editor, h.ws), h, p, DAY(22))).rows[0]).toMatchObject({
      outcome: "needs_approval",
    });
    await noApprover(h.ws);
    const [first] = p.variants as [string];
    const stopped = await t.exec(seat(U.editor, h.ws), UNSCHEDULE, [h.ws, p.post, [first]]);
    expect(stopped.error).toBeUndefined();
    expect(await statesOf(p)).toEqual(["draft", "draft"]);
    expect(await openRequests(p)).toEqual([]);
  });
});

describe("a budget request whose earlier version goes to draft as it is asked again", () => {
  it("asks also for the channel that lost its unit with that draft", async () => {
    const h = await home({});
    const a = await anotherAgent(h, 1);
    const b = await anotherAgent(h, 0);
    const p = await personsPost(h, 3);
    const [early, late, other] = p.variants as [string, string, string];
    await t.admin((client) => plantCounter(client, h.ws, a.policy as string, DAY(25), 1));
    await send(keySeat(a.key, h.ws), h, p, DAY(25), [early]);
    await t.rows("UPDATE app.agent_budget_counters SET posts_used = 0 WHERE policy_id = $1", [a.policy]);
    const later = await savedAgain(h, p);
    await t.admin((client) => plantCounter(client, h.ws, a.policy as string, DAY(26), 1));
    await send(keySeat(a.key, h.ws), h, later, DAY(26), [late]);
    await send(keySeat(b.key, h.ws), h, later, DAY(26), [other]);
    expect(await statesOf(p)).toEqual(["draft", "needs_approval", "needs_approval"]);
    expect(await openRequests(p)).toMatchObject([{ kind: "budget", variants: [late, other].sort() }]);
    expect((await unitsOf(p)).filter((u) => u.policy_id === a.policy)).toEqual([]);
  });
});

// A second Editor needs approval and the post's author does not: what was saved first is sent freely and what the second
// Editor saves afterwards waits for the policy. A, of a cap of nothing, asks for the first channel, on the version the policy
// covers or not. B holds a unit on day 25 for the second, which fails unsent, while the policy's request names the
// third on day 26, where B's cap is full.
async function policyBeside(covered: boolean) {
  const h = await home({});
  const a = await anotherAgent(h, 0);
  const b = await anotherAgent(h, 1);
  const p = await personsPost(h, 3);
  const [first, second, third] = p.variants as [string, string, string];
  await t.admin(async (client) => {
    await plantPolicy(client, h.ws, {});
    await client.query(
      `INSERT INTO app.workspace_members (workspace_id, user_id, role_id)
       SELECT $1, $2, r.id FROM app.roles r WHERE r.workspace_id IS NULL AND r.key = 'editor'`,
      [h.ws, U.inviter1],
    );
    await markNeedsApproval(client, h.ws, U.inviter1);
    await plantCounter(client, h.ws, b.policy as string, DAY(26), 1);
  });
  const askA = (version: Planted) => send(keySeat(a.key, h.ws), h, version, DAY(22), [first]);
  if (!covered) await askA(p);
  await send(keySeat(b.key, h.ws), h, p, DAY(25), [second]);
  const later = await savedAgain(h, p, U.inviter1);
  if (covered) await askA(later);
  await send(keySeat(b.key, h.ws), h, later, DAY(26), [third]);
  await failsUnsent(second);
  return { h, a, b, p, first, second, third };
}
const openOfKind = async (p: Planted, kind: "publish" | "budget") =>
  (
    await t.rows("SELECT id FROM app.approval_requests WHERE post_id = $1 AND state = 'open' AND kind = $2", [
      p.post,
      kind,
    ])
  )[0]?.id as string;
const DECIDE_STEP = "SELECT * FROM app.decide_approval_step($1, $2, $3, NULL, $4::jsonb, $5, $6)";
const policyDecides = (ws: string, request: string, decision: "approve" | "reject") =>
  t.exec(seat(U.approver, ws), DECIDE_STEP, [ws, request, decision, FACTS, requestId(), IP]);
// The time of one channel comes, and it is put back where it was if admission passes it over.
async function admitOne(variant: string): Promise<string | undefined> {
  const [was] = await t.rows("SELECT due_at FROM app.post_variants WHERE id = $1", [variant]);
  const ops = () => t.rows("SELECT id FROM app.operations WHERE variant_id = $1", [variant]);
  const before = (await ops()).map((row) => row.id);
  await t.rows("UPDATE app.post_variants SET due_at = now() - interval '1 minute' WHERE id = $1", [variant]);
  expect((await t.admit()).error).toBeUndefined();
  const made = (await ops()).find((row) => !before.includes(row.id));
  if (!made) await t.rows("UPDATE app.post_variants SET due_at = $2 WHERE id = $1", [variant, was?.due_at]);
  return made?.id as string | undefined;
}

describe("the policy's request approved beside a budget request that names one of its channels", () => {
  it.each(["reject", "approve"] as const)(
    "leaves that channel waiting, when the budget request came of an answer of %s",
    async (answer) => {
      const w = await policyBeside(false);
      await decided(w.h, await openOfKind(w.p, "budget"), answer);
      const budget = await openOfKind(w.p, "budget");
      expect((await openRequests(w.p)).find((r) => r.kind === "budget")?.variants).toEqual([w.third]);
      expect(
        (await policyDecides(w.h.ws, await openOfKind(w.p, "publish"), "approve")).error,
      ).toBeUndefined();
      expect((await statesOf(w.p))[2]).toBe("needs_approval");
      expect(await admitOne(w.third)).toBeUndefined();
      await decided(w.h, budget, "approve");
      // The policy covers this version, so it is asked again, now with B's unit.
      expect(await openRequests(w.p)).toMatchObject([{ kind: "publish", variants: [w.third] }]);
      expect((await statesOf(w.p))[2]).toBe("needs_approval");
      expect((await unitsOf(w.p)).filter((u) => u.policy_id === w.b.policy)).toEqual([
        unit(w.b.policy, DAY(26)),
      ]);
    },
  );
});

describe("a budget approval under the policy that leaves a channel unpaid", () => {
  it("asks for that channel's budget before the policy's request, which leaves it out", async () => {
    const w = await policyBeside(true);
    await decided(w.h, await openOfKind(w.p, "budget"), "approve");
    const open = await openRequests(w.p);
    expect(open.sort((x, y) => String(x.kind).localeCompare(String(y.kind)))).toMatchObject([
      { kind: "budget", variants: [w.third] },
      { kind: "publish", variants: [w.first] },
    ]);
  });
});

type HalfHeld = Awaited<ReturnType<typeof halfHeld>>;
// A request of the kind given for the person's channel, newer than the budget request of the post.
const plantedBeside = (w: HalfHeld, kind: "edit" | "publish") =>
  t.admin(async (client) => {
    const { policy, plan } = await plantPolicy(client, w.h.ws, {});
    const planted = { post: w.p.post, version: w.p.version, variants: [w.first], channels: [] };
    return plantRequest(client, w.h.ws, { planted, policy, plan, kind });
  });
// The person asked for approval of the whole post, so their channel waits for the policy too.
async function askedBeside(w: HalfHeld): Promise<string> {
  const request = await plantedBeside(w, "publish");
  await t.admin((client) => markAsked(client, w.p.post, U.editor));
  await setRows(`UPDATE app.post_variants SET schedule_state = 'needs_approval' WHERE id = '${w.first}'`);
  return request;
}
// The same, but the policy's request is older than the budget request and was sent back for changes.
async function sentBackBeside(w: HalfHeld): Promise<string> {
  const request = await askedBeside(w);
  const older = `00000000-0000-7000-8000-${request.slice(-12)}`;
  await setRows(
    `UPDATE app.approval_requests SET state = 'changes_requested', id = '${older}' WHERE id = '${request}'`,
  );
  return older;
}
type Call = { who: string; sql: string; params: unknown[] };
const BESIDE_A_DECISION: [string, (w: HalfHeld) => Promise<Call>][] = [
  [
    "the undo of a budget approval, beside an edit of the post",
    async (w) => {
      await decided(w.h, w.request, "approve");
      await plantedBeside(w, "edit");
      return { who: U.admin, sql: UNDO, params: [w.h.ws, w.request, requestId(), IP] };
    },
  ],
  [
    "the cancel of the asking",
    async (w) => {
      await askedBeside(w);
      return { who: U.editor, sql: CANCEL, params: [w.h.ws, w.p.post, requestId(), IP] };
    },
  ],
  [
    "the withdrawal of one request",
    async (w) => {
      const request = await askedBeside(w);
      return { who: U.editor, sql: WITHDRAW, params: [w.h.ws, request, requestId(), IP] };
    },
  ],
  [
    "the cancel of the asking, after the policy asked for changes",
    async (w) => {
      await sentBackBeside(w);
      return { who: U.editor, sql: CANCEL, params: [w.h.ws, w.p.post, requestId(), IP] };
    },
  ],
  [
    "the withdrawal of a request sent back for changes",
    async (w) => {
      const request = await sentBackBeside(w);
      return { who: U.editor, sql: WITHDRAW, params: [w.h.ws, request, requestId(), IP] };
    },
  ],
];
const HELD_ROWS = `SELECT id FROM app.approval_requests WHERE post_id = $1 AND state IN ('open', 'changes_requested')
  ORDER BY id`;

// An unschedule takes every open request of the post and every one sent back for changes by id, then the post; a
// decision takes the open ones the same way. The second writer here waits behind the first of them, and the other
// writer then takes the rest.
describe("a call on a post while one of its requests is being decided", () => {
  it.each(BESIDE_A_DECISION)("lets both go through: %s", async (_name, prepare) => {
    const w = await halfHeld();
    const call = await prepare(w);
    const calling = await openTx(t.pool("app"), seat(call.who, w.h.ws));
    try {
      await t.admin(async (deciding) => {
        await deciding.query("BEGIN");
        await deciding.query(`${HELD_ROWS} LIMIT 1 FOR UPDATE`, [w.p.post]);
        const pid = (await calling.query("SELECT pg_backend_pid() AS pid")).rows[0].pid as number;
        const pending = calling.query(call.sql, call.params).then(
          () => undefined,
          (error: unknown) => error,
        );
        try {
          await waitsForLock(t.rows, pid, 4_000);
          await deciding.query(`${HELD_ROWS} FOR UPDATE`, [w.p.post]);
          await deciding.query("SELECT 1 FROM app.posts WHERE id = $1 FOR NO KEY UPDATE", [w.p.post]);
        } finally {
          await deciding.query("ROLLBACK");
          await pending;
        }
        expect(await pending).toBeUndefined();
      });
    } finally {
      await calling.query("ROLLBACK");
      calling.release();
    }
  });
});

// A number below `n`, from a fixed seed (mulberry32), so that a sequence that fails runs again as it was.
const seeded = (seed: number) => {
  let state = seed;
  return (n: number) => {
    state = (state + 0x6d2b79f5) | 0;
    let x = Math.imul(state ^ (state >>> 15), 1 | state);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) % n;
  };
};
type Dice = ReturnType<typeof seeded>;
const pick = <T>(dice: Dice, list: readonly T[]) => list[dice(list.length)] as T;

interface World {
  h: Home;
  p: Planted;
  agents: { key: string; policy: string; cap: number }[];
  dice: Dice;
  // What the test itself counted on a day of an agent, by `policy day`.
  planted: Map<string, number>;
  approved: { request: string; by: string }[];
  saves: number;
}
async function world(seed: number, covered: boolean): Promise<World> {
  const dice = seeded(seed);
  const h = await home({});
  const agents = [];
  for (let n = 0; n < 2; n++) {
    const cap = pick(dice, [0, 0, 1, 1, 1, 2]);
    const { key, policy } = await anotherAgent(h, cap);
    agents.push({ key, policy: policy as string, cap });
  }
  const p = await personsPost(h, 3);
  if (covered)
    await t.admin(async (client) => {
      await plantPolicy(client, h.ws, {});
      await markNeedsApproval(client, h.ws, U.editor);
    });
  return { h, p, agents, dice, planted: new Map(), approved: [], saves: 0 };
}

const nameOf = (w: World, variant: string) => `c${w.p.variants.indexOf(variant) + 1}`;
const namesOf = (w: World, variants: string[] | null) =>
  variants?.map((v) => nameOf(w, v)).join("+") ?? "all";
const someone = (w: World) => {
  // Each agent twice as often as the person.
  const n = w.dice(5) >> 1;
  const agent = w.agents[n];
  return agent
    ? { who: n === 0 ? "A" : "B", ctx: keySeat(agent.key, w.h.ws) }
    : { who: "person", ctx: seat(U.editor, w.h.ws) };
};
const dayOf = (w: World) => 25 + w.dice(3);
// Half the time one channel, else any set of them.
const someChannels = (w: World) => {
  const mask = w.dice(2) === 0 ? 1 << w.dice(3) : 1 + w.dice(7);
  return mask === 7 ? null : w.p.variants.filter((_, n) => mask & (1 << n));
};
// The generator reads after every step, so it reads on kept connections.
const q = async (sql: string, params: unknown[] = []) => (await t.adminPool().query(sql, params)).rows;
const currentVersion = async (w: World) =>
  (await q("SELECT current_version_id AS id FROM app.posts WHERE id = $1", [w.p.post]))[0]?.id as string;
// A refusal of the product is a legal answer. Any other error fails the sequence.
function answered(label: string, answer: Answer): string {
  const { error } = answer;
  if (!error) return label;
  if (!/^(SH4\d\d|42501)$/.test(error.code ?? ""))
    throw new Error(`${label}: ${error.code} ${error.message}`);
  return `${label} (refused: ${error.message})`;
}

// The channels that still wait to go out: only they can be moved or stopped.
const waitingOf = async (w: World) =>
  (
    await q(
      `SELECT id FROM app.post_variants WHERE post_id = $1 AND schedule_state IN ('scheduled', 'needs_approval')
       ORDER BY id`,
      [w.p.post],
    )
  ).map((row) => row.id as string);

// Answers nothing when the state holds nothing for the action to work on.
type Action = (w: World) => Promise<string | undefined>;
const sendStep: Action = async (w) => {
  const by = someone(w);
  const channels = someChannels(w);
  const day = dayOf(w);
  const post = { ...w.p, version: await currentVersion(w) };
  const answer = await send(by.ctx, w.h, post, DAY(day), channels);
  return answered(`${by.who} sends ${namesOf(w, channels)} day ${day}`, answer);
};
const saveStep: Action = async (w) => {
  const channels = await q("SELECT channel_id FROM app.post_variants WHERE post_id = $1 ORDER BY id", [
    w.p.post,
  ]);
  w.saves += 1;
  const words = { locale: null, post_type: "text", parts: [], settings: {}, media: [] };
  const variants = channels.map((c) => ({ channel_id: c.channel_id, ...words, text: `words ${w.saves}` }));
  const answer = await t.exec(seat(U.editor, w.h.ws), SAVE, [
    w.h.ws,
    w.p.post,
    await currentVersion(w),
    JSON.stringify({ draft: { variants } }),
    Buffer.alloc(32, w.saves),
  ]);
  return answered("a person saves a new version", answer);
};
const moveStep: Action = async (w) => {
  const by = someone(w);
  const waiting = await waitingOf(w);
  if (waiting.length === 0) return undefined;
  const variant = pick(w.dice, waiting);
  const day = dayOf(w);
  const answer = await move(by.ctx, w.h, variant, DAY(day), { confirm_approval_reset: true });
  return answered(`${by.who} moves ${nameOf(w, variant)} to day ${day}`, answer);
};
const stopStep: Action = async (w) => {
  const by = someone(w);
  const waiting = await waitingOf(w);
  if (waiting.length === 0) return undefined;
  const channels = w.dice(3) === 0 ? null : [pick(w.dice, waiting)];
  const answer = await t.exec(by.ctx, UNSCHEDULE, [w.h.ws, w.p.post, channels]);
  return answered(`${by.who} stops ${namesOf(w, channels)}`, answer);
};
const decideStep: Action = async (w) => {
  const open = await q(
    "SELECT id, kind FROM app.approval_requests WHERE post_id = $1 AND state = 'open' ORDER BY kind",
    [w.p.post],
  );
  if (open.length === 0) return undefined;
  const request = pick(w.dice, open);
  const id = request.id as string;
  const decision = w.dice(3) === 0 ? ("reject" as const) : ("approve" as const);
  const by = request.kind === "budget" ? U.admin : U.approver;
  const answer =
    request.kind === "budget"
      ? await t.exec(seat(by, w.h.ws), DECIDE, [w.h.ws, id, decision, requestId(), IP])
      : await policyDecides(w.h.ws, id, decision);
  if (!answer.error && decision === "approve") w.approved.push({ request: id, by });
  return answered(`${decision} of the ${request.kind} request`, answer);
};
const withdrawStep: Action = async (w) => {
  const open = await q(
    "SELECT id, kind FROM app.approval_requests WHERE post_id = $1 AND state = 'open' ORDER BY kind",
    [w.p.post],
  );
  if (open.length === 0) return undefined;
  const request = pick(w.dice, open);
  const args = [w.h.ws, request.id, requestId(), IP];
  const answer = await t.exec(seat(U.admin, w.h.ws), WITHDRAW, args);
  return answered(`the Admin withdraws the ${request.kind} request`, answer);
};
const undoStep: Action = async (w) => {
  const last = w.approved.pop();
  if (!last) return undefined;
  const args = [w.h.ws, last.request, requestId(), IP];
  return answered("undo of the last approval", await t.exec(seat(last.by, w.h.ws), UNDO, args));
};

// The send of one scheduled channel is admitted and dispatched, and then fails unsent or is answered with a receipt.
const sendEnds: Action = async (w) => {
  const waiting = await q(
    "SELECT id FROM app.post_variants WHERE post_id = $1 AND schedule_state = 'scheduled' ORDER BY id",
    [w.p.post],
  );
  if (waiting.length === 0) return undefined;
  const variant = pick(w.dice, waiting).id as string;
  const fails = w.dice(2) === 0;
  const op = await admitOne(variant);
  if (!op) return `${nameOf(w, variant)} is not admitted`;
  await setRows(
    `UPDATE app.post_variants SET schedule_state = 'in_progress' WHERE id = '${variant}';
     UPDATE app.operations SET state = 'dispatching', effect = '${fails ? "none" : "possible"}', fencing_token = 1,
       lease_owner = 'w1', lease_expires_at = now() + interval '1 minute', heartbeat_at = now() WHERE id = '${op}'`,
  );
  if (fails) await q(`${FAILED} id = $1`, [op]);
  else await receipt(w.h.ws, op);
  return `${nameOf(w, variant)} ${fails ? "fails unsent" : "goes out"}`;
};
const otherPost: Action = async (w) => {
  const agent = pick(w.dice, w.agents);
  const who = w.agents.indexOf(agent) === 0 ? "A" : "B";
  const day = DAY(dayOf(w));
  const key = `${agent.policy} ${day}`;
  const held = w.planted.get(key) ?? 0;
  const freeing = held > 0 && w.dice(2) === 0;
  const by = freeing ? -held : Math.max(agent.cap - (await usedBy(agent.policy, day)), 1);
  await q(
    `INSERT INTO app.agent_budget_counters AS n (workspace_id, policy_id, day, posts_used) VALUES ($1, $2, $3, $4)
     ON CONFLICT ON CONSTRAINT agent_budget_counters_pkey DO UPDATE SET posts_used = n.posts_used + $5`,
    [w.h.ws, agent.policy, day, Math.max(by, 0), by],
  );
  w.planted.set(key, held + by);
  return `another post ${freeing ? "frees" : "fills"} ${who}'s day ${day.slice(8)}`;
};

// How often each action is drawn. A new version between sends, and days that fill and free, come often.
const WEIGHTS: [Action, number][] = [
  [sendStep, 8],
  [saveStep, 5],
  [otherPost, 6],
  [decideStep, 6],
  [undoStep, 4],
  [moveStep, 2],
  [stopStep, 2],
  [sendEnds, 2],
  [withdrawStep, 2],
];
const ACTIONS = WEIGHTS.flatMap(([action, often]) => Array<Action>(often).fill(action));

// The facts that hold after any step. A channel the policy refused, or asked changes of, waits for its author.
const BROKEN = `
  WITH v AS (SELECT * FROM app.post_variants WHERE workspace_id = $1 AND post_id = $2),
  o AS (SELECT * FROM app.agent_channel_owners($1, $2)),
  named AS (SELECT r.kind, r.state, r.closed_reason, r.version_id, f.key::uuid AS variant_id, f.value AS print
    FROM app.approval_requests r, jsonb_each_text(r.variant_fingerprints) f WHERE r.post_id = $2)
  SELECT 'a: scheduled without its agent''s unit' AS fact, v.id FROM v JOIN o ON o.variant_id = v.id
    WHERE v.schedule_state = 'scheduled' AND NOT EXISTS (SELECT 1 FROM app.agent_post_units u
      WHERE u.post_id = $2 AND u.policy_id = o.policy_id)
  UNION ALL SELECT 'b: needs_approval in no open request', v.id FROM v WHERE v.schedule_state = 'needs_approval'
    AND NOT EXISTS (SELECT 1 FROM named n WHERE n.variant_id = v.id AND (n.state = 'open'
      OR (n.kind = 'publish' AND n.closed_reason IN ('rejected', 'changes_requested'))))
  UNION ALL SELECT 'c: budget request names what does not wait so', v.id FROM named n JOIN v ON v.id = n.variant_id
    WHERE n.kind = 'budget' AND n.state = 'open' AND (v.schedule_state <> 'needs_approval'
      OR NOT EXISTS (SELECT 1 FROM o WHERE o.variant_id = v.id)
      OR app.approval_fingerprint_for($1, v.id, 'publish', NULL) IS DISTINCT FROM n.print)
  UNION ALL SELECT 'e: scheduled and in an open request', v.id FROM v WHERE v.schedule_state = 'scheduled'
    AND EXISTS (SELECT 1 FROM named n WHERE n.variant_id = v.id AND n.state = 'open')
  UNION ALL SELECT 'f: budget request shows another version', v.id FROM named n JOIN v ON v.id = n.variant_id
    WHERE n.kind = 'budget' AND n.state = 'open' AND v.frozen_version_id IS DISTINCT FROM n.version_id
  UNION ALL SELECT 'g: published without its agent''s unit', v.id FROM v JOIN o ON o.variant_id = v.id
    WHERE v.published_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM app.agent_post_units u
      WHERE u.post_id = $2 AND u.policy_id = o.policy_id)`;
const COUNTED = `
  SELECT policy_id, day::text AS day, coalesce(n.posts_used, 0)::int AS used, coalesce(u.units, 0)::int AS units
  FROM (SELECT * FROM app.agent_budget_counters WHERE workspace_id = $1) n
  FULL JOIN (SELECT policy_id, day, count(*) AS units FROM app.agent_post_units WHERE workspace_id = $1
    GROUP BY policy_id, day) u USING (policy_id, day)`;
async function broken(w: World): Promise<string[]> {
  const found = await q(BROKEN, [w.h.ws, w.p.post]);
  const facts = found.map((row) => `${row.fact} (${nameOf(w, row.id as string)})`);
  for (const row of await q(COUNTED, [w.h.ws])) {
    const expected = Number(row.units) + (w.planted.get(`${row.policy_id} ${row.day}`) ?? 0);
    if (row.used !== expected)
      facts.push(`d: counter ${row.used}, units and planted ${expected}, ${row.day}`);
  }
  return facts;
}

type Waiting = Awaited<ReturnType<typeof over>>;

// A connected app an Admin has granted the right to decide, with a budget of its own as an agent.
const connectedApp = (ws: string) =>
  t.admin(async (client) => {
    const id = `budget-app-${randomUUID()}`;
    await client.query(
      `INSERT INTO auth.oauth_client (client_id, redirect_uris)
       VALUES ($1, '{https://client.example.test/cb}')`,
      [id],
    );
    const grant = (
      await client.query(
        `INSERT INTO app.oauth_workspace_grants (client_id, user_id, workspace_id, scopes)
         VALUES ($1, $2, $3, '{approvals:decide}') RETURNING id`,
        [id, U.admin, ws],
      )
    ).rows[0].id as string;
    await client.query(
      `INSERT INTO app.agent_policies (workspace_id, oauth_grant_id, mode, daily_post_cap, allowed_kinds)
       VALUES ($1, $2, 'bounded', 3, '{schedule}')`,
      [ws, grant],
    );
    return grant;
  });

interface PlainDecider {
  title: string;
  seatFor: (w: Waiting) => Promise<TenantCtx>;
}
const PLAIN: PlainDecider[] = [
  { title: "an Admin's session", seatFor: async (w) => seat(U.admin, w.h.ws) },
  {
    title: "a solo Owner",
    seatFor: async (w) => {
      await t.rows("DELETE FROM app.workspace_members WHERE workspace_id = $1 AND user_id <> $2", [
        w.h.ws,
        U.owner,
      ]);
      return seat(U.owner, w.h.ws);
    },
  },
  { title: "the person behind the agent", seatFor: async (w) => seat(U.editor, w.h.ws) },
  {
    title: "an API key",
    seatFor: async (w) => {
      const { key } = await t.admin((client) =>
        plantAgent(client, { ws: w.h.ws, createdBy: U.admin, scopes: ["approvals:decide"] }),
      );
      return keySeat(key, w.h.ws);
    },
  },
  {
    title: "a connected app",
    seatFor: async (w) => keySeat(await connectedApp(w.h.ws), w.h.ws, "oauth_client"),
  },
];

describe("a budget request is decided by its own decision only", () => {
  it.each(PLAIN)("no plain decide of $title moves an over-limit request", async ({ seatFor }) => {
    const w = await over();
    const by = await seatFor(w);
    const answer = await t.exec(by, DECIDE_STEP, [w.h.ws, w.request, "approve", FACTS, requestId(), IP]);
    expect([answer.error?.code, answer.error?.message]).toEqual(["SH409", "approval: budget_needs_admin"]);
    expect(await budgetRequests(w.b)).toEqual([{ state: "open" }]);
    expect(await decisionsOf(w.request)).toEqual([]);
    expect(await unitsOf(w.b)).toEqual([]);
  });
});

// Answers nothing for a sequence that keeps every fact, else its seed, its steps and what broke.
async function sequence(seed: number, covered: boolean): Promise<string | undefined> {
  const w = await world(seed, covered);
  const caps = w.agents.map((a) => a.cap).join("/");
  const steps: string[] = [];
  const report = (facts: string[]) =>
    `seed ${seed}, caps ${caps}:\n  ${steps.join("\n  ")}\n  => ${facts.join("; ")}`;
  while (steps.length < 18) {
    try {
      const step = await pick(w.dice, ACTIONS)(w);
      if (step === undefined) continue;
      steps.push(step);
    } catch (error) {
      return report([(error as Error).message]);
    }
    const facts = await broken(w);
    if (facts.length > 0) return report(facts);
  }
  return undefined;
}

describe("any sequence of real actions on a post two agents and a person send", () => {
  it.each([
    ["no approval policy", false, 40],
    ["a policy that covers the post", true, 22],
  ] as const)(
    "keeps every unit, counter and request after each step, with %s",
    async (_world, covered, seeds) => {
      const failed = [];
      for (let seed = 1; seed <= seeds; seed++) {
        const report = await sequence(seed, covered);
        if (report) failed.push(report);
      }
      expect(failed.length, failed.join("\n")).toBe(0);
    },
    120_000,
  );
});
