import { randomUUID } from "node:crypto";
import { expandRule, parseRule } from "@shoutory/core/time/rrule";
import { Client } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, inject, it } from "vitest";
import type { TenantCtx } from "../../src/context/with-tenant.js";
import {
  cloneTemplate,
  readTestEnv,
  type TestDatabase,
  withAdminClient,
  withDatabase,
} from "../../src/testing/template.js";
import { plantAgent } from "../support/agent-seed.js";
import {
  coverWorkspace,
  markAsked,
  markNeedsApproval,
  plantPolicy,
  plantRequest,
  uncoverWorkspace,
} from "../support/approval-seed.js";
import { definerGrantLines } from "../support/definer-policies.js";
import { markHeld } from "../support/hold-seed.js";
import { asUser, OA, seedMembers, U, WA, WB } from "../support/members-seed.js";
import { openTx } from "../support/race.js";

// The recurrence definers are the only way to write a rule or to delete a post: who may call them, what a foreign id
// does, what an edit or a pause may remove, and that an expansion built from a stale read writes nothing.
const env = readTestEnv();

let db: TestDatabase;
const admin = <T>(run: (client: Client) => Promise<T>) => withAdminClient(env, db.name, run);
const rows = (sql: string, params: unknown[] = []) =>
  admin(async (client) => (await client.query(sql, params)).rows);

const seat = (user: string, workspace: string): TenantCtx => ({
  ...asUser(user),
  organizationId: OA,
  workspaceIds: [workspace],
  writeWorkspaceId: workspace,
});
const EDITOR = seat(U.editor, WA);
const VIEWER = seat(U.viewer, WA);
const OUTSIDER = seat(U.bOwner, WB);
const PORTAL: TenantCtx = { principalKind: "portal", portalGrantId: randomUUID(), workspaceIds: [WA] };
const JOB: TenantCtx = { principalKind: "job", principalId: randomUUID(), jobPurpose: "maintenance" };

interface Answer {
  rows: Record<string, unknown>[];
  error: { code?: string; message?: string } | undefined;
}
async function exec(ctx: TenantCtx, sql: string, params: unknown[] = [], pool = "app"): Promise<Answer> {
  const client = await openTx(db.pool(pool as "app"), ctx);
  try {
    const answer = (await client.query(sql, params)).rows;
    await client.query("COMMIT");
    return { rows: answer, error: undefined };
  } catch (error) {
    return { rows: [], error: error as Answer["error"] };
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
}
const asWorker = (sql: string, params: unknown[] = [], ctx: TenantCtx = JOB) =>
  exec(ctx, sql, params, "worker");
// The SQLSTATE a statement run as the owner is refused with, for the constraints no role can get around.
const codeOf = (sql: string, params: unknown[]) =>
  admin((client) =>
    client.query(sql, params).then(
      () => undefined,
      (error: { code?: string }) => error.code,
    ),
  );

let channelA = "";
let channelA2 = "";
let channelB = "";
const channelIn = async (workspace: string) =>
  (
    await rows(
      `INSERT INTO app.channels (workspace_id, provider_id, account_kind, provider_account_id, display_name, connection_state)
       VALUES ($1, 'recurrence-floor', 'profile', $2, $2, 'connected') RETURNING id`,
      [workspace, randomUUID()],
    )
  )[0]?.id as string;
beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
  await admin((client) => seedMembers(client));
  channelA = await channelIn(WA);
  channelA2 = await channelIn(WA);
  channelB = await channelIn(WB);
});
afterAll(() => db.drop());
// A workspace holds at most 50 rules, and a rule's occurrences hold its template.
afterEach(async () => {
  await admin(async (client) => {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query("DELETE FROM app.operations WHERE provider_id = 'recurrence-floor'");
    await client.query("COMMIT");
  });
  await rows(
    "DELETE FROM app.approval_requests WHERE post_id IN (SELECT id FROM app.posts WHERE origin = 'recurrence')",
  );
  await rows(
    "DELETE FROM app.post_variants WHERE post_id IN (SELECT id FROM app.posts WHERE origin = 'recurrence')",
  );
  await rows("UPDATE app.posts SET current_version_id = NULL WHERE origin = 'recurrence'");
  await rows(
    "DELETE FROM app.post_versions WHERE post_id IN (SELECT id FROM app.posts WHERE origin = 'recurrence')",
  );
  await rows("DELETE FROM app.posts WHERE origin = 'recurrence'");
  await rows("DELETE FROM app.recurrence_rules");
});

interface Template {
  post: string;
  version: string;
}
// A draft post with one variant per channel, which is what a rule copies from.
async function plantTemplate(workspace = WA, channel = channelA, state = "draft"): Promise<Template> {
  const [post] = await rows(
    "INSERT INTO app.posts (workspace_id, author_kind, author_id, status) VALUES ($1, 'user', $2, 'draft') RETURNING id",
    [workspace, U.editor],
  );
  const snapshot = {
    draft: {
      variants: [
        { channel_id: channel, post_type: "text", text: "hello", parts: [], settings: {}, media: [] },
      ],
    },
  };
  const [version] = await rows(
    `INSERT INTO app.post_versions (workspace_id, post_id, version_no, kind, snapshot, snapshot_hash, created_by)
     VALUES ($1, $2, 1, 'save', $4::jsonb, decode(repeat('ab', 32), 'hex'), $3) RETURNING id`,
    [workspace, post?.id, U.editor, JSON.stringify(snapshot)],
  );
  await rows("UPDATE app.posts SET current_version_id = $2 WHERE id = $1", [post?.id, version?.id]);
  await rows(
    `INSERT INTO app.post_variants (workspace_id, post_id, channel_id, "text", schedule_state, due_at, local_due, due_tz)
     VALUES ($1, $2, $3, 'hello', $4, CASE WHEN $4 = 'scheduled' THEN now() + interval '2 days' END,
       CASE WHEN $4 = 'scheduled' THEN '2099-01-01 09:00'::timestamp END, CASE WHEN $4 = 'scheduled' THEN 'UTC' END)`,
    [workspace, post?.id, channel, state],
  );
  return { post: post?.id as string, version: version?.id as string };
}

async function plantRule(
  over: { template?: string; version?: number; createdBy?: string } = {},
): Promise<string> {
  const template = over.template ?? (await plantTemplate()).post;
  return (
    await rows(
      `INSERT INTO app.recurrence_rules (workspace_id, template_post_id, name, rule, local_time, tz, starts_on, created_by, version)
       VALUES ($1, $2, 'Daily', 'FREQ=DAILY', '09:00', 'UTC', current_date, $3, $4) RETURNING id`,
      [WA, template, over.createdBy ?? U.editor, over.version ?? 1],
    )
  )[0]?.id as string;
}

