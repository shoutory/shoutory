import { randomUUID } from "node:crypto";
import { OUTBOX_EVENT_TYPES, SUBSCRIBABLE_EVENTS } from "@shoutory/core/events/catalog";
import { withSystem } from "@shoutory/db/context/system";
import { createAppPool } from "@shoutory/db/pool";
import type { Manifest } from "@shoutory/provider-sdk/manifest";
import { createRegistry } from "@shoutory/provider-sdk/registry";
import { fixtureManifest } from "@shoutory/testkit/fixture-provider/manifest";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runDigests } from "../../src/jobs/digest.js";
import { type FeedJobDeps, fetchDueFeeds } from "../../src/jobs/rss-fetch.js";
import { createLogger } from "../../src/logging/logger.js";
import { createFsDriver } from "../../src/storage/fs-driver.js";
import {
  type Ask,
  addMember,
  ask,
  connectApp,
  createKey,
  ownerSession,
  signIn,
} from "../support/restore-api.js";
import { marksFault, workerPools } from "../support/restore-mocks.js";
import {
  eventually,
  reaction,
  restoreInstanceWorld,
  runLive,
  startsAndStaysShut,
  unique,
  type World,
} from "../support/restore-world.js";

vi.mock("@shoutory/provider-registry", async () =>
  (await import("../support/restore-mocks.js")).fixtureProviders(),
);
vi.mock("../../src/channels/provider-egress.js", () => ({ providerEgress: () => () => fetch }));
vi.mock("../../src/storage/fs-driver.js", async (original) => {
  const actual = await original<typeof import("../../src/storage/fs-driver.js")>();
  const { faultyStorage } = await import("../support/restore-mocks.js");
  return { createFsDriver: (root: string) => faultyStorage(actual.createFsDriver(root)) };
});
// The running worker ticks every half second, so a row sees what it would do within its own time.
vi.mock("../../src/jobs/ledger/tick.js", async (original) => {
  const actual = await original<typeof import("../../src/jobs/ledger/tick.js")>();
  return {
    ...actual,
    createLedgerTick: (options: Parameters<typeof actual.createLedgerTick>[0]) =>
      actual.createLedgerTick({ ...options, intervalMs: 500 }),
  };
});
vi.mock("@shoutory/db/pool", async (original) => {
  const actual = await original<typeof import("@shoutory/db/pool")>();
  const { workerPools: made } = await import("../support/restore-mocks.js");
  return {
    ...actual,
    createAppPool: (...args: Parameters<typeof actual.createAppPool>) => {
      const pool = actual.createAppPool(...args);
      // The worker's own pool is the one with a size of its own.
      if (args[3] === "shoutory-worker" && args[2] !== undefined) made.push(pool);
      return pool;
    },
  };
});

const ROW_MS = 90_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
type FeedFetch = FeedJobDeps["getFeed"];
let world: World;
beforeEach(async () => {
  marksFault.refused = 0;
  workerPools.length = 0;
  world = await restoreInstanceWorld();
});
afterEach(async () => {
  marksFault.now = undefined;
  await world.close();
});

/** The live instance has run, a backup is taken after `prepare`, the instance goes on, and the backup is put back. */
async function restoredCopy<T>(
  prepare: (workspace: string) => Promise<T>,
  after: { sends: number; before?: (made: T) => Promise<unknown> },
) {
  const workspace = await world.seed.workspace();
  await runLive(world);
  const made = await prepare(workspace);
  await world.backup();
  await after.before?.(made);
  await runLive(world, after.sends);
  await world.putBack();
  return { workspace, made };
}

const operations = (variant: string) =>
  world.rows(
    "SELECT state, reason_code, effect FROM app.operations WHERE variant_id = $1 ORDER BY part_index, created_at",
    [variant],
  );
// Read through the row as JSON, so a row that has no such column yet reads as not held.
const heldSince = async (variant: string) =>
  (
    await world.rows(
      "SELECT to_jsonb(v.*) ->> 'restore_held_at' AS held FROM app.post_variants v WHERE id = $1",
      [variant],
    )
  )[0]?.held ?? null;
const workspaceHeld = async (workspace: string) =>
  (
    await world.rows(
      "SELECT to_jsonb(w.*) ->> 'restore_hold_at' AS held FROM app.workspaces w WHERE id = $1",
      [workspace],
    )
  )[0]?.held ?? null;
const marks = async () => (await createFsDriver(world.dirs.ledger).list("marks/")).keys;

async function restored(): Promise<void> {
  const done = await world.restore();
  expect(done.exitCode, done.err.join("\n")).toBe(0);
}

const SEAL = "1, 'k1', '\\x00', '\\x00', '\\x00', '\\x00', '\\x00', '\\x00'";
const SECRET_COLUMNS =
  "secret_format_version, secret_key_id, secret_iv, secret_ciphertext, secret_auth_tag, secret_wrap_iv, secret_wrap_tag, secret_wrapped_dek";

async function plantMail(recipient: string, wait: string): Promise<void> {
  await world.rows(
    `INSERT INTO app.email_outbox (id, recipient, template, locale, vars, next_attempt_at)
     VALUES (uuidv7(), $1, 'existing_account_notice', 'en', '{}', now() + $2::interval)`,
    [recipient, wait],
  );
}

// Rows written and not sent when the backup was taken: a session, a mail, a webhook and a chat message.
async function plantUnsent(workspace: string): Promise<void> {
  await world.rows(
    `INSERT INTO auth.session (user_id, token, expires_at)
     SELECT user_id, $2, now() + interval '1 day' FROM app.workspace_members WHERE workspace_id = $1`,
    [workspace, unique()],
  );
  await plantMail("unsent@example.test", "1 hour");
  await world.rows(
    `WITH made AS (
       INSERT INTO app.webhook_endpoints (workspace_id, url, event_types, ${SECRET_COLUMNS})
       VALUES ($1, 'https://hook.example.test/in', ARRAY[$2::text], ${SEAL}) RETURNING id)
     INSERT INTO app.webhook_deliveries (workspace_id, endpoint_id, event_id, event_type, version, sequence, data, next_attempt_at)
     SELECT $1, id, uuidv7(), $2, 1, 1, '{}', now() + interval '1 hour' FROM made`,
    [workspace, SUBSCRIBABLE_EVENTS[0]],
  );
  await world.rows(
    `WITH made AS (
       INSERT INTO app.notification_targets (workspace_id, kind, name, event_groups, ${SECRET_COLUMNS})
       VALUES ($1, 'slack', 'team', '{post_failed}', ${SEAL}) RETURNING id)
     INSERT INTO app.notification_deliveries (workspace_id, target_id, kind, subject_id, level, next_attempt_at)
     SELECT $1, id, 'post_failed', uuidv7(), 'error', now() + interval '1 hour' FROM made`,
    [workspace],
  );
}

// What the three senders would take once their hour has come.
async function claimable(): Promise<{ mail: number; webhook: number; chat: number }> {
  for (const table of ["email_outbox", "webhook_deliveries", "notification_deliveries"]) {
    const state = table === "webhook_deliveries" ? "status" : "state";
    await world.rows(`UPDATE app.${table} SET next_attempt_at = now() WHERE ${state} = 'pending'`);
  }
  const pool = createAppPool(world.workerUrl(), () => undefined);
  const take = (sql: string) => withSystem(pool, "ledger", async (tx) => (await tx.query(sql)).rows.length);
  try {
    return {
      mail: await take("SELECT * FROM app.email_outbox_claim(50)"),
      webhook: await take("SELECT * FROM app.webhook_delivery_claim(now(), 50)"),
      chat: await take("SELECT * FROM app.notification_delivery_claim(50)"),
    };
  } finally {
    await pool.end();
  }
}

it(
  "a restored database sends nothing at start and says why; after `restore` the due and the unfinished post wait, sessions are ended and no mail, webhook or chat message goes out",
  async () => {
    const { made } = await restoredCopy(
      async (workspace) => {
        const unfinished = await world.seed.post(workspace, -1);
        await world.admit();
        const due = await world.seed.post(workspace, -1);
        await plantUnsent(workspace);
        return { unfinished, due };
      },
      { sends: 2 },
    );
    const copy = await startsAndStaysShut(world);
    await copy.stop();

    await restored();
    // Asked before anything runs again: the notices of the restore's own holds are sent like any other.
    expect(await claimable()).toEqual({ mail: 0, webhook: 0, chat: 0 });
    await world.publishPass();
    expect(world.sends()).toBe(2);
    expect(await operations(made.unfinished)).toEqual([
      { state: "needs_human", reason_code: "restored", effect: "possible" },
    ]);
    expect(await heldSince(made.due)).not.toBeNull();
    expect(await world.rows("SELECT id FROM auth.session")).toEqual([]);
    await world.rows("UPDATE app.email_outbox SET state = 'sent' WHERE state = 'pending'");
    // What is written after the restore is sent as ever.
    await plantMail("after@example.test", "0 seconds");
    expect(await claimable()).toEqual({ mail: 1, webhook: 0, chat: 0 });
  },
  ROW_MS,
);

