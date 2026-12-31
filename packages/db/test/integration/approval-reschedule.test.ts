import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { approvalDb, FACTS, IP, LEDGER, requestId } from "../support/approval-db.js";
import {
  freshWorkspace,
  markNeedsApproval,
  plantChannel,
  plantGrant,
  plantOperation,
  plantPolicy,
  plantPost,
  plantRequest,
  plantVersion,
  seat,
} from "../support/approval-seed.js";
import { asUser, U } from "../support/members-seed.js";

const t = approvalDb();

const RESCHEDULE = "SELECT * FROM app.post_reschedule($1, $2, $3::jsonb)";
const UNSCHEDULE = "SELECT app.post_unschedule($1, $2, $3::uuid[]) AS ids";

interface Home {
  ws: string;
  post: string;
  variants: string[];
  request: string | undefined;
}
// A scheduled post with one live publish grant per target when the workspace has a policy, none otherwise.
async function home(o: {
  covered: boolean;
  targets?: number;
  state?: "scheduled" | "needs_approval";
  unmarked?: true;
}): Promise<Home> {
  return t.admin(async (client) => {
    const ws = await freshWorkspace(client);
    const channels = [];
    for (let at = 0; at < (o.targets ?? 1); at++) channels.push(await plantChannel(client, ws));
    const planted = await plantPost(client, ws, { channels, state: o.state ?? "scheduled" });
    if (!o.covered) return { ws, post: planted.post, variants: planted.variants, request: undefined };
    const { policy, plan } = await plantPolicy(client, ws);
    if (!o.unmarked) await markNeedsApproval(client, ws, U.editor);
    const request = await plantRequest(client, ws, {
      planted,
      policy,
      plan,
      state: o.state === "needs_approval" ? "open" : "approved",
    });
    if (o.state !== "needs_approval") {
      for (const variant of planted.variants) await plantGrant(client, ws, { request, variant });
    }
    return { ws, post: planted.post, variants: planted.variants, request };
  });
}
const move = (h: Home, variant: string, confirm?: boolean) =>
  t.exec(seat(U.editor, h.ws), RESCHEDULE, [
    h.ws,
    variant,
    JSON.stringify({
      variant_id: variant,
      local_due: "2099-07-01T10:00",
      due_tz: "UTC",
      due_at: "2099-07-01T10:00:00Z",
      due_disambiguation: "earlier",
      ...(confirm === undefined ? {} : { confirm_approval_reset: confirm }),
    }),
  ]);
const grantsOf = (h: Home) =>
  t.rows("SELECT revoke_reason FROM app.approval_grants WHERE workspace_id = $1 ORDER BY id", [h.ws]);
const requestsOf = (h: Home) =>
  t.rows(
    "SELECT state, closed_reason, variant_fingerprints FROM app.approval_requests WHERE post_id = $1 ORDER BY created_at, id",
    [h.post],
  );
const stateOf = async (h: Home) => ({
  status: (await t.rows("SELECT status FROM app.posts WHERE id = $1", [h.post]))[0]?.status,
  variants: (
    await t.rows("SELECT schedule_state FROM app.post_variants WHERE post_id = $1 ORDER BY id", [h.post])
  ).map((row) => row.schedule_state),
});

describe("moving a covered target", () => {
  it.each([undefined, false])(
    "answers approval_reset_needs_confirm without a true confirm (%s)",
    async (confirm) => {
      const h = await home({ covered: true });
      const answer = await move(h, h.variants[0] as string, confirm);
      expect([answer.error?.code, answer.error?.message]).toEqual([
        "SH409",
        expect.stringContaining("approval_reset_needs_confirm"),
      ]);
      expect(await grantsOf(h)).toEqual([{ revoke_reason: null }]);
      expect(await stateOf(h)).toEqual({ status: "scheduled", variants: ["scheduled"] });
    },
  );

  it("with the confirm revokes the grants, opens a new request and waits for approval", async () => {
    const h = await home({ covered: true });
    const answer = await move(h, h.variants[0] as string, true);
    expect(answer.error).toBeUndefined();
    expect(answer.rows[0]).toMatchObject({ variant_ids: h.variants, outcome: "needs_approval" });
    expect(await grantsOf(h)).toEqual([{ revoke_reason: "schedule_changed" }]);
    expect((await requestsOf(h)).map((r) => r.state)).toEqual(["approved", "open"]);
    expect(await stateOf(h)).toEqual({ status: "in_review", variants: ["needs_approval"] });
  });

  it("moves a target that waits for approval, replacing its open request", async () => {
    const h = await home({ covered: true, state: "needs_approval" });
    expect((await move(h, h.variants[0] as string, true)).rows[0]).toMatchObject({
      outcome: "needs_approval",
    });
    expect((await requestsOf(h)).map((r) => [r.state, r.closed_reason])).toEqual([
      ["withdrawn", "rescheduled"],
      ["open", null],
    ]);
  });
});

