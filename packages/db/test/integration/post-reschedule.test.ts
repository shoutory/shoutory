import { randomUUID } from "node:crypto";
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
import { asUser, OA, seedMembers, U, WA, WB } from "../support/members-seed.js";
import { openTx } from "../support/race.js";

// A move of a target's time through the calendar's definer and through the resolve definer, which share one internal
// implementation: the state decides what may move, a move never re-freezes the content, and the queue claim goes with it.
const env = readTestEnv();
let db: TestDatabase;
const admin = <T>(run: (client: Client) => Promise<T>) => withAdminClient(env, db.name, run);
const rows = (sql: string, params: unknown[] = []) =>
  admin(async (client) => (await client.query(sql, params)).rows);

const seat = (user: string, workspace = WA): TenantCtx => ({
  ...asUser(user),
  organizationId: OA,
  workspaceIds: [workspace],
});
const EDITOR = seat(U.editor);
const OWNER = seat(U.owner);
const VIEWER = seat(U.viewer);
const OUTSIDER = seat(U.bOwner, WB);
const OTHER_EDITOR = seat(randomUUID());
const JOB: TenantCtx = { principalKind: "job", principalId: randomUUID(), jobPurpose: "ledger" };
const SERVICE: TenantCtx = {
  principalKind: "service",
  serviceKind: "api_key",
  principalId: randomUUID(),
  workspaceIds: [WA],
  writeWorkspaceId: WA,
};
const PORTAL: TenantCtx = { principalKind: "portal", portalGrantId: randomUUID(), workspaceIds: [WA] };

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

let channel = "";
beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
  await admin((client) => seedMembers(client));
  await rows(
    `INSERT INTO auth."user" (id, name, email, email_verified) VALUES ($1, 'other-editor', 'other-editor-m207@example.test', true)`,
    [OTHER_EDITOR.principalId],
  );
  await rows(
    `INSERT INTO app.workspace_members (workspace_id, user_id, role_id)
     VALUES ($2, $1, (SELECT r.id FROM app.roles r WHERE r.workspace_id IS NULL AND r.key = 'editor'))`,
    [OTHER_EDITOR.principalId, WA],
  );
  channel = (
    await rows(
      `INSERT INTO app.channels (workspace_id, provider_id, account_kind, provider_account_id, display_name, connection_state)
       VALUES ($1, 'reschedule-floor', 'profile', $2, $2, 'connected') RETURNING id`,
      [WA, randomUUID()],
    )
  )[0]?.id as string;
});
afterAll(() => db.drop());
afterEach(async () => {
  for (const table of ["usage_reservations", "operations", "queue_slot_claims", "post_variants", "outbox"])
    await rows(`DELETE FROM app.${table}`);
  await rows("DELETE FROM app.post_versions");
  await rows("DELETE FROM app.posts");
  await rows("DELETE FROM app.queues");
});

