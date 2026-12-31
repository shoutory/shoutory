import { randomUUID } from "node:crypto";
import type { Client } from "pg";
import { describe, expect, it } from "vitest";
import type { TenantCtx } from "../../src/context/with-tenant.js";
import { AT, approvalDb, FACTS, IP, LEDGER, requestId } from "../support/approval-db.js";
import {
  freshWorkspace,
  type Planted,
  plantChannel,
  plantPolicy,
  plantPost,
  plantRequest,
  seat,
} from "../support/approval-seed.js";
import { U } from "../support/members-seed.js";
import { portalExec } from "../support/portal-seed.js";
import { holdThenRace, openTx } from "../support/race.js";
import { plantShareLink, shareCtx } from "../support/share-seed.js";

// Proof that an earlier send did publish wins over every later plan to send the same part again: the post is marked
// published, nothing else goes out, and no person or job can send it a second time.
const t = approvalDb();

const EVIDENCE = "SELECT * FROM app.record_evidence($1::uuid, $2::uuid, $3, $4, $5, $6::jsonb)";
const RESOLVE = "SELECT * FROM app.resolve_operation($1::uuid, $2::uuid, $3, $4::jsonb)";
const DECIDE = "SELECT * FROM app.decide_approval_step($1, $2, 'approve', NULL, $3::jsonb, $4, $5)";
const SCHEDULE_AGAIN = `SELECT * FROM app.post_schedule($1, $2, $3::uuid[], ${AT}, $4, NULL)`;
const PUBLISH_NOW = "SELECT * FROM app.post_publish_now($1, $2, $3::uuid[], $4)";
const RESCHEDULE = "SELECT * FROM app.post_reschedule($1, $2, $3::jsonb)";

const worker = (ws: string): TenantCtx => ({
  principalKind: "job",
  principalId: randomUUID(),
  workspaceIds: [ws],
});
const proofArgs = (ws: string, id: string) => [
  ws,
  id,
  "accepted",
  "receipt",
  "post",
  JSON.stringify({ source: "fixture", external_id: "ext-late" }),
];
const prove = (ws: string, id: string) => t.exec(worker(ws), EVIDENCE, proofArgs(ws, id), "worker");

async function replica<T>(run: (client: Client) => Promise<T>): Promise<T> {
  return t.admin(async (client) => {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    const result = await run(client);
    await client.query("COMMIT");
    return result;
  });
}

interface Op {
  state: string;
  effect?: string;
  part?: number;
  sent?: boolean;
  // The provider answered the commit call that nothing happened.
  refused?: boolean;
}

const plantCommit = (client: Client, ws: string, id: string, effect: string) =>
  client.query(
    `INSERT INTO app.operation_attempts (workspace_id, operation_id, attempt_no, step, fencing_token, started_at,
       effect_started_at, finished_at, effect)
     VALUES ($1, $2, 1, 'commit', 1, now() - interval '2 minutes', now() - interval '2 minutes',
       now() - interval '1 minute', $3)`,
    [ws, id, effect],
  );

// The owner, the end and the heartbeat of the lease a row in this state is held by.
const leaseOf = (state: string) =>
  state === "claimed" || state === "dispatching"
    ? ["worker-a", new Date(Date.now() + 60_000), new Date()]
    : [null, null, null];

// An operation as the worker left it, with the commit call that was made for it and the usage it holds.
function plantOp(ws: string, target: { variant: string; channel: string }, o: Op): Promise<string> {
  return replica(async (client) => {
    const lease = leaseOf(o.state);
    const made = await client.query(
      `INSERT INTO app.operations (workspace_id, variant_id, channel_id, provider_id, queue, kind, part_index, state,
         effect, fencing_token, last_actor, due_at, lateness_deadline, idempotency_marker, requested_by, lease_owner,
         lease_expires_at, heartbeat_at)
       VALUES ($1, $2, $3, 'approval-floor', 'publish.approval-floor', 'publish', $4, $5, $6, 1, 'S', now(),
         now() + interval '2 hours', $7, $8, $9, $10, $11) RETURNING id`,
      [
        ws,
        target.variant,
        target.channel,
        o.part ?? 0,
        o.state,
        o.effect ?? "none",
        `late-${randomUUID()}`,
        U.editor,
        ...lease,
      ],
    );
    const id = made.rows[0].id as string;
    if (o.sent ?? true) await plantCommit(client, ws, id, o.refused ? "none" : "possible");
    await client.query(
      `INSERT INTO app.usage_reservations (workspace_id, organization_id, operation_id, key, amount, state)
       SELECT w.id, w.organization_id, $2, 'posts_per_month', 1, $3 FROM app.workspaces AS w WHERE w.id = $1`,
      [ws, id, ["superseded_after_unknown_outcome", "failed"].includes(o.state) ? "released" : "reserved"],
    );
    return id;
  });
}

interface World {
  ws: string;
  planted: Planted;
  target: { variant: string; channel: string };
}
async function world(channels = 1): Promise<World> {
  return t.admin(async (client) => {
    const ws = await freshWorkspace(client);
    const ids: string[] = [];
    for (let n = 0; n < channels; n++) ids.push(await plantChannel(client, ws));
    const planted = await plantPost(client, ws, { channels: ids, state: "scheduled" });
    const target = { variant: planted.variants[0] as string, channel: ids[0] as string };
    await client.query("UPDATE app.post_variants SET schedule_state = 'in_progress' WHERE id = $1", [
      target.variant,
    ]);
    return { ws, planted, target };
  });
}

