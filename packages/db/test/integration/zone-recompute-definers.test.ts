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
import { markHeld } from "../support/hold-seed.js";
import { asUser, OA, seedMembers, U, WA, WB } from "../support/members-seed.js";
import { openTx } from "../support/race.js";

const env = readTestEnv();

let db: TestDatabase;
const admin = <T>(run: (client: Client) => Promise<T>) => withAdminClient(env, db.name, run);
const rows = (sql: string, params: unknown[] = []) =>
  admin(async (client) => (await client.query(sql, params)).rows);

const JOB: TenantCtx = { principalKind: "job", principalId: randomUUID(), jobPurpose: "maintenance" };
const USER = asUser(U.admin);
const PORTAL: TenantCtx = { principalKind: "portal", portalGrantId: randomUUID(), workspaceIds: [WA] };

interface Answer {
  rows?: Record<string, unknown>[];
  error?: { code?: string; message?: string } | undefined;
}
async function exec(ctx: TenantCtx, sql: string, params: unknown[] = [], pool = "worker"): Promise<Answer> {
  const client = await openTx(db.pool(pool as "worker"), ctx);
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
const asJob = (sql: string, params: unknown[] = []) => exec(JOB, sql, params);

let channelA = "";
let channelB = "";
beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
  await admin((client) => seedMembers(client));
  const made = async (workspace: string) =>
    (
      await rows(
        `INSERT INTO app.channels (workspace_id, provider_id, account_kind, provider_account_id, display_name, connection_state)
         VALUES ($1, 'zone-recompute', 'profile', $2, $2, 'connected') RETURNING id`,
        [workspace, randomUUID()],
      )
    )[0]?.id as string;
  channelA = await made(WA);
  channelB = await made(WB);
});
afterAll(() => db.drop());

interface Planted {
  workspace?: string;
  state?: string;
  /** Seconds from now: positive is the future. */
  dueIn?: number;
  publishNow?: boolean;
  operation?: "pending" | "published";
  postDeleted?: boolean;
  postArchived?: boolean;
  archivedWorkspace?: boolean;
}
// A workspace of its own that is archived, with a channel, so no other row is affected.
async function archivedWorkspace(): Promise<{ workspace: string; channel: string }> {
  const workspace = randomUUID();
  await rows(
    `INSERT INTO app.workspaces (id, organization_id, name, slug, archived_at)
     SELECT $1, organization_id, 'zr-archived', $2, now() FROM app.workspaces WHERE id = $3`,
    [workspace, `zr-${workspace}`, WA],
  );
  const [made] = await rows(
    `INSERT INTO app.channels (workspace_id, provider_id, account_kind, provider_account_id, display_name, connection_state)
     VALUES ($1, 'zone-recompute', 'profile', $2, $2, 'connected') RETURNING id`,
    [workspace, randomUUID()],
  );
  return { workspace, channel: made?.id as string };
}
async function plantVariant(o: Planted = {}): Promise<{ id: string; workspace: string; dueAt: Date }> {
  const own = o.archivedWorkspace ? await archivedWorkspace() : undefined;
  const workspace = own?.workspace ?? o.workspace ?? WA;
  const channel = own?.channel ?? (workspace === WA ? channelA : channelB);
  const [post] = await rows(
    `INSERT INTO app.posts (workspace_id, author_kind, author_id, status, deleted_at)
     VALUES ($1, 'user', $2, $3, CASE WHEN $4 THEN now() END) RETURNING id`,
    [workspace, U.editor, o.postArchived ? "archived" : "scheduled", o.postDeleted ?? false],
  );
  const [variant] = await rows(
    `INSERT INTO app.post_variants (workspace_id, post_id, channel_id, schedule_state, due_at, local_due, due_tz, publish_now)
     VALUES ($1, $2, $3, $4, now() + make_interval(secs => $5::float8), '2099-06-01 09:00', 'Europe/Berlin', $6)
     RETURNING id, due_at`,
    [workspace, post?.id, channel, o.state ?? "scheduled", o.dueIn ?? 86_400, o.publishNow ?? false],
  );
  if (o.operation !== undefined) await plantOperation(workspace, variant?.id as string, channel, o.operation);
  return { id: variant?.id as string, workspace, dueAt: variant?.due_at as Date };
}
async function plantOperation(
  workspace: string,
  variant: string,
  channel: string,
  state: string,
): Promise<void> {
  await admin(async (client) => {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query(
      `INSERT INTO app.operations (workspace_id, variant_id, channel_id, provider_id, queue, kind, state, effect,
         fencing_token, last_actor, idempotency_marker, requested_by, lease_seconds, due_at, next_attempt_at,
         lateness_deadline)
       VALUES ($1, $2, $3, 'zone-recompute', 'publish.zone-recompute', 'publish', $4, $5, 1, 'S', $6, $7, 60,
         now(), now(), now() + interval '2 hours')`,
      [
        workspace,
        variant,
        channel,
        state,
        state === "published" ? "confirmed" : "none",
        randomUUID(),
        U.editor,
      ],
    );
    await client.query("COMMIT");
  });
}
const dueOf = async (id: string) =>
  (
    await rows(
      "SELECT due_at, local_due::text AS local_due, due_tz, due_disambiguation FROM app.post_variants WHERE id = $1",
      [id],
    )
  )[0] as {
    due_at: Date;
    local_due: string;
    due_tz: string;
    due_disambiguation: string | null;
  };

