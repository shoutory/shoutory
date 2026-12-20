import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jsonbBytes } from "@shoutory/core/content";
import { snapshotHash } from "@shoutory/core/content/snapshot";
import { SealedSecret } from "@shoutory/core/crypto";
import { manifestSchema } from "@shoutory/provider-sdk/manifest";
import { snapshotOf } from "@shoutory/provider-sdk/snapshot";
import { fixtureOAuthManifest } from "@shoutory/testkit/fixture-oauth/manifest";
import { createFixtureAdapter } from "@shoutory/testkit/fixture-provider/adapter";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { collectMedia } from "../../src/jobs/media/gc.js";
import { createLogger } from "../../src/logging/logger.js";
import { createFsDriver } from "../../src/storage/fs-driver.js";
import { leaks } from "../support/canary.js";
import {
  addWorkspaceMember,
  seedChannel,
  seedOrganization,
  seedWorkspace,
  signedUser,
} from "../support/tenancy.js";
import { type Fixture, PEPPER, startFixture } from "./auth/harness.js";

type User = { id: string; cookie: string };
const DEFAULTS = { max_length: 280, sensitive: false, tag: "x", note: "" };
// The channel takes video too, within 10 MB, one minute and 2 MP (the image limits are the fixture's own).
const manifest = manifestSchema.parse({
  ...fixtureOAuthManifest,
  capabilities: [...fixtureOAuthManifest.capabilities, "video"],
  limits: {
    ...fixtureOAuthManifest.limits,
    videoMaxBytes: { ...fixtureOAuthManifest.limits.imageMaxBytes, value: 10_000_000 },
    videoMaxDurationMs: { ...fixtureOAuthManifest.limits.imageMaxBytes, value: 60_000 },
    videoMaxPixels: { ...fixtureOAuthManifest.limits.imageMaxBytes, value: 2_000_000 },
  },
  providerDefault: DEFAULTS,
  settingsAllowed: { tag: ["x", "y"] },
});
const DIGEST = snapshotOf(manifest, new Date(0)).manifestDigest;
const SEATS = ["owner", "admin", "editor", "approver", "viewer"] as const;
let fx: Fixture;
let ws: string;
let other: string;
const users: Record<string, User> = {};
const user = (name: string): User => {
  const found = users[name];
  if (!found) throw new Error(`no user ${name}`);
  return found;
};
// A provider that declares no capability at all yet (one whose publishing has not shipped): nothing can be scheduled on it.
const bareManifest: typeof manifest = { ...manifest, id: "fixture_bare", capabilities: [] };
let c1: string;
let cOther: string;
let cBare: string;
const media = { ready: "", pending: "", foreign: "" };

interface Facts {
  /** The size of the `stripped` derivative, the one a provider receives. */
  bytes?: number;
  width?: number;
  height?: number;
  mime?: string;
  /** `false` plants a ready asset whose `stripped` derivative is missing. */
  stripped?: boolean;
  /** A video and its length; its original is larger than any rule, so only its copy's size can pass. */
  video?: { durationMs: number };
}
async function plantMedia(workspace: string, state: string, facts: Facts = {}): Promise<string> {
  const id = randomUUID();
  const ready = state === "ready";
  const kind = facts.video
    ? { mime: "video/mp4", bytes: 50_000_000, durationMs: facts.video.durationMs }
    : { mime: facts.mime ?? "image/png", bytes: null, durationMs: null };
  await fx.admin(async (client) => {
    await client.query(
      `INSERT INTO app.media_assets (id, workspace_id, object_key, file_name, mime, width, height, byte_size, duration_ms,
         source, created_by, state, sha256)
       VALUES ($1::uuid, $2::uuid, 'ws/' || $2::text || '/' || $1::text || '/1/original', 'posts.png', $7, $5, $6, $8, $9,
         'upload', $3::uuid, $4::text, CASE WHEN $4::text <> 'pending_upload' THEN sha256(convert_to($1::text, 'UTF8')) END)`,
      [
        id,
        workspace,
        user("owner").id,
        state,
        ready ? (facts.width ?? 400) : null,
        ready ? (facts.height ?? 300) : null,
        kind.mime,
        kind.bytes,
        kind.durationMs,
      ],
    );
    if (ready && facts.stripped !== false) await plantStripped(client, workspace, id, facts);
  });
  return id;
}
type AdminClient = Parameters<Parameters<Fixture["admin"]>[0]>[0];
async function plantStripped(
  client: AdminClient,
  workspace: string,
  id: string,
  facts: Facts,
): Promise<void> {
  await client.query(
    `INSERT INTO app.media_derivatives (workspace_id, media_id, profile, object_key, state, sha256, byte_size)
     VALUES ($1::uuid, $2::uuid, 'stripped', 'ws/' || $1::text || '/' || $2::text || '/1/stripped', 'ready',
       sha256(convert_to($2::text || 'stripped', 'UTF8')), $3)`,
    [workspace, id, facts.bytes ?? 1000],
  );
}

