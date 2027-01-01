import { randomUUID } from "node:crypto";
import { manifestSchema } from "@shoutory/provider-sdk/manifest";
import { fixtureOAuthManifest } from "@shoutory/testkit/fixture-oauth/manifest";
import { createFixtureAdapter } from "@shoutory/testkit/fixture-provider/adapter";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fillPools } from "../../src/jobs/evergreen-fill.js";
import { expandRecurrences } from "../../src/jobs/recurrence-expand.js";
import { fetchDueFeeds } from "../../src/jobs/rss-fetch.js";
import { createLogger } from "../../src/logging/logger.js";
import { drainImport } from "../support/import-drain.js";
import { call, idemKey, type McpWorld, startMcpWorld, tokenFor } from "../support/mcp-world.js";
import {
  createPost,
  editorHeaders,
  ifMatch,
  type Made,
  type Mark,
  marked,
  markedPost,
  marksOf,
  plantMark,
  seedAnswer,
} from "../support/provenance-world.js";
import { dataOf, plantPost, postsPath, send, variantOf } from "../support/public-posts-world.js";
import { seedChannel } from "../support/tenancy.js";
import { versionRead } from "../support/version-read.js";
import { WEB } from "./auth/harness.js";

// Every road a version takes keeps, computes or never makes the mark: one case a road.
const manifest = manifestSchema.parse({
  ...fixtureOAuthManifest,
  providerDefault: { max_length: 280, sensitive: false, tag: "x" },
});
const providers = {
  fixture_oauth: {
    adapter: createFixtureAdapter({ baseUrl: "http://127.0.0.1:1", clientId: "c" }),
    manifest,
  },
};
const LONG_URL = "https://news.example.test/articles/2026/12/a-very-long-article-title?ref=home";

let w: McpWorld;
beforeAll(async () => {
  w = await startMcpWorld({
    shortenerFetch: async () => ({
      url: "https://sho.example.test/v1/shorten",
      status: 200,
      headers: { "content-type": "application/json" },
      body: new TextEncoder().encode(JSON.stringify({ link: "https://sho.example.test/ab12" })),
    }),
  });
}, 60_000);
afterAll(() => w.fx.close());

const base = () => `/api/v1/workspaces/${w.wsA}`;
const logger = () => createLogger({ secrets: [], stream: { write: (line) => void w.fx.logged.push(line) } });
const post = async (path: string, body: unknown = {}, headers: Record<string, string> = editorHeaders(w)) =>
  send(w, "POST", path, { body, headers: { ...(await versionRead(w.fx, path)), ...headers } });
const made = async (answer: Response, status: number) => {
  expect(answer.status).toBe(status);
  return dataOf(answer);
};
const rows = async (sql: string, params: unknown[] = []) =>
  (await w.fx.admin((client) => client.query(sql, params))).rows;
const postsOfOrigin = (origin: string) =>
  rows("SELECT id FROM app.posts WHERE workspace_id = $1 AND origin = $2 ORDER BY created_at, id", [
    w.wsA,
    origin,
  ]);
const somePart = (mark: Mark): Mark => ({ ...mark, level: "some" });
const autosave = (source: Made, text: string, extra: object = {}) =>
  send(w, "PATCH", postsPath(w.wsA, `/${source.post}`), {
    headers: ifMatch(w, source.version),
    body: { draft: { variants: [{ ...variantOf(w.channel, text), ...extra }] } },
  });

// A marked post that went out `daysAgo` days ago on the world's channel.
async function publishedMarked(daysAgo: number) {
  const source = await markedPost(w, { text: `evergreen ${randomUUID()}` });
  await rows(
    `UPDATE app.post_variants SET schedule_state = 'settled', frozen_version_id = $2,
       local_due = (now() - make_interval(days => $3))::timestamp, due_tz = 'UTC',
       due_at = now() - make_interval(days => $3), published_at = now() - make_interval(days => $3)
     WHERE post_id = $1`,
    [source.post, source.version, daysAgo],
  );
  await rows(
    "UPDATE app.posts SET status = 'published', published_at = now() - make_interval(days => $2) WHERE id = $1",
    [source.post, daysAgo],
  );
  return source;
}

