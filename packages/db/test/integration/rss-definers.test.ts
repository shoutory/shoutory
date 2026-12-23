import { createHash, randomUUID } from "node:crypto";
import type { Client } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import type { TenantCtx } from "../../src/context/with-tenant.js";
import {
  cloneTemplate,
  readTestEnv,
  type TestDatabase,
  withAdminClient,
} from "../../src/testing/template.js";
import { asUser, OA, seedMembers, U, WA, WB } from "../support/members-seed.js";
import { holdThenRace, openTx } from "../support/race.js";

// A feed is seven definers over three tables. This file holds the security floor: who may call each, what a stale,
// foreign or late claim writes (nothing), that one item becomes one draft however often or however many times at
// once it is recorded, that a bad item marks only itself, and that a failure streak is announced once.
const env = readTestEnv();

let db: TestDatabase;
const admin = <T>(run: (client: Client) => Promise<T>) => withAdminClient(env, db.name, run);
const rows = (sql: string, params: unknown[] = []) =>
  admin(async (client) => (await client.query(sql, params)).rows);

const seat = (user: string, workspace: string): TenantCtx => ({
  ...asUser(user),
  organizationId: OA,
  workspaceIds: [workspace],
  writeWorkspaceId: workspace,
});
const EDITOR = seat(U.editor, WA);
const VIEWER = seat(U.viewer, WA);
const OUTSIDER = seat(U.bOwner, WB);
const PORTAL: TenantCtx = { principalKind: "portal", portalGrantId: randomUUID(), workspaceIds: [WA] };
const SERVICE: TenantCtx = {
  principalKind: "service",
  serviceKind: "api_key",
  principalId: randomUUID(),
  workspaceIds: [WA],
  writeWorkspaceId: WA,
};
const JOB: TenantCtx = { principalKind: "job", principalId: randomUUID(), jobPurpose: "maintenance" };
const LEDGER: TenantCtx = { principalKind: "job", principalId: randomUUID(), jobPurpose: "ledger" };

interface Answer {
  rows: Record<string, unknown>[];
  error: { code?: string; message?: string } | undefined;
}
async function exec(ctx: TenantCtx, sql: string, params: unknown[] = [], pool = "app"): Promise<Answer> {
  const client = await openTx(db.pool(pool as "app"), ctx);
  try {
    const answer = (await client.query(sql, params)).rows;
    await client.query("COMMIT");
    return { rows: answer, error: undefined };
  } catch (error) {
    return { rows: [], error: error as Answer["error"] };
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
}
async function mustRun(ctx: TenantCtx, sql: string, params: unknown[] = [], pool = "app") {
  const answer = await exec(ctx, sql, params, pool);
  if (answer.error) throw answer.error;
  return answer.rows;
}

const SAVE = "SELECT app.rss_feed_save($1, $2, $3, $4::uuid[]) AS id";
const PAUSE = "SELECT app.rss_feed_pause($1, $2, $3) AS version";
const RESUME = "SELECT app.rss_feed_resume($1, $2, $3) AS version";
const DELETE = "SELECT app.rss_feed_delete($1, $2) AS gone";
const CLAIM = "SELECT * FROM app.rss_feeds_claim($1)";
const RECORD = "SELECT * FROM app.record_feed_items($1, $2, $3, $4::jsonb)";
const FAILED = "SELECT app.rss_feed_failed($1, $2, $3, $4, $5::timestamptz) AS failures";
const CANDIDATES = "SELECT * FROM app.notice_candidates(100) WHERE kind = 'feed_failing'";
const RECIPIENTS = "SELECT user_id FROM app.notice_recipients($1, 'feed_failing', $2) ORDER BY user_id";

const hex = (label: string) => createHash("sha256").update(label).digest("hex");
const LATER = new Date(Date.now() + 3_600_000).toISOString();

let channelA = "";
let channelB = "";
const channelIn = async (workspace: string) =>
  (
    await rows(
      `INSERT INTO app.channels (workspace_id, provider_id, account_kind, provider_account_id, display_name, connection_state)
       VALUES ($1, 'rss-floor', 'profile', $2, $2, 'connected') RETURNING id`,
      [workspace, randomUUID()],
    )
  )[0]?.id as string;

beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
  await admin((client) => seedMembers(client));
  channelA = await channelIn(WA);
  channelB = await channelIn(WB);
});
afterAll(() => db.drop());
afterEach(async () => {
  await rows("DELETE FROM app.notifications WHERE kind = 'feed_failing'");
  await rows("UPDATE app.channels SET connection_state = 'connected'");
  await rows("UPDATE app.workspace_members SET status = 'active' WHERE workspace_id = $1 AND user_id = $2", [
    WA,
    U.editor,
  ]);
  await rows("DELETE FROM app.rss_items");
  await rows("DELETE FROM app.rss_feed_channels");
  await rows("DELETE FROM app.rss_feeds");
  await rows(
    "DELETE FROM app.post_variants WHERE post_id IN (SELECT id FROM app.posts WHERE origin = 'rss')",
  );
  await rows("UPDATE app.posts SET current_version_id = NULL WHERE origin = 'rss'");
  await rows(
    "DELETE FROM app.post_versions WHERE post_id IN (SELECT id FROM app.posts WHERE origin = 'rss')",
  );
  await rows("DELETE FROM app.posts WHERE origin = 'rss'");
});

