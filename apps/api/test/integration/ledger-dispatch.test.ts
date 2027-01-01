import { withTenant } from "@shoutory/db/context";
import type { ProviderAdapter } from "@shoutory/provider-sdk/adapter";
import { fixtureManifest } from "@shoutory/testkit/fixture-provider/manifest";
import { describe, expect, it } from "vitest";
import {
  admin,
  appPool,
  called,
  type Env,
  holdFirst,
  isCommit,
  isPrepare,
  isReadBack,
  ledger,
  makeEnv,
  marked,
  opOf,
  type Plant,
  plant,
  queueOf,
  READ_BACK_ONLY,
  recover,
  rows,
  sleep,
  takeBack,
  typesOf,
  useDispatchEnv,
} from "../support/ledger-dispatch-env.js";

useDispatchEnv();

// [crash, the call that is held (it never reaches the provider), what runs first, the plant, the state the sweep leaves]
type Crash = [
  string,
  ((url: string, method: string) => boolean) | undefined,
  "turn" | "resend" | "none",
  Plant,
  string,
];
const CRASHES: Crash[] = [
  ["claim", undefined, "none", {}, "pending"],
  ["prepare", isPrepare, "turn", {}, "pending"],
  ["after the marker, before the send", isCommit, "turn", {}, "unknown_external_state"],
  ["before the commit", undefined, "turn", {}, "pending"],
  ["after the commit, before the receipt", isCommit, "turn", {}, "unknown_external_state"],
  [
    "during the resend that follows a read-back",
    isCommit,
    "resend",
    { state: "unknown_external_state", effect: "possible", reconcile: true },
    "unknown_external_state",
  ],
];
describe("a crash at every step of a dispatch", () => {
  it.each(CRASHES)(
    "%s ends in a defined state with at most one create at the provider",
    async (name, match, first, planted, left) => {
      const hold = holdFirst(match ?? (() => false));
      let current = "";
      let ended = false;
      const e = await makeEnv({
        hold,
        before: async (route) => {
          // The lease ends once, while the provider is validating: the commit that follows is no longer the worker's.
          if (name !== "before the commit" || route !== "POST /v1/validate" || ended) return;
          ended = true;
          await takeBack(current);
        },
      });
      try {
        current = await plant(e, planted);
        if (planted.state !== undefined) await marked(current);
        if (name === "claim") {
          await ledger("SELECT * FROM app.claim_operations($1, 1, 'dead')", [e.queueName]);
          expect((await opOf(current)).state).toBe("claimed");
          await takeBack(current);
        } else {
          // The resend is the next publish turn after the tick's move back to retry (a second tick makes the row due).
          if (first === "resend") {
            await e.tick();
            await e.tick();
          }
          const running = e.turn();
          if (match) {
            await called(hold);
            await takeBack(current, e.sweepNow);
          }
          await running;
        }
        expect((await opOf(current)).state).toBe(left);
        hold.release();
        await recover(e, current);
        expect(await opOf(current)).toMatchObject({ state: "published", effect: "confirmed" });
        expect(e.sim.effects()).toBe(1);
        expect(e.sim.stored().length).toBe(1);
        if (first === "resend") {
          // Each commit has its own marker and raised the attempt count: the planted one, the held one and the resend.
          const [marks] = await rows(
            `SELECT count(*)::int AS n, count(effect_started_at)::int AS marked FROM app.operation_attempts
              WHERE operation_id = $1 AND step = 'commit'`,
            [current],
          );
          expect(marks).toEqual({ n: 3, marked: 3 });
          expect(await opOf(current)).toMatchObject({ attempt_count: 2 });
        }
      } finally {
        hold.release();
        await e.close();
      }
    },
    90_000,
  );
});

// The last step of a crash matrix: the worker dies while it reads the post back. Its lease ends, the sweep puts the row
// back to unknown, and the next read finds the post: never a second send.
describe("a kill during the read-back (floor)", () => {
  it("ends unknown after the sweep, then the next read-back finds the post: published, one create", async () => {
    const hold = holdFirst(isReadBack);
    const e = await makeEnv({ hold, lease: 24 });
    try {
      // The post is at the provider and the worker never saw the answer: the row waits for a read of that post.
      const made = await fetch(`${e.sim.url}/v1/posts`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "hello dispatch" }),
      });
      const { id: remote } = (await made.json()) as { id: string };
      const id = await plant(e, { state: "unknown_external_state", effect: "possible", reconcile: true });
      await marked(id, remote, 120);
      const reading = e.tick();
      await called(hold);
      await takeBack(id, e.sweepNow);
      expect(await opOf(id)).toMatchObject({ state: "unknown_external_state", effect: "possible", token: 3 });
      await reading;
      await recover(e, id);
      expect(await opOf(id)).toMatchObject({ state: "published", effect: "confirmed" });
      expect(e.sim.effects()).toBe(1);
      expect(e.sim.stored()).toHaveLength(1);
    } finally {
      hold.release();
      await e.close();
    }
  }, 90_000);
});