interface Op {
  state: string;
  effect?: string;
  kind?: string;
  partIndex?: number;
}
interface Plant {
  scheduleState?: string;
  publishNow?: boolean;
  published?: boolean;
  op?: Op;
  channelId?: string;
}
interface Target {
  post: string;
  variant: string;
  op: string | null;
  version: string;
}
const SNAPSHOT = {
  version: 1,
  draft: { variants: [] },
  resolved: { variants: [], media: {}, manifestDigest: {} },
};
async function plantPost(author: string): Promise<{ post: string; version: string }> {
  const [post] = await rows(
    `INSERT INTO app.posts (workspace_id, author_kind, author_id, status, occurrence_local)
     VALUES ($1, 'user', $2, 'scheduled', '2099-05-01 09:00') RETURNING id`,
    [WA, author],
  );
  const [version] = await rows(
    `INSERT INTO app.post_versions (workspace_id, post_id, version_no, kind, snapshot, snapshot_hash, created_by)
     VALUES ($1, $2, 1, 'scheduled', $3::jsonb, decode(repeat('ab', 32), 'hex'), $4) RETURNING id`,
    [WA, post?.id, JSON.stringify(SNAPSHOT), author],
  );
  return { post: post?.id as string, version: version?.id as string };
}
async function plantVariant(
  post: string,
  version: string,
  o: Plant,
): Promise<{ variant: string; op: string | null }> {
  const [variant] = await rows(
    `INSERT INTO app.post_variants (workspace_id, post_id, channel_id, schedule_state, due_at, local_due, due_tz,
       frozen_version_id, publish_now, published_at)
     VALUES ($1, $2, $3, $4, now() + interval '1 day', '2099-06-01 09:00', 'UTC', $5, $6, CASE WHEN $7 THEN now() END)
     RETURNING id`,
    [
      WA,
      post,
      o.channelId ?? channel,
      o.scheduleState ?? "scheduled",
      version,
      o.publishNow ?? false,
      o.published ?? false,
    ],
  );
  const variantId = variant?.id as string;
  if (o.op === undefined) return { variant: variantId, op: null };
  const op = o.op;
  const made = await admin(async (client) => {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    const inserted = await client.query(
      `INSERT INTO app.operations (workspace_id, variant_id, channel_id, provider_id, queue, kind, part_index, state,
         effect, reason_code, blocked_since, fencing_token, last_actor, idempotency_marker, requested_by, lease_seconds,
         due_at, next_attempt_at, lateness_deadline, frozen_version_id, frozen_snapshot_hash)
       VALUES ($1, $2, $3, 'reschedule-floor', 'publish.reschedule-floor', $4, $5, $6, $7,
         CASE $6 WHEN 'blocked_reconnect' THEN 'pending' END, CASE $6 WHEN 'blocked_reconnect' THEN now() END,
         1, 'S', $8, $9, 60, now(), now(), now() + interval '2 hours', $10, decode(repeat('ab', 32), 'hex'))
       RETURNING id`,
      [
        WA,
        variantId,
        channel,
        op.kind ?? "publish",
        op.partIndex ?? 0,
        op.state,
        op.effect ?? "none",
        randomUUID(),
        U.editor,
        version,
      ],
    );
    await client.query("COMMIT");
    return inserted.rows[0].id as string;
  });
  return { variant: variantId, op: made };
}
async function plant(o: Plant = {}, author: string = U.editor): Promise<Target> {
  const { post, version } = await plantPost(author);
  const { variant, op } = await plantVariant(post, version, o);
  return { post, variant, op, version };
}

const anotherChannel = async () =>
  (
    await rows(
      `INSERT INTO app.channels (workspace_id, provider_id, account_kind, provider_account_id, display_name, connection_state)
       VALUES ($1, 'reschedule-floor', 'profile', $2, $2, 'connected') RETURNING id`,
      [WA, randomUUID()],
    )
  )[0]?.id as string;

// A queue and the claim of a post at a slot of it.
async function claim(post: string, variants: string[]): Promise<string> {
  const [queue] = await rows(
    "INSERT INTO app.queues (workspace_id, name, tz) VALUES ($1, 'reschedule-floor', 'UTC') RETURNING id",
    [WA],
  );
  const queueId = queue?.id as string;
  const [slot] = await rows("SELECT due_at FROM app.post_variants WHERE id = $1", [variants[0]]);
  await rows("UPDATE app.post_variants SET due_at = $2 WHERE id = ANY ($1::uuid[])", [
    variants,
    slot?.due_at,
  ]);
  await rows(
    "INSERT INTO app.queue_slot_claims (workspace_id, queue_id, slot_at, post_id) VALUES ($1, $2, $3, $4)",
    [WA, queueId, slot?.due_at, post],
  );
  await rows("UPDATE app.posts SET queue_id = $2, queue_slot_at = $3 WHERE id = $1", [
    post,
    queueId,
    slot?.due_at,
  ]);
  return queueId;
}