interface Admitted extends Home {
  operation: string;
}
// A covered post that admission already took: an approved request, its live grant, and the operation that waits.
async function admittedHome(state: "pending" | "missed"): Promise<Admitted> {
  return t.admin(async (client) => {
    const ws = await freshWorkspace(client);
    const channel = await plantChannel(client, ws);
    const planted = await plantPost(client, ws, { channels: [channel], state: "scheduled" });
    const { policy, plan } = await plantPolicy(client, ws);
    await markNeedsApproval(client, ws, U.editor);
    const request = await plantRequest(client, ws, { planted, policy, plan, state: "approved" });
    const variant = planted.variants[0] as string;
    const grant = await plantGrant(client, ws, { request, variant });
    await client.query("UPDATE app.post_variants SET schedule_state = 'in_progress' WHERE id = $1", [
      variant,
    ]);
    const operation = await plantOperation(client, ws, { variant, channel, state, grant });
    return { ws, post: planted.post, variants: planted.variants, request, operation };
  });
}
const RESOLVE = "SELECT * FROM app.resolve_operation($1, $2, 'reschedule', $3::jsonb)";
const LATER = {
  local_due: "2099-07-01T10:00",
  due_tz: "UTC",
  due_at: "2099-07-01T10:00:00Z",
  due_disambiguation: "earlier",
};
const admittedMoves: [
  string,
  "pending" | "missed",
  (h: Admitted, confirm?: boolean) => ReturnType<typeof move>,
][] = [
  ["a calendar move", "pending", (h, confirm) => move(h, h.variants[0] as string, confirm)],
  [
    "a resolution",
    "missed",
    (h, confirm) =>
      t.exec(seat(U.owner, h.ws), RESOLVE, [
        h.ws,
        h.operation,
        JSON.stringify({ ...LATER, ...(confirm === undefined ? {} : { confirm_approval_reset: confirm }) }),
      ]),
  ],
];

describe("moving a covered post that was already admitted", () => {
  it.each(admittedMoves)("%s without the confirm changes nothing", async (_name, state, run) => {
    const h = await admittedHome(state);
    const answer = await run(h);
    expect([answer.error?.code, answer.error?.message]).toEqual([
      "SH409",
      expect.stringContaining("approval_reset_needs_confirm"),
    ]);
    expect(await grantsOf(h)).toEqual([{ revoke_reason: null }]);
    expect(await stateOf(h)).toEqual({ status: "scheduled", variants: ["in_progress"] });
  });

  it.each(admittedMoves)(
    "%s with the confirm revokes the grant and returns the target to approval",
    async (_name, state, run) => {
      const h = await admittedHome(state);
      const answer = await run(h, true);
      expect(answer.error).toBeUndefined();
      expect(await grantsOf(h)).toEqual([{ revoke_reason: "schedule_changed" }]);
      expect((await requestsOf(h)).map((r) => r.state)).toEqual(["approved", "open"]);
      expect(await stateOf(h)).toEqual({ status: "in_review", variants: ["needs_approval"] });
    },
  );
});

