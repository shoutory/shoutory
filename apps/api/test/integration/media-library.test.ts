import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Scope } from "@shoutory/core/authz/scopes";
import { SealedSecret } from "@shoutory/core/crypto";
import type { StorageDriver } from "@shoutory/core/storage";
import { manifestSchema } from "@shoutory/provider-sdk/manifest";
import { fixtureOAuthManifest } from "@shoutory/testkit/fixture-oauth/manifest";
import { createFixtureAdapter } from "@shoutory/testkit/fixture-provider/adapter";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { collectMedia } from "../../src/jobs/media/gc.js";
import { createLogger } from "../../src/logging/logger.js";
import { createFsDriver } from "../../src/storage/fs-driver.js";
import { bearer, mintKey } from "../support/public-posts-world.js";
import {
  addWorkspaceMember,
  seedChannel,
  seedOrganization,
  seedWorkspace,
  signedUser,
} from "../support/tenancy.js";
import { versionRead } from "../support/version-read.js";
import { type Fixture, PEPPER, startFixture } from "./auth/harness.js";

type User = { id: string; cookie: string };
const SEATS = ["owner", "admin", "editor", "approver", "viewer"] as const;
let fx: Fixture;
let root: string;
let storage: StorageDriver;
let org: string;
let ws: string;
let other: string;
const users: Record<string, User> = {};
const user = (name: string): User => {
  const found = users[name];
  if (!found) throw new Error(`no user ${name}`);
  return found;
};

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "shoutory-media-library-"));
  storage = createFsDriver(root);
  fx = await startFixture({
    storage,
    mediaWorkspaceMaxBytes: 1_000_000,
    channels: {
      providers: {
        fixture_oauth: {
          adapter: createFixtureAdapter({ baseUrl: "http://127.0.0.1:1", clientId: "c" }),
          manifest: manifestSchema.parse({
            ...fixtureOAuthManifest,
            providerDefault: { max_length: 280, sensitive: false, tag: "x" },
          }),
        },
        fixture_gif_only: {
          adapter: createFixtureAdapter({ baseUrl: "http://127.0.0.1:1" }),
          manifest: manifestSchema.parse({
            ...fixtureOAuthManifest,
            id: "fixture_gif_only",
            animationTypes: ["image/gif"],
          }),
        },
      },
      fetch,
      pepper: new SealedSecret(PEPPER),
    },
  });
  const founder = await signedUser(fx, "library-org");
  org = await seedOrganization(fx, founder.id);
  ws = await seedWorkspace(fx, org);
  for (const name of [...SEATS, "outsider", "foreign"]) users[name] = await signedUser(fx, `library-${name}`);
  for (const seat of SEATS) await addWorkspaceMember(fx, ws, user(seat).id, seat);
  other = await seedWorkspace(fx, await seedOrganization(fx, user("foreign").id));
  await addWorkspaceMember(fx, other, user("foreign").id, "owner");
});
afterAll(async () => {
  await fx.close();
  await rm(root, { recursive: true, force: true });
});

const SAME_HASH = "ab".repeat(32);
const bytesOf = (text: string) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });

// A ready medium with its two derivatives in storage, and the original too, so a route that served the original
// instead of a derivative would be seen.
async function plantReady(
  workspace: string,
  mime = "image/png",
  sha: string = randomUUID(),
): Promise<string> {
  const id = randomUUID();
  const key = (profile: string) => `ws/${workspace}/${id}/1/${profile}`;
  await fx.admin(async (client) => {
    await client.query(
      `INSERT INTO app.media_assets (id, workspace_id, object_key, file_name, mime, byte_size, source, created_by, state,
         sha256, codec_facts)
       VALUES ($1, $2, $3, 'library.png', $4, 8, 'upload', $5, 'ready',
         CASE WHEN $6 ~ '^[0-9a-f]{64}$' THEN decode($6, 'hex') ELSE sha256(convert_to($6, 'UTF8')) END,
         '{"codec": "planted-codec"}')`,
      [id, workspace, key("original"), mime, user("editor").id, sha],
    );
    for (const profile of ["stripped", "thumb", "fit-9-9"])
      await client.query(
        `INSERT INTO app.media_derivatives (workspace_id, media_id, profile, object_key, state, sha256, byte_size)
         VALUES ($1, $2, $3, $4, 'ready', sha256(convert_to($4, 'UTF8')), 8)`,
        [workspace, id, profile, key(profile)],
      );
  });
  for (const profile of ["original", "stripped", "thumb", "fit-9-9"])
    await storage.put(key(profile), bytesOf(`${profile}-bytes`), 1024);
  return id;
}

