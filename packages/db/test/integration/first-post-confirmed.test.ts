import { randomUUID } from "node:crypto";
import type { Client } from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import type { TenantCtx } from "../../src/context/with-tenant.js";
import {
  cloneTemplate,
  readTestEnv,
  type TestDatabase,
  withAdminClient,
} from "../../src/testing/template.js";
import { asUser, seedMembers, U, WA, WB } from "../support/members-seed.js";
import { openTx } from "../support/race.js";

const env = readTestEnv();
let db: TestDatabase;
const admin = <T>(run: (client: Client) => Promise<T>) => withAdminClient(env, db.name, run);
const rows = (sql: string, params: unknown[] = []) =>
  admin(async (client) => (await client.query(sql, params)).rows);

const jobFor = (...workspaceIds: string[]): TenantCtx => ({
  principalKind: "job",
  principalId: randomUUID(),
  workspaceIds,
  jobPurpose: "ledger",
});
const CANDIDATE = "SELECT * FROM app.confirmation_candidate($1::uuid, $2::uuid)";
const DERIVED = "SELECT * FROM app.first_post_confirmed($1::uuid)";

interface Answer {
  rows?: Record<string, unknown>[];
  error?: { code?: string } | undefined;
}
async function exec(ctx: TenantCtx, sql: string, params: unknown[]): Promise<Answer> {
  const client = await openTx(db.pool(ctx.principalKind === "job" ? "worker" : "app"), ctx);
  try {
    const answer = (await client.query(sql, params)).rows;
    await client.query("COMMIT");
    return { rows: answer };
  } catch (error) {
    return { error: error as Answer["error"] };
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
}
const candidate = (ctx: TenantCtx, ws: string, op: string) => exec(ctx, CANDIDATE, [ws, op]);
const derived = (ctx: TenantCtx, ws: string) => exec(ctx, DERIVED, [ws]);

// A second workspace of organization A, and a fresh organization with one workspace for each case that must stand alone.
let WA2: string;
async function freshOrganization(): Promise<string> {
  const [org, workspace] = [randomUUID(), randomUUID()];
  await admin(async (client) => {
    await client.query(
      "INSERT INTO app.organizations (id, name, slug, type) VALUES ($1, 'fpc', $2, 'team')",
      [org, `fpc-${org}`],
    );
    await client.query(
      "INSERT INTO app.workspaces (id, organization_id, name, slug) VALUES ($1, $2, 'fpc', $3)",
      [workspace, org, `fpc-${workspace}`],
    );
    await client.query(
      `INSERT INTO app.workspace_members (workspace_id, user_id, role_id)
       VALUES ($1, $2, (SELECT r.id FROM app.roles r WHERE r.workspace_id IS NULL AND r.key = 'owner'))`,
      [workspace, U.owner],
    );
  });
  return workspace;
}
beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
  await admin(async (client) => {
    await seedMembers(client);
    WA2 = randomUUID();
    await client.query(
      "INSERT INTO app.workspaces (id, organization_id, name, slug) SELECT $1, organization_id, 'fpc-wa2', $2 FROM app.workspaces WHERE id = $3",
      [WA2, `fpc-wa2-${WA2}`, WA],
    );
    await client.query(
      `INSERT INTO app.workspace_members (workspace_id, user_id, role_id)
       VALUES ($1, $2, (SELECT r.id FROM app.roles r WHERE r.workspace_id IS NULL AND r.key = 'owner'))`,
      [WA2, U.owner],
    );
  });
});
afterAll(() => db.drop());