const resolve = (ws: string, id: string, kind: string, args: Record<string, unknown>) =>
  t.exec(seat(U.editor, ws), RESOLVE, [ws, id, kind, JSON.stringify(args)]);
const LATER = { local_due: "2099-01-01T10:00", due_tz: "UTC", due_at: "2099-01-01T10:00:00Z" };

const opsOf = (ws: string) =>
  t.rows(
    `SELECT o.id, o.state, o.effect, o.reason_code, o.fencing_token::int AS token,
       (SELECT array_agg(u.state ORDER BY u.state) FROM app.usage_reservations AS u WHERE u.operation_id = o.id) AS usage
     FROM app.operations AS o WHERE o.workspace_id = $1 ORDER BY o.created_at, o.id`,
    [ws],
  );
const opOf = async (ws: string, id: string) => (await opsOf(ws)).find((op) => op.id === id);
const variantState = async (id: string) =>
  (await t.rows("SELECT schedule_state FROM app.post_variants WHERE id = $1", [id]))[0]?.schedule_state;
const eventsOf = async (id: string) =>
  (
    await t.rows("SELECT type FROM app.outbox WHERE payload->>'operation_id' = $1 ORDER BY created_at, id", [
      id,
    ])
  ).map((row) => row.type);
// Whether the notice of late proof says a replacement was stopped; undefined when no such notice goes.
const saysStopped = async (id: string) =>
  (
    await t.rows(
      `SELECT payload -> 'replacement_stopped' AS said FROM app.outbox
       WHERE payload->>'operation_id' = $1 AND type = 'operation.late_evidence'`,
      [id],
    )
  ).map((row) => row.said === true)[0];
const booked = async (ws: string) =>
  (
    await t.rows(
      "SELECT count(*)::int AS n FROM app.usage_reservations WHERE workspace_id = $1 AND state = 'booked'",
      [ws],
    )
  )[0]?.n;

async function absenceOf(ws: string, id: string): Promise<string> {
  const answer = await t.exec(
    worker(ws),
    EVIDENCE,
    [ws, id, "absent", "read_back", null, JSON.stringify({ source: "fixture" })],
    "worker",
  );
  expect(answer.error).toBeUndefined();
  return answer.rows[0]?.evidence_id as string;
}

// Each answers with the operation whose send is later proven, and the operation planned in its place, if any.
type Source = (w: World) => Promise<{ sent: string; other?: string }>;
const SOURCES: [string, Source][] = [
  [
    "a person answered that it was not sent, and it waits to be tried again",
    async (w) => {
      const sent = await plantOp(w.ws, w.target, { state: "needs_human", effect: "possible" });
      expect(
        (await resolve(w.ws, sent, "attest_not_executed", { ack_text: "not sent" })).error,
      ).toBeUndefined();
      expect(await opOf(w.ws, sent)).toMatchObject({ state: "retry_wait", effect: "none" });
      return { sent };
    },
  ],
  [
    "a person replaced it",
    async (w) => {
      const sent = await plantOp(w.ws, w.target, { state: "needs_human", effect: "possible" });
      const made = await resolve(w.ws, sent, "supersede", { ack_text: "send again" });
      expect(made.error).toBeUndefined();
      return { sent, other: made.rows[0]?.new_operation_id as string };
    },
  ],
  [
    "a person dropped it",
    async (w) => {
      const sent = await plantOp(w.ws, w.target, { state: "needs_human", effect: "possible" });
      const absence_evidence_id = await absenceOf(w.ws, sent);
      expect((await resolve(w.ws, sent, "drop", { absence_evidence_id })).error).toBeUndefined();
      expect(await opOf(w.ws, sent)).toMatchObject({ state: "cancelled" });
      return { sent };
    },
  ],
  [
    "a person moved it to a new time, and a new operation was made",
    async (w) => {
      const sent = await plantOp(w.ws, w.target, { state: "needs_human", effect: "possible" });
      const absence_evidence_id = await absenceOf(w.ws, sent);
      const moved = await resolve(w.ws, sent, "reschedule", { ...LATER, absence_evidence_id });
      expect(moved.error).toBeUndefined();
      expect(await opOf(w.ws, sent)).toMatchObject({ state: "cancelled" });
      const other = await plantOp(w.ws, w.target, { state: "pending", sent: false });
      return { sent, other };
    },
  ],
  ["it ended as failed", async (w) => ({ sent: await plantOp(w.ws, w.target, { state: "failed" }) })],
  [
    "a person answered that it was not sent, and it then missed its time",
    async (w) => {
      const sent = await plantOp(w.ws, w.target, { state: "needs_human", effect: "possible" });
      expect(
        (await resolve(w.ws, sent, "attest_not_executed", { ack_text: "not sent" })).error,
      ).toBeUndefined();
      await t.admin((client) =>
        client.query("UPDATE app.operations SET state = 'missed', last_actor = 'S' WHERE id = $1", [sent]),
      );
      return { sent };
    },
  ],
];