let storageDir: string;
beforeAll(async () => {
  storageDir = await mkdtemp(join(tmpdir(), "shoutory-posts-"));
  fx = await startFixture({
    storage: createFsDriver(storageDir),
    channels: {
      providers: {
        fixture_oauth: {
          adapter: createFixtureAdapter({ baseUrl: "http://127.0.0.1:1", clientId: "c" }),
          manifest,
        },
        fixture_bare: {
          adapter: createFixtureAdapter({ baseUrl: "http://127.0.0.1:1", clientId: "c" }),
          manifest: bareManifest,
        },
      },
      fetch,
      pepper: new SealedSecret(PEPPER),
    },
  });
  const founder = await signedUser(fx, "posts-org");
  ws = await seedWorkspace(fx, await seedOrganization(fx, founder.id));
  for (const name of [...SEATS, "outsider", "foreign"]) users[name] = await signedUser(fx, `posts-${name}`);
  for (const seat of SEATS) await addWorkspaceMember(fx, ws, user(seat).id, seat);
  other = await seedWorkspace(fx, await seedOrganization(fx, user("foreign").id));
  await addWorkspaceMember(fx, other, user("foreign").id, "owner");
  c1 = await seedChannel(fx, ws, "connected", "posts-c1", "fixture_oauth");
  cOther = await seedChannel(fx, other, "connected", "posts-other", "fixture_oauth");
  cBare = await seedChannel(fx, ws, "connected", "posts-bare", "fixture_bare");
  media.ready = await plantMedia(ws, "ready");
  media.pending = await plantMedia(ws, "pending_upload");
  media.foreign = await plantMedia(other, "ready");
});
afterAll(async () => {
  await fx.close();
  await rm(storageDir, { recursive: true, force: true });
});

const variant = (channel: string, change: object = {}) => ({
  channel_id: channel,
  locale: null,
  post_type: "text",
  text: "hello",
  parts: [] as object[],
  settings: {} as Record<string, unknown>,
  media: [] as object[],
  ...change,
});
const draftBody = (...variants: object[]) => ({ draft: { variants } });
const base = (workspace: string) => `/api/v1/workspaces/${workspace}/posts`;
const call = (
  who: User,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
) =>
  fx.request(path, {
    method,
    headers: { cookie: who.cookie, ...headers },
    ...(body === undefined ? {} : { body }),
  });
const match = (version: string) => ({ "if-match": `"${version}"` });
const dataOf = async (answer: Response) => ((await answer.json()) as { data: Record<string, unknown> }).data;
const errorOf = async (answer: Response) =>
  ((await answer.json()) as { error: { code: string; details?: Record<string, unknown> } }).error;

interface Planted {
  post: string;
  version: string;
}
async function plant(workspace = ws, channel = c1, deleted = false): Promise<Planted> {
  const snapshot = {
    version: 1,
    draft: { variants: [variant(channel, { text: "planted" })] },
    resolved: {
      variants: [{ channel_id: channel, locale: null, settings: {} }],
      media: {},
      manifestDigest: {},
    },
  };
  return fx.admin(async (client) => {
    const post = (
      await client.query(
        "INSERT INTO app.posts (workspace_id, author_kind, author_id, deleted_at) VALUES ($1, 'user', $2, $3) RETURNING id",
        [workspace, user("owner").id, deleted ? new Date() : null],
      )
    ).rows[0].id as string;
    const version = (
      await client.query(
        `INSERT INTO app.post_versions (workspace_id, post_id, version_no, kind, snapshot, snapshot_hash, created_by)
         VALUES ($1, $2, 1, 'save', $3::jsonb, decode(repeat('ab', 32), 'hex'), $4) RETURNING id`,
        [workspace, post, JSON.stringify(snapshot), user("owner").id],
      )
    ).rows[0].id as string;
    await client.query(
      "INSERT INTO app.post_variants (workspace_id, post_id, channel_id, text) VALUES ($1, $2, $3, 'planted')",
      [workspace, post, channel],
    );
    await client.query("UPDATE app.posts SET current_version_id = $2 WHERE id = $1", [post, version]);
    return { post, version };
  });
}
const versionsOf = (post: string) =>
  fx.admin(
    async (client) =>
      (
        await client.query(
          "SELECT id, version_no, snapshot_hash FROM app.post_versions WHERE post_id = $1 ORDER BY version_no",
          [post],
        )
      ).rows,
  );
const currentOf = (post: string) =>
  fx.admin(
    async (client) =>
      (await client.query("SELECT current_version_id AS id FROM app.posts WHERE id = $1", [post])).rows[0]
        .id as string,
  );

describe("who may use the posts routes", () => {
  it.each(["owner", "admin", "editor"])(
    "%s creates, reads, autosaves, saves, lists and restores",
    async (seat) => {
      const who = user(seat);
      const made = await call(who, "POST", base(ws), draftBody(variant(c1)));
      const { id, version_id: first } = await dataOf(made.clone());
      const url = `${base(ws)}/${id}`;
      const got = await call(who, "GET", url);
      const auto = await call(
        who,
        "PATCH",
        url,
        draftBody(variant(c1, { text: "two" })),
        match(first as string),
      );
      const second = (await dataOf(auto.clone())).version_id as string;
      const saved = await call(
        who,
        "POST",
        `${url}/save`,
        draftBody(variant(c1, { text: "three" })),
        match(second),
      );
      const third = (await dataOf(saved.clone())).version_id as string;
      const list = await call(who, "GET", `${url}/versions`);
      const restored = await call(who, "POST", `${url}/versions/${first}/restore`, undefined, match(third));
      expect([made, got, auto, saved, list, restored].map((answer) => answer.status)).toEqual([
        201, 200, 200, 200, 200, 201,
      ]);
      expect(made.headers.get("etag")).toBe(`"${first}"`);
    },
  );
});