it(
  "a post of a workspace whose deletion is asked waits after a restore: cancelling the deletion sends nothing",
  async () => {
    const { workspace, made } = await restoredCopy(
      async (workspace) => {
        const due = await world.seed.post(workspace, -1);
        await world.rows("UPDATE app.workspaces SET deletion_requested_at = now() WHERE id = $1", [
          workspace,
        ]);
        return due;
      },
      { sends: 0 },
    );
    await restored();
    expect(await workspaceHeld(workspace)).not.toBeNull();
    expect(await heldSince(made)).not.toBeNull();
    await world.rows("UPDATE app.workspaces SET deletion_requested_at = NULL WHERE id = $1", [workspace]);
    await world.publishPass();
    expect(world.sends()).toBe(0);
  },
  ROW_MS,
);

const duePost = async (workspace: string) => world.seed.post(workspace, -1);

// Starts a worker on the instance as it now is and expects it to send nothing, to say why and to stay waiting.
async function startsAndSendsNothing(): Promise<void> {
  await startsAndStaysShut(world);
}

async function olderThanTheStore(): Promise<void> {
  await restoredCopy(duePost, { sends: 1 });
  await startsAndSendsNothing();
}

async function markObjectMissing(): Promise<void> {
  const workspace = await world.seed.workspace();
  await duePost(workspace);
  await runLive(world, 1);
  const ledger = createFsDriver(world.dirs.ledger);
  for (const key of await marks()) await ledger.delete(key);
  await duePost(workspace);
  await startsAndSendsNothing();
}

async function storeUnreadableThenReadable(): Promise<void> {
  const workspace = await world.seed.workspace();
  await runLive(world);
  await duePost(workspace);
  marksFault.now = "unreadable";
  const worker = world.start("worker");
  await reaction(world, worker, 0);
  expect(world.sends()).toBe(0);
  marksFault.now = undefined;
  await eventually(() => expect(world.sends()).toBe(1));
}

async function healthyStart(workers: number, ranBefore: boolean): Promise<void> {
  const workspace = await world.seed.workspace();
  if (ranBefore) await runLive(world);
  await duePost(workspace);
  const started = Array.from({ length: workers }, () => world.start("worker"));
  await Promise.all(started.map((worker) => worker.started));
  await eventually(() => expect(world.sends()).toBe(1));
  expect(started.map((worker) => worker.saysRestore())).toEqual(started.map(() => false));
  expect((await marks()).length).toBeGreaterThan(0);
}

async function restoreWithNothingToRestore(): Promise<void> {
  const workspace = await world.seed.workspace();
  await runLive(world);
  const due = await duePost(workspace);
  await restored();
  await world.publishPass();
  expect(world.sends()).toBe(0);
  expect(await heldSince(due)).not.toBeNull();
  await sendsAgainOnceConfirmed(workspace);
}

// What is made after the confirm goes out, so a worker that sends nothing at all does not pass.
async function sendsAgainOnceConfirmed(workspace: string): Promise<void> {
  const before = world.sends();
  const { api, cookie } = await ownerSession(world, workspace);
  expect((await ask(api, confirmRoute(workspace), { cookie, body: {} })).status).toBe(200);
  await duePost(workspace);
  await world.publishPass();
  expect(world.sends()).toBe(before + 1);
}

it.each([
  { name: "a backup older than the worker's last start sends nothing", run: olderThanTheStore },
  { name: "a missing mark object is read as an older copy", run: markObjectMissing },
  {
    name: "an unreadable store starts nothing, and the send goes once it answers",
    run: storeUnreadableThenReadable,
  },
  { name: "two workers on a healthy install raise no alarm and send once", run: () => healthyStart(2, true) },
  { name: "a first install sends, and leaves its mark in storage", run: () => healthyStart(1, false) },
  { name: "`restore` with no older copy holds what is due all the same", run: restoreWithNothingToRestore },
])("$name", ({ run }) => run(), ROW_MS);

// A worker is running on the live database when the earlier copy takes its place.
async function swappedUnderWorker() {
  const workspace = await world.seed.workspace();
  await runLive(world);
  const due = await duePost(workspace);
  await world.backup();
  const worker = world.start("worker");
  await worker.started;
  await eventually(() => expect(world.sends()).toBe(1));
  const pool = workerPools.at(-1);
  if (pool === undefined) throw new Error("the worker made no pool");
  // A dropped database first answers through the connections it ended; only a settled answer counts.
  const connection = () =>
    eventually(async () => {
      try {
        await pool.query("SELECT 1");
        return "served";
      } catch (error) {
        const { message } = error as Error;
        if (/terminat|does not exist|ECONNRESET/i.test(message)) throw error;
        return message;
      }
    });
  return { due, worker, connection };
}

it(
  "a worker running while the database is swapped for an earlier copy admits nothing",
  async () => {
    const { due, worker } = await swappedUnderWorker();
    await world.putBack();
    await reaction(world, worker, 1);
    expect(world.sends()).toBe(1);
    expect(await operations(due)).toEqual([]);
  },
  ROW_MS,
);

it(
  "new connections to a database swapped under a running worker are refused, and those to the same database are not",
  async () => {
    const { connection } = await swappedUnderWorker();
    // The connections are cut and the data is the same: the worker carries on.
    await world.rows(
      "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()",
    );
    expect(await connection()).toBe("served");
    await world.putBack();
    expect(await connection()).not.toBe("served");
  },
  ROW_MS,
);

const confirmRoute = (workspace: string) => `/api/v1/workspaces/${workspace}/restore-hold/confirm`;
const postOf = async (variant: string) =>
  String((await world.rows("SELECT post_id FROM app.post_variants WHERE id = $1", [variant]))[0]?.post_id);
const dueNow = (variant: string) =>
  world.rows("UPDATE app.post_variants SET due_at = now() - interval '1 second' WHERE id = $1", [variant]);

it(
  "a post due after the restore gets no mark and one due before it does; neither is sent before the workspace is confirmed, and then only the unmarked one",
  async () => {
    const workspace = await world.seed.workspace();
    await runLive(world);
    const later = await world.seed.post(workspace, 86_400);
    const earlier = await world.seed.post(workspace, -1);
    await world.backup();
    // The live instance: both go out, the later one because a person published it at once.
    await dueNow(later);
    await runLive(world, 2);
    await world.putBack();
    await restored();
    await world.publishPass();
    expect(world.sends()).toBe(2);
    // A day passes.
    await dueNow(later);
    await world.publishPass();
    expect(world.sends()).toBe(2);
    expect(await heldSince(later)).toBeNull();
    expect(await heldSince(earlier)).not.toBeNull();
    expect(await workspaceHeld(workspace)).not.toBeNull();
    const { api, cookie } = await ownerSession(world, workspace);
    expect((await ask(api, confirmRoute(workspace), { cookie, body: {} })).status).toBe(200);
    await world.publishPass();
    expect(world.sends()).toBe(3);
    expect(await heldSince(earlier)).not.toBeNull();
  },
  ROW_MS,
);

// One variant in each state a copy can hold, all of them due before the restore.
const STATES = {
  scheduled: "schedule_state = 'scheduled'",
  "waiting for approval": "schedule_state = 'needs_approval'",
  published: "schedule_state = 'settled', published_at = now(), external_id = 'x1'",
  removed:
    "schedule_state = 'settled', published_at = now(), external_id = 'x2', presence = 'removed_at_provider'",
  failed: "schedule_state = 'settled'",
  missed: "schedule_state = 'settled', due_at = now() - interval '30 days'",
  "a draft": "schedule_state = 'draft'",
  discarded: "schedule_state = 'draft'",
} as const;

/** The request the post of this variant waits on: one approval of the Owner, asked as the product stores it. */
async function askedForApproval(workspace: string, variant: string): Promise<string> {
  await world.rows(
    `UPDATE app.posts p SET current_version_id = v.frozen_version_id, approval_asked_by = p.author_id,
       status = 'in_review' FROM app.post_variants v WHERE v.id = $1 AND p.id = v.post_id`,
    [variant],
  );
  const [made] = await world.rows(
    `WITH policy AS (INSERT INTO app.approval_policies (workspace_id) VALUES ($1) RETURNING id),
       step AS (INSERT INTO app.approval_policy_steps (workspace_id, policy_id, step_no, kind, role_key,
         min_approvals) SELECT $1, id, 1, 'role', 'owner', 1 FROM policy)
     INSERT INTO app.approval_requests (workspace_id, post_id, version_id, kind, policy_id, policy_version,
       step_plan, state, cycle, variant_fingerprints, requested_by)
     SELECT v.workspace_id, v.post_id, v.frozen_version_id, 'publish', policy.id, 1,
         '[{"step_no": 1, "kind": "role", "role_key": "owner", "min_approvals": 1}]'::jsonb, 'open', 0,
         jsonb_build_object(v.id, app.approval_fingerprint_for($1, v.id, 'publish', NULL)), p.author_id
       FROM policy, app.post_variants v JOIN app.posts p ON p.id = v.post_id WHERE v.id = $2
     RETURNING id`,
    [workspace, variant],
  );
  return String(made?.id);
}