const newFeed = async (url = `https://feed-${randomUUID()}.example.test/rss`) => {
  const [made] = await mustRun(EDITOR, SAVE, [WA, url, 60, [channelA]]);
  return made?.id as string;
};
// A feed that is past its baseline run, so a record posts what it is given.
const baselined = async (feed: string) =>
  rows("UPDATE app.rss_feeds SET last_fetched_at = now() WHERE id = $1", [feed]);
const claim = async (feed: string) => {
  await rows(
    "UPDATE app.rss_feeds SET next_fetch_at = now() - interval '1 second', claimed_until = NULL WHERE id = $1",
    [feed],
  );
  const claimed = await mustRun(JOB, CLAIM, [10], "worker");
  const mine = claimed.find((row) => row.id === feed);
  if (!mine) throw new Error("the feed was not claimed");
  return mine.claim_token as string;
};

const snapshotFor = (channel: string, text: string) => ({
  version: 1,
  draft: {
    variants: [
      { channel_id: channel, locale: null, post_type: "text", text, parts: [], settings: {}, media: [] },
    ],
  },
  resolved: {
    variants: [{ channel_id: channel, locale: null, settings: {} }],
    media: {},
    manifestDigest: { [channel]: "d" },
  },
});
const itemFor = (label: string, channel = channelA) => ({
  guid_hash: hex(label),
  link: `https://a.example.test/${label}`,
  link_norm: `https://a.example.test/${label}`,
  snapshot: snapshotFor(channel, label),
  snapshot_hash: hex(`snapshot-${label}`),
});
const resultOf = (items: unknown[], outcome = "fetched") =>
  JSON.stringify({ outcome, etag: null, last_modified: null, next_fetch_at: LATER, items });
const record = (feed: string, token: string, items: unknown[], ctx: TenantCtx = JOB, ws = WA) =>
  exec(ctx, RECORD, [ws, feed, token, resultOf(items)], "worker");

const draftCount = async () =>
  (await rows("SELECT count(*)::int AS n FROM app.posts WHERE origin = 'rss'"))[0]?.n as number;
const itemCount = async (feed: string) =>
  (await rows("SELECT count(*)::int AS n FROM app.rss_items WHERE feed_id = $1", [feed]))[0]?.n as number;
const stateOf = async (feed: string) =>
  (
    await rows("SELECT active, pause_reason, failures, notice_streak FROM app.rss_feeds WHERE id = $1", [
      feed,
    ])
  )[0];

