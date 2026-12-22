import type { Client } from "pg";
import { describe, expect, it } from "vitest";
import type { TenantCtx } from "../../src/context/with-tenant.js";
import { plantAgent, plantCounter } from "../support/agent-seed.js";
import { AT, approvalDb, FACTS, IP, LEDGER, requestId, SCHEDULE } from "../support/approval-db.js";
import {
  askerOf,
  freshWorkspace,
  makeAgentPost,
  markAsked,
  markNeedsApproval,
  plantChannel,
  plantOperation,
  plantPolicy,
  plantPost,
  plantRequest,
  plantVersion,
  type Step,
  seat,
} from "../support/approval-seed.js";
import { plantHolder } from "../support/custom-roles-seed.js";
import { jobAs, SQL, seatIn, subjectHmac } from "../support/erasure-seed.js";
import { keySeat } from "../support/key-seed.js";
import { OA, U } from "../support/members-seed.js";
import {
  PORTAL_DECIDE,
  plantContact,
  plantGrant,
  plantPortalPolicy,
  portalCtx,
  portalDecideParams,
  portalExec,
} from "../support/portal-seed.js";
import { holdThenRace, openTx } from "../support/race.js";

// One post sent for approval on request: who may ask, who then decides, and every way the post could still go out.
const t = approvalDb();

const SCHEDULE_ASK = `SELECT * FROM app.post_schedule($1, $2, $3::uuid[], ${AT}, $4, NULL, true)`;
const PUBLISH = "SELECT * FROM app.post_publish_now($1, $2, NULL, $3)";
const QUEUE = `SELECT * FROM app.allocate_queue_slot($1, $2, $3, 'slot', $4::timestamptz[], 60, $5,
  $6::uuid[], NULL, NULL, NULL)`;
const QUEUE_ASK = QUEUE.replace("NULL, NULL, NULL)", "NULL, NULL, NULL, true)");
const DECIDE = "SELECT * FROM app.decide_approval_step($1, $2, 'approve', NULL, $3::jsonb, $4, $5)";
const SWITCH = "SELECT app.member_needs_approval_set($1, $2, $3, $4, $5)";
const REMOVE = "SELECT app.member_remove($1, $2, $3, $4)";
const WITHDRAW = "SELECT app.withdraw_approval_request($1, $2, $3, $4)";
const { admit } = t;
const tomorrow = () => new Date(Date.now() + 86_400_000).toISOString();

const members = (...approvers: string[]): Step[] => [
  { step_no: 1, kind: "members", min_approvals: 1, approvers },
];

interface Home {
  ws: string;
  post: string;
  version: string;
  variants: string[];
  channels: string[];
  key?: string;
  agentPolicy?: string;
}
interface HomeOptions {
  steps?: Step[];
  policy?: false;
  channels?: number;
  author?: string;
  agent?: "bounded" | "supervised";
  origins?: string[];
}

async function policyOf(client: Client, ws: string, o: HomeOptions): Promise<void> {
  if (o.policy === false) return;
  const { policy } = await plantPolicy(client, ws, { steps: o.steps ?? members(U.approver) });
  if (o.origins)
    await client.query("UPDATE app.approval_policies SET covered_origins = $2 WHERE id = $1", [
      policy,
      o.origins,
    ]);
}

// A workspace with a one-approver policy (unless told not) and an unmarked author's draft, or an agent's.
async function home(o: HomeOptions = {}): Promise<Home> {
  return t.admin(async (client) => {
    const ws = await freshWorkspace(client);
    await policyOf(client, ws, o);
    const agent = o.agent
      ? await plantAgent(client, {
          ws,
          createdBy: U.editor,
          scopes: ["posts:schedule", "drafts:create", "approvals:decide"],
          policy: { mode: o.agent, cap: 1 },
        })
      : undefined;
    const channels = [];
    for (let at = 0; at < (o.channels ?? 1); at++) channels.push(await plantChannel(client, ws));
    const author = agent?.key ?? o.author ?? U.editor;
    const planted = await plantPost(client, ws, { state: "draft", channels, author });
    if (agent) await makeAgentPost(client, planted.post, agent.key);
    const extra = agent ? { key: agent.key, agentPolicy: agent.policy as string } : {};
    return {
      ws,
      post: planted.post,
      version: planted.version,
      variants: planted.variants,
      channels,
      ...extra,
    };
  });
}

