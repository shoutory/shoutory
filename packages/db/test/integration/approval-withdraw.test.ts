import { describe, expect, it } from "vitest";
import { plantAgent, plantCounter } from "../support/agent-seed.js";
import { approvalDb, FACTS, IP, LEDGER, requestId } from "../support/approval-db.js";
import {
  freshWorkspace,
  makeAgentPost,
  plantChannel,
  plantPolicy,
  plantPost,
  plantRequest,
  seat,
} from "../support/approval-seed.js";
import { U } from "../support/members-seed.js";

const t = approvalDb();

async function waiting(state: string) {
  return t.admin(async (client) => {
    const ws = await freshWorkspace(client);
    const { policy, plan } = await plantPolicy(client, ws);
    const planted = await plantPost(client, ws);
    const request = await plantRequest(client, ws, { planted, policy, plan, state });
    return { ws, request };
  });
}
const withdraw = (who: string, w: { ws: string; request: string }) =>
  t.exec(seat(who, w.ws), "SELECT app.withdraw_approval_request($1, $2, $3, $4)", [
    w.ws,
    w.request,
    requestId(),
    IP,
  ]);
const stateOf = async (request: string) =>
  (await t.rows("SELECT state, closed_reason FROM app.approval_requests WHERE id = $1", [request]))[0];

interface Sent {
  kind: "publish" | "budget";
  partly?: true;
}

// An agent's post waiting in a queue slot, with a unit of its day where the request is not the budget's, and in the
// partly published case a second target that already went out.
async function sent(o: Sent) {
  return t.admin(async (client) => {
    const ws = await freshWorkspace(client);
    const made = await plantPolicy(client, ws);
    const { key, policy } = await plantAgent(client, {
      ws,
      createdBy: U.editor,
      policy: { mode: "bounded" },
    });
    const channels = [await plantChannel(client, ws), await plantChannel(client, ws)];
    const planted = await plantPost(client, ws, {
      dueInSeconds: -60,
      channels: o.partly ? channels : channels.slice(0, 1),
    });
    await makeAgentPost(client, planted.post, key);
    const [first, second] = planted.variants as [string, string | undefined];
    if (second)
      await client.query(
        "UPDATE app.post_variants SET schedule_state = 'settled', presence = 'present', published_at = now() WHERE id = $1",
        [second],
      );
    const queue = (
      await client.query(
        "INSERT INTO app.queues (workspace_id, name, tz) VALUES ($1, 'q', 'UTC') RETURNING id",
        [ws],
      )
    ).rows[0].id as string;
    await client.query(
      `INSERT INTO app.queue_slot_claims (workspace_id, queue_id, slot_at, post_id)
       SELECT $1, $2, due_at, post_id FROM app.post_variants WHERE id = $3`,
      [ws, queue, first],
    );
    await client.query(
      `UPDATE app.posts SET queue_id = $2, queue_slot_at = (SELECT due_at FROM app.post_variants WHERE id = $3)
       WHERE id = $1`,
      [planted.post, queue, first],
    );
    if (o.kind === "publish") {
      await plantCounter(client, ws, policy as string, "2099-08-01", 1);
      await client.query(
        `INSERT INTO app.agent_post_units (workspace_id, post_id, policy_id, day)
         VALUES ($1, $2, $3, '2099-08-01')`,
        [ws, planted.post, policy],
      );
    }
    const request = await plantRequest(client, ws, {
      planted: { ...planted, variants: [first] },
      ...made,
      kind: o.kind,
      requestedBy: key,
    });
    const again = { ...made, planted: { ...planted, variants: [first] }, kind: o.kind, requestedBy: key };
    return { ws, request, post: planted.post, variant: first, policy: policy as string, again };
  });
}

// What a later request of the post holds: its target, its slot and its unit of the day.
const heldOf = async (w: { post: string; variant: string }) => [
  (
    await t.rows("SELECT schedule_state, due_at::text AS due FROM app.post_variants WHERE id = $1", [
      w.variant,
    ])
  )[0],
  await slotOf(w.post),
];

const slotOf = async (post: string) =>
  (
    await t.rows(
      `SELECT p.queue_slot_at IS NULL AS free,
         (SELECT u.policy_id FROM app.agent_post_units u WHERE u.post_id = p.id) AS unit,
         (SELECT count(*)::int FROM app.queue_slot_claims c WHERE c.post_id = p.id) AS claims
       FROM app.posts p WHERE p.id = $1`,
      [post],
    )
  )[0];

