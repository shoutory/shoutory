import { describe, expect, it } from "vitest";
import type { TenantCtx } from "../../src/context/with-tenant.js";
import { approvalDb, FACTS, IP, LEDGER, requestId, SCHEDULE } from "../support/approval-db.js";
import { freshWorkspace, plantChannel, plantPost, plantRequest, seat } from "../support/approval-seed.js";
import {
  answersOf,
  approvedByClient,
  clientApproves,
  closeAll,
  force,
  type HeldWorld,
  HOLD,
  hold,
  holdParams,
  markHeld,
  markOf,
  operationsOf,
  queuedBehind,
  RELEASE,
  release,
  said,
  statesOf,
} from "../support/hold-seed.js";
import { keySeat, plantKey, snapshotHash } from "../support/key-seed.js";
import { U } from "../support/members-seed.js";
import { openPortalTx, plantContact, plantGrant, portalCtx, portalExec } from "../support/portal-seed.js";
import { openTx } from "../support/race.js";

// A client puts an approved post on hold: who may, what it cancels, what it beats in a race, and how it ends.
const t = approvalDb();

const CONFIRMED = `SELECT * FROM app.post_schedule($1, $2, $4::uuid[], '2099-07-01 10:00', 'UTC',
  '2099-07-01T10:00:00Z', false, $3, NULL, confirm_hold_release => true)`;
const notesOf = (w: HeldWorld) =>
  t.rows("SELECT body FROM app.content_comments WHERE post_id = $1", [w.post]);
const notSent = async (w: HeldWorld) => ({
  held: (await markOf(t, w.variant)).held_at !== null,
  operations: await statesOf(t, w.variant),
});

interface Caller {
  ctx: TenantCtx;
  review: boolean;
  ws: string;
}
const asClient = (ws: string, grant: string): Caller => ({ ctx: portalCtx(ws, grant), review: true, ws });
const asMember = (ctx: TenantCtx, ws: string): Caller => ({ ctx, review: false, ws });

const otherClient = async (w: HeldWorld) =>
  t.admin(async (admin) => {
    const contact = await plantContact(admin, w.ws);
    const planted = await plantPost(admin, w.ws);
    const items = [{ post: planted.post, version: planted.version }];
    return asClient(w.ws, (await plantGrant(admin, w.ws, contact, { items })).grant);
  });
const otherWorkspace = async (w: HeldWorld) =>
  t.admin(async (admin) => {
    const ws = await freshWorkspace(admin);
    const contact = await plantContact(admin, ws);
    return asClient(w.ws, (await plantGrant(admin, ws, contact, {})).grant);
  });
const expired = async (w: HeldWorld) => {
  await t.rows("UPDATE app.portal_grants SET expires_at = now() - interval '1 minute' WHERE id = $1", [
    w.client.grant,
  ]);
  return asClient(w.ws, w.client.grant);
};
const aKey = async (w: HeldWorld) =>
  t.admin(async (admin) => {
    const key = await plantKey(admin, { createdBy: U.editor, workspaces: [w.ws] });
    return asMember(keySeat(key, w.ws), w.ws);
  });