// [what changed at the provider's side of the target between the timeout and the resend, the state the turn leaves]
const GONE: [string, string, string][] = [
  [
    "the post was archived",
    `UPDATE app.posts p SET status = 'archived' FROM app.post_variants v JOIN app.operations o ON o.variant_id = v.id
      WHERE v.post_id = p.id AND o.id = $1`,
    // The first send had no answer, so the row cannot end as not done.
    "needs_human",
  ],
  [
    "the channel was disabled",
    `UPDATE app.channels c SET connection_state = 'disabled' FROM app.operations o
      WHERE o.channel_id = c.id AND o.id = $1`,
    "pending",
  ],
];
describe("a resend after an unknown outcome", () => {
  it.each(GONE)(
    "is never sent when %s in between",
    async (_name, change, after) => {
      const e = await makeEnv();
      try {
        const id = await plant(e, { state: "unknown_external_state", effect: "possible", reconcile: true });
        await marked(id);
        await e.tick();
        expect(await opOf(id)).toMatchObject({ state: "retry_wait", effect: "none", queue: e.queueName });
        await rows(change, [id]);
        await e.tick();
        await e.turn();
        expect((await opOf(id)).state).toBe(after);
        expect(e.commits.count).toBe(0);
        expect(e.sim.effects()).toBe(0);
      } finally {
        await e.close();
      }
    },
    30_000,
  );
});

// An earlier send of the same part that was given up on and is now proven to have made its post.
const provenEarlierSend = (id: string) =>
  admin(async (client) => {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    const made = await client.query(
      `INSERT INTO app.operations (workspace_id, variant_id, channel_id, provider_id, queue, kind, part_index, state,
         effect, fencing_token, last_actor, due_at, lateness_deadline, idempotency_marker, requested_by)
       SELECT workspace_id, variant_id, channel_id, provider_id, queue, kind, part_index,
         'superseded_after_unknown_outcome', 'possible', 1, 'U', due_at, lateness_deadline,
         idempotency_marker || '-earlier', requested_by FROM app.operations WHERE id = $1
       RETURNING id, workspace_id`,
      [id],
    );
    await client.query(
      `INSERT INTO app.operation_evidence (workspace_id, operation_id, part_index, kind, level, outcome_kind,
         external_id, source) VALUES ($1, $2, 0, 'accepted', 'receipt', 'post', 'ext-earlier', 'fixture')`,
      [made.rows[0].workspace_id, made.rows[0].id],
    );
    await client.query("COMMIT");
  });

describe("a keyed resend beside an earlier send that is proven out (floor)", () => {
  it("goes to a person and calls the provider for nothing", async () => {
    const e = await makeEnv();
    try {
      const id = await plant(e, { state: "unknown_external_state", effect: "possible", reconcile: true });
      await marked(id);
      await provenEarlierSend(id);
      await e.tick();
      expect(await opOf(id)).toMatchObject({ state: "needs_human", effect: "possible" });
      await e.turn();
      expect(e.commits.count).toBe(0);
      expect(e.sim.effects()).toBe(0);
    } finally {
      await e.close();
    }
  }, 30_000);
});

// An earlier send of the row was left without an answer, so a refusal of this one says nothing about that one.
describe("a second send that is refused for good never says the first did not arrive", () => {
  it.each<[string, Plant, number]>([
    ["the network refuses it", {}, 400],
    ["its preparation fails", { unreadable: true }, 200],
  ])(
    "when %s",
    async (_name, planted, status) => {
      const e = await makeEnv();
      try {
        const id = await plant(e, planted);
        await rows(
          `INSERT INTO app.operation_attempts (workspace_id, operation_id, attempt_no, step, fencing_token,
           effect_started_at, finished_at, effect)
         SELECT workspace_id, id, 1, 'commit', 1, now() - interval '5 minutes', now() - interval '4 minutes',
           'possible' FROM app.operations WHERE id = $1`,
          [id],
        );
        if (status !== 200) e.sim.arm("commit", { kind: "respond", status });
        await e.turn();
        expect(await opOf(id)).toMatchObject({ state: "needs_human", effect: "possible" });
      } finally {
        await e.close();
      }
    },
    30_000,
  );
});