it(
  "only what would still be sent is marked, and a post that waited for approval is not sent once approved",
  async () => {
    const workspace = await world.seed.workspace();
    await runLive(world);
    const variants: Record<string, string> = {};
    for (const [state, set] of Object.entries(STATES)) {
      variants[state] = await world.seed.post(workspace, -1);
      await world.rows(`UPDATE app.post_variants SET ${set} WHERE id = $1`, [variants[state]]);
    }
    await world.rows("UPDATE app.posts SET deleted_at = now() WHERE id = $1", [
      await postOf(String(variants.discarded)),
    ]);
    const request = await askedForApproval(workspace, String(variants["waiting for approval"]));
    await restored();
    const marked: Record<string, boolean> = {};
    for (const [state, variant] of Object.entries(variants))
      marked[state] = (await heldSince(variant)) !== null;
    expect(marked).toEqual({
      ...Object.fromEntries(Object.keys(STATES).map((state) => [state, false])),
      scheduled: true,
      "waiting for approval": true,
    });
    const { api, cookie } = await ownerSession(world, workspace);
    expect((await ask(api, confirmRoute(workspace), { cookie, body: {} })).status).toBe(200);
    const decided = await ask(api, `/api/v1/workspaces/${workspace}/approval-requests/${request}/decide`, {
      cookie,
      body: { decision: "approve" },
    });
    expect(decided.status, JSON.stringify(decided.body)).toBe(200);
    expect(
      await world.rows("SELECT schedule_state FROM app.post_variants WHERE id = $1", [
        variants["waiting for approval"],
      ]),
    ).toEqual([{ schedule_state: "scheduled" }]);
    await world.seed.post(workspace, -1);
    await world.publishPass();
    // The one made after the restore, and none of the older ones.
    expect(world.sends()).toBe(1);
  },
  ROW_MS,
);

const THREAD = [
  { kind: "thread_reply", text: "the second part" },
  { kind: "first_comment", text: "the first comment" },
] as const;

it(
  'a thread with a part published in the copy sends no later part or first comment, nor after "it went out" on the second part alone',
  async () => {
    const workspace = await world.seed.workspace();
    await runLive(world);
    const thread = await world.seed.post(workspace, -1, THREAD);
    await world.publishOne();
    // The copy holds the second part as admitted and unsent: something for a member to answer.
    await world.admit();
    expect(world.sends()).toBe(1);
    await world.backup();
    await runLive(world, 3);
    await world.putBack();
    await restored();
    await world.publishPass();
    expect(world.sends()).toBe(3);
    expect(await heldSince(thread)).not.toBeNull();
    const { api, cookie } = await ownerSession(world, workspace);
    expect((await ask(api, confirmRoute(workspace), { cookie, body: {} })).status).toBe(200);
    const [second] = await world.rows(
      "SELECT id FROM app.operations WHERE variant_id = $1 AND part_index = 1",
      [thread],
    );
    const answered = await ask(
      api,
      `/api/v1/workspaces/${workspace}/operations/${second?.id}/resolutions/confirmed`,
      { cookie, body: { kind: "attest_published" } },
    );
    expect(answered.status).toBe(200);
    await world.publishPass();
    expect(world.sends()).toBe(3);
    expect(await heldSince(thread)).not.toBeNull();
  },
  ROW_MS,
);

it(
  '"it went out" on a held thread with nothing sent marks every part published and calls nothing',
  async () => {
    const workspace = await world.seed.workspace();
    await runLive(world);
    const thread = await world.seed.post(workspace, -1, THREAD);
    await world.backup();
    await runLive(world, 3);
    await world.putBack();
    await restored();
    const { api, cookie } = await ownerSession(world, workspace);
    expect((await ask(api, confirmRoute(workspace), { cookie, body: {} })).status).toBe(200);
    // The route's name is this test's own: the task page names none.
    const path = `/api/v1/workspaces/${workspace}/posts/${await postOf(thread)}/restore-hold/went-out`;
    expect((await ask(api, path, { cookie, body: { variant_id: thread } })).status).toBe(200);
    await world.publishPass();
    expect(world.sends()).toBe(3);
    expect(await operations(thread)).toHaveLength(3);
    expect((await operations(thread)).map((operation) => operation.state)).toEqual(
      Array(3).fill("published"),
    );
    expect(await heldSince(thread)).toBeNull();
  },
  ROW_MS,
);

// A copy that holds one admitted, unsent post, restored, with the Owner signed in.
async function unfinishedAfterRestore(before?: (workspace: string) => Promise<unknown>) {
  const { workspace, made } = await restoredCopy(
    async (space) => {
      const variant = await world.seed.post(space, -1);
      await world.admit();
      await before?.(space);
      return variant;
    },
    { sends: 1 },
  );
  await restored();
  const { api, cookie } = await ownerSession(world, workspace);
  const [operation] = await world.rows("SELECT id FROM app.operations WHERE variant_id = $1", [made]);
  const base = `/api/v1/workspaces/${workspace}/operations/${operation?.id}/resolutions`;
  const resolve = (body: { kind: string } & Record<string, unknown>) => {
    const path = ["attest_published", "attest_not_executed", "supersede", "confirm_removed"].includes(
      body.kind,
    )
      ? `${base}/confirmed`
      : base;
    return ask(api, path, { cookie, body });
  };
  const confirm = () => ask(api, confirmRoute(workspace), { cookie, body: {} });
  return { variant: made, resolve, confirm };
}

it(
  "only a confirm that lifts the hold is written in the audit log; a confirm after it answers the same",
  async () => {
    const { variant, confirm } = await unfinishedAfterRestore();
    const [post] = await world.rows("SELECT workspace_id AS id FROM app.post_variants WHERE id = $1", [
      variant,
    ]);
    const statuses = [(await confirm()).status, (await confirm()).status];
    const written = await world.rows(
      "SELECT id FROM app.audit_logs WHERE workspace_id = $1 AND action = 'restore.confirmed'",
      [post?.id],
    );
    expect([statuses, written.length]).toEqual([[200, 200], 1]);
  },
  ROW_MS,
);

const WORD = "I looked at the channel and it is not there";

it.each([
  {
    name: '"publish late" is refused after a restore; posting again needs the duplicate word',
    refused: [{ kind: "publish_late" }, { kind: "supersede" }],
    accepted: { kind: "supersede", ack_text: "It may appear twice" },
    sends: 2,
  },
  {
    name: "with the word that nothing was sent, a restored post can be dropped",
    refused: [{ kind: "publish_late" }, { kind: "drop" }],
    accepted: { kind: "drop", ack_text: WORD },
    sends: 1,
  },
  {
    name: "with the word that nothing was sent, a restored post takes a new time",
    refused: [{ kind: "reschedule", local_due: "2099-01-05T09:00" }],
    accepted: { kind: "reschedule", ack_text: WORD, local_due: "2099-01-05T09:00" },
    sends: 1,
  },
])(
  "$name",
  async ({ refused, accepted, sends }) => {
    const restoredPost = await unfinishedAfterRestore();
    for (const body of refused) expect((await restoredPost.resolve(body)).status).toBeGreaterThanOrEqual(400);
    expect((await restoredPost.resolve(accepted)).status).toBe(200);
    expect((await restoredPost.confirm()).status).toBe(200);
    await world.publishPass();
    expect(world.sends()).toBe(sends);
  },
  ROW_MS,
);

it(
  "a new time for a restored post asks for approval again",
  async () => {
    const requireApproval = async (workspace: string) => {
      await world.rows(
        `WITH made AS (INSERT INTO app.approval_policies (workspace_id) VALUES ($1) RETURNING id)
         INSERT INTO app.approval_policy_steps (workspace_id, policy_id, step_no, kind, role_key, min_approvals)
         SELECT $1, id, 1, 'role', 'owner', 1 FROM made`,
        [workspace],
      );
      await world.rows("UPDATE app.posts SET approval_asked_by = author_id WHERE workspace_id = $1", [
        workspace,
      ]);
    };
    const restoredPost = await unfinishedAfterRestore(requireApproval);
    const answer = await restoredPost.resolve({
      kind: "reschedule",
      ack_text: WORD,
      local_due: "2099-01-05T09:00",
      confirm_approval_reset: true,
    });
    expect(answer.status).toBe(200);
    expect(JSON.stringify(answer.body)).toContain('"awaiting_approval":true');
  },
  ROW_MS,
);

it(
  "a first mark that cannot be stored does not make the next start an older copy; a mark missing after a stored one does",
  async () => {
    const workspace = await world.seed.workspace();
    marksFault.now = "put_fails";
    const first = world.start("worker");
    await eventually(() => expect(marksFault.refused).toBeGreaterThan(0));
    await first.stop();

    const before = world.sends();
    const second = world.start("worker");
    await second.started;
    await duePost(workspace);
    await eventually(() => expect(world.sends()).toBeGreaterThan(before));
    expect(second.saysRestore()).toBe(false);
    await second.stop();

    const ledger = createFsDriver(world.dirs.ledger);
    for (const key of await marks()) await ledger.delete(key);
    await duePost(workspace);
    await startsAndSendsNothing();
  },
  ROW_MS,
);