// [the sending, its resolution, the state the operation is settled from, the state it is left in]
type Sending = [
  string,
  "publish_late" | "supersede",
  "missed" | "needs_human" | "unverified",
  "missed" | "cancelled" | "superseded_after_unknown_outcome",
];
const SENDINGS: Sending[] = [
  ["Publish now on a missed post", "publish_late", "missed", "missed"],
  ["Publish now on a post held past its time", "publish_late", "needs_human", "cancelled"],
  ["Replace on an unclear post", "supersede", "needs_human", "superseded_after_unknown_outcome"],
  ["Replace on an unconfirmed post", "supersede", "unverified", "superseded_after_unknown_outcome"],
];
// An admitted covered post, moved on to the state a person settles it from.
async function stuckHome(kind: string, state: string): Promise<Admitted> {
  const h = await admittedHome("pending");
  const unclear = kind === "supersede";
  await t.admin(async (client) => {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query("UPDATE app.operations SET state = $2, effect = $3, reason_code = $4 WHERE id = $1", [
      h.operation,
      state,
      unclear ? "possible" : "none",
      state === "needs_human" && !unclear ? "past_due_after_reconnect" : null,
    ]);
    await client.query("UPDATE app.approval_grants SET consumed_at = now() WHERE workspace_id = $1", [h.ws]);
    await client.query("UPDATE app.post_variants SET schedule_state = $2 WHERE id = $1", [
      h.variants[0],
      state === "missed" ? "settled" : "held",
    ]);
    await client.query("COMMIT");
  });
  return h;
}
const settle = (h: Admitted, kind: string, confirm?: boolean) =>
  t.exec(seat(U.owner, h.ws), "SELECT * FROM app.resolve_operation($1, $2, $3, $4::jsonb)", [
    h.ws,
    h.operation,
    kind,
    JSON.stringify({
      ...(kind === "supersede" ? { ack_text: "it may go out twice" } : {}),
      ...(confirm === undefined ? {} : { confirm_approval_reset: confirm }),
    }),
  ]);
const operationsOf = (h: Admitted) =>
  t.rows("SELECT id, state FROM app.operations WHERE workspace_id = $1 ORDER BY created_at, id", [h.ws]);

describe("sending a covered post again (floor)", () => {
  it.each(SENDINGS)("%s without the confirm changes nothing", async (_name, kind, state) => {
    const h = await stuckHome(kind, state);
    const answer = await settle(h, kind);
    expect([answer.error?.code, answer.error?.message]).toEqual([
      "SH409",
      expect.stringContaining("approval_reset_needs_confirm"),
    ]);
    expect(await operationsOf(h)).toEqual([{ id: h.operation, state }]);
  });

  it.each(SENDINGS)("%s with the confirm waits for a new approval", async (_name, kind, state, ends) => {
    const h = await stuckHome(kind, state);
    const answer = await settle(h, kind, true);
    expect(answer.error?.message).toBeUndefined();
    expect(answer.rows[0]).toMatchObject({ new_operation_id: null });
    expect(await operationsOf(h)).toEqual([{ id: h.operation, state: ends }]);
    expect(
      await t.rows("SELECT kind, actor FROM app.operation_resolutions WHERE operation_id = $1", [
        h.operation,
      ]),
    ).toEqual([{ kind, actor: U.owner }]);
    expect((await requestsOf(h)).map((r) => r.state)).toEqual(["approved", "open"]);
    expect(await stateOf(h)).toEqual({ status: "in_review", variants: ["needs_approval"] });
  });

  it.each(SENDINGS)("%s goes out once, after the new approval", async (_name, kind, state, ends) => {
    const h = await stuckHome(kind, state);
    expect((await settle(h, kind, true)).error?.message).toBeUndefined();
    expect((await approve(h.ws, await openRequest(h.ws))).error?.message).toBeUndefined();
    await t.admit();
    await t.admit();
    expect((await operationsOf(h)).map((o) => o.state)).toEqual([ends, "pending"]);
  });
});

describe("after a covered post was handed back to its approvers (floor)", () => {
  it.each(SENDINGS.filter(([, , state]) => state !== "unverified"))(
    "%s, then refused, leaves a post its author can send again",
    async (_name, kind, state) => {
      const h = await stuckHome(kind, state);
      expect((await settle(h, kind, true)).error?.message).toBeUndefined();
      expect((await refuse(h.ws, await openRequest(h.ws))).error?.message).toBeUndefined();
      const again = await t.exec(
        seat(U.editor, h.ws),
        `SELECT * FROM app.post_publish_now($1, $2, NULL,
           (SELECT current_version_id FROM app.posts WHERE id = $2))`,
        [h.ws, h.post],
      );
      expect(again.error?.message).toBeUndefined();
      expect(again.rows[0]).toMatchObject({ outcome: "needs_approval" });
    },
  );

  // [what comes after the root that went out, its resolution, the state it is in, the operation's kind and part]
  it.each([
    ["a later part of a thread", "publish_late", "missed", "publish", 1],
    ["an unclear edit", "supersede", "needs_human", "edit", 0],
  ] as const)("asks for no new approval to send %s", async (_name, kind, state, opKind, part) => {
    const h = await stuckHome("publish_late", "missed");
    const next = await t.admin(async (client) => {
      const [variant] = h.variants as [string];
      const channel = (
        await client.query("SELECT channel_id FROM app.post_variants WHERE id = $1", [variant])
      ).rows[0].channel_id as string;
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      await client.query("UPDATE app.operations SET state = 'published' WHERE id = $1", [h.operation]);
      await client.query("COMMIT");
      const made = await plantOperation(client, h.ws, { variant, channel, state });
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      await client.query("UPDATE app.operations SET kind = $2, part_index = $3 WHERE id = $1", [
        made,
        opKind,
        part,
      ]);
      await client.query("COMMIT");
      return made;
    });
    const answer = await settle({ ...h, operation: next }, kind);
    expect(answer.error?.message).toBeUndefined();
    expect(answer.rows[0]?.new_operation_id).toEqual(expect.any(String));
    expect((await requestsOf(h)).map((r) => r.state)).toEqual(["approved"]);
  });
});