describe("withdrawing a publish or budget request", () => {
  it.each([
    { kind: "publish" },
    { kind: "publish", partly: true },
    { kind: "budget" },
    { kind: "budget", partly: true },
  ] as Sent[])("$kind, partly published $partly: its targets are drafts and nothing goes out", async (o) => {
    const w = await sent(o);
    expect((await withdraw(U.owner, w)).error).toBeUndefined();
    await t.exec(LEDGER, "SELECT * FROM app.admit_due_targets(500, $1::jsonb)", [FACTS], "worker");
    const variant = await t.rows("SELECT schedule_state FROM app.post_variants WHERE id = $1", [w.variant]);
    const operations = await t.rows("SELECT 1 FROM app.operations WHERE variant_id = $1", [w.variant]);
    expect([variant[0]?.schedule_state, operations.length, await slotOf(w.post)]).toEqual([
      "draft",
      0,
      // A post that has begun to go out has spent its unit.
      { free: true, unit: o.partly && o.kind === "publish" ? w.policy : null, claims: 0 },
    ]);
  });
});

describe("withdrawing a request the post has since replaced", () => {
  it.each([{ kind: "publish" }, { kind: "budget" }] as Sent[])(
    "$kind, rejected and asked again: withdrawing the old one leaves the new one as it was",
    async (o) => {
      const w = await sent(o);
      await t.rows(
        "UPDATE app.approval_requests SET state = 'changes_requested', closed_reason = 'rejected' WHERE id = $1",
        [w.request],
      );
      const later = await t.admin((client) => plantRequest(client, w.ws, w.again));
      const before = await heldOf(w);
      expect((await withdraw(U.owner, w)).error).toBeUndefined();
      expect(await heldOf(w)).toEqual(before);
      const decide =
        o.kind === "budget"
          ? "SELECT * FROM app.decide_budget_request($1, $2, 'approve', $3, $4)"
          : "SELECT * FROM app.decide_approval_step($1, $2, 'approve', NULL, $5::jsonb, $3, $4)";
      const facts = o.kind === "budget" ? [] : [FACTS];
      const answer = await t.exec(seat(U.admin, w.ws), decide, [w.ws, later, requestId(), IP, ...facts]);
      expect(answer.error?.message).toBeUndefined();
    },
  );
});

describe("withdrawing an edit request", () => {
  it("of an edit leaves the published post as it is", async () => {
    const w = await t.admin(async (client) => {
      const ws = await freshWorkspace(client);
      const made = await plantPolicy(client, ws);
      const planted = await plantPost(client, ws, { state: "scheduled" });
      await client.query(
        "UPDATE app.post_variants SET schedule_state = 'settled', published_at = now() WHERE post_id = $1",
        [planted.post],
      );
      await client.query("UPDATE app.posts SET status = 'published' WHERE id = $1", [planted.post]);
      const request = await plantRequest(client, ws, { planted, ...made, kind: "edit" });
      return { ws, request, post: planted.post };
    });
    expect((await withdraw(U.editor, w)).error).toBeUndefined();
    const post = await t.rows(
      `SELECT p.status, v.schedule_state FROM app.posts p JOIN app.post_variants v ON v.post_id = p.id
       WHERE p.id = $1`,
      [w.post],
    );
    expect(post).toEqual([{ status: "published", schedule_state: "settled" }]);
  });
});

describe("withdrawing an approval request", () => {
  it.each([
    { who: "editor", state: "open", ends: "withdrawn", why: undefined },
    { who: "admin", state: "open", ends: "withdrawn", why: undefined },
    { who: "owner", state: "changes_requested", ends: "withdrawn", why: undefined },
    { who: "approver", state: "open", ends: "open", why: "SH403" },
    { who: "editor", state: "approved", ends: "approved", why: "SH409" },
    { who: "editor", state: "withdrawn", ends: "withdrawn", why: "SH409" },
  ])("$who from $state: the request is $ends ($why)", async ({ who, state, ends, why }) => {
    const w = await waiting(state);
    const answer = await withdraw(U[who as keyof typeof U], w);
    expect(answer.error?.code).toBe(why);
    expect((await stateOf(w.request))?.state).toBe(ends);
  });

  it("writes its audit row and outbox row when it withdraws", async () => {
    const w = await waiting("open");
    expect((await withdraw(U.editor, w)).error).toBeUndefined();
    const audit = await t.rows(
      "SELECT count(*)::int AS n FROM app.audit_logs WHERE workspace_id = $1 AND action = 'approval.withdrawn'",
      [w.ws],
    );
    const outbox = await t.rows(
      "SELECT count(*)::int AS n FROM app.outbox WHERE workspace_id = $1 AND type = 'approval.withdrawn'",
      [w.ws],
    );
    expect([audit[0]?.n, outbox[0]?.n]).toEqual([1, 1]);
  });
});