const CANDIDATES = "SELECT * FROM app.zone_recompute_candidates($1, $2)";
const APPLY = "SELECT app.zone_recompute_apply($1, $2, $3, $4) AS applied";
const WRITE = "SELECT app.zone_rule_state_write($1)";
const READ = "SELECT app.zone_rule_state_read() AS rule";
const shifted = (from: Date) => new Date(from.getTime() + 3_600_000);
const RULE = "tz=2026e;icu=78.3;unicode=17.0";

describe("the zone recompute definers refuse every caller but a job", () => {
  const CALLS: [string, string, () => unknown[]][] = [
    ["zone_recompute_candidates", CANDIDATES, () => [null, 10]],
    ["zone_recompute_apply", APPLY, () => [WA, randomUUID(), new Date(), new Date()]],
    ["zone_rule_state_write", WRITE, () => [RULE]],
    ["zone_rule_state_read", READ, () => []],
  ];
  const PRINCIPALS: [string, TenantCtx][] = [
    ["a user", USER],
    ["a portal grant", PORTAL],
  ];
  for (const [who, ctx] of PRINCIPALS) {
    it.each(CALLS)(`%s refuses ${who}`, async (_name, sql, args) => {
      const answer = await exec(ctx, sql, args());
      expect(answer.error?.code).toBe("42501");
      expect(answer.error?.message).toMatch(/refused/);
    });
  }

  it.each(CALLS)(
    "%s is not executable by the application role, a job context included",
    async (_name, sql, args) => {
      const answer = await exec(JOB, sql, args(), "app");
      expect(answer.error?.code).toBe("42501");
      expect(answer.error?.message).toMatch(/permission denied/);
    },
  );
});

describe("the zone recompute definers answer a job the rows it must see", () => {
  it("the candidates list a future unadmitted target with its intent, and no target of a state the job may not touch", async () => {
    const idle = await plantVariant();
    const inProgress = await plantVariant({ state: "in_progress" });
    const past = await plantVariant({ dueIn: -600 });
    const waiting = await plantVariant({ state: "needs_approval" });
    const approved = await plantVariant({ state: "approved" });
    const answer = await asJob(CANDIDATES, [null, 500]);
    expect(answer.error).toBeUndefined();
    const found = (answer.rows ?? []).map((row) => row.variant_id);
    expect(found).toEqual(expect.arrayContaining([idle.id, waiting.id, approved.id]));
    expect(found).not.toContain(inProgress.id);
    expect(found).not.toContain(past.id);
    expect(answer.rows?.find((row) => row.variant_id === idle.id)).toMatchObject({
      workspace_id: WA,
      due_tz: "Europe/Berlin",
      due_disambiguation: null,
    });
  });
});