describe("what the press checks before a covered post goes back (floor)", () => {
  // The coverage check refuses such a caller, so the step that runs for them sends nothing.
  it.each([undefined, true])(
    "sends nothing for a caller whose context lists no workspace (confirm: %s)",
    async (confirm) => {
      const h = await stuckHome("publish_late", "missed");
      const answer = await t.exec(
        asUser(U.owner),
        "SELECT * FROM app.resolve_operation($1, $2, 'publish_late', $3::jsonb)",
        [h.ws, h.operation, JSON.stringify(confirm === undefined ? {} : { confirm_approval_reset: confirm })],
      );
      expect([answer.error?.code, answer.error?.message]).toEqual(["42501", "approval: refused"]);
      expect(await operationsOf(h)).toEqual([{ id: h.operation, state: "missed" }]);
    },
  );
});

describe("the media and the queue of a covered post that is sent again (floor)", () => {
  it.each(SENDINGS)(
    "%s with media that is no longer ready is refused at the press",
    async (_n, kind, state) => {
      const h = await stuckHome(kind, state);
      await t.admin(async (client) => {
        const [variant] = h.variants as [string];
        const channel = (
          await client.query("SELECT channel_id FROM app.post_variants WHERE id = $1", [variant])
        ).rows[0].channel_id as string;
        const snapshot = {
          draft: { variants: [{ channel_id: channel, media: [{ media_id: randomUUID() }] }] },
        };
        await client.query("BEGIN");
        await client.query("SET LOCAL session_replication_role = replica");
        await client.query(
          `UPDATE app.post_versions SET snapshot = $2::jsonb WHERE id =
           (SELECT frozen_version_id FROM app.post_variants WHERE id = $1)`,
          [variant, JSON.stringify(snapshot)],
        );
        await client.query(
          `UPDATE app.operations AS o SET frozen_version_id = pv.id, frozen_snapshot_hash = pv.snapshot_hash
         FROM app.post_variants AS v JOIN app.post_versions AS pv ON pv.id = v.frozen_version_id
         WHERE o.id = $1 AND v.id = $2`,
          [h.operation, variant],
        );
        await client.query("COMMIT");
      });
      const answer = await settle(h, kind, true);
      expect([answer.error?.code, answer.error?.message]).toEqual([
        "SH422",
        "resolve_operation: media_unavailable",
      ]);
      expect(await operationsOf(h)).toEqual([{ id: h.operation, state }]);
    },
  );

  it("Publish now on a queued post leaves a paused queue and goes out after the approval", async () => {
    const h = await stuckHome("publish_late", "missed");
    await t.rows(
      `WITH queue AS (INSERT INTO app.queues (workspace_id, name, tz, paused_at)
         VALUES ($1, 'paused', 'UTC', now()) RETURNING id)
       UPDATE app.posts SET queue_id = queue.id FROM queue WHERE app.posts.id = $2`,
      [h.ws, h.post],
    );
    expect((await settle(h, "publish_late", true)).error?.message).toBeUndefined();
    expect((await approve(h.ws, await openRequest(h.ws))).error?.message).toBeUndefined();
    await t.admit();
    expect((await operationsOf(h)).map((o) => o.state)).toEqual(["missed", "pending"]);
  });
});