const base = (workspace: string) => `/api/v1/workspaces/${workspace}/media`;
const send = (who: User | null, method: string, path: string, body?: unknown) =>
  fx.request(path, {
    method,
    headers: who ? { cookie: who.cookie } : {},
    ...(body === undefined ? {} : { body }),
  });
const idsOf = async (answer: Response) =>
  ((await answer.json()) as { data: { id: string }[] }).data.map((row) => row.id);

type Route = [name: string, method: string, path: (workspace: string, id: string) => string, body?: unknown];
const ROUTES: Route[] = [
  ["get", "GET", (w, id) => `${base(w)}/${id}`],
  ["thumb", "GET", (w, id) => `${base(w)}/${id}/derivatives/thumb`],
  ["stripped", "GET", (w, id) => `${base(w)}/${id}/derivatives/stripped`],
  ["fit-9-9", "GET", (w, id) => `${base(w)}/${id}/derivatives/fit-9-9`],
  ["patch", "PATCH", (w, id) => `${base(w)}/${id}`, { tags: ["floor"] }],
  ["delete", "DELETE", (w, id) => `${base(w)}/${id}`],
  ["patch-alt", "PATCH", (w, id) => `${base(w)}/${id}`, { alt_text: "A red door" }],
  ["fit", "GET", (w, id) => `${base(w)}/${id}/fit`],
  ["parts", "GET", (w, id) => `${base(w)}/${id}/parts`],
];

/** A text draft with no date, made by an editor through the API. */
async function undatedDraft(who: User, workspace: string): Promise<string> {
  const name = `favourite-draft-${randomUUID()}`;
  const channel = await seedChannel(fx, workspace, "connected", name, "fixture_oauth");
  const variant = { channel_id: channel, locale: null, post_type: "text", text: "hello" };
  const made = await send(who, "POST", `/api/v1/workspaces/${workspace}/posts`, {
    draft: { variants: [{ ...variant, parts: [], settings: {}, media: [] }] },
  });
  expect(made.status).toBe(201);
  return ((await made.json()) as { data: { id: string } }).data.id;
}

const scheduleAt = async (who: User, workspace: string, post: string) => {
  const path = `/api/v1/workspaces/${workspace}/posts/${post}/schedule`;
  return fx.request(path, {
    method: "POST",
    headers: { cookie: who.cookie, "idempotency-key": randomUUID(), ...(await versionRead(fx, path)) },
    body: { local_due: "2031-06-01T09:00" },
  });
};

describe("an editor marks a favourite and schedules an undated draft; a viewer cannot, and another workspace's ids are not found", () => {
  it("the schedule", async () => {
    const own = await undatedDraft(user("editor"), ws);
    const theirs = await undatedDraft(user("foreign"), other);
    expect((await scheduleAt(user("viewer"), ws, own)).status).toBe(403);
    expect((await scheduleAt(user("foreign"), ws, own)).status).toBe(404);
    expect((await scheduleAt(user("editor"), ws, theirs)).status).toBe(404);
    const answer = await scheduleAt(user("editor"), ws, own);
    expect(answer.status).toBe(200);
  });

  it("the favourite", async () => {
    const own = await plantReady(ws);
    const beside = await plantReady(ws);
    const theirs = await plantReady(other);
    const mark = (who: User, id: string) => send(who, "PATCH", `${base(ws)}/${id}`, { favourite: true });
    expect((await mark(user("viewer"), own)).status).toBe(403);
    expect((await mark(user("editor"), theirs)).status).toBe(404);
    expect((await mark(user("editor"), own)).status).toBe(200);
    const listed = await idsOf(await send(user("viewer"), "GET", `${base(ws)}?favourite=true&limit=100`));
    expect(listed).toContain(own);
    expect(listed).not.toContain(beside);
    expect(listed).not.toContain(theirs);
  });
});

describe("each route answers 404 for another workspace's medium and the list never holds its rows (floor)", () => {
  it.each(ROUTES)(
    "%s of a foreign medium through the caller's own workspace is 404",
    async (_n, method, path, body) => {
      const foreign = await plantReady(other);
      const answer = await send(user("owner"), method, path(ws, foreign), body);
      expect(answer.status).toBe(404);
      const row = (
        await fx.admin((client) =>
          client.query("SELECT state, tags, alt_text FROM app.media_assets WHERE id = $1", [foreign]),
        )
      ).rows[0];
      expect(row).toEqual({ state: "ready", tags: [], alt_text: null });
    },
  );

  it("the same file in two workspaces stays two media, and each list holds only its own", async () => {
    const own = await plantReady(ws, "image/png", SAME_HASH);
    const foreign = await plantReady(other, "image/png", SAME_HASH);
    const listed = await idsOf(await send(user("owner"), "GET", `${base(ws)}?limit=100`));
    expect(listed).toContain(own);
    expect(listed).not.toContain(foreign);
  });
});