describe("who may put a post on hold", () => {
  it("the client who approved it, with the note shown to the client and the hold in the audit log", async () => {
    const w = await approvedByClient(t);
    const answer = await hold(t, w, "wait for the new price");
    expect(answer.error?.message).toBeUndefined();
    expect(await markOf(t, w.variant)).toMatchObject({ state: "scheduled", held_by: w.client.contact });
    expect(
      await t.rows("SELECT visibility, author_kind, body FROM app.content_comments WHERE post_id = $1", [
        w.post,
      ]),
    ).toEqual([{ visibility: "client", author_kind: "portal", body: "wait for the new price" }]);
    expect(
      await t.rows("SELECT 1 FROM app.audit_logs WHERE workspace_id = $1 AND action = 'post.held'", [w.ws]),
    ).toHaveLength(1);
    expect((await t.rows("SELECT status FROM app.posts WHERE id = $1", [w.post]))[0]?.status).toBe(
      "scheduled",
    );
  });

  it.each<[string, (w: HeldWorld) => Promise<Caller>]>([
    ["another client", otherClient],
    ["a client who did not approve", async (w) => asClient(w.ws, w.bystander.grant)],
    ["a client whose link expired", expired],
    ["a client of another workspace", otherWorkspace],
    ["a member", async (w) => asMember(seat(U.editor, w.ws), w.ws)],
    ["an API key", aKey],
  ])("is refused to %s", async (_who, make) => {
    const w = await approvedByClient(t);
    const caller = await make(w);
    const params = holdParams({ ...w, ws: caller.ws });
    const answer = caller.review
      ? await portalExec(t.pool("app"), caller.ctx, "review", HOLD, params)
      : await t.exec(caller.ctx, HOLD, params);
    expect(answer.error?.code).toBe("42501");
    expect((await markOf(t, w.variant)).held_at).toBeNull();
  });

  it.each<[string, (w: HeldWorld) => TenantCtx, "app" | "worker"]>([
    ["the app role", (w) => seat(U.editor, w.ws), "app"],
    ["the worker role", () => LEDGER, "worker"],
  ])("%s cannot write the hold mark", async (_who, ctx, pool) => {
    const w = await approvedByClient(t);
    const answer = await t.exec(
      ctx(w),
      "UPDATE app.post_variants SET held_at = now() WHERE workspace_id = $1 AND id = $2",
      [w.ws, w.variant],
      pool,
    );
    expect(answer.error?.code).toBe("42501");
  });
});

// The variant state the ledger gives a target whose operation is in this state.
const VARIANT_OF: Record<string, string> = {
  paused: "held",
  blocked_reconnect: "held",
  needs_human: "held",
  published: "settled",
  failed: "settled",
  missed: "settled",
};

async function admitted(channels = 1): Promise<HeldWorld> {
  const w = await approvedByClient(t, { dueInSeconds: 200, channels });
  await t.admit();
  for (const variant of w.variants) expect(await statesOf(t, variant)).toEqual(["pending"]);
  return w;
}

const EFFECT_OF: Record<string, string> = {
  processing: "possible",
  dispatching: "possible",
  provider_accepted: "possible",
  unknown_external_state: "possible",
  reconciling: "possible",
  unverified: "possible",
  published: "confirmed",
};

async function putIn(
  w: HeldWorld,
  state: string,
  effect = EFFECT_OF[state] ?? "none",
  variant = w.variant,
): Promise<void> {
  await force(
    t,
    `UPDATE app.operations SET state = $2, effect = $3,
       blocked_since = CASE WHEN $2 = 'blocked_reconnect' THEN now() END,
       reason_code = CASE WHEN $2 = 'blocked_reconnect' THEN 'pending' END
     WHERE variant_id = $1`,
    [variant, state, effect],
  );
  await force(t, "UPDATE app.post_variants SET schedule_state = $2 WHERE id = $1", [
    variant,
    VARIANT_OF[state] ?? "in_progress",
  ]);
}