// What no notification handler reads: these rows are work the restored instance still owes.
const KEPT_TYPES = [
  "erasure.ledger_written",
  "export.requested",
  "media.uploaded",
  "import.commit",
  "auth.sessions_revoke",
];
const unrelayed = async (types: readonly string[]) =>
  (
    await world.rows(
      "SELECT type FROM app.outbox WHERE type = ANY($1) AND dispatched_at IS NULL AND dead_at IS NULL ORDER BY type",
      [types],
    )
  ).map((row) => row.type);

async function dailyDigest(workspace: string): Promise<void> {
  await world.rows(
    `INSERT INTO app.notification_preferences (workspace_id, member_id, event_type, channel, enabled,
       digest_frequency, digest_local_time, digest_tz)
     SELECT workspace_id, id, e.type, 'digest', true, e.frequency, e.at, e.tz FROM app.workspace_members,
       (VALUES ('post_failed', NULL, NULL::time, NULL), ('digest_schedule', 'daily', '08:00'::time, 'UTC'))
         AS e (type, frequency, at, tz)
     WHERE workspace_id = $1`,
    [workspace],
  );
}

async function digestsMadeAt(at: number): Promise<number> {
  const pool = createAppPool(world.workerUrl(), () => undefined);
  const logger = createLogger({ secrets: [], stream: { write: () => undefined } });
  try {
    return await runDigests({ pool, logger, now: () => new Date(at) });
  } finally {
    await pool.end();
  }
}

it(
  "`restore` drops the events that would notify and keeps the work still owed, and the digest period in progress is not mailed again",
  async () => {
    const workspace = await world.seed.workspace();
    await runLive(world);
    await dailyDigest(workspace);
    await world.rows("INSERT INTO app.outbox (workspace_id, type) SELECT $1, unnest($2::text[])", [
      workspace,
      [...OUTBOX_EVENT_TYPES, ...KEPT_TYPES],
    ]);
    await world.backup();
    await world.putBack();
    await restored();
    expect(await unrelayed(OUTBOX_EVENT_TYPES)).toEqual([]);
    expect(await unrelayed(KEPT_TYPES)).toEqual([...KEPT_TYPES].sort());
    const eight = new Date().setUTCHours(8, 0, 0, 0);
    const periodEnd = eight > Date.now() ? eight : eight + DAY_MS;
    expect(await digestsMadeAt(periodEnd + HOUR_MS)).toBe(0);
    expect(await digestsMadeAt(periodEnd + DAY_MS + HOUR_MS)).toBe(1);
  },
  ROW_MS,
);

it(
  "what `restore` writes about its own holds is still to be sent after it",
  async () => {
    const workspace = await world.seed.workspace();
    await runLive(world);
    await world.seed.post(workspace, -1);
    await world.admit();
    await world.backup();
    await world.putBack();
    await restored();
    expect(await unrelayed(["operation.needs_human"])).toEqual(["operation.needs_human"]);
  },
  ROW_MS,
);

// A held post in a confirmed workspace, its Owner signed in. `before` plants what the copy already held.
async function heldPost(
  options: { thread?: typeof THREAD; before?: (variant: string) => Promise<unknown> } = {},
) {
  const workspace = await world.seed.workspace();
  await runLive(world);
  const variant = await world.seed.post(workspace, -1, options.thread);
  await options.before?.(variant);
  await restored();
  const session = await ownerSession(world, workspace);
  const confirmed = await ask(session.api, confirmRoute(workspace), { cookie: session.cookie, body: {} });
  // The seed leaves the post without its current version and the time as a person typed it, which the post routes read.
  await world.rows(
    `UPDATE app.posts p SET current_version_id = v.frozen_version_id FROM app.post_variants v
     WHERE v.id = $1 AND p.id = v.post_id`,
    [variant],
  );
  await world.rows(
    "UPDATE app.post_variants SET local_due = due_at AT TIME ZONE 'UTC', due_tz = 'UTC' WHERE id = $1",
    [variant],
  );
  const [row] = await world.rows("SELECT post_id, channel_id FROM app.post_variants WHERE id = $1", [
    variant,
  ]);
  return {
    ...session,
    workspace,
    variant,
    confirmed: confirmed.status,
    post: String(row?.post_id),
    channel: String(row?.channel_id),
  };
}

async function seenDue(variant: string): Promise<string> {
  const [row] = await world.rows("SELECT due_at FROM app.post_variants WHERE id = $1", [variant]);
  return new Date(row?.due_at as Date).toISOString();
}

const outcomeOf = (answer: { status: number; body: unknown }) =>
  JSON.stringify(answer.body).includes("held_by_restore") ? "held_by_restore" : `answered ${answer.status}`;
const LATER = "2099-01-05T09:00";

// A connected app acting for the Owner: what an agent holds.
const agentToken = (api: Parameters<typeof connectApp>[0], cookie: string, workspace: string) =>
  connectApp(api, cookie, workspace, "offline_access posts:read posts:schedule");

it(
  "a held post is refused by the queue, a bulk move, a drag, a key and an agent; its own member's schedule with the confirm ends the hold",
  async () => {
    const held = await heldPost();
    const { api, cookie, workspace, variant } = held;
    const posts = `/api/v1/workspaces/${workspace}/posts`;
    const post = `${posts}/${held.post}`;
    const queue = await ask(api, `/api/v1/workspaces/${workspace}/queues`, {
      cookie,
      body: {
        name: "mondays",
        tz: "UTC",
        slots: [{ weekday: 1, local_time: "09:00" }],
        channel_ids: [held.channel],
      },
    });
    const { id: keyId, key } = await createKey(world, api, cookie, workspace);
    // Publishing at once takes a policy that names it: without one the refusal would not be the hold's.
    await world.rows(
      "UPDATE app.agent_policies SET allowed_kinds = '{schedule,publish_now}' WHERE api_key_id = $1",
      [keyId],
    );
    const agent = await agentToken(api, cookie, workspace);
    const queueId = (queue.body.data as { id?: string } | undefined)?.id;
    expect(queue.status, JSON.stringify(queue.body)).toBe(201);
    // Each move names the time its caller sees, read just before: a move that got through changes it.
    const attempts = {
      "bulk move": await ask(api, `/api/v1/workspaces/${workspace}/post-bulk/reschedule`, {
        cookie,
        body: { posts: [{ post_id: held.post, first_due_at: await seenDue(variant) }], shift_days: 1 },
      }),
      drag: await ask(api, `${post}/reschedule`, {
        cookie,
        body: { variant_id: variant, local_due: LATER, expected_due_at: await seenDue(variant) },
      }),
      queue: await ask(api, `${post}/queue`, { cookie, body: { queue_id: queueId } }),
      key: await ask(api, `${post}/schedule`, { key, body: { local_due: LATER } }),
      agent: await ask(api, `${post}/schedule`, { key: agent, body: { local_due: LATER } }),
      "publish now": await ask(api, `${post}/publish`, { key, body: {} }),
    };
    expect(Object.fromEntries(Object.entries(attempts).map(([who, got]) => [who, outcomeOf(got)]))).toEqual({
      queue: "held_by_restore",
      "bulk move": "held_by_restore",
      drag: "held_by_restore",
      key: "held_by_restore",
      agent: "held_by_restore",
      "publish now": "held_by_restore",
    });
    expect(held.confirmed).toBe(200);
    expect(await heldSince(variant)).not.toBeNull();
    const own = await ask(api, `${post}/schedule`, {
      cookie,
      body: { local_due: LATER, variant_ids: [variant], confirm_hold_release: true },
    });
    expect(own.status, JSON.stringify(own.body)).toBe(200);
    expect(await heldSince(variant)).toBeNull();
  },
  ROW_MS,
);

it(
  "a post both a restore and a client hold answers with the restore first and says the client holds it too",
  async () => {
    const held = await heldPost();
    const { api, cookie, workspace, variant } = held;
    const post = `/api/v1/workspaces/${workspace}/posts/${held.post}`;
    await world.rows("UPDATE app.post_variants SET held_at = now() WHERE id = $1", [variant]);
    const drag = await ask(api, `${post}/reschedule`, {
      cookie,
      body: { variant_id: variant, local_due: LATER, expected_due_at: await seenDue(variant) },
    });
    expect(outcomeOf(drag)).toBe("held_by_restore");
    const asked = await ask(api, `${post}/schedule`, { cookie, body: { local_due: LATER } });
    expect(asked.body).toMatchObject({
      error: { details: { reason: "held_by_restore", client_held: true } },
    });
    const shown = await ask(api, post, { cookie });
    expect(shown.body).toMatchObject({ data: { targets: [{ client_held: true }] } });
    const { key } = await createKey(world, api, cookie, workspace, ["posts:read"]);
    expect(JSON.stringify((await ask(api, post, { key })).body)).not.toContain("client_held");
    const unnamed = await ask(api, `${post}/schedule`, {
      cookie,
      body: { local_due: LATER, confirm_hold_release: true },
    });
    expect(outcomeOf(unnamed)).toBe("held_by_restore");
    const own = await ask(api, `${post}/schedule`, {
      cookie,
      body: { local_due: LATER, variant_ids: [variant], confirm_hold_release: true },
    });
    expect(own.status, JSON.stringify(own.body)).toBe(200);
    expect(
      await world.rows("SELECT held_at, restore_held_at FROM app.post_variants WHERE id = $1", [variant]),
    ).toEqual([{ held_at: null, restore_held_at: null }]);
  },
  ROW_MS,
);