describe("who may use each route (floor)", () => {
  const READS = new Set(["list", "get", "thumb", "stripped", "fit-9-9", "fit"]);
  const ALL: Route[] = [["list", "GET", (w) => base(w)], ...ROUTES];
  // An editor reaches the parts of a ready medium, which has no upload left to resume.
  const WHO: [string, () => User | null, (route: string) => number][] = [
    ["a viewer", () => user("viewer"), (route) => (READS.has(route) ? 200 : 403)],
    ["an approver", () => user("approver"), (route) => (READS.has(route) ? 200 : 403)],
    ["an editor", () => user("editor"), (route) => (route === "parts" ? 409 : 200)],
    ["a signed-in non-member", () => user("outsider"), () => 404],
    ["no session", () => null, () => 401],
  ];
  const cases = WHO.flatMap(([who, as, status]) =>
    ALL.map(([route, method, path, body]) => ({ who, as, route, method, path, body, status: status(route) })),
  );
  it.each(cases)("$who on $route answers $status", async ({ as, method, path, body, status }) => {
    const id = await plantReady(ws);
    const answer = await send(as(), method, path(ws, id), body);
    expect(answer.status === 204 ? 200 : answer.status).toBe(status);
  });
});

describe("GET .../media/{media_id} with a key or token (floor)", () => {
  const keyWith = async (scopes: Scope[]) =>
    (await mintKey({ fx, org, ws, owner: user("owner") }, scopes)).key;
  const read = (key: string, path: string) => fx.request(path, { headers: bearer(key) });

  it("answers its own workspace's file, without the hidden columns", async () => {
    const id = await plantReady(ws);
    const answer = await read(await keyWith(["media:read"]), `${base(ws)}/${id}`);
    expect(answer.status).toBe(200);
    expect(await dataOf(answer)).toMatchObject({
      id,
      state: "ready",
      post_count: 0,
      derivatives: { thumb: "ready", stripped: "ready" },
      actions: [],
    });
  });

  it.each<[string, Scope[], () => string, number]>([
    ["another workspace's file through its own workspace", ["media:read"], () => ws, 404],
    ["another workspace's file in that workspace", ["media:read"], () => other, 404],
    ["a file of its workspace without media:read", ["posts:read"], () => ws, 403],
  ])("refuses %s", async (_what, scopes, through, status) => {
    const id = await plantReady(status === 403 ? ws : other);
    const answer = await read(await keyWith(scopes), `${base(through())}/${id}`);
    expect(answer.status).toBe(status);
  });

  it.each<[string, (id: string) => string]>([
    ["the list", () => base(ws)],
    ["a derivative", (id) => `${base(ws)}/${id}/derivatives/thumb`],
    ["the fit per channel", (id) => `${base(ws)}/${id}/fit`],
  ])("leaves %s to the session", async (_what, path) => {
    const id = await plantReady(ws);
    const answer = await read(await keyWith(["media:read"]), path(id));
    expect(answer.status).toBe(401);
  });
});

// The composer says before a post goes that a network will show a moving picture still.
describe("that a picture moves", () => {
  it("is told to a signed-in reader, and the read of a key is as it was", async () => {
    const id = await plantReady(ws, "image/webp");
    await fx.admin((client) =>
      client.query(`UPDATE app.media_assets SET codec_facts = '{"animated": true}' WHERE id = $1`, [id]),
    );
    const path = `${base(ws)}/${id}`;
    expect(await dataOf(await send(user("viewer"), "GET", path))).toMatchObject({ animated: true });
    const key = (await mintKey({ fx, org, ws, owner: user("owner") }, ["media:read"])).key;
    expect(await dataOf(await fx.request(path, { headers: bearer(key) }))).not.toHaveProperty("animated");
    const still = `${base(ws)}/${await plantReady(ws)}`;
    expect(await dataOf(await send(user("viewer"), "GET", still))).not.toHaveProperty("animated");
  });

  it("is judged against the kinds the network moves, which the composer is told where it names them", async () => {
    const answer = await send(user("owner"), "GET", `/api/v1/workspaces/${ws}/providers`);
    expect(answer.status).toBe(200);
    const listed = ((await answer.json()) as { data: { id: string; animation_types?: string[] }[] }).data;
    const kinds = Object.fromEntries(listed.map((one) => [one.id, one.animation_types]));
    expect(kinds).toEqual({ fixture_gif_only: ["image/gif"], fixture_oauth: undefined });
  });
});