interface Planted {
  op: string;
  ws: string;
}
async function operation(ws: string, o: { kind?: string; state?: string } = {}): Promise<Planted> {
  const [channel] = await rows(
    `INSERT INTO app.channels (workspace_id, provider_id, account_kind, provider_account_id, display_name, connection_state)
     VALUES ($1, 'fixture-oauth', 'profile', $2, 'fpc', 'connected') RETURNING id`,
    [ws, `fpc-${randomUUID()}`],
  );
  const [post] = await rows(
    "INSERT INTO app.posts (workspace_id, author_kind, author_id, status) VALUES ($1, 'user', $2, 'published') RETURNING id",
    [ws, U.editor],
  );
  const [variant] = await rows(
    `INSERT INTO app.post_variants (workspace_id, post_id, channel_id, schedule_state, external_id, published_at, presence)
     VALUES ($1, $2, $3, 'settled', 'remote-fpc', now(), 'present') RETURNING id`,
    [ws, post?.id, channel?.id],
  );
  const state = o.state ?? "published";
  const op = await admin(async (client) => {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    const made = await client.query(
      `INSERT INTO app.operations (workspace_id, variant_id, channel_id, provider_id, queue, kind, state, effect,
         last_actor, due_at, lateness_deadline, idempotency_marker, requested_by, lease_seconds, fencing_token,
         external_id, settled_at)
       VALUES ($1, $2, $3, 'fixture-oauth', 'publish.fixture-oauth', $4, $5, 'confirmed', 'S', now(),
         now() + interval '2 hours', $6, $7, 60, 1, 'remote-fpc', now()) RETURNING id`,
      [ws, variant?.id, channel?.id, o.kind ?? "publish", state, `fpc-${randomUUID()}`, U.editor],
    );
    await client.query("COMMIT");
    return made.rows[0].id as string;
  });
  return { op, ws };
}
async function evidence(
  p: Planted,
  row: { kind: string; level: string; outcome: string | null },
  at = new Date(),
): Promise<string> {
  const [made] = await rows(
    `INSERT INTO app.operation_evidence (workspace_id, operation_id, kind, level, outcome_kind, external_id, source, observed_at)
     VALUES ($1, $2, $3, $4, $5, 'remote-fpc', 'adapter', $6) RETURNING id`,
    [p.ws, p.op, row.kind, row.level, row.outcome, at],
  );
  return String(made?.id);
}
const CONFIRMED = { kind: "verified", level: "read_back", outcome: "post" } as const;
const ago = (seconds: number) => new Date(Date.now() - seconds * 1000);

describe("the derived first_post_confirmed of an organization", () => {
  // [what the row is, its evidence, the kind of operation it sits on]
  const NOT_CONFIRMING: [string, { kind: string; level: string; outcome: string | null }, string][] = [
    ["a human attestation", { kind: "human_confirmed", level: "human", outcome: "post" }, "publish"],
    ["a receipt", { kind: "accepted", level: "receipt", outcome: "post" }, "publish"],
    ["a poll status", { kind: "verified", level: "poll_status", outcome: "post" }, "publish"],
    ["a webhook", { kind: "observed", level: "webhook", outcome: "post" }, "publish"],
    [
      "a read-back that is a draft delivery",
      { kind: "verified", level: "read_back", outcome: "draft_delivered" },
      "publish",
    ],
    ["an absence row", { kind: "absent", level: "read_back", outcome: null }, "publish"],
    ["an edit read-back", { kind: "edit_applied", level: "read_back", outcome: null }, "edit"],
    ["a removal read-back", { kind: "removed", level: "read_back", outcome: null }, "delete"],
  ];
  it.each(NOT_CONFIRMING)(
    "%s neither blocks the candidate nor derives the event",
    async (_name, row, kind) => {
      const ws = await freshOrganization();
      const published = await operation(ws);
      const other = kind === "publish" ? published : await operation(ws, { kind });
      await evidence(other, row);
      expect((await derived(asUser(U.owner), ws)).rows).toEqual([]);
      const found = await candidate(jobFor(ws), ws, published.op);
      expect(found.rows).toHaveLength(1);
      expect(Object.keys(found.rows?.[0] ?? {})).toEqual(["channel_id", "provider_id", "external_id"]);
    },
  );

  it("is derived once per organization from its earliest confirmed-post read-back, across its workspaces", async () => {
    const [first, later] = [await operation(WA2), await operation(WA)];
    await evidence(later, CONFIRMED, ago(60));
    const earliest = await evidence(first, { ...CONFIRMED, kind: "observed" }, ago(120));
    for (const ws of [WA, WA2]) {
      const answer = await derived(asUser(U.owner), ws);
      expect(answer.rows).toHaveLength(1);
      expect(answer.rows?.[0]).toMatchObject({ operation_id: first.op, evidence_id: earliest });
    }
    const elsewhere = await freshOrganization();
    expect((await derived(asUser(U.owner), elsewhere)).rows).toEqual([]);
  });

  it("is read by a member of the workspace and refused to a user outside it", async () => {
    const viewer = await derived(asUser(U.viewer), WA);
    expect(viewer.error).toBeUndefined();
    expect((await derived(asUser(U.outsider), WA)).error?.code).toBe("42501");
  });
});