// Every way a person could send the same part again.
async function refusals(w: World, ids: string[]) {
  const who = seat(U.editor, w.ws);
  const { post, version } = w.planted;
  const variants = [w.target.variant];
  const calls = [
    () => t.exec(who, SCHEDULE_AGAIN, [w.ws, post, variants, version]),
    () => t.exec(who, PUBLISH_NOW, [w.ws, post, variants, version]),
    () => t.exec(who, RESCHEDULE, [w.ws, w.target.variant, JSON.stringify(LATER)]),
    ...ids.flatMap((id) => [
      () => resolve(w.ws, id, "publish_late", {}),
      () => resolve(w.ws, id, "reschedule", LATER),
    ]),
  ];
  const codes: (string | undefined)[] = [];
  for (const call of calls) codes.push((await call()).error?.code);
  return codes;
}

describe("late proof of a send", () => {
  it.each(SOURCES)("publishes the part once and nothing sends it again: %s", async (_name, source) => {
    const w = await world();
    const { sent, other } = await source(w);
    const before = await opsOf(w.ws);

    const answer = await prove(w.ws, sent);

    expect(answer.error).toBeUndefined();
    expect(answer.rows[0]).toMatchObject({ moved: true });
    const token = before.find((op) => op.id === sent)?.token as number;
    expect(await opOf(w.ws, sent)).toMatchObject({ state: "published", token: token + 1, usage: ["booked"] });
    if (other !== undefined) {
      expect(await opOf(w.ws, other)).toMatchObject({
        state: "cancelled",
        effect: "none",
        reason_code: "already_published",
      });
      expect((await eventsOf(other)).filter((type) => type === "operation.cancelled")).toHaveLength(1);
    }
    expect(await opsOf(w.ws)).toHaveLength(before.length);
    expect((await eventsOf(sent)).filter((type) => type === "operation.published")).toHaveLength(1);
    expect(await variantState(w.target.variant)).toBe("settled");
    expect(await booked(w.ws)).toBe(1);

    const codes = await refusals(w, [sent, ...(other === undefined ? [] : [other])]);
    expect(codes).toEqual(codes.map(() => "SH409"));
    expect(await opsOf(w.ws)).toHaveLength(before.length);

    expect((await prove(w.ws, sent)).error).toBeUndefined();
    expect(await booked(w.ws)).toBe(1);
  });
});

describe("late proof beside a replacement", () => {
  it.each([
    ["pending", "none"],
    ["claimed", "none"],
    ["needs_human", "none"],
  ])("stops a replacement that is %s and has sent nothing", async (state, effect) => {
    const w = await world();
    const sent = await plantOp(w.ws, w.target, {
      state: "superseded_after_unknown_outcome",
      effect: "possible",
    });
    const other = await plantOp(w.ws, w.target, { state, effect, sent: false });

    expect((await prove(w.ws, sent)).error).toBeUndefined();

    expect(await opOf(w.ws, sent)).toMatchObject({ state: "published" });
    expect(await opOf(w.ws, other)).toMatchObject({
      state: "cancelled",
      reason_code: "already_published",
      usage: ["released"],
    });
    expect(await saysStopped(sent)).toBe(true);
    expect(await eventsOf(other)).toEqual(["operation.cancelled"]);
  });

  it("takes the lease from the worker that holds the replacement, which can then send nothing", async () => {
    const w = await world();
    const sent = await plantOp(w.ws, w.target, {
      state: "superseded_after_unknown_outcome",
      effect: "possible",
    });
    const other = await plantOp(w.ws, w.target, { state: "claimed", sent: false });
    const held = (await opOf(w.ws, other))?.token as number;

    expect((await prove(w.ws, sent)).error).toBeUndefined();
    const begun = await t.exec(
      { ...worker(w.ws), jobPurpose: "ledger" },
      "SELECT outcome FROM app.operation_attempt_start($1, $2, $3, 'worker-a', 'commit')",
      [w.ws, other, held],
      "worker",
    );

    expect((await opOf(w.ws, other))?.token).toBe(held + 1);
    expect(begun.rows).toEqual([{ outcome: "lost_lease" }]);
  });
});

describe("late proof of a part that was replaced twice", () => {
  it("publishes the first send, stops the third, and only records the second", async () => {
    const w = await world();
    const replaced = { state: "superseded_after_unknown_outcome", effect: "possible" };
    const first = await plantOp(w.ws, w.target, replaced);
    const second = await plantOp(w.ws, w.target, replaced);
    const third = await plantOp(w.ws, w.target, { state: "pending", sent: false });

    expect((await prove(w.ws, first)).error).toBeUndefined();

    expect(await opOf(w.ws, first)).toMatchObject({ state: "published" });
    expect(await opOf(w.ws, third)).toMatchObject({ state: "cancelled", reason_code: "already_published" });
    expect(await eventsOf(third)).toEqual(["operation.cancelled"]);
    const codes = await refusals(w, [first, second, third]);
    expect(codes).toEqual(codes.map(() => "SH409"));

    expect((await prove(w.ws, second)).rows[0]).toMatchObject({ moved: false });
    expect(await opOf(w.ws, second)).toMatchObject({ state: "superseded_after_unknown_outcome" });
    expect(await eventsOf(second)).toEqual(["operation.late_evidence"]);
    // Another send of the part is out, so the notice may not promise that nothing is sent twice.
    expect(await saysStopped(second)).toBe(false);
  });
});