describe("how many posts use a file", () => {
  it("counts each post that holds it once, however many of its channels do", async () => {
    const id = await plantReady(ws);
    const channels = [await seedChannel(fx, ws), await seedChannel(fx, ws)];
    await fx.admin(async (client) => {
      for (const attached of [channels, channels.slice(0, 1)]) {
        const post = await client.query(
          "INSERT INTO app.posts (workspace_id, author_kind, author_id) VALUES ($1, 'user', $2) RETURNING id",
          [ws, user("editor").id],
        );
        for (const channel of attached) {
          const variant = await client.query(
            "INSERT INTO app.post_variants (workspace_id, post_id, channel_id, schedule_state) VALUES ($1, $2, $3, 'draft') RETURNING id",
            [ws, post.rows[0].id, channel],
          );
          await client.query(
            "INSERT INTO app.post_media (workspace_id, variant_id, position, media_id) VALUES ($1, $2, 0, $3)",
            [ws, variant.rows[0].id, id],
          );
        }
      }
    });
    const answer = await send(user("viewer"), "GET", `${base(ws)}/${id}`);
    expect(await dataOf(answer)).toMatchObject({ post_count: 2 });
  });
});

describe("answers carry no storage key, uploader, codec facts or deletion stamp (floor)", () => {
  it("list, get and patch answers hold none of the hidden columns or their values", async () => {
    const id = await plantReady(ws);
    const answers = [
      await send(user("editor"), "GET", `${base(ws)}?limit=100`),
      await send(user("editor"), "GET", `${base(ws)}/${id}`),
      await send(user("editor"), "PATCH", `${base(ws)}/${id}`, { file_name: "renamed.png" }),
    ];
    for (const answer of answers) {
      expect(answer.status).toBe(200);
      const text = await answer.text();
      for (const hidden of ["object_key", "created_by", "codec_facts", "deleted_at", "planted-codec"])
        expect(text).not.toContain(hidden);
      expect(text).not.toContain(`ws/${ws}/`);
      expect(text).not.toContain(user("editor").id);
      expect(text).not.toContain(root);
    }
  });
});

describe("the derivative route serves only a derivative, with a fixed type, nosniff and a sandbox (floor)", () => {
  it.each([
    ["thumb of an image", "image/png", "thumb", "image/webp", "thumb-bytes"],
    ["stripped copy of an image", "image/png", "stripped", "image/png", "stripped-bytes"],
    ["stripped copy of a video", "video/mp4", "stripped", "video/mp4", "stripped-bytes"],
    ["a fitted copy of an image", "image/png", "fit-9-9", "image/png", "fit-9-9-bytes"],
    [
      "stripped copy whose type is not a media type",
      "text/html",
      "stripped",
      "application/octet-stream",
      "stripped-bytes",
    ],
  ])("the %s", async (_what, mime, profile, type, bytes) => {
    const id = await plantReady(ws, mime);
    const answer = await send(user("viewer"), "GET", `${base(ws)}/${id}/derivatives/${profile}`);
    expect(answer.status).toBe(200);
    expect(answer.headers.get("content-type")).toBe(type);
    expect(answer.headers.get("x-content-type-options")).toBe("nosniff");
    expect(answer.headers.get("content-security-policy")).toBe("sandbox");
    expect(await answer.text()).toBe(bytes);
  });

  it.each(["original", "small", "..%2Foriginal"])("the profile %s is not served", async (profile) => {
    const id = await plantReady(ws);
    const answer = await send(user("viewer"), "GET", `${base(ws)}/${id}/derivatives/${profile}`);
    expect([400, 404]).toContain(answer.status);
    expect(await answer.text()).not.toContain("original-bytes");
  });

  it.each([
    ["the thumbnail of a video, which has none", "video/mp4", "ready", "thumb"],
    ["a copy of a medium that is not ready", "image/png", "processing", "stripped"],
  ])("%s answers 404", async (_what, mime, state, profile) => {
    const id = await plantReady(ws, mime);
    await fx.admin(async (client) => {
      await client.query("UPDATE app.media_assets SET state = $2 WHERE id = $1", [id, state]);
      if (mime.startsWith("video/"))
        await client.query("DELETE FROM app.media_derivatives WHERE media_id = $1 AND profile = 'thumb'", [
          id,
        ]);
    });
    const answer = await send(user("viewer"), "GET", `${base(ws)}/${id}/derivatives/${profile}`);
    expect(answer.status).toBe(404);
  });
});

interface Shape {
  state?: string;
  mime?: string;
  file_name?: string;
  tags?: string[];
  in_library?: boolean;
}
async function plant(shape: Shape, sha?: string): Promise<string> {
  const id = await plantReady(ws, shape.mime ?? "image/png", sha);
  await fx.admin((client) =>
    client.query(
      `UPDATE app.media_assets SET state = coalesce($2, state), file_name = coalesce($3, file_name),
         tags = coalesce($4, tags), in_library = coalesce($5, in_library) WHERE id = $1`,
      [id, shape.state ?? null, shape.file_name ?? null, shape.tags ?? null, shape.in_library ?? null],
    ),
  );
  return id;
}
const dataOf = async (answer: Response) => ((await answer.json()) as { data: Record<string, unknown> }).data;
const reasonOf = async (answer: Response) =>
  ((await answer.json()) as { error: { details?: { reason?: string } } }).error.details?.reason;

