import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseStorageEnv, type StorageConfig } from "@shoutory/core/config";
import { type EgressRequest, egressFetch } from "@shoutory/provider-sdk/egress";
import { createOperatorPolicy } from "@shoutory/provider-sdk/egress/policy";
import { listenLoopback } from "@shoutory/provider-sdk/loopback";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { processAsset } from "../../../src/jobs/media/pipeline.js";
import { requestLogSettled } from "../../../src/routes/define-route.js";
import { createFsDriver } from "../../../src/storage/fs-driver.js";
import { createS3Presigner } from "../../../src/storage/s3-driver.js";
import { leaks } from "../../support/canary.js";
import { png } from "../../support/images.js";
import { argsFor, call, keyFor, MCP_URL, type McpWorld, startMcpWorld } from "../../support/mcp-world.js";
import { s3Env } from "../../support/s3.js";
import { seedChannel } from "../../support/tenancy.js";

// Media given to a tool as an address or as a ChatGPT file: fetched by the one guarded import, once, and nothing of a
// signed address is kept.
const CANARY = "signed-cn-1";
const STORAGE_ORIGIN = "https://files.example.test";
let w: McpWorld;
let writer: string;
let dir: string;
let storage: ReturnType<typeof createFsDriver>;
let server: Server;
let port = 0;
let image: Buffer;
const fetched: string[] = [];
const holding: (() => void)[] = [];
const fetchOf = (request: EgressRequest) => {
  fetched.push(request.url);
  return egressFetch(request, {
    request: { kind: "user_url" },
    operator: createOperatorPolicy({
      allowCidrs: ["127.0.0.0/8"],
      schemes: ["http:"],
      ports: [port],
      lookup: async () => [{ address: "127.0.0.1", family: 4 }],
    }),
  });
};

beforeAll(async () => {
  image = await png(16, 16);
  server = createServer((req, res) => {
    if (req.url?.startsWith("/drop/")) return void req.socket.destroy();
    if (req.url?.startsWith("/hold/")) return void holding.push(() => res.end(image));
    const failed = req.url?.startsWith("/broken/") === true;
    res.writeHead(failed ? 500 : 200, { "content-type": "image/png" });
    res.end(failed ? `failed for ${req.url}` : image);
  });
  port = await listenLoopback(server);
  dir = await mkdtemp(join(tmpdir(), "shoutory-mcp-media-"));
  storage = createFsDriver(dir);
  // Storage that answers on a host of its own, so its origin is not the server's.
  const stored = parseStorageEnv(
    s3Env("mcp-media", { SHOUTORY_S3_PUBLIC_ENDPOINT: STORAGE_ORIGIN }),
  ) as Extract<StorageConfig, { driver: "s3" }>;
  const presigner = createS3Presigner(stored);
  w = await startMcpWorld({ storage, mediaImportFetch: fetchOf, presigner, linkCards: true });
  writer = (await keyFor(w, ["posts:read", "drafts:create", "channels:read"])).key;
}, 120_000);
afterAll(async () => {
  await w.fx.close();
  await new Promise<void>((done) => server.close(() => done()));
  await rm(dir, { recursive: true, force: true });
});
beforeEach(() => {
  fetched.length = 0;
});

const posts = async () =>
  w.fx.admin(async (c) => (await c.query("SELECT count(*)::int AS n FROM app.posts")).rows[0].n as number);
const draft = (extra: Record<string, unknown>) => ({
  ...argsFor("create_draft", w.ws, w.channel),
  text: `media ${crypto.randomUUID()}`,
  ...extra,
});
const fileItem = (token: string, folder = "f", id = "file-item-1") => ({
  download_url: `http://127.0.0.1:${port}/${folder}/${token}.png?sig=${token}`,
  file_id: id,
});

// Every place a signed address could be kept, with the answer and the log.
async function kept(answerBody: string, logFrom: number) {
  await requestLogSettled(w.fx.app);
  const tables = [
    "media_assets",
    "post_versions",
    "idempotency_keys",
    "audit_logs",
    "outbox",
    "api_request_log",
    "api_request_log_instance",
  ];
  const rows = await w.fx.admin(async (c) => {
    const found: unknown[] = [];
    for (const table of tables) found.push((await c.query(`SELECT * FROM app.${table}`)).rows);
    return found;
  });
  return [answerBody, JSON.stringify(rows), ...w.fx.logged.slice(logFrom)].join("\n");
}
const SPELLINGS = [CANARY, encodeURIComponent(CANARY)];