interface Occurrence {
  versions?: number;
  moved?: boolean;
  state?: string;
  dueInSeconds?: number;
  operation?: boolean;
  /** A second variant of the post: moved after it was made, or held by the ledger. */
  sibling?: "moved" | "held";
  /** A member deleted the post. */
  deleted?: boolean;
  /** A client put it on hold, which leaves the variant's own state and times as they were. */
  onClientHold?: boolean;
  /** The post's state, when its approval changed it. */
  status?: string;
  /** An approval wrote the variant again, its time untouched. */
  rewritten?: boolean;
  /** The post holds a unit of an agent's daily cap. */
  unit?: boolean;
  /** The post names the agent that sent it. */
  sender?: boolean;
  /** The time the variant got and its zone, when they are not the occurrence's own time in UTC. */
  due?: { local: string; tz: string };
}
// The ledger writes its rows only through its own definers, so the planting turns the guard triggers off.
async function plantOperation(variant: string): Promise<void> {
  await admin(async (client) => {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query(
      `INSERT INTO app.operations (workspace_id, variant_id, channel_id, provider_id, queue, kind, state, effect,
         fencing_token, last_actor, idempotency_marker, requested_by, lease_seconds, due_at, next_attempt_at,
         lateness_deadline)
       VALUES ($1, $2, $3, 'recurrence-floor', 'publish.recurrence-floor', 'publish', 'pending', 'none', 1, 'S', $4, $5,
         60, now(), now(), now() + interval '2 hours')`,
      [WA, variant, channelA, randomUUID(), U.editor],
    );
    await client.query("COMMIT");
  });
}
// The post holds a unit of the daily cap of an agent.
async function plantUnit(post: string): Promise<void> {
  const { policy } = await admin((client) => plantAgent(client, { ws: WA, createdBy: U.editor }));
  await rows(
    "INSERT INTO app.agent_post_units (workspace_id, post_id, policy_id, day) VALUES ($1, $2, $3, '2099-01-05')",
    [WA, post, policy],
  );
}
const anHourLater = (local: string) => local.replace("09:00", "10:00");
// The local time and zone a planted variant holds.
function dueOf(local: string, o: Occurrence): [string, string] {
  if (o.due) return [o.due.local, o.due.tz];
  return [o.moved ? anHourLater(local) : local, "UTC"];
}
// An occurrence as expansion wrote it: one version, variants whose created and updated times are the same.
async function plantOccurrence(rule: string, local: string, o: Occurrence = {}): Promise<{ post: string }> {
  const [post] = await rows(
    `INSERT INTO app.posts (workspace_id, author_kind, author_id, status, origin, recurrence_rule_id, occurrence_local)
     VALUES ($1, 'user', $2, $5, 'recurrence', $3, $4) RETURNING id`,
    [WA, U.editor, rule, local, o.status ?? "scheduled"],
  );
  let current = "";
  for (let number = 1; number <= (o.versions ?? 1); number++) {
    const [version] = await rows(
      `INSERT INTO app.post_versions (workspace_id, post_id, version_no, kind, snapshot, snapshot_hash, created_by)
       VALUES ($1, $2, $3, $4, '{"draft":{"variants":[]}}', decode(repeat('ab', 32), 'hex'), $5) RETURNING id`,
      [WA, post?.id, number, number === 1 ? "scheduled" : "save", U.editor],
    );
    current = version?.id as string;
  }
  await rows("UPDATE app.posts SET current_version_id = $2 WHERE id = $1", [post?.id, current]);
  const [variant] = await rows(
    `INSERT INTO app.post_variants (workspace_id, post_id, channel_id, schedule_state, frozen_version_id, due_at, local_due, due_tz)
     VALUES ($1, $2, $3, $4, $5, now() + make_interval(secs => $6::float8), $7, $8) RETURNING id`,
    [WA, post?.id, channelA, o.state ?? "scheduled", current, o.dueInSeconds ?? 86_400, ...dueOf(local, o)],
  );
  if (o.unit) await plantUnit(post?.id as string);
  if (o.sender)
    await rows("UPDATE app.post_variants SET sent_by_agent = uuidv7() WHERE id = $1", [variant?.id]);
  if (o.operation) await plantOperation(variant?.id as string);
  if (o.onClientHold) await admin((client) => markHeld(client, variant?.id as string, randomUUID()));
  // The two defaults read the clock one after the other, so the equal times an untouched variant has are set here.
  await rows(
    "UPDATE app.post_variants SET updated_at = created_at + CASE WHEN $2 THEN interval '1 minute' ELSE interval '0' END WHERE post_id = $1",
    [post?.id, Boolean(o.moved || o.rewritten)],
  );
  if (o.sibling !== undefined) await plantSibling(post?.id as string, current, local, o.sibling);
  if (o.deleted) await rows("UPDATE app.posts SET deleted_at = now() WHERE id = $1", [post?.id]);
  return { post: post?.id as string };
}
// A second variant on the post, itself plain, moved, or held by the ledger.
async function plantSibling(post: string, version: string, local: string, kind: "moved" | "held") {
  const [second] = await rows(
    `INSERT INTO app.post_variants (workspace_id, post_id, channel_id, schedule_state, frozen_version_id, due_at, local_due, due_tz)
     VALUES ($1, $2, $3, $4, $5, now() + interval '1 day', $6, 'UTC') RETURNING id`,
    [
      WA,
      post,
      channelA2,
      kind === "held" ? "held" : "scheduled",
      version,
      kind === "moved" ? anHourLater(local) : local,
    ],
  );
  await rows(
    "UPDATE app.post_variants SET updated_at = created_at + CASE WHEN $2 THEN interval '1 minute' ELSE interval '0' END WHERE id = $1",
    [second?.id, kind === "moved"],
  );
}
const postsOf = async (rule: string) =>
  (
    await rows("SELECT id FROM app.posts WHERE recurrence_rule_id = $1 ORDER BY occurrence_local", [rule])
  ).map((row) => row.id as string);

const MARGIN = 300;
const SAVE = "SELECT * FROM app.recurrence_save($1, $2, $3, $4, $5, $6, $7, $8::date, $9, $10)";
const PAUSE = "SELECT app.recurrence_pause($1, $2, $3) AS removed";
const saveNew = (
  ctx: TenantCtx,
  template: string,
  over: { name?: string; rule?: string; time?: string } = {},
) =>
  exec(ctx, SAVE, [
    WA,
    null,
    template,
    over.name ?? "Weekly",
    over.rule ?? "FREQ=WEEKLY;BYDAY=MO",
    over.time ?? "09:00",
    "Europe/Berlin",
    "2099-01-05",
    null,
    MARGIN,
  ]);
const saveEdit = (rule: string, version: number, name = "Renamed") =>
  exec(EDITOR, SAVE, [WA, rule, null, name, "FREQ=DAILY", "09:00", "UTC", "2099-01-05", version, MARGIN]);

describe("only the definer role can delete a post", () => {
  const TABLES = ["posts", "post_versions", "post_variants", "post_media"];
  it.each(TABLES)("%s: no runtime role holds DELETE and the definer role does", async (table) => {
    const held = await rows(
      `SELECT r.rolname FROM pg_roles r WHERE has_table_privilege(r.rolname, ('app.' || $1)::regclass, 'DELETE')
         AND r.rolname IN ('shoutory_app', 'shoutory_worker', 'shoutory_auth', 'shoutory_readonly', 'shoutory_definer')`,
      [table],
    );
    expect(held.map((row) => row.rolname)).toEqual(["shoutory_definer"]);
  });
});

