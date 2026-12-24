import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { approvalDb, FACTS, LEDGER } from "../support/approval-db.js";
import {
  fingerprintOf,
  freshWorkspace,
  plantChannel,
  plantGrant,
  plantPolicy,
  plantRequest,
  seat,
} from "../support/approval-seed.js";
import { keySeat, plantKey } from "../support/key-seed.js";
import { U } from "../support/members-seed.js";
import { holdThenRace, openTx } from "../support/race.js";

// The security floor of resume: a target that is partially published continues from its first unpublished part, never
// republishes a part, and does so for every partial variant of the channel or for none.
const t = approvalDb();

const RESUME = "SELECT * FROM app.resume_target_parts($1, $2, $3)";

interface Part {
  state: string;
  effect: string;
}
const PUBLISHED: Part = { state: "published", effect: "confirmed" };
const FAILED: Part = { state: "failed", effect: "none" };
interface VariantPlan {
  locale: string | null;
  /** The parts that have an operation, from the root; the last is the one that stopped the thread. */
  parts: Part[];
  resumeCount?: number;
  covered?: "equal" | "changed";
}
interface World {
  ws: string;
  post: string;
  channel: string;
  version: string;
  variants: { id: string; locale: string | null; ops: string[] }[];
}

// A post whose frozen version has a root and two follow-ups, with each variant's operations planted as given.
async function world(
  plans: VariantPlan[] = [{ locale: null, parts: [PUBLISHED, FAILED] }],
  o: { channelState?: string; postStatus?: string } = {},
): Promise<World> {
  return t.admin(async (client) => {
    const ws = await freshWorkspace(client);
    const channel = await plantChannel(client, ws);
    if (o.channelState) {
      await client.query(
        "UPDATE app.channels SET connection_state = $3 WHERE workspace_id = $1 AND id = $2",
        [ws, channel, o.channelState],
      );
    }
    const post = (
      await client.query(
        "INSERT INTO app.posts (workspace_id, author_kind, author_id, status) VALUES ($1, 'user', $2, $3) RETURNING id",
        [ws, U.editor, o.postStatus ?? "partially_published"],
      )
    ).rows[0].id as string;
    const snapshot = {
      version: 1,
      draft: {
        variants: plans.map((plan) => ({
          channel_id: channel,
          locale: plan.locale,
          post_type: "text",
          text: "root",
          parts: [
            { kind: "thread_reply", text: "one" },
            { kind: "thread_reply", text: "two" },
          ],
          settings: {},
          media: [],
        })),
      },
      resolved: { variants: [], media: {}, manifestDigest: {} },
    };
    const version = (
      await client.query(
        `INSERT INTO app.post_versions (workspace_id, post_id, version_no, kind, snapshot, snapshot_hash, created_by)
         VALUES ($1, $2, 1, 'scheduled', $3::jsonb, decode(repeat('ab', 32), 'hex'), $4) RETURNING id`,
        [ws, post, JSON.stringify(snapshot), U.editor],
      )
    ).rows[0].id as string;
    const variants: World["variants"] = [];
    for (const plan of plans) variants.push(await plantVariant(client, ws, { post, channel, version }, plan));
    return { ws, post, channel, version, variants };
  });
}

type Client = Parameters<Parameters<typeof t.admin>[0]>[0];
async function plantVariant(
  client: Client,
  ws: string,
  at: { post: string; channel: string; version: string },
  plan: VariantPlan,
) {
  const id = (
    await client.query(
      `INSERT INTO app.post_variants (workspace_id, post_id, channel_id, locale, schedule_state, frozen_version_id,
         published_at, external_id)
       VALUES ($1, $2, $3, $4, 'settled', $5, now(), 'remote-0') RETURNING id`,
      [ws, at.post, at.channel, plan.locale, at.version],
    )
  ).rows[0].id as string;
  if (plan.resumeCount) {
    await client.query("UPDATE app.post_variants SET resume_count = $2 WHERE id = $1", [
      id,
      plan.resumeCount,
    ]);
  }
  const ops: string[] = [];
  await client.query("BEGIN");
  await client.query("SET LOCAL session_replication_role = replica");
  for (const [part, planted] of plan.parts.entries()) {
    ops.push(
      (
        await client.query(
          `INSERT INTO app.operations (workspace_id, variant_id, channel_id, provider_id, queue, kind, part_index, state,
             effect, fencing_token, last_actor, idempotency_marker, requested_by, lease_seconds, frozen_version_id,
             frozen_snapshot_hash, due_at, next_attempt_at, lateness_deadline, depends_on_operation_id, settled_at)
           VALUES ($1, $2, $3, 'approval-floor', 'publish.approval-floor', 'publish', $4, $5, $6, 1, 'S', $7, $8, 60,
             $9, decode(repeat('ab', 32), 'hex'), now() - interval '1 hour', now() - interval '1 hour',
             now() + interval '1 hour', $10, CASE WHEN $5 IN ('published', 'failed') THEN now() END) RETURNING id`,
          [
            ws,
            id,
            at.channel,
            part,
            planted.state,
            planted.effect,
            `plant-${randomUUID()}`,
            U.editor,
            at.version,
            ops[part - 1] ?? null,
          ],
        )
      ).rows[0].id as string,
    );
  }
  await client.query("COMMIT");
  if (plan.covered) await coverVariant(client, ws, at, id, ops[0] as string, plan.covered);
  return { id, locale: plan.locale, ops };
}