// Stands in for the media worker, which no fixture runs.
async function processUploaded() {
  const waiting = await w.fx.admin((c) =>
    c.query("SELECT workspace_id, id FROM app.media_assets WHERE state = 'uploaded'"),
  );
  for (const row of waiting.rows)
    await processAsset(
      { pool: w.fx.db.pool("worker"), storage, scratchDir: tmpdir() },
      row.workspace_id as string,
      row.id as string,
    );
}
async function withWorker<T>(run: () => Promise<T>): Promise<T> {
  let busy = false;
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    await processUploaded().finally(() => {
      busy = false;
    });
  }, 200);
  try {
    return await run();
  } finally {
    clearInterval(timer);
  }
}

describe("S media by address in create_draft", () => {
  it("S a private address is refused and writes no post", async () => {
    const before = await posts();
    const url = `http://10.0.0.5:${port}/a.png`;
    const answer = await call(w, writer, "create_draft", draft({ media_urls: [{ url }] }));
    expect([answer.data?.outcome, answer.data?.items?.[0]?.reason]).toEqual([
      "refused",
      "address_not_allowed",
    ]);
    expect(await posts()).toBe(before);
  });

  it.each([
    ["the server's own origin", () => `${new URL(MCP_URL).origin}/media/a.png`],
    ["the storage origin", () => `${STORAGE_ORIGIN}/mcp-media/a.png`],
  ])("S an address on %s is refused, not fetched, and writes no post", async (_where, urlOf) => {
    const before = await posts();
    const answer = await call(w, writer, "create_draft", draft({ media_urls: [{ url: urlOf() }] }));
    const item = answer.data?.items?.[0];
    expect([answer.data?.outcome, item?.reason]).toEqual(["refused", "address_not_allowed"]);
    expect(item?.fix_hint).toContain("media_id");
    expect([fetched, await posts()]).toEqual([[], before]);
  });
});

const address = (name: string, folder = "f") => `http://127.0.0.1:${port}/${folder}/${name}.png`;
const newest = async (count: number) =>
  w.fx.admin(async (c) => {
    // An import of bytes already held leaves a deleted row behind, which is not the asset.
    const found = await c.query(
      "SELECT id, tags FROM app.media_assets WHERE state <> 'deleted' ORDER BY id DESC LIMIT $1",
      [count],
    );
    return found.rows as { id: string; tags: string[] }[];
  });
const newImage = async (size: number) => {
  image = await png(size, size);
};

describe("media items in create_draft", () => {
  it("attaches two imported items to one draft, and a drafts-only key may name a media_id again", async () => {
    await newImage(18);
    const before = await posts();
    const args = draft({ media_urls: [{ url: address("one") }, { url: address("two", "g") }] });
    const made = await withWorker(() => call(w, writer, "create_draft", args));
    expect([made.data?.outcome, fetched.length, await posts()]).toEqual(["drafted", 2, before + 1]);
    // Both addresses answer the same bytes, so they are one asset.
    const [asset] = await newest(1);
    const again = await call(w, writer, "create_draft", draft({ media_ids: [asset?.id] }));
    expect(again.data?.outcome).toBe("drafted");
  }, 60_000);

  it("fetches an imported item once across a refused call and its retry under the same key", async () => {
    await newImage(19);
    const before = await posts();
    const args = draft({ media_urls: [{ url: address("kept") }, { url: address("lost", "broken") }] });
    const first = await withWorker(() => call(w, writer, "create_draft", args));
    expect([first.data?.outcome, fetched.length, await posts()]).toEqual(["refused", 2, before]);
    const second = await withWorker(() =>
      call(w, writer, "create_draft", {
        ...args,
        media_urls: [{ url: address("kept") }, { url: address("found") }],
      }),
    );
    expect([second.data?.outcome, fetched.length, await posts()]).toEqual(["drafted", 3, before + 1]);
  }, 60_000);

  it("fetches again for a new call, and refuses other tags under one key", async () => {
    await newImage(20);
    const media_urls = [{ url: address("same"), tags: ["first"] }];
    const args = draft({ media_urls });
    await withWorker(() => call(w, writer, "create_draft", args));
    await withWorker(() => call(w, writer, "create_draft", draft({ media_urls })));
    expect(fetched.length).toBe(2);
    const other = { ...args, media_urls: [{ url: address("same"), tags: ["second"] }] };
    const refused = await call(w, writer, "create_draft", other);
    expect([refused.error?.code, fetched.length]).toEqual(["validation_failed", 2]);
    expect((await newest(1))[0]?.tags).toEqual(["first"]);
  }, 60_000);
});

describe("media item tags and limits", () => {
  it("adds tags to the ones an asset already has", async () => {
    await newImage(21);
    const draftTagged = (tag: string) => draft({ media_urls: [{ url: address(tag), tags: [tag] }] });
    await withWorker(() => call(w, writer, "create_draft", draftTagged("red")));
    const [asset] = await newest(1);
    await withWorker(() => call(w, writer, "create_draft", draftTagged("blue")));
    const [after] = await newest(1);
    expect([after?.id, after?.tags.toSorted()]).toEqual([asset?.id, ["blue", "red"]]);
  }, 60_000);
});