const NEW_LOCAL = "2099-07-01T10:00";
const args = async (variant: string, over: Record<string, unknown> = {}) => {
  const [current] = await rows("SELECT due_at FROM app.post_variants WHERE id = $1", [variant]);
  return JSON.stringify({
    variant_id: variant,
    local_due: NEW_LOCAL,
    due_tz: "UTC",
    due_at: "2099-07-01T10:00:00Z",
    expected_due_at: ((current?.due_at as Date | undefined) ?? new Date(0)).toISOString(),
    ...over,
  });
};
const reschedule = async (ctx: TenantCtx, variant: string, over: Record<string, unknown> = {}) =>
  exec(ctx, "SELECT app.post_reschedule($1, $2, $3::jsonb)", [WA, variant, await args(variant, over)]);

const variantOf = async (id: string) =>
  (
    await rows(
      `SELECT schedule_state, to_char(due_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI') AS due, publish_now,
         frozen_version_id, due_disambiguation FROM app.post_variants WHERE id = $1`,
      [id],
    )
  )[0] as {
    schedule_state: string;
    due: string;
    publish_now: boolean;
    frozen_version_id: string | null;
    due_disambiguation: string | null;
  };
const opState = async (id: string) =>
  (await rows("SELECT state, effect FROM app.operations WHERE id = $1", [id]))[0] as {
    state: string;
    effect: string;
  };
const count = async (sql: string, params: unknown[] = []) => Number((await rows(sql, params))[0]?.n);
const rescheduledEvents = (variant: string) =>
  count(
    "SELECT count(*)::int AS n FROM app.outbox WHERE type = 'post.rescheduled' AND payload ->> 'variant_id' = $1",
    [variant],
  );
const claimsOf = (post: string) =>
  count("SELECT count(*)::int AS n FROM app.queue_slot_claims WHERE post_id = $1", [post]);

// The send was left without an answer and is due to be tried again: a second post would follow a new plan.
describe("a send with no proof is not cancelled and planned again", () => {
  it.each<[string, (target: Target) => Promise<Answer>]>([
    ["a new time", (target) => reschedule(EDITOR, target.variant)],
    [
      "taking it off the schedule",
      (t) => exec(EDITOR, "SELECT app.post_unschedule($1, $2, NULL)", [WA, t.post]),
    ],
    [
      "removing the post",
      (t) => exec({ ...OWNER, writeWorkspaceId: WA }, "SELECT app.post_bulk_discard($1, $2)", [WA, t.post]),
    ],
  ])("by %s", async (_name, act) => {
    const target = await plant({ scheduleState: "in_progress", op: { state: "retry_wait" } });
    await rows(
      `INSERT INTO app.operation_attempts (workspace_id, operation_id, attempt_no, step, fencing_token, effect)
       VALUES ($1, $2, 1, 'commit', 1, 'possible')`,
      [WA, target.op],
    );
    const refused = (await act(target)).error;
    expect([refused?.code, refused?.message]).toEqual(["SH409", "post: post_in_flight"]);
    expect(await opState(target.op as string)).toMatchObject({ state: "retry_wait" });
    expect((await variantOf(target.variant)).schedule_state).toBe("in_progress");
  });
});