describe("who may call the feed definers", () => {
  let feed = "";
  let token = "";
  beforeEach(async () => {
    feed = await newFeed();
    await baselined(feed);
    token = await claim(feed);
  });

  const MEMBER_CALLS: [string, string, () => unknown[]][] = [
    ["rss_feed_save", SAVE, () => [WA, "https://x.example.test/rss", 60, [channelA]]],
    ["rss_feed_pause", PAUSE, () => [WA, feed, 1]],
    ["rss_feed_resume", RESUME, () => [WA, feed, 1]],
    ["rss_feed_delete", DELETE, () => [WA, feed]],
  ];
  const MEMBER_REFUSED: [string, TenantCtx, string][] = [
    ["a viewer", VIEWER, "app"],
    ["an editor of another workspace", OUTSIDER, "app"],
    ["a portal contact", PORTAL, "app"],
    ["a service principal", SERVICE, "app"],
    ["the worker role", JOB, "worker"],
  ];
  const JOB_CALLS: [string, string, () => unknown[]][] = [
    ["rss_feeds_claim", CLAIM, () => [10]],
    ["record_feed_items", RECORD, () => [WA, feed, token, resultOf([itemFor("principal")])]],
    ["rss_feed_failed", FAILED, () => [WA, feed, token, "fetch_failed", LATER]],
  ];
  const JOB_REFUSED: [string, TenantCtx, string][] = [
    ["an editor", EDITOR, "app"],
    ["a portal contact", PORTAL, "app"],
    ["a service principal", SERVICE, "app"],
    ["an editor through the worker role", EDITOR, "worker"],
  ];
  const ALL = [
    ...MEMBER_CALLS.flatMap(([name, sql, params]) =>
      MEMBER_REFUSED.map(([who, ctx, pool]) => [name, who, ctx, pool, sql, params] as const),
    ),
    ...JOB_CALLS.flatMap(([name, sql, params]) =>
      JOB_REFUSED.map(([who, ctx, pool]) => [name, who, ctx, pool, sql, params] as const),
    ),
  ];
  it.each(ALL)("%s refuses %s and changes nothing", async (_name, _who, ctx, pool, sql, params) => {
    expect((await exec(ctx, sql, params(), pool)).error?.code).toBe("42501");
    expect(await stateOf(feed)).toMatchObject({ active: true, failures: 0 });
    expect(await draftCount()).toBe(0);
    expect(await itemCount(feed)).toBe(0);
  });
});

describe("what the definers answer for another workspace's ids", () => {
  it("refuses a feed id of another workspace the same way as a missing one", async () => {
    const theirs = (await mustRun(OUTSIDER, SAVE, [WB, "https://b.example.test/rss", 60, [channelB]]))[0]?.id;
    const refused = await exec(EDITOR, PAUSE, [WA, theirs, 1]);
    const missing = await exec(EDITOR, PAUSE, [WA, randomUUID(), 1]);
    expect(refused.error?.code).toBe("42501");
    expect(refused.error?.message).toBe(missing.error?.message);
    expect(await rows("SELECT active FROM app.rss_feeds WHERE id = $1", [theirs])).toEqual([
      { active: true },
    ]);
  });

  it("refuses a save that names another workspace's channel", async () => {
    const refused = await exec(EDITOR, SAVE, [WA, "https://c.example.test/rss", 60, [channelB]]);
    expect(refused.error?.code).toBe("42501");
    expect(
      (await rows("SELECT count(*)::int AS n FROM app.rss_feeds WHERE url LIKE 'https://c.example.test%'"))[0]
        ?.n,
    ).toBe(0);
  });
});