describe("the library list", () => {
  const TAG = "list-run";
  const planted: Record<string, string> = {};
  beforeAll(async () => {
    const tags = [TAG];
    planted.image = await plant({ file_name: "a_100%.png", tags, in_library: true });
    planted.video = await plant({ mime: "video/mp4", file_name: "b.mp4", tags });
    planted.rejected = await plant({ state: "rejected", file_name: "c.png", tags });
    planted.pending = await plant({ state: "pending_upload", file_name: "d.png", tags });
    await plant({ state: "deleted", file_name: "e.png", tags });
  });
  const newestFirst = (...names: string[]) =>
    names
      .map((name) => planted[name] as string)
      .sort()
      .reverse();
  const listed = async (filter: string) =>
    idsOf(await send(user("viewer"), "GET", `${base(ws)}?tag=${TAG}${filter}`));

  it("a search finds a file name whatever its Arabic spelling and the case of its letters", async () => {
    const arabic = await plant({ file_name: "أَحْمَد-Final.png", tags: ["list-arabic"] });
    for (const q of ["احمد", "أحمد", "FINAL", "ـاحـمد"]) {
      expect(
        await idsOf(
          await send(user("viewer"), "GET", `${base(ws)}?tag=list-arabic&q=${encodeURIComponent(q)}`),
        ),
      ).toEqual([arabic]);
    }
  });

  it.each([
    ["no other filter lists every medium but the deleted one", "", ["image", "video", "rejected", "pending"]],
    ["a search matches % and _ as themselves", `&q=${encodeURIComponent("_100%")}`, ["image"]],
    ["type", "&type=video", ["video"]],
    ["state", "&state=rejected", ["rejected"]],
    ["in_library", "&in_library=true", ["image"]],
  ])("%s", async (_what, filter, names) => {
    expect(await listed(filter)).toEqual(newestFirst(...names));
  });

  it("pages by cursor, newest first, to the end", async () => {
    const seen: string[] = [];
    let cursor = "";
    for (let page = 0; page < 3; page++) {
      const answer = await send(user("viewer"), "GET", `${base(ws)}?tag=${TAG}&limit=2${cursor}`);
      const body = (await answer.json()) as { data: { id: string }[]; meta: { next_cursor: string | null } };
      seen.push(...body.data.map((row) => row.id));
      if (body.meta.next_cursor === null) break;
      cursor = `&cursor=${body.meta.next_cursor}`;
    }
    expect(seen).toEqual(newestFirst("image", "video", "rejected", "pending"));
  });

  it("refuses the deleted state as a filter", async () => {
    expect((await send(user("viewer"), "GET", `${base(ws)}?state=deleted`)).status).toBe(400);
  });
});

describe("one medium", () => {
  it.each([
    ["pending_upload", 200],
    ["rejected", 200],
    ["deleted", 404],
  ])("a medium in state %s answers %i", async (state, status) => {
    const id = await plant({ state });
    const answer = await send(user("viewer"), "GET", `${base(ws)}/${id}`);
    expect(answer.status).toBe(status);
    if (status === 200)
      expect(await dataOf(answer)).toMatchObject({
        id,
        state,
        post_count: 0,
        derivatives: { thumb: "ready" },
      });
  });

  it.each([
    ["parts", "deleted", 404, undefined],
    ["fit", "deleted", 404, undefined],
    ["fit", "processing", 409, "media_not_ready"],
    ["fit", "rejected", 409, "media_unavailable"],
  ])("%s of a medium in state %s answers %i", async (route, state, status, reason) => {
    const id = await plant({ state });
    const answer = await send(user("editor"), "GET", `${base(ws)}/${id}/${route}`);
    expect(answer.status).toBe(status);
    if (reason) expect(await reasonOf(answer)).toBe(reason);
  });
});

interface Capped {
  fx: Fixture;
  owner: User;
  viewer: User;
  stranger: User;
  home: string;
}

