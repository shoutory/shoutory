import { randomUUID } from "node:crypto";
import { type Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import type { TenantCtx } from "../../src/context/with-tenant.js";
import {
  cloneTemplate,
  readTestEnv,
  type TestDatabase,
  withAdminClient,
  withDatabase,
} from "../../src/testing/template.js";
import { FACTS as DECISION_FACTS } from "../support/approval-db.js";
import {
  fingerprintOf,
  freshWorkspace,
  type Planted,
  plantChannel,
  plantGrant,
  plantPolicy,
  plantPost,
  plantRequest,
  plantVersion,
  type Step,
  seat,
} from "../support/approval-seed.js";
import { seedMembers, U } from "../support/members-seed.js";
import { holdThenRace, openTx } from "../support/race.js";

// The security floor of the approval ledger: a covered post cannot publish without a live grant that matches what the
// approver saw. Each test plants its own workspace, policy, post and request by SQL, then calls the definer or the
// admission under test as the role that would.
const env = readTestEnv();

let db: TestDatabase;
let adminPool: Pool;
const admin = <T>(run: (client: Client) => Promise<T>) => withAdminClient(env, db.name, run);
const rows = (sql: string, params: unknown[] = []) =>
  admin(async (client) => (await client.query(sql, params)).rows);

beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
  adminPool = new Pool({ connectionString: withDatabase(env.adminUrl, db.name), max: 4 });
  await admin((client) => seedMembers(client));
});
afterAll(async () => {
  await adminPool.end();
  await db.drop();
});