describe("what a claim token writes", () => {
  it("a stale token writes nothing after the lease was reclaimed", async () => {
    const feed = await newFeed();
    await baselined(feed);
    const stale = await claim(feed);
    const fresh = await claim(feed);
    expect(fresh).not.toBe(stale);
    expect((await record(feed, stale, [itemFor("stale-1")])).rows).toEqual([]);
    expect((await exec(JOB, FAILED, [WA, feed, stale, "fetch_failed", LATER], "worker")).rows).toEqual([]);
    expect(await draftCount()).toBe(0);
    expect(await stateOf(feed)).toMatchObject({ failures: 0 });
  });

  it("another feed's token writes nothing", async () => {
    const mine = await newFeed();
    const theirs = (await mustRun(OUTSIDER, SAVE, [WB, "https://b2.example.test/rss", 60, [channelB]]))[0]
      ?.id as string;
    await baselined(mine);
    await claim(mine);
    const foreign = await claim(theirs);
    expect((await record(mine, foreign, [itemFor("foreign-1")])).rows).toEqual([]);
    expect((await record(theirs, foreign, [itemFor("foreign-2", channelB)], JOB, WA)).rows).toEqual([]);
    expect(await draftCount()).toBe(0);
  });

  it.each([
    ["paused", "UPDATE app.rss_feeds SET active = false, pause_reason = NULL WHERE id = $1"],
    ["deleted", "DELETE FROM app.rss_feeds WHERE id = $1"],
  ])("a feed %s while it was being fetched takes neither items nor a failure", async (_state, change) => {
    const feed = await newFeed();
    await baselined(feed);
    const token = await claim(feed);
    await rows(change, [feed]);
    expect((await record(feed, token, [itemFor("late-1")])).rows).toEqual([]);
    expect((await exec(JOB, FAILED, [WA, feed, token, "fetch_failed", LATER], "worker")).rows).toEqual([]);
    expect(await draftCount()).toBe(0);
    expect(await itemCount(feed)).toBe(0);
  });
});

describe("one item makes one draft", () => {
  it("two records of one item at once make one post", async () => {
    const feed = await newFeed();
    await baselined(feed);
    const token = await claim(feed);
    const first = await openTx(db.pool("worker"), JOB);
    const second = await openTx(db.pool("worker"), JOB);
    const outcome = await holdThenRace(rows, first, second, (client) =>
      client.query(RECORD, [WA, feed, token, resultOf([itemFor("race-1")])]),
    );
    expect(outcome.secondError).toBeUndefined();
    expect(await draftCount()).toBe(1);
    expect(await itemCount(feed)).toBe(1);
  });

  it("one parsed set applied twice, and again after the lease was reclaimed, makes one draft per item", async () => {
    const feed = await newFeed();
    await baselined(feed);
    const first = await claim(feed);
    const items = [itemFor("twice-1"), itemFor("twice-2")];
    await mustRun(JOB, RECORD, [WA, feed, first, resultOf(items)], "worker");
    await mustRun(JOB, RECORD, [WA, feed, first, resultOf(items)], "worker");
    const second = await claim(feed);
    await mustRun(JOB, RECORD, [WA, feed, second, resultOf(items)], "worker");
    expect(await draftCount()).toBe(2);
    expect(await itemCount(feed)).toBe(2);
  });

  it("makes the draft with the feed's creator as author, origin rss and the item's variants", async () => {
    const feed = await newFeed();
    await baselined(feed);
    await mustRun(JOB, RECORD, [WA, feed, await claim(feed), resultOf([itemFor("shape-1")])], "worker");
    expect(
      await rows(
        `SELECT p.origin, p.status, p.author_kind, p.author_id, v.channel_id FROM app.rss_items i
         JOIN app.posts p ON p.workspace_id = i.workspace_id AND p.id = i.post_id
         JOIN app.post_variants v ON v.workspace_id = p.workspace_id AND v.post_id = p.id`,
      ),
    ).toEqual([
      { origin: "rss", status: "draft", author_kind: "user", author_id: U.editor, channel_id: channelA },
    ]);
  });
});