describe("a variant sent now beside one that waits at a paused queue's slot", () => {
  it("goes out after the approval while another channel still holds the slot", async () => {
    const h = await stuckHome("publish_late", "missed");
    await t.rows(
      `WITH queue AS (INSERT INTO app.queues (workspace_id, name, tz, paused_at)
         VALUES ($1, 'paused', 'UTC', now()) RETURNING id)
       UPDATE app.posts SET queue_id = queue.id, queue_slot_at = now() + interval '1 day'
       FROM queue WHERE app.posts.id = $2`,
      [h.ws, h.post],
    );
    await t.rows(
      `INSERT INTO app.post_variants (workspace_id, post_id, channel_id, locale, schedule_state, due_at)
       SELECT p.workspace_id, p.id, v.channel_id, 'ar', 'scheduled', p.queue_slot_at
       FROM app.posts AS p JOIN app.post_variants AS v ON v.post_id = p.id WHERE p.id = $1`,
      [h.post],
    );
    expect((await settle(h, "publish_late", true)).error?.message).toBeUndefined();
    expect((await approve(h.ws, await openRequest(h.ws))).error?.message).toBeUndefined();
    await t.admit();
    expect((await operationsOf(h)).map((o) => o.state)).toEqual(["missed", "pending"]);
  });
});

const openRequest = async (ws: string): Promise<string> =>
  String(
    (await t.rows("SELECT id FROM app.approval_requests WHERE workspace_id = $1 AND state = 'open'", [ws]))[0]
      ?.id,
  );
const decide = (ws: string, request: string, decision: string, note: string | null) =>
  t.exec(seat(U.approver, ws), "SELECT * FROM app.decide_approval_step($1, $2, $3, $4, $5::jsonb, $6, $7)", [
    ws,
    request,
    decision,
    note,
    FACTS,
    requestId(),
    IP,
  ]);
const approve = (ws: string, request: string) => decide(ws, request, "approve", null);
const refuse = (ws: string, request: string) => decide(ws, request, "reject", "not this one");

// The clock cannot be moved in the database, so the request is made three hours older: the time the post was asked for
// and the fingerprint the approver sees move back together.
async function threeHoursPass(ws: string): Promise<void> {
  await t.admin(async (client) => {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query(
      `UPDATE app.post_variants SET due_at = due_at - interval '3 hours', local_due = local_due - interval '3 hours'
       WHERE workspace_id = $1`,
      [ws],
    );
    await client.query(
      `UPDATE app.approval_requests SET variant_fingerprints = (SELECT jsonb_object_agg(v.id::text,
           app.approval_fingerprint_for($1, v.id, 'publish', NULL)) FROM app.post_variants AS v
         WHERE v.workspace_id = $1) WHERE workspace_id = $1 AND state = 'open'`,
      [ws],
    );
    await client.query("COMMIT");
  });
}

// A due post of another workspace that the database refuses to admit, which sends the whole batch to the path that
// admits one target at a time.
async function refusedNeighbour(): Promise<{ variant: string; drop: () => Promise<unknown> }> {
  const variant = await t.admin(async (client) => {
    const ws = await freshWorkspace(client);
    const planted = await plantPost(client, ws, { state: "scheduled", dueInSeconds: -60 });
    return planted.variants[0] as string;
  });
  await t.rows(
    `CREATE FUNCTION public.probe_refuse() RETURNS trigger LANGUAGE plpgsql
     AS $$ BEGIN RAISE EXCEPTION 'probe' USING ERRCODE = 'SH409'; END $$`,
  );
  await t.rows(
    `CREATE TRIGGER probe_refuse BEFORE INSERT ON app.operations FOR EACH ROW
     WHEN (NEW.variant_id = '${variant}') EXECUTE FUNCTION public.probe_refuse()`,
  );
  return { variant, drop: () => t.rows("DROP FUNCTION public.probe_refuse() CASCADE") };
}

describe("an approval that comes three hours after someone asked for now", () => {
  it.each([
    ["the whole batch at once", false],
    ["one target at a time", true],
  ])("still sends the post, once, when admission works %s", async (_name, alone) => {
    const h = await t.admin(async (client) => {
      const ws = await freshWorkspace(client);
      await plantPolicy(client, ws);
      await markNeedsApproval(client, ws, U.editor);
      const planted = await plantPost(client, ws, { state: "draft" });
      return { ws, post: planted.post, version: planted.version };
    });
    const asked = await t.exec(seat(U.editor, h.ws), "SELECT * FROM app.post_publish_now($1, $2, NULL, $3)", [
      h.ws,
      h.post,
      h.version,
    ]);
    expect(asked.rows[0]).toMatchObject({ outcome: "needs_approval" });
    await threeHoursPass(h.ws);
    expect((await approve(h.ws, await openRequest(h.ws))).error?.message).toBeUndefined();
    const neighbour = alone ? await refusedNeighbour() : undefined;
    try {
      const first = await t.admit();
      if (neighbour) {
        expect(first.rows).toContainEqual(
          expect.objectContaining({ variant_id: neighbour.variant, reason: "guard_refused" }),
        );
      }
      await t.admit();
    } finally {
      await neighbour?.drop();
    }
    const made = await t.rows(
      "SELECT id, state, lateness_deadline > now() AS open FROM app.operations WHERE workspace_id = $1",
      [h.ws],
    );
    expect(made).toEqual([{ id: expect.any(String), state: "pending", open: true }]);
    const claimed = await t.exec(
      LEDGER,
      "SELECT id FROM app.claim_operations('publish.approval-floor', 500, 'worker-late')",
      [],
      "worker",
    );
    expect(claimed.rows.map((row) => row.id)).toContain(made[0]?.id);
  });
});