// The workspace has a policy, and the variant's grant was consumed by its part 0.
const policies = new Map<string, Awaited<ReturnType<typeof plantPolicy>>>();
async function coverVariant(
  client: Client,
  ws: string,
  at: { post: string; channel: string; version: string },
  variant: string,
  root: string,
  covered: "equal" | "changed",
) {
  const cover = policies.get(ws) ?? (await plantPolicy(client, ws));
  policies.set(ws, cover);
  const { policy, plan } = cover;
  const request = await plantRequest(client, ws, {
    planted: { post: at.post, version: at.version, variants: [variant], channels: [at.channel] },
    policy,
    plan,
    state: "approved",
  });
  const fingerprint =
    covered === "equal" ? await fingerprintOf(client, ws, variant) : "changed-since-approval";
  const grant = await plantGrant(client, ws, { request, variant, fingerprint });
  await client.query(
    "UPDATE app.approval_grants SET consumed_at = now(), consumed_by_operation_id = $3 WHERE workspace_id = $1 AND id = $2",
    [ws, grant, root],
  );
  return grant;
}

const resume = (w: World, who: string = U.editor, channel: string = w.channel) =>
  t.exec(seat(who, w.ws), RESUME, [w.ws, w.post, channel]);
const publishOps = (w: World) =>
  t.rows(
    `SELECT variant_id, part_index, state, depends_on_operation_id AS parent, requested_by,
       extract(epoch FROM lateness_deadline - due_at)::int AS window,
       extract(epoch FROM clock_timestamp() - due_at)::int AS age
     FROM app.operations WHERE workspace_id = $1 AND kind = 'publish' ORDER BY variant_id, part_index, created_at`,
    [w.ws],
  );
const countsOf = (w: World) =>
  t.rows("SELECT id, resume_count FROM app.post_variants WHERE workspace_id = $1 ORDER BY id", [w.ws]);

describe("a partially published target is resumed", () => {
  it("inserts one pending operation for the first unpublished part, behind the part before it, and counts the resume", async () => {
    const w = await world();
    const answer = await resume(w);
    const ops = await publishOps(w);
    expect(answer.error).toBeUndefined();
    expect(answer.rows).toEqual([
      { outcome: "resumed", variant_id: w.variants[0]?.id, locale: null, next_part_index: 1 },
    ]);
    expect(ops.map((op) => [op.part_index, op.state])).toEqual([
      [0, "published"],
      [1, "failed"],
      [1, "pending"],
    ]);
    expect(ops[2]).toMatchObject({
      parent: w.variants[0]?.ops[0],
      requested_by: U.editor,
      window: 7200,
      age: 0,
    });
    expect((await countsOf(w))[0]?.resume_count).toBe(1);
    expect(
      (
        await t.rows("SELECT count(*)::int AS n FROM app.usage_reservations WHERE workspace_id = $1", [w.ws])
      )[0]?.n,
    ).toBe(0);
  });

  it("never sends a part below the first unpublished part again", async () => {
    const w = await world([{ locale: null, parts: [PUBLISHED, PUBLISHED, FAILED] }]);
    await resume(w);
    const sent = (await publishOps(w)).filter((op) => op.state === "pending").map((op) => op.part_index);
    expect(sent).toEqual([2]);
    const again = await t.admin(async (client) => {
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      const refused = await client
        .query(
          "INSERT INTO app.operations (workspace_id, variant_id, channel_id, provider_id, queue, kind, part_index, state, effect, fencing_token, last_actor, idempotency_marker, requested_by, lease_seconds, due_at, lateness_deadline) SELECT workspace_id, variant_id, channel_id, provider_id, queue, kind, part_index, 'published', 'confirmed', 1, 'S', 'dup-' || gen_random_uuid(), requested_by, 60, now(), now() + interval '1 hour' FROM app.operations WHERE workspace_id = $1 AND part_index = 0",
          [w.ws],
        )
        .then(
          () => "inserted",
          (error: { code?: string }) => error.code,
        );
      await client.query("ROLLBACK");
      return refused;
    });
    expect(again).toBe("23505");
  });
});