describe("who may only read, and who may not see the posts routes", () => {
  it.each(["approver", "viewer"])("%s reads (200) and is refused every write (403)", async (seat) => {
    const who = user(seat);
    const { post, version } = await plant();
    const url = `${base(ws)}/${post}`;
    const writes = [
      call(who, "POST", base(ws), draftBody(variant(c1))),
      call(who, "PATCH", url, draftBody(variant(c1)), match(version)),
      call(who, "POST", `${url}/save`, draftBody(variant(c1)), match(version)),
      call(who, "POST", `${url}/versions/${version}/restore`, undefined, match(version)),
    ];
    const reads = [call(who, "GET", url), call(who, "GET", `${url}/versions`)];
    expect((await Promise.all(reads)).map((answer) => answer.status)).toEqual([200, 200]);
    const refused = await Promise.all(writes);
    expect(refused.map((answer) => answer.status)).toEqual([403, 403, 403, 403]);
    expect(await Promise.all(refused.map(async (answer) => (await errorOf(answer)).code))).toEqual(
      Array(4).fill("forbidden"),
    );
  });

  it("a non-member gets 404 on all six routes", async () => {
    const { post, version } = await plant();
    const url = `${base(ws)}/${post}`;
    const who = user("outsider");
    const answers = await Promise.all([
      call(who, "POST", base(ws), draftBody(variant(c1))),
      call(who, "GET", url),
      call(who, "PATCH", url, draftBody(variant(c1)), match(version)),
      call(who, "POST", `${url}/save`, draftBody(variant(c1)), match(version)),
      call(who, "GET", `${url}/versions`),
      call(who, "POST", `${url}/versions/${version}/restore`, undefined, match(version)),
    ]);
    expect(answers.map((answer) => answer.status)).toEqual(Array(6).fill(404));
  });
});

describe("a post is reached only through its own workspace", () => {
  it("a post of workspace A through B's path as B's owner: 404 everywhere, and A's rows unchanged", async () => {
    const { post, version } = await plant();
    const before = await versionsOf(post);
    const url = `${base(other)}/${post}`;
    const who = user("foreign");
    const answers = await Promise.all([
      call(who, "GET", url),
      call(who, "PATCH", url, draftBody(variant(cOther, { text: "taken" })), match(version)),
      call(who, "POST", `${url}/save`, draftBody(variant(cOther)), match(version)),
      call(who, "GET", `${url}/versions`),
      call(who, "POST", `${url}/versions/${version}/restore`, undefined, match(version)),
    ]);
    expect(answers.map((answer) => answer.status)).toEqual(Array(5).fill(404));
    expect(await versionsOf(post)).toEqual(before);
    expect(await currentOf(post)).toBe(version);
  });

  it("a deleted post answers 404 on get, versions and every write", async () => {
    const { post, version } = await plant(ws, c1, true);
    const url = `${base(ws)}/${post}`;
    const who = user("editor");
    const answers = await Promise.all([
      call(who, "GET", url),
      call(who, "GET", `${url}/versions`),
      call(who, "PATCH", url, draftBody(variant(c1)), match(version)),
      call(who, "POST", `${url}/save`, draftBody(variant(c1)), match(version)),
      call(who, "POST", `${url}/versions/${version}/restore`, undefined, match(version)),
    ]);
    expect(answers.map((answer) => answer.status)).toEqual(Array(5).fill(404));
    expect(await versionsOf(post)).toHaveLength(1);
  });
});

const MATCH_ROWS: [string, (current: string) => string | undefined, number, string][] = [
  ["a version that is not the current one", () => `"${randomUUID()}"`, 412, "precondition_failed"],
  ["no If-Match header", () => undefined, 428, "precondition_required"],
  ["a value that is not a uuid", () => '"not-a-version"', 400, "validation_failed"],
  ["an unquoted uuid", (current) => current, 400, "validation_failed"],
  ["the wildcard", () => "*", 400, "validation_failed"],
  ["a weak validator", (current) => `W/"${current}"`, 400, "validation_failed"],
  ["a list of versions", (current) => `"${current}", "${randomUUID()}"`, 400, "validation_failed"],
];

describe("If-Match on autosave, save and restore", () => {
  it.each(MATCH_ROWS)("%s", async (_what, header, status, code) => {
    const { post, version } = await plant();
    const value = header(version);
    const sent = value === undefined ? {} : { "if-match": value };
    for (const [method, path] of [
      ["PATCH", ""],
      ["POST", "/save"],
    ] as const) {
      const answer = await call(
        user("editor"),
        method,
        `${base(ws)}/${post}${path}`,
        draftBody(variant(c1, { text: "late" })),
        sent,
      );
      expect([answer.status, (await errorOf(answer)).code]).toEqual([status, code]);
    }
    expect(await versionsOf(post)).toHaveLength(1);
  });

  it("a stale autosave answers 412 with the current version id and keeps the newer version", async () => {
    const { post, version } = await plant();
    const url = `${base(ws)}/${post}`;
    const first = await call(
      user("editor"),
      "PATCH",
      url,
      draftBody(variant(c1, { text: "newer" })),
      match(version),
    );
    const newer = (await dataOf(first)).version_id as string;
    const stale = await call(
      user("editor"),
      "PATCH",
      url,
      draftBody(variant(c1, { text: "older" })),
      match(version),
    );
    expect(stale.status).toBe(412);
    expect((await errorOf(stale)).details).toEqual({ current_version_id: newer });
    expect(stale.headers.get("etag")).toBe(`"${newer}"`);
    expect(await versionsOf(post)).toHaveLength(2);
    const got = await dataOf(await call(user("editor"), "GET", url));
    expect(got.current_version_id).toBe(newer);
    expect((got.variants as { text: string }[])[0]?.text).toBe("newer");
  });
});