describe("publishing a covered post now", () => {
  it("is a submit due now: the target waits for approval and nothing is admitted", async () => {
    const h = await t.admin(async (client) => {
      const ws = await freshWorkspace(client);
      await plantPolicy(client, ws);
      await markNeedsApproval(client, ws, U.editor);
      const planted = await plantPost(client, ws, { state: "draft" });
      return { ws, post: planted.post, version: planted.version, variants: planted.variants };
    });
    const answer = await t.exec(
      seat(U.editor, h.ws),
      "SELECT * FROM app.post_publish_now($1, $2, NULL, $3)",
      [h.ws, h.post, h.version],
    );
    expect(answer.error).toBeUndefined();
    expect(answer.rows[0]).toMatchObject({ variant_ids: h.variants, outcome: "needs_approval" });
    const [variant] = await t.rows(
      "SELECT schedule_state, publish_now, due_at <= now() AS due FROM app.post_variants WHERE id = $1",
      [h.variants[0]],
    );
    expect(variant).toEqual({ schedule_state: "needs_approval", publish_now: true, due: true });
    expect(
      (
        await t.rows("SELECT count(*)::int AS n FROM app.operations WHERE variant_id = $1", [h.variants[0]])
      )[0],
    ).toEqual({ n: 0 });
  });
});

describe("moving a covered target while an edit waits for approval", () => {
  it("replaces the publish request and leaves the edit request open", async () => {
    const h = await home({ covered: true, state: "needs_approval" });
    const edit = await t.admin(async (client) => {
      const policy = (
        await client.query("SELECT id FROM app.approval_policies WHERE workspace_id = $1", [h.ws])
      ).rows[0].id as string;
      const version = (await client.query("SELECT current_version_id FROM app.posts WHERE id = $1", [h.post]))
        .rows[0].current_version_id as string;
      const plan = [{ step_no: 1, kind: "members" as const, min_approvals: 1, approvers: [U.approver] }];
      return plantRequest(client, h.ws, {
        planted: { post: h.post, version, variants: h.variants, channels: [] },
        policy,
        plan,
        kind: "edit",
      });
    });
    expect((await move(h, h.variants[0] as string, true)).error).toBeUndefined();
    const states = await t.rows(
      "SELECT kind, state, closed_reason, id FROM app.approval_requests WHERE post_id = $1 ORDER BY created_at, id",
      [h.post],
    );
    expect(states.map((row) => [row.kind, row.state, row.id === edit])).toEqual([
      ["publish", "withdrawn", false],
      ["edit", "open", true],
      ["publish", "open", false],
    ]);
  });
});

describe("moving a target no policy covers", () => {
  it("needs no confirm and answers scheduled with no request", async () => {
    const h = await home({ covered: false });
    const answer = await move(h, h.variants[0] as string);
    expect(answer.error).toBeUndefined();
    expect(answer.rows[0]).toMatchObject({ outcome: "scheduled", request_id: null });
    expect(await stateOf(h)).toEqual({ status: "scheduled", variants: ["scheduled"] });
  });
});