// These hold already; they keep the change from going further than it may.
describe("late proof beside a replacement that may have been sent", () => {
  it.each([
    ["may itself have been sent and waits for a person", { state: "needs_human", effect: "possible" }],
    ["is on its way out", { state: "dispatching", effect: "possible" }],
    ["was itself published", { state: "published", effect: "confirmed" }],
  ])("only records the proof when the replacement %s", async (_name, replacement) => {
    const w = await world();
    const sent = await plantOp(w.ws, w.target, {
      state: "superseded_after_unknown_outcome",
      effect: "possible",
    });
    const other = await plantOp(w.ws, w.target, replacement);
    const before = await opOf(w.ws, other);

    const answer = await prove(w.ws, sent);

    expect(answer.rows[0]).toMatchObject({ moved: false });
    expect(await opOf(w.ws, sent)).toMatchObject({ state: "superseded_after_unknown_outcome" });
    expect(await opOf(w.ws, other)).toEqual(before);
    expect(await eventsOf(sent)).toEqual(["operation.late_evidence"]);
    expect(await saysStopped(sent)).toBe(false);
  });
});

const ledgerJob = (ws: string): TenantCtx => ({ ...worker(ws), jobPurpose: "ledger" });
const MOVE = "SELECT outcome FROM app.operation_transition($1, $2, 1, $3, $4, $5, '{}'::jsonb)";
const moveArgs = (ws: string, id: string, from: string, to: string, actor = "W") => [ws, id, from, to, actor];
const move = (ws: string, id: string, from: string, to: string, actor?: string) =>
  t.exec(ledgerJob(ws), MOVE, moveArgs(ws, id, from, to, actor), "worker");
const REPLACED = { state: "superseded_after_unknown_outcome", effect: "possible" };
const commitsOf = async (id: string) =>
  (
    await t.rows(
      "SELECT count(*)::int AS n FROM app.operation_attempts WHERE operation_id = $1 AND step = 'commit'",
      [id],
    )
  )[0]?.n;
const publishedAt = async (variant: string) =>
  (await t.rows("SELECT published_at IS NOT NULL AS out FROM app.post_variants WHERE id = $1", [variant]))[0]
    ?.out;

// [case, the replacement while the proof arrives, how its own send then ends, the state it is left in]
type End = (w: World, id: string) => Promise<{ error?: { message?: string } | undefined }>;
const ENDS: [string, Op, End, string][] = [
  [
    "a rate limit puts it back in its place",
    { state: "dispatching", effect: "possible", refused: true },
    (w, id) => move(w.ws, id, "dispatching", "pending"),
    "cancelled",
  ],
  [
    "a rate limit refuses it",
    { state: "dispatching", effect: "possible", refused: true },
    (w, id) => move(w.ws, id, "dispatching", "retry_wait"),
    "cancelled",
  ],
  [
    "the read-back shows that it is absent",
    { state: "reconciling", effect: "possible" },
    async (w, id) => {
      await absenceOf(w.ws, id);
      return move(w.ws, id, "reconciling", "retry_wait", "R");
    },
    "cancelled",
  ],
  [
    "a person answers that it was not posted",
    { state: "needs_human", effect: "possible" },
    (w, id) => resolve(w.ws, id, "attest_not_executed", { ack_text: "not posted" }),
    "cancelled",
  ],
  [
    "the provider refuses it for good",
    { state: "dispatching", effect: "possible", refused: true },
    (w, id) => move(w.ws, id, "dispatching", "failed"),
    "failed",
  ],
];

describe("late proof while the replacement is out", () => {
  it.each(ENDS)("publishes the first send when %s", async (_name, replacement, end, left) => {
    const w = await world();
    const sent = await plantOp(w.ws, w.target, REPLACED);
    const other = await plantOp(w.ws, w.target, replacement);
    expect((await prove(w.ws, sent)).rows[0]).toMatchObject({ moved: false });

    expect((await end(w, other)).error).toBeUndefined();

    expect(await opOf(w.ws, other)).toMatchObject({ state: left, effect: "none", usage: ["released"] });
    const cancels = (await eventsOf(other)).filter((type) => type === "operation.cancelled");
    expect(cancels).toHaveLength(left === "cancelled" ? 1 : 0);
    expect(await opOf(w.ws, sent)).toMatchObject({ state: "published", usage: ["booked"] });
    expect(await commitsOf(other)).toBe(1);
    // A person is told of the replacement that was stopped, and of none that ended by itself.
    expect(await saysStopped(other)).toBe(left === "cancelled" ? true : undefined);
    expect(await eventsOf(sent)).toEqual(["operation.late_evidence", "operation.published"]);
    expect(await variantState(w.target.variant)).toBe("settled");
    expect(await publishedAt(w.target.variant)).toBe(true);
  });

  // Holds already: a replacement that is itself out keeps the one place of the part.
  it("leaves the first send replaced when the replacement is published", async () => {
    const w = await world();
    const sent = await plantOp(w.ws, w.target, REPLACED);
    const other = await plantOp(w.ws, w.target, { state: "needs_human", effect: "possible" });
    await prove(w.ws, sent);

    expect((await resolve(w.ws, other, "attest_published", {})).error).toBeUndefined();

    expect(await opOf(w.ws, other)).toMatchObject({ state: "published" });
    expect(await opOf(w.ws, sent)).toMatchObject({ state: "superseded_after_unknown_outcome" });
    expect(await eventsOf(sent)).toEqual(["operation.late_evidence"]);
  });
});