describe("a thread whose first post is being removed or is gone from the network", () => {
  it.each(["removal_pending", "removal_unknown", "removed_at_provider", "removal_reported"])(
    "is not continued under it: %s",
    async (presence) => {
      const w = await world();
      await t.rows("UPDATE app.post_variants SET presence = $2 WHERE id = $1", [w.variants[0]?.id, presence]);
      const before = await publishOps(w);

      const answer = await resume(w);

      expect(answer.error).toMatchObject({ code: "SH409", message: "resume_target_parts: post_removed" });
      expect(await publishOps(w)).toHaveLength(before.length);
    },
  );
});

describe("a channel with several variants", () => {
  it("skips a variant that is fully published and resumes the partial one", async () => {
    const w = await world([
      { locale: "ar", parts: [PUBLISHED, PUBLISHED, PUBLISHED] },
      { locale: "en", parts: [PUBLISHED, FAILED] },
    ]);
    const answer = await resume(w);
    expect(answer.rows.map((row) => [row.locale, row.next_part_index])).toEqual([["en", 1]]);
  });

  it("answers one row for each partial variant, ordered by variant id", async () => {
    const w = await world([
      { locale: "ar", parts: [PUBLISHED, FAILED] },
      { locale: "en", parts: [PUBLISHED, PUBLISHED, FAILED] },
    ]);
    const answer = await resume(w);
    const byLocale = Object.fromEntries(answer.rows.map((row) => [row.locale, row.next_part_index]));
    expect([answer.rows.length, byLocale]).toEqual([2, { ar: 1, en: 2 }]);
  });
});

describe("the audit of a resume", () => {
  it("writes one post.resumed row for each resumed variant and none for a refusal", async () => {
    const w = await world([
      { locale: "ar", parts: [PUBLISHED, FAILED] },
      { locale: "en", parts: [PUBLISHED, PUBLISHED, FAILED] },
    ]);
    const audited = () =>
      t.rows(
        "SELECT resource_id, metadata ->> 'variant_id' AS variant FROM app.audit_logs WHERE workspace_id = $1 AND action = 'post.resumed' ORDER BY metadata ->> 'variant_id'",
        [w.ws],
      );
    await resume(w);
    const resumed = w.variants.map((variant) => variant.id).sort();
    expect((await audited()).map((row) => [row.resource_id, row.variant])).toEqual(
      resumed.map((id) => [w.post, id]),
    );
    await resume(w);
    expect(await audited()).toHaveLength(2);
  });
});

describe("a second resume of the same target", () => {
  it("answers operation_in_flight and adds no operation", async () => {
    const w = await world();
    await resume(w);
    const second = await resume(w);
    expect([second.error?.code, second.error?.message]).toEqual([
      "SH409",
      "resume_target_parts: operation_in_flight",
    ]);
    expect((await publishOps(w)).filter((op) => op.state === "pending")).toHaveLength(1);
    expect((await countsOf(w))[0]?.resume_count).toBe(1);
  });

  it("two resumes at the same time yield one operation, and the loser sees the first one's operation", async () => {
    const w = await world();
    const first = await openTx(t.pool("app"), seat(U.editor, w.ws));
    const second = await openTx(t.pool("app"), seat(U.admin, w.ws));
    const raced = await holdThenRace(t.rows, first, second, (client) =>
      client.query(RESUME, [w.ws, w.post, w.channel]),
    );
    expect((raced.secondError as { message?: string } | undefined)?.message).toBe(
      "resume_target_parts: operation_in_flight",
    );
    expect((await publishOps(w)).filter((op) => op.state === "pending")).toHaveLength(1);
  });
});