describe("the state guard over the routes", () => {
  it("a save to a scheduled variant answers 200 and lists the variant under pending_changes", async () => {
    const { post, version } = await plant();
    const frozen = await fx.admin(
      async (client) =>
        (
          await client.query(
            `UPDATE app.post_variants SET schedule_state = 'scheduled', due_at = now() + interval '1 day',
             frozen_version_id = $2 WHERE post_id = $1 RETURNING id`,
            [post, version],
          )
        ).rows[0].id as string,
    );
    const answer = await call(
      user("editor"),
      "POST",
      `${base(ws)}/${post}/save`,
      draftBody(variant(c1, { text: "changed" })),
      match(version),
    );
    expect(answer.status).toBe(200);
    expect((await dataOf(answer)).pending_changes).toEqual([frozen]);
  });

  it("an archived post answers 409 post_archived and keeps its versions", async () => {
    const { post, version } = await plant();
    await fx.admin((client) =>
      client.query("UPDATE app.posts SET status = 'archived' WHERE id = $1", [post]),
    );
    const refused = await call(
      user("editor"),
      "PATCH",
      `${base(ws)}/${post}`,
      draftBody(variant(c1, { text: "late" })),
      match(version),
    );
    expect([refused.status, await errorOf(refused)]).toEqual([
      409,
      expect.objectContaining({
        code: "conflict",
        details: { reason: "post_archived", actions: ["duplicate"] },
      }),
    ]);
    expect(await versionsOf(post)).toHaveLength(1);
  });
});

describe("a double submit", () => {
  it("of one autosave: one 200, one 412, one new version", async () => {
    const { post, version } = await plant();
    const send = () =>
      call(
        user("editor"),
        "PATCH",
        `${base(ws)}/${post}`,
        draftBody(variant(c1, { text: "twice" })),
        match(version),
      );
    const answers = await Promise.all([send(), send()]);
    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 412]);
    expect(await versionsOf(post)).toHaveLength(2);
  });
});

describe("restore of a draft that no longer resolves", () => {
  it("restoring a version whose medium was deleted answers 422 media_unavailable and writes no version", async () => {
    const gone = await plantMedia(ws, "ready");
    const who = user("editor");
    const medium = { media_id: gone, alt_text: null, crop: null };
    const made = await call(who, "POST", base(ws), draftBody(variant(c1, { media: [medium] })));
    const { id, version_id: first } = await dataOf(made);
    const url = `${base(ws)}/${id}`;
    const edited = await call(who, "PATCH", url, draftBody(variant(c1)), match(first as string));
    const head = (await dataOf(edited)).version_id as string;
    await fx.admin((client) =>
      client.query("UPDATE app.media_assets SET state = 'deleted', deleted_at = now() WHERE id = $1", [gone]),
    );
    const restored = await call(who, "POST", `${url}/versions/${first}/restore`, undefined, match(head));
    const error = await errorOf(restored);
    expect([restored.status, error.code, error.details]).toEqual([
      422,
      "unprocessable_content",
      { reason: "media_unavailable" },
    ]);
    expect(await versionsOf(id as string)).toHaveLength(2);
    expect(await currentOf(id as string)).toBe(head);
  });
});