// [case, the channel and the operation afterwards, the planted operation, the provider's answer to the credential check]
const REVOKED: [string, string, string, Plant, number][] = [
  ["a send refused 401, the check confirms", "needs_reconnect", "blocked_reconnect", {}, 401],
  ["a send refused 401, the check answers 503", "connected", "retry_wait", {}, 503],
  [
    "a read-back refused 401, the check confirms",
    "needs_reconnect",
    "blocked_reconnect",
    { state: "unknown_external_state", effect: "possible", reconcile: true },
    401,
  ],
  // The revocation cannot move a channel disabled meanwhile, so the row is read back again later.
  [
    "a read-back refused 401 on a disabled channel, the check confirms",
    "disabled",
    "unknown_external_state",
    { state: "unknown_external_state", effect: "possible", reconcile: true },
    401,
  ],
];
describe("a revoked grant (floor)", () => {
  it.each(REVOKED)(
    "%s: the channel is %s and the operation %s, never failed",
    async (_name, channelState, opState, planted, check) => {
      const e = await makeEnv();
      try {
        const id = await plant(e, planted);
        e.sim.armAccount({ kind: "respond", status: check });
        if (channelState === "disabled")
          await rows(
            "UPDATE app.channels c SET connection_state = 'disabled', disabled_from_state = 'connected' FROM app.operations o WHERE o.channel_id = c.id AND o.id = $1",
            [id],
          );
        if (planted.reconcile) {
          await marked(id, "post-77");
          e.sim.arm("readBack", { kind: "respond", status: 401 });
          await e.tick();
        } else {
          e.sim.arm("commit", { kind: "respond", status: 401 });
          await e.turn();
          expect(await opOf(id)).toMatchObject({ state: "retry_wait", effect: "none" });
          if (channelState !== "connected") {
            await rows("UPDATE app.operations SET next_attempt_at = now() WHERE id = $1", [id]);
            await e.tick();
            await e.turn();
          }
        }
        const [channel] = await rows(
          "SELECT c.connection_state, c.state_reason FROM app.channels c JOIN app.operations o ON o.channel_id = c.id WHERE o.id = $1",
          [id],
        );
        expect(channel).toEqual({
          connection_state: channelState,
          state_reason: channelState === "needs_reconnect" ? "revoked_confirmed" : null,
        });
        expect((await opOf(id)).state).toBe(opState);
        expect(e.sim.effects()).toBe(0);
      } finally {
        await e.close();
      }
    },
    30_000,
  );
});

// [the adapter's account check (absent: it needs the account's id), the channel afterwards]
const CHECKS: [string, ProviderAdapter["inspect"] | undefined, string][] = [
  ["a check that needs the account's id", undefined, "needs_reconnect"],
  [
    "a check the adapter's own code fails",
    async () => {
      throw new Error("the check broke");
    },
    "connected",
  ],
];
const needsAccount =
  (built: ProviderAdapter): ProviderAdapter["inspect"] =>
  async (context, input) => {
    if (input.providerAccountId === undefined) throw new Error("the check needs the account");
    return built.inspect(context, input);
  };
describe("a send refused for a revoked token (floor)", () => {
  it.each(CHECKS)(
    "%s: the answer is written with no effect and the state is never unknown",
    async (_name, inspect, channelState) => {
      const e = await makeEnv({
        adapter: (built) => ({ ...built, inspect: inspect ?? needsAccount(built) }),
      });
      try {
        const id = await plant(e);
        e.sim.armAccount({ kind: "respond", status: 401 });
        e.sim.arm("commit", { kind: "respond", status: 401 });
        await e.turn();
        expect(await opOf(id)).toMatchObject({ state: "retry_wait", effect: "none", open: 0 });
        const [channel] = await rows(
          "SELECT c.connection_state FROM app.channels c JOIN app.operations o ON o.channel_id = c.id WHERE o.id = $1",
          [id],
        );
        expect(channel?.connection_state).toBe(channelState);
        if (channelState === "needs_reconnect") {
          await rows("UPDATE app.operations SET next_attempt_at = now() WHERE id = $1", [id]);
          await e.tick();
          await e.turn();
          expect((await opOf(id)).state).toBe("blocked_reconnect");
        }
        expect(e.sim.effects()).toBe(0);
      } finally {
        await e.close();
      }
    },
    30_000,
  );
});