describe("the zone recompute candidates leave out what admission leaves out", () => {
  it("a deleted post, an archived post and an archived workspace have no candidate", async () => {
    const eligible = await plantVariant();
    const left = await Promise.all([
      plantVariant({ postDeleted: true }),
      plantVariant({ postArchived: true }),
      plantVariant({ archivedWorkspace: true }),
    ]);
    const found = ((await asJob(CANDIDATES, [null, 500])).rows ?? []).map((row) => row.variant_id);
    expect(found).toContain(eligible.id);
    for (const one of left) expect(found).not.toContain(one.id);
  });
});

describe("the zone recompute candidates come in pages", () => {
  it("two candidate pages cover every eligible target once and none twice, across two workspaces", async () => {
    const planted = await Promise.all([
      plantVariant(),
      plantVariant(),
      plantVariant({ workspace: WB }),
      plantVariant({ workspace: WB }),
      plantVariant(),
    ]);
    const everything = (await asJob(CANDIDATES, [null, 500])).rows ?? [];
    const keys = everything.map((row) => row.variant_id as string);
    expect(planted.every((one) => keys.includes(one.id))).toBe(true);

    const seen: string[] = [];
    let after: string | null = null;
    for (let pages = 0; pages < everything.length + 1; pages += 1) {
      const page: Record<string, unknown>[] = (await asJob(CANDIDATES, [after, 2])).rows ?? [];
      if (page.length === 0) break;
      expect(page.length).toBeLessThanOrEqual(2);
      seen.push(...page.map((row) => row.variant_id as string));
      after = page.at(-1)?.variant_id as string;
    }
    expect([...seen].sort()).toEqual([...keys].sort());
    expect(new Set(seen).size).toBe(seen.length);
    expect(new Set(everything.map((row) => row.workspace_id))).toEqual(new Set([WA, WB]));
  });
});

describe("the zone recompute definers apply and write", () => {
  it("an apply moves due_at once and keeps local_due, due_tz and the stored choice", async () => {
    const target = await plantVariant();
    await rows("UPDATE app.post_variants SET due_disambiguation = 'later' WHERE id = $1", [target.id]);
    const before = await dueOf(target.id);
    const moved = shifted(target.dueAt);
    const answer = await asJob(APPLY, [WA, target.id, target.dueAt, moved]);
    expect(answer.rows?.[0]?.applied).toBe(true);
    const after = await dueOf(target.id);
    expect(after.due_at.getTime()).toBe(moved.getTime());
    expect([after.local_due, after.due_tz, after.due_disambiguation]).toEqual([
      before.local_due,
      before.due_tz,
      "later",
    ]);
  });

  it("an apply moves a variant a client put on hold and keeps the hold", async () => {
    const target = await plantVariant();
    await admin((client) => markHeld(client, target.id, randomUUID()));
    const held = () =>
      rows("SELECT held_at, held_by_contact FROM app.post_variants WHERE id = $1", [target.id]);
    const before = await held();
    const moved = shifted(target.dueAt);
    const answer = await asJob(APPLY, [WA, target.id, target.dueAt, moved]);
    expect(answer.rows?.[0]?.applied).toBe(true);
    expect((await dueOf(target.id)).due_at.getTime()).toBe(moved.getTime());
    expect(await held()).toEqual(before);
  });

  it("the writer stores the rule string in the one row, and a second call replaces it", async () => {
    await asJob(WRITE, ["tz=old"]);
    await asJob(WRITE, [RULE]);
    const state = await rows("SELECT rule, checked_at IS NOT NULL AS stamped FROM app.zone_rule_state");
    expect(state).toEqual([{ rule: RULE, stamped: true }]);
  });

  it("the reader returns the stored string, and null when no row exists", async () => {
    await rows("DELETE FROM app.zone_rule_state");
    expect((await asJob(READ)).rows).toEqual([{ rule: null }]);
    await asJob(WRITE, [RULE]);
    expect((await asJob(READ)).rows).toEqual([{ rule: RULE }]);
  });
});