describe("a resume racing the reconciler", () => {
  it("sees the part the reconciler published and sends nothing for it", async () => {
    const w = await world();
    const first = await t.adminPool().connect();
    await first.query("BEGIN");
    const second = await openTx(t.pool("app"), seat(U.editor, w.ws));
    const failed = w.variants[0]?.ops[1];
    const raced = await holdThenRace(t.rows, first, second, async (client, n) => {
      if (n === 1) {
        await client.query("SET LOCAL session_replication_role = replica");
        await client.query("SELECT 1 FROM app.post_variants WHERE id = $1 FOR NO KEY UPDATE", [
          w.variants[0]?.id,
        ]);
        await client.query(
          "UPDATE app.operations SET state = 'published', effect = 'confirmed' WHERE id = $1",
          [failed],
        );
        return;
      }
      await client.query(RESUME, [w.ws, w.post, w.channel]);
    });
    expect((raced.secondError as { message?: string } | undefined)?.message).toBe(
      "resume_target_parts: not_partial",
    );
    expect((await publishOps(w)).filter((op) => op.state === "pending")).toEqual([]);
  });
});

describe("what is not resumed", () => {
  it.each([
    ["needs_human", "none"],
    ["unverified", "possible"],
    ["unknown_external_state", "possible"],
    ["failed", "possible"],
    ["cancelled", "none"],
  ])("a part that ended %s with effect %s answers part_unresolved", async (state, effect) => {
    const w = await world([{ locale: null, parts: [PUBLISHED, { state, effect }] }]);
    const answer = await resume(w);
    expect([answer.error?.code, answer.error?.message]).toEqual([
      "SH409",
      "resume_target_parts: part_unresolved",
    ]);
    expect(await publishOps(w)).toHaveLength(2);
  });

  it.each([
    ["not_partial", [PUBLISHED, PUBLISHED, PUBLISHED], {}],
    ["not_partial", [FAILED], {}],
    ["operation_in_flight", [PUBLISHED, { state: "pending", effect: "none" }], {}],
    ["channel_not_connected", [PUBLISHED, FAILED], { channelState: "needs_reconnect" }],
    ["post_archived", [PUBLISHED, FAILED], { postStatus: "archived" }],
  ] as const)("answers %s", async (reason, parts, options) => {
    const w = await world([{ locale: null, parts: [...parts] }], options);
    const answer = await resume(w);
    expect([answer.error?.code, answer.error?.message]).toEqual(["SH409", `resume_target_parts: ${reason}`]);
    expect((await countsOf(w))[0]?.resume_count).toBe(0);
  });

  it("answers resume_cap_reached on the sixth resume and counts only the five that inserted", async () => {
    const w = await world([{ locale: null, parts: [PUBLISHED, FAILED], resumeCount: 4 }]);
    const fifth = await resume(w);
    await t.admin(async (client) => {
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      await client.query(
        "UPDATE app.operations SET state = 'failed', effect = 'none' WHERE workspace_id = $1 AND state = 'pending'",
        [w.ws],
      );
      await client.query("COMMIT");
    });
    const sixth = await resume(w);
    expect([fifth.error, sixth.error?.message]).toEqual([
      undefined,
      "resume_target_parts: resume_cap_reached",
    ]);
    expect((await countsOf(w))[0]?.resume_count).toBe(5);
  });
});

describe("all or nothing across the variants of a channel", () => {
  it("inserts nothing for a variant that passes when another one refuses", async () => {
    const w = await world([
      { locale: "ar", parts: [PUBLISHED, FAILED] },
      { locale: "en", parts: [PUBLISHED, FAILED], resumeCount: 5 },
    ]);
    const before = await publishOps(w);
    const answer = await resume(w);
    expect(answer.error?.message).toBe("resume_target_parts: resume_cap_reached");
    expect(await publishOps(w)).toEqual(before);
    expect((await countsOf(w)).map((row) => row.resume_count).sort()).toEqual([0, 5]);
  });

  it("changes nothing for any variant when one fingerprint changed, and admission still succeeds", async () => {
    const w = await world([
      { locale: "ar", parts: [PUBLISHED, FAILED], covered: "equal" },
      { locale: "en", parts: [PUBLISHED, FAILED], covered: "changed" },
    ]);
    const state = () =>
      t.rows(
        `SELECT v.locale, v.schedule_state, v.resume_count, g.revoked_at IS NOT NULL AS revoked
         FROM app.post_variants v JOIN app.approval_grants g ON g.variant_id = v.id
         WHERE v.workspace_id = $1 ORDER BY v.locale`,
        [w.ws],
      );
    const outbox = () => t.rows("SELECT count(*)::int AS n FROM app.outbox WHERE workspace_id = $1", [w.ws]);
    const [before, opsBefore, outboxBefore] = [await state(), await publishOps(w), await outbox()];
    const answer = await resume(w);
    expect(answer.error).toBeUndefined();
    expect(answer.rows.map((row) => [row.outcome, row.locale])).toEqual([["needs_approval", "en"]]);
    expect([await state(), await publishOps(w), await outbox()]).toEqual([before, opsBefore, outboxBefore]);
    const admitted = await t.exec(
      LEDGER,
      "SELECT * FROM app.admit_due_targets(500, $1::jsonb)",
      [FACTS],
      "worker",
    );
    expect(admitted.error).toBeUndefined();
  });

  it("needs no new approval while the fingerprint is the one the grant covered", async () => {
    const w = await world([{ locale: null, parts: [PUBLISHED, FAILED], covered: "equal" }]);
    const answer = await resume(w);
    expect(answer.rows.map((row) => row.outcome)).toEqual(["resumed"]);
    expect((await publishOps(w)).filter((op) => op.state === "pending")).toHaveLength(1);
  });
});