describe("who may call the recurrence definers", () => {
  const APP_CALLS: [string, (rule: string, template: string) => [string, unknown[]]][] = [
    [
      "recurrence_save",
      (_rule, template) => [
        SAVE,
        [WA, null, template, "n", "FREQ=DAILY", "09:00", "UTC", "2099-01-05", null, MARGIN],
      ],
    ],
    ["recurrence_pause", (rule) => [PAUSE, [WA, rule, MARGIN]]],
    ["recurrence_resume", (rule) => ["SELECT app.recurrence_resume($1, $2)", [WA, rule]]],
  ];
  const REFUSED: [string, TenantCtx, string][] = [
    ["a viewer", VIEWER, "app"],
    ["an editor of another workspace", OUTSIDER, "app"],
    ["a portal contact", PORTAL, "app"],
    ["the worker role", JOB, "worker"],
  ];
  it.each(
    APP_CALLS.flatMap(([name, build]) =>
      REFUSED.map(([who, ctx, pool]) => [name, who, ctx, pool, build] as const),
    ),
  )("%s refuses %s and changes nothing", async (_name, _who, ctx, pool, build) => {
    const template = (await plantTemplate()).post;
    const rule = await plantRule({ template });
    const [sql, params] = build(rule, template);
    const answer = await exec(ctx, sql, params, pool);
    expect(answer.error?.code).toBe("42501");
    expect(await rows("SELECT active, version FROM app.recurrence_rules")).toEqual([
      { active: true, version: 1 },
    ]);
  });
});

describe("the worker-only definers and the direct writes", () => {
  const WORKER_CALLS: [string, string, unknown[]][] = [
    ["recurrence_rules_page", "SELECT * FROM app.recurrence_rules_page(NULL, 10)", []],
    [
      "recurrence_expand_apply",
      "SELECT * FROM app.recurrence_expand_apply($1, $2, 1, NULL, NULL, $3, '[]'::jsonb, false)",
      [WA, randomUUID(), MARGIN],
    ],
  ];
  it.each(WORKER_CALLS)(
    "%s is refused to the app role and to a worker that is not a job",
    async (_name, sql, params) => {
      expect((await exec(EDITOR, sql, params)).error?.code).toBe("42501");
      expect((await asWorker(sql, params, EDITOR)).error?.code).toBe("42501");
    },
  );

  it.each([
    [
      "inserts a rule",
      "INSERT INTO app.recurrence_rules (workspace_id, name, rule, local_time, tz, starts_on, created_by) VALUES ($1, 'x', 'FREQ=DAILY', '09:00', 'UTC', current_date, $2)",
      "both",
    ],
    ["renames a rule", "UPDATE app.recurrence_rules SET name = 'x' WHERE workspace_id = $1", "one"],
  ])("the app role %s only through a definer", async (_what, sql, shape) => {
    const params = shape === "both" ? [WA, U.editor] : [WA];
    expect((await exec(EDITOR, sql, params)).error?.code).toBe("42501");
  });
});

describe("what each recurrence definer does for the person it serves", () => {
  it("an editor saves a rule, the worker reads it, an edit moves the version and a stale one is refused", async () => {
    const template = (await plantTemplate()).post;
    const saved = await saveNew(EDITOR, template);
    expect(saved.error).toBeUndefined();
    const rule = saved.rows[0]?.rule_id as string;
    expect(saved.rows[0]?.version).toBe(1);
    const page = await asWorker("SELECT * FROM app.recurrence_rules_page(NULL, 10)");
    expect(page.error).toBeUndefined();
    expect(page.rows.map((row) => row.id)).toEqual([rule]);
    const edited = await saveEdit(rule, 1);
    expect(edited.rows[0]?.version).toBe(2);
    expect((await saveEdit(rule, 1)).error?.code).toBe("SH409");
  });
});

describe("the rules the worker reads", () => {
  it("reads no rule that is expanded far enough, and reads it again once it is changed", async () => {
    const template = (await plantTemplate()).post;
    const rule = (await saveNew(EDITOR, template)).rows[0]?.rule_id as string;
    const due = async () =>
      (await asWorker("SELECT * FROM app.recurrence_rules_page(NULL, 10)")).rows.map((row) => row.id);
    expect(await due()).toEqual([rule]);
    const applied = await asWorker(
      "SELECT * FROM app.recurrence_expand_apply($1, $2, 1, NULL, '2099-06-01 09:00', $3, '[]'::jsonb, false)",
      [WA, rule, MARGIN],
    );
    expect(applied.error).toBeUndefined();
    expect(await due()).toEqual([]);
    expect((await saveEdit(rule, 1)).error).toBeUndefined();
    expect(await due()).toEqual([rule]);
  });
});

describe("pausing and resuming a rule", () => {
  it("pause stops the rule with the reason user and resume starts it again from now", async () => {
    const rule = await plantRule();
    await rows("UPDATE app.recurrence_rules SET last_expanded_local = '2099-01-01 09:00'");
    expect((await exec(EDITOR, PAUSE, [WA, rule, MARGIN])).error).toBeUndefined();
    const paused = (await rows("SELECT active, pause_reason, version FROM app.recurrence_rules"))[0];
    expect([paused?.active, paused?.pause_reason]).toEqual([false, "user"]);
    expect((await exec(EDITOR, "SELECT app.recurrence_resume($1, $2)", [WA, rule])).error).toBeUndefined();
    const resumed = (
      await rows("SELECT active, pause_reason, last_expanded_local, version FROM app.recurrence_rules")
    )[0];
    expect([resumed?.active, resumed?.pause_reason, resumed?.last_expanded_local]).toEqual([
      true,
      null,
      null,
    ]);
    expect(Number(resumed?.version)).toBeGreaterThan(Number(paused?.version));
  });

  it("a pause that repeats the member's own pause removes nothing and keeps the version", async () => {
    const rule = await plantRule();
    expect((await exec(EDITOR, PAUSE, [WA, rule, MARGIN])).rows[0]?.removed).toBe(0);
    const paused = (await rows("SELECT version FROM app.recurrence_rules"))[0];
    await plantOccurrence(rule, "2099-01-05 09:00");
    expect((await exec(EDITOR, PAUSE, [WA, rule, MARGIN])).rows[0]?.removed).toBe(0);
    expect(await rows("SELECT version FROM app.recurrence_rules")).toEqual([paused]);
    expect(await postsOf(rule)).toHaveLength(1);
  });

  it("the posts origin accepts recurrence and refuses a value the CHECK does not list", async () => {
    const rule = await plantRule();
    await plantOccurrence(rule, "2099-01-05 09:00");
    const refused = await codeOf("UPDATE app.posts SET origin = 'elsewhere' WHERE recurrence_rule_id = $1", [
      rule,
    ]);
    expect(refused).toBe("23514");
  });
});