describe("an apply changes only the variant it is meant for", () => {
  it("an apply that names another workspace's variant changes nothing", async () => {
    const mine = await plantVariant();
    const theirs = await plantVariant({ workspace: WB });
    const moved = shifted(mine.dueAt);
    for (const [workspace, variant] of [
      [WB, mine.id],
      [WA, theirs.id],
    ] as const) {
      const answer = await asJob(APPLY, [workspace, variant, mine.dueAt, moved]);
      expect(answer.rows?.[0]?.applied).toBe(false);
    }
    expect((await dueOf(mine.id)).due_at.getTime()).toBe(mine.dueAt.getTime());
    expect((await dueOf(theirs.id)).due_at.getTime()).toBe(theirs.dueAt.getTime());
  });

  it("an apply against a due_at that has moved on changes nothing", async () => {
    const target = await plantVariant();
    const stale = new Date(target.dueAt.getTime() - 60_000);
    const answer = await asJob(APPLY, [WA, target.id, stale, shifted(target.dueAt)]);
    expect(answer.rows?.[0]?.applied).toBe(false);
    expect((await dueOf(target.id)).due_at.getTime()).toBe(target.dueAt.getTime());
  });

  const UNTOUCHABLE: [string, Planted][] = [
    ["in progress", { state: "in_progress" }],
    ["held", { state: "held" }],
    ["settled", { state: "settled" }],
    ["already past", { dueIn: -600 }],
    ["publish now", { publishNow: true }],
    ["with an operation still open", { operation: "pending" }],
    ["of a deleted post", { postDeleted: true }],
    ["of an archived post", { postArchived: true }],
    ["in an archived workspace", { archivedWorkspace: true }],
  ];
  it.each(UNTOUCHABLE)("a target %s is never moved", async (_what, planted) => {
    const target = await plantVariant(planted);
    const answer = await asJob(APPLY, [target.workspace, target.id, target.dueAt, shifted(target.dueAt)]);
    expect(answer.rows?.[0]?.applied).toBe(false);
    expect((await dueOf(target.id)).due_at.getTime()).toBe(target.dueAt.getTime());
  });

  it("a target whose only operation is terminal is moved", async () => {
    const target = await plantVariant({ operation: "published" });
    const answer = await asJob(APPLY, [WA, target.id, target.dueAt, shifted(target.dueAt)]);
    expect(answer.rows?.[0]?.applied).toBe(true);
  });
});

const LEDGER: TenantCtx = { principalKind: "job", principalId: randomUUID(), jobPurpose: "ledger" };
const EDITOR: TenantCtx = {
  ...asUser(U.editor),
  organizationId: OA,
  workspaceIds: [WA],
  writeWorkspaceId: WA,
};
const FACTS = {
  "zone-recompute": { margin_seconds: 300, lease_seconds: { publish: 60, edit: 60, delete: 60 } },
};
const admit = () =>
  exec(LEDGER, "SELECT * FROM app.admit_due_targets(500, $1::jsonb)", [JSON.stringify(FACTS)]);
const opsOf = async (variant: string) =>
  (await rows("SELECT state FROM app.operations WHERE variant_id = $1", [variant])).length;

interface Waiting {
  queue: string;
  post: string;
  variants: string[];
  due: Date;
  moved: Date;
}
async function pausedQueue(): Promise<string> {
  const [queue] = await rows(
    "INSERT INTO app.queues (workspace_id, name, tz, paused_at) VALUES ($1, $2, 'UTC', now()) RETURNING id",
    [WA, `paused-${randomUUID()}`],
  );
  return queue?.id as string;
}
// A post of a paused queue with a channel for every id, all due at one instant inside the admission margin once it has
// moved; `waits` says whether that instant is the post's queue slot, or a time somebody chose.
async function queuedPost(channels: string[], waits = true): Promise<Waiting> {
  const queue = await pausedQueue();
  const [post] = await rows(
    `INSERT INTO app.posts (workspace_id, author_kind, author_id, status, queue_id)
     VALUES ($1, 'user', $2, 'scheduled', $3) RETURNING id`,
    [WA, U.editor, queue],
  );
  const variants: string[] = [];
  for (const channel of channels) {
    const [variant] = await rows(
      `INSERT INTO app.post_variants (workspace_id, post_id, channel_id, schedule_state, due_at)
       VALUES ($1, $2, $3, 'scheduled', coalesce((SELECT due_at FROM app.post_variants WHERE post_id = $2 LIMIT 1),
         date_trunc('second', now()) + interval '100 seconds')) RETURNING id`,
      [WA, post?.id, channel],
    );
    variants.push(variant?.id as string);
  }
  const due = (await dueOf(variants[0] as string)).due_at;
  if (waits) {
    await rows("UPDATE app.posts SET queue_slot_at = $2 WHERE id = $1", [post?.id, due]);
    await claim(queue, due, post?.id as string);
  }
  return { queue, post: post?.id as string, variants, due, moved: new Date(due.getTime() + 100_000) };
}
const claim = (queue: string, at: Date, post: string) =>
  rows(
    "INSERT INTO app.queue_slot_claims (workspace_id, queue_id, slot_at, post_id) VALUES ($1, $2, $3, $4)",
    [WA, queue, at, post],
  );