// The same post on a second channel, as the copy holds it: due, and written in the same version.
async function secondTarget(variant: string): Promise<string> {
  const [first] = await world.rows(
    "SELECT workspace_id, post_id, frozen_version_id FROM app.post_variants WHERE id = $1",
    [variant],
  );
  const other = await world.seed.post(String(first?.workspace_id), -1);
  const [moved] = await world.rows("SELECT post_id, channel_id FROM app.post_variants WHERE id = $1", [
    other,
  ]);
  await world.admin(async (client) => {
    await client.query("SET session_replication_role = replica");
    await client.query("UPDATE app.post_variants SET post_id = $2, frozen_version_id = $3 WHERE id = $1", [
      other,
      first?.post_id,
      first?.frozen_version_id,
    ]);
    await client.query(
      `UPDATE app.post_versions SET snapshot = jsonb_set(snapshot, '{draft,variants}',
         (snapshot #> '{draft,variants}') || jsonb_set(snapshot #> '{draft,variants,0}', '{channel_id}', to_jsonb($2::text)))
       WHERE id = $1`,
      [first?.frozen_version_id, moved?.channel_id],
    );
    await client.query("DELETE FROM app.post_versions WHERE post_id = $1", [moved?.post_id]);
    await client.query("DELETE FROM app.posts WHERE id = $1", [moved?.post_id]);
  });
  return other;
}

it(
  "of two held channels the one a schedule names goes on and the other stays held",
  async () => {
    let other = "";
    const held = await heldPost({
      before: async (variant) => {
        other = await secondTarget(variant);
      },
    });
    const { api, cookie, variant } = held;
    const post = `/api/v1/workspaces/${held.workspace}/posts/${held.post}`;
    const unnamed = await ask(api, `${post}/schedule`, {
      cookie,
      body: { local_due: LATER, confirm_hold_release: true },
    });
    expect(outcomeOf(unnamed)).toBe("held_by_restore");
    const own = await ask(api, `${post}/schedule`, {
      cookie,
      body: { local_due: LATER, variant_ids: [variant], confirm_hold_release: true },
    });
    expect(own.status, JSON.stringify(own.body)).toBe(200);
    expect(await heldSince(variant)).toBeNull();
    expect(await heldSince(other)).not.toBeNull();
  },
  ROW_MS,
);

const dueIn = (variant: string, wait: string) =>
  world.rows("UPDATE app.post_variants SET due_at = now() + $2::interval WHERE id = $1", [variant, wait]);

const sentState = async (variant: string) => [
  await world.rows(
    "SELECT schedule_state, published_at, due_at, restore_held_at FROM app.post_variants WHERE id = $1",
    [variant],
  ),
  await operations(variant),
];

it(
  "a held channel beside a published one is scheduled from the version the person saw and sent once",
  async () => {
    let other = "";
    const held = await heldPost({
      before: async (variant) => {
        other = await secondTarget(variant);
        await dueIn(variant, "1 day");
        await world.publishPass();
        await dueIn(variant, "-1 second");
      },
    });
    const { api, cookie, variant } = held;
    const published = await sentState(other);
    const [post] = await world.rows("SELECT current_version_id AS id FROM app.posts WHERE id = $1", [
      held.post,
    ]);
    const schedule = (version: unknown) =>
      ask(api, `/api/v1/workspaces/${held.workspace}/posts/${held.post}/schedule`, {
        cookie,
        headers: { "if-match": `"${version}"` },
        body: { local_due: LATER, variant_ids: [variant], confirm_hold_release: true },
      });
    const stale = await schedule(held.post);
    expect(stale.status, JSON.stringify(stale.body)).toBe(412);
    expect(await heldSince(variant)).not.toBeNull();
    const own = await schedule(post?.id);
    expect(own.status, JSON.stringify(own.body)).toBe(200);
    const before = world.sends();
    await dueIn(variant, "-1 second");
    await world.publishPass();
    await world.publishPass();
    expect(world.sends()).toBe(before + 1);
    expect(await sentState(other)).toEqual(published);
  },
  ROW_MS,
);

it(
  "a key cannot take a held channel out of the draft, and its mark stays",
  async () => {
    const held = await heldPost();
    const { api, cookie, workspace, variant } = held;
    const post = `/api/v1/workspaces/${workspace}/posts/${held.post}`;
    const { key } = await createKey(world, api, cookie, workspace, ["posts:read", "drafts:create"]);
    const [version] = await world.rows("SELECT current_version_id AS id FROM app.posts WHERE id = $1", [
      held.post,
    ]);
    const dropped = await ask(api, post, {
      key,
      method: "PATCH",
      headers: { "if-match": `"${version?.id}"` },
      body: { draft: { variants: [] } },
    });
    expect(outcomeOf(dropped), JSON.stringify(dropped.body)).toBe("held_by_restore");
    expect(await heldSince(variant)).not.toBeNull();
  },
  ROW_MS,
);

// What a copy holds after a send of a part failed or was missed and the post was given a new time.
const olderSend = (variant: string, part: number, state: "failed" | "missed") =>
  world.admin(async (client) => {
    // Written past the ledger's guard: the row is the end of a history, not a move of the ledger.
    await client.query("SET session_replication_role = replica");
    await client.query(
      `INSERT INTO app.operations (workspace_id, variant_id, channel_id, provider_id, queue, kind, part_index, state,
         due_at, lateness_deadline, idempotency_marker, requested_by, last_actor, settled_at)
       SELECT v.workspace_id, v.id, v.channel_id, c.provider_id, 'publish.' || c.provider_id, 'publish', $2, $3,
         now() - interval '2 days', now() - interval '1 day', 'older-' || gen_random_uuid(), v.id, 'S',
         now() - interval '1 day'
       FROM app.post_variants v JOIN app.channels c ON c.id = v.channel_id WHERE v.id = $1`,
      [variant, part, state],
    );
  });

const published = (variant: string) =>
  world.rows(
    `SELECT o.part_index, p.part_index AS follows FROM app.operations o
     LEFT JOIN app.operations p ON p.id = o.depends_on_operation_id
     WHERE o.variant_id = $1 AND o.state = 'published' ORDER BY o.part_index`,
    [variant],
  );

it.each([
  { name: "a post alone with a missed send before", thread: undefined, state: "missed" as const, parts: 1 },
  { name: "a thread with a failed send before", thread: THREAD, state: "failed" as const, parts: 3 },
])(
  '"it went out" records $name as published once, and nothing is left to send',
  async ({ thread, state, parts }) => {
    const held = await heldPost({
      ...(thread === undefined ? {} : { thread }),
      before: (variant) => olderSend(variant, 0, state),
    });
    const { api, cookie, workspace, variant } = held;
    const post = `/api/v1/workspaces/${workspace}/posts/${held.post}`;
    const path = `${post}/restore-hold/went-out`;
    const answered = await ask(api, path, { cookie, body: { variant_id: variant } });
    expect(answered.status, JSON.stringify(answered.body)).toBe(200);
    await world.publishPass();
    expect(world.sends()).toBe(0);
    expect(await published(variant)).toEqual(
      Array.from({ length: parts }, (_, part) => ({
        part_index: part,
        follows: part === 0 ? null : part - 1,
      })),
    );
    const [seen] = await world.rows(
      "SELECT schedule_state, published_at IS NOT NULL AS out FROM app.post_variants WHERE id = $1",
      [variant],
    );
    expect(seen).toEqual({ schedule_state: "settled", out: true });
    const { key } = await createKey(world, api, cookie, workspace);
    const again = await ask(api, `${post}/schedule`, { key, body: { local_due: LATER } });
    expect(again.status, JSON.stringify(again.body)).toBeGreaterThanOrEqual(400);
  },
  ROW_MS,
);

const FEED = "https://a.example.test/rss";
const item = (n: number) =>
  `<item><title>Item ${n}</title><link>https://a.example.test/${n}</link><guid>g${n}</guid></item>`;

// A feed server as it behaves: "not modified" to a request that names the document it has.
function serving(items: number[], etag: string, notModifiedIfAsked = false): FeedFetch {
  const body = `<?xml version="1.0"?><rss version="2.0"><channel><title>T</title>${items.map(item).join("")}</channel></rss>`;
  return async (request) => {
    const named = request.headers?.["if-none-match"];
    const unchanged = named === etag || (notModifiedIfAsked && named !== undefined);
    return {
      url: FEED,
      status: unchanged ? 304 : 200,
      headers: { "content-type": "application/rss+xml", etag },
      body: new TextEncoder().encode(unchanged ? "" : body),
    };
  };
}