describe("a rule save refuses what is over the caps or does not belong", () => {
  const TEMPLATE_REFUSALS: [string, () => Promise<string>][] = [
    ["a template of another workspace", async () => (await plantTemplate(WB, channelB)).post],
    [
      "a template with a scheduled variant",
      async () => (await plantTemplate(WA, channelA, "scheduled")).post,
    ],
    ["a template that does not exist", async () => randomUUID()],
  ];
  it.each(TEMPLATE_REFUSALS)("%s is refused and no rule is made", async (_what, make) => {
    expect((await saveNew(EDITOR, await make())).error?.code).toBe("SH422");
    expect(await rows("SELECT 1 FROM app.recurrence_rules")).toEqual([]);
  });

  it.each([
    ["a name over 80 characters", { name: "n".repeat(81) }],
    ["an empty name", { name: "  " }],
    ["a rule over 200 characters", { rule: `FREQ=DAILY${";".repeat(200)}` }],
    ["a local time of 24:00", { time: "24:00" }],
  ])("%s is refused", async (_what, over) => {
    const template = (await plantTemplate()).post;
    expect((await saveNew(EDITOR, template, over)).error?.code).toBe("22023");
  });

  it("the 51st rule of a workspace is refused with limit_reached", async () => {
    const template = (await plantTemplate()).post;
    await rows(
      `INSERT INTO app.recurrence_rules (workspace_id, template_post_id, name, rule, local_time, tz, starts_on, created_by)
       SELECT $1, $2, 'filler ' || n, 'FREQ=DAILY;COUNT=' || n, '09:00', 'UTC', current_date, $3 FROM generate_series(1, 50) AS n`,
      [WA, template, U.editor],
    );
    expect((await saveNew(EDITOR, template)).error?.code).toBe("53400");
  });

  it("a rule cannot point at the template of another workspace even by a direct insert", async () => {
    const foreign = (await plantTemplate(WB, channelB)).post;
    const refused = await codeOf(
      `INSERT INTO app.recurrence_rules (workspace_id, template_post_id, name, rule, local_time, tz, starts_on, created_by)
       VALUES ($1, $2, 'x', 'FREQ=DAILY', '09:00', 'UTC', current_date, $3)`,
      [WA, foreign, U.editor],
    );
    expect(refused).toBe("23503");
  });
});

// Plain is replaced; an edited, a moved, an unscheduled and an inside-the-margin occurrence stay.
const REPLACEABLE: [string, Occurrence, boolean][] = [
  ["a plain occurrence", {}, true],
  ["an occurrence whose post was edited", { versions: 2 }, false],
  ["an occurrence whose variant was moved", { moved: true }, false],
  ["an occurrence whose variant was unscheduled", { state: "draft" }, false],
  ["an occurrence due inside the margin", { dueInSeconds: MARGIN - 60 }, false],
  ["an occurrence whose variant has an operation", { operation: true }, false],
  ["an occurrence with a second variant that was moved", { sibling: "moved" }, false],
  ["an occurrence with a second variant that is held", { sibling: "held" }, false],
  ["an occurrence a member deleted", { deleted: true }, false],
  ["an occurrence a client put on hold", { onClientHold: true }, false],
  ["an occurrence that waits for approval", { state: "needs_approval", status: "in_review" }, true],
  ["an approved occurrence", { state: "approved" }, true],
  ["an occurrence an approval wrote again", { rewritten: true }, true],
  [
    "a waiting occurrence a person edited",
    { state: "needs_approval", status: "in_review", versions: 2 },
    false,
  ],
  [
    "a waiting occurrence a person moved",
    { state: "needs_approval", status: "in_review", moved: true },
    false,
  ],
  ["an occurrence that holds a unit of an agent's cap", { unit: true }, false],
  ["an occurrence an agent sent", { sender: true }, false],
];

const REMOVERS: [string, (rule: string) => Promise<Answer>, string][] = [
  ["an edit", (rule) => saveEdit(rule, 1), "replaced"],
  ["a pause", (rule) => exec(EDITOR, PAUSE, [WA, rule, MARGIN]), "removed"],
];

describe("an edit or a pause removes the replaceable set and nothing else", () => {
  const CASES = REPLACEABLE.flatMap(([what, occurrence, replaced]) =>
    REMOVERS.map(
      ([who, run, field]) =>
        [
          `${what} ${replaced ? "is removed by" : "stays through"} ${who}`,
          occurrence,
          replaced,
          run,
          field,
        ] as const,
    ),
  );
  it.each(CASES)("%s", async (_title, occurrence, replaced, run, field) => {
    const rule = await plantRule();
    await plantOccurrence(rule, "2099-01-05 09:00", occurrence);
    const answer = await run(rule);
    expect(answer.error).toBeUndefined();
    expect(await postsOf(rule)).toHaveLength(replaced ? 0 : 1);
    expect(answer.rows[0]?.[field]).toBe(replaced ? 1 : 0);
  });

  it("a variant that admission holds during a replace survives with its post whole, and the replace does not wait", async () => {
    const rule = await plantRule();
    const plain = await plantOccurrence(rule, "2099-01-05 09:00");
    const held = await plantOccurrence(rule, "2099-01-06 09:00");
    // The owner role is itself held to the row policies, so the lock is taken as the administrator.
    const holder = new Client({ connectionString: withDatabase(env.adminUrl, db.name) });
    await holder.connect();
    await holder.query("BEGIN");
    try {
      await holder.query("SELECT id FROM app.post_variants WHERE post_id = $1 FOR UPDATE", [held.post]);
      const waited = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("the replace waited for a locked variant")), 5000),
      );
      const answer = await Promise.race([saveEdit(rule, 1), waited]);
      expect(answer.error).toBeUndefined();
      expect(await postsOf(rule)).toEqual([held.post]);
      expect(plain.post).not.toBe(held.post);
    } finally {
      await holder.query("ROLLBACK");
      await holder.end();
    }
    const whole = await rows(
      `SELECT (SELECT count(*) FROM app.post_variants WHERE post_id = $1)::int AS variants,
              (SELECT count(*) FROM app.post_versions WHERE post_id = $1)::int AS versions`,
      [held.post],
    );
    expect(whole).toEqual([{ variants: 1, versions: 1 }]);
  });
});

const DELETE_RULE = "SELECT * FROM app.recurrence_delete($1, $2, $3, $4)";
const ruleCount = async () => Number((await rows("SELECT count(*) AS n FROM app.recurrence_rules"))[0]?.n);