const claimsOf = async (queue: string) =>
  (await rows("SELECT post_id, slot_at FROM app.queue_slot_claims WHERE queue_id = $1", [queue])).map(
    (row) => [row.post_id as string, (row.slot_at as Date).getTime()],
  );
const placeOf = async (post: string) => {
  const [row] = await rows("SELECT queue_id, queue_slot_at FROM app.posts WHERE id = $1", [post]);
  return [row?.queue_id as string | null, (row?.queue_slot_at as Date | null)?.getTime() ?? null];
};
const recompute = async (variant: string, from: Date, to: Date) =>
  (await asJob(APPLY, [WA, variant, from, to])).rows?.[0]?.applied;
async function secondChannel(): Promise<string> {
  const [made] = await rows(
    `INSERT INTO app.channels (workspace_id, provider_id, account_kind, provider_account_id, display_name, connection_state)
     VALUES ($1, 'zone-recompute', 'profile', $2, $2, 'connected') RETURNING id`,
    [WA, randomUUID()],
  );
  return made?.id as string;
}
async function plantGrant(variant: string): Promise<void> {
  await admin(async (client) => {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query(
      `INSERT INTO app.approval_grants (workspace_id, variant_id, request_id, kind, fingerprint, manifest_digest)
       VALUES ($1, $2, $3, 'publish', 'fingerprint-zone', 'digest-zone')`,
      [WA, variant, randomUUID()],
    );
    await client.query("COMMIT");
  });
}

describe("an apply to a post that waits at its queue slot", () => {
  it("moves the slot, its claim and every channel at it, so a paused queue still holds the post", async () => {
    const post = await queuedPost([channelA, await secondChannel()]);
    const [first, second] = post.variants as [string, string];
    await plantGrant(first);
    expect(await recompute(first, post.due, post.moved)).toBe(true);

    for (const variant of post.variants)
      expect((await dueOf(variant)).due_at.getTime()).toBe(post.moved.getTime());
    expect(await placeOf(post.post)).toEqual([post.queue, post.moved.getTime()]);
    expect(await claimsOf(post.queue)).toEqual([[post.post, post.moved.getTime()]]);
    // The call the job makes next for the other channel finds it already moved.
    expect(await recompute(second, post.due, post.moved)).toBe(false);
    await admit();
    expect([await opsOf(first), await opsOf(second)]).toEqual([0, 0]);

    await exec(EDITOR, "SELECT app.resume_queue($1, $2)", [WA, post.queue], "app");
    await admit();
    await admit();
    expect([await opsOf(first), await opsOf(second)]).toEqual([1, 1]);
    // The wall time and the zone did not change, so no approval is taken back.
    expect(await rows("SELECT revoked_at FROM app.approval_grants WHERE variant_id = $1", [first])).toEqual([
      { revoked_at: null },
    ]);
  });

  it("leaves another post's claim on the new instant to it, and both posts share the slot", async () => {
    const post = await queuedPost([channelA]);
    const [other] = await rows(
      `INSERT INTO app.posts (workspace_id, author_kind, author_id, status, queue_id)
       VALUES ($1, 'user', $2, 'scheduled', $3) RETURNING id`,
      [WA, U.editor, post.queue],
    );
    await claim(post.queue, post.moved, other?.id as string);
    expect(await recompute(post.variants[0] as string, post.due, post.moved)).toBe(true);
    expect(await placeOf(post.post)).toEqual([post.queue, post.moved.getTime()]);
    expect(await claimsOf(post.queue)).toEqual([[other?.id, post.moved.getTime()]]);
  });

  it("leaves a channel whose operation has not ended where it is", async () => {
    const busyChannel = await secondChannel();
    const post = await queuedPost([channelA, busyChannel]);
    const [first, busy] = post.variants as [string, string];
    await plantOperation(WA, busy, busyChannel, "pending");
    expect(await recompute(first, post.due, post.moved)).toBe(true);
    expect((await dueOf(busy)).due_at.getTime()).toBe(post.due.getTime());
    expect(await placeOf(post.post)).toEqual([post.queue, post.moved.getTime()]);
  });

  it("does not hold a time somebody chose, though the queue is paused", async () => {
    const post = await queuedPost([channelA], false);
    const [only] = post.variants as [string];
    expect(await recompute(only, post.due, post.moved)).toBe(true);
    await admit();
    expect(await opsOf(only)).toBe(1);
  });
});

