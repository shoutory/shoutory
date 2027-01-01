import { createHash, randomUUID } from "node:crypto";
import type { Client } from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import type { TenantCtx } from "../../src/context/with-tenant.js";
import {
  cloneTemplate,
  readTestEnv,
  type TestDatabase,
  withAdminClient,
} from "../../src/testing/template.js";
import { plantPolicy, plantRequest } from "../support/approval-seed.js";
import { asUser, attempt, seedMembers, U, WA, WB } from "../support/members-seed.js";
import { plantContact } from "../support/portal-seed.js";
import { holdThenRace, openTx, waitsForLock } from "../support/race.js";

const env = readTestEnv();

// Rows that must be seen are planted as the superuser; nothing sleeps.
let db: TestDatabase;
const admin = <T>(run: (client: Client) => Promise<T>) => withAdminClient(env, db.name, run);
const rows = (sql: string, params: unknown[] = []) =>
  admin(async (client) => (await client.query(sql, params)).rows);

const CH1 = randomUUID();
const CH2 = randomUUID();
const CHB = randomUUID();
const MED1 = randomUUID();
const MED2 = randomUUID();
const MEDB = randomUUID();

beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
  await admin(async (client) => {
    await seedMembers(client);
    for (const [id, ws, account] of [
      [CH1, WA, "content-ch1"],
      [CH2, WA, "content-ch2"],
      [CHB, WB, "content-chb"],
    ]) {
      await client.query(
        `INSERT INTO app.channels (id, workspace_id, provider_id, account_kind, provider_account_id, display_name)
         VALUES ($1, $2, 'fixture-oauth', 'profile', $3, $3)`,
        [id, ws, account],
      );
    }
    for (const [id, ws] of [
      [MED1, WA],
      [MED2, WA],
      [MEDB, WB],
    ]) {
      await client.query(
        `INSERT INTO app.media_assets (id, workspace_id, object_key, file_name, source, created_by, state, sha256)
         VALUES ($1::uuid, $2::uuid, 'ws/' || $2::text || '/' || $1::text || '/1/original', 'content.png', 'upload',
           $3::uuid, 'ready', sha256(convert_to($1::text, 'UTF8')))`,
        [id, ws, U.editor],
      );
    }
  });
});
afterAll(() => db.drop());

const EDITOR = asUser(U.editor);
const job = (): TenantCtx => ({ principalKind: "job", principalId: randomUUID(), workspaceIds: [WA] });
const SERVICE: TenantCtx = {
  principalKind: "service",
  serviceKind: "api_key",
  principalId: randomUUID(),
  workspaceIds: [WA],
  writeWorkspaceId: WA,
};
const PORTAL: TenantCtx = { principalKind: "portal", portalGrantId: randomUUID(), workspaceIds: [WA] };
const reader = (user: string, workspace: string): TenantCtx => ({
  principalKind: "user",
  principalId: user,
  workspaceIds: [workspace],
});
const poolOf = (ctx: TenantCtx) => db.pool(ctx.principalKind === "job" ? "worker" : "app");

type Row = Record<string, unknown>;
const variant = (channel: string, change: Row = {}) => ({
  channel_id: channel,
  locale: null,
  post_type: "text",
  text: "hello",
  parts: [] as unknown[],
  settings: {},
  media: [] as Row[],
  ...change,
});
const medium = (id: string, alt: string | null = null) => ({ media_id: id, alt_text: alt, crop: null });
const digest = (label: string) => createHash("sha256").update(label).digest();
const snapshot = (variants: Row[], label: string) => JSON.stringify({ draft: { variants }, label });