describe("an absence read before a resend", () => {
  it("does not count for the cycle after it: the old id is not read again", async () => {
    const e = await makeEnv({
      manifest: {
        readBackGapSeconds: 1,
        idempotency: { ...fixtureManifest.idempotency, keyWindowSeconds: 100 },
      },
    });
    try {
      const id = await plant(e, { state: "unknown_external_state", effect: "possible", reconcile: true });
      await marked(id, "gone-1", 120);
      await e.tick();
      await rows("UPDATE app.operations SET next_check_at = now() WHERE id = $1", [id]);
      await sleep(1_200);
      await e.tick();
      expect(await opOf(id)).toMatchObject({ state: "retry_wait", effect: "none" });
      await e.tick();
      e.sim.arm("commit", { kind: "hang" });
      await e.turn();
      expect(await opOf(id)).toMatchObject({ state: "unknown_external_state", effect: "possible" });
      await rows("UPDATE app.operations SET next_check_at = now() WHERE id = $1", [id]);
      await e.tick();
      // The resend holds no id of its own, so it goes to a person instead of waiting for a read-back nothing can make.
      expect(await opOf(id)).toMatchObject({
        state: "needs_human",
        effect: "possible",
        reason_code: "no_remote_id",
      });
      const [reads] = await rows(
        `SELECT count(*)::int AS n FROM app.operation_attempts a
          WHERE a.operation_id = $1 AND a.step = 'read_back'
            AND a.attempt_no > (SELECT max(attempt_no) FROM app.operation_attempts WHERE operation_id = $1 AND step = 'commit')`,
        [id],
      );
      expect(reads?.n).toBe(0);
    } finally {
      await e.close();
    }
  }, 40_000);
});

describe("the effect marker", () => {
  it("is committed and visible from a second session when the simulator receives the commit", async () => {
    let seen: Record<string, unknown> | undefined;
    let id = "";
    const e = await makeEnv({
      before: async (route) => {
        if (route !== "POST /v1/posts") return;
        seen = (
          await rows(
            `SELECT o.state, o.effect, a.step, a.effect AS attempt_effect, a.effect_started_at IS NOT NULL AS marked,
               a.finished_at IS NULL AS open, o.attempt_count
             FROM app.operations o JOIN app.operation_attempts a ON a.operation_id = o.id
             WHERE o.id = $1 AND a.step = 'commit'`,
            [id],
          )
        )[0];
      },
    });
    try {
      id = await plant(e);
      await e.turn();
      expect(seen).toEqual({
        state: "dispatching",
        effect: "possible",
        step: "commit",
        attempt_effect: "possible",
        marked: true,
        open: true,
        attempt_count: 1,
      });
      expect(await opOf(id)).toMatchObject({ state: "published", effect: "confirmed", open: 0 });
    } finally {
      await e.close();
    }
  });
});

// [provider, manifest, the state the next tick leaves, whether the first notice is stamped]
const UNKNOWN: [string, Record<string, unknown>, string, boolean][] = [
  [
    "a provider that reads back only: the answer was lost, so there is no id to read",
    READ_BACK_ONLY,
    "needs_human",
    true,
  ],
  ["a provider that cannot read back", { ...READ_BACK_ONLY, readBackMode: "E" }, "needs_human", true],
];
describe("a timeout after the send", () => {
  it.each(UNKNOWN)(
    "ends unknown with its horizon and is never resent: %s",
    async (_name, manifest, after, notice) => {
      const e = await makeEnv({ manifest });
      try {
        e.sim.arm("commit", { kind: "hang" });
        const id = await plant(e);
        await e.turn();
        expect(await opOf(id)).toMatchObject({
          state: "unknown_external_state",
          effect: "possible",
          queue: e.reconcileQueue,
          horizon: true,
          open: 0,
          attempt_count: 1,
        });
        expect(Number((await opOf(id)).horizon_in)).toBeGreaterThan(0);
        await rows("UPDATE app.operations SET next_check_at = now() WHERE id = $1", [id]);
        await e.tick();
        expect(e.commits.count).toBe(1);
        // A provider that cannot read back has no reason code to give.
        expect(await opOf(id)).toMatchObject({
          state: after,
          escalated: notice,
          reason_code: manifest.readBackMode === "E" ? null : "no_remote_id",
        });
        expect(await typesOf(id)).toContain(
          `operation.${after === "needs_human" ? "needs_human" : "reconciling"}`,
        );
        expect(await typesOf(id)).not.toContain("operation.retry_wait");
      } finally {
        await e.close();
      }
    },
    60_000,
  );
});