describe("what a hold does with the operation that was admitted", () => {
  it.each(["pending", "retry_wait", "paused", "blocked_reconnect"])(
    "%s: cancelled, and the variant stays scheduled and marked",
    async (state) => {
      const w = await admitted();
      await putIn(w, state);
      const answer = await hold(t, w);
      expect(answer.error?.message).toBeUndefined();
      expect(answersOf(answer)).toEqual({ [w.variant]: "held" });
      expect(await notSent(w)).toEqual({ held: true, operations: ["cancelled"] });
      expect((await markOf(t, w.variant)).state).toBe("scheduled");
    },
  );

  it.each<[string, string, string]>([
    ["claimed", "none", "already_being_sent"],
    ["processing", "possible", "already_being_sent"],
    ["dispatching", "possible", "already_being_sent"],
    ["provider_accepted", "possible", "already_being_sent"],
    ["unknown_external_state", "possible", "already_being_sent"],
    ["reconciling", "possible", "already_being_sent"],
    ["unverified", "possible", "already_being_sent"],
    ["needs_human", "possible", "already_being_sent"],
    ["needs_human", "none", "hold_not_possible"],
    ["published", "confirmed", "hold_not_possible"],
    ["failed", "none", "hold_not_possible"],
    ["missed", "none", "hold_not_possible"],
  ])("%s with effect %s: refused %s, and no note is written", async (state, effect, refusal) => {
    const w = await admitted();
    await putIn(w, state, effect);
    const answer = await hold(t, w);
    expect(said(answer)).toContain(refusal);
    expect(await notSent(w)).toEqual({ held: false, operations: [state] });
    expect(await notesOf(w)).toEqual([]);
  });

  it("a post returned to draft is refused hold_not_possible", async () => {
    const w = await approvedByClient(t);
    await t.exec(seat(U.editor, w.ws), "SELECT app.post_unschedule($1, $2, NULL)", [w.ws, w.post]);
    expect(said(await hold(t, w))).toContain("hold_not_possible");
    expect((await markOf(t, w.variant)).held_at).toBeNull();
    expect(await notesOf(w)).toEqual([]);
  });

  it("a deleted post is refused hold_not_possible", async () => {
    const w = await approvedByClient(t);
    await t.rows("UPDATE app.posts SET deleted_at = now() WHERE id = $1", [w.post]);
    expect(said(await hold(t, w))).toContain("hold_not_possible");
    expect((await markOf(t, w.variant)).held_at).toBeNull();
    expect(await notesOf(w)).toEqual([]);
  });
});

type Arrange = (w: HeldWorld, variant: string) => Promise<unknown>;
const stays: Arrange = async () => undefined;
const claimed: Arrange = (w, variant) => putIn(w, "claimed", "none", variant);
const published: Arrange = (w, variant) => putIn(w, "published", "confirmed", variant);
const onHold: Arrange = (w, variant) => t.admin((admin) => markHeld(admin, variant, w.client.contact));

async function twoChannels(first: Arrange, second: Arrange) {
  const w = await admitted(2);
  const [one, two] = w.variants as [string, string];
  await first(w, one);
  await second(w, two);
  return { w, one, two };
}

describe("a post on two channels", () => {
  it("holds the one that waits and says the other is being sent", async () => {
    const { w, one, two } = await twoChannels(stays, claimed);
    const answer = await hold(t, w, "not this week");
    expect(answer.error?.message).toBeUndefined();
    expect(answersOf(answer)).toEqual({ [one]: "held", [two]: "already_being_sent" });
    expect((await markOf(t, one)).held_at).not.toBeNull();
    expect((await markOf(t, two)).held_at).toBeNull();
    expect(await statesOf(t, one)).toEqual(["cancelled"]);
    expect(await statesOf(t, two)).toEqual(["claimed"]);
    expect(await notesOf(w)).toEqual([{ body: "not this week" }]);
  });

  it.each<[string, string, string, Arrange, Arrange]>([
    ["being sent", "on hold", "already_being_sent", claimed, onHold],
    ["being sent", "published", "already_being_sent", claimed, published],
    ["on hold", "published", "already_on_hold", onHold, published],
  ])("one channel %s and one %s: refused %s", async (_one, _two, refusal, first, second) => {
    const { w } = await twoChannels(first, second);
    expect(said(await hold(t, w))).toContain(refusal);
    expect(await notesOf(w)).toEqual([]);
  });
});

describe("the note of a hold", () => {
  it.each<[string, string | null]>([
    ["no", null],
    ["a blank", "   "],
    ["a too long", "n".repeat(2001)],
  ])("%s note is refused and nothing is held", async (_title, note) => {
    const w = await approvedByClient(t);
    expect((await hold(t, w, note)).error?.code).toBe("22023");
    expect((await markOf(t, w.variant)).held_at).toBeNull();
    expect(await notesOf(w)).toEqual([]);
  });

  it("is measured after trimming", async () => {
    const w = await approvedByClient(t);
    expect((await hold(t, w, `  ${"n".repeat(2000)}  `)).error?.message).toBeUndefined();
    expect(await notesOf(w)).toEqual([{ body: "n".repeat(2000) }]);
  });
});