describe("late proof at the moment the replacement ends", () => {
  it.each([1, 2] as const)(
    "ends with one post when the proof and the replacement's refusal meet: writer %s first",
    async (first) => {
      const w = await world();
      const sent = await plantOp(w.ws, w.target, REPLACED);
      const other = await plantOp(w.ws, w.target, {
        state: "dispatching",
        effect: "possible",
        refused: true,
      });
      const job = (ctx: TenantCtx) => () => openTx(t.pool("worker"), ctx);
      const proves = { open: job(worker(w.ws)), sql: EVIDENCE, params: proofArgs(w.ws, sent) };
      const params = moveArgs(w.ws, other, "dispatching", "retry_wait");
      const ends = { open: job(ledgerJob(w.ws)), sql: MOVE, params };
      const [one, two] = first === 1 ? [proves, ends] : [ends, proves];

      const result = await holdThenRace(t.rows, await one.open(), await two.open(), (client, n) => {
        const { sql, params } = n === 1 ? one : two;
        return client.query(sql, params);
      });

      expect(result.secondError).toBeUndefined();
      expect(await opOf(w.ws, sent)).toMatchObject({ state: "published" });
      expect(await opOf(w.ws, other)).toMatchObject({ state: "cancelled", reason_code: "already_published" });
    },
  );
});

describe("a second send of a part that is proven out", () => {
  // A replacement that had missed its time and is found after, or one that waits for a person and is moved to a new
  // time on proof that it was not sent.
  it.each([
    ["publish_late", { state: "missed", sent: false }],
    ["reschedule", { state: "needs_human", effect: "possible" }],
  ] as const)("refuses %s and makes nothing", async (kind, replacement) => {
    const w = await world();
    const sent = await plantOp(w.ws, w.target, REPLACED);
    expect((await prove(w.ws, sent)).error).toBeUndefined();
    const other = await plantOp(w.ws, w.target, replacement);
    const args = kind === "reschedule" ? { ...LATER, absence_evidence_id: await absenceOf(w.ws, other) } : {};
    const before = await opsOf(w.ws);

    const answer = await resolve(w.ws, other, kind, args);

    expect(answer.error).toMatchObject({ code: "SH409", message: "resolve_operation: already_published" });
    expect(await opsOf(w.ws)).toEqual(before);
  });
});

describe("giving up a replacement of a part that is proven out", () => {
  // The replacement ended unknown after the proof. Replacing it only gives it up: nothing is made or sent, so neither
  // the channel nor an approval is asked, and the proven send takes the published place.
  it.each([
    ["unverified", false],
    ["needs_human", false],
    ["needs_human", true],
  ] as const)(
    "gives up a %s replacement and publishes the proven send, post covered by approval: %s",
    async (state, covered) => {
      const w = await world();
      const sent = await plantOp(w.ws, w.target, REPLACED);
      const other = await plantOp(w.ws, w.target, { state, effect: "possible" });
      expect((await prove(w.ws, sent)).rows[0]).toMatchObject({ moved: false });
      await replica(async (client) => {
        await client.query("UPDATE app.channels SET connection_state = 'disconnected' WHERE id = $1", [
          w.target.channel,
        ]);
      });
      if (covered) await t.admin((client) => plantPolicy(client, w.ws));

      const answer = await resolve(w.ws, other, "supersede", { ack_text: "send again" });

      expect(answer.error).toBeUndefined();
      expect(answer.rows).toEqual([{ new_operation_id: null }]);
      expect(await opOf(w.ws, sent)).toMatchObject({ state: "published", usage: ["booked"] });
      expect(await opOf(w.ws, other)).toMatchObject({
        state: "superseded_after_unknown_outcome",
        usage: ["released"],
      });
      expect(await opsOf(w.ws)).toHaveLength(2);
      expect((await eventsOf(sent)).filter((type) => type === "operation.published")).toHaveLength(1);
      expect(await variantState(w.target.variant)).toBe("settled");
    },
  );
});

describe("the commit call of a part that is proven out", () => {
  it.each(["start", "proof"] as const)(
    "lets at most one send out when the commit call and the proof meet: the %s comes first",
    async (first) => {
      const w = await world();
      const sent = await plantOp(w.ws, w.target, REPLACED);
      const other = await plantOp(w.ws, w.target, { state: "claimed", sent: false });
      const starts = {
        open: () => openTx(t.pool("worker"), ledgerJob(w.ws)),
        sql: "SELECT outcome FROM app.operation_attempt_start($1, $2, 1, 'worker-a', 'commit')",
        params: [w.ws, other],
      };
      const proves = {
        open: () => openTx(t.pool("worker"), worker(w.ws)),
        sql: EVIDENCE,
        params: proofArgs(w.ws, sent),
      };
      const [one, two] = first === "start" ? [starts, proves] : [proves, starts];
      const answers: unknown[] = [];

      const result = await holdThenRace(t.rows, await one.open(), await two.open(), async (client, n) => {
        const { sql, params } = n === 1 ? one : two;
        answers[n - 1] = (await client.query(sql, params)).rows[0];
      });

      expect(result.secondError).toBeUndefined();
      expect(answers[first === "start" ? 0 : 1]).toEqual({
        outcome: first === "start" ? "started" : "lost_lease",
      });
      expect(await commitsOf(other)).toBe(first === "start" ? 1 : 0);
      expect(await opOf(w.ws, other)).toMatchObject({
        state: first === "start" ? "dispatching" : "cancelled",
      });
      expect(await opOf(w.ws, sent)).toMatchObject({
        state: first === "start" ? "superseded_after_unknown_outcome" : "published",
      });
    },
  );
});