describe("an apply to a queued post with a channel that waits for approval", () => {
  it("moves that channel with the slot, so the paused queue holds it once approved", async () => {
    const post = await queuedPost([channelA, await secondChannel()]);
    const [first, waiting] = post.variants as [string, string];
    await rows("UPDATE app.post_variants SET schedule_state = 'needs_approval' WHERE id = $1", [waiting]);
    expect(await recompute(first, post.due, post.moved)).toBe(true);
    expect((await dueOf(waiting)).due_at.getTime()).toBe(post.moved.getTime());

    await rows("UPDATE app.post_variants SET schedule_state = 'scheduled' WHERE id = $1", [waiting]);
    await admit();
    expect([await opsOf(first), await opsOf(waiting)]).toEqual([0, 0]);
  });
});

// A queued post under a paused queue with its second channel at a time of its own, away from the slot.
async function splitPost() {
  const post = await queuedPost([channelA, await secondChannel()]);
  const [atSlot, away] = post.variants as [string, string];
  const own = new Date(post.due.getTime() + 3_600_000);
  await rows("UPDATE app.post_variants SET due_at = $2 WHERE id = $1", [away, own]);
  return { ...post, atSlot, away, own };
}
const setState = (variant: string, state: string) =>
  rows("UPDATE app.post_variants SET schedule_state = $2 WHERE id = $1", [variant, state]);
type Split = Awaited<ReturnType<typeof splitPost>>;
const MOVERS: [string, (post: Split) => Promise<unknown>][] = [
  [
    "the nightly recompute",
    async (post) => expect(await recompute(post.away, post.own, new Date(+post.own + 100_000))).toBe(true),
  ],
  [
    "a person",
    async (post) => {
      const answer = await exec(
        EDITOR,
        "SELECT app.post_reschedule($1, $2, $3::jsonb)",
        [
          WA,
          post.away,
          JSON.stringify({
            variant_id: post.away,
            local_due: "2099-07-01T10:00",
            due_tz: "UTC",
            due_at: "2099-07-01T10:00:00Z",
            expected_due_at: post.own.toISOString(),
          }),
        ],
        "app",
      );
      expect(answer.error).toBeUndefined();
    },
  ],
];

describe("a channel that waits at its queue slot keeps it", () => {
  it.each(MOVERS.flatMap(([who, move]) => ["needs_approval", "approved"].map((state) => [state, who, move])))(
    "in %s, when %s moves the channel away from the slot",
    async (state, _who, move) => {
      const post = await splitPost();
      await setState(post.atSlot, state as string);
      await (move as (post: Split) => Promise<unknown>)(post);
      expect(await placeOf(post.post)).toEqual([post.queue, post.due.getTime()]);
      expect(await claimsOf(post.queue)).toEqual([[post.post, post.due.getTime()]]);

      await setState(post.atSlot, "scheduled");
      await admit();
      expect(await opsOf(post.atSlot)).toBe(0);
      await exec(EDITOR, "SELECT app.resume_queue($1, $2)", [WA, post.queue], "app");
      await admit();
      expect(await opsOf(post.atSlot)).toBe(1);
    },
  );

  it.each(["scheduled", "needs_approval"])(
    "and the slot is free when the last channel there leaves in %s",
    async (state) => {
      const post = await splitPost();
      await setState(post.atSlot, state);
      const answer = await exec(
        EDITOR,
        "SELECT app.post_unschedule($1, $2, $3)",
        [WA, post.post, [post.atSlot]],
        "app",
      );
      expect(answer.error).toBeUndefined();
      expect(await placeOf(post.post)).toEqual([null, null]);
      expect(await claimsOf(post.queue)).toEqual([]);
    },
  );
});

