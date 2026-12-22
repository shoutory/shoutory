import type { Client } from "pg";
import { describe, expect, it } from "vitest";
import type { TenantCtx } from "../../src/context/with-tenant.js";
import { plantAgent } from "../support/agent-seed.js";
import { approvalDb, FACTS, IP, LEDGER, requestId, SCHEDULE } from "../support/approval-db.js";
import {
  askerOf,
  freshWorkspace,
  markNeedsApproval,
  plantChannel,
  plantPolicy,
  plantPost,
  seat,
} from "../support/approval-seed.js";
import { keySeat } from "../support/key-seed.js";
import { U } from "../support/members-seed.js";

// Someone whose own posts wait for approval must not send out a post somebody else saved without that approval.
const t = approvalDb();

const PUBLISH = "SELECT * FROM app.post_publish_now($1, $2, NULL, $3)";
const QUEUE = `SELECT * FROM app.allocate_queue_slot($1, $2, $3, 'slot', $4::timestamptz[], 60, $5,
  NULL, NULL, NULL, NULL)`;
const DECIDE = "SELECT * FROM app.decide_approval_step($1, $2, 'approve', NULL, $3::jsonb, $4, $5)";
const { admit } = t;

type Sender = "marked" | "marked's agent" | "supervised agent" | "unmarked" | "admin";
type Way = "schedule" | "publish now" | "queue";
interface Case {
  policy?: false;
  origins?: string[];
  channels?: number;
  // Who is marked besides the sender, and whose draft is sent. The default is the Admin's.
  author?: string;
  marked?: string[];
}

async function policyOf(client: Client, ws: string, o: Case): Promise<void> {
  if (o.policy === false) return;
  const { policy } = await plantPolicy(client, ws, {
    steps: [{ step_no: 1, kind: "members", min_approvals: 1, approvers: [U.admin, U.approver] }],
  });
  if (o.origins)
    await client.query("UPDATE app.approval_policies SET covered_origins = $2 WHERE id = $1", [
      policy,
      o.origins,
    ]);
}

// The sender's agent, where the sender is one.
async function agentOf(client: Client, ws: string, sender: Sender) {
  if (sender !== "marked's agent" && sender !== "supervised agent") return undefined;
  const supervised = sender === "supervised agent";
  return plantAgent(client, {
    ws,
    createdBy: supervised ? U.owner : U.editor,
    scopes: ["posts:schedule"],
    policy: { mode: supervised ? "supervised" : "bounded" },
  });
}

async function home(sender: Sender, o: Case = {}) {
  return t.admin(async (client) => {
    const ws = await freshWorkspace(client);
    await policyOf(client, ws, o);
    const marked = sender === "marked" || sender === "marked's agent" ? [U.editor] : [];
    await markNeedsApproval(client, ws, ...marked, ...(o.marked ?? []));
    const agent = await agentOf(client, ws, sender);
    const channels = [];
    for (let at = 0; at < (o.channels ?? 1); at++) channels.push(await plantChannel(client, ws));
    const planted = await plantPost(client, ws, { state: "draft", channels, author: o.author ?? U.admin });
    const ctx = agent ? keySeat(agent.key, ws) : seat(sender === "admin" ? U.admin : U.editor, ws);
    const asker = agent ? agent.key : ctx.principalId;
    return { ws, ...planted, ctx, asker };
  });
}
type Home = Awaited<ReturnType<typeof home>>;

async function send(h: Home, way: Way, variants: string[] | null = null) {
  if (way === "schedule") return t.exec(h.ctx, SCHEDULE, [h.ws, h.post, variants, h.version]);
  if (way === "publish now") return t.exec(h.ctx, PUBLISH, [h.ws, h.post, h.version]);
  const [queue] = await t.rows(
    `WITH queue AS (INSERT INTO app.queues (workspace_id, name, tz) VALUES ($1, 'q', 'UTC') RETURNING id),
     linked AS (INSERT INTO app.queue_channels (workspace_id, queue_id, channel_id)
       SELECT $1, q.id, c FROM queue q, unnest($2::uuid[]) c)
     SELECT id FROM queue`,
    [h.ws, h.channels],
  );
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString();
  return t.exec(h.ctx, QUEUE, [h.ws, queue?.id, h.post, [tomorrow], h.version]);
}