describe("the reschedule state table: a refused state changes nothing", () => {
  it.each([
    ["claimed", "none", "in_progress", "post_in_flight"],
    ["processing", "possible", "in_progress", "post_in_flight"],
    ["dispatching", "possible", "in_progress", "post_in_flight"],
    ["provider_accepted", "confirmed", "in_progress", "post_in_flight"],
    ["reconciling", "possible", "in_progress", "post_in_flight"],
    ["needs_human", "possible", "held", "post_in_flight"],
    ["unknown_external_state", "possible", "in_progress", "post_unknown_state"],
    ["unverified", "possible", "held", "post_unknown_state"],
    ["superseded_after_unknown_outcome", "possible", "held", "post_unknown_state"],
    ["failed", "none", "settled", "post_not_scheduled"],
    ["cancelled", "none", "draft", "post_not_scheduled"],
  ])(
    "a root operation in %s with effect %s (variant %s) is refused with %s",
    async (state, effect, scheduleState, reason) => {
      const target = await plant({ scheduleState, op: { state, effect } });
      const before = await variantOf(target.variant);
      const answered = await reschedule(EDITOR, target.variant);
      expect(answered.error?.message).toBe(`post: ${reason}`);
      expect([await variantOf(target.variant), await opState(target.op as string)]).toEqual([
        before,
        { state, effect },
      ]);
      expect(await rescheduledEvents(target.variant)).toBe(0);
    },
  );

  it("a published target is refused with use_edit", async () => {
    const target = await plant({
      scheduleState: "settled",
      published: true,
      op: { state: "published", effect: "confirmed" },
    });
    const answered = await reschedule(EDITOR, target.variant);
    expect(answered.error?.message).toBe("post: use_edit");
  });

  it("a time that is not ahead is refused with in_the_past and changes nothing", async () => {
    const target = await plant();
    const before = await variantOf(target.variant);
    const answered = await reschedule(EDITOR, target.variant, { due_at: "2001-01-01T00:00:00Z" });
    expect([answered.error?.code, answered.error?.message]).toEqual(["SH422", "post: in_the_past"]);
    expect(await variantOf(target.variant)).toEqual(before);
  });

  it("a stale expected_due_at is refused with version_changed and changes nothing", async () => {
    const target = await plant();
    const before = await variantOf(target.variant);
    const answered = await reschedule(EDITOR, target.variant, {
      expected_due_at: "2030-01-01T00:00:00.000Z",
    });
    expect([answered.error?.code, answered.error?.message]).toEqual(["SH409", "post: version_changed"]);
    expect([await variantOf(target.variant), await rescheduledEvents(target.variant)]).toEqual([before, 0]);
  });
});

describe("a move before admission", () => {
  it("changes the variant only: the frozen version is kept, publish_now is cleared, the claim goes, the occurrence stays", async () => {
    const target = await plant({ publishNow: true });
    const queueId = await claim(target.post, [target.variant]);
    const answered = await reschedule(EDITOR, target.variant, { due_disambiguation: "later" });
    expect(answered.error).toBeUndefined();
    expect(await variantOf(target.variant)).toEqual({
      schedule_state: "scheduled",
      due: "2099-07-01T10:00",
      publish_now: false,
      frozen_version_id: target.version,
      due_disambiguation: "later",
    });
    expect(
      await count("SELECT count(*)::int AS n FROM app.operations WHERE variant_id = $1", [target.variant]),
    ).toBe(0);
    expect(await claimsOf(target.post)).toBe(0);
    expect(
      (
        await rows(
          "SELECT queue_id, queue_slot_at, to_char(occurrence_local, 'YYYY-MM-DD HH24:MI') AS occ FROM app.posts WHERE id = $1",
          [target.post],
        )
      )[0],
    ).toEqual({ queue_id: queueId, queue_slot_at: null, occ: "2099-05-01 09:00" });
    expect(await rescheduledEvents(target.variant)).toBe(1);
  });

  it("moving one of two variants at the queue slot keeps the claim; moving both releases it and keeps the queue", async () => {
    const { post, version } = await plantPost(U.editor);
    const [first, second] = [
      await plantVariant(post, version, {}),
      await plantVariant(post, version, { channelId: await anotherChannel() }),
    ];
    const queueId = await claim(post, [first.variant, second.variant]);
    expect((await reschedule(EDITOR, first.variant)).error).toBeUndefined();
    expect(await claimsOf(post)).toBe(1);
    expect(
      (await rows("SELECT queue_slot_at FROM app.posts WHERE id = $1", [post]))[0]?.queue_slot_at,
    ).not.toBeNull();
    expect((await reschedule(EDITOR, second.variant)).error).toBeUndefined();
    expect(await claimsOf(post)).toBe(0);
    expect((await rows("SELECT queue_id, queue_slot_at FROM app.posts WHERE id = $1", [post]))[0]).toEqual({
      queue_id: queueId,
      queue_slot_at: null,
    });
  });
});