describe("a hold while a later step is open", () => {
  const MEMBER_DECIDE = "SELECT * FROM app.decide_approval_step($1, $2, 'approve', NULL, $3::jsonb, $4, $5)";

  it("marks the waiting variant, and the last approval sends nothing until the release", async () => {
    const w = await approvedByClient(t, { dueInSeconds: 200, laterStep: true });
    expect((await hold(t, w)).error?.message).toBeUndefined();
    expect(await markOf(t, w.variant)).toMatchObject({ state: "needs_approval", held_by: w.client.contact });
    const approve = await t.exec(seat(U.approver, w.ws), MEMBER_DECIDE, [
      w.ws,
      w.request,
      FACTS,
      requestId(),
      IP,
    ]);
    expect(approve.error?.message).toBeUndefined();
    await t.admit();
    expect(await statesOf(t, w.variant)).toEqual([]);
    expect((await release(t, w)).error?.message).toBeUndefined();
    await t.admit();
    expect(await statesOf(t, w.variant)).toEqual(["pending"]);
  });
});

const CLAIM = "SELECT id FROM app.claim_operations('publish.approval-floor', 100, 'hold-test')";
const ADMIT = "SELECT * FROM app.admit_due_targets(500, $1::jsonb)";
const holdTx = (w: HeldWorld) => openPortalTx(t.pool("app"), portalCtx(w.ws, w.client.grant));
const ledgerTx = () => openTx(t.pool("worker"), LEDGER);
const dueNow = (w: HeldWorld) =>
  force(t, "UPDATE app.operations SET due_at = now(), next_attempt_at = now() WHERE variant_id = $1", [
    w.variant,
  ]);

describe("a hold at once with the ledger", () => {
  it("hold first: admission skips the variant before and after the commit", async () => {
    const w = await approvedByClient(t, { dueInSeconds: 200 });
    const client = await holdTx(w);
    try {
      await client.query(HOLD, holdParams(w));
      await t.admit();
      await client.query("COMMIT");
    } finally {
      await closeAll(client);
    }
    await t.admit();
    expect(await notSent(w)).toEqual({ held: true, operations: [] });
  });

  it("admission first: the hold waits and cancels what was admitted", async () => {
    const w = await approvedByClient(t, { dueInSeconds: 200 });
    const [ledger, client] = [await ledgerTx(), await holdTx(w)];
    try {
      await ledger.query(ADMIT, [FACTS]);
      expect(await queuedBehind(t, ledger, client, HOLD, holdParams(w))).toEqual({
        error: undefined,
        waited: true,
      });
    } finally {
      await closeAll(ledger, client);
    }
    expect(await notSent(w)).toEqual({ held: true, operations: ["cancelled"] });
  });
});

describe("a hold at once with a claim or a sweep", () => {
  it("claim first: the hold waits and is refused as already being sent", async () => {
    const w = await admitted();
    await dueNow(w);
    const [ledger, client] = [await ledgerTx(), await holdTx(w)];
    try {
      await ledger.query(CLAIM);
      const ended = await queuedBehind(t, ledger, client, HOLD, holdParams(w));
      expect(ended.error).toContain("already_being_sent");
      expect(ended.waited).toBe(true);
    } finally {
      await closeAll(ledger, client);
    }
    expect(await notSent(w)).toEqual({ held: false, operations: ["claimed"] });
  });

  it("hold first: the claim takes nothing of it before or after the commit", async () => {
    const w = await admitted();
    await dueNow(w);
    const [operation] = await operationsOf(t, w.variant);
    const [client, ledger] = [await holdTx(w), await ledgerTx()];
    try {
      await client.query(HOLD, holdParams(w));
      const during = await ledger.query(CLAIM);
      expect(during.rows.map((row) => row.id)).not.toContain(operation?.id);
      await ledger.query("COMMIT");
      await client.query("COMMIT");
    } finally {
      await closeAll(client, ledger);
    }
    const after = await t.exec(LEDGER, CLAIM, [], "worker");
    expect(after.rows.map((row) => row.id)).not.toContain(operation?.id);
    expect(await notSent(w)).toEqual({ held: true, operations: ["cancelled"] });
  });

  it("a sweep from blocked_reconnect to pending in flight: the hold waits and still cancels", async () => {
    const w = await admitted();
    await putIn(w, "blocked_reconnect");
    const sweep = await t.adminPool().connect();
    const client = await holdTx(w);
    try {
      await sweep.query("BEGIN");
      await sweep.query("SET LOCAL session_replication_role = replica");
      await sweep.query(
        `UPDATE app.operations SET state = 'pending', blocked_since = NULL, reason_code = NULL
         WHERE variant_id = $1`,
        [w.variant],
      );
      expect(await queuedBehind(t, sweep, client, HOLD, holdParams(w))).toEqual({
        error: undefined,
        waited: true,
      });
    } finally {
      await closeAll(sweep, client);
    }
    expect(await notSent(w)).toEqual({ held: true, operations: ["cancelled"] });
  });
});

