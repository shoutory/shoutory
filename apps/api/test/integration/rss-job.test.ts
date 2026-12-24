import { SealedSecret } from "@shoutory/core/crypto";
import type { EgressRequest, EgressResponse } from "@shoutory/provider-sdk/egress";
import { manifestSchema } from "@shoutory/provider-sdk/manifest";
import { fixtureOAuthManifest } from "@shoutory/testkit/fixture-oauth/manifest";
import { createFixtureAdapter } from "@shoutory/testkit/fixture-provider/adapter";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { fetchDueFeeds } from "../../src/jobs/rss-fetch.js";
import { createLogger } from "../../src/logging/logger.js";
import {
  addWorkspaceMember,
  seedChannel,
  seedOrganization,
  seedWorkspace,
  signedUser,
} from "../support/tenancy.js";
import { type Fixture, PEPPER, startFixture } from "./auth/harness.js";

// The feed job end to end against a feed served by a stub: what the first run keeps, what a later run drafts, what an
// unchanged document costs, and that one feed's failure leaves the next one recorded.
const manifest = manifestSchema.parse({
  ...fixtureOAuthManifest,
  providerDefault: { max_length: 280, sensitive: false, tag: "x" },
});
let fx: Fixture;
let ws: string;
let owner: string;
let channel: string;

beforeAll(async () => {
  fx = await startFixture({
    channels: {
      providers: {
        fixture_oauth: {
          adapter: createFixtureAdapter({ baseUrl: "http://127.0.0.1:1", clientId: "c" }),
          manifest,
        },
      },
      fetch,
      pepper: new SealedSecret(PEPPER),
    },
  });
  const founder = await signedUser(fx, "feed-job-org");
  owner = founder.id;
  ws = await seedWorkspace(fx, await seedOrganization(fx, founder.id));
  await addWorkspaceMember(fx, ws, owner, "owner");
  channel = await seedChannel(fx, ws, "connected", "feed-job-c1", "fixture_oauth");
});
afterAll(() => fx.close());
afterEach(() =>
  fx.admin(async (client) => {
    await client.query("DELETE FROM app.rss_items WHERE workspace_id = $1", [ws]);
    await client.query("DELETE FROM app.rss_feed_channels WHERE workspace_id = $1", [ws]);
    await client.query("DELETE FROM app.rss_feeds WHERE workspace_id = $1", [ws]);
    await client.query(
      "DELETE FROM app.post_variants WHERE post_id IN (SELECT id FROM app.posts WHERE origin = 'rss')",
    );
    await client.query("UPDATE app.posts SET current_version_id = NULL WHERE origin = 'rss'");
    await client.query(
      "DELETE FROM app.post_versions WHERE post_id IN (SELECT id FROM app.posts WHERE origin = 'rss')",
    );
    await client.query("DELETE FROM app.posts WHERE origin = 'rss'");
  }),
);

const entry = (n: number, extra = "") =>
  `<item><title>Item ${n}</title><link>https://a.example.test/${n}?utm_source=x</link><guid>g${n}</guid>${extra}</item>`;
const document = (...items: string[]) =>
  `<?xml version="1.0"?><rss version="2.0"><channel><title>T</title>${items.join("")}</channel></rss>`;
const reply =
  (body: string, headers: Record<string, string> = {}, status = 200) =>
  async (): Promise<EgressResponse> => ({
    url: "https://a.example.test/rss",
    status,
    headers: { "content-type": "application/rss+xml", ...headers },
    body: new TextEncoder().encode(body),
  });

const logger = () => createLogger({ secrets: [], stream: { write: (line) => void fx.logged.push(line) } });
const run = (
  getFeed: (request: EgressRequest) => Promise<EgressResponse>,
  manifestDigests: Record<string, string> = { fixture_oauth: "digest" },
) =>
  fetchDueFeeds({
    pool: fx.db.pool("worker"),
    logger: logger(),
    getFeed,
    now: () => new Date(),
    manifestDigests,
    providers: { fixture_oauth: { manifest } },
  });

async function addFeed(url: string): Promise<string> {
  return fx.admin(async (client) => {
    const made = await client.query(
      "INSERT INTO app.rss_feeds (workspace_id, url, created_by) VALUES ($1, $2, $3) RETURNING id",
      [ws, url, owner],
    );
    await client.query(
      "INSERT INTO app.rss_feed_channels (workspace_id, feed_id, channel_id) VALUES ($1, $2, $3)",
      [ws, made.rows[0].id, channel],
    );
    return made.rows[0].id as string;
  });
}
const due = (feed: string) =>
  fx.admin((client) =>
    client.query(
      "UPDATE app.rss_feeds SET next_fetch_at = now() - interval '1 second', claimed_until = NULL WHERE id = $1",
      [feed],
    ),
  );
const feedRow = async (feed: string) =>
  (await fx.admin((client) => client.query("SELECT * FROM app.rss_feeds WHERE id = $1", [feed]))).rows[0];
const drafts = async () =>
  (
    await fx.admin((client) =>
      client.query(
        `SELECT v.text, p.status FROM app.posts p JOIN app.post_variants v ON v.workspace_id = p.workspace_id AND v.post_id = p.id
         WHERE p.origin = 'rss' ORDER BY v.text`,
      ),
    )
  ).rows;