describe("a move beside the other targets of the post", () => {
  it("keeps the post's status when a sibling target needs attention", async () => {
    const { post, version } = await plantPost(U.editor);
    const mover = await plantVariant(post, version, {});
    await plantVariant(post, version, {
      channelId: await anotherChannel(),
      scheduleState: "held",
      op: { state: "needs_human", effect: "possible" },
    });
    await rows("UPDATE app.posts SET status = 'needs_attention' WHERE id = $1", [post]);
    expect((await reschedule(EDITOR, mover.variant)).error).toBeUndefined();
    expect((await rows("SELECT status FROM app.posts WHERE id = $1", [post]))[0]?.status).toBe(
      "needs_attention",
    );
  });

  it("refuses a target that belongs to another post", async () => {
    const target = await plant();
    const other = await plant();
    const before = await variantOf(target.variant);
    const answered = await reschedule(EDITOR, target.variant, { post_id: other.post });
    expect(answered.error?.code).toBe("42501");
    expect(await variantOf(target.variant)).toEqual(before);
  });
});

describe("a move after admission", () => {
  it.each(["pending", "retry_wait", "paused", "blocked_reconnect", "needs_human"])(
    "a root operation in %s with effect none is cancelled and the variant is scheduled at the new time, once",
    async (state) => {
      const target = await plant({
        scheduleState: state === "pending" || state === "retry_wait" ? "in_progress" : "held",
        op: { state },
      });
      await rows(
        "INSERT INTO app.usage_reservations (workspace_id, organization_id, operation_id, key, amount) VALUES ($1, $2, $3, 'posts_per_month', 1)",
        [WA, OA, target.op],
      );
      const answered = await reschedule(EDITOR, target.variant);
      expect(answered.error).toBeUndefined();
      expect(await opState(target.op as string)).toEqual({ state: "cancelled", effect: "none" });
      expect(await variantOf(target.variant)).toMatchObject({
        schedule_state: "scheduled",
        due: "2099-07-01T10:00",
      });
      expect(
        await count(
          "SELECT count(*)::int AS n FROM app.usage_reservations WHERE operation_id = $1 AND state = 'released'",
          [target.op],
        ),
      ).toBe(1);
      expect(await rescheduledEvents(target.variant)).toBe(1);
    },
  );

  it("a missed root operation stays missed and the variant is scheduled at the new time", async () => {
    const target = await plant({ scheduleState: "settled", op: { state: "missed" } });
    const answered = await reschedule(EDITOR, target.variant);
    expect(answered.error).toBeUndefined();
    expect(await opState(target.op as string)).toEqual({ state: "missed", effect: "none" });
    expect(await variantOf(target.variant)).toMatchObject({
      schedule_state: "scheduled",
      due: "2099-07-01T10:00",
    });
  });

  it("the calendar entry refuses a needs_human operation with effect possible even with absence evidence of its own", async () => {
    const target = await plant({ scheduleState: "held", op: { state: "needs_human", effect: "possible" } });
    await rows(
      "INSERT INTO app.operation_evidence (workspace_id, operation_id, part_index, kind, level, outcome_kind, source, observed_at) VALUES ($1, $2, 0, 'absent', 'read_back', 'post', 'reconciler', now() + interval '1 minute')",
      [WA, target.op],
    );
    const answered = await reschedule(EDITOR, target.variant);
    expect(answered.error?.message).toBe("post: post_in_flight");
    expect(await opState(target.op as string)).toEqual({ state: "needs_human", effect: "possible" });
  });
});

const resolveArgs = (over: Record<string, unknown> = {}) =>
  JSON.stringify({ local_due: NEW_LOCAL, due_tz: "UTC", due_at: "2099-07-01T10:00:00Z", ...over });
const resolve = (ctx: TenantCtx, op: string, over: Record<string, unknown> = {}) =>
  exec(ctx, "SELECT * FROM app.resolve_operation($1, $2, 'reschedule', $3::jsonb)", [
    WA,
    op,
    resolveArgs(over),
  ]);
const evidence = async (op: string) =>
  (
    await rows(
      `INSERT INTO app.operation_evidence (workspace_id, operation_id, part_index, kind, level, outcome_kind, source, observed_at)
       VALUES ($1, $2, 0, 'absent', 'read_back', 'post', 'reconciler', now() + interval '1 minute') RETURNING id`,
      [WA, op],
    )
  )[0]?.id as string;