// Room for two files of 8 bytes and no more, so what still counts shows in what an upload may still take.
async function startCapped(): Promise<Capped> {
  const capped = await startFixture({ storage, mediaWorkspaceMaxBytes: 16 });
  const owner = await signedUser(capped, "keep-owner");
  const viewer = await signedUser(capped, "keep-viewer");
  const stranger = await signedUser(capped, "keep-stranger");
  const home = await seedWorkspace(capped, await seedOrganization(capped, owner.id));
  await addWorkspaceMember(capped, home, viewer.id, "viewer");
  const theirs = await seedWorkspace(capped, await seedOrganization(capped, stranger.id));
  await addWorkspaceMember(capped, theirs, stranger.id, "owner");
  return { fx: capped, owner, viewer, stranger, home };
}

// A file no post has used for longer than the clean-up waits.
async function unused({ fx: capped, home, owner }: Capped): Promise<string> {
  const id = randomUUID();
  const key = `ws/${home}/${id}/1/original`;
  await capped.admin((client) =>
    client.query(
      `INSERT INTO app.media_assets (id, workspace_id, object_key, file_name, mime, byte_size, source, created_by,
         state, sha256, unreferenced_since)
       VALUES ($1, $2, $3, 'old.png', 'image/png', 8, 'upload', $4, 'ready', sha256(convert_to($3, 'UTF8')),
         now() - interval '31 days')`,
      [id, home, key, owner.id],
    ),
  );
  await storage.put(key, bytesOf("original"), 1024);
  return id;
}
const keep = (at: Capped, who: User, id: string) =>
  at.fx.request(`${base(at.home)}/${id}`, {
    method: "PATCH",
    headers: { cookie: who.cookie },
    body: { in_library: true },
  });
const marked = async (at: Capped, id: string) =>
  (
    await at.fx.admin((client) =>
      client.query("SELECT state, in_library FROM app.media_assets WHERE id = $1", [id]),
    )
  ).rows[0];
const upload = (at: Capped, bytes: number) =>
  at.fx.request(base(at.home), {
    method: "POST",
    headers: { cookie: at.owner.cookie },
    body: {
      file_name: "more.png",
      mime: "image/png",
      byte_size: bytes,
      sha256: createHash("sha256").update(`more ${bytes}`).digest("hex"),
    },
  });

describe("a kept file and the clean-up (floor)", () => {
  let at: Capped;
  beforeAll(async () => {
    at = await startCapped();
  });
  afterAll(() => at.fx.close());

  it("a kept file outlives the clean-up and is still counted in the storage used, an unkept one neither", async () => {
    const [kept, unkept] = [await unused(at), await unused(at)];
    expect((await keep(at, at.owner, kept)).status).toBe(200);
    const logger = createLogger({ secrets: [], stream: { write: () => undefined } });
    await collectMedia({ pool: at.fx.db.pool("worker"), storage, logger });

    expect(await marked(at, kept)).toEqual({ state: "ready", in_library: true });
    expect((await marked(at, unkept))?.state).toBe("deleted");
    expect(await storage.head(`ws/${at.home}/${kept}/1/original`)).not.toBeNull();
    expect(await storage.head(`ws/${at.home}/${unkept}/1/original`)).toBeNull();
    // 8 of the 16 bytes are the kept file's: 9 more do not fit and 8 do.
    expect((await upload(at, 9)).status).toBe(422);
    expect((await upload(at, 8)).status).toBe(201);
  });

  it.each([
    ["a Viewer", (seats: Capped) => seats.viewer, 403],
    ["a member of another workspace", (seats: Capped) => seats.stranger, 404],
  ])("refuses the mark to %s and changes nothing", async (_who, as, status) => {
    const id = await unused(at);
    expect((await keep(at, as(at), id)).status).toBe(status);
    expect(await marked(at, id)).toEqual({ state: "ready", in_library: false });
  });
});

const ORDER_TAG = "order-run";
// Two files share a name and a size, so a page edge falls inside a tie; two have no size yet.
const FILES: [key: string, name: string, size: number | null][] = [
  ["a", "A.png", 10],
  ["b", "b.png", 20],
  ["twin", "b.png", 20],
  ["c", "c.png", null],
  ["d", "d.png", 30],
  ["e", "E.png", null],
];

async function walk(sort: string): Promise<string[]> {
  const seen: string[] = [];
  let cursor = "";
  for (let page = 0; page < FILES.length; page++) {
    const path = `${base(ws)}?tag=${ORDER_TAG}&limit=2&sort=${sort}${cursor}`;
    const answer = await send(user("viewer"), "GET", path);
    expect(answer.status).toBe(200);
    const body = (await answer.json()) as { data: { id: string }[]; meta: { next_cursor: string | null } };
    seen.push(...body.data.map((row) => row.id));
    if (body.meta.next_cursor === null) break;
    cursor = `&cursor=${encodeURIComponent(body.meta.next_cursor)}`;
  }
  return seen;
}

