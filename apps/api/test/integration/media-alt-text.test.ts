import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFsDriver } from "../../src/storage/fs-driver.js";
import { argsFor, call, keyFor, type McpWorld, startMcpWorld } from "../support/mcp-world.js";

// A file carries a description of its own, which a new use takes when it says nothing about one.
const DEFAULT = "A red door";
let w: McpWorld;
let writer: string;
let dir: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "shoutory-media-alt-"));
  w = await startMcpWorld({ storage: createFsDriver(dir) });
  writer = (await keyFor(w, ["posts:read", "drafts:create", "channels:read"])).key;
}, 120_000);
afterAll(async () => {
  await w.fx.close();
  await rm(dir, { recursive: true, force: true });
});

// Ready as a post needs it: with the plain copy that is sent.
async function plant(): Promise<string> {
  const id = randomUUID();
  await w.fx.admin(async (client) => {
    await client.query(
      `INSERT INTO app.media_assets (id, workspace_id, object_key, file_name, mime, byte_size, width, height, source,
         created_by, state, sha256)
       VALUES ($1, $2, $3, 'door.png', 'image/png', 8, 16, 16, 'upload', $4, 'ready', sha256(convert_to($3, 'UTF8')))`,
      [id, w.ws, `ws/${w.ws}/${id}/1/original`, w.owner.id],
    );
    await client.query(
      `INSERT INTO app.media_derivatives (workspace_id, media_id, profile, object_key, state, sha256, byte_size)
       VALUES ($1, $2, 'stripped', $3, 'ready', sha256(convert_to($3, 'UTF8')), 8)`,
      [w.ws, id, `ws/${w.ws}/${id}/1/stripped`],
    );
  });
  return id;
}

const send = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
  w.fx.request(`/api/v1/workspaces/${w.ws}/${path}`, {
    method,
    headers: { cookie: w.owner.cookie, ...headers },
    ...(body === undefined ? {} : { body }),
  });
const dataOf = async (answer: Response) => ((await answer.json()) as { data: Record<string, unknown> }).data;
const describeFile = (id: string, alt: string | null) => send("PATCH", `media/${id}`, { alt_text: alt });
const storedDefault = async (id: string) => (await dataOf(await send("GET", `media/${id}`))).alt_text;

async function withDefault(): Promise<string> {
  const id = await plant();
  expect((await describeFile(id, DEFAULT)).status).toBe(200);
  return id;
}

/** The description of each use of the file, across every post. */
const uses = async (id: string) =>
  (
    await w.fx.admin((client) =>
      client.query<{ alt_text: string | null }>("SELECT alt_text FROM app.post_media WHERE media_id = $1", [
        id,
      ]),
    )
  ).rows.map((row) => row.alt_text);

/** A file on a post; no `alt` leaves the alt text out. */
const use = (media: string, alt?: string | null) => ({
  media_id: media,
  ...(alt === undefined ? {} : { alt_text: alt }),
  crop: null,
});

const draftWith = (media: object[]) => ({
  draft: {
    variants: [
      {
        channel_id: w.channel,
        locale: null,
        post_type: "image",
        text: `alt ${randomUUID()}`,
        parts: [],
        settings: {},
        media,
      },
    ],
  },
});

async function createPost(...media: object[]) {
  const made = await send("POST", "posts", draftWith(media));
  expect(made.status).toBe(201);
  return (await dataOf(made)) as { id: string; version_id: string };
}

const createByTool = (media: string) =>
  call(w, writer, "create_draft", {
    ...argsFor("create_draft", w.ws, w.channel),
    text: `alt ${randomUUID()}`,
    media_ids: [media],
  });

describe("the default alt text of a file", () => {
  it("is saved and answered", async () => {
    const id = await withDefault();
    expect(await storedDefault(id)).toBe(DEFAULT);
  });

  it("can be cleared", async () => {
    const id = await withDefault();
    expect((await describeFile(id, null)).status).toBe(200);
    expect(await storedDefault(id)).toBeNull();
  });
});

describe("a new use of a file with a default alt text", () => {
  it("is copied by a draft a tool makes, which cannot say one", async () => {
    const id = await withDefault();
    expect((await createByTool(id)).data?.post_id).toEqual(expect.any(String));
    expect(await uses(id)).toEqual([DEFAULT]);
  });

  it("is copied by a file a tool puts on a draft it edits", async () => {
    const [first, added] = [await plant(), await withDefault()];
    const made = await createByTool(first);
    const post = made.data?.post_id;
    const version = (await call(w, writer, "get_post_status", { workspace_id: w.ws, post_id: post })).data
      ?.version_id;
    await call(w, writer, "update_post", {
      ...argsFor("update_post", w.ws, w.channel),
      post_id: post,
      version_id: version,
      text: "edited",
      media_ids: [first, added],
    });
    expect([await uses(first), await uses(added)]).toEqual([[null], [DEFAULT]]);
  });

  it("is not copied by a use that says it has none", async () => {
    const id = await withDefault();
    await createPost(use(id, null));
    expect(await uses(id)).toEqual([null]);
  });

  it("is copied by a post made without one", async () => {
    const id = await withDefault();
    await createPost(use(id));
    expect(await uses(id)).toEqual([DEFAULT]);
  });
});

describe("a post already written and a file's default alt text", () => {
  it.each([
    ["an autosave", "PATCH", ""],
    ["a save", "POST", "/save"],
  ])(
    "is left alone by %s on the files already there, and copied for one it adds",
    async (_w, method, end) => {
      const [own, none, added] = [await withDefault(), await withDefault(), await withDefault()];
      const post = await createPost(use(own, "Its own words"), use(none, null));
      const saved = await send(
        method,
        `posts/${post.id}${end}`,
        draftWith([use(own), use(none), use(added)]),
        {
          "if-match": `"${post.version_id}"`,
        },
      );
      expect(saved.status).toBe(200);
      expect([await uses(own), await uses(none), await uses(added)]).toEqual([
        ["Its own words"],
        [null],
        [DEFAULT],
      ]);
    },
  );

  it.each([
    ["its own text", "Its own words"],
    ["none", null],
  ])("changes no use that already has %s", async (_what, alt) => {
    const id = await plant();
    await createPost(use(id, alt));
    expect((await describeFile(id, DEFAULT)).status).toBe(200);
    expect(await uses(id)).toEqual([alt]);
  });
});