async function readFeeds(getFeed: FeedFetch): Promise<void> {
  await world.rows("UPDATE app.rss_feeds SET next_fetch_at = now(), claimed_until = NULL");
  const pool = createAppPool(world.workerUrl(), () => undefined);
  const logger = createLogger({ secrets: [], stream: { write: () => undefined } });
  try {
    await fetchDueFeeds({
      pool,
      logger,
      getFeed,
      now: () => new Date(),
      manifestDigests: { fixture: "digest" },
      providers: { fixture: { manifest: createRegistry([fixtureManifest]).manifests[0] as Manifest } },
    });
  } finally {
    await pool.end();
  }
}

async function followFeed(workspace: string): Promise<void> {
  const variant = await world.seed.post(workspace, 86_400);
  await world.rows(
    `WITH made AS (
       INSERT INTO app.rss_feeds (workspace_id, url, created_by)
       SELECT workspace_id, $3, user_id FROM app.workspace_members WHERE workspace_id = $1 RETURNING id)
     INSERT INTO app.rss_feed_channels (workspace_id, feed_id, channel_id)
     SELECT $1, made.id, v.channel_id FROM made, app.post_variants v WHERE v.id = $2`,
    [workspace, variant, FEED],
  );
}

const fromFeed = async () => (await world.rows("SELECT id FROM app.posts WHERE origin = 'rss'")).length;

it(
  'a feed item published after the backup is not posted again after `restore`, also when the first answer is "not modified"',
  async () => {
    const workspace = await world.seed.workspace();
    await runLive(world);
    await followFeed(workspace);
    await readFeeds(serving([1], "v1"));
    await world.backup();
    await readFeeds(serving([1, 2], "v2"));
    expect(await fromFeed()).toBe(1);
    await world.putBack();
    await restored();
    await readFeeds(serving([1, 2], "v2", true));
    await readFeeds(serving([1, 2], "v2"));
    expect(await fromFeed()).toBe(0);
    // A later item is posted as ever.
    await readFeeds(serving([1, 2, 3], "v3"));
    expect(await fromFeed()).toBe(1);
  },
  ROW_MS,
);

it(
  "a `restore` stopped half way still sends nothing, and running it again completes it",
  async () => {
    const workspace = await world.seed.workspace();
    await runLive(world);
    const due = await duePost(workspace);
    // A ledger entry the replay cannot read stops the command after it has begun.
    const bad = `erasure-ledger/${randomUUID()}.json`;
    const stores = [createFsDriver(world.dirs.ledger), createFsDriver(world.dirs.media)];
    for (const store of stores) await store.put(bad, new Blob(["not an entry"]).stream(), 64);
    expect((await world.restore()).exitCode).not.toBe(0);
    await startsAndSendsNothing();
    for (const store of stores) await store.delete(bad);
    await restored();
    await world.publishPass();
    expect(world.sends()).toBe(0);
    expect(await heldSince(due)).not.toBeNull();
    await sendsAgainOnceConfirmed(workspace);
  },
  ROW_MS,
);

const RESTORE_CALLS = [
  "SELECT * FROM app.restore_state_read()",
  "SELECT app.restore_mark_raise()",
  "SELECT app.restore_begin()",
  "SELECT app.restore_finish(100)",
];

async function answersAs(url: string): Promise<string[]> {
  const pool = createAppPool(url, () => undefined);
  const answers: string[] = [];
  try {
    for (const sql of RESTORE_CALLS) {
      answers.push(
        await pool.query(sql).then(
          () => "ran",
          (error: { code: string }) => error.code,
        ),
      );
    }
    return answers;
  } finally {
    await pool.end();
  }
}

it(
  "the app role may read the restore state and is refused raise, begin and finish; the worker may run all four",
  async () => {
    // 42501 is "insufficient privilege".
    expect(await answersAs(world.appUrl())).toEqual(["ran", "42501", "42501", "42501"]);
    expect(await answersAs(world.workerUrl())).toEqual(["ran", "ran", "ran", "ran"]);
  },
  ROW_MS,
);

const holdList = (workspace: string) => `/api/v1/workspaces/${workspace}/restore-hold`;

it(
  "of two workspaces only the confirmed one sends, and its member can neither read nor confirm the other's list",
  async () => {
    const mine = await world.seed.workspace();
    const theirs = await world.seed.workspace();
    await runLive(world);
    const due = [await world.seed.post(mine, 86_400), await world.seed.post(theirs, 86_400)];
    await restored();
    for (const variant of due) await dueNow(variant);
    await world.publishPass();
    expect(world.sends()).toBe(0);
    const { api, cookie } = await ownerSession(world, mine);
    expect((await ask(api, holdList(mine), { cookie })).status).toBe(200);
    expect([403, 404]).toContain((await ask(api, holdList(theirs), { cookie })).status);
    expect([403, 404]).toContain((await ask(api, confirmRoute(theirs), { cookie, body: {} })).status);
    expect((await ask(api, confirmRoute(mine), { cookie, body: {} })).status).toBe(200);
    await world.publishPass();
    expect(world.sends()).toBe(1);
    expect(await workspaceHeld(mine)).toBeNull();
    expect(await workspaceHeld(theirs)).not.toBeNull();
  },
  ROW_MS,
);

it(
  "confirming needs the permission to resolve: an Editor, a key and an agent are refused, the Owner is let through",
  async () => {
    const workspace = await world.seed.workspace();
    await runLive(world);
    await restored();
    const editor = await addMember(world, workspace, "editor");
    const { api, cookie } = await ownerSession(world, workspace);
    const { key } = await createKey(world, api, cookie, workspace);
    const agent = await agentToken(api, cookie, workspace);
    const session = await signIn(api, editor.email);
    const confirm = (how: Ask) => ask(api, confirmRoute(workspace), { ...how, body: {} });
    expect((await confirm({ cookie: session.cookie })).status).toBe(403);
    expect([401, 403]).toContain((await confirm({ key })).status);
    expect([401, 403]).toContain((await confirm({ key: agent })).status);
    expect(await workspaceHeld(workspace)).not.toBeNull();
    expect((await confirm({ cookie })).status).toBe(200);
    expect(await workspaceHeld(workspace)).toBeNull();
  },
  ROW_MS,
);

it(
  "every member's list of workspaces says since when nothing is posted, and no longer after the confirm",
  async () => {
    const workspace = await world.seed.workspace();
    await runLive(world);
    await restored();
    const editor = await addMember(world, workspace, "editor");
    const { api, cookie } = await ownerSession(world, workspace);
    const session = await signIn(api, editor.email);
    const heldSince = async () => {
      const answer = await ask(api, "/api/v1/workspaces", { cookie: session.cookie });
      const listed = answer.body as unknown as { data: { id: string; restore_hold_at: string | null }[] };
      return listed.data.find((one) => one.id === workspace)?.restore_hold_at;
    };
    expect(await heldSince()).toEqual(expect.any(String));
    expect((await ask(api, confirmRoute(workspace), { cookie, body: {} })).status).toBe(200);
    expect(await heldSince()).toBeNull();
  },
  ROW_MS,
);

type Listed = { post_id: string; due_at: string; held: boolean; missed: boolean; awaits_approval: boolean };
type ComingList = {
  data: Listed[];
  meta: { next_cursor: string | null; series: { id: string }[]; pools: unknown[]; feeds: unknown[] };
};

async function comingList(api: Parameters<typeof ask>[0], cookie: string, workspace: string, query = "") {
  const answer = await ask(api, `${holdList(workspace)}${query}`, { cookie });
  return { status: answer.status, ...(answer.body as unknown as Partial<ComingList>) };
}

async function seriesOf(workspace: string, template: string): Promise<string> {
  const [row] = await world.rows(
    `INSERT INTO app.recurrence_rules (workspace_id, template_post_id, name, rule, local_time, tz, starts_on,
       created_by, active)
     SELECT $1, $2, 'weekly', 'FREQ=WEEKLY', '09:00', 'UTC', current_date, user_id, true
     FROM app.workspace_members WHERE workspace_id = $1 RETURNING id`,
    [workspace, template],
  );
  return String(row?.id);
}

// A queue with an evergreen pool and two feeds: one adds to the queue, one only drafts.
async function queueFillers(workspace: string): Promise<void> {
  const [queue] = await world.rows(
    "INSERT INTO app.queues (workspace_id, name, tz) VALUES ($1, 'Mornings', 'UTC') RETURNING id",
    [workspace],
  );
  const member = "(SELECT user_id FROM app.workspace_members WHERE workspace_id = $1 LIMIT 1)";
  await world.rows(
    `INSERT INTO app.evergreen_pools (workspace_id, queue_id, min_gap_days, created_by)
     VALUES ($1, $2, 7, ${member})`,
    [workspace, queue?.id],
  );
  await world.rows(
    `INSERT INTO app.rss_feeds (workspace_id, url, queue_id, created_by)
     VALUES ($1, 'https://a.example.test/queued?token=planted-feed-token', $2, ${member}),
       ($1, 'https://a.example.test/drafts', NULL, ${member})`,
    [workspace, queue?.id],
  );
}