// A saved version's snapshot is not a use of its media: once no post has named the medium for 30 days, the collection
// removes it, and restoring the version is refused like an autosave of that draft.
describe("restore of a draft whose medium the collection removed", () => {
  it("restoring a version whose medium the media collection removed answers 422 media_unavailable", async () => {
    const gone = await plantMedia(ws, "ready");
    const who = user("editor");
    const medium = { media_id: gone, alt_text: null, crop: null };
    const made = await call(who, "POST", base(ws), draftBody(variant(c1, { media: [medium] })));
    const { id, version_id: first } = await dataOf(made);
    const url = `${base(ws)}/${id}`;
    const edited = await call(who, "PATCH", url, draftBody(variant(c1)), match(first as string));
    const head = (await dataOf(edited)).version_id as string;
    await fx.admin((client) =>
      client.query(
        "UPDATE app.media_assets SET unreferenced_since = now() - interval '31 days' WHERE id = $1",
        [gone],
      ),
    );
    const dir = await mkdtemp(join(tmpdir(), "shoutory-posts-gc-"));
    try {
      const sink = createLogger({ secrets: [], stream: { write: () => undefined } });
      await collectMedia({ pool: fx.db.pool("worker"), storage: createFsDriver(dir), logger: sink });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    expect(
      (await fx.admin((client) => client.query("SELECT state FROM app.media_assets WHERE id = $1", [gone])))
        .rows[0].state,
    ).toBe("deleted");
    const restored = await call(who, "POST", `${url}/versions/${first}/restore`, undefined, match(head));
    const error = await errorOf(restored);
    expect([restored.status, error.code, error.details]).toEqual([
      422,
      "unprocessable_content",
      { reason: "media_unavailable" },
    ]);
    expect(await versionsOf(id as string)).toHaveLength(2);
  });
});

describe("restore", () => {
  it("answers 201 with a new version and its ETag, leaves old versions as they were, and refuses a stale head or another post's version", async () => {
    const { post, version } = await plant();
    const url = `${base(ws)}/${post}`;
    const edited = await call(
      user("editor"),
      "PATCH",
      url,
      draftBody(variant(c1, { text: "edited" })),
      match(version),
    );
    const head = (await dataOf(edited)).version_id as string;
    const before = await versionsOf(post);
    const restored = await call(
      user("editor"),
      "POST",
      `${url}/versions/${version}/restore`,
      undefined,
      match(head),
    );
    const made = (await dataOf(restored.clone())).version_id as string;
    expect(restored.status).toBe(201);
    expect(restored.headers.get("etag")).toBe(`"${made}"`);
    const after = await versionsOf(post);
    expect(after.slice(0, 2)).toEqual(before);
    expect(after).toHaveLength(3);
    const stale = await call(
      user("editor"),
      "POST",
      `${url}/versions/${version}/restore`,
      undefined,
      match(head),
    );
    expect([stale.status, (await errorOf(stale)).code]).toEqual([412, "precondition_failed"]);
    const foreign = await plant();
    const wrong = await call(
      user("editor"),
      "POST",
      `${url}/versions/${foreign.version}/restore`,
      undefined,
      match(made),
    );
    expect(wrong.status).toBe(404);
  });
});

describe("no post text in any log line", () => {
  it("the canary text is in no log line across create, autosave, a 412 and a 422", async () => {
    const canary = `canary-post-text-${randomUUID()}`;
    const who = user("editor");
    const made = await call(who, "POST", base(ws), draftBody(variant(c1, { text: canary })));
    const { id, version_id: first } = await dataOf(made);
    await call(
      who,
      "PATCH",
      `${base(ws)}/${id}`,
      draftBody(variant(c1, { text: `${canary}-2` })),
      match(first as string),
    );
    await call(
      who,
      "PATCH",
      `${base(ws)}/${id}`,
      draftBody(variant(c1, { text: `${canary}-3` })),
      match(first as string),
    );
    await call(who, "POST", base(ws), draftBody(variant(c1, { text: canary, settings: { nope: 1 } })));
    expect(leaks(fx.logged.join("\n"), [canary])).toEqual([]);
  });
});

const OVER = "x".repeat(10);
const REFUSAL_ROWS: [string, () => unknown, number, string | undefined, string][] = [
  [
    "a settings key the channel does not declare",
    () => draftBody(variant(c1, { settings: { nope: 1 } })),
    422,
    "settings_undeclared",
    "unprocessable_content",
  ],
  [
    "a setting of the wrong type",
    () => draftBody(variant(c1, { settings: { max_length: OVER } })),
    422,
    "settings_type",
    "unprocessable_content",
  ],
  [
    "a setting outside the values the channel allows",
    () => draftBody(variant(c1, { settings: { tag: "z" } })),
    422,
    "settings_type",
    "unprocessable_content",
  ],
  [
    "a channel that does not exist",
    () => draftBody(variant(randomUUID())),
    422,
    "unknown_channel",
    "unprocessable_content",
  ],
  [
    "a channel of another workspace",
    () => draftBody(variant(cOther)),
    422,
    "unknown_channel",
    "unprocessable_content",
  ],
  [
    "a channel whose provider declares no capability",
    () => draftBody(variant(cBare)),
    422,
    "capability_missing",
    "unprocessable_content",
  ],
  [
    "a post type the channel's manifest does not cover",
    () => draftBody(variant(c1, { post_type: "document" })),
    422,
    "post_type_unsupported",
    "unprocessable_content",
  ],
  [
    "media of another workspace",
    () => draftBody(variant(c1, { media: [{ media_id: media.foreign, alt_text: null, crop: null }] })),
    422,
    "media_unavailable",
    "unprocessable_content",
  ],
  [
    "media that is still pending upload",
    () => draftBody(variant(c1, { media: [{ media_id: media.pending, alt_text: null, crop: null }] })),
    422,
    "media_unavailable",
    "unprocessable_content",
  ],
  [
    "an unknown key beside the draft",
    () => ({ ...draftBody(variant(c1)), extra: 1 }),
    400,
    undefined,
    "validation_failed",
  ],
  ["no draft at all", () => ({}), 400, undefined, "validation_failed"],
];

const attach = (...ids: string[]) =>
  draftBody(variant(c1, { media: ids.map((media_id) => ({ media_id, alt_text: null, crop: null })) }));
const refusedDetails = async (answer: Response) => [
  answer.status,
  ((await answer.json()) as { error?: { details?: unknown } }).error?.details,
];

const STATES: [string, () => Promise<string>][] = [
  ["uploaded", () => plantMedia(ws, "uploaded")],
  ["processing", () => plantMedia(ws, "processing")],
  ["rejected", () => plantMedia(ws, "rejected")],
  ["deleted", () => plantMedia(ws, "deleted")],
  ["ready without a stripped derivative", () => plantMedia(ws, "ready", { stripped: false })],
  [
    "a video ready without a stripped copy",
    () => plantMedia(ws, "ready", { stripped: false, video: { durationMs: 12_000 } }),
  ],
  ["ready in another workspace", () => plantMedia(other, "ready")],
];
describe("only ready media is attached, and only media the channel's rule takes", () => {
  it.each(STATES)("a medium that is %s is refused at create", async (_name, plant) => {
    const answer = await call(user("editor"), "POST", base(ws), attach(await plant()));
    expect(await refusedDetails(answer)).toEqual([422, { reason: "media_unavailable" }]);
  });

  it("a ready medium with its facts is taken, at create and at autosave", async () => {
    const who = user("editor");
    const made = await call(who, "POST", base(ws), attach(await plantMedia(ws, "ready")));
    expect(made.status).toBe(201);
    const { id, version_id: first } = await dataOf(made);
    const saved = await call(who, "PATCH", `${base(ws)}/${id}`, attach(media.ready), match(first as string));
    expect(saved.status).toBe(200);
  });

  it("autosave refuses a medium that is still processing", async () => {
    const who = user("editor");
    const { id, version_id: first } = await dataOf(await call(who, "POST", base(ws), draftBody(variant(c1))));
    const answer = await call(
      who,
      "PATCH",
      `${base(ws)}/${id}`,
      attach(await plantMedia(ws, "processing")),
      match(first as string),
    );
    expect(await refusedDetails(answer)).toEqual([422, { reason: "media_unavailable" }]);
  });

  // The fixture manifest allows 4 media; the rules a single medium can break are in "the fit of one medium".
  it("a fifth medium over mediaMaxCount is refused at create with the rule named", async () => {
    const five = await Promise.all([1, 2, 3, 4, 5].map(() => plantMedia(ws, "ready")));
    const answer = await call(user("editor"), "POST", base(ws), attach(...five));
    expect(await refusedDetails(answer)).toEqual([
      422,
      { reason: "media_unavailable", rule: "too_many", channel_id: c1, limit: 4 },
    ]);
  });
});

const fitOf = (workspace: string, id: string, query = "") =>
  call(user("editor"), "GET", `/api/v1/workspaces/${workspace}/media/${id}/fit${query}`);
const fitRows = async (answer: Response) =>
  ((await answer.json()) as { data: { channel_id: string; ok: boolean; reason?: string }[] }).data;

// The fixture manifest allows 5 MiB and 25 MP for an image; the channel takes a video within 10 MB and one minute. A
// medium ready and valid at upload but outside a channel's rule is refused at save, not at publish, and the fit route
// gives the same verdict before it is attached.
describe("the fit of one medium matches the verdict of a save", () => {
  const video = (bytes: number, durationMs: number) =>
    plantMedia(ws, "ready", { width: 1280, height: 720, bytes, video: { durationMs } });
  it.each([
    ["an image over imageMaxBytes", () => plantMedia(ws, "ready", { bytes: 5_242_881 }), "too_large"],
    [
      "an image of a type no channel takes",
      () => plantMedia(ws, "ready", { mime: "image/tiff" }),
      "unsupported_type",
    ],
    [
      "an image over imageMaxPixels",
      () => plantMedia(ws, "ready", { width: 5001, height: 5000 }),
      "pixel_limit",
    ],
    ["a video whose copy is over videoMaxBytes", () => video(10_000_001, 12_000), "too_large"],
    ["a video over videoMaxDurationMs", () => video(2_000_000, 60_001), "too_long"],
    ["a video whose copy fits, though its original does not", () => video(2_000_000, 12_000), undefined],
  ])("%s", async (_name, plant, rule) => {
    const id = await plant();
    const saved = await call(user("editor"), "POST", base(ws), attach(id));
    const fit = (await fitRows(await fitOf(ws, id))).find((row) => row.channel_id === c1);
    if (rule) {
      expect(await refusedDetails(saved)).toEqual([422, { reason: "media_unavailable", rule }]);
      expect(fit).toEqual({ channel_id: c1, ok: false, reason: rule });
    } else {
      expect(saved.status).toBe(201);
      expect(fit).toEqual({ channel_id: c1, ok: true });
    }
  });
});

describe("the fit of one medium on each connected channel", () => {
  let fitWs: string;
  const channels: Record<string, string> = {};
  beforeAll(async () => {
    fitWs = await seedWorkspace(fx, await seedOrganization(fx, user("editor").id));
    await addWorkspaceMember(fx, fitWs, user("editor").id, "owner");
    channels.ok = await seedChannel(fx, fitWs, "connected", "fit-ok", "fixture_oauth");
    channels.bare = await seedChannel(fx, fitWs, "connected", "fit-bare", "fixture_bare");
    channels.gone = await seedChannel(fx, fitWs, "connected", "fit-gone", "fixture_gone");
    await seedChannel(fx, fitWs, "disconnected", "fit-off", "fixture_oauth");
  });

  it("answers each connected channel only, with the reason a save gives where the medium cannot go", async () => {
    const answer = await fitOf(fitWs, await plantMedia(fitWs, "ready"));
    expect(answer.status).toBe(200);
    const expected = [
      { channel_id: channels.ok, ok: true },
      { channel_id: channels.bare, ok: false, reason: "capability_missing" },
      { channel_id: channels.gone, ok: false, reason: "provider_unavailable" },
    ].sort((a, b) => String(a.channel_id).localeCompare(String(b.channel_id)));
    expect(await fitRows(answer)).toEqual(expected);
  });

  it("pages the channels by id", async () => {
    const id = await plantMedia(fitWs, "ready");
    const first = (await (await fitOf(fitWs, id, "?limit=2")).json()) as {
      data: { channel_id: string }[];
      meta: { next_cursor: string };
    };
    expect(first.data).toHaveLength(2);
    const rest = await fitRows(await fitOf(fitWs, id, `?limit=2&cursor=${first.meta.next_cursor}`));
    expect(rest).toHaveLength(1);
    expect(first.data.map((row) => row.channel_id)).not.toContain(rest[0]?.channel_id);
  });
});

// A video goes to the provider as its stripped copy, so the copy's size is the one the rule reads.
describe("a draft the server refuses", () => {
  it.each(REFUSAL_ROWS)("%s", async (_what, body, status, reason, code) => {
    const answer = await call(user("editor"), "POST", base(ws), body());
    const text = await answer.text();
    expect(answer.status).toBe(status);
    const error = (
      JSON.parse(text) as { error: { code: string; details?: { reason?: string; issues?: unknown[] } } }
    ).error;
    expect(error.code).toBe(code);
    if (reason) expect(error.details?.reason).toBe(reason);
    expect(text).not.toContain(OVER);
  });

  it("an undeclared key and a wrong-typed value are listed as issues without the value", async () => {
    const answer = await call(
      user("editor"),
      "POST",
      base(ws),
      draftBody(variant(c1, { settings: { nope: 1, max_length: OVER } })),
    );
    const issues = (await errorOf(answer)).details?.issues;
    expect(issues).toEqual([
      { variant: 0, key: "nope", reason: "undeclared" },
      { variant: 0, key: "max_length", reason: "type" },
    ]);
  });

  it("a value outside the allowed list is refused at save, with the allowed values and without the value", async () => {
    const answer = await call(
      user("editor"),
      "POST",
      base(ws),
      draftBody(variant(c1, { settings: { tag: "outside-the-list" } })),
    );
    const text = await answer.text();
    expect(answer.status).toBe(422);
    expect(JSON.parse(text).error.details).toMatchObject({
      reason: "settings_type",
      issues: [{ variant: 0, key: "tag", reason: "type", allowed: ["x", "y"] }],
    });
    expect(text).not.toContain("outside-the-list");
  });

  it("lists at most 20 issues and says when it cut the list", async () => {
    const settings = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`nope${i}`, 1]));
    const answer = await call(user("editor"), "POST", base(ws), draftBody(variant(c1, { settings })));
    const details = (await errorOf(answer)).details as { issues?: unknown[]; truncated?: boolean };
    expect(details.issues).toHaveLength(20);
    expect(details.truncated).toBe(true);
  });

  it("a body that is not JSON answers 415", async () => {
    const answer = await call(user("editor"), "POST", base(ws), draftBody(variant(c1)), {
      "content-type": "text/plain",
    });
    expect(answer.status).toBe(415);
  });
});

