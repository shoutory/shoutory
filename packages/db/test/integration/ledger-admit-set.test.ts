import { randomUUID } from "node:crypto";
import type { Client } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import type { TenantCtx } from "../../src/context/with-tenant.js";
import {
  cloneTemplate,
  readTestEnv,
  type TestDatabase,
  withAdminClient,
} from "../../src/testing/template.js";
import { plantAgent } from "../support/agent-seed.js";
import {
  freshWorkspace,
  makeAgentPost,
  markAsked,
  markNeedsApproval,
  plantChannel,
  plantGrant,
  plantOperation,
  plantPolicy,
  plantPost,
  plantRequest,
} from "../support/approval-seed.js";
import { seedMembers, U, WA } from "../support/members-seed.js";
import { openTx, waitsForLock } from "../support/race.js";

const env = readTestEnv();

let db: TestDatabase;
const admin = <T>(run: (client: Client) => Promise<T>) => withAdminClient(env, db.name, run);
const rows = (sql: string, params: unknown[] = []) =>
  admin(async (client) => (await client.query(sql, params)).rows);
beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
  await admin((client) => seedMembers(client));
});
afterAll(() => db.drop());

const LEDGER: TenantCtx = { principalKind: "job", principalId: randomUUID(), jobPurpose: "ledger" };
const ADMIT = "SELECT * FROM app.admit_due_targets($1, $2::jsonb)";

interface Prov {
  provider: string;
  channel: string;
  map: string;
}
async function addChannel(provider: string, state: string): Promise<string> {
  const [made] = await rows(
    `INSERT INTO app.channels (workspace_id, provider_id, account_kind, provider_account_id, display_name, connection_state)
     VALUES ($1, $2, 'profile', $3, $3, $4) RETURNING id`,
    [WA, provider, randomUUID(), state],
  );
  return made?.id as string;
}
async function newProvider(prefix = "admit-set"): Promise<Prov> {
  const provider = `${prefix}-${randomUUID().slice(0, 8)}`;
  const map = JSON.stringify({
    [provider]: { margin_seconds: 300, lease_seconds: { publish: 60, edit: 60, delete: 60 } },
  });
  return { provider, channel: await addChannel(provider, "connected"), map };
}

interface Due {
  count?: number;
  channel?: string;
  /** Seconds past the due time; 3 hours is past the lateness window. */
  dueAgo?: number;
  publishNow?: boolean;
  ws?: string;
  author?: string;
}
// One statement plants `count` scheduled targets, each on a post of its own; the ids come back earliest due first.
async function plantDue(p: Prov, o: Due = {}): Promise<string[]> {
  const made = await rows(
    `WITH ids AS (SELECT uuidv7() AS pid, uuidv7() AS vid, g FROM generate_series(1, $1::int) AS g),
       ps AS (INSERT INTO app.posts (id, workspace_id, author_kind, author_id, status)
         SELECT pid, $2, 'user', $3, 'scheduled' FROM ids),
       vs AS (INSERT INTO app.post_variants (id, workspace_id, post_id, channel_id, schedule_state, due_at, publish_now)
         SELECT vid, $2, pid, $4, 'scheduled', now() - make_interval(secs => $5::float8 + g / 100.0), $6 FROM ids)
     SELECT vid FROM ids ORDER BY g DESC`,
    [
      o.count ?? 1,
      o.ws ?? WA,
      o.author ?? U.editor,
      o.channel ?? p.channel,
      o.dueAgo ?? 30,
      o.publishNow ?? false,
    ],
  );
  return made.map((row) => row.vid as string);
}

// The calling backend's own cache of subtransaction ids: a target the loop admits in a subtransaction that wrote keeps
// one id there until the transaction ends, and the cache holds 64 before it overflows. The first stats read of a
// transaction fixes what it sees, so it is read right after the call.
const CACHE = `SELECT s.subxact_count::int AS count, s.subxact_overflowed AS overflowed
  FROM pg_stat_get_backend_idset() AS b (id), LATERAL pg_stat_get_backend_subxact(b.id) AS s
  WHERE pg_stat_get_backend_pid(b.id) = pg_backend_pid()`;