describe("the rule string moves only when the writer is called", () => {
  it("applying pages leaves the old string, so a crash before the writer repeats the run, and the writer moves it", async () => {
    await rows("DELETE FROM app.zone_rule_state");
    await rows(
      "INSERT INTO app.zone_rule_state (rule, checked_at) VALUES ('tz=old', now() - interval '1 day')",
    );
    const [first, second, third] = await Promise.all([plantVariant(), plantVariant(), plantVariant()]);
    const page = await asJob(CANDIDATES, [null, 2]);
    expect(page.rows).toHaveLength(2);
    for (const row of page.rows ?? []) {
      const at = row.due_at as Date;
      await asJob(APPLY, [row.workspace_id, row.variant_id, at, shifted(at)]);
    }
    const afterPage = await rows("SELECT rule FROM app.zone_rule_state");
    expect(afterPage).toEqual([{ rule: "tz=old" }]);

    // The next run lists the targets again from the start and finishes the rest.
    const again = await asJob(CANDIDATES, [null, 500]);
    const ids = new Set((again.rows ?? []).map((row) => row.variant_id));
    expect([first.id, second.id, third.id].every((id) => ids.has(id))).toBe(true);
    await asJob(WRITE, [RULE]);
    expect(await rows("SELECT rule FROM app.zone_rule_state")).toEqual([{ rule: RULE }]);
  });
});

describe("zone_rule_state is an instance table no application role reads or writes directly", () => {
  const STATEMENTS = [
    "INSERT INTO app.zone_rule_state (rule, checked_at) VALUES ('tz=planted', now())",
    "UPDATE app.zone_rule_state SET rule = 'tz=planted'",
    "DELETE FROM app.zone_rule_state",
  ];
  const CALLERS: [string, TenantCtx, string][] = [
    ["a user through the application role", USER, "app"],
    ["a job through the worker role", JOB, "worker"],
  ];
  for (const [who, ctx, pool] of CALLERS) {
    it.each(STATEMENTS)(`${who} is refused: %s`, async (sql) => {
      await rows(
        "DELETE FROM app.zone_rule_state; INSERT INTO app.zone_rule_state (rule, checked_at) VALUES ('tz=seed', now())",
      );
      const answer = await exec(ctx, sql, [], pool);
      expect(answer.error?.code).toBe("42501");
      expect(await rows("SELECT rule FROM app.zone_rule_state")).toEqual([{ rule: "tz=seed" }]);
    });
    it(`${who} sees no row`, async () => {
      await rows(
        "DELETE FROM app.zone_rule_state; INSERT INTO app.zone_rule_state (rule, checked_at) VALUES ('tz=seed', now())",
      );
      const answer = await exec(ctx, "SELECT rule FROM app.zone_rule_state", [], pool);
      expect(answer.rows ?? []).toEqual([]);
    });
  }
});

describe("the constraints of the schedule migration", () => {
  const validated = async (name: string) =>
    (await rows("SELECT convalidated FROM pg_constraint WHERE conname = $1", [name]))[0]?.convalidated;

  it("workspaces_avatar_fkey is validated", async () => {
    expect(await validated("workspaces_avatar_fkey")).toBe(true);
  });

  it("the fold choice check refuses a value that is not earlier or later", async () => {
    const planted = await plantVariant();
    await expect(
      rows("UPDATE app.post_variants SET due_disambiguation = 'sooner' WHERE id = $1", [planted.id]),
    ).rejects.toMatchObject({ code: "23514" });
  });
});