// The exact byte limits, as PostgreSQL measures the stored jsonb text: the limit is accepted and core's count equals the
// database's, one byte more is refused with an answer (never a 500).
const sized = (target: number, make: (pads: string[]) => unknown, slots = 1): unknown => {
  const base = jsonbBytes(make(Array(slots).fill(""))) as number;
  const each = Math.floor((target - base) / slots);
  const extra = (target - base) % slots;
  return make(Array.from({ length: slots }, (_, i) => "a".repeat(each + (i < extra ? 1 : 0))));
};
const snapshotBytes = (variants: ReturnType<typeof variant>[]) =>
  jsonbBytes(
    {
      version: 1,
      draft: { variants },
      resolved: {
        variants: variants.map((v) => ({
          channel_id: v.channel_id,
          locale: v.locale,
          settings: { ...DEFAULTS, ...v.settings },
        })),
        media: {},
        manifestDigest: { [variants[0]?.channel_id as string]: DIGEST },
      },
    },
    Number.POSITIVE_INFINITY,
  ) as number;
const manyVariants = (target: number) => {
  const slots = 11;
  const build = (pads: string[]) => pads.map((pad, i) => variant(c1, { locale: `en-x-l${i}`, text: pad }));
  const base = snapshotBytes(build(Array(slots).fill("")));
  const each = Math.floor((target - base) / slots);
  const extra = (target - base) % slots;
  return build(Array.from({ length: slots }, (_, i) => "a".repeat(each + (i < extra ? 1 : 0))));
};