describe("the heartbeat of a dispatch", () => {
  it("keeps running from the claim through the call that was already sent", async () => {
    const hold = holdFirst(isCommit);
    const e = await makeEnv({ hold, lease: 24 });
    try {
      const id = await plant(e);
      const running = e.turn();
      await called(hold);
      const during = await opOf(id);
      expect(during.state).toBe("dispatching");
      await sleep(9_500);
      const later = await opOf(id);
      expect(new Date(later.heartbeat_at as string).getTime()).toBeGreaterThan(
        new Date(during.heartbeat_at as string).getTime(),
      );
      hold.release();
      await running;
      expect(await opOf(id)).toMatchObject({ state: "published", effect: "confirmed" });
    } finally {
      hold.release();
      await e.close();
    }
  }, 60_000);
});

// [how the lease is lost while the commit call is held]
const LOST: [string, (id: string, e: Env) => Promise<void>][] = [
  [
    "the token moves on",
    (id) =>
      admin(async (client) => {
        await client.query("BEGIN");
        await client.query("SELECT set_config('app.job_purpose', 'claim_polls', true)");
        await client.query("UPDATE app.operations SET fencing_token = fencing_token + 1 WHERE id = $1", [id]);
        await client.query("COMMIT");
      }),
  ],
  ["the lease ends and the sweep takes the row", (id, e) => takeBack(id, e.sweepNow)],
];
// An edit of the same variant that waits for a person because its time passed while the channel was away.
const plantHeldEdit = (root: string): Promise<string> =>
  admin(async (client) => {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    const made = await client.query(
      `INSERT INTO app.operations (workspace_id, variant_id, channel_id, provider_id, queue, kind, state, effect,
         reason_code, last_actor, due_at, next_attempt_at, lateness_deadline, idempotency_marker,
         frozen_version_id, frozen_snapshot_hash, requested_by, lease_seconds, fencing_token)
       SELECT workspace_id, variant_id, channel_id, provider_id, queue, 'edit', 'needs_human', 'none',
         'past_due_after_reconnect', 'S', due_at, next_attempt_at, lateness_deadline, $2, frozen_version_id,
         frozen_snapshot_hash, requested_by, lease_seconds, 1
       FROM app.operations WHERE id = $1 RETURNING id`,
      [root, `edit-held-${root}`],
    );
    await client.query("COMMIT");
    return made.rows[0].id as string;
  });

const memberCtx = (ws: string, user: unknown) => ({
  principalKind: "user" as const,
  principalId: String(user),
  workspaceIds: [ws],
});

// What the owner's reschedule answers: the error, or undefined when it was accepted.
async function rescheduleSoon(ws: string, operation: string): Promise<unknown> {
  const [owner] = await rows("SELECT user_id FROM app.workspace_members WHERE workspace_id = $1 LIMIT 1", [
    ws,
  ]);
  const soon = new Date(Date.now() + 5000);
  const time = { local_due: soon.toISOString().slice(0, 16), due_tz: "UTC", due_at: soon.toISOString() };
  return withTenant(appPool(), memberCtx(ws, owner?.user_id), (tx) =>
    tx.query("SELECT * FROM app.resolve_operation($1, $2, 'reschedule', $3::jsonb)", [
      ws,
      operation,
      JSON.stringify(time),
    ]),
  ).then(
    () => undefined,
    (error: unknown) => error,
  );
}