interface Cache {
  count: number;
  overflowed: boolean;
}
interface Answer {
  rows: Record<string, unknown>[];
  cache?: Cache | undefined;
  error?: { code?: string; constraint?: string; message?: string } | undefined;
}
const ranAsSet = (answer: Answer) => {
  expect(answer.cache?.overflowed).toBe(false);
  expect(answer.cache?.count).toBeLessThanOrEqual(1);
};
async function admit(p: Pick<Prov, "map">, limit = 500): Promise<Answer> {
  const client = await openTx(db.pool("worker"), LEDGER);
  try {
    const answer = (await client.query(ADMIT, [limit, p.map])).rows;
    const cache = (await client.query(CACHE)).rows[0] as Cache | undefined;
    await client.query("COMMIT");
    return { rows: answer, cache };
  } catch (error) {
    return { rows: [], error: error as Answer["error"] };
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
}
const operationsOf = (variant: string) =>
  rows("SELECT id, state, queue FROM app.operations WHERE variant_id = $1 ORDER BY created_at", [variant]);
const variantOf = async (variant: string) =>
  (
    await rows(
      "SELECT schedule_state, publish_now, admit_skip_until > clock_timestamp() AS skipped FROM app.post_variants WHERE id = $1",
      [variant],
    )
  )[0] as { schedule_state: string; publish_now: boolean; skipped: boolean | null };

describe("providers with different margins", () => {
  it("takes a target inside its own provider's margin and leaves one outside it, inside another's", async () => {
    const [near, far] = [await newProvider(), await newProvider()];
    const map = JSON.stringify({
      [near.provider]: { margin_seconds: 60, lease_seconds: { publish: 60 } },
      [far.provider]: { margin_seconds: 600, lease_seconds: { publish: 60 } },
    });
    // Due in 30 s is inside both margins; due in 300 s is inside the far provider's only.
    const [soon] = await plantDue(near, { dueAgo: -30 });
    await plantDue(near, { dueAgo: -300 });
    const [ahead] = await plantDue(far, { dueAgo: -300 });
    const answer = await admit({ map });
    expect(answer.error).toBeUndefined();
    expect(answer.rows.map((row) => row.variant_id).sort()).toEqual([soon, ahead].sort());
    expect((await admit({ map: "{}" })).rows).toEqual([]);
  });
});

describe("two workers on one due set", () => {
  it("take disjoint targets: one operation per target, the second returns none of the first's rows and nothing escapes", async () => {
    const p = await newProvider();
    const planted = await plantDue(p, { count: 100 });
    const first = await openTx(db.pool("worker"), LEDGER);
    const second = await openTx(db.pool("worker"), LEDGER);
    let mine: Record<string, unknown>[];
    let racing: Record<string, unknown>[];
    try {
      mine = (await first.query(ADMIT, [50, p.map])).rows;
      racing = (await second.query(ADMIT, [100, p.map])).rows;
      await first.query("COMMIT");
      await second.query("COMMIT");
    } finally {
      for (const client of [first, second]) {
        await client.query("ROLLBACK");
        client.release();
      }
    }
    const [taken, left] = [mine.map((row) => row.variant_id), racing.map((row) => row.variant_id)];
    expect([taken.length, left.length]).toEqual([50, 50]);
    expect(left.filter((id) => taken.includes(id))).toEqual([]);
    expect([...taken, ...left].sort()).toEqual([...planted].sort());
    const counts = await rows(
      "SELECT variant_id, count(*)::int AS n FROM app.operations WHERE provider_id = $1 GROUP BY variant_id",
      [p.provider],
    );
    expect(counts).toHaveLength(100);
    expect(counts.every((row) => row.n === 1)).toBe(true);
  }, 60_000);
});

// The move none-to-blocked_reconnect removed from the transition table is refused by the guard on insert, for the
// targets of a disconnected channel alone.
describe("a batch with one target the guard refuses", () => {
  it("admits the others, answers guard_refused for that one and leaves it scheduled and skipped for a while", async () => {
    const p = await newProvider();
    const down = await addChannel(p.provider, "needs_reconnect");
    const [bad] = await plantDue(p, { channel: down, dueAgo: 600 });
    const good = await plantDue(p, { count: 3 });
    const move = ["none", "blocked_reconnect", "S"];
    const saved = await rows(
      "SELECT * FROM app.ledger_transitions WHERE from_state = $1 AND to_state = $2 AND actor = $3",
      move,
    );
    await rows(
      "DELETE FROM app.ledger_transitions WHERE from_state = $1 AND to_state = $2 AND actor = $3",
      move,
    );
    let answer: Answer;
    try {
      answer = await admit(p);
    } finally {
      for (const row of saved) {
        await rows(
          "INSERT INTO app.ledger_transitions (row_no, from_state, to_state, actor, guard, bumps_fence) VALUES ($1, $2, $3, $4, $5, $6)",
          [row.row_no, row.from_state, row.to_state, row.actor, row.guard, row.bumps_fence],
        );
      }
    }
    expect(answer.error).toBeUndefined();
    expect(answer.cache?.count).toBeGreaterThan(1);
    expect(answer.rows.find((row) => row.variant_id === bad)).toMatchObject({
      state: "refused",
      reason: "guard_refused",
      operation_id: null,
    });
    expect(answer.rows.filter((row) => good.includes(row.variant_id as string))).toHaveLength(3);
    expect(answer.rows.filter((row) => row.state === "pending")).toHaveLength(3);
    expect(await operationsOf(bad as string)).toEqual([]);
    expect(await variantOf(bad as string)).toMatchObject({ schedule_state: "scheduled", skipped: true });
    for (const variant of good) {
      expect(await variantOf(variant)).toMatchObject({ schedule_state: "in_progress", publish_now: false });
      expect((await operationsOf(variant)).map((op) => op.state)).toEqual(["pending"]);
    }
  });
});

async function plantOpen(p: Prov, variant: string): Promise<void> {
  await admin(async (client) => {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query(
      `INSERT INTO app.operations (workspace_id, variant_id, channel_id, provider_id, queue, kind, state, effect,
         fencing_token, last_actor, due_at, lateness_deadline, idempotency_marker, requested_by)
       SELECT v.workspace_id, v.id, v.channel_id, $2, 'publish.' || $2, 'publish', 'pending', 'none', 1, 'S', now(),
         now() + interval '2 hours', $3, $4
       FROM app.post_variants AS v WHERE v.id = $1`,
      [variant, p.provider, `open-${randomUUID()}`, U.editor],
    );
    await client.query("COMMIT");
  });
}

describe("a target the index refuses", () => {
  it("is refused target_in_flight when an operation of it is open: skipped for a while, no second operation", async () => {
    const p = await newProvider();
    const [open, fresh] = await plantDue(p, { count: 2 });
    await plantOpen(p, open as string);
    const first = await admit(p);
    expect(first.error).toBeUndefined();
    ranAsSet(first);
    expect(first.rows.find((row) => row.variant_id === open)).toMatchObject({
      state: "refused",
      reason: "target_in_flight",
      operation_id: null,
    });
    expect(first.rows.find((row) => row.variant_id === fresh)).toMatchObject({ state: "pending" });
    expect(await operationsOf(open as string)).toHaveLength(1);
    expect(await variantOf(open as string)).toMatchObject({ schedule_state: "scheduled", skipped: true });
    expect((await admit(p)).rows).toEqual([]);
  });

  it("still raises when the idempotency marker is taken: only the target index is answered with a refusal", async () => {
    const p = await newProvider("marker-dup");
    const [variant] = await plantDue(p);
    const [holder] = await plantDue(await newProvider("marker-held"));
    await rows(`CREATE FUNCTION public.marker_probe() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN NEW.idempotency_marker := 'marker-probe-taken-1'; RETURN NEW; END $$`);
    await rows(
      `CREATE TRIGGER operations_0_marker_probe BEFORE INSERT ON app.operations FOR EACH ROW
         WHEN (NEW.provider_id LIKE 'marker-dup-%') EXECUTE FUNCTION public.marker_probe()`,
    );
    try {
      await admin(async (client) => {
        await client.query("BEGIN");
        await client.query("SET LOCAL session_replication_role = replica");
        await client.query(
          `INSERT INTO app.operations (workspace_id, variant_id, channel_id, provider_id, queue, kind, state, effect,
             fencing_token, last_actor, due_at, lateness_deadline, idempotency_marker, requested_by)
           SELECT v.workspace_id, v.id, v.channel_id, 'marker-held', 'publish.marker-held', 'publish', 'failed', 'none',
             1, 'S', now(), now() + interval '2 hours', 'marker-probe-taken-1', $2
           FROM app.post_variants AS v WHERE v.id = $1`,
          [holder, U.editor],
        );
        await client.query("COMMIT");
      });
      const answer = await admit(p);
      expect(answer.error).toMatchObject({ code: "23505", constraint: "operations_marker_key" });
      expect(await operationsOf(variant as string)).toEqual([]);
    } finally {
      await rows("DROP TRIGGER operations_0_marker_probe ON app.operations");
      await rows("DROP FUNCTION public.marker_probe()");
    }
  });
});

// A scheduled, due target of a workspace of its own, covered by a policy as `policy` says; the post origin is `ui`.
async function covered(policy: { active: boolean; origins: string[] | null }) {
  const provider = `admit-needs-${randomUUID().slice(0, 8)}`;
  const map = JSON.stringify({
    [provider]: { margin_seconds: 300, lease_seconds: { publish: 60, edit: 60, delete: 60 } },
  });
  const planted = await admin(async (client) => {
    const ws = await freshWorkspace(client);
    await plantPolicy(client, ws);
    await markNeedsApproval(client, ws, U.editor);
    await client.query(
      "UPDATE app.approval_policies SET active = $2, covered_origins = $3 WHERE workspace_id = $1",
      [ws, policy.active, policy.origins],
    );
    const channel = await plantChannel(client, ws, provider);
    const post = await plantPost(client, ws, { state: "scheduled", dueInSeconds: -5, channels: [channel] });
    return { ws, variant: post.variants[0] as string };
  });
  await plainAlongside(provider, map);
  return { ...planted, map };
}

// A plain due target of the same provider in another workspace: with two targets the cache reading tells the set path
// (one id at most) from the one-at-a-time path (one id each).
async function plainAlongside(provider: string, map: string): Promise<void> {
  await plantDue({ provider, channel: await addChannel(provider, "connected"), map });
}

describe("whether a target needs a grant", () => {
  it.each([
    ["an active policy with no origin list", { active: true, origins: null }, true],
    ["an active policy listing the origin of the post", { active: true, origins: ["csv", "ui"] }, true],
    ["an active policy listing other origins only", { active: true, origins: ["csv"] }, false],
    ["an inactive policy", { active: false, origins: null }, false],
  ] as [string, { active: boolean; origins: string[] | null }, boolean][])(
    "admission and the needs-grant function agree for %s",
    async (_what, policy, needs) => {
      const w = await covered(policy);
      const asked = (
        await rows("SELECT app.approval_needs_grant($1, $2, 'publish') AS needs", [w.ws, w.variant])
      )[0]?.needs;
      const answer = await admit(w);
      expect(answer.error).toBeUndefined();
      ranAsSet(answer);
      const made = await operationsOf(w.variant);
      expect([asked, made.map((op) => op.state), (await variantOf(w.variant)).schedule_state]).toEqual([
        needs,
        needs ? [] : ["pending"],
        needs ? "needs_approval" : "in_progress",
      ]);
    },
  );
});

describe("a policy that starts to cover a target while admission waits for its channel", () => {
  it("admits no operation without a grant: the target needs approval and no error escapes", async () => {
    const w = await covered({ active: false, origins: null });
    const [channel] = await rows("SELECT channel_id FROM app.post_variants WHERE id = $1", [w.variant]);
    const worker = await openTx(db.pool("worker"), LEDGER);
    try {
      const pid = (await worker.query("SELECT pg_backend_pid() AS pid")).rows[0].pid as number;
      const answer = await admin(async (holder) => {
        await holder.query("BEGIN");
        await holder.query("SELECT 1 FROM app.channels WHERE id = $1 FOR UPDATE", [channel?.channel_id]);
        const pending = worker.query(ADMIT, [500, w.map]).then(
          (done) => ({ rows: done.rows }),
          (error: unknown) => ({ rows: [], error }),
        );
        await waitsForLock(rows, pid, 5_000);
        await rows("UPDATE app.approval_policies SET active = true WHERE workspace_id = $1", [w.ws]);
        await holder.query("COMMIT");
        return pending;
      });
      expect((answer as { error?: unknown }).error).toBeUndefined();
      await worker.query("COMMIT");
    } finally {
      await worker.query("ROLLBACK");
      worker.release();
    }
    expect(await operationsOf(w.variant)).toEqual([]);
    expect((await variantOf(w.variant)).schedule_state).toBe("needs_approval");
  }, 30_000);
});

describe("a covered target that is also in flight", () => {
  it("is refused target_in_flight before any approval check: its stale grant is kept and its state unchanged", async () => {
    const provider = `admit-flight-${randomUUID().slice(0, 8)}`;
    const map = JSON.stringify({
      [provider]: { margin_seconds: 300, lease_seconds: { publish: 60, edit: 60, delete: 60 } },
    });
    const w = await admin(async (client) => {
      const ws = await freshWorkspace(client);
      const policy = await plantPolicy(client, ws);
      await markNeedsApproval(client, ws, U.editor);
      const channel = await plantChannel(client, ws, provider);
      const post = await plantPost(client, ws, { state: "scheduled", dueInSeconds: -5, channels: [channel] });
      const variant = post.variants[0] as string;
      const request = await plantRequest(client, ws, {
        planted: post,
        policy: policy.policy,
        plan: policy.plan,
        state: "approved",
      });
      const grant = await plantGrant(client, ws, {
        request,
        variant,
        fingerprint: "fingerprint-of-an-older-version",
      });
      await plantOperation(client, ws, { variant, channel, state: "pending" });
      return { ws, variant, grant };
    });
    await plainAlongside(provider, map);
    const answer = await admit({ map });
    expect(answer.error).toBeUndefined();
    ranAsSet(answer);
    expect(answer.rows.find((row) => row.variant_id === w.variant)).toMatchObject({
      state: "refused",
      reason: "target_in_flight",
    });
    expect(
      (await rows("SELECT revoked_at FROM app.approval_grants WHERE id = $1", [w.grant]))[0]?.revoked_at,
    ).toBeNull();
    expect(await variantOf(w.variant)).toMatchObject({ schedule_state: "scheduled", skipped: true });
    expect(await operationsOf(w.variant)).toHaveLength(1);
  });
});

// Posts of two workspaces that differ only in what the rule reads: one under an active policy, one with its policy off.
async function mixedBatch() {
  const provider = `admit-mixed-${randomUUID().slice(0, 8)}`;
  const map = JSON.stringify({ [provider]: { margin_seconds: 300, lease_seconds: { publish: 60 } } });
  const planted = await admin(async (client) => {
    const [home, other] = [await freshWorkspace(client), await freshWorkspace(client)];
    await plantPolicy(client, home);
    await markNeedsApproval(client, home, U.editor);
    const off = await plantPolicy(client, other);
    await client.query("UPDATE app.approval_policies SET active = false WHERE workspace_id = $1", [other]);
    const post = async (ws: string, author: string) =>
      plantPost(client, ws, {
        author,
        state: "scheduled",
        dueInSeconds: -5,
        channels: [await plantChannel(client, ws, provider)],
      });
    const agent = await plantAgent(client, {
      ws: home,
      createdBy: U.approver,
      policy: { mode: "supervised" },
    });
    const marked = await post(home, U.editor);
    const supervised = await post(home, U.approver);
    await makeAgentPost(client, supervised.post, agent.key);
    const asked = await post(home, U.approver);
    await markAsked(client, asked.post, U.approver);
    const free = [await post(home, U.owner), await post(home, U.owner)];
    const waiting = await post(other, U.owner);
    await plantRequest(client, other, { planted: waiting, ...off, kind: "budget" });
    const elsewhere = await post(other, U.editor);
    const variant = (made: { variants: string[] }) => made.variants[0] as string;
    return {
      held: [marked, supervised, asked, waiting].map(variant),
      go: [...free, elsewhere].map(variant),
    };
  });
  return { ...planted, map };
}

describe("a batch of posts that differ in what the rule reads", () => {
  it("gives each its own answer and asks once for those that agree", async () => {
    const batch = await mixedBatch();
    const p = { provider: "", channel: "", map: batch.map };
    // Home has four kinds of post and the other workspace no rule to ask; then each held post is checked for its own
    // grant, and after the insert the two that agree are asked once more.
    expect(await askedBy(p, "approval_coverage")).toEqual({ admitted: 7, calls: 4 + 4 + 1 });
    const answer = await admit(batch);
    expect(answer.error).toBeUndefined();
    ranAsSet(answer);
    const stateOf = (variant: string) => answer.rows.find((row) => row.variant_id === variant)?.state;
    expect(batch.held.map(stateOf)).toEqual(Array(4).fill("needs_approval"));
    expect(batch.go.map(stateOf)).toEqual(Array(3).fill("pending"));
  }, 60_000);
});

// Refuses the insert of one channel's operation, which undoes the set path's work: every target is then taken alone.
async function refusingInsertsOf<T>(channel: string, run: () => Promise<T>): Promise<T> {
  await rows(`CREATE FUNCTION public.insert_probe() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'insert_probe' USING ERRCODE = 'SH409'; END $$`);
  await rows(
    `CREATE TRIGGER operations_0_insert_probe BEFORE INSERT ON app.operations FOR EACH ROW
       WHEN (NEW.channel_id = '${channel}') EXECUTE FUNCTION public.insert_probe()`,
  );
  try {
    return await run();
  } finally {
    await rows("DROP TRIGGER operations_0_insert_probe ON app.operations");
    await rows("DROP FUNCTION public.insert_probe()");
  }
}

describe("a target sent back for approval", () => {
  it.each([
    { path: "with the set", alone: false, beside: { state: "pending", reason: null } },
    { path: "one target at a time", alone: true, beside: { state: "refused", reason: "guard_refused" } },
  ])("is named in the answer $path, with no operation, queue or wake time", async ({ alone, beside }) => {
    const w = await covered({ active: true, origins: null });
    const provider = Object.keys(JSON.parse(w.map))[0] as string;
    const channel = await addChannel(provider, "connected");
    const [plain] = await plantDue({ provider, channel, map: w.map });
    const answer = alone ? await refusingInsertsOf(channel, () => admit(w)) : await admit(w);
    expect(answer.error).toBeUndefined();
    expect(answer.rows.find((row) => row.variant_id === w.variant)).toEqual({
      operation_id: null,
      workspace_id: w.ws,
      queue: null,
      state: "needs_approval",
      variant_id: w.variant,
      reason: null,
      wake_at: null,
    });
    // The other target's answer tells which of the two paths ran.
    expect(answer.rows.find((row) => row.variant_id === plain)).toMatchObject(beside);
    expect((await variantOf(w.variant)).schedule_state).toBe("needs_approval");
    expect(await operationsOf(w.variant)).toEqual([]);
  });
});

// How often one admission asked a function, with the planner kept from the plan that reads by the batch's ids.
async function askedBy(p: Prov, name: string): Promise<{ admitted: number; calls: number }> {
  return admin(async (client) => {
    await client.query("BEGIN");
    await client.query("SET LOCAL track_functions = 'all'");
    await client.query("SET LOCAL enable_nestloop = off");
    await client.query(
      `SELECT set_config('app.principal_kind', 'job', true), set_config('app.principal_id', $1, true),
         set_config('app.job_purpose', 'ledger', true)`,
      [LEDGER.principalId],
    );
    await client.query("SET LOCAL ROLE shoutory_worker");
    const admitted = (await client.query(ADMIT, [500, p.map])).rows.length;
    await client.query("RESET ROLE");
    const [seen] = (
      await client.query("SELECT calls::int FROM pg_stat_xact_user_functions WHERE funcname = $1", [name])
    ).rows;
    await client.query("ROLLBACK");
    return { admitted, calls: (seen?.calls as number | undefined) ?? 0 };
  });
}

// The rows of the targets table one admission read, by whatever plan.
async function readBy(p: Prov, plans: string): Promise<{ admitted: number; read: number }> {
  const client = await openTx(db.pool("worker"), LEDGER);
  try {
    await client.query("SELECT set_config('plan_cache_mode', $1, true)", [plans]);
    // The backend's counter also holds what it read in earlier transactions and has not reported yet.
    const counted = async () =>
      (
        await client.query(
          `SELECT (seq_tup_read + idx_tup_fetch)::int AS read FROM pg_stat_xact_user_tables
           WHERE schemaname = 'app' AND relname = 'post_variants'`,
        )
      ).rows[0]?.read as number;
    const before = await counted();
    const admitted = (await client.query(ADMIT, [500, p.map])).rows.length;
    return { admitted, read: (await counted()) - before };
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
}

const CHANGING = "app.post_variants, app.posts, app.operations";
const ALL_READ = `${CHANGING}, app.workspaces, app.channels`;

// Targets the two follow-up scans look at: three whose thread is being sent, three waiting for a later part's removal.
async function plantStarted(p: Prov): Promise<void> {
  await admin(async (client) => {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query(
      `WITH ids AS (SELECT uuidv7() AS pid, uuidv7() AS vid, g, g > 3 AS removing FROM generate_series(1, 6) AS g),
         ps AS (INSERT INTO app.posts (id, workspace_id, author_kind, author_id, status)
           SELECT pid, $1, 'user', $2, 'published' FROM ids),
         vs AS (INSERT INTO app.post_variants (id, workspace_id, post_id, channel_id, schedule_state, presence)
           SELECT vid, $1, pid, $3, CASE WHEN removing THEN 'settled' ELSE 'in_progress' END,
             CASE WHEN removing THEN 'removal_pending' ELSE 'present' END FROM ids)
       INSERT INTO app.operations (workspace_id, variant_id, channel_id, provider_id, queue, kind, part_index, state,
           effect, fencing_token, last_actor, due_at, lateness_deadline, idempotency_marker, requested_by)
         SELECT $1, vid, $3, $4, 'publish.' || $4, CASE WHEN removing THEN 'delete' ELSE 'publish' END,
           CASE WHEN removing THEN 1 ELSE 0 END, 'published', 'confirmed', 1, 'S', now(), now() + interval '2 hours',
           'started-' || vid, $2 FROM ids`,
      [WA, U.editor, p.channel, p.provider],
    );
    await client.query("COMMIT");
  });
}

// What the planner knows when the call is made: `early` is analyzed while three targets exist, `late` with all of them.
describe("the targets one call reads, whatever the statistics say", () => {
  let shared: TestDatabase;
  beforeEach(async () => {
    shared = db;
    db = await cloneTemplate(env, inject("shoutoryTemplate"));
    await admin((client) => seedMembers(client));
    for (const table of ALL_READ.split(", "))
      await rows(`ALTER TABLE ${table} SET (autovacuum_enabled = false)`);
  });
  afterEach(async () => {
    await db.drop();
    db = shared;
  });

  it.each([
    { known: "of everything, fresh", early: "", late: ALL_READ },
    { known: "of nothing", early: "", late: "" },
    { known: "taken before the 5,000 came", early: CHANGING, late: "" },
    { known: "of the workspaces and channels only", early: "", late: "app.workspaces, app.channels" },
  ])(
    "are the due ones only, among 5,000 due later, with statistics $known",
    async ({ early, late }) => {
      const p = await newProvider();
      await plantDue(p, { count: 3 });
      await plantStarted(p);
      if (early) await rows(`ANALYZE ${early}`);
      await plantDue(p, { count: 5_000, dueAgo: -86_400 });
      if (late) await rows(`ANALYZE ${late}`);
      // A plan made for these values and one made for any values, as a worker that has run a while keeps; then the same
      // with every insert refused, which takes the targets one at a time.
      const bounded = async () => {
        for (const plans of ["force_custom_plan", "force_generic_plan"]) {
          const { admitted, read } = await readBy(p, plans);
          expect(admitted).toBe(3);
          expect(read).toBeLessThan(200);
        }
      };
      await bounded();
      await refusingInsertsOf(p.channel, bounded);
    },
    60_000,
  );
});

// A workspace of its own under an active policy that marks nobody, so the rule is asked and admits.
async function underPolicy(prefix: string): Promise<{ ws: string; p: Prov }> {
  const provider = `${prefix}-${randomUUID().slice(0, 8)}`;
  const map = JSON.stringify({ [provider]: { margin_seconds: 300, lease_seconds: { publish: 60 } } });
  const made = await admin(async (client) => {
    const ws = await freshWorkspace(client);
    await plantPolicy(client, ws);
    return { ws, channel: await plantChannel(client, ws, provider) };
  });
  return { ws: made.ws, p: { provider, map, channel: made.channel } };
}

describe("the cost of one call", () => {
  it("asks the rule of the due targets only, whatever plan is chosen", async () => {
    const { ws, p } = await underPolicy("admit-asks");
    // Were a target that is not due asked about, its author would be a second group.
    await plantDue(p, { ws, count: 2_000, dueAgo: -86_400, author: U.approver });
    await plantDue(p, { ws, count: 3 });
    await rows("ANALYZE app.post_variants, app.posts, app.operations");
    const { admitted, calls } = await askedBy(p, "approval_coverage");
    expect(admitted).toBe(3);
    // Once before the insert and once after it.
    expect(calls).toBe(2);
  }, 60_000);

  it("asks the rule once per question for 100 posts of one author, not once per post", async () => {
    const { ws, p } = await underPolicy("admit-groups");
    await plantDue(p, { ws, count: 100 });
    const { admitted, calls } = await askedBy(p, "approval_coverage");
    expect(admitted).toBe(100);
    expect(calls).toBe(2);
  }, 60_000);

  it("admits 100 targets with at most one subtransaction id cached and no overflow", async () => {
    const p = await newProvider();
    await plantDue(p, { count: 100 });
    const client = await openTx(db.pool("worker"), LEDGER);
    try {
      expect((await client.query(ADMIT, [100, p.map])).rows).toHaveLength(100);
      const [cache] = (await client.query(CACHE)).rows;
      expect(cache?.overflowed).toBe(false);
      expect(cache?.count).toBeLessThanOrEqual(1);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  }, 60_000);
});

describe("a late target with the publish-now mark", () => {
  it("is inserted missed, keeps the state the rollup gave its variant and has the mark reset", async () => {
    const p = await newProvider();
    const [late] = await plantDue(p, { dueAgo: 3 * 3600, publishNow: true });
    await plantDue(p);
    const answer = await admit(p);
    expect(answer.error).toBeUndefined();
    ranAsSet(answer);
    expect(answer.rows).toHaveLength(2);
    expect(answer.rows.find((row) => row.variant_id === late)).toMatchObject({
      state: "missed",
      reason: null,
    });
    expect(await variantOf(late as string)).toMatchObject({ schedule_state: "settled", publish_now: false });
  });

  it("is announced as missed, and the one beside it as admitted", async () => {
    const p = await newProvider();
    const [late] = await plantDue(p, { dueAgo: 3 * 3600 });
    const [onTime] = await plantDue(p);
    const answer = await admit(p);
    ranAsSet(answer);
    const types = async (variant: string | undefined) =>
      (
        await rows(
          `SELECT x.type FROM app.outbox x JOIN app.operations o ON x.payload->>'operation_id' = o.id::text
           WHERE o.variant_id = $1`,
          [variant],
        )
      ).map((row) => row.type);
    expect([await types(late), await types(onTime)]).toEqual([["operation.missed"], ["operation.admitted"]]);
  });
});