describe("a feed read by the job", () => {
  it("keeps the first run as seen, then drafts only what is new with the tracking dropped from the link", async () => {
    const feed = await addFeed("https://job-one.example.test/rss");
    await run(reply(document(entry(1))));
    expect(await drafts()).toEqual([]);
    expect((await feedRow(feed)).last_fetched_at).not.toBeNull();
    await due(feed);
    await run(reply(document(entry(2), entry(1))));
    expect(await drafts()).toEqual([{ text: "Item 2\nhttps://a.example.test/2", status: "draft" }]);
    expect((await feedRow(feed)).last_counts).toEqual({ created: 1, failed: 0, listed: 2 });
  });

  it("records an item with neither a title nor a link once and never drafts it", async () => {
    const feed = await addFeed("https://job-empty.example.test/rss");
    await run(reply(document()));
    await due(feed);
    await run(reply(document("<item><guid>only-a-guid</guid></item>", entry(3))));
    await due(feed);
    await run(reply(document("<item><guid>only-a-guid</guid></item>", entry(3))));
    expect(await drafts()).toEqual([{ text: "Item 3\nhttps://a.example.test/3", status: "draft" }]);
    const items = await fx.admin((client) =>
      client.query(
        "SELECT skip_reason FROM app.rss_items WHERE feed_id = $1 ORDER BY skip_reason NULLS LAST",
        [feed],
      ),
    );
    expect(items.rows).toEqual([{ skip_reason: "no_content" }, { skip_reason: null }]);
  });

  it("sends the stored validators and counts a 304 as a success that keeps the validators", async () => {
    const feed = await addFeed("https://job-304.example.test/rss");
    await run(reply(document(entry(1)), { etag: '"e1"', "last-modified": "Sun, 01 Jan 2051 00:00:00 GMT" }));
    await due(feed);
    let sent: Record<string, string> | undefined;
    await run(async (request) => {
      sent = request.headers as Record<string, string>;
      return reply("", {}, 304)();
    });
    expect([sent?.["if-none-match"], sent?.["if-modified-since"]]).toEqual([
      '"e1"',
      "Sun, 01 Jan 2051 00:00:00 GMT",
    ]);
    expect(await feedRow(feed)).toMatchObject({ failures: 0, last_status: "not_modified", etag: '"e1"' });
  });
});

describe("what the job claims and what it survives", () => {
  it("reads a feed whose lease expired and skips one whose lease is live", async () => {
    const live = await addFeed("https://job-live.example.test/rss");
    const lapsed = await addFeed("https://job-lapsed.example.test/rss");
    await fx.admin((client) =>
      client.query(
        "UPDATE app.rss_feeds SET next_fetch_at = now() - interval '1 second', claimed_until = now() + CASE WHEN id = $1 THEN interval '1 minute' ELSE interval '-1 minute' END, claim_token = gen_random_uuid() WHERE id IN ($1, $2)",
        [live, lapsed],
      ),
    );
    const seen: string[] = [];
    await run(async (request) => {
      seen.push(request.url);
      return reply(document())();
    });
    expect(seen).toEqual(["https://job-lapsed.example.test/rss"]);
  });

  it("records the feeds that can be read when one cannot, then reports the failure", async () => {
    const broken = await addFeed("https://job-broken.example.test/rss");
    const fine = await addFeed("https://job-fine.example.test/rss");
    await expect(
      run(async (request) => {
        if (request.url.includes("broken")) throw new Error("a defect that is not an egress failure");
        return reply(document(entry(1)))();
      }),
    ).rejects.toThrow("some feeds could not be recorded");
    expect((await feedRow(fine)).last_status).toBe("ok");
    expect((await feedRow(broken)).last_status).toBeNull();
  });
});

describe("what the job cannot record", () => {
  const withLink = (link: string) =>
    `<item><title>Odd link</title><link>${link}</link><guid>odd</guid></item>`;
  const TRIGGERS: [string, string][] = [
    ["a control character", "https://a.example.test/x\u0007y"],
    ["a normal form over 2048 characters", `https://a.example.test/${"ü".repeat(800)}`],
  ];
  it.each(TRIGGERS)(
    "a link with %s counts as no link: the item is drafted from its title alone",
    async (_what, link) => {
      const feed = await addFeed(`https://job-link-${Math.random().toString(16).slice(2)}.example.test/rss`);
      await run(reply(document()));
      await due(feed);
      await run(reply(document(withLink(link))));
      expect(await drafts()).toEqual([{ text: "Odd link", status: "draft" }]);
      expect(await feedRow(feed)).toMatchObject({ failures: 0, last_status: "ok" });
    },
  );

  it("on a stop reads no feed past the group it is reading", async () => {
    for (let n = 0; n < 6; n++) await addFeed(`https://job-stop-${n}.example.test/rss`);
    const closing = new AbortController();
    let read = 0;
    const answer = reply(document());
    await fetchDueFeeds({
      pool: fx.db.pool("worker"),
      logger: logger(),
      getFeed: async () => {
        read += 1;
        closing.abort();
        return answer();
      },
      now: () => new Date(),
      manifestDigests: { fixture_oauth: "digest" },
      providers: { fixture_oauth: { manifest } },
      closing: closing.signal,
    });
    // Five feeds are read side by side; the sixth is left to a later run.
    expect(read).toBe(5);
  });

  it("a result that cannot be recorded ends as a failure of its own and logs the feed and the class only", async () => {
    const feed = await addFeed("https://job-record.example.test/rss");
    await run(reply(document()));
    await due(feed);
    fx.logged.length = 0;
    await run(reply(document(entry(1))), { fixture_oauth: "" });
    expect(await feedRow(feed)).toMatchObject({ failures: 1, last_status: "record_failed" });
    expect(await drafts()).toEqual([]);
    const logged = fx.logged.join("\n");
    expect(logged).toContain(feed);
    expect(logged).toContain("errorClass");
    expect(logged).not.toMatch(/"err"|too_small|manifestDigest/);
  });
});