describe("the resolve entry shares the implementation", () => {
  it("a needs_human operation with effect possible and its own absence evidence is cancelled, the effect reset, the choice stored", async () => {
    const target = await plant({ scheduleState: "held", op: { state: "needs_human", effect: "possible" } });
    const proof = await evidence(target.op as string);
    const answered = await resolve(EDITOR, target.op as string, {
      absence_evidence_id: proof,
      due_disambiguation: "earlier",
    });
    expect(answered.error).toBeUndefined();
    expect(await opState(target.op as string)).toEqual({ state: "cancelled", effect: "none" });
    expect(await variantOf(target.variant)).toMatchObject({
      schedule_state: "scheduled",
      due: "2099-07-01T10:00",
      due_disambiguation: "earlier",
    });
    expect(await rescheduledEvents(target.variant)).toBe(1);
  });

  it("another operation's absence evidence does not count", async () => {
    const [mine, other] = [
      await plant({ scheduleState: "held", op: { state: "needs_human", effect: "possible" } }),
      await plant({ scheduleState: "held", op: { state: "needs_human", effect: "possible" } }),
    ];
    const proof = await evidence(other.op as string);
    const answered = await resolve(EDITOR, mine.op as string, { absence_evidence_id: proof });
    expect(answered.error?.code).toBe("SH409");
    expect(await opState(mine.op as string)).toEqual({ state: "needs_human", effect: "possible" });
  });

  it("a missed operation is moved with its claim released, and stays missed", async () => {
    const target = await plant({ scheduleState: "settled", op: { state: "missed" } });
    await claim(target.post, [target.variant]);
    const answered = await resolve(EDITOR, target.op as string);
    expect(answered.error).toBeUndefined();
    expect(await claimsOf(target.post)).toBe(0);
    expect(await opState(target.op as string)).toEqual({ state: "missed", effect: "none" });
    expect((await variantOf(target.variant)).schedule_state).toBe("scheduled");
  });

  it("a move without a chosen fold clears the one stored before", async () => {
    const target = await plant({ scheduleState: "held", op: { state: "needs_human" } });
    await rows("UPDATE app.post_variants SET due_disambiguation = 'later' WHERE id = $1", [target.variant]);
    expect((await resolve(EDITOR, target.op as string)).error).toBeUndefined();
    expect((await variantOf(target.variant)).due_disambiguation).toBeNull();
  });
});

describe("who may move", () => {
  it.each([
    ["a member of another workspace", OUTSIDER],
    ["a viewer", VIEWER],
    ["a portal contact", PORTAL],
    ["a job principal", JOB],
    ["a service principal", SERVICE],
  ])("%s is refused and nothing changes", async (_who, ctx) => {
    const target = await plant();
    const before = await variantOf(target.variant);
    const answered = await reschedule(ctx, target.variant);
    expect(answered.error?.code).toBe("42501");
    expect([await variantOf(target.variant), await rescheduledEvents(target.variant)]).toEqual([before, 0]);
  });

  it("a variant of another workspace is refused for a member of this one", async () => {
    const foreign = randomUUID();
    const answered = await exec(EDITOR, "SELECT app.post_reschedule($1, $2, $3::jsonb)", [
      WA,
      foreign,
      await args(foreign, { expected_due_at: "2030-01-01T00:00:00.000Z" }),
    ]);
    expect(answered.error?.code).toBe("42501");
  });

  it("an Editor who is not the author is refused for an admitted target, and allowed before admission", async () => {
    const admitted = await plant({ scheduleState: "in_progress", op: { state: "pending" } });
    expect((await reschedule(OTHER_EDITOR, admitted.variant)).error?.code).toBe("42501");
    expect(await opState(admitted.op as string)).toEqual({ state: "pending", effect: "none" });
    const early = await plant();
    expect((await reschedule(OTHER_EDITOR, early.variant)).error).toBeUndefined();
  });

  it("an Owner who is not the author may move an admitted target", async () => {
    const admitted = await plant({ scheduleState: "in_progress", op: { state: "pending" } });
    expect((await reschedule(OWNER, admitted.variant)).error).toBeUndefined();
    expect((await opState(admitted.op as string)).state).toBe("cancelled");
  });
});