describe("media item tags past what a file holds", () => {
  it("names the tags that did not fit on a file that holds as many as it can", async () => {
    await newImage(25);
    const draftTagged = (name: string, tags: string[]) =>
      draft({ media_urls: [{ url: address(name), tags }] });
    await withWorker(() => call(w, writer, "create_draft", draftTagged("full", ["had"])));
    const [asset] = await newest(1);
    const many = Array.from({ length: 31 }, (_, n) => `held-${n}`);
    await w.fx.admin((c) =>
      c.query("UPDATE app.media_assets SET tags = tags || $2::text[] WHERE id = $1", [asset?.id, many]),
    );
    const second = await withWorker(() =>
      call(w, writer, "create_draft", draftTagged("again", ["had", "over"])),
    );
    expect([second.data?.outcome, second.data?.items]).toMatchObject([
      "drafted",
      [{ media_id: asset?.id, tags_left_out: ["over"] }],
    ]);
  }, 60_000);
});

describe("media item limits", () => {
  it("validates a post with a media_id for a key that only reads", async () => {
    await newImage(23);
    await withWorker(() =>
      call(w, writer, "create_draft", draft({ media_urls: [{ url: address("seen") }] })),
    );
    const [asset] = await newest(1);
    const reader = (await keyFor(w, ["posts:read", "media:read"])).key;
    const args = { ...argsFor("validate_post", w.ws, w.channel), media_ids: [asset?.id] };
    const answer = await call(w, reader, "validate_post", args);
    expect([answer.error?.code, answer.data !== undefined]).toEqual([undefined, true]);
  }, 60_000);

  it("leaves an item not_started while another import of the key runs", async () => {
    await newImage(22);
    const from = fetched.length;
    const running = w.fx.app.request(
      `/api/v1/workspaces/${w.ws}/media/import`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${writer}`,
          "content-type": "application/json",
          "idempotency-key": "held-import-1",
        },
        body: JSON.stringify({ url: address("running", "hold") }),
      },
      { incoming: { socket: { remoteAddress: "198.51.100.1" } } },
    );
    await vi.waitUntil(() => holding.length === 1, 10_000);
    const answer = await call(w, writer, "create_draft", draft({ media_urls: [{ url: address("late") }] }));
    for (const release of holding.splice(0)) release();
    await running;
    expect([answer.data?.outcome, answer.data?.items?.[0]?.state]).toEqual(["refused", "not_started"]);
    expect(fetched.length - from).toBe(1);
  }, 60_000);

  it("refuses more than 4 address and file items together, fetching nothing", async () => {
    const media_urls = ["a", "b", "c", "d"].map((name) => ({ url: address(name) }));
    const answer = await call(w, writer, "create_draft", draft({ media_urls, files: [fileItem("e")] }));
    expect([answer.error?.code, fetched.length]).toEqual(["validation_failed", 0]);
  });
});

const versionsOf = async (post: string) =>
  w.fx.admin(async (c) => {
    const found = await c.query("SELECT id FROM app.post_versions WHERE post_id = $1", [post]);
    return found.rows.length;
  });
const currentMedia = async (post: string) =>
  w.fx.admin(async (c) => {
    const found = await c.query(
      `SELECT v.channel_id, v.post_type, array_agg(m.media_id ORDER BY m.position) AS media
         FROM app.post_variants AS v
         JOIN app.post_media AS m ON m.variant_id = v.id
        WHERE v.post_id = $1 GROUP BY v.channel_id, v.post_type`,
      [post],
    );
    return found.rows as { post_type: string; media: string[] }[];
  });

async function drafted(channels: string[]) {
  const made = await call(w, writer, "create_draft", { ...draft({}), channel_ids: channels });
  const post_id = made.data?.post_id as string;
  const status = await call(w, writer, "get_post_status", { workspace_id: w.ws, post_id });
  return { post_id, version_id: status.data?.version_id as string };
}
const edit = (post: { post_id: string; version_id: string }, extra: Record<string, unknown>) => ({
  ...argsFor("update_post", w.ws, w.channel),
  ...post,
  idempotency_key: crypto.randomUUID(),
  ...extra,
});

describe("a link card on update_post", () => {
  it("stays when only the text is changed", async () => {
    const post = await drafted([w.channel]);
    const card = { uri: "https://a.example/x", title: "A page", description: "" };
    const cards = () =>
      w.fx.admin(
        async (c) =>
          (await c.query("SELECT card FROM app.post_variants WHERE post_id = $1", [post.post_id])).rows,
      );
    await w.fx.admin((c) =>
      c.query("UPDATE app.post_variants SET card = $2 WHERE post_id = $1", [post.post_id, card]),
    );
    const made = await call(w, writer, "update_post", edit(post, { text: "new words" }));
    expect(made.data?.outcome, made.body.slice(0, 400)).toBe("drafted");
    expect(await cards()).toEqual([{ card }]);
  });
});

describe("media on update_post", () => {
  it("replaces the media of every variant, ids first, once for a repeated call, and refuses an old version", async () => {
    await newImage(23);
    await withWorker(() => call(w, writer, "create_draft", draft({ media_urls: [{ url: address("old") }] })));
    const [kept] = await newest(1);
    await newImage(24);
    const second = await seedChannel(w.fx, w.ws, "connected", "second", "fixture_oauth");
    const post = await drafted([w.channel, second]);
    const args = edit(post, { media_ids: [kept?.id], media_urls: [{ url: address("new") }] });
    const from = fetched.length;
    const made = await withWorker(() => call(w, writer, "update_post", args));
    const [added] = await newest(1);
    expect(made.data?.outcome).toBe("drafted");
    const media = [kept?.id, added?.id];
    expect(await currentMedia(post.post_id)).toMatchObject([
      { post_type: "multi_image", media },
      { post_type: "multi_image", media },
    ]);
    const again = await call(w, writer, "update_post", args);
    expect([again.data?.version_id, fetched.length - from, await versionsOf(post.post_id)]).toEqual([
      made.data?.version_id,
      1,
      2,
    ]);
    const stale = await call(w, writer, "update_post", edit(post, { media_ids: [kept?.id] }));
    expect([stale.error?.code !== undefined, await versionsOf(post.post_id)]).toEqual([true, 2]);
  }, 60_000);

  it.each([
    ["an address that answers an error", () => address("missing", "broken"), "fetch_failed"],
    ["S a private address", () => `http://10.0.0.5:${port}/a.png`, "address_not_allowed"],
  ])(
    "writes no version for %s",
    async (_row, urlOf, reason) => {
      const post = await drafted([w.channel]);
      const media_urls = [{ url: urlOf() }];
      const answer = await call(w, writer, "update_post", edit(post, { media_urls }));
      const data = answer.data as
        | { outcome?: string; reason?: string; next_step?: string; items?: { reason?: string }[] }
        | undefined;
      expect([data?.outcome, data?.reason, data?.items?.[0]?.reason]).toEqual([
        "refused",
        "media_not_ready",
        reason,
      ]);
      expect(data?.next_step).toContain("Nothing was changed.");
      expect(await versionsOf(post.post_id)).toBe(1);
    },
    60_000,
  );
});

describe("S a signed file address", () => {
  it("S a download_url is in no log, answer, row or file name", async () => {
    const from = w.fx.logged.length;
    const answer = await withWorker(() =>
      call(w, writer, "create_draft", draft({ files: [fileItem(CANARY)] })),
    );
    expect(answer.data?.outcome).toBe("drafted");
    expect(leaks(await kept(answer.body, from), SPELLINGS)).toEqual([]);
  }, 60_000);

  it.each([
    ["answers an error status", "broken"],
    ["drops the connection", "drop"],
  ])("S a file whose host %s is refused and no part of the address is kept", async (_how, folder) => {
    const before = await posts();
    const from = w.fx.logged.length;
    const files = [fileItem(CANARY, folder, `file-${folder}`)];
    const answer = await call(w, writer, "create_draft", draft({ files }));
    expect([answer.data?.outcome, answer.data?.items?.[0]?.reason]).toEqual(["refused", "fetch_failed"]);
    expect([fetched.length, await posts()]).toEqual([1, before]);
    expect(leaks(await kept(answer.body, from), SPELLINGS)).toEqual([]);
  });

  it("S the same call after processing, with a new download_url and the same file_id, fetches nothing again and writes one draft", async () => {
    image = await png(17, 17);
    const before = await posts();
    const args = draft({ files: [{ ...fileItem("first"), file_id: "file-item-2" }] });
    const first = await call(w, writer, "create_draft", args);
    expect([first.data?.outcome, first.data?.items?.[0]?.state, await posts()]).toEqual([
      "refused",
      "processing",
      before,
    ]);
    await processUploaded();
    const again = await call(w, writer, "create_draft", {
      ...args,
      files: [{ ...fileItem("second"), file_id: "file-item-2" }],
    });
    expect([again.data?.outcome, fetched.length, await posts()]).toEqual(["drafted", 1, before + 1]);
  }, 90_000);
});