describe("the confirmation candidate", () => {
  it("is a published publish operation whose organization has no confirmed-post read-back in any of its workspaces", async () => {
    const ws = await freshOrganization();
    const sibling = randomUUID();
    await admin((client) =>
      client.query(
        "INSERT INTO app.workspaces (id, organization_id, name, slug) SELECT $1, organization_id, 'fpc-sib', $2 FROM app.workspaces WHERE id = $3",
        [sibling, `fpc-sib-${sibling}`, ws],
      ),
    );
    const [mine, theirs] = [await operation(ws), await operation(sibling)];
    expect((await candidate(jobFor(ws), ws, mine.op)).rows).toHaveLength(1);
    await evidence(theirs, CONFIRMED);
    expect((await candidate(jobFor(ws), ws, mine.op)).rows).toEqual([]);
    expect((await candidate(jobFor(sibling), sibling, theirs.op)).rows).toEqual([]);
    const elsewhere = await operation(await freshOrganization());
    expect((await candidate(jobFor(elsewhere.ws), elsewhere.ws, elsewhere.op)).rows).toHaveLength(1);
  });

  it.each([
    "pending",
    "claimed",
    "processing",
    "needs_human",
    "unknown_external_state",
    "failed",
    "cancelled",
  ])("is not an operation in state %s", async (state) => {
    const ws = await freshOrganization();
    const planted = await operation(ws, { state });
    expect((await candidate(jobFor(ws), ws, planted.op)).rows).toEqual([]);
  });

  it.each(["edit", "delete", "reply"])("is never a %s operation", async (kind) => {
    const ws = await freshOrganization();
    const planted = await operation(ws, { kind });
    expect((await candidate(jobFor(ws), ws, planted.op)).rows).toEqual([]);
  });
});

const CONFIRMING = "SELECT * FROM app.confirming_operations($1::uuid)";
const confirming = (ctx: TenantCtx, ws: string) => exec(ctx, CONFIRMING, [ws]);
async function event(p: Planted, ended: "live" | "dispatched" | "dead", type = "operation.published") {
  await rows(
    `INSERT INTO app.outbox (workspace_id, type, payload, dispatched_at, dead_at)
     VALUES ($1, $2, jsonb_build_object('operation_id', $3::uuid),
       CASE WHEN $4 = 'dispatched' THEN now() END, CASE WHEN $4 = 'dead' THEN now() END)`,
    [p.ws, type, p.op, ended],
  );
}