async function stateOf(h: Home) {
  const variants = await t.rows("SELECT schedule_state FROM app.post_variants WHERE post_id = $1", [h.post]);
  const requests = await t.rows(
    "SELECT step_plan -> 0 ->> 'kind' AS step FROM app.approval_requests WHERE post_id = $1 AND state = 'open'",
    [h.post],
  );
  return {
    asked: await t.admin((client) => askerOf(client, h.post)),
    states: variants.map((row) => row.schedule_state),
    steps: requests.map((row) => row.step),
  };
}

const held = (h: Home, step = "members") => ({ asked: h.asker, states: ["needs_approval"], steps: [step] });
const goes = { asked: null, states: ["scheduled"], steps: [] };

const SENDS: [string, Sender, Way, Case, "members" | "owner_or_admin" | "goes"][] = [
  ["a marked person schedules", "marked", "schedule", {}, "members"],
  ["a marked person publishes now", "marked", "publish now", {}, "members"],
  ["a marked person queues", "marked", "queue", {}, "members"],
  ["a marked person's agent schedules", "marked's agent", "schedule", {}, "members"],
  ["a supervised agent schedules under a policy", "supervised agent", "schedule", {}, "members"],
  [
    "a supervised agent schedules with no policy",
    "supervised agent",
    "schedule",
    { policy: false },
    "owner_or_admin",
  ],
  ["a marked person schedules with no policy", "marked", "schedule", { policy: false }, "goes"],
  [
    "a marked person schedules an origin the policy leaves out",
    "marked",
    "schedule",
    { origins: ["api"] },
    "goes",
  ],
  [
    "an unmarked person schedules a marked person's draft",
    "unmarked",
    "schedule",
    { author: U.approver, marked: [U.approver] },
    "members",
  ],
  [
    "an Admin schedules a marked person's draft",
    "admin",
    "schedule",
    { author: U.editor, marked: [U.editor] },
    "members",
  ],
];

describe("sending out a post somebody else saved", () => {
  it.each(SENDS)("%s", async (name, sender, way, o, expected) => {
    const h = await home(sender, o);
    expect((await send(h, way)).error?.message).toBeUndefined();
    // Where the author is the marked one the post waits for the author, and the sender is not recorded.
    const waits = name.includes("marked person's draft");
    expect(await stateOf(h)).toEqual(
      expected === "goes" ? goes : waits ? { ...held(h), asked: null } : held(h, expected),
    );
  });

  it("is held at its due time until somebody else decides, and then goes out", async () => {
    const h = await home("marked");
    await send(h, "publish now");
    await admit();
    const ops = () => t.rows("SELECT 1 FROM app.operations WHERE workspace_id = $1", [h.ws]);
    expect(await ops()).toEqual([]);
    const [request] = await t.rows("SELECT id FROM app.approval_requests WHERE post_id = $1", [h.post]);
    const decide = (user: string) =>
      t.exec(seat(user, h.ws), DECIDE, [h.ws, request?.id, FACTS, requestId(), IP]);
    expect((await decide(U.editor)).error?.message).toBeDefined();
    expect((await decide(U.approver)).error?.message).toBeUndefined();
    await admit();
    expect(await ops()).toHaveLength(1);
  });

  it("refuses to hold one channel while another is already on its way out", async () => {
    const h = await home("marked", { channels: 2 });
    await send({ ...h, ctx: seat(U.admin, h.ws) }, "schedule", [h.variants[0] as string]);
    const answer = await send(h, "schedule", [h.variants[1] as string]);
    expect(answer.error?.message).toBe("post: approval_whole_post");
    expect((await stateOf(h)).states.sort()).toEqual(["draft", "scheduled"]);
  });
});

// A supervised agent sends out its holder's own saved draft; the holder's policy step, when there is one, names them.
const OWN_SENDS: [string, string, string[] | null, boolean][] = [
  ["a solo user's, with no policy", U.owner, null, true],
  ["a solo user's, with a step the user meets", U.owner, [U.owner], true],
  ["an Editor's, with a step that names the Editor", U.editor, [U.editor, U.admin], false],
];