describe("an untouched copy and the clock change", () => {
  // Europe/Berlin has no 02:30 on the last Sunday of March: the expansion gives the copy the time the clock jumps to.
  const ZONE = "Europe/Berlin";
  const NOMINAL = "2099-03-29T02:30";
  const copy = () => {
    const parsed = parseRule("FREQ=DAILY");
    if (!parsed.ok) throw new Error("the daily rule is refused");
    const [made] = expandRule(
      parsed.rule,
      "2099-03-29",
      "02:30",
      ZONE,
      null,
      "2099-01-01T00:00:00Z",
      1,
    ).occurrences;
    return made as { occurrenceLocal: string; localDue: string };
  };

  it("the database shifts a time that does not exist to the one the expansion writes", async () => {
    const made = copy();
    expect([made.occurrenceLocal, made.localDue]).toEqual([NOMINAL, "2099-03-29T03:30"]);
    const [shifted] = await rows(
      "SELECT to_char(($1::timestamp AT TIME ZONE $2) AT TIME ZONE $2, 'YYYY-MM-DD\"T\"HH24:MI') AS local",
      [NOMINAL, ZONE],
    );
    expect(shifted?.local).toBe(made.localDue);
  });

  it("a shifted copy that waits for approval is still an untouched one", async () => {
    const rule = await plantRule();
    await rows("UPDATE app.recurrence_rules SET tz = $2, local_time = '02:30' WHERE id = $1", [rule, ZONE]);
    await plantOccurrence(rule, NOMINAL, {
      state: "needs_approval",
      status: "in_review",
      due: { local: copy().localDue, tz: ZONE },
    });
    expect((await saveEdit(rule, 1)).rows[0]?.replaced).toBe(1);
    expect(await postsOf(rule)).toEqual([]);
  });
});

describe("deleting a rule", () => {
  const KEPT: [string, Occurrence][] = [
    ["edited", { versions: 2 }],
    ["moved", { moved: true }],
    ["admitted", { operation: true }],
    ["inside the margin", { dueInSeconds: MARGIN - 60 }],
    ["published", { state: "settled" }],
    ["client-held", { onClientHold: true }],
  ];
  it.each(KEPT)(
    "keeps a %s occurrence as an ordinary post and removes the rule",
    async (_what, occurrence) => {
      const rule = await plantRule();
      const kept = await plantOccurrence(rule, "2099-01-05 09:00", occurrence);
      const answer = await exec(EDITOR, DELETE_RULE, [WA, rule, 1, MARGIN]);
      expect(answer.error).toBeUndefined();
      expect(answer.rows[0]).toMatchObject({ removed: 0, kept: 1 });
      expect(await ruleCount()).toBe(0);
      const [post] = await rows(
        "SELECT recurrence_rule_id, origin, occurrence_local IS NOT NULL AS has_local FROM app.posts WHERE id = $1",
        [kept.post],
      );
      expect(post).toEqual({ recurrence_rule_id: null, origin: "recurrence", has_local: true });
    },
  );

  it("removes an occurrence nothing touched, keeps the template a draft and frees the rule for a new one", async () => {
    const template = await plantTemplate();
    const rule = await plantRule({ template: template.post });
    const untouched = await plantOccurrence(rule, "2099-01-05 09:00");
    const answer = await exec(EDITOR, DELETE_RULE, [WA, rule, 1, MARGIN]);
    expect(answer.error).toBeUndefined();
    expect(answer.rows[0]).toMatchObject({ removed: 1, kept: 0 });
    expect(await rows("SELECT 1 FROM app.posts WHERE id = $1", [untouched.post])).toEqual([]);
    expect((await rows("SELECT status FROM app.posts WHERE id = $1", [template.post]))[0]?.status).toBe(
      "draft",
    );
    expect((await saveNew(EDITOR, template.post)).error).toBeUndefined();
  });

  it("the 51st rule saves after one is deleted", async () => {
    const template = (await plantTemplate()).post;
    await rows(
      `INSERT INTO app.recurrence_rules (workspace_id, template_post_id, name, rule, local_time, tz, starts_on, created_by)
       SELECT $1, $2, 'Daily ' || n, 'FREQ=DAILY', '09:00', 'UTC', current_date + n, $3 FROM generate_series(1, 50) AS n`,
      [WA, template, U.editor],
    );
    expect((await saveNew(EDITOR, template, { name: "Over" })).error?.code).toBe("53400");
    const [victim] = await rows("SELECT id FROM app.recurrence_rules LIMIT 1");
    expect((await exec(EDITOR, DELETE_RULE, [WA, victim?.id, 1, MARGIN])).error).toBeUndefined();
    expect((await saveNew(EDITOR, template, { name: "Fits" })).error).toBeUndefined();
  });
});

describe("deleting a rule whose occurrence has comments", () => {
  it("removes the occurrence together with its comments", async () => {
    const template = await plantTemplate();
    const rule = await plantRule({ template: template.post });
    const occurrence = await plantOccurrence(rule, "2099-01-05 09:00");
    const [version] = await rows("SELECT id FROM app.post_versions WHERE post_id = $1", [occurrence.post]);
    await rows(
      `INSERT INTO app.content_comments (workspace_id, post_id, version_id, author_kind, author_id, body)
       VALUES ($1, $2, $3, 'member', $4, 'a comment on an occurrence')`,
      [WA, occurrence.post, version?.id, U.editor],
    );
    const answer = await exec(EDITOR, DELETE_RULE, [WA, rule, 1, MARGIN]);
    expect(answer.error).toBeUndefined();
    expect(answer.rows[0]).toMatchObject({ removed: 1, kept: 0 });
    const left = await rows(
      `SELECT (SELECT count(*) FROM app.posts WHERE id = $1)::int AS posts,
              (SELECT count(*) FROM app.content_comments WHERE post_id = $1)::int AS comments`,
      [occurrence.post],
    );
    expect(left).toEqual([{ posts: 0, comments: 0 }]);
  });
});

describe("what a rule delete refuses", () => {
  it.each([
    ["a viewer", VIEWER],
    ["an editor of another workspace", OUTSIDER],
    ["a portal contact", PORTAL],
  ])("refuses %s and changes nothing", async (_who, ctx) => {
    const rule = await plantRule();
    const occurrence = await plantOccurrence(rule, "2099-01-05 09:00");
    const answer = await exec(ctx, DELETE_RULE, [WA, rule, 1, MARGIN]);
    expect(answer.error?.code).toBe("42501");
    expect(await ruleCount()).toBe(1);
    expect(await postsOf(rule)).toEqual([occurrence.post]);
  });

  it("refuses a rule of another workspace named through the caller's own and a rule that is gone", async () => {
    const rule = await plantRule();
    const foreign = await exec(seat(U.bOwner, WB), DELETE_RULE, [WB, rule, 1, MARGIN]);
    expect(foreign.error?.code).toBe("42501");
    expect(await ruleCount()).toBe(1);
    expect((await exec(EDITOR, DELETE_RULE, [WA, rule, 1, MARGIN])).error).toBeUndefined();
    expect((await exec(EDITOR, DELETE_RULE, [WA, rule, 1, MARGIN])).error?.code).toBe("42501");
  });

  it("a stale version is SH409 and nothing is removed", async () => {
    const rule = await plantRule();
    await plantOccurrence(rule, "2099-01-05 09:00");
    const answer = await exec(EDITOR, DELETE_RULE, [WA, rule, 7, MARGIN]);
    expect(answer.error?.code).toBe("SH409");
    expect(await ruleCount()).toBe(1);
    expect(await postsOf(rule)).toHaveLength(1);
  });
});