async function heldPost(o: Parameters<typeof approvedByClient>[1] = {}): Promise<HeldWorld> {
  const w = await approvedByClient(t, o);
  const answer = await hold(t, w);
  expect(answer.error?.message).toBeUndefined();
  return w;
}
const onVariant = (w: HeldWorld, set: string) =>
  force(t, `UPDATE app.post_variants SET ${set} WHERE id = $1`, [w.variant]);
const onGrant = (w: HeldWorld, set: string) =>
  force(t, `UPDATE app.approval_grants SET ${set} WHERE variant_id = $1`, [w.variant]);
const grantsOf = (w: HeldWorld) =>
  t.rows("SELECT id FROM app.approval_grants WHERE variant_id = $1 ORDER BY id", [w.variant]);

const memberTx = (w: HeldWorld) => openTx(t.pool("app"), seat(U.editor, w.ws));

describe("a release at once with a hold", () => {
  const answers = (w: HeldWorld, rows: Record<string, unknown>[]) =>
    answersOf({ rows } as unknown as Parameters<typeof answersOf>[0])[w.variant];

  it("release first: the hold waits, holds the post again and says so", async () => {
    const w = await heldPost();
    const [member, client] = [await memberTx(w), await holdTx(w)];
    let told: Record<string, unknown>[] = [];
    try {
      const released = await member.query(RELEASE, [w.ws, w.post]);
      expect(released.rows[0]?.post_release).toEqual([w.variant]);
      expect(
        await queuedBehind(t, member, client, HOLD, holdParams(w), (rows) => {
          told = rows;
        }),
      ).toEqual({ error: undefined, waited: true });
    } finally {
      await closeAll(member, client);
    }
    expect(answers(w, told)).toBe("held");
    expect(await notSent(w)).toMatchObject({ held: true });
  });

  it("hold first: the release that waited lifts what the hold had just answered for", async () => {
    const w = await approvedByClient(t, { channels: 2 });
    const [one, two] = w.variants as [string, string];
    await t.admin((admin) => markHeld(admin, one, w.client.contact));
    const [client, member] = [await holdTx(w), await memberTx(w)];
    let lifted: Record<string, unknown>[] = [];
    try {
      const told = await client.query(HOLD, holdParams(w));
      expect(answersOf(told as unknown as Parameters<typeof answersOf>[0])).toEqual({
        [one]: "already_on_hold",
        [two]: "held",
      });
      expect(
        await queuedBehind(t, client, member, RELEASE, [w.ws, w.post], (rows) => {
          lifted = rows;
        }),
      ).toEqual({ error: undefined, waited: true });
    } finally {
      await closeAll(client, member);
    }
    expect(lifted[0]?.post_release).toEqual([...w.variants].sort());
    for (const variant of [one, two]) expect((await markOf(t, variant)).held_at).toBeNull();
  });
});