describe("what one fetch may post", () => {
  it("30 new items give 10 drafts and the other 20 are recorded as seen", async () => {
    const feed = await newFeed();
    await baselined(feed);
    const items = Array.from({ length: 30 }, (_, at) => itemFor(`many-${at}`));
    const [made] = await mustRun(JOB, RECORD, [WA, feed, await claim(feed), resultOf(items)], "worker");
    expect(made).toMatchObject({ created: 10 });
    expect(await draftCount()).toBe(10);
    expect(await itemCount(feed)).toBe(30);
  });

  it("the first run records every item as seen and posts none", async () => {
    const feed = await newFeed();
    const items = [itemFor("first-1"), itemFor("first-2")];
    await mustRun(JOB, RECORD, [WA, feed, await claim(feed), resultOf(items)], "worker");
    expect(await draftCount()).toBe(0);
    expect(await itemCount(feed)).toBe(2);
    expect(
      (await rows("SELECT last_fetched_at IS NOT NULL AS ran FROM app.rss_feeds WHERE id = $1", [feed]))[0],
    ).toEqual({ ran: true });
  });

  it("an item whose draft cannot be made is recorded with a reason, leaves no half post and spares the others", async () => {
    const feed = await newFeed();
    await baselined(feed);
    const items = [itemFor("good-1"), itemFor("bad-1", channelB), itemFor("good-2")];
    const [made] = await mustRun(JOB, RECORD, [WA, feed, await claim(feed), resultOf(items)], "worker");
    expect(made).toMatchObject({ created: 2, failed: 1 });
    expect(await draftCount()).toBe(2);
    expect(
      (
        await rows(
          "SELECT skip_reason IS NOT NULL AS reasoned, post_id IS NULL AS bare FROM app.rss_items WHERE guid_hash = $1",
          [Buffer.from(hex("bad-1"), "hex")],
        )
      )[0],
    ).toEqual({ reasoned: true, bare: true });
    expect(
      (
        await rows(
          "SELECT count(*)::int AS n FROM app.post_versions v WHERE NOT EXISTS (SELECT 1 FROM app.posts p WHERE p.id = v.post_id)",
        )
      )[0]?.n,
    ).toBe(0);
  });
});

const failOnce = async (feed: string) => {
  const token = await claim(feed);
  return mustRun(JOB, FAILED, [WA, feed, token, "fetch_failed", LATER], "worker");
};
const candidates = () => mustRun(LEDGER, CANDIDATES, [], "worker");
const announce = (feed: string, level: string) =>
  mustRun(
    LEDGER,
    "SELECT app.notice_create($1, $2, 'feed_failing', $3, $4, '{\"name\":\"feed.example.test\"}'::jsonb) AS made",
    [WA, U.editor, feed, level],
    "worker",
  );

describe("a feed that keeps failing", () => {
  it("announces the fifth failure once, and the next streak again after a success", async () => {
    const feed = await newFeed();
    await baselined(feed);
    for (let at = 0; at < 4; at += 1) await failOnce(feed);
    expect(await candidates()).toEqual([]);
    await failOnce(feed);
    expect(await candidates()).toMatchObject([{ kind: "feed_failing", subject_id: feed, level: "s0" }]);
    expect(await announce(feed, "s0")).toEqual([{ made: true }]);
    await failOnce(feed);
    expect(await candidates()).toEqual([]);
    await mustRun(JOB, RECORD, [WA, feed, await claim(feed), resultOf([])], "worker");
    expect(await stateOf(feed)).toMatchObject({ failures: 0, notice_streak: 1 });
    for (let at = 0; at < 5; at += 1) await failOnce(feed);
    expect(await candidates()).toMatchObject([{ kind: "feed_failing", subject_id: feed, level: "s1" }]);
  });

  it("a 304 ends a streak the same way and a short streak leaves the key alone", async () => {
    const feed = await newFeed();
    await baselined(feed);
    for (let at = 0; at < 5; at += 1) await failOnce(feed);
    await mustRun(JOB, RECORD, [WA, feed, await claim(feed), resultOf([], "not_modified")], "worker");
    expect(await stateOf(feed)).toMatchObject({ failures: 0, notice_streak: 1 });
    for (let at = 0; at < 3; at += 1) await failOnce(feed);
    await mustRun(JOB, RECORD, [WA, feed, await claim(feed), resultOf([])], "worker");
    expect(await stateOf(feed)).toMatchObject({ failures: 0, notice_streak: 1 });
  });
});

describe("a feed that has no channel or author to post for", () => {
  it("pauses a feed with no connected channel as channels_unavailable, announces it once, and a resume starts a new streak", async () => {
    const feed = await newFeed();
    await baselined(feed);
    await rows("UPDATE app.channels SET connection_state = 'disconnected' WHERE id = $1", [channelA]);
    await mustRun(JOB, RECORD, [WA, feed, await claim(feed), resultOf([itemFor("none-1")])], "worker");
    expect(await stateOf(feed)).toMatchObject({ active: false, pause_reason: "channels_unavailable" });
    expect(await draftCount()).toBe(0);
    expect(await candidates()).toMatchObject([{ subject_id: feed, level: "s0" }]);
    await announce(feed, "s0");
    expect(await candidates()).toEqual([]);
    await rows("UPDATE app.channels SET connection_state = 'connected' WHERE id = $1", [channelA]);
    const version = (await rows("SELECT version FROM app.rss_feeds WHERE id = $1", [feed]))[0]?.version;
    await mustRun(EDITOR, RESUME, [WA, feed, version]);
    expect(await stateOf(feed)).toMatchObject({ active: true, pause_reason: null, notice_streak: 1 });
  });
});

