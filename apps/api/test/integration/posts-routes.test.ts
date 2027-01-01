import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jsonbBytes } from "@shoutory/core/content";
import { snapshotHash } from "@shoutory/core/content/snapshot";
import { SealedSecret } from "@shoutory/core/crypto";
import { withScope } from "@shoutory/db/context/scope";
import { manifestSchema } from "@shoutory/provider-sdk/manifest";
import { snapshotOf } from "@shoutory/provider-sdk/snapshot";
import { fixtureOAuthManifest } from "@shoutory/testkit/fixture-oauth/manifest";
import { createFixtureAdapter } from "@shoutory/testkit/fixture-provider/adapter";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readWorkspaceContext } from "../../src/context/workspace-context.js";
import { collectMedia } from "../../src/jobs/media/gc.js";
import { createLogger } from "../../src/logging/logger.js";
import { createFsDriver } from "../../src/storage/fs-driver.js";
import { leaks } from "../support/canary.js";
import {
  addWorkspaceMember,
  seedChannel,
  seedLimits,
  seedOrganization,
  seedWorkspace,
  signedUser,
} from "../support/tenancy.js";
import { versionRead } from "../support/version-read.js";
import { type Fixture, PEPPER, startFixture } from "./auth/harness.js";

type User = { id: string; cookie: string };
const DEFAULTS = { max_length: 280, sensitive: false, tag: "x", note: "" };
// The channel takes video too, within 10 MB, one minute and 2 MP (the image limits are the fixture's own).
const manifest = manifestSchema.parse({
  ...fixtureOAuthManifest,
  capabilities: [...fixtureOAuthManifest.capabilities, "video", "link_card"],
  limits: {
    ...fixtureOAuthManifest.limits,
    videoMaxBytes: { ...fixtureOAuthManifest.limits.imageMaxBytes, value: 10_000_000 },
    videoMaxDurationMs: { ...fixtureOAuthManifest.limits.imageMaxBytes, value: 60_000 },
    videoMaxPixels: { ...fixtureOAuthManifest.limits.imageMaxBytes, value: 2_000_000 },
  },
  providerDefault: DEFAULTS,
  settingsAllowed: { tag: ["x", "y"] },
});
const DIGEST = snapshotOf(manifest, new Date(0)).settingsDigest;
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
// The same network run on a server of the channel's own, which states its limits.
const { egressHosts: _, ...hosted } = manifest;
const onInstance = { ...hosted, id: "fixture_instance", egressHostSource: "channel" as const };
// A network that holds a text setting to four units.
const noted: typeof manifest = { ...manifest, id: "fixture_noted", settingsText: { note: { max: 4 } } };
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
        fixture_instance: {
          adapter: createFixtureAdapter({ baseUrl: "http://127.0.0.1:1", clientId: "c" }),
          manifest: onInstance,
        },
        fixture_noted: {
          adapter: createFixtureAdapter({ baseUrl: "http://127.0.0.1:1", clientId: "c" }),
          manifest: noted,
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
  it("of one autosave: both are answered 200, one new version", async () => {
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
    expect(answers.map((answer) => answer.status)).toEqual([200, 200]);
    expect(new Set(await Promise.all(answers.map(async (one) => (await dataOf(one)).version_id))).size).toBe(
      1,
    );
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
      { reason: "media_unavailable", media_id: gone, channel_id: c1 },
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
      { reason: "media_unavailable", media_id: gone, channel_id: c1 },
    ]);
    expect(await versionsOf(id as string)).toHaveLength(2);
  });
});

const restore = (url: string, of: string, head: string) =>
  call(user("editor"), "POST", `${url}/versions/${of}/restore`, undefined, match(head));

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
    const restored = await restore(url, version, head);
    const made = (await dataOf(restored.clone())).version_id as string;
    expect(restored.status).toBe(201);
    expect(restored.headers.get("etag")).toBe(`"${made}"`);
    const after = await versionsOf(post);
    expect(after.slice(0, 2)).toEqual(before);
    expect(after).toHaveLength(3);
    const resent = await restore(url, version, head);
    expect([resent.status, (await dataOf(resent)).version_id]).toEqual([201, made]);
    expect(await versionsOf(post)).toHaveLength(3);
    const stale = await restore(url, head, head);
    expect([stale.status, (await errorOf(stale)).code]).toEqual([412, "precondition_failed"]);
    const foreign = await plant();
    const wrong = await restore(url, foreign.version, made);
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