describe("the commit call beside proof that is already there", () => {
  // [case, whether an earlier send of the part holds proof, the answer, the waiting one after it]
  it.each([
    ["is refused while another send holds proof", true, "already_published", "claimed"],
    ["starts as before without proof", false, "started", "dispatching"],
  ])("the commit call %s", async (_name, proven, outcome, left) => {
    const w = await world();
    const sent = await plantOp(w.ws, w.target, REPLACED);
    const other = await plantOp(w.ws, w.target, { state: "claimed", sent: false });
    if (proven) {
      await replica((client) =>
        client.query(
          `INSERT INTO app.operation_evidence (workspace_id, operation_id, part_index, kind, level, outcome_kind,
             external_id, source) VALUES ($1, $2, 0, 'accepted', 'receipt', 'post', 'ext-late', 'fixture')`,
          [w.ws, sent],
        ),
      );
    }

    const begun = await t.exec(
      ledgerJob(w.ws),
      "SELECT outcome FROM app.operation_attempt_start($1, $2, 1, 'worker-a', 'commit')",
      [w.ws, other],
      "worker",
    );

    expect(begun.rows).toEqual([{ outcome }]);
    expect(await opOf(w.ws, other)).toMatchObject({ state: left });
    expect(await commitsOf(other)).toBe(proven ? 0 : 1);
    if (!proven) return;
    // The worker then hands the row back, and that move ends it.
    expect((await move(w.ws, other, "claimed", "retry_wait")).error).toBeUndefined();
    expect(await opOf(w.ws, other)).toMatchObject({ state: "cancelled", reason_code: "already_published" });
    expect(await opOf(w.ws, sent)).toMatchObject({ state: "published" });
  });
});

describe("late proof of a later part of a thread", () => {
  it("publishes the part and stops only that part's replacement", async () => {
    const w = await world();
    await plantOp(w.ws, w.target, { state: "published", effect: "confirmed" });
    const sent = await plantOp(w.ws, w.target, {
      state: "superseded_after_unknown_outcome",
      effect: "possible",
      part: 1,
    });
    const other = await plantOp(w.ws, w.target, { state: "pending", part: 1, sent: false });

    expect((await prove(w.ws, sent)).error).toBeUndefined();

    expect(await opOf(w.ws, sent)).toMatchObject({ state: "published" });
    expect(await opOf(w.ws, other)).toMatchObject({ state: "cancelled", reason_code: "already_published" });
  });
});

const calendarOf = async (variant: string) =>
  (
    await t.rows("SELECT state, operation_state FROM app.calendar_items_v WHERE variant_id = $1", [variant])
  )[0];
async function portalStatuses(w: World) {
  const { link } = await t.admin((client) => plantShareLink(client, w.ws, "calendar"));
  const due = (await t.rows("SELECT due_at FROM app.post_variants WHERE id = $1", [w.target.variant]))[0]
    ?.due_at;
  const day = 86_400_000;
  const answer = await portalExec(
    t.pool("app"),
    shareCtx(w.ws, link),
    "calendar",
    "SELECT status FROM app.share_calendar_range($1, $2::timestamptz, $3::timestamptz)",
    [w.ws, new Date(Date.parse(String(due)) - day), new Date(Date.parse(String(due)) + day)],
  );
  return answer.error?.message ?? answer.rows.map((row) => row.status);
}

// The stopped send is the newest operation of the post, and nothing was sent by it: no reader may speak for the post
// by it.
describe("a replacement stopped because the part is already out", () => {
  it("is not what a calendar or a time change says of the post", async () => {
    const w = await world();
    const sent = await plantOp(w.ws, w.target, { state: "needs_human", effect: "possible" });
    expect((await resolve(w.ws, sent, "supersede", { ack_text: "send again" })).error).toBeUndefined();
    expect((await prove(w.ws, sent)).error).toBeUndefined();

    expect(await calendarOf(w.target.variant)).toEqual({ state: "published", operation_state: "published" });
    expect(await portalStatuses(w)).toEqual(["published"]);
    const moved = await t.exec(seat(U.editor, w.ws), RESCHEDULE, [
      w.ws,
      w.target.variant,
      JSON.stringify(LATER),
    ]);
    expect(moved.error?.message).toBe("post: use_edit");
  });
});

// The worker takes the resend and makes its commit call.
async function sendOut(w: World, id: string): Promise<number> {
  const claimed = await t.exec(
    ledgerJob(w.ws),
    "SELECT id, fencing_token::int AS token FROM app.claim_operations('publish.approval-floor', 500, 'worker-a')",
    [],
    "worker",
  );
  const token = claimed.rows.find((row) => row.id === id)?.token as number;
  const begun = await t.exec(
    ledgerJob(w.ws),
    "SELECT outcome FROM app.operation_attempt_start($1, $2, $3, 'worker-a', 'commit')",
    [w.ws, id, token],
    "worker",
  );
  expect(begun.rows).toEqual([{ outcome: "started" }]);
  return token;
}
async function refuseSend(w: World, id: string, token: number) {
  const attempt = await t.rows("SELECT id FROM app.operation_attempts WHERE operation_id = $1", [id]);
  const finished = await t.exec(
    ledgerJob(w.ws),
    "SELECT outcome FROM app.operation_attempt_finish($1, $2, $3, $4::jsonb)",
    [w.ws, attempt[0]?.id, token, JSON.stringify({ effect: "none", http_status: 400 })],
    "worker",
  );
  expect(finished.rows).toEqual([{ outcome: "finished" }]);
  const moved = await t.exec(
    ledgerJob(w.ws),
    "SELECT outcome FROM app.operation_transition($1, $2, $3, 'dispatching', 'failed', 'W', '{}'::jsonb)",
    [w.ws, id, token],
    "worker",
  );
  expect(moved.rows).toEqual([{ outcome: "moved" }]);
}
const proven = async (w: World, id: string) => expect((await prove(w.ws, id)).error).toBeUndefined();