describe("a feed whose creator the server admin suspended", () => {
  const suspended = async (run: () => Promise<void>) => {
    await rows('UPDATE auth."user" SET suspended_at = now() WHERE id = $1', [U.editor]);
    try {
      await run();
    } finally {
      await rows('UPDATE auth."user" SET suspended_at = NULL WHERE id = $1', [U.editor]);
    }
  };

  it("pauses a feed whose creator the server admin suspended and drafts nothing", async () => {
    const feed = await newFeed();
    await baselined(feed);
    const before = await draftCount();
    await suspended(async () => {
      await mustRun(JOB, RECORD, [WA, feed, await claim(feed), resultOf([itemFor("barred-1")])], "worker");
    });
    expect(await stateOf(feed)).toMatchObject({ active: false, pause_reason: "author_unavailable" });
    expect(await draftCount()).toBe(before);
  });

  it("sends the notice of a suspended creator's feed to the Owners and Admins instead", async () => {
    const feed = await newFeed();
    await suspended(async () => {
      const told = (await mustRun(LEDGER, RECIPIENTS, [WA, feed], "worker")).map((row) => row.user_id);
      expect(told).not.toContain(U.editor);
      expect(told.length).toBeGreaterThanOrEqual(3);
    });
  });
});

describe("a feed whose creator left", () => {
  it("pauses a feed whose creator left as author_unavailable and drafts nothing", async () => {
    const feed = await newFeed();
    await baselined(feed);
    await rows(
      "UPDATE app.workspace_members SET status = 'suspended' WHERE workspace_id = $1 AND user_id = $2",
      [WA, U.editor],
    );
    await mustRun(JOB, RECORD, [WA, feed, await claim(feed), resultOf([itemFor("gone-1")])], "worker");
    expect(await stateOf(feed)).toMatchObject({ active: false, pause_reason: "author_unavailable" });
    expect(await draftCount()).toBe(0);
  });

  it("sends the notice to the creator while a member, else to the Owners and Admins", async () => {
    const feed = await newFeed();
    expect((await mustRun(LEDGER, RECIPIENTS, [WA, feed], "worker")).map((row) => row.user_id)).toEqual([
      U.editor,
    ]);
    await rows(
      "UPDATE app.workspace_members SET status = 'suspended' WHERE workspace_id = $1 AND user_id = $2",
      [WA, U.editor],
    );
    const leaders = (await mustRun(LEDGER, RECIPIENTS, [WA, feed], "worker")).map((row) => row.user_id);
    const stored = await rows(
      `SELECT m.user_id FROM app.workspace_members m JOIN app.roles r ON r.id = m.role_id
       WHERE m.workspace_id = $1 AND m.status = 'active' AND r.workspace_id IS NULL AND r.key IN ('owner', 'admin')`,
      [WA],
    );
    expect(stored.length).toBeGreaterThanOrEqual(3);
    expect([...leaders].sort()).toEqual(stored.map((row) => row.user_id).sort());
    expect(leaders).not.toContain(U.editor);
  });
});