const asker = (post: string) => t.admin((client) => askerOf(client, post));
const ask = (post: string, by: string) => t.admin((client) => markAsked(client, post, by));
const requestsOf = (post: string) =>
  t.rows(
    "SELECT id, kind, state, step_plan FROM app.approval_requests WHERE post_id = $1 ORDER BY created_at, id",
    [post],
  );
const liveOf = async (post: string) =>
  (await requestsOf(post)).filter((r) => r.state === "open" || r.state === "changes_requested");
const stepKinds = (plan: unknown) => (plan as { kind: string }[]).map((step) => step.kind);
const statesOf = async (post: string) =>
  (await t.rows("SELECT schedule_state FROM app.post_variants WHERE post_id = $1 ORDER BY id", [post])).map(
    (row) => row.schedule_state,
  );
const publishOps = async (post: string) =>
  (
    await t.rows(
      `SELECT count(*)::int AS n FROM app.operations o JOIN app.post_variants v ON v.id = o.variant_id
       WHERE v.post_id = $1 AND o.kind = 'publish' AND o.state <> 'missed'`,
      [post],
    )
  )[0]?.n;
type Answered = { error?: { message?: string } | undefined };
const reason = (answer: Answered) => answer.error?.message;

const schedule = (h: Home, ctx: TenantCtx = seat(U.editor, h.ws)) =>
  t.exec(ctx, SCHEDULE, [h.ws, h.post, null, h.version]);
const askSchedule = (h: Home, who = U.editor, variants: string[] | null = null) =>
  t.exec(seat(who, h.ws), SCHEDULE_ASK, [h.ws, h.post, variants, h.version]);
const decide = (ctx: TenantCtx, ws: string, request: string) =>
  t.exec(ctx, DECIDE, [ws, request, FACTS, requestId(), IP]);

// A queue over every channel of the post.
async function makeQueue(post: string): Promise<string> {
  const made = await t.rows(
    `WITH queue AS (INSERT INTO app.queues (workspace_id, name, tz)
       SELECT workspace_id, 'ask-queue', 'UTC' FROM app.posts WHERE id = $1 RETURNING id, workspace_id),
     linked AS (INSERT INTO app.queue_channels (workspace_id, queue_id, channel_id)
       SELECT q.workspace_id, q.id, v.channel_id FROM queue q, app.post_variants v WHERE v.post_id = $1)
     SELECT id FROM queue`,
    [post],
  );
  return made[0]?.id as string;
}
const queueAdd = (h: Home, queue: string, sql: string, slot: string, variants: string[] | null = null) =>
  t.exec(seat(U.editor, h.ws), sql, [h.ws, queue, h.post, [slot], h.version, variants]);

describe("asking for approval at the definer", () => {
  it("refuses with no_eligible_approver when nobody but the asker can decide, and keeps no ask", async () => {
    const h = await home({ steps: members(U.editor) });
    expect(reason(await askSchedule(h))).toContain("no_eligible_approver");
    expect([await statesOf(h.post), await asker(h.post)]).toEqual([["draft"], null]);
  });
});