// An edit held past its time is rescheduled by a person: that must not make admission send the root post again.
describe("a reschedule of an edit after the post went out (floor)", () => {
  it("is refused, and the provider has one create after two more ticks", async () => {
    const e = await makeEnv();
    try {
      const root = await plant(e);
      await recover(e, root);
      expect(e.sim.effects()).toBe(1);
      const [found] = await rows("SELECT workspace_id, variant_id FROM app.operations WHERE id = $1", [root]);
      const [ws, variant] = [String(found?.workspace_id), String(found?.variant_id)];
      const refused = await rescheduleSoon(ws, await plantHeldEdit(root));
      // The time passes: a variant that was scheduled again is due now, with the version a schedule freezes.
      await rows(
        `UPDATE app.post_variants SET due_at = now() - interval '1 minute',
           frozen_version_id = (SELECT frozen_version_id FROM app.operations WHERE id = $2) WHERE id = $1`,
        [variant, root],
      );
      // Admission wakes the provider's queue, which has to exist for the wake-up to be sent.
      await queueOf().createQueue(e.queueName, { policy: "short", retryLimit: 0 });
      // A second send is settled against the unique index only after it went out, which fails the turn.
      const failed: unknown[] = [];
      for (let round = 0; round < 2; round++) {
        await e.tick();
        await e.turn().catch((error: unknown) => failed.push(error));
      }
      expect(e.sim.effects()).toBe(1);
      expect(failed).toEqual([]);
      expect(refused).toMatchObject({ code: "SH409" });
    } finally {
      await e.close();
    }
  }, 60_000);
});

const sendNow = async (ws: string, operation: string): Promise<unknown> => {
  const [owner] = await rows("SELECT user_id FROM app.workspace_members WHERE workspace_id = $1 LIMIT 1", [
    ws,
  ]);
  return withTenant(appPool(), memberCtx(ws, owner?.user_id), (tx) =>
    tx.query("SELECT * FROM app.resolve_operation($1, $2, 'publish_late', '{}'::jsonb)", [ws, operation]),
  ).then(
    () => undefined,
    (error: unknown) => error,
  );
};

interface Missed {
  env: Awaited<ReturnType<typeof makeEnv>>;
  ws: string;
  variant: string;
  operation: string;
}
async function missedPost(e: Missed["env"]): Promise<Missed> {
  const operation = await plant(e, { state: "missed" });
  const [found] = await rows("SELECT workspace_id, variant_id FROM app.operations WHERE id = $1", [
    operation,
  ]);
  const missed = { env: e, ws: String(found?.workspace_id), variant: String(found?.variant_id), operation };
  await rows("UPDATE app.post_variants SET schedule_state = 'settled' WHERE id = $1", [missed.variant]);
  return missed;
}

// [how the post already went out before the old dialog asks for it again]
const SENT_ALREADY: [string, (missed: Missed) => Promise<void>][] = [
  [
    "Publish now sent it",
    async (missed) => {
      expect(await sendNow(missed.ws, missed.operation)).toBeUndefined();
      await missed.env.turn();
    },
  ],
  [
    "a new time sent it",
    async (missed) => {
      expect(await rescheduleSoon(missed.ws, missed.operation)).toBeUndefined();
      await rows(
        `UPDATE app.post_variants SET due_at = now() - interval '1 minute',
           frozen_version_id = (SELECT frozen_version_id FROM app.operations WHERE id = $2) WHERE id = $1`,
        [missed.variant, missed.operation],
      );
      await queueOf().createQueue(missed.env.queueName, { policy: "short", retryLimit: 0 });
      await missed.env.tick();
      await missed.env.turn();
    },
  ],
];
describe("a second Publish now on a missed post (floor)", () => {
  it.each(SENT_ALREADY)(
    "creates nothing more at the provider after %s",
    async (_name, publish) => {
      const e = await makeEnv();
      try {
        const missed = await missedPost(e);
        await publish(missed);
        expect(e.sim.effects()).toBe(1);
        expect(await sendNow(missed.ws, missed.operation)).toMatchObject({ code: "SH409" });
        // A second send is settled against the unique index only after it went out, which fails the turn.
        await e.turn();
        expect(e.sim.effects()).toBe(1);
      } finally {
        await e.close();
      }
    },
    60_000,
  );
});

describe("a lease lost during the call", () => {
  it.each(LOST)(
    "ends the turn lost with no later write: %s",
    async (_name, lose) => {
      const hold = holdFirst(isCommit);
      const e = await makeEnv({ hold, lease: 24 });
      try {
        const id = await plant(e);
        const running = e.turn();
        await called(hold);
        await lose(id, e);
        const before = await opOf(id);
        expect(await running).toMatchObject({ kind: "lost" });
        await sleep(600);
        // The horizon counts down by itself; every other column stays as the sweep left it.
        expect({ ...(await opOf(id)), horizon_in: 0 }).toEqual({ ...before, horizon_in: 0 });
        expect(e.sim.effects()).toBe(0);
      } finally {
        hold.release();
        await e.close();
      }
    },
    60_000,
  );
});