interface Road {
  road: string;
  run: () => Promise<[got: unknown, expected: unknown]>;
}

const carried: Road[] = [
  {
    road: "a new post from an accepted answer",
    run: async () => {
      const answer = await seedAnswer(w, "written by the helper");
      const source = await createPost(w, [
        { ...variantOf(w.channel, "written by the helper"), ai_assisted: { generation_ids: [answer] } },
      ]);
      return [await marksOf(w, source.post), marked({ level: "full", generation_ids: [answer] })];
    },
  },
  {
    road: "autosave of a changed text",
    run: async () => {
      const source = await markedPost(w);
      await made(await autosave(source, "changed"), 200);
      return [await marksOf(w, source.post), marked(somePart(source.mark))];
    },
  },
  {
    road: "saving a version",
    run: async () => {
      const source = await markedPost(w);
      const answer = await send(w, "POST", postsPath(w.wsA, `/${source.post}/save`), {
        headers: ifMatch(w, source.version),
        body: { draft: { variants: [variantOf(w.channel, "saved by hand")] } },
      });
      await made(answer, 200);
      return [await marksOf(w, source.post), marked(somePart(source.mark))];
    },
  },
  {
    road: "restoring an older version",
    run: async () => {
      const source = await markedPost(w);
      const changed = await made(await autosave(source, "changed before the restore"), 200);
      const restored = await post(
        postsPath(w.wsA, `/${source.post}/versions/${source.version}/restore`),
        {},
        ifMatch(w, changed.version_id as string),
      );
      await made(restored, 201);
      return [await marksOf(w, source.post), marked(source.mark)];
    },
  },
  {
    road: "an edit of a published post",
    run: async () => {
      const source = await plantPost(w, "published");
      const mark: Mark = { level: "full", generation_ids: [randomUUID()] };
      await plantMark(w, source.post, mark, [w.channel]);
      const answer = await post(
        postsPath(w.wsA, `/${source.post}/edit`),
        { draft: { variants: [variantOf(w.channel, "edited after it went out")] } },
        { ...editorHeaders(w), "if-match": `"${source.version}"` },
      );
      await made(answer, 200);
      return [await marksOf(w, source.post), marked(somePart(mark))];
    },
  },
  {
    road: "reading the post",
    run: async () => {
      const source = await markedPost(w);
      // The read takes the variant's own column, which only a write through the server fills.
      await made(await autosave(source, "read back"), 200);
      const read = await made(
        await send(w, "GET", postsPath(w.wsA, `/${source.post}`), { headers: { cookie: w.editor.cookie } }),
        200,
      );
      const variants = read.variants as { ai_assisted?: Mark }[];
      return [variants.map((variant) => variant.ai_assisted), [somePart(source.mark)]];
    },
  },
  {
    road: "shortening the links at schedule time",
    run: async () => {
      await made(
        await send(w, "PUT", `${base()}/link-shortener`, {
          headers: { cookie: w.owner.cookie },
          body: { endpoint: "https://sho.example.test/v1/shorten", key: "short-key-1" },
        }),
        200,
      );
      const source = await markedPost(w, { text: `Read ${LONG_URL} now` });
      await made(
        await post(postsPath(w.wsA, `/${source.post}/schedule`), { local_due: "2099-01-05T09:00" }),
        200,
      );
      return [await marksOf(w, source.post), marked(source.mark)];
    },
  },
  {
    road: "applying a comment's suggestion",
    run: async () => {
      const source = await markedPost(w);
      const comment = await post(`${base()}/posts/${source.post}/comments`, {
        version_id: source.version,
        anchor: { variant: { channel_id: w.channel, locale: null }, start: 0, end: 5, quote: "hello" },
        visibility: "team",
        body: "another word",
        suggestion: { replacement: "howdy" },
      });
      const id = (await dataOf(comment)).id as string;
      const applied = await post(`${base()}/comments/${id}/apply`, undefined, {
        ...editorHeaders(w),
        "if-match": `"${source.version}"`,
      });
      await made(applied, 200);
      return [await marksOf(w, source.post), marked(somePart(source.mark))];
    },
  },
  {
    road: "duplicating a post",
    run: async () => {
      const source = await markedPost(w);
      const copy = await made(await post(postsPath(w.wsA, `/${source.post}/duplicate`)), 201);
      return [await marksOf(w, copy.id as string), marked(source.mark)];
    },
  },
  {
    road: "duplicating where a channel cannot be reached",
    run: async () => {
      const gone = await seedChannel(w.fx, w.wsA, "connected", `gone-${randomUUID()}`, "fixture_oauth");
      const source = await markedPost(w, { channels: [w.channel, gone] });
      await rows("UPDATE app.channels SET connection_state = 'disconnected' WHERE id = $1", [gone]);
      const copy = await made(await post(postsPath(w.wsA, `/${source.post}/duplicate`)), 201);
      return [await marksOf(w, copy.id as string), marked(source.mark)];
    },
  },
  {
    road: "writing in the description a media file was left without",
    run: async () => {
      const [asset] = await rows(
        `INSERT INTO app.media_assets (id, workspace_id, object_key, file_name, mime, byte_size, state, sha256,
           source, created_by)
         SELECT id, $1::uuid, 'ws/' || $1::text || '/' || id || '/1/original', 'one.png', 'image/png', 10, 'ready',
           sha256(id::text::bytea), 'upload', $2 FROM (SELECT uuidv7() AS id) AS new RETURNING id`,
        [w.wsA, w.editor.id],
      );
      // A file is usable once its stripped copy is ready.
      await rows(
        `INSERT INTO app.media_derivatives (id, workspace_id, media_id, profile, object_key, state, sha256, byte_size)
         VALUES (uuidv7(), $1::uuid, $2::uuid, 'stripped', 'ws/' || $1::text || '/' || $2::text || '/1/stripped',
           'ready', sha256('stripped'), 10)`,
        [w.wsA, asset?.id],
      );
      const source = await markedPost(w);
      const answer = await autosave(source, "hello", {
        post_type: "image",
        media: [{ media_id: asset?.id, crop: null }],
      });
      await made(answer, 200);
      // The text is the same, so the level stays.
      return [await marksOf(w, source.post), marked(source.mark)];
    },
  },
  {
    road: "saving a template and applying it",
    run: async () => {
      const source = await markedPost(w);
      const template = await made(
        await post(`${base()}/templates`, {
          name: `road-${randomUUID()}`,
          post_id: source.post,
          draft: {
            variants: [
              { ...variantOf(w.channel), ai_assisted: { generation_ids: source.mark.generation_ids } },
            ],
          },
        }),
        201,
      );
      const applied = await made(await post(`${base()}/templates/${template.id}/apply`), 201);
      return [await marksOf(w, applied.id as string), marked(source.mark)];
    },
  },
  {
    road: "the MCP edit tool",
    run: async () => {
      const source = await markedPost(w);
      const token = await tokenFor(w, w.editor, [w.wsA], ["drafts:create", "posts:read"]);
      const answer = await call(w, token, "update_post", {
        workspace_id: w.wsA,
        idempotency_key: idemKey("road"),
        post_id: source.post,
        version_id: source.version,
        text: "rewritten by an agent",
      });
      expect(answer.error).toBeUndefined();
      return [await marksOf(w, source.post), marked(somePart(source.mark))];
    },
  },
  {
    road: "a recurrence",
    run: async () => {
      const source = await markedPost(w);
      const [rule] = await rows(
        `INSERT INTO app.recurrence_rules (workspace_id, template_post_id, name, rule, local_time, tz, starts_on,
           created_by)
         VALUES ($1, $2, 'Daily', 'FREQ=DAILY', '09:00', 'UTC', current_date + 1, $3) RETURNING id`,
        [w.wsA, source.post, w.editor.id],
      );
      await expandRecurrences({
        pool: w.fx.db.pool("worker"),
        logger: logger(),
        margins: { fixture_oauth: 300 },
        now: () => new Date(),
      });
      const [first] = await rows(
        "SELECT id FROM app.posts WHERE recurrence_rule_id = $1 ORDER BY occurrence_local LIMIT 1",
        [rule?.id],
      );
      expect(first).toBeDefined();
      return [await marksOf(w, first?.id), marked(source.mark)];
    },
  },
  {
    road: "an evergreen refill",
    run: async () => {
      const source = await publishedMarked(60);
      const [queue] = await rows(
        "INSERT INTO app.queues (workspace_id, name, tz) VALUES ($1, 'road-queue', 'UTC') RETURNING id",
        [w.wsA],
      );
      await rows("INSERT INTO app.queue_channels (workspace_id, queue_id, channel_id) VALUES ($1, $2, $3)", [
        w.wsA,
        queue?.id,
        w.channel,
      ]);
      await rows(
        `INSERT INTO app.queue_slots (workspace_id, queue_id, weekday, local_time)
         SELECT $1, $2, d, '09:00' FROM generate_series(1, 7) AS d`,
        [w.wsA, queue?.id],
      );
      const [pool] = await rows(
        `INSERT INTO app.evergreen_pools (workspace_id, queue_id, min_gap_days, created_by)
         VALUES ($1, $2, 30, $3) RETURNING id`,
        [w.wsA, queue?.id, w.editor.id],
      );
      await rows(
        `INSERT INTO app.evergreen_items (workspace_id, pool_id, post_id, source_version_id, last_used_at)
         VALUES ($1, $2, $3, $4, now() - interval '60 days')`,
        [w.wsA, pool?.id, source.post, source.version],
      );
      await fillPools({
        pool: w.fx.db.pool("worker"),
        logger: logger(),
        limits: { windows: {}, margins: {} },
        now: () => new Date(),
      });
      const [first] = await postsOfOrigin("evergreen");
      expect(first).toBeDefined();
      return [await marksOf(w, first?.id), marked(source.mark)];
    },
  },
];