describe("the claim release keeps the queue only when asked", () => {
  const release = (post: string, keep?: boolean) =>
    admin((client) =>
      client.query(
        keep === undefined
          ? "SELECT app.release_queue_slot($1, $2, '{}'::uuid[])"
          : "SELECT app.release_queue_slot($1, $2, '{}'::uuid[], $3)",
        keep === undefined ? [WA, post] : [WA, post, keep],
      ),
    );
  const postOf = async (id: string) =>
    (await rows("SELECT queue_id, queue_slot_at FROM app.posts WHERE id = $1", [id]))[0];

  it("without the flag it takes the post out of the queue, as before", async () => {
    const target = await plant();
    await claim(target.post, [target.variant]);
    await rows("UPDATE app.post_variants SET schedule_state = 'draft' WHERE id = $1", [target.variant]);
    await release(target.post);
    expect(await postOf(target.post)).toEqual({ queue_id: null, queue_slot_at: null });
    expect(await claimsOf(target.post)).toBe(0);
  });

  it("with the flag it frees the claim and the slot and keeps queue_id", async () => {
    const target = await plant();
    const queueId = await claim(target.post, [target.variant]);
    await rows("UPDATE app.post_variants SET schedule_state = 'draft' WHERE id = $1", [target.variant]);
    await release(target.post, true);
    expect(await postOf(target.post)).toEqual({ queue_id: queueId, queue_slot_at: null });
    expect(await claimsOf(target.post)).toBe(0);
  });
});

describe("the nightly zone recompute", () => {
  it("moves the claim with its slot to the new instant and takes the post lock before the variant", async () => {
    const target = await plant();
    await claim(target.post, [target.variant]);
    const [current] = await rows("SELECT due_at FROM app.post_variants WHERE id = $1", [target.variant]);
    const now = { due_at: current?.due_at as Date };
    const blocker = new Client({ connectionString: withDatabase(env.adminUrl, db.name) });
    await blocker.connect();
    try {
      await blocker.query("BEGIN");
      await blocker.query("SELECT 1 FROM app.posts WHERE id = $1 FOR NO KEY UPDATE", [target.post]);
      const job: TenantCtx = { principalKind: "job", principalId: randomUUID(), jobPurpose: "maintenance" };
      const client = await openTx(db.pool("worker"), job);
      try {
        await client.query("SET LOCAL lock_timeout = '300ms'");
        const moved = new Date(now.due_at.getTime() + 3_600_000).toISOString();
        const locked = await client
          .query("SELECT app.zone_recompute_apply($1, $2, $3, $4)", [
            WA,
            target.variant,
            now.due_at.toISOString(),
            moved,
          ])
          .then(
            () => undefined,
            (error: { code?: string }) => error.code,
          );
        expect(locked).toBe("55P03");
      } finally {
        await client.query("ROLLBACK");
        client.release();
      }
    } finally {
      await blocker.query("ROLLBACK");
      await blocker.end();
    }
    const job: TenantCtx = { principalKind: "job", principalId: randomUUID(), jobPurpose: "maintenance" };
    const moved = new Date(now.due_at.getTime() + 3_600_000).toISOString();
    const applied = await exec(
      job,
      "SELECT app.zone_recompute_apply($1, $2, $3, $4) AS applied",
      [WA, target.variant, now.due_at.toISOString(), moved],
      "worker",
    );
    expect(applied.rows[0]?.applied).toBe(true);
    const claims = await rows("SELECT slot_at FROM app.queue_slot_claims WHERE post_id = $1", [target.post]);
    expect(claims.map((row) => (row.slot_at as Date).toISOString())).toEqual([moved]);
    const [held] = await rows("SELECT queue_slot_at FROM app.posts WHERE id = $1", [target.post]);
    expect(held?.queue_slot_at).toEqual(new Date(moved));
  });
});