describe("an item re-issued under a new guid, a first fetch that failed and a resume by another member", () => {
  it("makes no second post for a known link and keeps the new guid's row without its link key and with the reason", async () => {
    const feed = await newFeed();
    await baselined(feed);
    const first = itemFor("same-link");
    const reissued = { ...itemFor("new-guid"), link_norm: first.link_norm };
    await mustRun(JOB, RECORD, [WA, feed, await claim(feed), resultOf([first])], "worker");
    const [made] = await mustRun(JOB, RECORD, [WA, feed, await claim(feed), resultOf([reissued])], "worker");
    expect(made).toMatchObject({ created: 0 });
    expect(await draftCount()).toBe(1);
    expect(
      await rows(
        "SELECT link_norm, skip_reason, post_id IS NULL AS bare FROM app.rss_items WHERE guid_hash = $1",
        [Buffer.from(hex("new-guid"), "hex")],
      ),
    ).toEqual([{ link_norm: null, skip_reason: "duplicate_link", bare: true }]);
  });

  it("leaves the next run the baseline when the first fetch failed", async () => {
    const feed = await newFeed();
    await mustRun(JOB, FAILED, [WA, feed, await claim(feed), "fetch_failed", LATER], "worker");
    expect((await rows("SELECT last_fetched_at FROM app.rss_feeds WHERE id = $1", [feed]))[0]).toEqual({
      last_fetched_at: null,
    });
    await mustRun(JOB, RECORD, [WA, feed, await claim(feed), resultOf([itemFor("late-1")])], "worker");
    expect(await draftCount()).toBe(0);
    expect(await itemCount(feed)).toBe(1);
  });

  it("makes the member who resumes an author_unavailable pause the author, and the next run drafts under them", async () => {
    const feed = await newFeed();
    await baselined(feed);
    await rows(
      "UPDATE app.workspace_members SET status = 'suspended' WHERE workspace_id = $1 AND user_id = $2",
      [WA, U.editor],
    );
    await mustRun(JOB, RECORD, [WA, feed, await claim(feed), resultOf([itemFor("paused-1")])], "worker");
    expect(await stateOf(feed)).toMatchObject({ active: false, pause_reason: "author_unavailable" });
    const version = (await rows("SELECT version FROM app.rss_feeds WHERE id = $1", [feed]))[0]?.version;
    await mustRun(seat(U.admin, WA), RESUME, [WA, feed, version]);
    expect((await rows("SELECT created_by FROM app.rss_feeds WHERE id = $1", [feed]))[0]).toEqual({
      created_by: U.admin,
    });
    await mustRun(JOB, RECORD, [WA, feed, await claim(feed), resultOf([itemFor("resumed-1")])], "worker");
    expect(
      await rows("SELECT author_id FROM app.posts WHERE origin = 'rss' AND workspace_id = $1", [WA]),
    ).toEqual([{ author_id: U.admin }]);
  });

  it("keeps the creator when a member resumes a pause a member made", async () => {
    const feed = await newFeed();
    const version = (await mustRun(EDITOR, PAUSE, [WA, feed, 1]))[0]?.version;
    await mustRun(seat(U.admin, WA), RESUME, [WA, feed, version]);
    expect((await rows("SELECT created_by FROM app.rss_feeds WHERE id = $1", [feed]))[0]).toEqual({
      created_by: U.editor,
    });
  });
});

describe("what the tables accept", () => {
  it("accepts the origin rss and the notice kind feed_failing and refuses an unknown one of each", async () => {
    const insertPost = (origin: string) =>
      rows(
        "INSERT INTO app.posts (workspace_id, author_kind, author_id, status, origin) VALUES ($1, 'user', $2, 'draft', $3)",
        [WA, U.editor, origin],
      );
    await insertPost("rss");
    await expect(insertPost("no_such_origin")).rejects.toMatchObject({ code: "23514" });
    const insertNotice = (kind: string) =>
      rows(
        "INSERT INTO app.notifications (workspace_id, user_id, kind, subject_id, level) VALUES ($1, $2, $3, $4, 's0')",
        [WA, U.editor, kind, randomUUID()],
      );
    await insertNotice("feed_failing");
    await expect(insertNotice("no_such_kind")).rejects.toMatchObject({ code: "23514" });
  });

  it("sets post_id to NULL when the post goes and drops the channel link when the channel goes", async () => {
    const feed = await newFeed();
    await baselined(feed);
    await mustRun(JOB, RECORD, [WA, feed, await claim(feed), resultOf([itemFor("keep-1")])], "worker");
    const [{ post_id }] = (await rows("SELECT post_id FROM app.rss_items WHERE feed_id = $1", [feed])) as [
      { post_id: string },
    ];
    await rows("DELETE FROM app.post_variants WHERE post_id = $1", [post_id]);
    await rows("UPDATE app.posts SET current_version_id = NULL WHERE id = $1", [post_id]);
    await rows("DELETE FROM app.post_versions WHERE post_id = $1", [post_id]);
    await rows("DELETE FROM app.posts WHERE id = $1", [post_id]);
    expect(await rows("SELECT post_id FROM app.rss_items WHERE feed_id = $1", [feed])).toEqual([
      { post_id: null },
    ]);
    const spare = await channelIn(WA);
    await rows("INSERT INTO app.rss_feed_channels (workspace_id, feed_id, channel_id) VALUES ($1, $2, $3)", [
      WA,
      feed,
      spare,
    ]);
    await rows("DELETE FROM app.channels WHERE id = $1", [spare]);
    expect(
      (await rows("SELECT count(*)::int AS n FROM app.rss_feed_channels WHERE channel_id = $1", [spare]))[0]
        ?.n,
    ).toBe(0);
  });
});