interface Limit {
  name: string;
  limit: number;
  /** The answer one byte over: a bound the document itself checks is a 400, the snapshot is the server's 422. */
  over: { status: number; code: string; reason?: string };
  build: (bytes: number) => { variants: object[]; value: unknown };
  column: string;
}
const LIMITS: Limit[] = [
  {
    name: "parts",
    limit: 262144,
    over: { status: 400, code: "validation_failed" },
    build: (bytes) => {
      const parts = sized(bytes, (pads) => pads.map((text) => ({ kind: "thread_reply", text })), 3);
      return { variants: [variant(c1, { parts })], value: parts };
    },
    column: "SELECT octet_length(parts::text) AS n FROM app.post_variants WHERE post_id = $1",
  },
  {
    name: "settings",
    limit: 65536,
    over: { status: 400, code: "validation_failed" },
    build: (bytes) => {
      const settings = sized(bytes, ([pad]) => ({ note: pad })) as Record<string, unknown>;
      return { variants: [variant(c1, { settings })], value: settings };
    },
    column: "SELECT octet_length(settings::text) AS n FROM app.post_variants WHERE post_id = $1",
  },
  {
    name: "crop",
    limit: 1024,
    over: { status: 400, code: "validation_failed" },
    build: (bytes) => {
      const crop = sized(bytes, ([pad]) => ({ k: pad }));
      return {
        variants: [variant(c1, { media: [{ media_id: media.ready, alt_text: null, crop }] })],
        value: crop,
      };
    },
    column:
      "SELECT octet_length(m.crop::text) AS n FROM app.post_media m JOIN app.post_variants v ON v.id = m.variant_id WHERE v.post_id = $1",
  },
  {
    name: "snapshot",
    limit: 1048576,
    over: { status: 422, code: "unprocessable_content", reason: "snapshot_too_large" },
    build: (bytes) => {
      const variants = manyVariants(bytes);
      return { variants, value: { version: 1, snapshot: variants } };
    },
    column: "SELECT octet_length(snapshot::text) AS n FROM app.post_versions WHERE post_id = $1",
  },
];

describe("exact limits", () => {
  it.each(LIMITS)(
    "$name: the limit is stored and counted the same, one byte over is refused",
    async (row) => {
      const at = row.build(row.limit);
      const accepted = await call(user("editor"), "POST", base(ws), { draft: { variants: at.variants } });
      expect(accepted.status).toBe(201);
      const post = (await dataOf(accepted)).id as string;
      const stored = await fx.admin(
        async (client) => (await client.query(row.column, [post])).rows[0].n as number,
      );
      expect(stored).toBe(row.limit);
      if (row.name !== "snapshot") expect(jsonbBytes(at.value)).toBe(stored);
      const over = row.build(row.limit + 1);
      const refused = await call(user("editor"), "POST", base(ws), { draft: { variants: over.variants } });
      const error = await errorOf(refused);
      expect([refused.status, error.code]).toEqual([row.over.status, row.over.code]);
      if (row.over.reason) expect(error.details).toMatchObject({ reason: row.over.reason });
    },
  );
});