// Each takes the first send, whose outcome is unknown, and the resend a person made of it, to the proof of the first
// and the end of the resend without going out.
type ResendEnd = (w: World, sent: string, again: string) => Promise<unknown>;
const RESEND_ENDS: [string, ResendEnd][] = [
  [
    "was refused by the network, and the proof came after",
    async (w, sent, again) => {
      await refuseSend(w, again, await sendOut(w, again));
      await proven(w, sent);
    },
  ],
  [
    "was out when the proof came, and was then refused",
    async (w, sent, again) => {
      const token = await sendOut(w, again);
      await proven(w, sent);
      await refuseSend(w, again, token);
    },
  ],
  [
    "missed its time, and the proof came after",
    async (w, sent, again) => {
      await replica((client) =>
        client.query(
          "UPDATE app.operations SET lateness_deadline = now() - interval '1 hour' WHERE id = $1",
          [again],
        ),
      );
      await t.exec(ledgerJob(w.ws), "SELECT app.sweep_due_moves()", [], "worker");
      expect((await opOf(w.ws, again))?.state).toBe("missed");
      await proven(w, sent);
    },
  ],
  [
    "was cancelled by a person, and the proof came after",
    async (w, sent, again) => {
      const cancelled = await t.exec(seat(U.editor, w.ws), "SELECT app.operation_cancel($1, $2)", [
        w.ws,
        again,
      ]);
      expect(cancelled.error).toBeUndefined();
      await proven(w, sent);
    },
  ],
];

async function unknownSentAgain() {
  const w = await world();
  const sent = await plantOp(w.ws, w.target, { state: "needs_human", effect: "possible" });
  const made = await resolve(w.ws, sent, "supersede", { ack_text: "send again" });
  expect(made.error).toBeUndefined();
  return { w, sent, again: made.rows[0]?.new_operation_id as string };
}

describe("a resend that ended by itself beside the send that went out", () => {
  it.each(RESEND_ENDS)("is not what a reader says of the post when it %s", async (_name, end) => {
    const { w, sent, again } = await unknownSentAgain();
    await end(w, sent, again);
    expect(await opOf(w.ws, sent)).toMatchObject({ state: "published" });
    expect((await opOf(w.ws, again))?.state).not.toBe("published");
    expect(await calendarOf(w.target.variant)).toEqual({ state: "published", operation_state: "published" });
    expect(await portalStatuses(w)).toEqual(["published"]);
    const moved = await t.exec(seat(U.editor, w.ws), RESCHEDULE, [
      w.ws,
      w.target.variant,
      JSON.stringify(LATER),
    ]);
    expect(moved.error?.message).toBe("post: use_edit");
    const before = await opsOf(w.ws);
    const codes = await refusals(w, [sent, again]);
    expect(codes).toEqual(codes.map(() => "SH409"));
    const admitted = await t.exec(
      LEDGER,
      "SELECT * FROM app.admit_due_targets(100, $1::jsonb)",
      [FACTS],
      "worker",
    );
    expect(admitted.error).toBeUndefined();
    expect(await opsOf(w.ws)).toHaveLength(before.length);
  });

  it("still says failed when the first send never went out", async () => {
    const { w, again } = await unknownSentAgain();
    await refuseSend(w, again, await sendOut(w, again));
    expect(await calendarOf(w.target.variant)).toEqual({ state: "failed", operation_state: "failed" });
  });
});

// The replacement is not an operation yet: the variant waits for its time in a slot of a queue, and is already due, so
// a queue that still held it would send it at once.
async function queued() {
  const w = await world();
  const sent = await plantOp(w.ws, w.target, {
    state: "superseded_after_unknown_outcome",
    effect: "possible",
  });
  await replica(async (client) => {
    await client.query(
      "UPDATE app.post_variants SET schedule_state = 'scheduled', due_at = now() - interval '30 seconds' WHERE id = $1",
      [w.target.variant],
    );
    const queue = (
      await client.query(
        "INSERT INTO app.queues (workspace_id, name, tz) VALUES ($1, 'late', 'UTC') RETURNING id",
        [w.ws],
      )
    ).rows[0].id as string;
    await client.query(
      `INSERT INTO app.queue_slot_claims (workspace_id, queue_id, slot_at, post_id)
       SELECT $1, $2, due_at, post_id FROM app.post_variants WHERE id = $3`,
      [w.ws, queue, w.target.variant],
    );
    await client.query(
      `UPDATE app.posts SET queue_id = $2, queue_slot_at = (SELECT due_at FROM app.post_variants WHERE id = $3)
       WHERE id = $1`,
      [w.planted.post, queue, w.target.variant],
    );
  });
  return { ...w, sent };
}
const slotOf = async (post: string) =>
  (
    await t.rows(
      `SELECT p.queue_slot_at IS NULL AS free,
         (SELECT count(*)::int FROM app.queue_slot_claims AS c WHERE c.post_id = p.id) AS claims
       FROM app.posts AS p WHERE p.id = $1`,
      [post],
    )
  )[0];