describe("the library list in each order", () => {
  const planted = new Map<string, string>();
  beforeAll(async () => {
    for (const [key, name, size] of FILES) {
      const state = size === null ? { state: "pending_upload" } : {};
      const id = await plant({ file_name: name, tags: [ORDER_TAG], ...state });
      await fx.admin((client) =>
        client.query("UPDATE app.media_assets SET byte_size = $2 WHERE id = $1", [id, size]),
      );
      planted.set(key, id);
    }
  });
  const idOf = (key: string) => planted.get(key) as string;
  const byId = () => FILES.map(([key]) => key).sort((left, right) => idOf(left).localeCompare(idOf(right)));

  const ordered = (sort: string, cursor?: string) =>
    send(
      user("viewer"),
      "GET",
      `${base(ws)}?tag=${ORDER_TAG}&limit=2&sort=${sort}${cursor === undefined ? "" : `&cursor=${encodeURIComponent(cursor)}`}`,
    );
  const cursorFrom = async (sort: string) =>
    ((await (await ordered(sort)).json()) as { meta: { next_cursor: string } }).meta.next_cursor;

  it.each<[string, string, () => Promise<string>]>([
    ["the name order's, on size", "size", () => cursorFrom("name")],
    ["the oldest order's, on newest", "newest", () => cursorFrom("oldest")],
    ["the newest order's, on oldest", "oldest", () => cursorFrom("newest")],
    ["a malformed one", "name", async () => "bm90LWEtY3Vyc29y"],
    ["one too long", "name", async () => "a".repeat(4096)],
  ])("refuses as invalid input a cursor that is %s", async (_what, sort, cursor) => {
    const given = await cursor();
    expect([(await ordered(sort)).status, (await ordered(sort, given)).status]).toEqual([200, 400]);
  });

  // Each inner list is a tie, in any order; a file with no size comes after every file that has one.
  it.each<[string, () => string[][]]>([
    [
      "newest",
      () =>
        byId()
          .reverse()
          .map((key) => [key]),
    ],
    ["oldest", () => byId().map((key) => [key])],
    ["name", () => [["a"], ["b", "twin"], ["c"], ["d"], ["e"]]],
    ["size", () => [["d"], ["b", "twin"], ["a"], ["c", "e"]]],
  ])("sort=%s reaches every file once, across page edges", async (sort, groups) => {
    const seen = await walk(sort);
    const wanted = groups().map((group) => group.map(idOf).sort());
    const rest = [...seen];
    const got = wanted.map((group) => rest.splice(0, group.length).sort());
    expect([got, seen.length]).toEqual([wanted, FILES.length]);
  });
});

describe("changing one medium", () => {
  it.each([
    ["sets the tags", {}, { tags: ["spring", "launch"] }, 200, { tags: ["spring", "launch"] }],
    [
      "renames and answers the fresh row with its actions",
      {},
      { file_name: "renamed.png" },
      200,
      { file_name: "renamed.png", actions: ["edit", "delete"] },
    ],
    [
      "keeps a rejected medium out of the library",
      { state: "rejected" },
      { in_library: true },
      409,
      "media_unavailable",
    ],
    ["never edits a deleted medium", { state: "deleted" }, { tags: ["late"] }, 404, undefined],
    ["refuses a tag longer than 64 characters", {}, { tags: ["t".repeat(65)] }, 400, undefined],
    [
      "refuses more than 32 tags",
      {},
      { tags: Array.from({ length: 33 }, (_, at) => `t${at}`) },
      400,
      undefined,
    ],
    [
      "takes a default alt text as long as a use may carry",
      {},
      { alt_text: "a".repeat(2000) },
      200,
      { alt_text: "a".repeat(2000) },
    ],
    ["refuses a default alt text longer than that", {}, { alt_text: "a".repeat(2001) }, 400, undefined],
    ["refuses an empty change", {}, {}, 400, undefined],
    ["says that a tag was new", { tags: ["a"] }, { tags: ["a", "b"] }, 200, { tags_added: true }],
    ["says that no tag was new", { tags: ["a", "b"] }, { tags: ["b", "a"] }, 200, { tags_added: false }],
  ])("PATCH %s", async (_what, shape, body, status, expected) => {
    const id = await plant(shape);
    const answer = await send(user("editor"), "PATCH", `${base(ws)}/${id}`, body);
    expect(answer.status).toBe(status);
    if (status === 200) expect(await dataOf(answer)).toMatchObject(expected as object);
    if (status === 409) expect(await reasonOf(answer)).toBe(expected);
  });
});