it(
  "the coming list names each post with its time, what will keep making posts and a post past its late window as missed; it is bounded and pages",
  async () => {
    const workspace = await world.seed.workspace();
    await runLive(world);
    const past = await world.seed.post(workspace, -30 * 86_400);
    const coming = await world.seed.post(workspace, 86_400);
    const series = await seriesOf(workspace, await postOf(coming));
    await queueFillers(workspace);
    await restored();
    const { api, cookie } = await ownerSession(world, workspace);
    const whole = await comingList(api, cookie, workspace);
    expect(whole.status).toBe(200);
    const expected = [
      { post_id: await postOf(past), due_at: await seenDue(past), held: true, missed: true },
      { post_id: await postOf(coming), due_at: await seenDue(coming), held: false, missed: false },
    ];
    expect(whole.data).toEqual(expected.map((item) => expect.objectContaining(item)));
    expect(whole.meta?.series).toEqual([expect.objectContaining({ id: series })]);
    expect(whole.meta?.pools).toEqual([expect.objectContaining({ name: "Mornings" })]);
    expect(whole.meta?.feeds).toEqual([expect.objectContaining({ name: "https://a.example.test/queued" })]);
    const first = await comingList(api, cookie, workspace, "?limit=1");
    const cursor = encodeURIComponent(String(first.meta?.next_cursor));
    const second = await comingList(api, cookie, workspace, `?limit=1&cursor=${cursor}`);
    expect([...(first.data ?? []), ...(second.data ?? [])]).toEqual(whole.data);
    expect((await comingList(api, cookie, workspace, "?limit=200")).status).toBe(200);
    expect((await comingList(api, cookie, workspace, "?limit=201")).status).toBeGreaterThanOrEqual(400);
  },
  ROW_MS,
);

it(
  "the coming list says which posts await approval, and only of those",
  async () => {
    const workspace = await world.seed.workspace();
    await runLive(world);
    const asked = await world.seed.post(workspace, 86_400);
    const scheduled = await world.seed.post(workspace, 2 * 86_400);
    await world.rows("UPDATE app.post_variants SET schedule_state = 'needs_approval' WHERE id = $1", [asked]);
    await restored();
    const { api, cookie } = await ownerSession(world, workspace);
    const { data } = await comingList(api, cookie, workspace);
    expect(data).toEqual([
      expect.objectContaining({ post_id: await postOf(asked), awaits_approval: true }),
      expect.objectContaining({ post_id: await postOf(scheduled), awaits_approval: false }),
    ]);
  },
  ROW_MS,
);

it(
  'the coming list and "it went out" refuse an Editor without the permission, a key, an agent and another workspace\'s member',
  async () => {
    const workspace = await world.seed.workspace();
    const elsewhere = await world.seed.workspace();
    await runLive(world);
    const held = await world.seed.post(workspace, -1);
    await restored();
    const editor = await addMember(world, workspace, "editor");
    const stranger = await addMember(world, elsewhere, "admin");
    const { api, cookie } = await ownerSession(world, workspace);
    const { key } = await createKey(world, api, cookie, workspace);
    const agent = await agentToken(api, cookie, workspace);
    const wentOut = `/api/v1/workspaces/${workspace}/posts/${await postOf(held)}/restore-hold/went-out`;
    const tries = async (how: Ask) => [
      (await ask(api, holdList(workspace), how)).status,
      (await ask(api, wentOut, { ...how, body: { variant_id: held } })).status,
    ];
    for (const who of [
      { cookie: (await signIn(api, editor.email)).cookie },
      { key },
      { key: agent },
      { cookie: (await signIn(api, stranger.email)).cookie },
    ]) {
      for (const status of await tries(who)) expect([401, 403, 404]).toContain(status);
    }
    expect(await heldSince(held)).not.toBeNull();
    expect(await tries({ cookie })).toEqual([200, 200]);
  },
  ROW_MS,
);

it(
  "`restore` run twice on a healthy install loses nothing and marks nothing twice",
  async () => {
    const workspace = await world.seed.workspace();
    await runLive(world);
    const admitted = await world.seed.post(workspace, -1);
    await world.admit();
    const due = await world.seed.post(workspace, -1);
    const later = await world.seed.post(workspace, 86_400);
    await plantUnsent(workspace);
    const state = async () => ({
      posts: await world.rows("SELECT id, status, deleted_at FROM app.posts ORDER BY id"),
      variants: await world.rows("SELECT id, schedule_state, due_at FROM app.post_variants ORDER BY id"),
      operations: await operations(admitted),
      marks: [await heldSince(admitted), await heldSince(due), await heldSince(later)],
    });
    await restored();
    const once = await state();
    expect(once.marks.map((mark) => mark !== null)).toEqual([true, true, false]);
    await restored();
    expect(await state()).toEqual(once);
  },
  ROW_MS,
);

it(
  "a delete left unfinished waits for a person and keeps its effect",
  async () => {
    const { made } = await restoredCopy(
      async (workspace) => {
        const variant = await world.seed.post(workspace, -1);
        await world.publishPass();
        await world.rows(
          `UPDATE app.posts p SET current_version_id = v.frozen_version_id FROM app.post_variants v
           WHERE v.id = $1 AND p.id = v.post_id`,
          [variant],
        );
        const post = await postOf(variant);
        const [version] = await world.rows("SELECT current_version_id AS id FROM app.posts WHERE id = $1", [
          post,
        ]);
        const { api, cookie } = await ownerSession(world, workspace);
        const asked = await ask(api, `/api/v1/workspaces/${workspace}/posts/${post}`, {
          cookie,
          method: "DELETE",
          headers: { "if-match": `"${version?.id}"` },
        });
        expect(asked.status, JSON.stringify(asked.body)).toBe(202);
        await api.stop();
        return variant;
      },
      { sends: 1 },
    );
    await restored();
    const [deletion] = await world.rows(
      "SELECT state, reason_code, effect FROM app.operations WHERE variant_id = $1 AND kind = 'delete'",
      [made],
    );
    expect(deletion).toEqual({ state: "needs_human", reason_code: "restored", effect: "none" });
  },
  ROW_MS,
);

// A post that was still coming in the copy, which the live instance sent early after the backup. The copy is put back
// and restored; the workspace is still held.
async function sentEarly(
  options: { thread?: typeof THREAD; before?: (variant: string) => Promise<unknown> } = {},
) {
  const workspace = await world.seed.workspace();
  await runLive(world);
  const variant = await world.seed.post(workspace, 86_400, options.thread);
  await options.before?.(variant);
  await world.backup();
  await dueNow(variant);
  await runLive(world, 1 + (options.thread?.length ?? 0));
  await world.putBack();
  await restored();
  const session = await ownerSession(world, workspace);
  const post = await postOf(variant);
  const path = `/api/v1/workspaces/${workspace}/posts/${post}/restore-hold/went-out`;
  return {
    ...session,
    workspace,
    variant,
    post,
    wentOut: () => ask(session.api, path, { cookie: session.cookie, body: { variant_id: variant } }),
    confirm: () => ask(session.api, confirmRoute(workspace), { cookie: session.cookie, body: {} }),
  };
}
type SentEarly = Awaited<ReturnType<typeof sentEarly>>;

const comingRow = (variant: string) =>
  world.rows("SELECT schedule_state, due_at, restore_held_at FROM app.post_variants WHERE id = $1", [
    variant,
  ]);

interface Early {
  readonly name: string;
  readonly thread?: typeof THREAD;
  /** A second channel of the same post, which nobody sent. */
  readonly beside?: true;
  /** What the copy holds of the post once restored, past what every row has. */
  readonly copy?: (early: SentEarly) => Promise<unknown>;
}

const EARLY: Early[] = [
  { name: "a scheduled post" },
  {
    name: "a post waiting for approval, whose request is withdrawn",
    copy: async ({ variant }) => {
      await world.rows("UPDATE app.post_variants SET schedule_state = 'needs_approval' WHERE id = $1", [
        variant,
      ]);
      const [row] = await world.rows("SELECT workspace_id AS id FROM app.post_variants WHERE id = $1", [
        variant,
      ]);
      await askedForApproval(String(row?.id), variant);
    },
  },
  {
    name: "an approved post",
    copy: ({ variant }) =>
      world.rows("UPDATE app.post_variants SET schedule_state = 'approved' WHERE id = $1", [variant]),
  },
  { name: "a thread that had not begun", thread: THREAD },
  { name: "one channel of several, the others keeping their time", beside: true },
  { name: "a post whose time passed during the hold", copy: ({ variant }) => dueIn(variant, "-1 second") },
];

it.each(EARLY)(
  "a post sent early after the backup is marked posted while the workspace is held and not sent again: $name",
  async ({ thread, beside, copy }) => {
    let other: string | undefined;
    const early = await sentEarly({
      ...(thread === undefined ? {} : { thread }),
      ...(beside === undefined
        ? {}
        : {
            before: async (variant: string) => {
              other = await secondTarget(variant);
              await dueIn(other, "1 day");
              await dueIn(variant, "1 day");
            },
          }),
    });
    await copy?.(early);
    const sends = world.sends();
    const kept = other === undefined ? undefined : await comingRow(other);
    const answered = await early.wentOut();
    expect(answered.status, JSON.stringify(answered.body)).toBe(200);
    expect((await early.confirm()).status).toBe(200);
    await world.publishPass();
    await world.publishPass();
    expect(world.sends()).toBe(sends);
    expect(
      await world.rows(
        "SELECT schedule_state, published_at <= now() AS out FROM app.post_variants WHERE id = $1",
        [early.variant],
      ),
    ).toEqual([{ schedule_state: "settled", out: true }]);
    expect((await operations(early.variant)).map((operation) => operation.state)).toEqual(
      Array(1 + (thread?.length ?? 0)).fill("published"),
    );
    expect(
      await world.rows("SELECT id FROM app.approval_requests WHERE post_id = $1 AND state = 'open'", [
        early.post,
      ]),
    ).toEqual([]);
    if (other !== undefined) expect(await comingRow(other)).toEqual(kept);
  },
  ROW_MS,
);

