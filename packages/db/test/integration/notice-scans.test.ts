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
import { plantAgent } from "../support/agent-seed.js";
import { seedMembers, U, WA, WB } from "../support/members-seed.js";
import { lookSql } from "../support/notice-look.js";
import { openTx } from "../support/race.js";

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

async function run(sql: string, params: unknown[] = [], ctx: TenantCtx = LEDGER) {
  const client = await openTx(db.pool("worker"), ctx);
  try {
    const answer = await client.query(sql, params);
    await client.query("COMMIT");
    return answer.rows as Record<string, unknown>[];
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
}

interface Candidate {
  kind: string;
  workspace_id: string;
  subject_id: string;
  level: string;
  step: number;
  vars: Record<string, unknown>;
}
const candidates = async (subject: string) =>
  (await run(lookSql(500))).filter((row) => row.subject_id === subject) as unknown as Candidate[];
const levelsOf = async (subject: string) => (await candidates(subject)).map((row) => row.level);

interface Channel {
  ws?: string;
  state?: string;
  tokenIn?: string | null;
  refresh?: boolean;
  deadlineIn?: string | null;
}
async function plantChannel(o: Channel = {}): Promise<string> {
  const provider = `scan-${randomUUID().slice(0, 8)}`;
  const [channel] = await rows(
    `INSERT INTO app.channels (workspace_id, provider_id, account_kind, provider_account_id, display_name, nickname,
       connection_state, reconnect_deadline)
     VALUES ($1, $2, 'profile', $2, $2, 'Shop page', $3, now() + $4::interval) RETURNING id`,
    [o.ws ?? WA, provider, o.state ?? "connected", o.deadlineIn ?? null],
  );
  if (o.tokenIn !== undefined || o.deadlineIn !== undefined) {
    await rows(
      `INSERT INTO app.channel_credentials (workspace_id, channel_id, generation, kind, format_version, key_id, iv,
         ciphertext, auth_tag, wrap_iv, wrap_tag, wrapped_dek, access_expires_at, refresh_token_digest)
       VALUES ($1, $2, 1, 'channel_token', 1, 'k1', '\\x01', '\\x02', '\\x03', '\\x04', '\\x05', '\\x06',
         now() + $3::interval, $4)`,
      [WA, channel?.id, o.tokenIn ?? null, o.refresh ? "digest-1" : null],
    );
  }
  return channel?.id as string;
}
// A token or deadline notice belongs to the credential, at the level of its generation.
const credentialOf = async (channel: string) =>
  (await rows("SELECT id FROM app.channel_credentials WHERE channel_id = $1", [channel]))[0]?.id as string;

describe("token expiry candidates use the expiry predicate and the smallest crossed level", () => {
  // [time left on a token with no refresh, the one level it gets at first sight]
  it.each([
    ["13 days", "14d"],
    ["10 days", "14d"],
    ["6 days", "7d"],
    ["3 days 1 hour", "7d"],
    ["20 hours", "1d"],
    ["1 minute", "1d"],
  ])("a token with %s left is first seen at level %s only", async (left, level) => {
    const channel = await plantChannel({ tokenIn: left });
    expect(await levelsOf(await credentialOf(channel))).toEqual([`g1:${level}`]);
  });

  it.each([
    ["15 days left", { tokenIn: "15 days" }],
    ["already expired", { tokenIn: "-1 minute" }],
    ["a refresh token", { tokenIn: "2 days", refresh: true }],
    ["a channel that is not connected", { tokenIn: "2 days", state: "needs_reconnect" }],
    ["no credential", {}],
  ] as [string, Channel][])("gives no candidate for %s", async (_name, o) => {
    const channel = await plantChannel(o);
    expect(await levelsOf((await credentialOf(channel)) ?? channel)).toEqual([]);
  });

  it("names the channel and the days, and leaves out a level that was already sent", async () => {
    const channel = await plantChannel({ tokenIn: "5 days" });
    const credential = await credentialOf(channel);
    const [first] = await candidates(credential);
    expect(first).toMatchObject({
      kind: "token_expiry",
      workspace_id: WA,
      level: "g1:7d",
    });
    expect(first?.vars).toEqual({ name: "Shop page", days: 7, channel_id: channel });
    await run("SELECT app.notice_create($1, $2, 'token_expiry', $3, 'g1:7d', '{}'::jsonb)", [
      WA,
      U.admin,
      credential,
    ]);
    expect(await levelsOf(credential)).toEqual([]);
    await rows(
      "UPDATE app.channel_credentials SET access_expires_at = now() + interval '5 hours' WHERE id = $1",
      [credential],
    );
    expect(await levelsOf(credential)).toEqual(["g1:1d"]);
  });
});

describe("reconnect deadline candidates", () => {
  it.each([
    ["10 days", "14d"],
    ["5 days", "7d"],
    ["12 hours", "1d"],
  ])("a channel that must reconnect within %s is first seen at level %s only", async (left, level) => {
    const channel = await plantChannel({ state: "needs_reconnect", deadlineIn: left });
    expect(await levelsOf(await credentialOf(channel))).toEqual([`g1:${level}`]);
  });

  it.each([
    // A lost connection is told at once; one a member chose to end waits for its last two weeks.
    [
      "more than 14 days left after a member disconnected it",
      { state: "disconnected", deadlineIn: "20 days" },
    ],
    ["a deadline that passed", { state: "disconnected", deadlineIn: "-1 hour" }],
    ["a connected channel with an old deadline", { state: "connected", deadlineIn: "3 days" }],
  ] as [string, Channel][])("gives no candidate for %s", async (_name, o) => {
    expect(await levelsOf(await credentialOf(await plantChannel(o)))).toEqual([]);
  });

  it("a disconnected channel counts like one that needs a reconnect", async () => {
    const channel = await plantChannel({ state: "disconnected", deadlineIn: "2 days" });
    expect((await candidates(await credentialOf(channel))).map((row) => [row.kind, row.level])).toEqual([
      ["reconnect_deadline", "g1:7d"],
    ]);
  });
});

interface Planted {
  channel: string;
  post: string;
  variant: string;
  version: string;
  operation: string;
}
async function plantTarget(
  o: {
    state?: string;
    schedule?: string;
    dueAgo?: string;
    media?: string;
    /** The state of the smaller copy of `media` that the target is sent. */
    copy?: "ready" | "pending";
    asset?: string;
    author?: [kind: string, id: string];
  } = {},
): Promise<Planted> {
  const channel = await plantChannel();
  return admin(async (client) => {
    const post = (
      await client.query(
        "INSERT INTO app.posts (workspace_id, author_kind, author_id, status) VALUES ($1, $2, $3, 'scheduled') RETURNING id",
        [WA, ...(o.author ?? ["user", U.editor])],
      )
    ).rows[0].id as string;
    const sent =
      o.copy && o.media ? [{ channel_id: channel, locale: null, fit: { [o.media]: "fit-small" } }] : [];
    const snapshot = { version: 1, resolved: { media: o.media ? { [o.media]: "ab" } : {}, variants: sent } };
    if (o.copy) {
      await client.query(
        `INSERT INTO app.media_derivatives (workspace_id, media_id, profile, object_key, state, sha256, byte_size)
         VALUES ($1::uuid, $2::uuid, 'fit-small', 'ws/' || $1::text || '/' || $2::text || '/1/fit-small', $3,
           sha256('x'), 4)`,
        [WA, o.media, o.copy],
      );
    }
    const version = (
      await client.query(
        `INSERT INTO app.post_versions (workspace_id, post_id, version_no, kind, snapshot, snapshot_hash, created_by)
         VALUES ($1, $2, 1, 'scheduled', $3::jsonb, decode(repeat('ab', 32), 'hex'), $4) RETURNING id`,
        [WA, post, JSON.stringify(snapshot), U.editor],
      )
    ).rows[0].id as string;
    const variant = (
      await client.query(
        `INSERT INTO app.post_variants (workspace_id, post_id, channel_id, schedule_state, frozen_version_id, due_at)
         VALUES ($1, $2, $3, $4, $5, now() - $6::interval) RETURNING id`,
        [WA, post, channel, o.schedule ?? "in_progress", version, o.dueAgo ?? "5 minutes"],
      )
    ).rows[0].id as string;
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    const made = await client.query(
      `INSERT INTO app.operations (workspace_id, variant_id, channel_id, provider_id, queue, kind, state, effect,
         last_actor, due_at, next_attempt_at, lateness_deadline, idempotency_marker, frozen_version_id,
         frozen_snapshot_hash, requested_by, lease_seconds, fencing_token, next_escalation_at, settled_at)
       VALUES ($1, $2, $3, 'scan-provider', 'publish.scan-provider', 'publish', $4, 'none', 'S',
         now() - interval '5 minutes', now() - interval '1 minute', now() + interval '2 hours', $5, $6,
         decode(repeat('ab', 32), 'hex'), $7, 60, 1, now() - interval '1 minute', $8)
       RETURNING id`,
      [
        WA,
        variant,
        channel,
        o.state ?? "needs_human",
        `scan-${randomUUID()}`,
        version,
        U.editor,
        o.state === "cancelled" ? new Date() : null,
      ],
    );
    await client.query("COMMIT");
    return { channel, post, variant, version, operation: made.rows[0].id as string };
  });
}

const advance = (planted: Planted, step: number) =>
  run("SELECT app.notice_escalation_advance($1, $2, $3) AS moved", [WA, planted.operation, step]);
const nextIn = async (planted: Planted) =>
  (
    await rows(
      "SELECT extract(epoch FROM next_escalation_at - clock_timestamp()) / 86400 AS days FROM app.operations WHERE id = $1",
      [planted.operation],
    )
  )[0]?.days as number;

describe("escalation candidates follow the schedule of entry, 1 day, 3 days, 7 days and then weekly", () => {
  it.each(["needs_human", "unverified"])(
    "an operation in %s is a candidate at step 0 at its entry",
    async (state) => {
      const planted = await plantTarget({ state });
      const [only] = await candidates(planted.operation);
      expect(only).toMatchObject({ kind: state, level: "escalation_0", step: 0, workspace_id: WA });
    },
  );

  // [step just sent, days until the next one]
  it.each([
    [0, 1],
    [1, 2],
    [2, 4],
    [3, 7],
    [9, 7],
  ])(
    "after step %i the next one is %i days away, and it is not a candidate before then",
    async (step, days) => {
      const planted = await plantTarget();
      expect((await advance(planted, step))[0]?.moved).toBe(true);
      expect(await nextIn(planted)).toBeCloseTo(days, 2);
      expect(await candidates(planted.operation)).toEqual([]);
    },
  );
});

describe("the step of an escalation and when it stops", () => {
  it("the step after a sent one comes from the notices already written", async () => {
    const planted = await plantTarget();
    await run("SELECT app.notice_create($1, $2, 'needs_human', $3, 'escalation_0', '{}'::jsonb)", [
      WA,
      U.editor,
      planted.operation,
    ]);
    expect((await candidates(planted.operation)).map((row) => [row.level, row.step])).toEqual([
      ["escalation_1", 1],
    ]);
  });

  it.each(["cancelled", "published", "pending"])(
    "an operation that moved on to %s stops escalating",
    async (state) => {
      const planted = await plantTarget({ state });
      expect(await candidates(planted.operation)).toEqual([]);
    },
  );

  it("an operation of a state that does not escalate cannot be advanced", async () => {
    const planted = await plantTarget({ state: "pending" });
    expect((await advance(planted, 0))[0]?.moved).toBe(false);
  });
});

const asset = async (state: string) => {
  const id = randomUUID();
  await rows(
    `INSERT INTO app.media_assets (id, workspace_id, object_key, file_name, mime, source, created_by, state, sha256)
     VALUES ($1::uuid, $2::uuid, 'ws/' || $2::text || '/' || $1::text || '/1/original', 'held.mp4', 'video/mp4',
       'upload', $3::uuid, $4, decode(md5($1::text) || md5($2::text), 'hex'))`,
    [id, WA, U.editor, state],
  );
  return id;
};

describe("the held-media window of a post published now", () => {
  it("opens at the approval: three hours late it is still noticed, once", async () => {
    const planted = await plantTarget({
      schedule: "scheduled",
      dueAgo: "3 hours",
      media: await asset("processing"),
    });
    await rows("UPDATE app.post_variants SET publish_now = true WHERE id = $1", [planted.variant]);
    await admin(async (client) => {
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      await client.query(
        `INSERT INTO app.approval_grants (workspace_id, variant_id, request_id, kind, fingerprint, manifest_digest)
         VALUES ($1, $2, $3, 'publish', 'fp', 'digest')`,
        [WA, planted.variant, randomUUID()],
      );
      await client.query("COMMIT");
    });
    expect(await levelsOf(planted.variant)).toEqual(["held"]);
    await run("SELECT app.notice_create($1, $2, 'held_media', $3, 'held', '{}'::jsonb)", [
      WA,
      U.editor,
      planted.variant,
    ]);
    expect(await levelsOf(planted.variant)).toEqual([]);
  });
});

describe("held media candidates use the one held-media predicate", () => {
  it.each([
    ["processing", "1 minute", true],
    ["rejected", "1 minute", true],
    ["ready", "1 minute", false],
    ["processing", "-10 minutes", false],
    ["processing", "5 hours", false],
  ])("a scheduled variant with a %s medium, due %s ago, is a candidate: %s", async (state, ago, held) => {
    const planted = await plantTarget({ schedule: "scheduled", dueAgo: ago, media: await asset(state) });
    const found = await candidates(planted.variant);
    expect(found.map((row) => [row.kind, row.level])).toEqual(held ? [["held_media", "held"]] : []);
  });

  it("a variant the client holds is not named late for its media", async () => {
    const planted = await plantTarget({
      schedule: "scheduled",
      dueAgo: "1 minute",
      media: await asset("processing"),
    });
    await rows("UPDATE app.post_variants SET held_at = now() WHERE id = $1", [planted.variant]);
    expect(await levelsOf(planted.variant)).toEqual([]);
  });

  it.each([
    ["ready", false],
    ["pending", true],
  ] as const)("a ready medium whose smaller copy is %s is a candidate: %s", async (copy, held) => {
    const media = await asset("ready");
    const planted = await plantTarget({ schedule: "scheduled", dueAgo: "1 minute", media, copy });
    expect(await levelsOf(planted.variant)).toEqual(held ? ["held"] : []);
  });

  it.each([
    ["a service", ["service", randomUUID()]],
    ["a person who is no member of the workspace", ["user", U.bOwner]],
  ] as [string, [string, string]][])(
    "a held variant of a post written by %s is listed, for those who manage the workspace",
    async (_name, author) => {
      const planted = await plantTarget({
        schedule: "scheduled",
        dueAgo: "1 minute",
        media: await asset("processing"),
        author,
      });
      expect(await levelsOf(planted.variant)).toEqual(["held"]);
    },
  );

  it("a medium that does not exist holds the variant, and a variant already in progress is not listed", async () => {
    const missing = await plantTarget({ schedule: "scheduled", dueAgo: "1 minute", media: randomUUID() });
    expect(await levelsOf(missing.variant)).toEqual(["held"]);
    const moving = await plantTarget({ schedule: "in_progress", dueAgo: "1 minute", media: randomUUID() });
    expect(await levelsOf(moving.variant)).toEqual([]);
  });
});

// How often one look for notices asked whether a variant is held, with the planner kept from reading by index.
async function askedOfHeld(): Promise<number> {
  return admin(async (client) => {
    await client.query("BEGIN");
    await client.query("SET LOCAL track_functions = 'all'");
    for (const scan of ["indexscan", "bitmapscan", "indexonlyscan"])
      await client.query(`SET LOCAL enable_${scan} = off`);
    await client.query(
      `SELECT set_config('app.principal_kind', 'job', true), set_config('app.principal_id', $1, true),
         set_config('app.job_purpose', 'ledger', true)`,
      [LEDGER.principalId],
    );
    await client.query("SET LOCAL ROLE shoutory_worker");
    await client.query(lookSql(500));
    await client.query("RESET ROLE");
    const [seen] = (
      await client.query("SELECT calls::int FROM pg_stat_xact_user_functions WHERE funcname = 'variant_held'")
    ).rows;
    await client.query("ROLLBACK");
    return (seen?.calls as number | undefined) ?? 0;
  });
}

describe("the cost of looking for held media", () => {
  // Scheduled targets of one channel with their frozen text version, the first `due` of them due a minute ago and the
  // others tomorrow, in one statement so that the planting is not what the row's time goes on.
  async function plantWaiting(due: number, later: number) {
    const channel = await plantChannel();
    await rows(
      `WITH g AS (
         SELECT uuidv7() AS post, uuidv7() AS version,
           now() + CASE WHEN n <= $4::int THEN interval '-1 minute' ELSE interval '1 day' END AS due
         FROM generate_series(1, $4::int + $5::int) AS n),
       p AS (
         INSERT INTO app.posts (id, workspace_id, author_kind, author_id, status)
         SELECT post, $1, 'user', $2, 'scheduled' FROM g),
       v AS (
         INSERT INTO app.post_versions (id, workspace_id, post_id, version_no, kind, snapshot, snapshot_hash, created_by)
         SELECT version, $1, post, 1, 'scheduled', '{"version": 1, "resolved": {"media": {}, "variants": []}}',
           decode(repeat('ab', 32), 'hex'), $2 FROM g)
       INSERT INTO app.post_variants (workspace_id, post_id, channel_id, schedule_state, frozen_version_id, due_at)
       SELECT $1, post, $3, 'scheduled', version, due FROM g`,
      [WA, U.editor, channel, due, later],
    );
  }

  it("asks once at most of each due variant, and of no other, whatever plan is chosen", async () => {
    await plantWaiting(5, 20);
    const [due] = await rows(
      `SELECT count(*)::int AS n FROM app.post_variants
         WHERE schedule_state = 'scheduled' AND due_at <= now()`,
    );
    const calls = await askedOfHeld();
    expect(calls).toBeGreaterThanOrEqual(5);
    expect(calls).toBeLessThanOrEqual(due?.n as number);
  });
});

describe("the post of a held target that reconnect did not save", () => {
  it("is a day-30 candidate once its operation was cancelled by the deadline, and not for another cancel", async () => {
    const passed = await plantTarget({ state: "cancelled" });
    await rows(
      "UPDATE app.channels SET connection_state = 'disconnected', reconnect_deadline = now() - interval '1 hour' WHERE id = $1",
      [passed.channel],
    );
    expect((await candidates(passed.post)).map((row) => [row.kind, row.level])).toEqual([
      ["drafts_day_30", "30d"],
    ]);
    const other = await plantTarget({ state: "cancelled" });
    expect(await candidates(other.post)).toEqual([]);
  });
});

describe("a missed post of someone who left is told to the admins", () => {
  const left = (post: string) =>
    rows("UPDATE app.posts SET author_id = $2 WHERE id = $1", [post, U.outsider]);
  const told = async (kind: string, subject: string) =>
    (await run("SELECT user_id FROM app.notice_recipients($1, $2, $3)", [WA, kind, subject]))
      .map((row) => row.user_id)
      .sort();
  const managers = async () =>
    (
      await rows(
        `SELECT m.user_id FROM app.workspace_members AS m JOIN app.roles AS r ON r.id = m.role_id
         WHERE m.workspace_id = $1 AND m.status = 'active' AND 'settings.manage' = ANY (r.permissions)
           AND NOT app.user_suspended(m.user_id)`,
        [WA],
      )
    )
      .map((row) => row.user_id)
      .sort();

  it("media that holds the post", async () => {
    const planted = await plantTarget({
      schedule: "scheduled",
      dueAgo: "1 minute",
      media: await asset("processing"),
    });
    await left(planted.post);
    expect(await levelsOf(planted.variant)).toEqual(["held"]);
    expect(await told("held_media", planted.variant)).toEqual(await managers());
  });

  it("a draft after thirty days", async () => {
    const planted = await plantTarget({ state: "cancelled" });
    await rows(
      "UPDATE app.channels SET connection_state = 'disconnected', reconnect_deadline = now() - interval '1 hour' WHERE id = $1",
      [planted.channel],
    );
    await left(planted.post);
    expect((await candidates(planted.post)).map((row) => row.kind)).toEqual(["drafts_day_30"]);
    expect(await told("drafts_day_30", planted.post)).toEqual(await managers());
  });
});

describe("a candidate about a post names it, for the link of its mail", () => {
  it.each(["needs_human", "unverified"])("an operation in %s", async (state) => {
    const planted = await plantTarget({ state });
    const [only] = await candidates(planted.operation);
    expect(only?.vars).toEqual({ name: "Shop page", post_id: planted.post });
  });

  it("held media", async () => {
    const planted = await plantTarget({
      schedule: "scheduled",
      dueAgo: "1 minute",
      media: await asset("processing"),
    });
    const [only] = await candidates(planted.variant);
    expect(only?.vars).toEqual({ name: "Shop page", post_id: planted.post });
  });

  it("a draft of thirty days", async () => {
    const planted = await plantTarget({ state: "cancelled" });
    await rows(
      "UPDATE app.channels SET connection_state = 'disconnected', reconnect_deadline = now() - interval '1 hour' WHERE id = $1",
      [planted.channel],
    );
    const [only] = await candidates(planted.post);
    expect(only?.vars).toEqual({ name: "Shop page", days: 30, post_id: planted.post });
  });

  it.each([
    ["held media", { schedule: "scheduled", dueAgo: "1 minute" }, "processing"],
    ["a draft of thirty days", { state: "cancelled" }, null],
  ] as const)("%s of an agent's post, for the person behind it", async (_what, shape, held) => {
    const planted = await plantTarget({ ...shape, ...(held ? { media: await asset(held) } : {}) });
    if (!held)
      await rows(
        "UPDATE app.channels SET connection_state = 'disconnected', reconnect_deadline = now() - interval '1 hour' WHERE id = $1",
        [planted.channel],
      );
    await admin(async (client) => {
      const { key } = await plantAgent(client, { ws: WA, createdBy: U.editor });
      await client.query(
        "UPDATE app.posts SET author_kind = 'service', author_id = $2, origin_principal = $2 WHERE id = $1",
        [planted.post, key],
      );
    });
    const found = await candidates(held ? planted.variant : planted.post);
    expect(found.map((row) => row.vars.post_id)).toEqual([planted.post]);
  });
});

describe("who may call the scans", () => {
  it.each([
    ["the app role", "app"],
    ["a worker that is not the ledger job", "worker"],
  ] as const)("%s is refused", async (_name, pool) => {
    const ctx: TenantCtx =
      pool === "app"
        ? { principalKind: "user", principalId: U.admin }
        : { principalKind: "job", principalId: randomUUID(), jobPurpose: "credential_refresh" };
    const client = await openTx(db.pool(pool), ctx);
    try {
      await expect(
        client.query("SELECT * FROM app.notice_candidates('token_expiry', 10)"),
      ).rejects.toMatchObject({
        code: expect.stringMatching(/^42501$/),
      });
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  it("refuses a limit outside 1 to 500", async () => {
    await expect(run("SELECT * FROM app.notice_candidates('token_expiry', 0)")).rejects.toMatchObject({
      code: "22023",
    });
  });

  it.each([
    ["a kind it does not know", "'nonsense'"],
    ["no kind", "NULL"],
  ])("refuses %s", async (_name, kind) => {
    await expect(run(`SELECT * FROM app.notice_candidates(${kind}, 10)`)).rejects.toMatchObject({
      code: "22023",
    });
  });
});

// Posts published `ago` on each of the channels, settled, as `author` wrote them, or the agent with `key`.
async function plantPublished(o: {
  posts: number;
  channels: string[];
  author: string;
  ago: string;
  key?: string;
  ws?: string;
}) {
  return admin(async (client) => {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    const made = await client.query(
      `WITH p AS (
         INSERT INTO app.posts (workspace_id, author_kind, author_id, origin_principal, status)
         SELECT $1, CASE WHEN $6::uuid IS NULL THEN 'user' ELSE 'service' END, coalesce($6::uuid, $2::uuid), $6::uuid,
           'published' FROM generate_series(1, $3::int) RETURNING id),
       v AS (
         INSERT INTO app.post_variants (workspace_id, post_id, channel_id, schedule_state, due_at, published_at)
         SELECT $1, p.id, c.id, 'settled', now() - $4::interval, now() - $4::interval
         FROM p CROSS JOIN unnest($5::uuid[]) AS c (id))
       SELECT id FROM p`,
      [o.ws ?? WA, o.author, o.posts, o.ago, o.channels, o.key ?? null],
    );
    await client.query("COMMIT");
    return made.rows.map((row) => row.id as string);
  });
}

// The notice of each of these posts, as the job would have left it.
const tell = (posts: string[]) =>
  rows(
    `INSERT INTO app.notifications (workspace_id, user_id, kind, subject_id, level)
     SELECT DISTINCT $1::uuid, $2::uuid, 'post_published', v.post_id, 'd' || extract(epoch FROM v.due_at)::bigint
     FROM app.post_variants AS v WHERE v.post_id = ANY ($3::uuid[])`,
    [WA, U.editor, posts],
  );

// What one look for published posts added to `counter`, with the planner kept from reading the whole table. The
// other kinds are left out: what they read of the same table follows their own plans and the rows of other tests.
async function addedByOneLook(counter: string): Promise<number> {
  return admin(async (client) => {
    const look = async () => Number((await client.query(counter)).rows[0].n);
    // Both looks of a difference are planned on statistics of the rows that are there.
    await client.query("ANALYZE app.post_variants, app.posts, app.notifications, app.operations");
    await client.query("BEGIN");
    await client.query("SET LOCAL track_functions = 'all'");
    await client.query("SET LOCAL enable_seqscan = off");
    await client.query(
      `SELECT set_config('app.principal_kind', 'job', true), set_config('app.principal_id', $1, true),
         set_config('app.job_purpose', 'ledger', true)`,
      [LEDGER.principalId],
    );
    const before = await look();
    await client.query("SET LOCAL ROLE shoutory_worker");
    await client.query("SELECT * FROM app.notice_candidates('post_published', 500)");
    await client.query("RESET ROLE");
    const read = (await look()) - before;
    await client.query("ROLLBACK");
    return read;
  });
}

// The rows of post_variants one look read, and how often it asked who can be told.
const variantsRead = () =>
  addedByOneLook(
    `SELECT seq_tup_read + coalesce(idx_tup_fetch, 0) AS n FROM pg_stat_xact_all_tables
     WHERE schemaname = 'app' AND relname = 'post_variants'`,
  );
const peopleAsked = () =>
  addedByOneLook(
    `SELECT coalesce(sum(calls), 0) AS n FROM pg_stat_xact_user_functions
     WHERE schemaname = 'app' AND funcname = 'notice_people'`,
  );

const publishedNamed = async () =>
  new Set(
    (await run(lookSql(500)))
      .filter((row) => row.kind === "post_published")
      .map((row) => row.subject_id as string),
  );

// Puts a person on a role of the workspace that holds no posts.view, and answers how to undo it. No role may be saved
// without it, so the role is written past the trigger that says so.
async function withoutView(user: string) {
  const [held] = await rows(
    "SELECT role_id FROM app.workspace_members WHERE workspace_id = $1 AND user_id = $2",
    [WA, user],
  );
  const role = await admin(async (client) => {
    await client.query("SET session_replication_role = replica");
    return client.query(
      `INSERT INTO app.roles (workspace_id, key, name, permissions)
       VALUES ($1, 'sees-nothing', 'sees-nothing', '{}') RETURNING id`,
      [WA],
    );
  });
  const seat = "UPDATE app.workspace_members SET role_id = $3 WHERE workspace_id = $1 AND user_id = $2";
  await rows(seat, [WA, user, role.rows[0].id]);
  return () => rows(seat, [WA, user, held?.role_id]);
}

describe("who a published post is told to", () => {
  it("is asked once for each writer, and names the posts of the writer who can be told", async () => {
    const channels = [await plantChannel()];
    const before = await peopleAsked();
    const told = await plantPublished({ posts: 20, channels, author: U.admin2, ago: "2 minutes" });
    const lost = await plantPublished({ posts: 20, channels, author: randomUUID(), ago: "2 minutes" });
    const asked = (await peopleAsked()) - before;
    expect(asked).toBeGreaterThanOrEqual(1);
    expect(asked).toBeLessThanOrEqual(2);
    const named = await publishedNamed();
    expect([told.filter((id) => named.has(id)).length, lost.filter((id) => named.has(id)).length]).toEqual([
      20, 0,
    ]);
  });

  it.each([
    [
      "a suspended author",
      async () => {
        const set = 'UPDATE auth."user" SET suspended_at = $2 WHERE id = $1';
        await rows(set, [U.approver, new Date()]);
        return { writer: { author: U.approver }, undo: () => rows(set, [U.approver, null]) };
      },
    ],
    [
      "an agent whose person holds no posts.view",
      async () => {
        const { key } = await admin((client) => plantAgent(client, { ws: WA, createdBy: U.viewer }));
        return { writer: { author: key, key }, undo: await withoutView(U.viewer) };
      },
    ],
  ])("does not name the post of %s", async (_who, arrange) => {
    const { writer, undo } = await arrange();
    const channels = [await plantChannel()];
    const [theirs] = await plantPublished({ posts: 1, channels, ago: "2 minutes", ...writer });
    const [other] = await plantPublished({ posts: 1, channels, ago: "2 minutes", author: U.editor });
    const named = await publishedNamed();
    await undo();
    expect([named.has(theirs as string), named.has(other as string)]).toEqual([false, true]);
  });
});

// A person of their own who is an active editor of that one workspace.
async function memberOf(ws: string): Promise<string> {
  const user = randomUUID();
  await rows(
    `INSERT INTO auth."user" (id, name, email, email_verified)
     VALUES ($1::uuid, 'seat', $1::text || '@example.test', true)`,
    [user],
  );
  await rows(
    `INSERT INTO app.workspace_members (workspace_id, user_id, role_id)
     SELECT $1, $2, id FROM app.roles WHERE workspace_id IS NULL AND key = 'editor'`,
    [ws, user],
  );
  return user;
}

describe("who a published post is told to", () => {
  it("answers for one workspace at a time, though the writer is the same", async () => {
    const writers = [await memberOf(WA), await memberOf(WB)];
    const channels = { [WA]: [await plantChannel()], [WB]: [await plantChannel({ ws: WB })] };
    const planted: string[][] = [];
    // Each writer is a member of one workspace only, a different one, and both plant in the same order: whichever
    // workspace is read first, one of the two would be answered for by the wrong one.
    for (const author of writers)
      for (const ws of [WA, WB]) {
        const to = { posts: 1, channels: channels[ws] as string[], author, ws, ago: "2 minutes" };
        planted.push(await plantPublished(to));
      }
    const named = await publishedNamed();
    expect(planted.map(([post]) => named.has(post as string))).toEqual([true, false, false, true]);
  });

  it("names the posts oldest first", async () => {
    const channels = [await plantChannel()];
    const post = async (ago: string) =>
      (await plantPublished({ posts: 1, channels, author: U.editor, ago }))[0] as string;
    // Planted out of order, so that neither the ids nor the planting give the order away.
    const [newest, oldest, middle] = [
      await post("1 minute"),
      await post("9 minutes"),
      await post("5 minutes"),
    ];
    const ours = new Set([newest, oldest, middle]);
    const listed = (await run(lookSql(500)))
      .map((row) => row.subject_id as string)
      .filter((id) => ours.has(id));
    expect(listed).toEqual([oldest, middle, newest]);
  });
});

describe("the cost of looking for published posts to tell", () => {
  it("reads the channels of posts already told once, and not again to count them", async () => {
    const channels = [await plantChannel(), await plantChannel(), await plantChannel()];
    // Other posts of the last day, so the planner does not choose its order for an almost empty table.
    await plantPublished({
      posts: 500,
      channels: [await plantChannel()],
      author: randomUUID(),
      ago: "4 hours",
    });
    // Nothing of what is there waits to be looked at, so that only the posts planted next do.
    await rows("UPDATE app.post_variants SET notice_next_at = 'infinity' WHERE published_at IS NOT NULL");
    const before = await variantsRead();
    const posts = await plantPublished({ posts: 50, channels, author: U.editor, ago: "3 hours" });
    await tell(posts);
    const more = (await variantsRead()) - before;
    // Each target is taken, and read once more beside the others of its post: counting them would read them a third time.
    expect(more).toBeGreaterThanOrEqual(150);
    expect(more).toBeLessThanOrEqual(300);
    await publishedNamed();
    expect((await variantsRead()) - before).toBe(0);
  });

  it("still names the newest post that can be told behind 500 older ones that cannot", async () => {
    const channels = [await plantChannel()];
    await plantPublished({ posts: 500, channels, author: randomUUID(), ago: "3 hours" });
    const [newest] = await plantPublished({ posts: 1, channels, author: U.editor, ago: "1 minute" });
    // A look takes one batch of five hundred; the next one reaches the post behind it.
    await publishedNamed();
    expect((await candidates(newest as string)).map((row) => row.kind)).toEqual(["post_published"]);
  });
});