describe("undoing a move", () => {
  it("undo of a move that reset an approval restores the time and no approval", async () => {
    const h = await home({ covered: true });
    const variant = h.variants[0] as string;
    const dueAt = async () =>
      (await t.rows("SELECT due_at FROM app.post_variants WHERE id = $1", [variant]))[0]?.due_at as Date;
    const former = (await dueAt()).toISOString();
    const to = (due: string, expected: string) =>
      t.exec(seat(U.editor, h.ws), RESCHEDULE, [
        h.ws,
        variant,
        JSON.stringify({
          variant_id: variant,
          local_due: due.slice(0, 16),
          due_tz: "UTC",
          due_at: due,
          due_disambiguation: "earlier",
          expected_due_at: expected,
          confirm_approval_reset: true,
        }),
      ]);
    const later = "2099-07-01T10:00:00.000Z";
    expect((await to(later, former)).error?.message).toBeUndefined();
    expect((await to(former, later)).error?.message).toBeUndefined();
    expect((await dueAt()).toISOString()).toBe(former);
    expect(await grantsOf(h)).toEqual([{ revoke_reason: "schedule_changed" }]);
    expect((await requestsOf(h)).map((r) => r.state)).toEqual(["approved", "withdrawn", "open"]);
    expect(await stateOf(h)).toEqual({ status: "in_review", variants: ["needs_approval"] });
  });
});

// A scheduled post whose send was missed and which its author then edited: saving the edit made a newer version and
// took the frozen one from the target.
async function editedMissed(covered: boolean): Promise<Admitted & { edited: string }> {
  const h = await home({ covered });
  const variant = h.variants[0] as string;
  return t.admin(async (client) => {
    const channel = (await client.query("SELECT channel_id FROM app.post_variants WHERE id = $1", [variant]))
      .rows[0].channel_id as string;
    const operation = await plantOperation(client, h.ws, { variant, channel, state: "missed" });
    await client.query("UPDATE app.approval_grants SET consumed_at = now() WHERE workspace_id = $1", [h.ws]);
    const edited = await plantVersion(client, h.ws, h.post, 2, U.editor);
    await client.query("UPDATE app.posts SET current_version_id = $2 WHERE id = $1", [h.post, edited]);
    await client.query(
      "UPDATE app.post_variants SET schedule_state = 'settled', frozen_version_id = NULL WHERE id = $1",
      [variant],
    );
    return { ...h, operation, edited };
  });
}

describe("a rescheduled edited post", () => {
  it.each(admittedMoves.flatMap(([name, , run]) => [true, false].map((covered) => ({ name, covered, run }))))(
    "both callers leave a rescheduled edited post with a request where approval covers, and none where it does not: $name, covered $covered",
    async ({ covered, run }) => {
      const h = await editedMissed(covered);
      expect((await run(h, covered ? true : undefined)).error?.message).toBeUndefined();
      const open = await t.rows(
        "SELECT version_id FROM app.approval_requests WHERE post_id = $1 AND state = 'open'",
        [h.post],
      );
      expect(open).toEqual(covered ? [{ version_id: h.edited }] : []);
      expect((await stateOf(h)).variants).toEqual([covered ? "needs_approval" : "scheduled"]);
    },
  );
});

// Two targets that wait under one open request. `second` says who saved the version the second target froze; the
// post's author and the first version are the editor's. `marked` is read after the request was opened.
async function twoWaiting(o: { marked: (keyof typeof U)[]; second?: "approver" }): Promise<Home> {
  return t.admin(async (client) => {
    const ws = await freshWorkspace(client);
    const channels = [await plantChannel(client, ws), await plantChannel(client, ws)];
    const planted = await plantPost(client, ws, { channels });
    if (o.second) {
      const version = await plantVersion(client, ws, planted.post, 2, U[o.second]);
      await client.query("UPDATE app.post_variants SET frozen_version_id = $2 WHERE id = $1", [
        planted.variants[1],
        version,
      ]);
    }
    const { policy, plan } = await plantPolicy(client, ws);
    const request = await plantRequest(client, ws, { planted, policy, plan });
    await markNeedsApproval(client, ws, ...o.marked.map((name) => U[name]));
    return { ws, post: planted.post, variants: planted.variants, request };
  });
}

const SCHEDULE_PART = `SELECT * FROM app.post_schedule($1, $2, $3::uuid[], '2099-07-01 10:00', 'UTC',
  '2099-07-01T10:00:00Z', false, (SELECT current_version_id FROM app.posts WHERE id = $2), NULL)`;
const PART_MOVES = {
  reschedule: (h: Home, variant: string) => move(h, variant, true),
  "schedule of one target": (h: Home, variant: string) =>
    t.exec(seat(U.editor, h.ws), SCHEDULE_PART, [h.ws, h.post, [variant]]),
  unschedule: (h: Home, variant: string) =>
    t.exec(seat(U.editor, h.ws), UNSCHEDULE, [h.ws, h.post, [variant]]),
};
const variantStates = async (h: Home) => {
  const rows = await t.rows("SELECT id, schedule_state FROM app.post_variants WHERE post_id = $1", [h.post]);
  const byId = new Map(rows.map((row) => [row.id as string, row.schedule_state as string]));
  return h.variants.map((variant) => byId.get(variant));
};
const openOver = async (h: Home) =>
  (
    await t.rows(
      "SELECT id, variant_fingerprints FROM app.approval_requests WHERE post_id = $1 AND state = 'open'",
      [h.post],
    )
  ).map((row) => ({ same: row.id === h.request, over: Object.keys(row.variant_fingerprints).sort() }));