describe("what a create stores", () => {
  it("the snapshot holds the resolved block and its hash is the hash of that snapshot", async () => {
    const answer = await call(
      user("editor"),
      "POST",
      base(ws),
      draftBody(
        variant(c1, {
          settings: { max_length: 100 },
          media: [{ media_id: media.ready, alt_text: "alt", crop: null }],
        }),
      ),
    );
    const post = (await dataOf(answer)).id as string;
    const row = await fx.admin(
      async (client) =>
        (
          await client.query("SELECT snapshot, snapshot_hash FROM app.post_versions WHERE post_id = $1", [
            post,
          ])
        ).rows[0],
    );
    const resolved = row.snapshot.resolved;
    expect(resolved.variants).toEqual([
      { channel_id: c1, locale: null, settings: { ...DEFAULTS, max_length: 100 } },
    ]);
    expect(resolved.media).toEqual({ [media.ready]: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(resolved.manifestDigest).toEqual({ [c1]: DIGEST });
    expect(row.snapshot_hash.toString("hex")).toBe(snapshotHash(row.snapshot).toString("hex"));
  });
});

describe("the versions of a post", () => {
  it("lists newest first without the snapshot, and pages by cursor", async () => {
    const { post, version } = await plant();
    const url = `${base(ws)}/${post}`;
    const second = (
      await dataOf(
        await call(user("editor"), "PATCH", url, draftBody(variant(c1, { text: "2" })), match(version)),
      )
    ).version_id as string;
    const third = (
      await dataOf(
        await call(user("editor"), "PATCH", url, draftBody(variant(c1, { text: "3" })), match(second)),
      )
    ).version_id as string;
    const page = await call(user("viewer"), "GET", `${url}/versions?limit=2`);
    const body = (await page.json()) as {
      data: Record<string, unknown>[];
      meta: { next_cursor: string | null };
    };
    expect(body.data.map((v) => v.id)).toEqual([third, second]);
    expect(Object.keys(body.data[0] ?? {}).sort()).toEqual([
      "created_at",
      "created_by",
      "id",
      "kind",
      "version_no",
    ]);
    const rest = await call(user("viewer"), "GET", `${url}/versions?limit=2&cursor=${body.meta.next_cursor}`);
    expect(((await rest.json()) as { data: { id: string }[] }).data.map((v) => v.id)).toEqual([version]);
  });
});

describe("the autosave limit", () => {
  const drain = (who: User, times: number) =>
    fx.admin(async (client) => {
      const key = fx.auth.bucketKey("post_autosave", who.id);
      for (let i = 0; i < times; i++)
        await client.query("SELECT app.bucket_take($1, 'post_autosave')", [key]);
    });
  // The bucket refills two tokens a second, so it is set to zero right before the call that must be refused.
  const empty = (who: User) =>
    fx.admin((client) =>
      client.query(
        "UPDATE app.rate_buckets SET tokens = 0, refilled_at = clock_timestamp() + interval '1 hour' WHERE scope = 'post_autosave' AND key = $1",
        [fx.auth.bucketKey("post_autosave", who.id)],
      ),
    );
  const forget = () =>
    fx.admin((client) => client.query("DELETE FROM app.rate_buckets WHERE scope = 'post_autosave'"));
  const autosave = (who: User, url: string, text: string, version: string) =>
    call(who, "PATCH", url, draftBody(variant(c1, { text })), match(version));

  it("the 120th autosave of a user in 60 s passes and one past the limit answers 429 with Retry-After and writes nothing; save and another user go on", async () => {
    try {
      const { post, version } = await plant();
      const url = `${base(ws)}/${post}`;
      await forget();
      await drain(user("editor"), 119);
      const last = await autosave(user("editor"), url, "a", version);
      expect(last.status).toBe(200);
      const current = (await dataOf(last)).version_id as string;
      await empty(user("editor"));
      const refused = await autosave(user("editor"), url, "b", current);
      expect(refused.status).toBe(429);
      expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0);
      expect(await versionsOf(post)).toHaveLength(2);
      const saved = await call(
        user("editor"),
        "POST",
        `${url}/save`,
        draftBody(variant(c1, { text: "c" })),
        match(current),
      );
      expect(saved.status).toBe(200);
      const other = await autosave(user("admin"), url, "d", (await dataOf(saved)).version_id as string);
      expect(other.status).toBe(200);
    } finally {
      await forget();
    }
  });
});

const WEB_READS = {
  post: "id status current_version_id first_confirmed variants targets labels campaign approval_covers",
  variant: "id channel_id locale post_type text parts settings media",
  medium: "position media_id alt_text crop",
  target:
    "variant_id channel_id locale schedule_state presence published_at due_at due_tz settings local_due due_disambiguation hold_reason operation actions confirms confirming",
};
const missingFrom = (found: object | undefined, keys: string) =>
  keys.split(" ").filter((key) => !Object.hasOwn(found ?? {}, key));

describe("what the web reads from the post detail", () => {
  it("answers every field the composer and the post page read, on the post and on each variant, medium and target", async () => {
    const made = await call(user("editor"), "POST", base(ws), attach(media.ready));
    const answer = await call(user("viewer"), "GET", `${base(ws)}/${(await dataOf(made)).id}`);
    const detail = await dataOf(answer);
    const [variant0] = detail.variants as { media: object[] }[];
    const [target0] = detail.targets as object[];
    expect([
      answer.headers.get("etag"),
      missingFrom(detail, WEB_READS.post),
      missingFrom(variant0, WEB_READS.variant),
      missingFrom(variant0?.media[0], WEB_READS.medium),
      missingFrom(target0, WEB_READS.target),
    ]).toEqual([`"${detail.current_version_id}"`, [], [], [], []]);
  });
});