describe("releasing a held post", () => {
  it.each<[string, (w: HeldWorld) => Promise<unknown>]>([
    ["its time has passed", (w) => onVariant(w, "due_at = now() - interval '1 minute'")],
    ["it was publish now", (w) => onVariant(w, "publish_now = true")],
    [
      "it is a draft",
      (w) => t.exec(seat(U.editor, w.ws), "SELECT app.post_unschedule($1, $2, NULL)", [w.ws, w.post]),
    ],
    ["its approval was used", (w) => onGrant(w, "consumed_at = now()")],
    ["its approval was revoked", (w) => onGrant(w, "revoked_at = now(), revoke_reason = 'superseded'")],
  ])("is refused pick_new_time when %s", async (_title, change) => {
    const w = await heldPost();
    await change(w);
    expect(said(await release(t, w))).toContain("pick_new_time");
    expect((await markOf(t, w.variant)).held_at).not.toBeNull();
  });

  it("is refused to a Viewer, and the post stays held", async () => {
    const w = await heldPost();
    expect((await release(t, w, seat(U.viewer, w.ws))).error?.code).toBe("42501");
    expect((await markOf(t, w.variant)).held_at).not.toBeNull();
  });

  it("sends the approved version once, on the approval the client's decision made", async () => {
    const w = await heldPost({ dueInSeconds: 200 });
    const before = await grantsOf(w);
    expect((await release(t, w)).error?.message).toBeUndefined();
    expect(await markOf(t, w.variant)).toMatchObject({ state: "scheduled", held_at: null, held_by: null });
    expect(await grantsOf(w)).toEqual(before);
    await t.admit();
    await t.admit();
    const sent = await operationsOf(t, w.variant);
    expect(sent.map((op) => [op.state, op.approval_grant_id])).toEqual([["pending", before[0]?.id]]);
  });
});

const newText = (w: HeldWorld) =>
  JSON.stringify({
    version: 1,
    draft: {
      variants: [
        {
          channel_id: w.channel,
          locale: null,
          post_type: "text",
          text: "a changed text",
          parts: [],
          settings: {},
          media: [],
        },
      ],
    },
    resolved: { variants: [] },
    media: {},
    manifestDigest: {},
  });
async function edit(w: HeldWorld): Promise<string> {
  const answer = await t.exec(
    seat(U.editor, w.ws),
    "SELECT * FROM app.post_save($1, $2, $3, $4::jsonb, $5)",
    [w.ws, w.post, w.version, newText(w), snapshotHash(`held-${w.post}`)],
  );
  expect(answer.error?.message).toBeUndefined();
  return answer.rows[0]?.version_id as string;
}

describe("a held post whose text changed", () => {
  it("is refused held_has_changes by the release, and stays held", async () => {
    const w = await heldPost();
    await edit(w);
    expect(said(await release(t, w))).toContain("held_has_changes");
    expect((await markOf(t, w.variant)).held_at).not.toBeNull();
  });

  it("is scheduled again only with confirm, which lifts the hold", async () => {
    const w = await heldPost();
    const version = await edit(w);
    const editor = seat(U.editor, w.ws);
    const plain = await t.exec(editor, SCHEDULE, [w.ws, w.post, null, version]);
    expect(said(plain)).toContain("held_by_client");
    const confirmed = await t.exec(editor, CONFIRMED, [w.ws, w.post, version, null]);
    expect(confirmed.error?.message).toBeUndefined();
    expect((await markOf(t, w.variant)).held_at).toBeNull();
  });
});

describe("releasing a post held on two channels", () => {
  const onePassed = async () => {
    const w = await heldPost({ channels: 2 });
    const [one, two] = w.variants as [string, string];
    await force(t, "UPDATE app.post_variants SET due_at = now() - interval '1 minute' WHERE id = $1", [two]);
    return { w, one, two };
  };

  it("is refused whole when the time of one has passed", async () => {
    const { w, one, two } = await onePassed();
    expect(said(await release(t, w))).toContain("pick_new_time");
    expect((await markOf(t, one)).held_at).not.toBeNull();
    expect((await markOf(t, two)).held_at).not.toBeNull();
  });

  it("confirm lifts only the named channel, and the rest is then released", async () => {
    const { w, one, two } = await onePassed();
    const args = [w.ws, w.post, w.version, [two]];
    const confirmed = await t.exec(seat(U.editor, w.ws), CONFIRMED, args);
    expect(confirmed.error?.message).toBeUndefined();
    expect((await markOf(t, two)).held_at).toBeNull();
    expect((await markOf(t, one)).held_at).not.toBeNull();
    expect((await release(t, w)).error?.message).toBeUndefined();
    expect((await markOf(t, one)).held_at).toBeNull();
  });
});