describe("asking over a post that is already scheduled or in a queue", () => {
  it("refuses an ask that leaves out an unsent scheduled channel and changes nothing", async () => {
    const h = await home({ channels: 2 });
    expect((await schedule(h)).error).toBeUndefined();
    const answer = await askSchedule(h, U.editor, [h.variants[0] as string]);
    expect(reason(answer)).toBe("post: approval_whole_post");
    expect([await statesOf(h.post), await liveOf(h.post), await asker(h.post)]).toEqual([
      ["scheduled", "scheduled"],
      [],
      null,
    ]);
  });

  it.each([
    { title: "both channels at the held slot", held: 2 },
    { title: "one channel of two at the held slot", held: 1 },
  ])("a queue add with the ask on $title opens one request over all of them", async ({ held }) => {
    const h = await home({ channels: 2 });
    const queue = await makeQueue(h.post);
    const slot = tomorrow();
    expect(reason(await queueAdd(h, queue, QUEUE, slot, h.variants.slice(0, held)))).toBeUndefined();
    expect(reason(await queueAdd(h, queue, QUEUE_ASK, slot))).toBeUndefined();
    expect([(await liveOf(h.post)).length, await statesOf(h.post)]).toEqual([
      1,
      ["needs_approval", "needs_approval"],
    ]);
  });

  it("lets a person who may cancel the present ask replace the asker, and nobody else", async () => {
    const h = await home({ steps: members(U.approver, U.admin, U.owner) });
    expect(reason(await askSchedule(h, U.admin))).toBeUndefined();
    expect(reason(await askSchedule(h, U.editor))).toBeUndefined();
    expect(await asker(h.post)).toBe(U.admin);
    expect(reason(await askSchedule(h, U.owner))).toBeUndefined();
    expect(await asker(h.post)).toBe(U.owner);
  });
});

interface Asked {
  title: string;
  asker: "editor" | "owner" | "admin" | "agent" | "solo";
  refused: ("asker" | "holder" | "asker's agent")[];
}
const DECIDERS: Asked[] = [
  { title: "an unmarked member", asker: "editor", refused: ["asker", "asker's agent"] },
  { title: "an Owner", asker: "owner", refused: ["asker", "asker's agent"] },
  { title: "an Admin", asker: "admin", refused: ["asker", "asker's agent"] },
  { title: "a direct agent", asker: "agent", refused: ["asker", "holder"] },
  { title: "a solo user with a client step", asker: "solo", refused: ["asker"] },
];

// The asker's own agent for a person, and for a solo user a portal step and no other member.
async function around(row: Asked, h: Home, person: string) {
  return t.admin(async (client) => {
    const contact = await plantContact(client, h.ws);
    const agent =
      row.asker === "agent" || row.asker === "solo"
        ? undefined
        : await plantAgent(client, {
            ws: h.ws,
            createdBy: person,
            scopes: ["approvals:decide"],
            policy: { mode: "bounded" },
          });
    if (row.asker !== "solo") return { contact, key: agent?.key };
    await client.query("UPDATE app.approval_policies SET active = false WHERE workspace_id = $1", [h.ws]);
    await plantPortalPolicy(client, h.ws, [contact]);
    await client.query("DELETE FROM app.workspace_members WHERE workspace_id = $1 AND user_id <> $2", [
      h.ws,
      person,
    ]);
    return { contact, key: undefined };
  });
}

// An asked post of this asker, sent through post_schedule.
async function askedBy(row: Asked) {
  const person = row.asker === "agent" ? U.editor : row.asker === "solo" ? U.owner : U[row.asker];
  const h = await home({
    ...(row.asker === "agent" ? { agent: "bounded" } : { author: person }),
    steps: members(U.approver, U.admin, U.owner, U.editor),
  });
  const extra = await around(row, h, person);
  await ask(h.post, row.asker === "agent" ? (h.key as string) : person);
  expect((await schedule(h, seat(person, h.ws))).rows[0]).toMatchObject({ outcome: "needs_approval" });
  const request = (await liveOf(h.post))[0]?.id as string;
  return { h, ...extra, request, person };
}
type Sent = Awaited<ReturnType<typeof askedBy>>;

async function clientApproves(s: Sent) {
  const { grant } = await t.admin((client) =>
    plantGrant(client, s.h.ws, s.contact, { items: [{ post: s.h.post, version: s.h.version }] }),
  );
  return portalExec(
    t.pool("app"),
    portalCtx(s.h.ws, grant),
    "review",
    PORTAL_DECIDE,
    portalDecideParams(s.h.ws, s.request, FACTS, requestId(), IP, "approve", null),
  );
}

