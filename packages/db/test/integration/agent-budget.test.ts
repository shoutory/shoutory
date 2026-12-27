import { describe, expect, it } from "vitest";
import { plantAgent, plantCounter, usedOn } from "../support/agent-seed.js";
import { approvalDb, FACTS, IP, LEDGER, requestId } from "../support/approval-db.js";
import {
  freshWorkspace,
  markNeedsApproval,
  plantChannel,
  plantPolicy,
  plantPost,
  seat,
} from "../support/approval-seed.js";
import { keySeat } from "../support/key-seed.js";
import { U } from "../support/members-seed.js";
import { holdThenRace, openTx } from "../support/race.js";

// The daily post cap of an agent is kept by the database: one unit per post that is scheduled, queued or published
// now, taken by one conditional update of the counter row, so two callers can never pass the cap. Days are fixed dates
// far ahead, so no test reads the clock; the publish-now row reads the day the post itself names.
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
const unitOf = async (p: Planted) =>
  (
    await t.rows("SELECT budget_policy_id, budget_day::text AS day FROM app.posts WHERE id = $1", [p.post])
  )[0];
const budgetRequests = (p: Planted) =>
  t.rows("SELECT state FROM app.approval_requests WHERE post_id = $1 AND kind = 'budget'", [p.post]);

describe("the unit of a post", () => {
  it("is taken by a scheduled post for the day it is due and by no draft", async () => {
    const h = await home({});
    const [p] = h.posts as [Planted];
    expect(await used(h, DAY(1))).toBe(0);
    expect((await sched(h, p, DAY(1))).error).toBeUndefined();
    expect(await used(h, DAY(1))).toBe(1);
    expect(await unitOf(p)).toEqual({ budget_policy_id: h.policy, day: DAY(1) });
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
    const held = await unitOf(p);
    expect(held?.budget_policy_id).toBe(h.policy);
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
    expect((await unitOf(a))?.budget_policy_id).toBeNull();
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
    expect(await unitOf(p)).toEqual({ budget_policy_id: h.policy, day });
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
    expect((await unitOf(p))?.budget_policy_id).toBeNull();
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
    expect([(await unitOf(a))?.budget_policy_id, (await unitOf(b))?.budget_policy_id]).toEqual([
      h.policy,
      h.policy,
    ]);
    await sched(h, c, DAY(4));
    expect((await unitOf(c))?.budget_policy_id).toBeNull();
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
    expect((await unitOf(p))?.budget_policy_id).toBe(h.policy);
    const rest = p.variants.slice(1);
    expect((await t.exec(keySeat(h.key, h.ws), UNSCHEDULE, [h.ws, p.post, rest])).error).toBeUndefined();
    expect(await used(h, DAY(5))).toBe(0);
    expect((await unitOf(p))?.budget_policy_id).toBeNull();
  });

  it("moves its unit to the day of the earliest variant when the earliest one is rescheduled", async () => {
    const h = await home({ variants: 2 });
    const [p] = h.posts as [Planted];
    const [early, late] = p.variants as [string, string];
    await sched(h, p, DAY(6), [early]);
    await sched(h, p, DAY(9), [late]);
    expect(await unitOf(p)).toEqual({ budget_policy_id: h.policy, day: DAY(6) });
    const [local, instant] = at(DAY(12));
    const moved = await t.exec(keySeat(h.key, h.ws), RESCHEDULE, [
      h.ws,
      early,
      JSON.stringify({ local_due: local, due_tz: "UTC", due_at: instant }),
    ]);
    expect(moved.error).toBeUndefined();
    expect(await unitOf(p)).toEqual({ budget_policy_id: h.policy, day: DAY(9) });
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
    expect((await unitOf(a))?.budget_policy_id).toBeNull();
    expect([await used(h, DAY(13)), await used(h, DAY(14))]).toEqual([0, 1]);
    expect(await budgetRequests(a)).toEqual([{ state: "open" }]);
  });
});

describe("the next free slot of a queue", () => {
  it("takes a unit, and over the cap takes none and waits for a person", async () => {
    const h = await home({ cap: 1, posts: 2 });
    const [a, b] = h.posts as [Planted, Planted];
    const queue = await t.admin(async (client) => {
      const q = (
        await client.query(
          "INSERT INTO app.queues (workspace_id, name, tz) VALUES ($1, 'budget-queue', 'UTC') RETURNING id",
          [h.ws],
        )
      ).rows[0].id as string;
      for (const post of [a, b])
        for (const variant of post.variants) {
          await client.query(
            `INSERT INTO app.queue_channels (workspace_id, queue_id, channel_id)
             SELECT workspace_id, $2, channel_id FROM app.post_variants WHERE id = $1 ON CONFLICT DO NOTHING`,
            [variant, q],
          );
        }
      return q;
    });
    const first = new Date(Date.now() + 3 * 86_400_000);
    first.setUTCHours(9, 0, 0, 0);
    const second = new Date(first.getTime() + 3_600_000);
    const claim = (p: Planted) =>
      t.exec(
        keySeat(h.key, h.ws),
        `SELECT * FROM app.allocate_queue_slot($1, $2, $3, 'slot', ARRAY[$5::timestamptz, $6::timestamptz], 0, $4)`,
        [h.ws, queue, p.post, p.version, first.toISOString(), second.toISOString()],
      );
    expect((await claim(a)).error).toBeUndefined();
    expect((await unitOf(a))?.budget_policy_id).toBe(h.policy);
    const over = await claim(b);
    expect(over.error?.message ?? "").not.toContain("agent_policy_required");
    expect((await unitOf(b))?.budget_policy_id).toBeNull();
    expect(await budgetRequests(b)).toEqual([{ state: "open" }]);
    expect(await used(h, first.toISOString().slice(0, 10))).toBe(1);
  });
});

describe("two callers at the cap", () => {
  const keyTx = (h: Home) => openTx(t.pool("app"), keySeat(h.key, h.ws));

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
    const held = [(await unitOf(a))?.budget_policy_id, (await unitOf(b))?.budget_policy_id];
    expect(held).toEqual([h.policy, null]);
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
    expect([(await unitOf(a))?.budget_policy_id, (await unitOf(b))?.budget_policy_id]).toEqual([
      null,
      h.policy,
    ]);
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
    expect((await unitOf(b))?.budget_policy_id).toBe(h.policy);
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
    expect((await unitOf(w.b))?.budget_policy_id).toBe(w.h.policy);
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

  it("leaves the post unscheduled with its reason when the request is refused", async () => {
    const w = await over();
    expect((await decide(U.admin, w, "reject")).error).toBeUndefined();
    expect((await unitOf(w.b))?.budget_policy_id).toBeNull();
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
    expect((await unitOf(foreign.b))?.budget_policy_id).toBeNull();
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
  return { h, p, day: (await unitOf(p))?.day as string };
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
const anotherAgent = (h: Home) =>
  t.admin((client) =>
    plantAgent(client, {
      ws: h.ws,
      createdBy: U.editor,
      scopes: ["posts:schedule"],
      policy: { mode: "bounded" },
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