describe("what a rule delete waits for and what it leaves", () => {
  it("an occurrence another session holds answers busy within the lock timeout and nothing is half done", async () => {
    const rule = await plantRule();
    const plain = await plantOccurrence(rule, "2099-01-05 09:00");
    const held = await plantOccurrence(rule, "2099-01-06 09:00");
    const holder = new Client({ connectionString: withDatabase(env.adminUrl, db.name) });
    await holder.connect();
    await holder.query("BEGIN");
    try {
      await holder.query("SELECT id FROM app.post_variants WHERE post_id = $1 FOR UPDATE", [held.post]);
      const answer = await exec(EDITOR, DELETE_RULE, [WA, rule, 1, MARGIN]);
      expect(answer.error?.message).toContain("busy");
      expect(answer.error?.code).toBe("SH409");
    } finally {
      await holder.query("ROLLBACK");
      await holder.end();
    }
    expect(await ruleCount()).toBe(1);
    expect((await postsOf(rule)).sort()).toEqual([plain.post, held.post].sort());
  });

  it("an expansion that read the rule before the delete creates nothing", async () => {
    const rule = await plantRule();
    expect((await exec(EDITOR, DELETE_RULE, [WA, rule, 1, MARGIN])).error).toBeUndefined();
    const created = await apply(rule, {});
    expect(created.rows[0]?.created ?? 0).toBe(0);
    expect(await rows("SELECT 1 FROM app.posts WHERE origin = 'recurrence'")).toEqual([]);
  });
});

describe("a rule delete that removes an occurrence with an open request", () => {
  it("withdraws the request with an outbox row before the post goes", async () => {
    const { policy, plan } = await admin((client) => plantPolicy(client, WA));
    try {
      const rule = await plantRule();
      const { post } = await plantOccurrence(rule, "2099-01-05 09:00");
      const [stored] = await rows(
        `SELECT p.current_version_id AS version, (SELECT array_agg(v.id) FROM app.post_variants v WHERE v.post_id = p.id) AS variants
         FROM app.posts p WHERE p.id = $1`,
        [post],
      );
      const request = await admin((client) =>
        plantRequest(client, WA, {
          planted: { post, version: stored?.version, variants: stored?.variants, channels: [] },
          policy,
          plan,
          kind: "edit",
        }),
      );
      expect((await exec(EDITOR, DELETE_RULE, [WA, rule, 1, MARGIN])).error).toBeUndefined();
      expect(await postsOf(rule)).toEqual([]);
      const sent = await rows(
        "SELECT payload ->> 'reason' AS reason FROM app.outbox WHERE type = 'approval.withdrawn' AND payload ->> 'request_id' = $1",
        [request],
      );
      expect(sent).toEqual([{ reason: "post_removed" }]);
    } finally {
      await admin((client) => uncoverWorkspace(client, WA));
    }
  });
});

const instants = (count: number) =>
  Array.from({ length: count }, (_, at) => {
    const due = new Date(Math.floor(Date.now() / 3_600_000) * 3_600_000 + (at + 1) * 86_400_000);
    const local = due.toISOString().slice(0, 16);
    return { occurrence_local: local, local_due: local, due_at: due.toISOString() };
  });
const APPLY = "SELECT * FROM app.recurrence_expand_apply($1, $2, $3, $4, $5, $6, $7::jsonb, $8)";
// `given: null` is a rule the caller could not read, and says so with the flag; `flag` alone sets it by hand.
const apply = (
  rule: string,
  over: {
    version?: number;
    cursor?: string | null;
    next?: string;
    given?: unknown[] | null;
    flag?: boolean;
  },
) =>
  asWorker(APPLY, [
    WA,
    rule,
    over.version ?? 1,
    over.cursor ?? null,
    over.next ?? "2099-12-31 09:00",
    MARGIN,
    over.given === null ? null : JSON.stringify(over.given ?? instants(2)),
    over.flag ?? over.given === null,
  ]);

describe("an expansion applies only what the rule still says", () => {
  it("a fresh read creates each occurrence as a scheduled post of the rule and moves the cursor", async () => {
    const rule = await plantRule();
    const answer = await apply(rule, {});
    expect(answer.error).toBeUndefined();
    expect(answer.rows[0]?.created).toBe(2);
    const stored = await rows(
      `SELECT p.origin, p.status, p.author_id, v.kind, pv.schedule_state, pv.due_tz, pv.due_disambiguation
       FROM app.posts p JOIN app.post_versions v ON v.id = p.current_version_id
       JOIN app.post_variants pv ON pv.post_id = p.id WHERE p.recurrence_rule_id = $1`,
      [rule],
    );
    expect(stored).toEqual(
      Array(2).fill({
        origin: "recurrence",
        status: "scheduled",
        author_id: U.editor,
        kind: "scheduled",
        schedule_state: "scheduled",
        due_tz: "UTC",
        due_disambiguation: null,
      }),
    );
    expect(
      (await rows("SELECT last_expanded_local::text AS cursor FROM app.recurrence_rules"))[0]?.cursor,
    ).toBe("2099-12-31 09:00:00");
  });

  it("a rule named with another workspace makes nothing and keeps its cursor", async () => {
    const rule = await plantRule();
    const params = [WB, rule, 1, null, "2099-12-31 09:00", MARGIN, JSON.stringify(instants(2)), false];
    expect((await asWorker(APPLY, params)).rows[0]?.created ?? 0).toBe(0);
    expect(await postsOf(rule)).toEqual([]);
    expect(
      (await rows("SELECT last_expanded_local::text AS cursor FROM app.recurrence_rules"))[0]?.cursor,
    ).toBeNull();
  });

  it("an occurrence inside the margin is skipped and the cursor still passes it", async () => {
    const rule = await plantRule();
    const near = {
      occurrence_local: "2099-01-01T09:00",
      local_due: "2099-01-01T09:00",
      due_at: new Date(Date.now() + 60_000).toISOString(),
    };
    const answer = await apply(rule, { given: [near, ...instants(1)] });
    expect(answer.rows[0]?.created).toBe(1);
    expect(await postsOf(rule)).toHaveLength(1);
  });
});

describe("a copy of a template answers for who saved the version it copies", () => {
  it.each([
    { saver: "a marked person", marked: true, state: "needs_approval" },
    { saver: "an unmarked person", marked: false, state: "scheduled" },
    {
      saver: "an unmarked person, from a post sent for approval",
      marked: false,
      asked: true,
      state: "scheduled",
    },
  ])("saved by $saver, the copies are $state", async ({ marked, asked, state }) => {
    const template = await plantTemplate();
    await rows("UPDATE app.post_versions SET created_by = $2 WHERE id = $1", [template.version, U.approver]);
    if (asked) await admin((client) => markAsked(client, template.post, U.editor));
    const rule = await plantRule({ template: template.post });
    await admin((client) => coverWorkspace(client, WA));
    await admin((client) => markNeedsApproval(client, WA, ...(marked ? [U.approver] : [])));
    try {
      expect((await apply(rule, {})).error).toBeUndefined();
      const copies = await rows(
        `SELECT v.schedule_state FROM app.post_variants v JOIN app.posts p ON p.id = v.post_id
         WHERE p.recurrence_rule_id = $1`,
        [rule],
      );
      expect(copies.map((row) => row.schedule_state)).toEqual([state, state]);
    } finally {
      await rows("UPDATE app.workspace_members SET needs_approval = false WHERE workspace_id = $1", [WA]);
      await admin((client) => uncoverWorkspace(client, WA));
    }
  });
});