async function withPublishedFirstPart(): Promise<HeldWorld> {
  const w = await admitted();
  await force(
    t,
    "UPDATE app.operations SET state = 'published', effect = 'confirmed', settled_at = now() WHERE variant_id = $1",
    [w.variant],
  );
  await onVariant(w, "schedule_state = 'in_progress', published_at = now()");
  return w;
}

describe("what a hold covers", () => {
  it("a thread whose first part is out is refused as already being sent", async () => {
    const w = await withPublishedFirstPart();
    expect(said(await hold(t, w))).toContain("already_being_sent");
    expect((await markOf(t, w.variant)).held_at).toBeNull();
  });

  it("a channel added after the approved version is not marked", async () => {
    const w = await approvedByClient(t);
    const added = await t.admin(async (admin) => {
      const channel = await plantChannel(admin, w.ws);
      const made = await admin.query(
        `INSERT INTO app.post_variants (workspace_id, post_id, channel_id, schedule_state)
         VALUES ($1, $2, $3, 'draft') RETURNING id`,
        [w.ws, w.post, channel],
      );
      return made.rows[0].id as string;
    });
    expect((await hold(t, w)).error?.message).toBeUndefined();
    expect((await markOf(t, w.variant)).held_at).not.toBeNull();
    expect((await markOf(t, added)).held_at).toBeNull();
  });

  it("a second hold is refused as already on hold and changes nothing", async () => {
    const w = await heldPost();
    const first = await markOf(t, w.variant);
    expect(said(await hold(t, w, "again"))).toContain("already_on_hold");
    expect(await markOf(t, w.variant)).toEqual(first);
  });
});

const deactivate = async (w: HeldWorld) => {
  const answer = await t.exec(
    seat(U.owner, w.ws),
    "SELECT * FROM app.deactivate_approval_policy($1, $2, $3)",
    [w.ws, 1, true],
  );
  expect(answer.error?.message).toBeUndefined();
};
const approveAgain = async (w: HeldWorld) => {
  const version = await edit(w);
  const [open] = await t.rows("SELECT id FROM app.approval_requests WHERE post_id = $1 AND state = 'open'", [
    w.post,
  ]);
  const request =
    (open?.id as string | undefined) ??
    (await t.admin(async (admin) => {
      await admin.query("UPDATE app.post_variants SET schedule_state = 'needs_approval' WHERE id = $1", [
        w.variant,
      ]);
      const plan = [{ step_no: 1, kind: "portal", min_approvals: 1, contacts: [w.client.contact] }];
      return plantRequest(admin, w.ws, {
        planted: { post: w.post, version, variants: w.variants, channels: [w.channel] },
        policy: w.policy,
        plan: plan as never,
        cycle: 1,
      });
    }));
  await t.rows(
    `INSERT INTO app.client_review_items (workspace_id, grant_id, post_id, version_id, expires_at)
     SELECT $1, g.id, $2, $3, g.expires_at FROM app.portal_grants AS g WHERE g.id = $4
     ON CONFLICT DO NOTHING`,
    [w.ws, w.post, version, w.client.grant],
  );
  await clientApproves(t, w, request);
};
const erase = async (w: HeldWorld) => {
  await t.rows("DELETE FROM app.portal_contacts WHERE id = $1", [w.client.contact]);
};

const disconnect = async (w: HeldWorld) => {
  const answer = await t.exec(seat(U.owner, w.ws), "SELECT app.channel_disconnect($1, $2, $3, $4)", [
    w.ws,
    w.channel,
    requestId(),
    IP,
  ]);
  expect(answer.error?.message).toBeUndefined();
};

describe("what does not lift a hold", () => {
  it.each<[string, (w: HeldWorld) => Promise<void>]>([
    ["the approval policy is switched off", deactivate],
    ["the text changes and the client approves again", approveAgain],
    ["the client who held it is erased", erase],
    ["its channel is disconnected", disconnect],
  ])("%s", async (_title, change) => {
    const w = await heldPost({ dueInSeconds: 200 });
    await change(w);
    expect((await markOf(t, w.variant)).held_at).not.toBeNull();
    await t.admit();
    expect(await statesOf(t, w.variant)).toEqual([]);
  });
});