describe("what a workspace may keep and what a claim answers", () => {
  it("refuses the 21st feed of a workspace and a second feed at the same address", async () => {
    for (let at = 0; at < 20; at += 1) await newFeed(`https://cap-${at}.example.test/rss`);
    const save = (url: string) => exec(EDITOR, SAVE, [WA, url, 60, [channelA]]);
    expect((await save("https://cap-20.example.test/rss")).error?.message).toBe("rss: feed_cap");
    await rows("DELETE FROM app.rss_feeds WHERE url = 'https://cap-19.example.test/rss'");
    expect((await save("https://cap-3.example.test/rss")).error?.message).toBe("rss: duplicate_address");
  });

  it("answers a claim with the connected channels only", async () => {
    const spare = await channelIn(WA);
    const feed = (await mustRun(EDITOR, SAVE, [WA, "https://two.example.test/rss", 60, [channelA, spare]]))[0]
      ?.id as string;
    await rows("UPDATE app.channels SET connection_state = 'needs_reconnect' WHERE id = $1", [spare]);
    await rows("UPDATE app.rss_feeds SET next_fetch_at = now() - interval '1 second' WHERE id = $1", [feed]);
    const claimed = await mustRun(JOB, CLAIM, [10], "worker");
    expect(claimed.find((row) => row.id === feed)).toMatchObject({
      first_run: true,
      channels: [{ id: channelA, provider_id: "rss-floor" }],
    });
    await rows("DELETE FROM app.rss_feed_channels WHERE feed_id = $1", [feed]);
    await rows("DELETE FROM app.channels WHERE id = $1", [spare]);
  });
});

describe("how long an item is kept", () => {
  const PURGE = "SELECT app.purge_expired('app.rss_items')";
  const itemsLeft = async (feed: string) =>
    (await rows("SELECT count(*)::int AS n FROM app.rss_items WHERE feed_id = $1", [feed]))[0]?.n;

  it("keeps the rows a 304 refreshed, however long the streak, and purges the one nothing listed", async () => {
    const feed = await newFeed();
    await baselined(feed);
    const items = [itemFor("old-1"), itemFor("old-2")];
    await mustRun(JOB, RECORD, [WA, feed, await claim(feed), resultOf(items)], "worker");
    await rows("UPDATE app.rss_items SET last_seen_at = now() - interval '200 days' WHERE feed_id = $1", [
      feed,
    ]);
    await mustRun(JOB, RECORD, [WA, feed, await claim(feed), resultOf([], "not_modified")], "worker");
    await rows(
      `INSERT INTO app.rss_items (workspace_id, feed_id, guid_hash, last_seen_at)
       VALUES ($1, $2, decode($3, 'hex'), now() - interval '200 days')`,
      [WA, feed, hex("forgotten")],
    );
    await mustRun(JOB, PURGE, [], "worker");
    expect(await itemsLeft(feed)).toBe(2);
    await rows("UPDATE app.rss_items SET last_seen_at = now() - interval '181 days' WHERE feed_id = $1", [
      feed,
    ]);
    await mustRun(JOB, PURGE, [], "worker");
    expect(await itemsLeft(feed)).toBe(0);
  });
});