describe("who may resume", () => {
  const keyed = async (o: {
    createdBy?: string;
    revoked?: boolean;
    expired?: boolean;
    listed?: "other";
    kind?: "oauth_client";
  }) => {
    const w = await world();
    const other = await t.admin((client) => freshWorkspace(client));
    const key = await t.admin((client) =>
      plantKey(client, {
        createdBy: o.createdBy ?? U.editor,
        workspaces: [o.listed === "other" ? other : w.ws],
        ...(o.revoked ? { revoked: true } : {}),
        ...(o.expired ? { expired: true } : {}),
      }),
    );
    const answer = await t.exec(keySeat(key, w.ws, o.kind ?? "api_key"), RESUME, [w.ws, w.post, w.channel]);
    return { w, answer };
  };

  it("admits a key whose creator holds the Editor tier, and the new operation is the key's request", async () => {
    const { w, answer } = await keyed({});
    expect(answer.error).toBeUndefined();
    expect(answer.rows).toHaveLength(1);
    expect((await publishOps(w)).filter((op) => op.state === "pending")).toHaveLength(1);
  });

  it.each([
    ["a creator demoted below the tier", { createdBy: U.viewer }],
    ["a revoked key", { revoked: true }],
    ["an expired key", { expired: true }],
    ["a workspace outside the key's list", { listed: "other" }],
    ["another service kind", { kind: "oauth_client" }],
  ] as const)("refuses %s and inserts nothing", async (_label, who) => {
    const { w, answer } = await keyed(who);
    expect([answer.error?.code, answer.rows]).toEqual(["42501", []]);
    expect(await publishOps(w)).toHaveLength(2);
  });

  it("refuses a Viewer and a member of another workspace", async () => {
    const w = await world();
    const viewer = await resume(w, U.viewer);
    const foreign = await resume(w, randomUUID());
    expect([viewer.error?.code, foreign.error?.code]).toEqual(["42501", "42501"]);
    expect(await publishOps(w)).toHaveLength(2);
  });
});

const NAMED = "SELECT * FROM app.resume_target_parts($1, $2, $3, $4)";

const twoLanguages = () =>
  world([
    { locale: "ar", parts: [PUBLISHED, FAILED] },
    { locale: "en", parts: [PUBLISHED, FAILED] },
  ]);

const hold = (...ids: (string | undefined)[]) =>
  t.rows("UPDATE app.post_variants SET restore_held_at = now() WHERE id = ANY ($1)", [ids]);

const stillHeld = async (w: World) =>
  (
    await t.rows(
      "SELECT locale FROM app.post_variants WHERE workspace_id = $1 AND restore_held_at IS NOT NULL ORDER BY locale",
      [w.ws],
    )
  ).map((row) => row.locale);

const queued = async (w: World) =>
  (await publishOps(w)).filter((op) => op.state === "pending").map((op) => op.variant_id);