interface Answer {
  rows: Record<string, unknown>[];
  error: { code?: string; message?: string } | undefined;
}
async function exec(ctx: TenantCtx, sql: string, params: unknown[] = [], pool: "app" | "worker" = "app") {
  const client = await openTx(db.pool(pool), ctx);
  const answer: Answer = { rows: [], error: undefined };
  try {
    answer.rows = (await client.query(sql, params)).rows;
    await client.query("COMMIT");
  } catch (error) {
    answer.error = error as Answer["error"];
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
  return answer;
}

const IP = Buffer.alloc(32, 1);
const DECIDE = "SELECT * FROM app.decide_approval_step($1, $2, $3, $4, $5::jsonb, $6, $7)";
const decideParams = (ws: string, approval: string, decision = "approve", comment: string | null = null) => [
  ws,
  approval,
  decision,
  comment,
  DECISION_FACTS,
  `req-${randomUUID()}`,
  IP,
];
const decide = (ctx: TenantCtx, ws: string, approval: string, decision = "approve") =>
  exec(ctx, DECIDE, decideParams(ws, approval, decision));
const undo = (ctx: TenantCtx, ws: string, approval: string) =>
  exec(ctx, "SELECT app.undo_approval_decision($1, $2, $3, $4)", [ws, approval, `req-${randomUUID()}`, IP]);

const decisionsOf = (approval: string) =>
  rows(
    "SELECT decision, decider_id, comment, cycle FROM app.approval_decisions WHERE request_id = $1 ORDER BY created_at, id",
    [approval],
  );
const grantsOf = (ws: string) =>
  rows(
    `SELECT variant_id, kind, fingerprint, consumed_at, consumed_by_operation_id, revoked_at, revoke_reason
     FROM app.approval_grants WHERE workspace_id = $1 ORDER BY kind, id`,
    [ws],
  );
const requestOf = async (approval: string) =>
  (await rows("SELECT state, cycle FROM app.approval_requests WHERE id = $1", [approval]))[0];

interface World {
  ws: string;
  planted: Planted;
  policy: string;
  plan: Step[];
  request: string;
}
async function world(
  o: { steps?: Step[]; author?: string; editedBy?: string; override?: boolean; state?: string } = {},
): Promise<World> {
  return admin(async (client) => {
    const ws = await freshWorkspace(client);
    const { policy, plan } = await plantPolicy(client, ws, { steps: o.steps, override: o.override });
    const planted = await plantPost(client, ws, { author: o.author, editedBy: o.editedBy });
    const request = await plantRequest(client, ws, {
      planted,
      policy,
      plan,
      requestedBy: o.author ?? U.editor,
    });
    return { ws, planted, policy, plan, request };
  });
}

describe("no decider approves a version they authored or last edited", () => {
  it.each([
    { role: "owner", user: U.owner, author: U.owner, editedBy: U.owner },
    { role: "admin", user: U.admin, author: U.admin, editedBy: U.admin },
    { role: "editor", user: U.editor, author: U.editor, editedBy: U.editor },
    { role: "approver", user: U.approver, author: U.approver, editedBy: U.approver },
    { role: "approver who only last edited it", user: U.approver, author: U.editor, editedBy: U.approver },
  ])("an author cannot approve their own version in any role: $role", async ({ user, author, editedBy }) => {
    const w = await world({
      steps: [{ step_no: 1, kind: "members", min_approvals: 1, approvers: [user] }],
      author,
      editedBy,
    });
    const answer = await decide(seat(user, w.ws), w.ws, w.request);
    expect([answer.error?.code, answer.error?.message]).toEqual([
      "SH403",
      expect.stringContaining("self_approval_forbidden"),
    ]);
    expect(await decisionsOf(w.request)).toEqual([]);
    expect(await requestOf(w.request)).toEqual({ state: "open", cycle: 0 });
  });
});

describe("only a qualified decider of the step decides", () => {
  it.each([
    { who: "a member who is not in the step", user: U.admin2, code: "SH403", reason: "not_in_step" },
    {
      who: "an approver whose role was lowered to viewer",
      user: U.approver,
      code: "SH403",
      reason: "role_lost",
    },
    { who: "a viewer named in the step plan", user: U.viewer, code: "SH403", reason: "role_lost" },
    {
      who: "a user whose session does not list the workspace",
      user: U.outsider,
      code: "42501",
      reason: "refused",
    },
  ])("$who is refused with $code and writes nothing", async ({ user, code, reason }) => {
    const w = await world({
      steps: [{ step_no: 1, kind: "members", min_approvals: 1, approvers: [U.approver, U.viewer] }],
    });
    if (user === U.approver) {
      await rows(
        `UPDATE app.workspace_members SET role_id = (SELECT id FROM app.roles WHERE workspace_id IS NULL AND key = 'viewer')
         WHERE workspace_id = $1 AND user_id = $2`,
        [w.ws, user],
      );
    }
    const session = user === U.outsider ? { ...seat(user, w.ws), workspaceIds: [] } : seat(user, w.ws);
    const answer = await decide(session, w.ws, w.request);
    expect([answer.error?.code, answer.error?.message]).toEqual([code, expect.stringContaining(reason)]);
    expect(await decisionsOf(w.request)).toEqual([]);
    expect(await grantsOf(w.ws)).toEqual([]);
  });
});

interface Row {
  field: string;
  set: (other: { version: string; channel: string }) => { sql: string; params: unknown[] };
  reason: string;
}
const CHANGES: Row[] = [
  {
    field: "frozen_version_id",
    set: (o) => ({ sql: "frozen_version_id = $1", params: [o.version] }),
    reason: "bound_field_changed",
  },
  {
    field: "local_due",
    set: () => ({ sql: "local_due = local_due + interval '1 hour'", params: [] }),
    reason: "schedule_changed",
  },
  {
    field: "due_tz",
    set: () => ({ sql: "due_tz = 'Europe/Paris'", params: [] }),
    reason: "schedule_changed",
  },
  {
    field: "channel_id",
    set: (o) => ({ sql: "channel_id = $1", params: [o.channel] }),
    reason: "bound_field_changed",
  },
  { field: "locale", set: () => ({ sql: "locale = 'ar'", params: [] }), reason: "bound_field_changed" },
  {
    field: "post_type",
    set: () => ({ sql: "post_type = 'image'", params: [] }),
    reason: "bound_field_changed",
  },
];

// A scheduled variant with a live publish grant and a live edit grant, and a second version and channel to move to.
async function granted() {
  return admin(async (client) => {
    const ws = await freshWorkspace(client);
    const { policy, plan } = await plantPolicy(client, ws);
    const planted = await plantPost(client, ws, { state: "scheduled" });
    const request = await plantRequest(client, ws, { planted, policy, plan, state: "approved" });
    const variant = planted.variants[0] as string;
    for (const kind of ["publish", "edit"]) await plantGrant(client, ws, { request, variant, kind });
    return {
      ws,
      variant,
      version: await plantVersion(client, ws, planted.post, 2, U.editor),
      channel: await plantChannel(client, ws),
    };
  });
}

// The change and the reads share one transaction, so a revoke that came later than the statement would not show.
async function changeThenRead(
  w: Awaited<ReturnType<typeof granted>>,
  statements: { sql: string; params: unknown[] }[],
) {
  const client = await adminPool.connect();
  try {
    await client.query("BEGIN");
    for (const { sql, params } of statements) {
      await client.query(
        `UPDATE app.post_variants SET ${sql} WHERE workspace_id = '${w.ws}' AND id = '${w.variant}'`,
        params,
      );
    }
    const grants = (
      await client.query(
        "SELECT kind, revoked_at, revoke_reason FROM app.approval_grants WHERE workspace_id = $1 ORDER BY kind",
        [w.ws],
      )
    ).rows;
    const state = (
      await client.query("SELECT schedule_state FROM app.post_variants WHERE id = $1", [w.variant])
    ).rows[0];
    return { grants, state: state.schedule_state as string };
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
}

describe("the bound fields of a granted variant", () => {
  it.each(CHANGES)(
    "changing each bound field after approval revokes the grant in the same transaction: $field",
    async ({ set, reason }) => {
      const w = await granted();
      const seen = await changeThenRead(w, [set(w)]);
      expect(seen.grants.map((g) => [g.kind, g.revoked_at !== null, g.revoke_reason])).toEqual([
        ["edit", true, reason],
        ["publish", true, reason],
      ]);
      expect(seen.state).toBe("needs_approval");
    },
  );

  it("the revoke trigger ignores a same-value update and a due_at-only update", async () => {
    const w = await granted();
    const quiet = await changeThenRead(w, [
      { sql: "local_due = local_due, due_tz = due_tz, locale = locale, post_type = post_type", params: [] },
      { sql: "frozen_version_id = frozen_version_id, channel_id = channel_id", params: [] },
      { sql: "due_at = due_at + interval '5 minutes'", params: [] },
    ]);
    expect(quiet.grants.map((g) => g.revoked_at)).toEqual([null, null]);
    expect(quiet.state).toBe("scheduled");
    // The control: the same transaction shape does revoke when a bound field really changes.
    const moved = await changeThenRead(w, [{ sql: "local_due = local_due + interval '1 hour'", params: [] }]);
    expect(moved.grants.map((g) => g.revoked_at !== null)).toEqual([true, true]);
  });
});

const PROVIDER = "approval-floor";
const FACTS = { [PROVIDER]: { margin_seconds: 300, lease_seconds: { publish: 60, edit: 60, delete: 60 } } };
const LEDGER: TenantCtx = { principalKind: "job", principalId: randomUUID(), jobPurpose: "ledger" };
const admit = () =>
  exec(LEDGER, "SELECT * FROM app.admit_due_targets(500, $1::jsonb)", [JSON.stringify(FACTS)], "worker");
const operationsOf = (variant: string) =>
  rows("SELECT id, state, kind, approval_grant_id FROM app.operations WHERE variant_id = $1", [variant]);
const variantState = async (variant: string) =>
  (await rows("SELECT schedule_state FROM app.post_variants WHERE id = $1", [variant]))[0]?.schedule_state;

// A covered variant that is scheduled and due, with the grant `fingerprint` (the current one when it is omitted).
async function due(o: { covered: boolean; grant?: "none" | "stale" | "current" }) {
  return admin(async (client) => {
    const ws = await freshWorkspace(client);
    const policy = o.covered ? await plantPolicy(client, ws) : undefined;
    const planted = await plantPost(client, ws, { state: "scheduled", dueInSeconds: -5 });
    const variant = planted.variants[0] as string;
    let grant: string | undefined;
    if (policy && o.grant !== undefined && o.grant !== "none") {
      const request = await plantRequest(client, ws, {
        planted,
        policy: policy.policy,
        plan: policy.plan,
        state: "approved",
      });
      grant = await plantGrant(client, ws, {
        request,
        variant,
        fingerprint: o.grant === "stale" ? "fingerprint-of-an-older-version" : undefined,
      });
    }
    return { ws, variant, grant };
  });
}

describe("admission needs a live grant that matches what was approved", () => {
  it.each([
    { title: "a grant for an older version", grant: "stale" as const },
    { title: "no grant at all", grant: "none" as const },
  ])(
    "admission with a mismatched fingerprint returns the target to needs_approval and the simulator records no call: $title",
    async ({ grant }) => {
      const w = await due({ covered: true, grant });
      await admit();
      expect(await operationsOf(w.variant)).toEqual([]);
      expect(await variantState(w.variant)).toBe("needs_approval");
    },
  );

  it("admission still admits a post that no policy covers", async () => {
    const w = await due({ covered: false });
    await admit();
    expect((await operationsOf(w.variant)).map((op) => op.state)).toEqual(["pending"]);
  });

  it("admission consumes the grant once: two concurrent admissions of one target create one operation", async () => {
    const w = await due({ covered: true, grant: "current" });
    const first = await openTx(db.pool("worker"), LEDGER);
    const second = await openTx(db.pool("worker"), LEDGER);
    try {
      const sql = "SELECT * FROM app.admit_due_targets(500, $1::jsonb)";
      const one = (await first.query(sql, [JSON.stringify(FACTS)])).rows;
      const two = (await second.query(sql, [JSON.stringify(FACTS)])).rows;
      await first.query("COMMIT");
      await second.query("COMMIT");
      expect(one.length + two.length).toBe(1);
    } finally {
      await first.query("ROLLBACK");
      await second.query("ROLLBACK");
      first.release();
      second.release();
    }
    const [operation] = await operationsOf(w.variant);
    const [grant] = await grantsOf(w.ws);
    expect(await operationsOf(w.variant)).toHaveLength(1);
    expect(grant?.consumed_by_operation_id).toBe(operation?.id);
    expect(operation?.approval_grant_id).toBe(w.grant);
  });
});

const CALL = `SELECT * FROM app.ledger_admit_target($1, $2, $3, $4, 'publish', $5, NULL, now(), false, $6, 60, $7,
      $8, false, false, NULL, NULL, NULL, $9)`;
// The function is internal: the call runs as the superuser inside a ledger session, as the admission definer does.
async function call(w: { ws: string; variant: string }, part: number, grant: string | null) {
  const client = await adminPool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      "SELECT set_config('app.principal_kind', 'job', true), set_config('app.job_purpose', 'ledger', true), set_config('app.principal_id', $1, true)",
      [randomUUID()],
    );
    const facts = (
      await client.query(
        "SELECT channel_id, frozen_version_id FROM app.post_variants WHERE workspace_id = $1 AND id = $2",
        [w.ws, w.variant],
      )
    ).rows[0];
    const made = await client.query(CALL, [
      w.ws,
      w.variant,
      facts.channel_id,
      PROVIDER,
      part,
      U.editor,
      facts.frozen_version_id,
      `marker-${randomUUID()}`,
      grant,
    ]);
    const count = (
      await client.query("SELECT count(*)::int AS n FROM app.operations WHERE variant_id = $1", [w.variant])
    ).rows[0].n;
    return { error: undefined, made: made.rows, count: count as number };
  } catch (error) {
    return { error: error as { code?: string }, made: [], count: 0 };
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
}

describe("ledger_admit_target", () => {
  it("refuses a covered operation without a live grant and carries the grant on part 0 only", async () => {
    const w = await due({ covered: true, grant: "current" });
    const refused = await call(w, 0, null);
    expect([refused.error?.code, refused.count]).toEqual(["SH409", 0]);
    const carried = await call(w, 0, w.grant ?? null);
    expect([carried.error, carried.made.length]).toEqual([undefined, 1]);
    const later = await call(w, 1, w.grant ?? null);
    expect([later.error?.code, later.count]).toEqual(["22023", 0]);
  });
});

describe("decisions", () => {
  it("approval_decisions rows cannot be updated or deleted by any runtime role", async () => {
    const w = await world();
    await rows(
      `INSERT INTO app.approval_decisions (workspace_id, request_id, step_no, decider_kind, decider_id, decision, cycle)
       VALUES ($1, $2, 1, 'member', $3, 'approve', 0)`,
      [w.ws, w.request, U.approver],
    );
    const attempts = [
      ["app", seat(U.owner, w.ws), "UPDATE app.approval_decisions SET comment = 'edited'"],
      ["app", seat(U.owner, w.ws), "DELETE FROM app.approval_decisions"],
      ["worker", seat(U.owner, w.ws), "UPDATE app.approval_decisions SET comment = 'edited'"],
      ["worker", seat(U.owner, w.ws), "DELETE FROM app.approval_decisions"],
    ] as const;
    for (const [pool, ctx, sql] of attempts) {
      expect((await exec(ctx, sql, [], pool)).error?.code).toBe("42501");
    }
    expect(await decisionsOf(w.request)).toHaveLength(1);
  });

  it("two deciders deciding one step at once with min_approvals = 1: the request lock decides, one decision row wins, the other gets already_decided", async () => {
    const w = await world();
    const [first, second] = [
      await openTx(db.pool("app"), seat(U.approver, w.ws)),
      await openTx(db.pool("app"), seat(U.admin, w.ws)),
    ];
    const raced = await holdThenRace(rows, first, second, (client) =>
      client.query(DECIDE, decideParams(w.ws, w.request)),
    );
    expect([(raced.secondError as { code?: string } | undefined)?.code]).toEqual(["SH409"]);
    expect((raced.secondError as { message?: string } | undefined)?.message).toContain("already_decided");
    expect((await decisionsOf(w.request)).map((d) => d.decision)).toEqual(["approve"]);
    expect(await grantsOf(w.ws)).toHaveLength(1);
  });
});

describe("decisions racing an edit", () => {
  it("concurrent edit and decide: a decision on a version edited meanwhile returns stale_version and writes no decision", async () => {
    const w = await world();
    const newer = await admin((client) => plantVersion(client, w.ws, w.planted.post, 2, U.editor));
    const first = await adminPool.connect();
    await first.query("BEGIN");
    const second = await openTx(db.pool("app"), seat(U.approver, w.ws));
    let outcome: unknown;
    await holdThenRace(
      rows,
      first,
      second,
      async (client, n) => {
        if (n === 1) {
          await client.query("UPDATE app.post_variants SET frozen_version_id = $1 WHERE id = $2", [
            newer,
            w.planted.variants[0],
          ]);
          return;
        }
        outcome = (await client.query(DECIDE, decideParams(w.ws, w.request))).rows[0]?.outcome;
      },
      3_000,
    );
    expect(outcome).toBe("stale_version");
    expect(await decisionsOf(w.request)).toEqual([]);
    expect(await requestOf(w.request)).toEqual({ state: "open", cycle: 0 });
  });
});

describe("decisions racing admission", () => {
  it("decide locks request, variant, then grant in rank order and never deadlocks with admission", async () => {
    const failures: unknown[] = [];
    for (let round = 0; round < 6; round++) {
      const w = await admin(async (client) => {
        const ws = await freshWorkspace(client);
        const { policy, plan } = await plantPolicy(client, ws);
        const planted = await plantPost(client, ws, { dueInSeconds: -5 });
        const request = await plantRequest(client, ws, { planted, policy, plan });
        return { ws, request, variant: planted.variants[0] as string };
      });
      const settled = await Promise.all([
        decide(seat(U.approver, w.ws), w.ws, w.request),
        exec(
          LEDGER,
          "SELECT * FROM app.admit_due_targets(500, $1::jsonb)",
          [JSON.stringify(FACTS)],
          "worker",
        ),
      ]);
      failures.push(...settled.map((a) => a.error?.code).filter((code) => code !== undefined));
      const [operations, grants] = [
        await rows("SELECT id FROM app.operations WHERE variant_id = $1", [w.variant]),
        await grantsOf(w.ws),
      ];
      expect(operations.length).toBe(grants.filter((g) => g.consumed_at !== null).length);
    }
    expect(failures).toEqual([]);
  });
});

describe("decision outbox", () => {
  it("a decision commits its outbox row in the same transaction, and a rolled-back decision leaves none", async () => {
    const outbox = (ws: string) =>
      rows("SELECT type FROM app.outbox WHERE workspace_id = $1 AND type LIKE 'approval.%'", [ws]);
    const kept = await world();
    expect((await decide(seat(U.approver, kept.ws), kept.ws, kept.request)).error).toBeUndefined();
    expect((await outbox(kept.ws)).length).toBeGreaterThan(0);

    const dropped = await world();
    const client = await openTx(db.pool("app"), seat(U.approver, dropped.ws));
    try {
      await client.query(DECIDE, decideParams(dropped.ws, dropped.request));
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
    expect(await outbox(dropped.ws)).toEqual([]);
    expect(await decisionsOf(dropped.request)).toEqual([]);
  });
});

describe("the Owner override", () => {
  const OVERRIDE = "SELECT app.owner_override_publish($1, $2, $3, $4::jsonb, $5, $6)";
  const override = (ws: string, approval: string, reason: string, who = U.owner) =>
    exec(seat(who, ws), OVERRIDE, [ws, approval, reason, DECISION_FACTS, `req-${randomUUID()}`, IP]);

  it("needs the flag and a reason, writes an approve decision and a grant with the current fingerprint, and its audit metadata holds no member name", async () => {
    const w = await world({ override: false });
    const variant = w.planted.variants[0] as string;
    const reason = "client asked for it before the embargo ends";
    expect((await override(w.ws, w.request, reason)).error?.code).toBe("SH403");
    await rows("UPDATE app.approval_policies SET allow_owner_override = true WHERE workspace_id = $1", [
      w.ws,
    ]);
    expect((await override(w.ws, w.request, "   ")).error?.code).toBe("22023");
    expect((await override(w.ws, w.request, reason, U.admin)).error?.code).toBe("SH403");
    expect(await decisionsOf(w.request)).toEqual([]);

    const done = await override(w.ws, w.request, reason);
    expect(done.error).toBeUndefined();
    expect(await decisionsOf(w.request)).toEqual([
      { decision: "approve", decider_id: U.owner, comment: reason, cycle: 0 },
    ]);
    const [grant] = await grantsOf(w.ws);
    expect([grant?.variant_id, grant?.fingerprint, grant?.revoked_at]).toEqual([
      variant,
      await admin((client) => fingerprintOf(client, w.ws, variant)),
      null,
    ]);
    const audit = await rows(
      "SELECT metadata FROM app.audit_logs WHERE workspace_id = $1 AND action = 'approval.owner_override_used'",
      [w.ws],
    );
    expect(audit).toHaveLength(1);
    const text = JSON.stringify(audit[0]?.metadata);
    expect([text.includes(reason), text.includes(U.owner), text.includes("m06a-")]).toEqual([
      true,
      true,
      false,
    ]);
  });
});

describe("the request view of an override", () => {
  const OVERRIDE = "SELECT app.owner_override_publish($1, $2, $3, $4::jsonb, $5, $6)";
  const override = (ws: string, approval: string, reason: string) =>
    exec(seat(U.owner, ws), OVERRIDE, [ws, approval, reason, DECISION_FACTS, `req-${randomUUID()}`, IP]);

  it("marks the override decision and not an ordinary approval", async () => {
    const VIEW = "SELECT app.approval_request_view($1, $2) AS view";
    const decisionsSeen = async (ws: string, request: string) => {
      const seen = await exec(seat(U.admin, ws), VIEW, [ws, request]);
      expect(seen.error).toBeUndefined();
      const view = seen.rows[0]?.view as { decisions: { decision: string; override: boolean }[] } | undefined;
      return (view?.decisions ?? []).map((d) => [d.decision, d.override]);
    };
    const forced = await world({ override: true });
    expect((await override(forced.ws, forced.request, "the embargo ended")).error).toBeUndefined();
    const ordinary = await world();
    await rows(
      `INSERT INTO app.approval_decisions (workspace_id, request_id, step_no, decider_kind, decider_id, decision, cycle)
       VALUES ($1, $2, 1, 'member', $3, 'approve', 0)`,
      [ordinary.ws, ordinary.request, U.approver],
    );
    expect([
      await decisionsSeen(forced.ws, forced.request),
      await decisionsSeen(ordinary.ws, ordinary.request),
    ]).toEqual([[["approve", true]], [["approve", false]]]);
  });
});

// A single-step request approved by the approver `ago` minutes back, with its grant live or already consumed.
async function approved(ago: number, consumed: boolean) {
  const w = await world();
  await rows("UPDATE app.approval_requests SET state = 'approved' WHERE id = $1", [w.request]);
  await rows(
    `INSERT INTO app.approval_decisions (workspace_id, request_id, step_no, decider_kind, decider_id, decision, cycle, created_at)
       VALUES ($1, $2, 1, 'member', $3, 'approve', 0, now() - make_interval(mins => $4))`,
    [w.ws, w.request, U.approver, ago],
  );
  await admin(async (client) => {
    const grant = await plantGrant(client, w.ws, {
      request: w.request,
      variant: w.planted.variants[0] as string,
    });
    if (consumed)
      await client.query("UPDATE app.approval_grants SET consumed_at = now() WHERE id = $1", [grant]);
  });
  return w;
}

describe("undo_approval_decision()", () => {
  it.each([
    {
      title: "the decider inside 10 minutes",
      who: U.approver,
      ago: 2,
      consumed: false,
      code: undefined,
      reason: "",
    },
    { title: "another member", who: U.admin, ago: 2, consumed: false, code: "SH403", reason: "not_decider" },
    {
      title: "the decider after 10 minutes",
      who: U.approver,
      ago: 11,
      consumed: false,
      code: "SH409",
      reason: "undo_window_closed",
    },
    {
      title: "the decider after admission consumed the grant",
      who: U.approver,
      ago: 2,
      consumed: true,
      code: "SH409",
      reason: "grant_consumed",
    },
  ])(
    "works for the decider within 10 minutes and before admission consumed the grant, and is refused otherwise: $title",
    async ({ who, ago, consumed, code, reason }) => {
      const w = await approved(ago, consumed);
      const answer = await undo(seat(who, w.ws), w.ws, w.request);
      expect([answer.error?.code, answer.error?.message ?? ""]).toEqual([
        code,
        expect.stringContaining(reason),
      ]);
      const [grant] = await grantsOf(w.ws);
      if (code === undefined) {
        expect((await decisionsOf(w.request)).map((d) => d.decision)).toEqual(["approve", "undone"]);
        expect([grant?.revoke_reason, await requestOf(w.request)]).toEqual([
          "decision_undone",
          { state: "open", cycle: 1 },
        ]);
      } else {
        expect(await decisionsOf(w.request)).toHaveLength(1);
        expect(grant?.revoked_at).toBeNull();
      }
    },
  );
});

describe("two concurrent submits of one post", () => {
  it("the second answers SH409 request_already_open", async () => {
    const [ws, planted] = await admin(async (client) => {
      const home = await freshWorkspace(client);
      await plantPolicy(client, home);
      return [home, await plantPost(client, home, { state: "draft" })] as const;
    });
    const version = planted.version;
    const SCHEDULE =
      "SELECT * FROM app.post_schedule($1, $2, NULL, '2099-07-01 10:00', 'UTC', '2099-07-01T10:00:00Z', false, $3, NULL)";
    const first = await openTx(db.pool("app"), seat(U.editor, ws));
    const second = await openTx(db.pool("app"), seat(U.editor, ws));
    const raced = await holdThenRace(rows, first, second, (client) =>
      client.query(SCHEDULE, [ws, planted.post, version]),
    );
    expect([
      (raced.secondError as { code?: string } | undefined)?.code,
      (raced.secondError as { message?: string } | undefined)?.message,
    ]).toEqual(["SH409", expect.stringContaining("request_already_open")]);
    const open = await rows("SELECT id FROM app.approval_requests WHERE post_id = $1 AND state = 'open'", [
      planted.post,
    ]);
    expect(open).toHaveLength(1);
  });
});