describe("who decides an asked post", () => {
  it.each(DECIDERS)("$title: the asker and their pair cannot, another can", async (row) => {
    const s = await askedBy(row);
    const ctxs: Record<string, TenantCtx> = {
      asker: row.asker === "agent" ? keySeat(s.h.key as string, s.h.ws) : seat(s.person, s.h.ws),
      holder: seat(U.editor, s.h.ws),
      "asker's agent": keySeat(s.key ?? "", s.h.ws),
    };
    for (const name of row.refused) {
      const answer = await decide(ctxs[name] as TenantCtx, s.h.ws, s.request);
      expect([name, reason(answer)]).toEqual([name, "approval: self_approval_forbidden"]);
    }
    expect(await publishOps(s.h.post)).toBe(0);
    const other = row.asker === "admin" ? U.owner : U.admin;
    const done =
      row.asker === "solo" ? await clientApproves(s) : await decide(seat(other, s.h.ws), s.h.ws, s.request);
    expect(done.rows[0]).toMatchObject({ request_state: "approved" });
  });

  it("leaves the asker out of the inbox, the count, the request view and the request notice", async () => {
    const s = await askedBy(DECIDERS[2] as Asked);
    const as = seat(s.person, s.h.ws);
    const inbox = await t.exec(as, "SELECT * FROM app.approval_inbox($1, NULL::jsonb, 50)", [s.h.ws]);
    const count = await t.exec(as, "SELECT app.approval_decidable_count($1) AS n", [s.h.ws]);
    const view = await t.exec(as, "SELECT app.approval_request_view($1, $2) AS view", [s.h.ws, s.request]);
    const shown = view.rows[0]?.view as { can_decide: boolean } | undefined;
    expect([inbox.rows.length, count.rows[0]?.n, shown?.can_decide]).toEqual([0, 0, false]);
    const events = await t.rows(
      "SELECT id, payload FROM app.outbox WHERE workspace_id = $1 AND type = 'approval.requested'",
      [s.h.ws],
    );
    for (const event of events) {
      const fanned = await t.exec(
        LEDGER,
        "SELECT app.notification_fan_out('approval.requested', $1, $2, $3::jsonb)",
        [event.id, s.h.ws, JSON.stringify(event.payload)],
        "worker",
      );
      expect(fanned.error).toBeUndefined();
    }
    const told = await t.rows("SELECT user_id FROM app.notifications WHERE workspace_id = $1", [s.h.ws]);
    expect(told.map((row) => row.user_id)).not.toContain(s.person);
    expect(told.map((row) => row.user_id)).toContain(U.approver);
  });
});

describe("the ask puts the post under the policy whatever it came from", () => {
  it.each([
    { title: "an unmarked person's direct agent", agent: "bounded" as const, marked: false },
    { title: "a marked person's direct agent", agent: "bounded" as const, marked: true },
    { title: "a supervised agent", agent: "supervised" as const, marked: false },
  ])("$title on an origin the policy leaves out gets the policy's steps", async ({ agent, marked }) => {
    const h = await home({ agent, origins: ["ui"] });
    if (marked) await t.admin((client) => markNeedsApproval(client, h.ws, U.editor));
    await ask(h.post, h.key as string);
    expect((await schedule(h)).rows[0]).toMatchObject({ outcome: "needs_approval" });
    expect(stepKinds((await liveOf(h.post))[0]?.step_plan)).toEqual(["members"]);
  });

  it("asks the policy's steps after the budget is approved for an agent over its cap", async () => {
    const h = await home({ agent: "bounded" });
    await t.admin((client) => plantCounter(client, h.ws, h.agentPolicy as string, "2099-07-01", 1));
    await ask(h.post, h.key as string);
    expect((await schedule(h, keySeat(h.key as string, h.ws))).error).toBeUndefined();
    const [budget] = await liveOf(h.post);
    expect(budget?.kind).toBe("budget");
    const done = await t.exec(
      seat(U.owner, h.ws),
      "SELECT * FROM app.decide_budget_request($1, $2, 'approve', $3, $4)",
      [h.ws, budget?.id, requestId(), IP],
    );
    expect(done.error).toBeUndefined();
    expect((await liveOf(h.post)).map((r) => [r.kind, stepKinds(r.step_plan)])).toEqual([
      ["publish", ["members"]],
    ]);
  });
});