describe("the operations that wait for their confirmation", () => {
  it.each([
    ["a live event", "live", [true]],
    ["a delivered event", "dispatched", [false]],
    ["a dead-lettered event", "dead", [false]],
  ] as const)("lists the candidate only with %s", async (_name, ended, listed) => {
    const ws = await freshOrganization();
    const planted = await operation(ws);
    await event(planted, ended);
    const found = (await confirming(asUser(U.owner), ws)).rows?.map((row) => row.operation_id) ?? [];
    expect([found.includes(planted.op)]).toEqual(listed);
  });

  it("lists nothing for an event of another type, for an operation with no event, or once the organization has a confirmed read-back", async () => {
    const ws = await freshOrganization();
    const [other, bare, done] = [await operation(ws), await operation(ws), await operation(ws)];
    await event(other, "live", "operation.late_evidence");
    await event(done, "live");
    expect((await confirming(asUser(U.owner), ws)).rows?.map((row) => row.operation_id)).toEqual([done.op]);
    await evidence(bare, CONFIRMED);
    expect((await confirming(asUser(U.owner), ws)).rows).toEqual([]);
  });

  it("is read by a member of the workspace and refused outside the caller's context", async () => {
    const planted = await operation(WA);
    await event(planted, "live");
    expect((await confirming(asUser(U.viewer), WA)).error).toBeUndefined();
    expect((await confirming(asUser(U.outsider), WA)).error?.code).toBe("42501");
    expect((await confirming(asUser(U.owner), WB)).error?.code).toBe("42501");
  });

  it("leaves EXECUTE to the app role only, never PUBLIC or the worker", async () => {
    const [grant] = await rows(
      `SELECT has_function_privilege('public', 'app.confirming_operations(uuid)', 'EXECUTE') AS public,
         has_function_privilege('shoutory_app', 'app.confirming_operations(uuid)', 'EXECUTE') AS app,
         has_function_privilege('shoutory_worker', 'app.confirming_operations(uuid)', 'EXECUTE') AS worker`,
    );
    expect(grant).toEqual({ public: false, app: true, worker: false });
  });
});

describe("the activation metrics", () => {
  const METRICS = "SELECT * FROM app.activation_metrics()";

  it("answers an instance admin with the one row of counts", async () => {
    await rows("INSERT INTO app.instance_admins (user_id) VALUES ($1) ON CONFLICT DO NOTHING", [U.admin]);
    const answer = await exec(asUser(U.admin), METRICS, []);
    expect(answer.error).toBeUndefined();
    expect(answer.rows).toHaveLength(1);
  });

  it.each([
    ["a member who is not an instance admin", asUser(U.viewer)],
    ["a user with no workspace", asUser(U.outsider)],
    ["a job principal", jobFor(WA)],
  ])("refuses %s with 42501", async (_who, ctx) => {
    expect((await exec(ctx, METRICS, [])).error?.code).toBe("42501");
  });
});

describe("who may call the two definers", () => {
  it("refuses a workspace outside the caller's context for the candidate and the derived event", async () => {
    const planted = await operation(WB);
    const outside = jobFor(WA);
    expect((await candidate(outside, WB, planted.op)).error?.code).toBe("42501");
    expect((await derived(asUser(U.owner), WB)).error?.code).toBe("42501");
    expect((await candidate(asUser(U.outsider), WA, planted.op)).error?.code).toBe("42501");
  });

  it("refuses an operation id that belongs to another workspace of the caller's context", async () => {
    const [mine, foreign] = [await operation(WA), await operation(WB)];
    const both = jobFor(WA, WB);
    expect((await candidate(both, WA, mine.op)).error).toBeUndefined();
    expect((await candidate(both, WA, foreign.op)).rows).toEqual([]);
  });

  it("leaves EXECUTE to the worker role (candidate) and the app role (derived event) only", async () => {
    const [grant] = await rows(
      `SELECT
         has_function_privilege('public', 'app.confirmation_candidate(uuid, uuid)', 'EXECUTE') AS public_candidate,
         has_function_privilege('public', 'app.first_post_confirmed(uuid)', 'EXECUTE') AS public_derived,
         has_function_privilege('shoutory_worker', 'app.confirmation_candidate(uuid, uuid)', 'EXECUTE') AS worker_candidate,
         has_function_privilege('shoutory_worker', 'app.first_post_confirmed(uuid)', 'EXECUTE') AS worker_derived,
         has_function_privilege('shoutory_app', 'app.first_post_confirmed(uuid)', 'EXECUTE') AS app_derived,
         has_function_privilege('shoutory_app', 'app.confirmation_candidate(uuid, uuid)', 'EXECUTE') AS app_candidate`,
    );
    expect(grant).toEqual({
      public_candidate: false,
      public_derived: false,
      worker_candidate: true,
      worker_derived: false,
      app_derived: true,
      app_candidate: false,
    });
  });
});