const STALE: [string, (rule: string) => Promise<unknown>][] = [
  ["a rule paused after the read", (rule) => exec(EDITOR, PAUSE, [WA, rule, MARGIN])],
  [
    "a rule switched off without a version change",
    (rule) => rows("UPDATE app.recurrence_rules SET active = false WHERE id = $1", [rule]),
  ],
  ["a rule edited after the read", (rule) => saveEdit(rule, 1)],
  [
    "a cursor another apply moved",
    (rule) =>
      rows("UPDATE app.recurrence_rules SET last_expanded_local = '2099-06-01 09:00' WHERE id = $1", [rule]),
  ],
];

describe("an expansion built from a stale read writes nothing", () => {
  it.each(STALE)("%s", async (_what, change) => {
    const rule = await plantRule();
    await change(rule);
    const before = await rows(
      "SELECT active, version, last_expanded_local, pause_reason FROM app.recurrence_rules",
    );
    const answer = await apply(rule, {});
    expect(answer.error).toBeUndefined();
    expect(answer.rows[0]?.created).toBe(0);
    expect(await postsOf(rule)).toEqual([]);
    expect(
      await rows("SELECT active, version, last_expanded_local, pause_reason FROM app.recurrence_rules"),
    ).toEqual(before);
  });
});

async function ruleWithOwnChannel(): Promise<{ rule: string; template: string; channel: string }> {
  const channel = await channelIn(WA);
  const template = (await plantTemplate(WA, channel)).post;
  return { rule: await plantRule({ template }), template, channel };
}
async function withUnreadyMedia(template: string): Promise<void> {
  const [asset] = await rows(
    `INSERT INTO app.media_assets (workspace_id, object_key, file_name, source, created_by)
     VALUES ($1::uuid, 'ws/' || $1::text || '/' || gen_random_uuid()::text, 'a.png', 'upload', $2) RETURNING id`,
    [WA, U.editor],
  );
  await rows(
    `UPDATE app.post_versions SET snapshot = jsonb_set(snapshot, '{draft,variants,0,media}', $2::jsonb)
     WHERE post_id = $1`,
    [template, JSON.stringify([{ media_id: asset?.id }])],
  );
}

const SELF_PAUSE: [string, string, (rule: string, template: string, channel: string) => Promise<unknown>][] =
  [
    [
      "the template is no longer a draft",
      "template_unavailable",
      (_rule, template) => rows("UPDATE app.posts SET status = 'in_review' WHERE id = $1", [template]),
    ],
    [
      "the template media is refused",
      "template_unavailable",
      (_rule, template) => withUnreadyMedia(template),
    ],
    [
      "a template channel is not connected",
      "channel_disconnected",
      (_rule, _template, channel) =>
        rows("UPDATE app.channels SET connection_state = 'needs_reconnect' WHERE id = $1", [channel]),
    ],
    [
      "the creator lacks the edit permission",
      "author_unavailable",
      (rule) => rows("UPDATE app.recurrence_rules SET created_by = $2 WHERE id = $1", [rule, U.viewer]),
    ],
    [
      "the server admin suspended the creator",
      "author_unavailable",
      async (rule) => {
        const [person] = await rows(
          `INSERT INTO auth."user" (name, email, suspended_at)
           VALUES ('gone', gen_random_uuid()::text || '@example.test', now()) RETURNING id`,
        );
        await rows(
          `INSERT INTO app.workspace_members (workspace_id, user_id, role_id)
           SELECT $1, $2, id FROM app.roles WHERE workspace_id IS NULL AND key = 'editor'`,
          [WA, person?.id],
        );
        await rows("UPDATE app.recurrence_rules SET created_by = $2 WHERE id = $1", [rule, person?.id]);
      },
    ],
  ];

describe("a rule that cannot expand pauses itself with its reason and writes nothing else", () => {
  it.each(SELF_PAUSE)("%s", async (_what, reason, change) => {
    const { rule, template, channel } = await ruleWithOwnChannel();
    await change(rule, template, channel);
    const answer = await apply(rule, {});
    expect(answer.error).toBeUndefined();
    expect([answer.rows[0]?.created, answer.rows[0]?.paused]).toEqual([0, reason]);
    expect(await postsOf(rule)).toEqual([]);
    const stored = (await rows("SELECT active, pause_reason, version FROM app.recurrence_rules"))[0];
    expect(stored).toEqual({ active: false, pause_reason: reason, version: 2 });
  });

  it("a stored rule text the caller could not read pauses with rule_invalid", async () => {
    const rule = await plantRule();
    const answer = await apply(rule, { given: null });
    expect([answer.rows[0]?.created, answer.rows[0]?.paused]).toEqual([0, "rule_invalid"]);
    expect((await rows("SELECT pause_reason FROM app.recurrence_rules"))[0]?.pause_reason).toBe(
      "rule_invalid",
    );
  });

  it("a missing list without the flag is refused and writes nothing", async () => {
    const rule = await plantRule();
    const answer = await apply(rule, { given: null, flag: false });
    expect(answer.error?.code).toBe("22023");
    expect((await rows("SELECT active, version FROM app.recurrence_rules"))[0]).toEqual({
      active: true,
      version: 1,
    });
  });

  it("a rule paused for its reason does not stop the next rule", async () => {
    const broken = await ruleWithOwnChannel();
    await rows("UPDATE app.posts SET status = 'in_review' WHERE id = $1", [broken.template]);
    const healthy = await plantRule();
    await apply(broken.rule, {});
    expect((await apply(healthy, {})).rows[0]?.created).toBe(2);
  });
});

describe("a template with no variant and a rule that repeats another", () => {
  it("a draft with no variant is refused with its own reason and no rule is made", async () => {
    const [post] = await rows(
      "INSERT INTO app.posts (workspace_id, author_kind, author_id, status) VALUES ($1, 'user', $2, 'draft') RETURNING id",
      [WA, U.editor],
    );
    const refused = await saveNew(EDITOR, post?.id as string);
    expect([refused.error?.code, refused.error?.message]).toEqual([
      "SH422",
      "recurrence: template_has_no_variant",
    ]);
    expect(await rows("SELECT 1 FROM app.recurrence_rules")).toEqual([]);
  });

  it("a second rule identical to one that exists is refused as recurrence_exists, on create and on edit", async () => {
    const template = (await plantTemplate()).post;
    const first = await saveNew(EDITOR, template);
    expect(first.error).toBeUndefined();
    const again = await saveNew(EDITOR, template);
    expect([again.error?.code, again.error?.message]).toEqual(["SH409", "recurrence: recurrence_exists"]);
    const other = await saveNew(EDITOR, template, { rule: "FREQ=WEEKLY;BYDAY=TU" });
    const copy = await exec(EDITOR, SAVE, [
      WA,
      other.rows[0]?.rule_id,
      template,
      "Weekly",
      "FREQ=WEEKLY;BYDAY=MO",
      "09:00",
      "Europe/Berlin",
      "2099-01-05",
      1,
      MARGIN,
    ]);
    expect([copy.error?.code, copy.error?.message]).toEqual(["SH409", "recurrence: recurrence_exists"]);
    expect(await rows("SELECT count(*)::int AS n FROM app.recurrence_rules")).toEqual([{ n: 2 }]);
  });

  it("a user-deleted occurrence keeps its key, so expansion never makes it again", async () => {
    const rule = await plantRule();
    const [one] = instants(1);
    await plantOccurrence(rule, String(one?.occurrence_local), { deleted: true });
    const answer = await apply(rule, { given: [one] });
    expect(answer.rows[0]?.created).toBe(0);
    expect(await postsOf(rule)).toHaveLength(1);
  });
});