describe("what an asked post's approval and coverage keep", () => {
  it("admits an approved asked post of an origin the policy leaves out, with its grant", async () => {
    const h = await t.admin(async (client) => {
      const ws = await freshWorkspace(client);
      const made = await plantPolicy(client, ws, { steps: members(U.approver) });
      await client.query("UPDATE app.approval_policies SET covered_origins = '{ui}' WHERE id = $1", [
        made.policy,
      ]);
      const planted = await plantPost(client, ws, { dueInSeconds: -60 });
      await client.query("UPDATE app.posts SET origin = 'api' WHERE id = $1", [planted.post]);
      await markAsked(client, planted.post, U.editor);
      const request = await plantRequest(client, ws, { planted, ...made });
      return { ws, post: planted.post, request };
    });
    expect((await decide(seat(U.approver, h.ws), h.ws, h.request)).error).toBeUndefined();
    await admit();
    const operations = await t.rows(
      `SELECT o.approval_grant_id IS NOT NULL AS granted FROM app.operations o
       JOIN app.post_variants v ON v.id = o.variant_id WHERE v.post_id = $1`,
      [h.post],
    );
    expect(operations).toEqual([{ granted: true }]);
  });

  it.each([
    { deletes: true, covered: "policy" },
    { deletes: false, covered: "none" },
  ])("covers a delete of an asked post by the toggle: $deletes is $covered", async ({ deletes, covered }) => {
    const h = await t.admin(async (client) => {
      const ws = await freshWorkspace(client);
      await plantPolicy(client, ws, { deletes });
      const planted = await plantPost(client, ws, { state: "scheduled" });
      await markAsked(client, planted.post, U.editor);
      return { ws, post: planted.post };
    });
    const found = await t.rows("SELECT app.approval_coverage($1, $2, 'delete', $3) AS covered", [
      h.ws,
      h.post,
      U.editor,
    ]);
    expect(found[0]?.covered).toBe(covered);
  });
});

// A scheduled, ungranted post that was asked and whose due time is the seconds given from now.
async function dueAsked(dueInSeconds = -60): Promise<Home> {
  return t.admin(async (client) => {
    const ws = await freshWorkspace(client);
    await plantPolicy(client, ws, { steps: members(U.approver) });
    const planted = await plantPost(client, ws, { state: "scheduled", dueInSeconds });
    await markAsked(client, planted.post, U.editor);
    return { ws, ...planted };
  });
}

const WAYS: [string, (h: Home) => Promise<unknown>][] = [
  ["the due time", () => admit()],
  ["publish now by the asker", (h) => t.exec(seat(U.editor, h.ws), PUBLISH, [h.ws, h.post, h.version])],
  ["publish now by an Admin", (h) => t.exec(seat(U.admin, h.ws), PUBLISH, [h.ws, h.post, h.version])],
  ["a queue add", async (h) => queueAdd(h, await makeQueue(h.post), QUEUE, tomorrow())],
];

describe("an asked post that nobody decided goes out by no way", () => {
  it.each(WAYS)("%s makes no publish operation and leaves it waiting", async (_name, go) => {
    const h = await dueAsked();
    await go(h);
    await admit();
    expect([await publishOps(h.post), await statesOf(h.post)]).toEqual([0, ["needs_approval"]]);
  });

  it("a resolution of a missed target returns it to approval", async () => {
    const h = await dueAsked(-3 * 3600);
    const variant = h.variants[0] as string;
    const operation = await t.admin(async (client) => {
      await client.query("UPDATE app.post_variants SET schedule_state = 'in_progress' WHERE id = $1", [
        variant,
      ]);
      const channel = h.channels[0] as string;
      return plantOperation(client, h.ws, { variant, channel, state: "missed" });
    });
    const later = {
      local_due: "2099-07-01T10:00",
      due_tz: "UTC",
      due_at: "2099-07-01T10:00:00Z",
      due_disambiguation: "earlier",
      confirm_approval_reset: true,
    };
    const answer = await t.exec(
      seat(U.owner, h.ws),
      "SELECT * FROM app.resolve_operation($1, $2, 'reschedule', $3::jsonb)",
      [h.ws, operation, JSON.stringify(later)],
    );
    expect(answer.error).toBeUndefined();
    await admit();
    expect([await statesOf(h.post), await publishOps(h.post)]).toEqual([["needs_approval"], 0]);
  });
});