// Roads that build a new text with no help from AI. They pass before the feature exists, and stay that way after it.
const unmarked: Road[] = [
  {
    road: "an idea turned into a draft",
    run: async () => {
      const idea = await made(await post(`${base()}/ideas`, { title: "an idea", body: "" }), 201);
      const draft = await made(
        await post(`${base()}/ideas/${idea.id}/convert`, { channel_ids: [w.channel] }),
        201,
      );
      return [await marksOf(w, draft.id as string), marked(null)];
    },
  },
  {
    road: "a draft an app makes over MCP",
    run: async () => {
      const token = await tokenFor(w, w.editor, [w.wsA], ["drafts:create", "posts:read"]);
      const answer = await call(w, token, "create_draft", {
        workspace_id: w.wsA,
        idempotency_key: idemKey("new"),
        channel_ids: [w.channel],
        text: "made by an app",
      });
      expect(answer.error).toBeUndefined();
      return [await marksOf(w, answer.data?.post_id as string), marked(null)];
    },
  },
  {
    road: "an imported file",
    run: async () => {
      const text = `channels,local_date,local_time,text\n${w.channel},2031-06-01,09:00,from a file`;
      const upload = await w.fx.app.request(
        `${base()}/imports?file_name=road.csv`,
        {
          method: "PUT",
          headers: {
            ...WEB,
            cookie: w.editor.cookie,
            "content-type": "text/csv; charset=utf-8",
            "content-length": String(Buffer.byteLength(text)),
          },
          body: text,
        },
        { incoming: { socket: { remoteAddress: "192.0.2.10" } } },
      );
      const job = (await made(upload, 201)).id as string;
      for (const [step, body] of [
        ["validate", {}],
        ["commit", { mode: "drafts" }],
      ] as const) {
        await post(`${base()}/imports/${job}/${step}`, step === "commit" ? body : undefined);
        await drainImport(w.fx, { providers }, job);
      }
      const [draft] = await postsOfOrigin("csv");
      expect(draft).toBeDefined();
      return [await marksOf(w, draft?.id), marked(null)];
    },
  },
  {
    road: "a draft made from a feed item",
    run: async () => {
      const [feed] = await rows(
        "INSERT INTO app.rss_feeds (workspace_id, url, created_by) VALUES ($1, $2, $3) RETURNING id",
        [w.wsA, "https://road.example.test/rss", w.owner.id],
      );
      await rows(
        "INSERT INTO app.rss_feed_channels (workspace_id, feed_id, channel_id) VALUES ($1, $2, $3)",
        [w.wsA, feed?.id, w.channel],
      );
      const read = (items: string) =>
        fetchDueFeeds({
          pool: w.fx.db.pool("worker"),
          logger: logger(),
          getFeed: async () => ({
            url: "https://road.example.test/rss",
            status: 200,
            headers: { "content-type": "application/rss+xml" },
            body: new TextEncoder().encode(
              `<?xml version="1.0"?><rss version="2.0"><channel><title>T</title>${items}</channel></rss>`,
            ),
          }),
          now: () => new Date(),
          manifestDigests: { fixture_oauth: "digest" },
          providers: { fixture_oauth: { manifest } },
        });
      await read("");
      await rows(
        "UPDATE app.rss_feeds SET next_fetch_at = now() - interval '1 second', claimed_until = NULL WHERE id = $1",
        [feed?.id],
      );
      await read("<item><title>News</title><guid>road-1</guid></item>");
      const [draft] = await postsOfOrigin("rss");
      expect(draft).toBeDefined();
      return [await marksOf(w, draft?.id), marked(null)];
    },
  },
];