it(
  "a second restore of a workspace still held takes the posts made after the first one as coming too",
  async () => {
    const workspace = await world.seed.workspace();
    await runLive(world);
    await restored();
    const later = await world.seed.post(workspace, 86_400);
    await world.backup();
    // The live instance: someone started posting, then published the newer post early.
    await world.rows("UPDATE app.workspaces SET restore_hold_at = NULL WHERE id = $1", [workspace]);
    await dueNow(later);
    await runLive(world, 1);
    await world.putBack();
    await restored();
    const { api, cookie } = await ownerSession(world, workspace);
    const path = `/api/v1/workspaces/${workspace}/posts/${await postOf(later)}/restore-hold/went-out`;
    const answered = await ask(api, path, { cookie, body: { variant_id: later } });
    expect(answered.status, JSON.stringify(answered.body)).toBe(200);
  },
  ROW_MS,
);

// The post waits in one queue slot, which every variant named shares.
async function queued(variants: readonly string[]): Promise<void> {
  const [first] = await world.rows(
    "SELECT workspace_id AS ws, post_id AS post, now() + interval '1 day' AS slot FROM app.post_variants WHERE id = $1",
    [variants[0]],
  );
  const [queue] = await world.rows(
    "INSERT INTO app.queues (workspace_id, name, tz) VALUES ($1, 'mornings', 'UTC') RETURNING id",
    [first?.ws],
  );
  await world.rows(
    "UPDATE app.post_variants SET due_at = $2, publish_now = false WHERE id = ANY ($1::uuid[])",
    [variants, first?.slot],
  );
  await world.rows("UPDATE app.posts SET queue_id = $2, queue_slot_at = $3 WHERE id = $1", [
    first?.post,
    queue?.id,
    first?.slot,
  ]);
  await world.rows(
    "INSERT INTO app.queue_slot_claims (workspace_id, queue_id, slot_at, post_id) VALUES ($1, $2, $3, $4)",
    [first?.ws, queue?.id, first?.slot, first?.post],
  );
}

it.each([
  { name: "frees the queue slot nothing else of the post waits in", beside: false, held: 0 },
  { name: "keeps the queue slot another channel of the post waits in", beside: true, held: 1 },
])(
  '"it went out" $name',
  async ({ beside, held }) => {
    const early = await sentEarly({
      before: async (variant) => queued(beside ? [variant, await secondTarget(variant)] : [variant]),
    });
    expect((await early.wentOut()).status).toBe(200);
    expect(
      await world.rows(
        `SELECT (SELECT count(*)::int FROM app.queue_slot_claims c WHERE c.post_id = p.id) AS claims,
           (p.queue_slot_at IS NOT NULL) AS slotted FROM app.posts p WHERE p.id = $1`,
        [early.post],
      ),
    ).toEqual([{ claims: held, slotted: held === 1 }]);
  },
  ROW_MS,
);

it(
  "a client's hold ends on the channel said to have gone out, so the other can be released at its time",
  async () => {
    let other = "";
    const early = await sentEarly({
      before: async (variant) => {
        other = await secondTarget(variant);
        await dueIn(variant, "1 day");
        await dueIn(other, "1 day");
      },
    });
    // The hold as the copy holds it.
    await world.rows(
      "UPDATE app.post_variants SET held_at = now(), held_by_contact = uuidv7() WHERE post_id = $1",
      [early.post],
    );
    await readable(other);
    const kept = await comingRow(other);
    expect((await early.wentOut()).status).toBe(200);
    expect((await early.confirm()).status).toBe(200);
    const path = `/api/v1/workspaces/${early.workspace}/posts/${early.post}/release`;
    const released = await ask(early.api, path, { cookie: early.cookie, body: {} });
    expect(released.status, JSON.stringify(released.body)).toBe(200);
    expect(await comingRow(other)).toEqual(kept);
    expect(
      await world.rows("SELECT held_at, held_by_contact FROM app.post_variants WHERE post_id = $1", [
        early.post,
      ]),
    ).toEqual(Array(2).fill({ held_at: null, held_by_contact: null }));
  },
  ROW_MS,
);

interface Refused {
  readonly name: string;
  /** Sets the post up and names the variant asked about, with the workspace restored. */
  readonly make: (workspace: string) => Promise<string>;
  readonly by?: "editor";
  readonly status: number;
}

const inCopy = (set: string) => async (workspace: string) => {
  const variant = await world.seed.post(workspace, 86_400);
  await world.rows(`UPDATE app.post_variants SET ${set} WHERE id = $1`, [variant]);
  await restored();
  return variant;
};

const REFUSED: Refused[] = [
  {
    name: "a variant made after the restore",
    make: async (workspace) => {
      await restored();
      return world.seed.post(workspace, 86_400);
    },
    status: 409,
  },
  {
    name: "a workspace that has started posting again",
    make: async (workspace) => {
      const variant = await inCopy("schedule_state = 'scheduled'")(workspace);
      await world.rows("UPDATE app.workspaces SET restore_hold_at = NULL WHERE id = $1", [workspace]);
      return variant;
    },
    status: 409,
  },
  { name: "a draft", make: inCopy("schedule_state = 'draft'"), status: 409 },
  {
    name: "a post in progress that is not held",
    make: inCopy("schedule_state = 'in_progress'"),
    status: 409,
  },
  {
    name: "a caller who may not answer for a send",
    make: inCopy("schedule_state = 'scheduled'"),
    by: "editor",
    status: 403,
  },
];

it.each(REFUSED)(
  '"it went out" is refused for $name',
  async ({ make, by, status }) => {
    const workspace = await world.seed.workspace();
    await runLive(world);
    const variant = await make(workspace);
    const owner = await ownerSession(world, workspace);
    const cookie =
      by === undefined
        ? owner.cookie
        : (await signIn(owner.api, (await addMember(world, workspace, by)).email)).cookie;
    const path = `/api/v1/workspaces/${workspace}/posts/${await postOf(variant)}/restore-hold/went-out`;
    const answered = await ask(owner.api, path, { cookie, body: { variant_id: variant } });
    expect(answered.status, JSON.stringify(answered.body)).toBe(status);
    if (status === 409) expect(JSON.stringify(answered.body)).toContain("restore_not_held");
    expect(await operations(variant)).toEqual([]);
  },
  ROW_MS,
);

// The seed leaves out what the post's page reads.
async function readable(variant: string): Promise<string> {
  await world.rows(
    `UPDATE app.posts p SET current_version_id = v.frozen_version_id FROM app.post_variants v
     WHERE v.id = $1 AND p.id = v.post_id`,
    [variant],
  );
  await world.rows(
    "UPDATE app.post_variants SET local_due = due_at AT TIME ZONE 'UTC', due_tz = 'UTC' WHERE id = $1",
    [variant],
  );
  return postOf(variant);
}

it(
  "the post tells a signed-in person it may have gone out only while it can be answered so, and tells a key nothing",
  async () => {
    const workspace = await world.seed.workspace();
    await runLive(world);
    const waiting = await world.seed.post(workspace, 86_400);
    const held = await world.seed.post(workspace, -1);
    const draft = await world.seed.post(workspace, 86_400);
    await world.rows("UPDATE app.post_variants SET schedule_state = 'draft' WHERE id = $1", [draft]);
    await restored();
    const after = await world.seed.post(workspace, 86_400);
    const posts = {
      waiting: await readable(waiting),
      held: await readable(held),
      draft: await readable(draft),
      after: await readable(after),
    };
    const { api, cookie } = await ownerSession(world, workspace);
    const { key } = await createKey(world, api, cookie, workspace, ["posts:read"]);
    const said = async (post: string, how: Ask) => {
      const answer = await ask(api, `/api/v1/workspaces/${workspace}/posts/${post}`, how);
      expect(answer.status, JSON.stringify(answer.body)).toBe(200);
      const body = answer.body as unknown as { data: { targets: { may_have_gone_out?: boolean }[] } };
      return body.data.targets[0]?.may_have_gone_out ?? false;
    };
    const seen: Record<string, boolean> = {};
    for (const [name, post] of Object.entries(posts)) seen[name] = await said(post, { cookie });
    expect(seen).toEqual({ waiting: true, held: false, draft: false, after: false });
    expect(await said(posts.waiting, { key })).toBe(false);
    expect((await ask(api, confirmRoute(workspace), { cookie, body: {} })).status).toBe(200);
    expect(await said(posts.waiting, { cookie })).toBe(false);
  },
  ROW_MS,
);