// An asked post waiting on its request, the state every later step of its life starts from.
async function asked(steps = members(U.approver, U.admin)) {
  const h = await home({ steps });
  await ask(h.post, U.editor);
  await schedule(h);
  return { h, request: (await liveOf(h.post))[0]?.id as string };
}

async function newVersion(h: Home): Promise<Home> {
  const version = await t.admin(async (client) => {
    const made = await plantVersion(client, h.ws, h.post, 2, U.editor);
    await client.query("UPDATE app.posts SET current_version_id = $2 WHERE id = $1", [h.post, made]);
    return made;
  });
  return { ...h, version };
}

const LIFE: [string, (h: Home, request: string) => Promise<{ error?: unknown }>][] = [
  [
    "rescheduling",
    (h) => {
      const moved = {
        variant_id: h.variants[0],
        local_due: "2099-08-01T10:00",
        due_tz: "UTC",
        due_at: "2099-08-01T10:00:00Z",
        due_disambiguation: "earlier",
        confirm_approval_reset: true,
      };
      return t.exec(seat(U.editor, h.ws), "SELECT * FROM app.post_reschedule($1, $2, $3::jsonb)", [
        h.ws,
        h.variants[0],
        JSON.stringify(moved),
      ]);
    },
  ],
  [
    "unscheduling and scheduling again",
    async (h) => {
      await t.exec(seat(U.editor, h.ws), "SELECT app.post_unschedule($1, $2, NULL::uuid[])", [h.ws, h.post]);
      return schedule(h);
    },
  ],
  ["an Editor's new version and scheduling again", async (h) => schedule(await newVersion(h))],
  [
    "withdrawing and scheduling again",
    async (h, request) => {
      await t.exec(seat(U.editor, h.ws), WITHDRAW, [h.ws, request, requestId(), IP]);
      return schedule(h);
    },
  ],
  [
    "an approval and then an edit",
    async (h, request) => {
      await decide(seat(U.approver, h.ws), h.ws, request);
      return schedule(await newVersion(h));
    },
  ],
];

describe("the ask stays with the post", () => {
  it.each(LIFE)("after %s it waits for approval again", async (_name, go) => {
    const { h, request } = await asked();
    expect((await go(h, request)).error).toBeUndefined();
    await admit();
    expect([await statesOf(h.post), await publishOps(h.post), (await liveOf(h.post)).length]).toEqual([
      ["needs_approval"],
      0,
      1,
    ]);
  });
});

async function erase(ws: string, person: string) {
  const request = await t.exec(seatIn({ org: OA, ws }, person), SQL.requestErasure, [
    "user",
    person,
    ws,
    requestId(),
    IP,
    subjectHmac(person),
  ]);
  expect(request.error).toBeUndefined();
  const applied = await t.exec(
    jobAs("erasure"),
    SQL.applyErasure,
    [request.rows[0]?.id, new Date()],
    "worker",
  );
  expect(applied.error).toBeUndefined();
}