type Call = [string, unknown[]];
const create = (variants: Row[], label = "v1", ws = WA): Call => [
  "SELECT * FROM app.post_create($1, $2::jsonb, $3)",
  [ws, snapshot(variants, label), digest(label)],
];
const write = (
  name: "post_autosave" | "post_save",
  post: string,
  expected: string,
  variants: Row[],
  label: string,
): Call => [
  `SELECT * FROM app.${name}($1, $2, $3, $4::jsonb, $5)`,
  [WA, post, expected, snapshot(variants, label), digest(label)],
];
const restore = (post: string, expected: string, source: string): Call => [
  "SELECT * FROM app.post_restore($1, $2, $3, $4)",
  [WA, post, expected, source],
];
const commit = async (ctx: TenantCtx, [sql, params]: Call): Promise<Row[]> => {
  const client = await openTx(poolOf(ctx), ctx);
  try {
    const result = (await client.query(sql, params)).rows;
    await client.query("COMMIT");
    return result;
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
};
const run = (ctx: TenantCtx, [sql, params]: Call) => attempt(poolOf(ctx), ctx, sql, params);

interface Made {
  post: string;
  version: string;
}
async function createPost(variants: Row[] = [variant(CH1)], label = "v1"): Promise<Made> {
  const [made] = await commit(EDITOR, create(variants, label));
  return { post: made?.post_id as string, version: made?.version_id as string };
}
const postOf = async (id: string) => (await rows("SELECT * FROM app.posts WHERE id = $1", [id]))[0];
const versionsOf = (post: string) =>
  rows(
    "SELECT id, version_no, kind, snapshot, snapshot_hash FROM app.post_versions WHERE post_id = $1 ORDER BY version_no",
    [post],
  );
const variantsOf = (post: string) =>
  rows(
    "SELECT id, channel_id, locale, text FROM app.post_variants WHERE post_id = $1 ORDER BY channel_id, locale",
    [post],
  );
const mediaOf = (variant_id: string) =>
  rows("SELECT media_id, position FROM app.post_media WHERE variant_id = $1 ORDER BY position", [variant_id]);

async function plantPost(ws = WA, channel = CH1): Promise<{ post: string; variant: string }> {
  const [post] = await rows(
    "INSERT INTO app.posts (workspace_id, author_kind, author_id) VALUES ($1, 'user', $2) RETURNING id",
    [ws, U.editor],
  );
  const [made] = await rows(
    "INSERT INTO app.post_variants (workspace_id, post_id, channel_id) VALUES ($1, $2, $3) RETURNING id",
    [ws, post?.id, channel],
  );
  return { post: post?.id as string, variant: made?.id as string };
}

describe("who may call a post definer", () => {
  const CALLERS: [string, () => TenantCtx][] = [
    ["an approver", () => asUser(U.approver)],
    ["a viewer", () => asUser(U.viewer)],
    ["a service principal", () => SERVICE],
    ["a portal principal", () => PORTAL],
    ["a job", job],
    ["an editor of another workspace", () => asUser(U.bOwner)],
  ];
  const ANY = randomUUID();
  const DEFINERS: [string, Call][] = [
    ["post_create", create([variant(CH1)])],
    ["post_autosave", write("post_autosave", ANY, ANY, [variant(CH1)], "x")],
    ["post_save", write("post_save", ANY, ANY, [variant(CH1)], "x")],
    ["post_restore", restore(ANY, ANY, ANY)],
  ];
  it.each(CALLERS.flatMap(([who, ctx]) => DEFINERS.map(([name, call]) => [who, name, ctx, call] as const)))(
    "refuses %s calling %s",
    async (_who, _name, ctx, call) => {
      expect((await run(ctx(), call)).error).toMatchObject({ code: "42501" });
    },
  );

  it("a viewer reads a post of the workspace, and a member of another workspace reads none of it", async () => {
    const { post } = await plantPost();
    const count = (ctx: TenantCtx) =>
      attempt(db.pool("app"), ctx, "SELECT count(*)::int AS n FROM app.posts WHERE id = $1", [post]);
    expect((await count(reader(U.viewer, WA))).rows).toEqual([{ n: 1 }]);
    expect((await count(reader(U.bOwner, WB))).rows).toEqual([{ n: 0 }]);
  });
});

describe("post_create", () => {
  it("stores the post, its first version, the variants and their media, and points the post at the version", async () => {
    const { post, version } = await createPost(
      [variant(CH1, { text: "first", media: [medium(MED1, "alt one")] })],
      "created",
    );
    expect(await postOf(post)).toMatchObject({
      workspace_id: WA,
      author_kind: "user",
      author_id: U.editor,
      origin: "ui",
      status: "draft",
      current_version_id: version,
    });
    const [only] = await versionsOf(post);
    expect(only).toMatchObject({
      id: version,
      version_no: 1,
      kind: "save",
      snapshot_hash: digest("created"),
    });
    expect(only?.snapshot).toMatchObject({ label: "created" });
    const [made] = await variantsOf(post);
    expect(made).toMatchObject({ channel_id: CH1, locale: null, text: "first" });
    expect(await mediaOf(made?.id as string)).toEqual([{ media_id: MED1, position: 0 }]);
  });

  it("refuses a snapshot with no draft object", async () => {
    const result = await run(EDITOR, [
      "SELECT * FROM app.post_create($1, $2::jsonb, $3)",
      [WA, '{"label":"x"}', digest("x")],
    ]);
    expect(result.error).toMatchObject({ code: "22023" });
  });
});

describe("autosave and save", () => {
  it("with a stale expected version changes nothing and reports stale with the current version", async () => {
    const { post, version } = await createPost([variant(CH1, { text: "kept", media: [medium(MED1)] })]);
    const before = await variantsOf(post);
    const [answer] = await commit(
      EDITOR,
      write(
        "post_autosave",
        post,
        randomUUID(),
        [variant(CH1, { text: "lost", media: [medium(MED2)] }), variant(CH2)],
        "late",
      ),
    );
    expect(answer).toMatchObject({ outcome: "stale", version_id: version });
    expect((await versionsOf(post)).length).toBe(1);
    expect(await variantsOf(post)).toEqual(before);
    expect(await mediaOf(before[0]?.id as string)).toEqual([{ media_id: MED1, position: 0 }]);
    expect((await postOf(post))?.current_version_id).toBe(version);
  });

  it("with the current version writes an autosave version, moves the current version and numbers them without a gap", async () => {
    const { post, version } = await createPost();
    const [second] = await commit(
      EDITOR,
      write("post_autosave", post, version, [variant(CH1, { text: "two" })], "v2"),
    );
    expect(second).toMatchObject({ outcome: "ok" });
    const [third] = await commit(
      EDITOR,
      write("post_autosave", post, second?.version_id as string, [variant(CH1, { text: "three" })], "v3"),
    );
    expect(third).toMatchObject({ outcome: "ok" });
    expect((await versionsOf(post)).map((v) => [v.version_no, v.kind])).toEqual([
      [1, "save"],
      [2, "autosave"],
      [3, "autosave"],
    ]);
    expect((await postOf(post))?.current_version_id).toBe(third?.version_id);
    expect((await variantsOf(post))[0]?.text).toBe("three");
  });
});

describe("autosave races", () => {
  it("two autosaves on one expected version end with one ok and one stale, never two versions from the same base", async () => {
    const { post, version } = await createPost();
    const answers: Record<number, Row | undefined> = {};
    const result = await holdThenRace(
      rows,
      await openTx(db.pool("app"), EDITOR),
      await openTx(db.pool("app"), EDITOR),
      async (client, n) => {
        const [sql, params] = write(
          "post_autosave",
          post,
          version,
          [variant(CH1, { text: `racer ${n}` })],
          `race ${n}`,
        );
        answers[n] = (await client.query(sql, params)).rows[0];
      },
    );
    expect(result.secondError).toBeUndefined();
    expect(answers[1]).toMatchObject({ outcome: "ok" });
    expect(answers[2]).toMatchObject({ outcome: "stale", version_id: answers[1]?.version_id });
    expect((await versionsOf(post)).length).toBe(2);
    expect((await variantsOf(post))[0]?.text).toBe("racer 1");
  });
});

describe("save", () => {
  it("replaces the variant set: a kept variant keeps its id, a new one is added, an absent one goes, media are replaced", async () => {
    const { post, version } = await createPost(
      [variant(CH1, { media: [medium(MED1)] }), variant(CH2)],
      "base",
    );
    const [kept, dropped] = await variantsOf(post);
    const first = [kept, dropped].find((v) => v?.channel_id === CH1);
    const [saved] = await commit(
      EDITOR,
      write(
        "post_save",
        post,
        version,
        [
          variant(CH1, { text: "edited", media: [medium(MED2, "new alt")] }),
          variant(CH1, { locale: "ar", text: "arabic" }),
        ],
        "saved",
      ),
    );
    expect(saved).toMatchObject({ outcome: "ok" });
    const after = await variantsOf(post);
    // Ordered by locale, a NULL locale last.
    expect(after.map((v) => [v.channel_id, v.locale, v.text])).toEqual([
      [CH1, "ar", "arabic"],
      [CH1, null, "edited"],
    ]);
    const same = after.find((v) => v.locale === null);
    expect(same?.id).toBe(first?.id);
    expect(await mediaOf(same?.id as string)).toEqual([{ media_id: MED2, position: 0 }]);
    expect(
      await rows("SELECT 1 FROM app.post_variants WHERE id = $1", [
        dropped?.id === first?.id ? kept?.id : dropped?.id,
      ]),
    ).toEqual([]);
    expect((await versionsOf(post)).at(-1)).toMatchObject({ kind: "save", version_no: 2 });
  });
});

describe("restore", () => {
  it("creates a new version with the old snapshot and hash, rebuilds the live content from it and leaves every old version as it was", async () => {
    const { post, version } = await createPost(
      [variant(CH1, { text: "one", media: [medium(MED1)] })],
      "first",
    );
    const [auto] = await commit(
      EDITOR,
      write("post_autosave", post, version, [variant(CH1, { text: "two" })], "second"),
    );
    const before = await versionsOf(post);
    const [restored] = await commit(EDITOR, restore(post, auto?.version_id as string, version));
    expect(restored).toMatchObject({ outcome: "ok" });
    const after = await versionsOf(post);
    expect(after.slice(0, 2)).toEqual(before);
    expect(after[2]).toMatchObject({ version_no: 3, kind: "save", snapshot_hash: before[0]?.snapshot_hash });
    expect(after[2]?.snapshot).toEqual(before[0]?.snapshot);
    expect((await postOf(post))?.current_version_id).toBe(restored?.version_id);
    const [live] = await variantsOf(post);
    expect(live?.text).toBe("one");
    expect(await mediaOf(live?.id as string)).toEqual([{ media_id: MED1, position: 0 }]);
  });
});

describe("restore refusals", () => {
  it("with a stale expected version changes nothing, and refuses a version of another post", async () => {
    const one = await createPost([variant(CH1, { media: [medium(MED1)] })]);
    const other = await createPost([variant(CH2)], "other");
    const [auto] = await commit(
      EDITOR,
      write("post_autosave", one.post, one.version, [variant(CH1, { text: "newer" })], "newer"),
    );
    const before = await variantsOf(one.post);
    const stale = await commit(EDITOR, restore(one.post, one.version, one.version));
    expect(stale[0]).toMatchObject({ outcome: "stale", version_id: auto?.version_id });
    expect((await versionsOf(one.post)).length).toBe(2);
    expect(await variantsOf(one.post)).toEqual(before);
    expect(await mediaOf(before[0]?.id as string)).toEqual([]);
    expect((await postOf(one.post))?.current_version_id).toBe(auto?.version_id);
    expect(
      (await run(EDITOR, restore(one.post, auto?.version_id as string, other.version))).error,
    ).toMatchObject({
      code: "42501",
    });
  });

  it.each(["shoutory_definer", "shoutory_app", "shoutory_worker"])(
    "an UPDATE or DELETE of a version changes nothing for %s outside the purge",
    async (role) => {
      const { post } = await createPost();
      await admin(async (client) => {
        for (const statement of [
          "UPDATE app.post_versions SET kind = 'scheduled' WHERE post_id = $1",
          "DELETE FROM app.post_versions WHERE post_id = $1",
        ]) {
          await client.query("BEGIN");
          await client.query(`SET LOCAL ROLE ${role}`);
          await client.query("SELECT set_config('app.job_purpose', 'post_restore', true)");
          // The definer may delete (the purge) and relabel a version (a schedule), so for it the row policy is what
          // keeps every other purpose out.
          if (role === "shoutory_definer") {
            expect((await client.query(statement, [post])).rowCount).toBe(0);
          } else {
            await expect(client.query(statement, [post])).rejects.toMatchObject({ code: "42501" });
          }
          await client.query("ROLLBACK");
        }
      });
      expect((await versionsOf(post)).length).toBe(1);
    },
  );
});

const DUE = new Date("2030-01-02T03:04:05Z");

async function plantOperation(
  ws: string,
  variantId: string,
  channel: string,
  state: string,
  extra: Record<string, unknown> = {},
): Promise<void> {
  const given: Record<string, unknown> = {
    workspace_id: ws,
    variant_id: variantId,
    channel_id: channel,
    provider_id: "fixture-oauth",
    queue: "publish.fixture-oauth",
    kind: "publish",
    state,
    last_actor: "S",
    due_at: DUE,
    lateness_deadline: new Date(DUE.getTime() + 7_200_000),
    idempotency_marker: `guard-${randomUUID()}`,
    requested_by: U.editor,
    ...(state === "published" ? { effect: "confirmed", settled_at: DUE } : {}),
    ...extra,
  };
  const names = Object.keys(given);
  await admin(async (client) => {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query(
      `INSERT INTO app.operations (${names.join(", ")}) VALUES (${names.map((_, i) => `$${i + 1}`).join(", ")})`,
      Object.values(given),
    );
    await client.query("COMMIT");
  });
}

interface Stage {
  state: string;
  op?: string;
  effect?: string;
  published?: boolean;
  postStatus?: string;
}
interface TwoVersions extends Made {
  first: string;
}
// Two versions, "one" then "two"; a frozen variant is frozen on the current one, so every call below changes it.
async function twoVersions(): Promise<TwoVersions> {
  const one = await createPost([variant(CH1, { text: "one" })], "one");
  const [two] = await commit(
    EDITOR,
    write("post_autosave", one.post, one.version, [variant(CH1, { text: "two" })], "two"),
  );
  return { post: one.post, version: two?.version_id as string, first: one.version };
}
async function stage(made: Made, s: Stage): Promise<string> {
  const id = (await variantsOf(made.post))[0]?.id as string;
  await rows(
    `UPDATE app.post_variants SET schedule_state = $2, due_at = $3, frozen_version_id = $4, published_at = $5
     WHERE id = $1`,
    [id, s.state, DUE, s.state === "draft" ? null : made.version, s.published ? DUE : null],
  );
  if (s.postStatus) await rows("UPDATE app.posts SET status = $2 WHERE id = $1", [made.post, s.postStatus]);
  if (s.op) await plantOperation(WA, id, CH1, s.op, s.effect ? { effect: s.effect } : {});
  return id;
}
const variantState = async (id: string) =>
  (
    await rows("SELECT schedule_state, due_at, frozen_version_id FROM app.post_variants WHERE id = $1", [id])
  )[0];

const CALLS: [string, (m: TwoVersions) => Call][] = [
  ["autosave", (m) => write("post_autosave", m.post, m.version, [variant(CH1, { text: "three" })], "three")],
  ["save", (m) => write("post_save", m.post, m.version, [variant(CH1, { text: "three" })], "three")],
  ["restore", (m) => restore(m.post, m.version, m.first)],
];
const WRITTEN: [string, Stage, string, boolean][] = [
  ["draft", { state: "draft" }, "draft", false],
  ["needs_approval", { state: "needs_approval" }, "needs_approval", true],
  ["approved", { state: "approved" }, "approved", true],
  ["scheduled", { state: "scheduled" }, "scheduled", true],
  ["failed", { state: "settled", op: "failed", postStatus: "failed" }, "draft", false],
  ["waiting for its time", { state: "in_progress", op: "pending" }, "in_progress", true],
  ["waiting for a person", { state: "held", op: "needs_human" }, "held", true],
];
const REFUSED: [string, Stage, string][] = [
  [
    "held with a call that may have sent",
    { state: "held", op: "needs_human", effect: "possible", postStatus: "needs_attention" },
    "post_in_flight",
  ],
  ["taken by a worker", { state: "in_progress", op: "claimed", postStatus: "scheduled" }, "post_in_flight"],
  ["published", { state: "settled", op: "published", published: true, postStatus: "published" }, "use_edit"],
  ["archived", { state: "draft", postStatus: "archived" }, "post_archived"],
];
const refusal = (reason: string) => ({ code: "SH409", message: `post: ${reason}` });

const OTHERS: [string, Stage, string][] = [
  ["a draft", { state: "draft" }, "post_not_scheduled"],
  ["a published channel", { state: "settled", op: "published", published: true }, "use_edit"],
];
// A scheduled variant on the first channel and, on the second, one in the state given.
async function mixed(other: Stage, first: Stage = { state: "scheduled" }) {
  const made = await createPost([variant(CH1), variant(CH2)]);
  const of = new Map((await variantsOf(made.post)).map((row) => [row.channel_id, row.id as string]));
  const ids: string[] = [];
  for (const [channel, s] of [
    [CH1, first],
    [CH2, other],
  ] as const) {
    const id = of.get(channel) as string;
    await rows(
      `UPDATE app.post_variants SET schedule_state = $2, due_at = $3, frozen_version_id = $4, published_at = $5
       WHERE id = $1`,
      [id, s.state, DUE, s.state === "draft" ? null : made.version, s.published ? DUE : null],
    );
    if (s.op) await plantOperation(WA, id, channel, s.op);
    ids.push(id);
  }
  return { made, ids };
}
const unschedule = (post: string): Call => ["SELECT app.post_unschedule($1, $2, NULL) AS ids", [WA, post]];

describe("a save sent again because its answer was lost", () => {
  it.each(["post_autosave", "post_save"] as const)(
    "%s: the same words against the same version make one version, and another author stays stale",
    async (name) => {
      const { post, version } = await createPost();
      const call = write(name, post, version, [variant(CH1, { text: "two" })], "v2");
      const [first] = await commit(EDITOR, call);
      const [second] = await commit(EDITOR, call);
      expect(second).toMatchObject({ outcome: "repeated", version_id: first?.version_id });
      expect(await versionsOf(post)).toHaveLength(2);
      const [other] = await commit(asUser(U.admin), call);
      expect(other).toMatchObject({ outcome: "stale", version_id: first?.version_id });
    },
  );

  it.each(["publish", "edit"])(
    "one sent again after the post went for approval leaves the open %s request open",
    async (kind) => {
      const { post, version } = await createPost();
      const call = write("post_save", post, version, [variant(CH1, { text: "two" })], `open-${kind}`);
      const [first] = await commit(EDITOR, call);
      const variants = (await variantsOf(post)).map((row) => row.id as string);
      const planted = { post, version: first?.version_id as string, variants, channels: [CH1] };
      const request = await admin(async (client) => {
        const { policy, plan } = await plantPolicy(client, WA);
        return plantRequest(client, WA, { planted, policy, plan, kind, requestedBy: U.editor });
      });
      await commit(EDITOR, call);
      const [seen] = await rows("SELECT state FROM app.approval_requests WHERE id = $1", [request]);
      expect(seen?.state).toBe("open");
      await rows("DELETE FROM app.approval_requests WHERE id = $1", [request]);
      await rows("DELETE FROM app.approval_policies WHERE workspace_id = $1", [WA]);
    },
  );
});

describe("unschedule of a post whose channels are not all scheduled", () => {
  it.each(OTHERS)(
    "unschedules the scheduled channel beside %s and leaves that one as it was",
    async (_w, other) => {
      const { made, ids } = await mixed(other);
      const before = await variantState(ids[1] as string);
      const [answer] = await commit(EDITOR, unschedule(made.post));
      expect(answer?.ids).toEqual([ids[0]]);
      expect((await variantState(ids[0] as string))?.schedule_state).toBe("draft");
      expect(await variantState(ids[1] as string)).toEqual(before);
    },
  );

  it.each(OTHERS)(
    "with nothing scheduled, %s is refused with its own reason",
    async (_what, other, reason) => {
      const { made } = await mixed(other, other);
      expect((await run(EDITOR, unschedule(made.post))).error).toMatchObject(refusal(reason));
    },
  );
});

describe("the state guard on a changed variant", () => {
  it.each(
    CALLS.flatMap(([how, call]) =>
      WRITTEN.map(([what, s, after, pending]) => [what, how, s, after, pending, call] as const),
    ),
  )(
    "%s: a variant changed by %s is written; a frozen one keeps its state, time and frozen version",
    async (_what, _how, s, after, pending, call) => {
      const made = await twoVersions();
      const id = await stage(made, s);
      const [answer] = await commit(EDITOR, call(made));
      expect(answer).toMatchObject({ outcome: "ok", pending_changes: pending ? [id] : [] });
      expect(await variantState(id)).toEqual({
        schedule_state: after,
        due_at: DUE,
        frozen_version_id: after === "draft" ? null : made.version,
      });
      expect((await postOf(made.post))?.status).toBe("draft");
    },
  );

  it.each(
    CALLS.flatMap(([how, call]) => REFUSED.map(([what, s, reason]) => [what, how, s, reason, call] as const)),
  )(
    "%s: a variant changed by %s is refused with its reason and nothing is written",
    async (_what, _how, s, reason, call) => {
      const made = await twoVersions();
      const id = await stage(made, s);
      const before = [await versionsOf(made.post), await variantState(id), await postOf(made.post)];
      expect((await run(EDITOR, call(made))).error).toMatchObject(refusal(reason));
      expect([await versionsOf(made.post), await variantState(id), await postOf(made.post)]).toEqual(before);
    },
  );
});

describe("the state guard is per variant", () => {
  it("an unchanged variant passes while a changed sibling is refused, and only frozen variants are listed", async () => {
    const one = await createPost([variant(CH1, { text: "a" }), variant(CH2, { text: "b" })], "pair");
    const ids = Object.fromEntries((await variantsOf(one.post)).map((v) => [v.channel_id, v.id as string]));
    const [busy, frozen] = [ids[CH1] as string, ids[CH2] as string];
    await rows(
      "UPDATE app.post_variants SET schedule_state = 'in_progress', frozen_version_id = $2 WHERE id = $1",
      [busy, one.version],
    );
    await plantOperation(WA, busy, CH1, "claimed");
    await rows(
      "UPDATE app.post_variants SET schedule_state = 'scheduled', due_at = $2, frozen_version_id = $3 WHERE id = $1",
      [frozen, DUE, one.version],
    );
    const pair = (a: string, b: string) => [variant(CH1, { text: a }), variant(CH2, { text: b })];
    const [ok] = await commit(EDITOR, write("post_save", one.post, one.version, pair("a", "b2"), "sibling"));
    expect(ok).toMatchObject({ outcome: "ok", pending_changes: [frozen] });
    const late = write("post_save", one.post, ok?.version_id as string, pair("a2", "b2"), "busy");
    expect((await run(EDITOR, late)).error).toMatchObject(refusal("post_in_flight"));
  });

  it.each(["failed", "published"])(
    "dropping a variant with a %s operation answers variant_has_history, and one without is dropped",
    async (op) => {
      const one = await createPost([variant(CH1), variant(CH2)], "drop");
      const ids = Object.fromEntries((await variantsOf(one.post)).map((v) => [v.channel_id, v.id as string]));
      await rows("UPDATE app.post_variants SET schedule_state = 'settled', published_at = $2 WHERE id = $1", [
        ids[CH1],
        op === "published" ? DUE : null,
      ]);
      await plantOperation(WA, ids[CH1] as string, CH1, op);
      const history = write("post_save", one.post, one.version, [variant(CH2)], "drop history");
      expect((await run(EDITOR, history)).error).toMatchObject(refusal("variant_has_history"));
      const [ok] = await commit(
        EDITOR,
        write("post_save", one.post, one.version, [variant(CH1)], "drop clean"),
      );
      expect(ok).toMatchObject({ outcome: "ok" });
      expect((await variantsOf(one.post)).map((v) => v.id)).toEqual([ids[CH1]]);
    },
  );
});

describe("a channel on its way out is not dropped by an edit", () => {
  // A channel on its way out, and a save that no longer names it.
  async function droppingWaiting(state: string, label: string) {
    const one = await createPost([variant(CH1), variant(CH2)], label);
    const ids = Object.fromEntries((await variantsOf(one.post)).map((v) => [v.channel_id, v.id as string]));
    const waiting = ids[CH1] as string;
    await rows(
      "UPDATE app.post_variants SET schedule_state = $2, due_at = $3, frozen_version_id = $4 WHERE id = $1",
      [waiting, state, DUE, one.version],
    );
    const drop = write("post_save", one.post, one.version, [variant(CH2)], `${label} dropped`);
    return { post: one.post, waiting, drop };
  }

  it.each(["scheduled", "needs_approval", "approved"])(
    "dropping a channel that is %s answers channel_still_scheduled and keeps it",
    async (state) => {
      const { post, drop } = await droppingWaiting(state, `drop ${state}`);
      expect((await run(EDITOR, drop)).error).toMatchObject(refusal("channel_still_scheduled"));
      expect(await variantsOf(post)).toHaveLength(2);
    },
  );

  it.each([
    ["held_by_client", "held_at = now(), held_by_contact = $2"],
    ["held_by_restore", "restore_held_at = now(), held_by_contact = nullif($2::uuid, $2::uuid)"],
  ])("a held channel that is also scheduled keeps answering %s when dropped", async (reason, set) => {
    const contact = await admin((client) => plantContact(client, WA));
    const { waiting, drop } = await droppingWaiting("scheduled", `drop ${reason}`);
    await rows(`UPDATE app.post_variants SET ${set} WHERE id = $1`, [waiting, contact]);
    expect((await run(EDITOR, drop)).error).toMatchObject(refusal(reason));
  });
});

describe("the state guard sees every bound field", () => {
  const BASE = variant(CH1, {
    text: "one",
    parts: [{ text: "part" }],
    settings: { mode: "a" },
    media: [medium(MED1, "alt"), medium(MED2)],
  });
  const reordered = Object.fromEntries(
    Object.entries({
      ...BASE,
      media: [{ crop: null, alt_text: "alt", media_id: MED1.toUpperCase() }, medium(MED2)],
    }).reverse(),
  );
  const EDITS: [string, Row, boolean][] = [
    ["nothing (keys reordered, a media id in upper case)", reordered, false],
    ["the text", { ...BASE, text: "two" }, true],
    ["the parts", { ...BASE, parts: [{ text: "other" }] }, true],
    ["the settings", { ...BASE, settings: { mode: "b" } }, true],
    ["the post type", { ...BASE, post_type: "image" }, true],
    ["the media order", { ...BASE, media: [medium(MED2), medium(MED1, "alt")] }, true],
    ["a medium removed", { ...BASE, media: [medium(MED1, "alt")] }, true],
    ["an alt text", { ...BASE, media: [medium(MED1, "other"), medium(MED2)] }, true],
    ["a crop", { ...BASE, media: [{ ...medium(MED1, "alt"), crop: { x: 1 } }, medium(MED2)] }, true],
  ];
  it.each(EDITS)(
    "a save changing %s on a running variant is refused only when changed",
    async (_what, edit, changed) => {
      const made = await createPost([BASE], "fields");
      await stage(made, { state: "in_progress", op: "claimed" });
      const { error } = await run(EDITOR, write("post_save", made.post, made.version, [edit], "edited"));
      expect(error ?? null).toEqual(changed ? expect.objectContaining(refusal("post_in_flight")) : null);
    },
  );
});

describe("the state guard leaves the record and other workspaces alone", () => {
  it("a write to a frozen variant changes no version row and no frozen hash", async () => {
    const made = await twoVersions();
    await stage(made, { state: "scheduled" });
    const before = await versionsOf(made.post);
    await commit(
      EDITOR,
      write("post_save", made.post, made.version, [variant(CH1, { text: "three" })], "three"),
    );
    const after = await versionsOf(made.post);
    expect(after.slice(0, before.length)).toEqual(before);
    expect(after).toHaveLength(before.length + 1);
  });

  it.each(REFUSED)(
    "%s: a stale expected version answers stale before any refusal and writes nothing",
    async (_what, s) => {
      const made = await twoVersions();
      const id = await stage(made, s);
      const before = [await versionsOf(made.post), await variantState(id)];
      const late = write("post_save", made.post, made.first, [variant(CH1, { text: "late" })], "late");
      expect((await commit(EDITOR, late))[0]).toMatchObject({ outcome: "stale", version_id: made.version });
      expect([await versionsOf(made.post), await variantState(id)]).toEqual(before);
    },
  );

  it("a post of another workspace is refused as unknown, whatever its variant's state", async () => {
    const { post, variant: theirs } = await plantPost(WB, CHB);
    await rows("UPDATE app.post_variants SET schedule_state = 'in_progress' WHERE id = $1", [theirs]);
    await plantOperation(WB, theirs, CHB, "pending");
    for (const ws of [WA, WB]) {
      const call: Call = [
        "SELECT * FROM app.post_save($1, $2, $3, $4::jsonb, $5)",
        [ws, post, randomUUID(), snapshot([variant(CH1)], "foreign"), digest("foreign")],
      ];
      expect((await run(EDITOR, call)).error).toMatchObject({ code: "42501" });
    }
  });
});

describe("the purpose setting", () => {
  const CASES: [string, (made: Made) => Call, boolean][] = [
    ["an ok write", (m) => write("post_autosave", m.post, m.version, [variant(CH1)], "purpose ok"), false],
    [
      "a stale write",
      (m) => write("post_save", m.post, randomUUID(), [variant(CH1)], "purpose stale"),
      false,
    ],
    ["a refused call caught under a savepoint", (m) => restore(m.post, m.version, randomUUID()), true],
  ];
  it.each(CASES)("is back to its prior value after %s", async (_what, build, refused) => {
    const client = await openTx(db.pool("app"), EDITOR);
    try {
      await client.query("SELECT set_config('app.job_purpose', 'prior-purpose', true)");
      const [sql, params] = build(await createPost());
      if (refused) {
        await client.query("SAVEPOINT refused");
        await expect(client.query(sql, params)).rejects.toMatchObject({ code: "42501" });
        await client.query("ROLLBACK TO SAVEPOINT refused");
      } else {
        await client.query(sql, params);
      }
      const after = await client.query("SELECT current_setting('app.job_purpose', true) AS purpose");
      expect(after.rows).toEqual([{ purpose: "prior-purpose" }]);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });
});

describe("keys and bounds", () => {
  it("a variant is unique per post, channel and locale, and a NULL locale counts as one value", async () => {
    const { post } = await plantPost();
    const insert = (locale: string | null) =>
      rows(
        "INSERT INTO app.post_variants (workspace_id, post_id, channel_id, locale) VALUES ($1, $2, $3, $4)",
        [WA, post, CH2, locale],
      );
    await insert(null);
    await expect(insert(null)).rejects.toMatchObject({ code: "23505" });
    await insert("ar");
    await expect(insert("ar")).rejects.toMatchObject({ code: "23505" });
  });

  it("post_media refuses another workspace's media, and a draft refuses another workspace's channel", async () => {
    const media = await run(EDITOR, create([variant(CH1, { media: [medium(MEDB)] })]));
    expect(media.error).toMatchObject({ code: "23503" });
    const channel = await run(EDITOR, create([variant(CHB)]));
    expect(channel.error).toMatchObject({ code: "23503" });
  });

  it("a draft of 61 parts is stored: the parts are bounded by their bytes alone", async () => {
    const parts = Array.from({ length: 61 }, () => ({ kind: "thread_reply", text: "x" }));
    expect((await run(EDITOR, create([variant(CH1, { parts })]))).error).toBeUndefined();
  });

  it.each([
    ["an unknown post type", [variant(CH1, { post_type: "bogus" })]],
    ["a 36 character locale", [variant(CH1, { locale: "x".repeat(36) })]],
    ["33 media in one variant", [variant(CH1, { media: Array.from({ length: 33 }, () => medium(MED1)) })]],
    ["101 variants", Array.from({ length: 101 }, (_, n) => variant(CH1, { locale: `l${n}` }))],
  ])("a draft with %s is refused by a check", async (_what, bad) => {
    expect((await run(EDITOR, create(bad))).error).toMatchObject({ code: "23514" });
  });
});

describe("the idempotency key table", () => {
  it("purge_expired deletes a key one hour past its expiry and keeps a younger or a live one", async () => {
    const plant = (id: string, interval: string) =>
      rows(
        `INSERT INTO app.idempotency_keys (workspace_id, principal_kind, principal_id, key, request_hash, expires_at)
         VALUES ($1, 'user', $2, $3, sha256(convert_to($3, 'UTF8')), now() + $4::interval)`,
        [WA, U.editor, id, interval],
      );
    await plant("old", "-2 hours");
    await plant("recent", "-30 minutes");
    await plant("live", "1 hour");
    const [purged] = (
      await db.pool("worker").query("SELECT removed FROM app.purge_expired('app.idempotency_keys')")
    ).rows;
    expect(Number(purged?.removed)).toBe(1);
    expect((await rows("SELECT key FROM app.idempotency_keys ORDER BY key")).map((r) => r.key)).toEqual([
      "live",
      "recent",
    ]);
  });
});

const purgeAutosaves = async () =>
  Number(
    (await db.pool("worker").query("SELECT removed FROM app.purge_expired('app.post_versions_autosave')"))
      .rows[0]?.removed,
  );

// Versions 2 to `last`, autosaves but for `saves`, `aged` of them 40 days old; the newest is the current one.
async function plantVersions(post: string, last: number, aged: number[] = [], saves: number[] = []) {
  const planted = await rows(
    `INSERT INTO app.post_versions (workspace_id, post_id, version_no, kind, snapshot, snapshot_hash, created_by,
       created_at)
     SELECT $1, $2::uuid, n, CASE WHEN n = ANY($6::int[]) THEN 'save' ELSE 'autosave' END, '{}'::jsonb,
       sha256(convert_to($2::text || n, 'UTF8')), $3,
       CASE WHEN n = ANY($5::int[]) THEN now() - interval '40 days' ELSE now() END
     FROM generate_series(2, $4::int) AS n RETURNING id, version_no`,
    [WA, post, U.editor, last, aged, saves],
  );
  const id = (n: number) => planted.find((row) => row.version_no === n)?.id as string;
  await rows("UPDATE app.posts SET current_version_id = $2 WHERE id = $1", [post, id(last)]);
  return id;
}

// A row of another table that names a version, written past the foreign keys that are not what is tested here.
const referencing = (sql: string, params: unknown[]) =>
  admin(async (client) => {
    await client.query("SET session_replication_role = replica");
    await client.query(sql, params);
  });
const commentOn = (post: string, version: string) =>
  referencing(
    `INSERT INTO app.content_comments (workspace_id, post_id, version_id, author_kind, author_id, body)
     VALUES ($1, $2, $3, 'member', $4, 'kept')`,
    [WA, post, version, U.editor],
  );
const shareItem = (post: string, version: string) =>
  referencing(
    "INSERT INTO app.share_link_items (workspace_id, link_id, post_id, version_id) VALUES ($1, $2, $3, $4)",
    [WA, randomUUID(), post, version],
  );
const reviewItem = (post: string, version: string) =>
  referencing(
    `INSERT INTO app.client_review_items (workspace_id, grant_id, post_id, version_id, expires_at)
     VALUES ($1, $2, $3, $4, now() + interval '1 day')`,
    [WA, randomUUID(), post, version],
  );
const evergreenItem = (post: string, version: string) =>
  referencing(
    `INSERT INTO app.evergreen_items (workspace_id, pool_id, post_id, source_version_id, last_used_at)
     VALUES ($1, $2, $3, $4, now())`,
    [WA, randomUUID(), post, version],
  );
const asked = (post: string, version: string) =>
  referencing(
    `INSERT INTO app.approval_requests (workspace_id, post_id, version_id, kind, policy_version, step_plan, state,
       variant_fingerprints, requested_by)
     VALUES ($1, $2, $3, 'publish', 1, '[]'::jsonb, 'withdrawn', '{}'::jsonb, $4)`,
    [WA, post, version, U.editor],
  );
async function freezeOn(post: string, version: string): Promise<string> {
  const target = (await variantsOf(post))[0]?.id as string;
  await rows(
    "UPDATE app.post_variants SET schedule_state = 'scheduled', due_at = $2, frozen_version_id = $3 WHERE id = $1",
    [target, DUE, version],
  );
  return target;
}
const versionNumbers = async (post: string) => (await versionsOf(post)).map((row) => row.version_no);
const numbersWithout = (last: number, gone: number[]) =>
  Array.from({ length: last }, (_, i) => i + 1).filter((n) => !gone.includes(n));
const autosaveOver = (post: string, expected: string) =>
  commit(EDITOR, write("post_autosave", post, expected, [variant(CH1, { text: "newest" })], `a-${post}`));

describe("autosave retention", () => {
  it("the 51st autosave removes the oldest one", async () => {
    const made = await createPost([variant(CH1)], "fifty");
    const id = await plantVersions(made.post, 51);
    expect(await autosaveOver(made.post, id(51))).toMatchObject([{ outcome: "ok" }]);
    expect(await versionNumbers(made.post)).toEqual(numbersWithout(52, [2]));
  });

  // 2-59 are autosaves before the write; 2-8 are named elsewhere, and the newest 50 after it are 11-60.
  it("keeps a frozen, sent or commented version and one that was shared, asked about or recycled", async () => {
    const made = await createPost([variant(CH1)], "kept");
    const id = await plantVersions(made.post, 59);
    const target = await freezeOn(made.post, id(2));
    await plantOperation(WA, target, CH1, "cancelled", {
      frozen_version_id: id(3),
      frozen_snapshot_hash: digest("frozen"),
    });
    await commentOn(made.post, id(4));
    await shareItem(made.post, id(5));
    await reviewItem(made.post, id(6));
    await evergreenItem(made.post, id(7));
    await asked(made.post, id(8));
    expect(await autosaveOver(made.post, id(59))).toMatchObject([{ outcome: "ok" }]);
    expect(await versionNumbers(made.post)).toEqual(numbersWithout(60, [9, 10]));
  });

  it("a save removes no autosave", async () => {
    const made = await createPost([variant(CH1)], "saved");
    const id = await plantVersions(made.post, 56);
    await commit(EDITOR, write("post_save", made.post, id(56), [variant(CH1)], "named"));
    expect(await versionNumbers(made.post)).toEqual(numbersWithout(57, []));
  });

  it("removes autosaves older than 30 days, however many there are, never another kind or a named one", async () => {
    const made = await createPost([variant(CH1)], "retained");
    // 57 is the current version: old like the others, and named by the post alone. 15 is an old save nothing names.
    const id = await plantVersions(made.post, 57, [2, 3, 4, 10, 11, 12, 13, 14, 15, 57], [15]);
    await freezeOn(made.post, id(3));
    await commentOn(made.post, id(4));
    await shareItem(made.post, id(10));
    await reviewItem(made.post, id(11));
    await evergreenItem(made.post, id(12));
    await asked(made.post, id(13));
    expect(await purgeAutosaves()).toBe(2);
    expect(await purgeAutosaves()).toBe(0);
    expect(await versionNumbers(made.post)).toEqual(numbersWithout(57, [2, 14]));
  });
});

describe("discarded post retention", () => {
  const purge = async () =>
    Number(
      (await db.pool("worker").query("SELECT removed FROM app.purge_expired('app.posts_discarded')")).rows[0]
        ?.removed,
    );
  const age = (post: string, days: number) =>
    rows("UPDATE app.posts SET deleted_at = now() - $2::int * interval '1 day' WHERE id = $1", [post, days]);
  const present = async (post: string) =>
    (
      await rows(
        "SELECT (SELECT count(*) FROM app.posts WHERE id = $1)::int AS posts, (SELECT count(*) FROM app.post_versions WHERE post_id = $1)::int AS versions, (SELECT count(*) FROM app.post_variants WHERE post_id = $1)::int AS variants",
        [post],
      )
    )[0];

  it("removes a post discarded over 30 days ago with its versions and variants, and keeps a younger one, a live one and one that ever had an operation", async () => {
    const old = await createPost([variant(CH1)], "discard-old");
    const young = await createPost([variant(CH1)], "discard-young");
    const live = await createPost([variant(CH1)], "discard-live");
    const operated = await createPost([variant(CH1)], "discard-operated");
    await age(old.post, 31);
    await age(young.post, 10);
    await age(operated.post, 31);
    const [target] = await variantsOf(operated.post);
    await plantOperation(WA, target?.id as string, CH1, "published");
    expect(await purge()).toBe(1);
    expect(await present(old.post)).toEqual({ posts: 0, versions: 0, variants: 0 });
    for (const kept of [young, live, operated]) {
      expect(await present(kept.post)).toMatchObject({ posts: 1 });
    }
    expect(await purge()).toBe(0);
  });
});

// Each save queues its own copy of one picture, so both reach the picture's row. A third writer holds that row
// until both have arrived, which is where two saves that queue before they lock would block each other for good.
describe("two saves that send one picture in different copies", () => {
  const copying = (channel: string, profile: string): Call => {
    const variants = [variant(channel, { media: [medium(MED1)] })];
    const resolved = { variants: [{ fit: { [MED1]: profile } }] };
    return [
      "SELECT * FROM app.post_create($1, $2::jsonb, $3)",
      [WA, JSON.stringify({ draft: { variants }, resolved }), digest(profile)],
    ];
  };
  const started = async (profile: string, channel: string) => {
    const client = await openTx(poolOf(EDITOR), EDITOR);
    const pid = (await client.query("SELECT pg_backend_pid() AS pid")).rows[0].pid as number;
    const [sql, params] = copying(channel, profile);
    const done = client
      .query(sql, params)
      .then(() => client.query("COMMIT"))
      .then(
        () => "saved",
        (error: { code?: string }) => error.code,
      )
      .finally(async () => {
        await client.query("ROLLBACK");
        client.release();
      });
    return { pid, done };
  };

  it("both finish", async () => {
    await admin(async (holder) => {
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM app.media_assets WHERE id = $1 FOR SHARE", [MED1]);
      const first = await started("fit-9-9", CH1);
      await waitsForLock(rows, first.pid, 10_000);
      const second = await started("fit-8-8", CH2);
      await waitsForLock(rows, second.pid, 10_000);
      await holder.query("COMMIT");
      expect(await Promise.all([first.done, second.done])).toEqual(["saved", "saved"]);
    });
  });
});

describe("the language of a variant with a record", () => {
  it("a save that changes it answers variant_has_history and the target keeps its id and language", async () => {
    const one = await createPost([variant(CH1, { locale: "en" })], "language");
    const [target] = await variantsOf(one.post);
    await rows("UPDATE app.post_variants SET schedule_state = 'settled', published_at = $2 WHERE id = $1", [
      target?.id,
      DUE,
    ]);
    await plantOperation(WA, target?.id as string, CH1, "published");
    const change = write("post_save", one.post, one.version, [variant(CH1, { locale: "ar" })], "language ar");
    expect((await run(EDITOR, change)).error).toMatchObject(refusal("variant_has_history"));
    expect(await variantsOf(one.post)).toEqual([{ ...target, locale: "en" }]);
  });
});