// A refused file is named with the channel it was refused on.
const unavailable = (media_id: string) => ({ reason: "media_unavailable", media_id, channel_id: c1 });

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
describe("a file taken from the library into a post", () => {
  it(`"use in a post" attaches the workspace's own file and never another workspace's media id`, async () => {
    const who = user("editor");
    const own = await plantMedia(ws, "ready");
    const made = await call(who, "POST", base(ws), attach(own));
    expect(made.status).toBe(201);
    const post = (await dataOf(made)).id;
    const stored = await fx.admin((client) =>
      client.query(
        "SELECT snapshot -> 'draft' -> 'variants' -> 0 -> 'media' AS media FROM app.post_versions WHERE post_id = $1",
        [post],
      ),
    );
    expect(stored.rows[0]?.media).toEqual([{ media_id: own, alt_text: null, crop: null }]);
    const answer = await call(who, "POST", base(ws), attach(media.foreign));
    expect(await refusedDetails(answer)).toEqual([422, unavailable(media.foreign)]);
  });
});

describe("only ready media is attached, and only media the channel's rule takes", () => {
  it.each(STATES)("a medium that is %s is refused at create", async (_name, plant) => {
    const id = await plant();
    const answer = await call(user("editor"), "POST", base(ws), attach(id));
    expect(await refusedDetails(answer)).toEqual([422, unavailable(id)]);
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
    const moving = await plantMedia(ws, "processing");
    const answer = await call(who, "PATCH", `${base(ws)}/${id}`, attach(moving), match(first as string));
    expect(await refusedDetails(answer)).toEqual([422, unavailable(moving)]);
  });

  it.each([
    [
      "a shape the channel refuses",
      () => plantMedia(ws, "ready", { mime: "image/tiff" }),
      attach,
      "unsupported_type",
    ],
    [
      "a card picture over the card's size",
      () => plantMedia(ws, "ready", { mime: "image/gif", bytes: 1_000_001 }),
      (id: string) => carded(cardOf(id)),
      "too_large",
    ],
    ["a deleted file", () => plantMedia(ws, "deleted"), attach, undefined],
  ])("an autosave refusing %s names the file and the channel", async (_name, plant, body, rule) => {
    const who = user("editor");
    const { id, version_id: first } = await dataOf(await call(who, "POST", base(ws), draftBody(variant(c1))));
    const file = await plant();
    const answer = await call(who, "PATCH", `${base(ws)}/${id}`, body(file), match(first as string));
    expect(await refusedDetails(answer)).toEqual([422, { ...unavailable(file), ...(rule ? { rule } : {}) }]);
  });

  // The fixture manifest allows 4 media; the rules a single medium can break are in "the fit of one medium".
  it("a fifth medium over mediaMaxCount is refused at create with the rule named", async () => {
    const five = await Promise.all([1, 2, 3, 4, 5].map(() => plantMedia(ws, "ready")));
    const answer = await call(user("editor"), "POST", base(ws), attach(...five));
    expect(await refusedDetails(answer)).toEqual([
      422,
      { ...unavailable(five[0] as string), rule: "too_many", limit: 4 },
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
const video = (bytes: number, durationMs: number) =>
  plantMedia(ws, "ready", { width: 1280, height: 720, bytes, video: { durationMs } });
describe("the fit of one medium matches the verdict of a save", () => {
  it.each([
    [
      "a moving image over imageMaxBytes",
      () => plantMedia(ws, "ready", { mime: "image/gif", bytes: 5_242_881 }),
      "too_large",
    ],
    [
      "a still one, which goes as a smaller copy",
      () => plantMedia(ws, "ready", { bytes: 5_242_881 }),
      undefined,
      { ok: true, fitted: true },
    ],
    [
      "an image of a type no channel takes",
      () => plantMedia(ws, "ready", { mime: "image/tiff" }),
      "unsupported_type",
    ],
    [
      "a moving image over imageMaxPixels",
      () => plantMedia(ws, "ready", { mime: "image/gif", width: 5001, height: 5000 }),
      "pixel_limit",
    ],
    [
      "a still one over it",
      () => plantMedia(ws, "ready", { width: 5001, height: 5000 }),
      undefined,
      { ok: true, fitted: true },
    ],
    ["a video whose copy is over videoMaxBytes", () => video(10_000_001, 12_000), "too_large"],
    ["a video over videoMaxDurationMs", () => video(2_000_000, 60_001), "too_long"],
    [
      "a video whose copy fits, though its original does not",
      () => video(2_000_000, 12_000),
      undefined,
      { ok: true },
    ],
  ])("%s", async (_name, plant, rule, goes?: object) => {
    const id = await plant();
    const saved = await call(user("editor"), "POST", base(ws), attach(id));
    const fit = (await fitRows(await fitOf(ws, id))).find((row) => row.channel_id === c1);
    if (rule) {
      expect(await refusedDetails(saved)).toEqual([422, { ...unavailable(id), rule }]);
      expect(fit).toEqual({ channel_id: c1, ok: false, reason: rule });
    } else {
      expect(saved.status).toBe(201);
      expect(fit).toEqual({ channel_id: c1, ...goes });
    }
  });

  it("says a picture over the size goes as a smaller copy, and nothing of one that fits", async () => {
    const large = await plantMedia(ws, "ready", { bytes: 5_242_881 });
    const at = async (id: string) =>
      (await fitRows(await fitOf(ws, id))).find((row) => row.channel_id === c1);
    expect(await at(large)).toEqual({ channel_id: c1, ok: true, fitted: true });
    expect(await at(media.ready)).toEqual({ channel_id: c1, ok: true });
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

  it("a picture over the channel's size is recorded with the copy it goes as, and only that one", async () => {
    const large = await plantMedia(ws, "ready", { bytes: 5_242_881 });
    const answer = await call(user("editor"), "POST", base(ws), attach(media.ready, large));
    const stored = await fx.admin(
      async (client) =>
        await client.query("SELECT snapshot FROM app.post_versions WHERE post_id = $1", [
          (await dataOf(answer)).id,
        ]),
    );
    expect(stored.rows[0].snapshot.resolved.variants[0].fit).toEqual({ [large]: "fit-5242880-400" });
  });
});

// The copy a save of this picture names, in the state the pipeline left it.
const plantCopyRow = (media: string, state: "pending" | "failed") =>
  fx.admin((client) =>
    client.query(
      `INSERT INTO app.media_derivatives (workspace_id, media_id, profile, object_key, state, error)
       VALUES ($1::uuid, $2::uuid, 'fit-5242880-400', 'ws/' || $1::text || '/' || $2::text || '/1/fit-5242880-400', $3::text,
         CASE WHEN $3::text = 'failed' THEN 'too_large' END)
       ON CONFLICT (workspace_id, media_id, profile) DO UPDATE SET state = excluded.state, error = excluded.error`,
      [ws, media, state],
    ),
  );
const withCopy = async (state: "pending" | "failed") => {
  const large = await plantMedia(ws, "ready", { bytes: 5_242_881 });
  const made = await dataOf(await call(user("editor"), "POST", base(ws), attach(large)));
  await plantCopyRow(large, state);
  return `${base(ws)}/${made.id}`;
};
const send = async (url: string, action: "schedule" | "publish") =>
  call(
    user("owner"),
    "POST",
    `${url}/${action}`,
    action === "schedule" ? { local_due: "2031-06-01T09:00" } : {},
    { "idempotency-key": randomUUID(), ...(await versionRead(fx, `${url}/${action}`)) },
  );

describe("a post whose smaller copy could not be made", () => {
  it.each(["schedule", "publish"] as const)(
    "refuses %s with the reason the copy failed for",
    async (action) => {
      const answer = await send(await withCopy("failed"), action);
      expect(await refusedDetails(answer)).toMatchObject([
        422,
        { reason: "media_unavailable", rule: "too_large" },
      ]);
    },
  );

  it("is scheduled while the copy is still being made", async () => {
    expect((await send(await withCopy("pending"), "schedule")).status).toBeLessThan(300);
  });
});

describe("a copy that failed is said before the time", () => {
  const failCopies = () =>
    fx.admin((client) =>
      client.query(
        `UPDATE app.media_derivatives SET state = 'failed', error = 'too_large'
         WHERE workspace_id = $1 AND profile = 'fit-5242880-400'`,
        [ws],
      ),
    );

  it("names the file and the channel it cannot go to", async () => {
    const url = await withCopy("failed");
    const details = (await (await send(url, "schedule")).json()) as { error: { details: object } };
    expect(details.error.details).toMatchObject({ channel_id: c1, media_id: expect.any(String) });
  });

  it("is judged invalid by validate, for that file and channel only", async () => {
    const large = await plantMedia(ws, "ready", { bytes: 5_242_881 });
    await withCopy("pending");
    await plantCopyRow(large, "failed");
    const judge = async (id: string) =>
      (await dataOf(await call(user("editor"), "POST", `${base(ws)}/validate`, attach(id)))).channels;
    expect(await judge(large)).toMatchObject([
      { channel_id: c1, valid: false, issues: [{ code: "media_unavailable", media_id: large }] },
    ]);
    expect(await judge(media.ready)).toMatchObject([{ channel_id: c1, valid: true, issues: [] }]);
  });

  it("is marked on the channel of a post already scheduled, and on no draft", async () => {
    const marked = async (url: string) =>
      (
        (await dataOf(await call(user("owner"), "GET", url))) as unknown as {
          targets: { copy_failed?: boolean }[];
        }
      ).targets.map((target) => target.copy_failed ?? false);
    const scheduled = await withCopy("pending");
    await send(scheduled, "schedule");
    expect(await marked(scheduled)).toEqual([false]);
    await failCopies();
    expect(await marked(scheduled)).toEqual([true]);
    expect(await marked(await withCopy("failed"))).toEqual([false]);
  });
});

const cardOf = (mediaId: string, change: object = {}) => ({
  uri: "https://a.example/x",
  title: "A title",
  description: "About it",
  image: { media_id: mediaId, sha256: createHash("sha256").update(mediaId).digest("hex") },
  ...change,
});
const carded = (card?: object) => draftBody(variant(c1, card ? { card } : {}));
const storedCard = async (post: string) =>
  (
    await fx.admin((client) =>
      client.query(
        `SELECT v.card, m.role, m.media_id, m.position::int AS position FROM app.post_variants v
           LEFT JOIN app.post_media m ON m.variant_id = v.id WHERE v.post_id = $1`,
        [post],
      ),
    )
  ).rows;

describe("a post with a link card", () => {
  it("is stored with the card and holds its picture as the card's, not as a file of the post", async () => {
    const image = await plantMedia(ws, "ready");
    const answer = await call(user("editor"), "POST", base(ws), carded(cardOf(image)));
    expect(answer.status).toBe(201);
    expect(await storedCard((await dataOf(answer)).id as string)).toEqual([
      { card: cardOf(image), role: "card", media_id: image, position: 0 },
    ]);
  });

  it("is read back with its card and without the picture among the files", async () => {
    const card = cardOf(await plantMedia(ws, "ready"));
    const id = (await dataOf(await call(user("editor"), "POST", base(ws), carded(card)))).id as string;
    const read = await dataOf(await call(user("editor"), "GET", `${base(ws)}/${id}`));
    expect(read.variants).toMatchObject([{ card, media: [] }]);
  });

  it.each([
    ["a digest that is not the file's", () => plantMedia(ws, "ready"), { sha256: "cd".repeat(32) }],
    ["another workspace's file", () => plantMedia(other, "ready"), {}],
    ["a file still processing", () => plantMedia(ws, "processing"), {}],
  ])("is refused for %s", async (_name, plant, change) => {
    const id = await plant();
    const card = cardOf(id);
    const answer = await call(
      user("editor"),
      "POST",
      base(ws),
      carded({ ...card, image: { ...card.image, ...change } }),
    );
    expect(await refusedDetails(answer)).toEqual([422, unavailable(id)]);
  });
});

describe("the picture of a link card, judged alike by a save and validate", () => {
  it("sends a picture over the size a card takes as a smaller copy", async () => {
    const image = await plantMedia(ws, "ready", { bytes: 1_000_001 });
    const answer = await call(user("editor"), "POST", base(ws), carded(cardOf(image)));
    expect(answer.status).toBe(201);
    const post = (await dataOf(answer)).id;
    const { rows } = await fx.admin((client) =>
      client.query(
        "SELECT snapshot -> 'resolved' -> 'variants' -> 0 -> 'fit' AS fit FROM app.post_versions WHERE post_id = $1",
        [post],
      ),
    );
    expect(rows[0]?.fit).toEqual({ [image]: "fit-1000000-400" });
  });

  it("is refused with a moving picture over the size a card takes", async () => {
    const image = await plantMedia(ws, "ready", { mime: "image/gif", bytes: 1_000_001 });
    const answer = await call(user("editor"), "POST", base(ws), carded(cardOf(image)));
    expect(await refusedDetails(answer)).toEqual([422, { ...unavailable(image), rule: "too_large" }]);
  });

  it.each([
    ["a digest that is not the file's", () => plantMedia(ws, "ready"), { sha256: "cd".repeat(32) }],
    ["a file still processing", () => plantMedia(ws, "processing"), {}],
    [
      "a moving picture over the size",
      () => plantMedia(ws, "ready", { mime: "image/gif", bytes: 1_000_001 }),
      {},
    ],
  ])("is judged invalid by validate for %s", async (_name, plant, change) => {
    const id = await plant();
    const card = { ...cardOf(id), image: { ...cardOf(id).image, ...change } };
    const answer = await call(user("editor"), "POST", `${base(ws)}/validate`, carded(card));
    expect((await dataOf(answer)).channels).toMatchObject([
      { valid: false, issues: [{ code: "media_unavailable", media_id: id }] },
    ]);
  });
});

describe("a change of a card after scheduling", () => {
  // A change of the card is a change of what was scheduled; saving the same thing again is none.
  it.each([
    ["the same card", true, {}, false],
    ["another title", true, { title: "Another" }, true],
    ["a post from before cards, saved as it was", false, {}, false],
  ])("after scheduling, %s", async (_name, hasCard, change, pending) => {
    const image = await plantMedia(ws, "ready");
    const made = await dataOf(
      await call(user("editor"), "POST", base(ws), carded(hasCard ? cardOf(image) : undefined)),
    );
    const url = `${base(ws)}/${made.id}`;
    const scheduled = await dataOf(
      await call(
        user("owner"),
        "POST",
        `${url}/schedule`,
        { local_due: "2031-06-01T09:00" },
        { "idempotency-key": randomUUID(), ...(await versionRead(fx, `${url}/schedule`)) },
      ),
    );
    const version = (scheduled.version_id ?? made.version_id) as string;
    const next = carded(hasCard ? cardOf(image, change) : undefined);
    const saved = await dataOf(await call(user("editor"), "PATCH", url, next, match(version)));
    expect((saved.pending_changes as string[]).length).toBe(pending ? 1 : 0);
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

describe("whose words the list's excerpt is", () => {
  it("is named for a person where the channels' texts differ, and for no one where they agree", async () => {
    const second = await seedChannel(fx, ws, "connected", "posts-excerpt", "fixture_oauth");
    const rows = async (...variants: object[]) => {
      const made = await dataOf(await call(user("editor"), "POST", base(ws), draftBody(...variants)));
      const listed = (await (await call(user("editor"), "GET", base(ws))).json()) as {
        data: { id: string; excerpt_channel_id: string | null }[];
      };
      return listed.data.find((row) => row.id === made.id)?.excerpt_channel_id;
    };
    expect(await rows(variant(c1, { text: "one" }), variant(second, { text: "two" }))).toBe(c1);
    expect(await rows(variant(c1, { text: "same" }), variant(second, { text: "same" }))).toBeNull();
  });
});

describe("a text setting at its length, counted in the network's own unit", () => {
  let noted: string;
  beforeAll(async () => {
    noted = await seedChannel(fx, ws, "connected", "posts-noted", "fixture_noted");
  });
  const asked = (note: string) => draftBody(variant(noted, { settings: { note } }));

  it("names the setting and both lengths in a verdict, an emoji counted as two units", async () => {
    const answer = await call(user("editor"), "POST", `${base(ws)}/validate`, asked("ab😀c"));
    const [channel] = (await dataOf(answer)).channels as { issues: object[] }[];
    expect(channel?.issues).toContainEqual(
      expect.objectContaining({ code: "too_long", field: "settings.note", limit: 4, actual: 5 }),
    );
  });

  it("saves a text at the limit and refuses one over it", async () => {
    expect((await call(user("editor"), "POST", base(ws), asked("ab😀"))).status).toBe(201);
    expect((await call(user("editor"), "POST", base(ws), asked("ab😀c"))).status).toBe(422);
  });
});

const long = (channel: string) => draftBody(variant(channel, { text: "x".repeat(11) }));
const verdictFor = async (who: User, workspace: string, channel: string) => {
  const answer = await call(who, "POST", `${base(workspace)}/validate`, long(channel));
  return (await dataOf(answer)).valid;
};
const listed = async (who: User, workspace: string, channel: string) => {
  const answer = await call(who, "GET", `/api/v1/workspaces/${workspace}/channels`);
  const rows = ((await answer.json()) as { data: { id: string; limits?: { text_length?: number } }[] }).data;
  return rows.find((row) => row.id === channel)?.limits?.text_length;
};
const inContext = async () => {
  const read = await withScope(
    fx.db.pool("app"),
    user("owner").id,
    { target: ws, write: false, permission: "posts.view" },
    (tx, scope) =>
      readWorkspaceContext(tx, scope, new Date(), new Set(["channels"]), {
        fixture_instance: { manifest: onInstance },
        fixture_oauth: { manifest },
      }),
  );
  if (!read.ok) throw new Error(`refused: ${read.denial}`);
  return new Map(read.value.channels?.map((one) => [one.id, one.limits.textLength]));
};

/** A ready WebP the pipeline saw move. */
async function plantMoving(): Promise<string> {
  const id = await plantMedia(ws, "ready", { mime: "image/webp" });
  await fx.admin(async (client) => {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query(`UPDATE app.media_assets SET codec_facts = '{"animated": true}' WHERE id = $1`, [id]);
    await client.query("COMMIT");
  });
  return id;
}

describe("a picture that moves", () => {
  it("is held to the limit of a moving file, a still one is not", async () => {
    const channel = await seedChannel(fx, ws, "connected", "limits-moving", "fixture_instance");
    await seedLimits(fx, ws, channel, { animatedMaxBytes: 500 });
    const still = await plantMedia(ws, "ready", { mime: "image/webp" });
    const moving = await plantMoving();
    const fitOn = async (id: string) =>
      (await fitRows(await fitOf(ws, id))).find((row) => row.channel_id === channel);
    expect(await fitOn(still)).toEqual({ channel_id: channel, ok: true });
    expect(await fitOn(moving)).toEqual({ channel_id: channel, ok: false, reason: "too_large" });
    const attached = variant(channel, { media: [{ media_id: moving, alt_text: null, crop: null }] });
    const verdict = await call(user("editor"), "POST", `${base(ws)}/validate`, draftBody(attached));
    expect((await dataOf(verdict)).valid).toBe(false);
    const saved = await call(user("editor"), "POST", base(ws), draftBody(attached));
    expect((await errorOf(saved)).details).toEqual({
      reason: "media_unavailable",
      rule: "too_large",
      channel_id: channel,
      media_id: moving,
    });
  });
});

const SETS: [string, string, () => Promise<string[]>, number][] = [
  ["two videos", "video", async () => [await plantClip(), await plantClip()], 1],
  [
    "a GIF beside a photo",
    "multi_image",
    async () => [await plantMedia(ws, "ready", { mime: "image/gif" }), await plantMedia(ws, "ready")],
    1,
  ],
  [
    "files too heavy together",
    "multi_image",
    async () => Promise.all([1, 2, 3].map(() => plantMedia(ws, "ready"))),
    2500,
  ],
];
const plantClip = () => plantMedia(ws, "ready", { video: { durationMs: 1000 } });

// Each file is within the channel's limits on its own, so a draft may hold them; together they may not go.
describe("a set of files a channel does not take together", () => {
  let channel: string;
  beforeAll(async () => {
    channel = await seedChannel(fx, ws, "connected", "limits-sets", "fixture_instance");
    const set = { videoMaxCount: 1, mediaMaxCountWithAnimation: 1, requestMaxBytes: 2500 };
    await seedLimits(fx, ws, channel, set);
  });

  it.each(SETS)("%s cannot be scheduled", async (_name, post_type, plant, limit) => {
    const attached = (await plant()).map((media_id) => ({ media_id, alt_text: null, crop: null }));
    const body = draftBody(variant(channel, { post_type, media: attached }));
    const made = await call(user("editor"), "POST", base(ws), body);
    expect(made.status).toBe(201);
    const scheduled = await send(`${base(ws)}/${(await dataOf(made)).id}`, "schedule");
    expect(await refusedDetails(scheduled)).toMatchObject([
      422,
      { reason: "variant_invalid", issues: [{ key: "media", channel_id: channel, limit }] },
    ]);
  });

  // A published post is changed by another path than a schedule, which holds the changed target to the same rules.
  it.each(SETS.slice(0, 1))("%s cannot be added to a published post", async (_n, post_type, plant, limit) => {
    const published = await publishedPost(channel);
    const attached = (await plant()).map((media_id) => ({ media_id, alt_text: null, crop: null }));
    const refused = await call(
      user("owner"),
      "POST",
      `${base(ws)}/${published.id}/edit`,
      draftBody(variant(channel, { post_type, media: attached })),
      { "idempotency-key": randomUUID(), ...match(published.version) },
    );
    expect(await refusedDetails(refused)).toMatchObject([
      422,
      { reason: "variant_invalid", issues: [{ key: "media", channel_id: channel, limit }] },
    ]);
  });
});

// A text post that has gone out: no worker runs here, so what the ledger records of it is planted.
async function publishedPost(channel: string) {
  const made = await dataOf(await call(user("editor"), "POST", base(ws), draftBody(variant(channel))));
  const post = { id: made.id as string, version: made.version_id as string };
  await fx.admin(async (client) => {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query(
      `UPDATE app.post_variants SET schedule_state = 'settled', frozen_version_id = $2, local_due = '2031-01-05 09:00',
         due_tz = 'UTC', due_at = now() - interval '10 minutes', external_id = 'remote-1', presence = 'present',
         published_at = now() - interval '5 minutes'
       WHERE post_id = $1`,
      [post.id, post.version],
    );
    await client.query("UPDATE app.posts SET status = 'published' WHERE id = $1", [post.id]);
    await client.query("COMMIT");
  });
  return post;
}

describe("the limits a channel's own server states", () => {
  let mine: string;
  let theirs: string;
  let stale: string;
  beforeAll(async () => {
    mine = await seedChannel(fx, ws, "connected", "limits-mine", "fixture_instance");
    theirs = await seedChannel(fx, other, "connected", "limits-theirs", "fixture_instance");
    stale = await seedChannel(fx, ws, "connected", "limits-stale", "fixture_oauth");
    await seedLimits(fx, ws, mine, { textLength: 10, imageMaxBytes: 500 });
    await seedLimits(fx, ws, stale, { textLength: 10, imageMaxBytes: 500 });
  });

  it("validate, schedule, the channel list and the workspace context hold one channel to them", async () => {
    const editor = user("editor");
    expect(await verdictFor(editor, ws, mine)).toBe(false);
    const made = await call(editor, "POST", base(ws), long(mine));
    const url = `${base(ws)}/${(await dataOf(made)).id}/schedule`;
    const due = { local_due: "2031-06-01T09:00" };
    const named = { "idempotency-key": `limits-${mine}`, ...(await versionRead(fx, url)) };
    const scheduled = await call(user("owner"), "POST", url, due, named);
    expect([scheduled.status, (await errorOf(scheduled)).details?.reason]).toEqual([422, "variant_invalid"]);
    expect(await listed(editor, ws, mine)).toBe(10);
    expect((await inContext()).get(mine)).toBe(10);
    const one = await call(editor, "GET", `/api/v1/workspaces/${ws}/channels/${mine}`);
    expect((await dataOf(one)).limits).toMatchObject({ text_length: 10 });
  });

  it("a save and the fit of one medium refuse a file over the server's size", async () => {
    const gif = await plantMedia(ws, "ready", { mime: "image/gif" });
    const attached = draftBody(variant(mine, { media: [{ media_id: gif, alt_text: null, crop: null }] }));
    const saved = await call(user("editor"), "POST", base(ws), attached);
    expect((await errorOf(saved)).details).toEqual({
      reason: "media_unavailable",
      rule: "too_large",
      channel_id: mine,
      media_id: gif,
    });
    const fit = (await fitRows(await fitOf(ws, gif))).find((row) => row.channel_id === mine);
    expect(fit).toEqual({ channel_id: mine, ok: false, reason: "too_large" });
  });

  it("another workspace's channel on the same network keeps its own limits", async () => {
    expect(await verdictFor(user("foreign"), other, theirs)).toBe(true);
    expect(await listed(user("foreign"), other, theirs)).toBe(manifest.limits.textLength?.value);
  });

  // A network whose limits its manifest states is held to the manifest, whatever an older check stored.
  it("a network with limits of its own is not held to what a check once stored", async () => {
    expect(await verdictFor(user("editor"), ws, stale)).toBe(true);
    expect((await inContext()).get(stale)).toBe(manifest.limits.textLength?.value);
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