describe("an asked post when its people change", () => {
  it("stays waiting when a marked writer is switched off", async () => {
    const { h } = await asked();
    await t.admin((client) => markNeedsApproval(client, h.ws, U.editor));
    const off = await t.exec(seat(U.owner, h.ws), SWITCH, [h.ws, U.editor, false, requestId(), IP]);
    expect(off.error).toBeUndefined();
    await admit();
    expect([await statesOf(h.post), await publishOps(h.post)]).toEqual([["needs_approval"], 0]);
  });

  it("stays waiting and others decide it when the asker leaves", async () => {
    const { h, request } = await asked();
    const left = await t.exec(seat(U.editor, h.ws), REMOVE, [h.ws, U.editor, requestId(), IP]);
    expect(left.error).toBeUndefined();
    await admit();
    expect([await statesOf(h.post), await publishOps(h.post), await asker(h.post)]).toEqual([
      ["needs_approval"],
      0,
      U.editor,
    ]);
    expect((await decide(seat(U.approver, h.ws), h.ws, request)).error).toBeUndefined();
  });

  it("stays waiting and others decide it when the asker is erased", async () => {
    const { h, request } = await asked();
    const person = await t.admin(async (client) => {
      const { id } = await plantHolder(client, h.ws, "editor");
      await client.query(
        "INSERT INTO app.organization_members (organization_id, user_id, org_role) VALUES ($1, $2, 'member')",
        [OA, id],
      );
      return id;
    });
    await ask(h.post, person);
    await erase(h.ws, person);
    await admit();
    expect([await statesOf(h.post), await publishOps(h.post), await asker(h.post)]).toEqual([
      ["needs_approval"],
      0,
      person,
    ]);
    expect((await decide(seat(U.approver, h.ws), h.ws, request)).error).toBeUndefined();
  });
});

describe("an asked post whose deciders change", () => {
  it("ends with no eligible approver and one notice when the only other approver is removed", async () => {
    const { h, request } = await asked(members(U.approver, U.editor));
    const gone = await t.exec(seat(U.owner, h.ws), REMOVE, [h.ws, U.approver, requestId(), IP]);
    expect(gone.error).toBeUndefined();
    await admit();
    const notices = await t.rows(
      `SELECT payload ->> 'request_id' AS request FROM app.outbox
       WHERE workspace_id = $1 AND type = 'approval.no_eligible_approver'`,
      [h.ws],
    );
    const last = (await requestsOf(h.post)).at(-1);
    expect([last?.state, notices.map((n) => n.request), await publishOps(h.post)]).toEqual([
      "no_eligible_approver",
      [request],
      0,
    ]);
  });
});

describe("an ask racing another writer", () => {
  it("does not deadlock with a queue being saved", async () => {
    const h = await home();
    const queue = await makeQueue(h.post);
    const first = await openTx(t.pool("app"), seat(U.editor, h.ws));
    const second = await openTx(t.pool("app"), seat(U.editor, h.ws));
    const save = "SELECT * FROM app.queue_save($1, $2, 'ask-queue', 'UTC', 1, '[]'::jsonb, $3::uuid[])";
    const write = (client: typeof first, n: 1 | 2) =>
      n === 1
        ? client.query(save, [h.ws, queue, h.channels])
        : client.query(QUEUE_ASK, [h.ws, queue, h.post, [tomorrow()], h.version, null]);
    const outcome = await holdThenRace(t.rows, first, second, write, 3000);
    expect(outcome.secondError).toBeUndefined();
  });

  it.each(["the ask first", "the turn-off first"])("%s never leaves an unapproved post", async (order) => {
    const h = await home();
    const askTx = await openTx(t.pool("app"), seat(U.editor, h.ws));
    const offTx = await openTx(t.pool("app"), seat(U.owner, h.ws));
    const askNow = () => askTx.query(SCHEDULE_ASK, [h.ws, h.post, null, h.version]);
    const off = () => offTx.query("SELECT * FROM app.deactivate_approval_policy($1, 1, true)", [h.ws]);
    const asksFirst = order === "the ask first";
    const [first, second] = asksFirst ? [askTx, offTx] : [offTx, askTx];
    const write = (_client: typeof first, n: 1 | 2) => ((n === 1) === asksFirst ? askNow() : off());
    const outcome = await holdThenRace(t.rows, first, second, write, 3000);
    await admit();
    expect([await publishOps(h.post), await statesOf(h.post)]).toEqual([0, ["draft"]]);
    if (asksFirst) expect(outcome.secondError).toBeUndefined();
  });
});