describe("what the caller may do with one medium", () => {
  it.each<[string, string, string[]]>([
    ["owner", "ready", ["edit", "delete"]],
    ["admin", "rejected", ["edit", "delete"]],
    ["editor", "ready", ["edit", "delete"]],
    ["editor", "processing", ["edit"]],
    ["editor", "pending_upload", ["edit", "delete"]],
    ["approver", "ready", []],
    ["viewer", "ready", []],
  ])(
    "the %s on a %s medium is offered %j in its detail and its list row (floor)",
    async (who, state, actions) => {
      const tag = `actions-${who}-${state}`;
      const id = await plant({ state, tags: [tag] });
      const answer = await send(user(who), "GET", `${base(ws)}/${id}`);
      expect((await dataOf(answer)).actions).toEqual(actions);
      const listed = (await (await send(user(who), "GET", `${base(ws)}?tag=${tag}`)).json()) as {
        data: Array<{ id: string; actions: string[] }>;
      };
      expect(listed.data.find((row) => row.id === id)?.actions).toEqual(actions);
    },
  );
});

describe("a ready file in the workspace is answered as a duplicate, and deleting it frees its hash", () => {
  const register = (sha256: string) =>
    send(user("editor"), "POST", base(ws), {
      file_name: "again.png",
      mime: "image/png",
      byte_size: 8,
      sha256,
    });

  it("register answers the ready medium with no upload, and a new upload after its delete", async () => {
    const sha = "cd".repeat(32);
    const ready = await plant({}, sha);
    const again = await register(sha);
    expect([again.status, await dataOf(again)]).toEqual([201, { id: ready, duplicate: true }]);

    expect((await send(user("editor"), "DELETE", `${base(ws)}/${ready}`)).status).toBe(204);
    const fresh = await register(sha);
    expect(fresh.status).toBe(201);
    expect(await dataOf(fresh)).toMatchObject({ duplicate: false, url: expect.any(String) });
  });

  it("an upload still waiting is removed by an editor; a stranger and another workspace's owner are refused", async () => {
    const id = await plant({ state: "pending_upload" });
    const refused = [
      await send(user("outsider"), "DELETE", `${base(ws)}/${id}`),
      await send(user("foreign"), "DELETE", `${base(ws)}/${id}`),
      await send(user("foreign"), "DELETE", `${base(other)}/${id}`),
    ];
    expect(refused.map((answer) => answer.status)).toEqual([404, 404, 404]);
    expect((await send(user("editor"), "DELETE", `${base(ws)}/${id}`)).status).toBe(204);
    expect((await send(user("editor"), "GET", `${base(ws)}/${id}`)).status).toBe(404);
  });

  it.each([
    ["a medium the workspace avatar holds", {}, true, "media_in_use"],
    ["a medium still processing", { state: "processing" }, false, "not_deletable"],
  ])("DELETE refuses %s with its reason", async (_what, shape, avatar, reason) => {
    const id = await plant(shape);
    const setAvatar = (to: string | null) =>
      fx.admin((client) => client.query("UPDATE app.workspaces SET avatar = $2 WHERE id = $1", [ws, to]));
    if (avatar) await setAvatar(id);
    try {
      const answer = await send(user("editor"), "DELETE", `${base(ws)}/${id}`);
      expect([answer.status, await reasonOf(answer)]).toEqual([409, reason]);
    } finally {
      if (avatar) await setAvatar(null);
    }
  });
});

describe("what a workspace's files use is read by whoever manages its settings (floor)", () => {
  const storageOf = (workspace: string) => `/api/v1/workspaces/${workspace}/storage`;

  it.each(["owner", "admin"])("answers the %s what the upload check adds up, and the cap", async (seat) => {
    await plantReady(ws);
    await plantReady(other);
    const added = await fx.admin((client) => client.query("SELECT app.stored_bytes($1) AS bytes", [ws]));
    const answer = await send(user(seat), "GET", storageOf(ws));
    expect(answer.status).toBe(200);
    expect(((await answer.json()) as { data: unknown }).data).toEqual({
      used_bytes: Number(added.rows[0].bytes),
      max_bytes: 1_000_000,
    });
  });

  it.each([
    ["editor", 403],
    ["approver", 403],
    ["viewer", 403],
    ["outsider", 404],
    ["foreign", 404],
  ])("refuses the %s with %i", async (who, status) => {
    expect((await send(user(who), "GET", storageOf(ws))).status).toBe(status);
  });

  it("answers no cap where the instance sets none", async () => {
    const bare = await startFixture({ storage });
    try {
      const owner = await signedUser(bare, "library-uncapped");
      const workspace = await seedWorkspace(bare, await seedOrganization(bare, owner.id));
      await addWorkspaceMember(bare, workspace, owner.id, "owner");
      const answer = await bare.request(storageOf(workspace), { headers: { cookie: owner.cookie } });
      expect(((await answer.json()) as { data: unknown }).data).toEqual({ used_bytes: 0, max_bytes: null });
    } finally {
      await bare.close();
    }
  });
});