describe("a language a restore holds", () => {
  it("is resumed once when a person names it, and the other held one stays", async () => {
    const w = await twoLanguages();
    const [ar, en] = w.variants.map((variant) => variant.id);
    await hold(ar, en);
    const named = () => t.exec(seat(U.editor, w.ws), NAMED, [w.ws, w.post, w.channel, en]);
    const answer = await named();
    expect(answer.error).toBeUndefined();
    expect(answer.rows.map((row) => row.locale)).toEqual(["en"]);
    expect((await named()).error?.message).toBe("resume_target_parts: operation_in_flight");
    expect(await queued(w)).toEqual([en]);
    expect(await stillHeld(w)).toEqual(["ar"]);
  });

  it("is left alone by a resume that names none", async () => {
    const w = await twoLanguages();
    const [ar, en] = w.variants.map((variant) => variant.id);
    await hold(ar);
    const answer = await resume(w);
    expect(answer.error).toBeUndefined();
    expect(answer.rows.map((row) => row.locale)).toEqual(["en"]);
    expect(await queued(w)).toEqual([en]);
    expect(await stillHeld(w)).toEqual(["ar"]);
  });

  it.each(["a key that names it", "a person who names none, with nothing else to resume"])(
    "refuses %s",
    async (who) => {
      const w = await twoLanguages();
      const [ar, en] = w.variants.map((variant) => variant.id);
      await hold(ar, en);
      const key = await t.admin((client) => plantKey(client, { createdBy: U.editor, workspaces: [w.ws] }));
      const answer = who.startsWith("a key")
        ? await t.exec(keySeat(key, w.ws, "api_key"), NAMED, [w.ws, w.post, w.channel, en])
        : await resume(w);
      expect(answer.error?.message).toBe("resume_target_parts: held_by_restore");
      expect(await queued(w)).toEqual([]);
      expect(await stillHeld(w)).toEqual(["ar", "en"]);
    },
  );
});

describe("the settled-variant guard", () => {
  it("still refuses any other insert of a publish operation on a settled variant", async () => {
    const w = await world();
    const refused = await t.admin((client) =>
      client
        .query(
          `INSERT INTO app.operations (workspace_id, variant_id, channel_id, provider_id, queue, kind, part_index, state,
             effect, fencing_token, last_actor, idempotency_marker, requested_by, lease_seconds, due_at, lateness_deadline)
           VALUES ($1, $2, $3, 'approval-floor', 'publish.approval-floor', 'publish', 1, 'pending', 'none', 0, 'S',
             $4, $5, 60, now(), now() + interval '1 hour')`,
          [w.ws, w.variants[0]?.id, w.channel, `other-${randomUUID()}`, U.editor],
        )
        .then(
          () => "inserted",
          (error: { message?: string }) => error.message,
        ),
    );
    expect(refused).toContain("ledger_settled_guard");
  });

  it.each([
    ["a part above the last published part plus one", [PUBLISHED, FAILED], 2],
    ["a part when part 0 is not published", [FAILED], 1],
    ["an index that is already published", [PUBLISHED, PUBLISHED, FAILED], 1],
  ])("refuses %s even with the resume purpose already set in the session", async (_label, parts, part) => {
    const w = await world([{ locale: null, parts }]);
    const refused = await t.admin(async (client) => {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.job_purpose', 'resume_target_parts', true)");
      const outcome = await client
        .query(
          `INSERT INTO app.operations (workspace_id, variant_id, channel_id, provider_id, queue, kind, part_index, state,
             effect, fencing_token, last_actor, idempotency_marker, requested_by, lease_seconds, due_at, lateness_deadline)
           VALUES ($1, $2, $3, 'approval-floor', 'publish.approval-floor', 'publish', $6, 'pending', 'none', 0, 'U',
             $4, $5, 60, now(), now() + interval '1 hour')`,
          [w.ws, w.variants[0]?.id, w.channel, `preset-${randomUUID()}`, U.editor, part],
        )
        .then(
          () => "inserted",
          (error: { message?: string }) => error.message,
        );
      await client.query("ROLLBACK");
      return outcome;
    });
    expect(refused).toContain("ledger_settled_guard");
  });
});

describe("the tolerance window", () => {
  it.each(["UTC", "Pacific/Chatham", "America/New_York"])(
    "is the workspace tolerance to the second whatever zone the session reads in (%s)",
    async (zone) => {
      const w = await world();
      await t.admin((client) =>
        client.query("UPDATE app.workspaces SET lateness_tolerance = interval '3 hours' WHERE id = $1", [
          w.ws,
        ]),
      );
      const client = await openTx(t.pool("app"), seat(U.editor, w.ws));
      try {
        await client.query(`SET LOCAL timezone = '${zone}'`);
        await client.query(RESUME, [w.ws, w.post, w.channel]);
        await client.query("COMMIT");
      } finally {
        client.release();
      }
      expect((await publishOps(w)).at(-1)).toMatchObject({ state: "pending", window: 10_800 });
    },
  );
});