describe("provenance survives every road of the map", () => {
  it.each(carried)("keeps it through $road", async ({ run }) => {
    const [got, expected] = await run();
    expect(got).toEqual(expected);
  });

  it.each(unmarked)("puts no mark on $road", async ({ run }) => {
    const [got, expected] = await run();
    expect(got).toEqual(expected);
  });
});

describe("the posts CSV export", () => {
  it.each([
    ["en", "the AI mark"],
    ["ar", "علامة الذكاء الاصطناعي"],
  ])(
    "keeps two channels with one text and different marks on one row, and says in %s what it left out",
    async (language, words) => {
      const second = await seedChannel(w.fx, w.wsA, "connected", `csv-${randomUUID()}`, "fixture_oauth");
      const text = `exported ${randomUUID()}`;
      const source = await createPost(w, [variantOf(w.channel, text), variantOf(second, text)]);
      await plantMark(w, source.post, { level: "full", generation_ids: [randomUUID()] }, [w.channel]);
      // The copy is a write through the server, so it holds the mark wherever the export reads it.
      const copy = await made(await post(postsPath(w.wsA, `/${source.post}/duplicate`)), 201);
      await rows("UPDATE app.posts SET deleted_at = now() WHERE id = $1", [source.post]);
      expect(copy.id).toBeDefined();
      const answer = await send(w, "GET", `${base()}/posts-csv?language=${language}`, {
        headers: { cookie: w.viewer.cookie },
      });
      expect(answer.status).toBe(200);
      const lines = (await answer.text()).split("\n").filter((line) => line.includes(text));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain(words);
    },
  );
});