describe("the purposes of the recurrence definers", () => {
  const POLICIES: [string, string, boolean][] = [
    ["posts", "recurrence_expand_apply_delete", false],
    ["post_versions", "recurrence_expand_apply_delete", false],
    ["post_variants", "recurrence_expand_apply_delete", true],
    ["posts", "recurrence_rules_page_select", false],
    ["post_variants", "recurrence_rules_page_select", true],
    ["posts", "recurrence_resume_select", false],
    ["post_variants", "recurrence_resume_select", false],
    ["recurrence_rules", "recurrence_resume_select", true],
    ["posts", "recurrence_save_delete", true],
    ["post_versions", "recurrence_pause_delete", true],
  ];
  it.each(POLICIES)("%s holds %s: %s", async (table, policy, held) => {
    const lines = await definerGrantLines(db.pool("owner"));
    expect(lines.includes(`${policy} on ${table}`)).toBe(held);
  });
});

describe("an expansion under a covering policy", () => {
  it("opens a request for each occurrence and leaves its target waiting for approval", async () => {
    await admin((client) => coverWorkspace(client, WA, U.editor));
    try {
      const rule = await plantRule();
      expect((await apply(rule, {})).rows[0]?.created).toBe(2);
      const stored = await rows(
        `SELECT p.status, pv.schedule_state,
           (SELECT count(*)::int FROM app.approval_requests r WHERE r.post_id = p.id AND r.state = 'open') AS open
         FROM app.posts p JOIN app.post_variants pv ON pv.post_id = p.id WHERE p.recurrence_rule_id = $1`,
        [rule],
      );
      expect(stored).toEqual(
        Array(2).fill({ status: "in_review", schedule_state: "needs_approval", open: 1 }),
      );
    } finally {
      await admin((client) => uncoverWorkspace(client, WA));
    }
  });

  it.each([
    ["edited", (rule: string) => saveEdit(rule, 1), "replaced"],
    ["paused", (rule: string) => exec(EDITOR, PAUSE, [WA, rule, MARGIN]), "removed"],
    [
      "deleted",
      (rule: string) =>
        exec(EDITOR, "SELECT * FROM app.recurrence_delete($1, $2, $3, $4)", [WA, rule, 1, MARGIN]),
      "removed",
    ],
  ])(
    "removes its waiting copies when the rule is %s, and leaves no request open",
    async (_how, run, field) => {
      await admin((client) => coverWorkspace(client, WA, U.editor));
      try {
        const rule = await plantRule();
        expect((await apply(rule, {})).rows[0]?.created).toBe(2);
        const answer = await run(rule);
        expect(answer.error).toBeUndefined();
        expect(answer.rows[0]?.[field]).toBe(2);
        expect(await rows("SELECT 1 FROM app.posts WHERE origin = 'recurrence'")).toEqual([]);
        expect(
          await rows("SELECT 1 FROM app.approval_requests WHERE state = 'open' AND workspace_id = $1", [WA]),
        ).toEqual([]);
      } finally {
        await admin((client) => uncoverWorkspace(client, WA));
      }
    },
  );
});

describe("occurrences of a covered rule are approved one by one", () => {
  const DECIDE = "SELECT * FROM app.decide_approval_step($1, $2, 'approve', NULL, '{}'::jsonb, $3, $4)";

  it("gives each occurrence a request of its own and a grant only when its own request is approved", async () => {
    await admin((client) => coverWorkspace(client, WA, U.editor));
    try {
      const rule = await plantRule();
      expect((await apply(rule, {})).rows[0]?.created).toBe(2);
      const requests = await rows(
        `SELECT r.id, r.post_id FROM app.approval_requests r JOIN app.posts p ON p.id = r.post_id
         WHERE p.recurrence_rule_id = $1 AND r.state = 'open' ORDER BY r.id`,
        [rule],
      );
      expect(new Set(requests.map((row) => row.post_id)).size).toBe(2);
      const grants = () =>
        rows(
          `SELECT g.request_id, g.variant_id FROM app.approval_grants g
           JOIN app.post_variants v ON v.id = g.variant_id JOIN app.posts p ON p.id = v.post_id
           WHERE p.recurrence_rule_id = $1 ORDER BY g.request_id`,
          [rule],
        );
      expect(await grants()).toEqual([]);
      for (const [at, request] of requests.entries()) {
        const done = await exec(seat(U.approver, WA), DECIDE, [
          WA,
          request.id,
          `req-${randomUUID()}`,
          Buffer.alloc(32, 1),
        ]);
        expect(done.error).toBeUndefined();
        expect(await grants()).toHaveLength(at + 1);
      }
      expect(new Set((await grants()).map((row) => row.variant_id)).size).toBe(2);
    } finally {
      await admin((client) => uncoverWorkspace(client, WA));
    }
  });

  it("pauses the rule with no_eligible_approver and creates no post when the only approver is its author", async () => {
    await admin(async (client) => {
      await plantPolicy(client, WA, {
        steps: [{ step_no: 1, kind: "members", min_approvals: 1, approvers: [U.editor] }],
      });
      await markNeedsApproval(client, WA, U.editor);
    });
    try {
      const rule = await plantRule();
      const answer = await apply(rule, {});
      expect(answer.error).toBeUndefined();
      expect(answer.rows[0]).toMatchObject({ created: 0, paused: "no_eligible_approver" });
      expect(
        (await rows("SELECT active, pause_reason FROM app.recurrence_rules WHERE id = $1", [rule]))[0],
      ).toEqual({ active: false, pause_reason: "no_eligible_approver" });
      expect(await postsOf(rule)).toEqual([]);
    } finally {
      await admin((client) => uncoverWorkspace(client, WA));
    }
  });
});

describe("a margin below zero is refused", () => {
  it.each([
    [
      "recurrence_save",
      SAVE,
      [WA, null, "TEMPLATE", "n", "FREQ=DAILY", "09:00", "UTC", "2099-01-05", null, -1],
    ],
    ["recurrence_pause", PAUSE, [WA, "RULE", -1]],
  ])("%s answers 22023", async (_name, sql, params) => {
    const template = (await plantTemplate()).post;
    const rule = await plantRule({ template });
    const given = params.map((value) => (value === "TEMPLATE" ? template : value === "RULE" ? rule : value));
    expect((await exec(EDITOR, sql, given)).error?.code).toBe("22023");
  });
});