describe("who decides what their supervised agent sent out", () => {
  it.each(OWN_SENDS)("%s", async (_name, holder, approvers, inPerson) => {
    const h = await t.admin(async (client) => {
      const ws = await freshWorkspace(client);
      if (approvers)
        await plantPolicy(client, ws, {
          steps: [{ step_no: 1, kind: "members", min_approvals: 1, approvers }],
        });
      const { key } = await plantAgent(client, {
        ws,
        createdBy: holder,
        scopes: ["posts:schedule", "approvals:decide"],
        policy: { mode: "supervised" },
      });
      const planted = await plantPost(client, ws, { state: "draft", author: holder });
      return { ws, ...planted, ctx: keySeat(key, ws), asker: key };
    });
    expect((await send(h, "schedule")).error?.message).toBeUndefined();
    expect(await stateOf(h)).toEqual(held(h, approvers ? "members" : "owner_or_admin"));
    const [request] = await t.rows("SELECT id FROM app.approval_requests WHERE post_id = $1", [h.post]);
    const decide = async (ctx: TenantCtx) =>
      (await t.exec(ctx, DECIDE, [h.ws, request?.id, FACTS, requestId(), IP])).error?.message;
    const count = await t.exec(seat(holder, h.ws), "SELECT app.approval_decidable_count($1) AS n", [h.ws]);
    expect(count.rows).toEqual([{ n: inPerson ? 1 : 0 }]);
    expect(await decide(h.ctx)).toBe("approval: self_approval_forbidden");
    expect(await decide(seat(holder, h.ws))).toBe(inPerson ? undefined : "approval: self_approval_forbidden");
  });
});

const SAVE = `SELECT * FROM app.recurrence_save($1, $2, NULL, 'daily', 'FREQ=DAILY', '09:00', 'UTC',
  '2099-01-01', 1, 300)`;
const RESUME = "SELECT app.recurrence_resume($1, $2)";
const EXPAND = `SELECT * FROM app.recurrence_expand_apply($1, $2, $3, NULL, NULL, 300,
  '[{"occurrence_local":"2099-07-01T09:00","local_due":"2099-07-01T09:00","due_at":"2099-07-01T09:00:00Z"}]',
  false)`;

// Who last saved or resumed a rule is who sends its copies. The template is the Admin's own saved draft.
const RECURRENCES: [string, string, string, string, "needs_approval" | "scheduled"][] = [
  ["a marked person edits an unmarked person's rule", SAVE, U.admin, U.editor, "needs_approval"],
  ["a marked person resumes an unmarked person's rule", RESUME, U.admin, U.editor, "needs_approval"],
  ["an unmarked person edits a marked person's rule", SAVE, U.editor, U.admin, "scheduled"],
  ["someone resumes a rule whose author left", RESUME, U.viewer, U.admin, "scheduled"],
];

describe("saving or resuming a recurrence somebody else made", () => {
  it.each(RECURRENCES)("%s", async (_name, sql, author, caller, expected) => {
    const { ws, rule } = await t.admin(async (client) => {
      const ws = await freshWorkspace(client);
      await policyOf(client, ws, {});
      await markNeedsApproval(client, ws, U.editor);
      const template = await plantPost(client, ws, { state: "draft", author: U.admin });
      const draft = { variants: [{ channel_id: template.channels[0], post_type: "text", text: "hello" }] };
      await client.query("UPDATE app.post_versions SET snapshot = $2 WHERE id = $1", [
        template.version,
        { draft },
      ]);
      const made = await client.query(
        `INSERT INTO app.recurrence_rules (workspace_id, template_post_id, name, rule, local_time, tz, starts_on,
           created_by) VALUES ($1, $2, 'daily', 'FREQ=DAILY', '09:00', 'UTC', '2099-01-01', $3) RETURNING id`,
        [ws, template.post, author],
      );
      return { ws, rule: made.rows[0].id as string };
    });
    expect((await t.exec(seat(caller, ws), sql, [ws, rule])).error?.message).toBeUndefined();
    const [stored] = await t.rows("SELECT version FROM app.recurrence_rules WHERE id = $1", [rule]);
    const answer = await t.exec(LEDGER, EXPAND, [ws, rule, stored?.version], "worker");
    expect(answer.error?.message).toBeUndefined();
    expect(answer.rows[0]).toEqual({ created: 1, paused: null });
    const copies = await t.rows(
      `SELECT v.schedule_state FROM app.post_variants v JOIN app.posts p ON p.id = v.post_id
       WHERE p.recurrence_rule_id = $1`,
      [rule],
    );
    expect(copies.map((copy) => copy.schedule_state)).toEqual([expected]);
  });
});