const LEDGER_JOB: TenantCtx = { principalKind: "job", principalId: randomUUID(), jobPurpose: "ledger" };
const PROVIDERS = JSON.stringify({
  "approval-floor": { margin_seconds: 300, lease_seconds: { publish: 60, edit: 60, delete: 60 } },
});

describe("late proof while the replacement waits in a queue slot", () => {
  it("frees the slot, stops the replacement and leaves the queue nothing to send", async () => {
    const w = await queued();
    expect(await slotOf(w.planted.post)).toEqual({ free: false, claims: 1 });

    expect((await prove(w.ws, w.sent)).error).toBeUndefined();

    expect(await slotOf(w.planted.post)).toEqual({ free: true, claims: 0 });
    expect(await variantState(w.target.variant)).toBe("settled");
    expect(await saysStopped(w.sent)).toBe(true);
    const admitted = await t.exec(
      LEDGER_JOB,
      "SELECT * FROM app.admit_due_targets($1, $2::jsonb)",
      [500, PROVIDERS],
      "worker",
    );
    expect(admitted.error).toBeUndefined();
    expect((await opsOf(w.ws)).map((op) => [op.id, op.state])).toEqual([[w.sent, "published"]]);
  });
});

// The part was replaced, and the replacement is not an operation yet: it waits for an approver.
async function waiting(channels: number, kind = "publish") {
  const w = await world(channels);
  const sent = await plantOp(w.ws, w.target, {
    state: "superseded_after_unknown_outcome",
    effect: "possible",
  });
  const request = await t.admin(async (client) => {
    const { policy, plan } = await plantPolicy(client, w.ws);
    await client.query(
      `UPDATE app.post_variants SET schedule_state = 'needs_approval', frozen_version_id = $2
       WHERE post_id = $1`,
      [w.planted.post, w.planted.version],
    );
    return plantRequest(client, w.ws, { planted: w.planted, policy, plan, kind });
  });
  return { ...w, sent, request };
}

const requestOf = async (id: string) =>
  (
    await t.rows(
      `SELECT state, ARRAY(SELECT jsonb_object_keys(variant_fingerprints)) AS variants
       FROM app.approval_requests WHERE id = $1`,
      [id],
    )
  )[0];
const decide = (ws: string, request: string) =>
  t.exec(seat(U.approver, ws), DECIDE, [ws, request, FACTS, requestId(), IP]);

describe("late proof and the locks of an approval", () => {
  // Holds already: only proof of a post may wait for an approver's locks.
  it("records that nothing was found without waiting for the approval locks", async () => {
    const w = await waiting(1);
    const holder = await openTx(t.adminPool(), null);
    try {
      await holder.query("SELECT 1 FROM app.approval_requests WHERE id = $1 FOR UPDATE", [w.request]);
      expect(await absenceOf(w.ws, w.sent)).toEqual(expect.any(String));
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
    }
  });
});

describe("late proof while the replacement waits for approval", () => {
  it.each(["publish", "budget"])("withdraws a %s request that holds only this channel", async (kind) => {
    const w = await waiting(1, kind);

    expect((await prove(w.ws, w.sent)).error).toBeUndefined();

    expect(await opOf(w.ws, w.sent)).toMatchObject({ state: "published" });
    expect(await requestOf(w.request)).toMatchObject({ state: "withdrawn" });
    expect(await variantState(w.target.variant)).toBe("settled");
    expect(await saysStopped(w.sent)).toBe(true);
  });

  it("takes only this channel out of the request, and the other can still be approved", async () => {
    const w = await waiting(2);
    const second = w.planted.variants[1] as string;

    expect((await prove(w.ws, w.sent)).error).toBeUndefined();

    expect(await requestOf(w.request)).toEqual({ state: "open", variants: [second] });
    expect(await variantState(second)).toBe("needs_approval");
    expect((await decide(w.ws, w.request)).error).toBeUndefined();
    expect(await variantState(second)).toBe("scheduled");
    expect(await variantState(w.target.variant)).toBe("settled");
  });

  it.each([1, 2] as const)(
    "does not deadlock with an approver deciding at the same time: writer %s first",
    async (first) => {
      const w = await waiting(2);
      const approver = () => openTx(t.pool("app"), seat(U.approver, w.ws));
      const job = () => openTx(t.pool("worker"), worker(w.ws));
      const decides = { open: approver, sql: DECIDE, params: [w.ws, w.request, FACTS, requestId(), IP] };
      const proves = { open: job, sql: EVIDENCE, params: proofArgs(w.ws, w.sent) };
      const [one, two] = first === 1 ? [decides, proves] : [proves, decides];

      const result = await holdThenRace(t.rows, await one.open(), await two.open(), (client, n) => {
        const { sql, params } = n === 1 ? one : two;
        return client.query(sql, params);
      });

      expect(result.secondError).toBeUndefined();
      expect(await opOf(w.ws, w.sent)).toMatchObject({ state: "published" });
      expect(await variantState(w.target.variant)).toBe("settled");
      expect(await variantState(w.planted.variants[1] as string)).toBe("scheduled");
    },
  );
});