describe("moving part of a waiting post leaves no target waiting without a request", () => {
  it.each([
    { act: "reschedule", states: ["scheduled", "scheduled"] },
    { act: "schedule of one target", states: ["scheduled", "scheduled"] },
    { act: "unschedule", states: ["draft", "scheduled"] },
  ] as const)("$act after the writer was switched off: nothing waits", async ({ act, states }) => {
    const h = await twoWaiting({ marked: [] });
    expect((await PART_MOVES[act](h, h.variants[0] as string)).error).toBeUndefined();
    expect([await variantStates(h), await openOver(h)]).toEqual([[...states], []]);
  });

  it("moving the target that needs no approval keeps the other target's request open", async () => {
    const h = await twoWaiting({ marked: ["approver"], second: "approver" });
    expect((await PART_MOVES.reschedule(h, h.variants[0] as string)).error).toBeUndefined();
    const [open] = await openOver(h);
    expect([await variantStates(h), open?.over]).toEqual([["scheduled", "needs_approval"], [h.variants[1]]]);
  });

  it("is refused when the targets that need approval froze different versions, and changes nothing", async () => {
    const h = await twoWaiting({ marked: ["editor"], second: "approver" });
    const answer = await PART_MOVES.reschedule(h, h.variants[0] as string);
    expect(answer.error?.message).toBe("approval: request_already_open");
    expect(await openOver(h)).toEqual([{ same: true, over: [...h.variants].sort() }]);
  });
});

// A scheduled post whose grant a new network manifest revoked: held with no request.
describe("scheduling again a post whose approval was revoked", () => {
  it.each([
    { marked: ["editor"] as const, outcome: "needs_approval", open: 1 },
    { marked: [] as const, outcome: "scheduled", open: 0 },
  ])("answers $outcome when $marked is marked", async ({ marked, outcome, open }) => {
    const h = await home({ covered: true, unmarked: true });
    await t.rows(
      "UPDATE app.approval_grants SET revoked_at = now(), revoke_reason = 'manifest_changed' WHERE workspace_id = $1",
      [h.ws],
    );
    await t.admin((client) => markNeedsApproval(client, h.ws, ...marked.map((name) => U[name])));
    const answer = await move(h, h.variants[0] as string, true);
    expect(answer.error).toBeUndefined();
    expect([answer.rows[0]?.outcome, (await openOver(h)).length]).toEqual([outcome, open]);
  });
});

describe("unscheduling a covered post", () => {
  const unschedule = (h: Home, variants: string[]) =>
    t.exec(seat(U.editor, h.ws), UNSCHEDULE, [h.ws, h.post, variants]);

  it("takes a target that waits for approval back to draft and withdraws its request", async () => {
    const h = await home({ covered: true, state: "needs_approval" });
    expect((await unschedule(h, h.variants)).error).toBeUndefined();
    expect((await requestsOf(h)).map((r) => [r.state, r.closed_reason])).toEqual([
      ["withdrawn", "unscheduled"],
    ]);
    expect(await stateOf(h)).toMatchObject({ variants: ["draft"] });
  });

  it("opens a new request for the targets that keep waiting", async () => {
    const h = await home({ covered: true, targets: 2, state: "needs_approval" });
    const [gone, kept] = [...h.variants].sort() as [string, string];
    expect((await unschedule(h, [gone])).error).toBeUndefined();
    const [old, fresh] = await requestsOf(h);
    expect([old?.state, fresh?.state, Object.keys(fresh?.variant_fingerprints as object)]).toEqual([
      "withdrawn",
      "open",
      [kept],
    ]);
    expect(await stateOf(h)).toEqual({ status: "in_review", variants: ["draft", "needs_approval"] });
  });

  it("revokes the live grant of a scheduled target", async () => {
    const h = await home({ covered: true });
    expect((await unschedule(h, h.variants)).error).toBeUndefined();
    expect(await grantsOf(h)).toEqual([{ revoke_reason: "schedule_changed" }]);
  });
});
