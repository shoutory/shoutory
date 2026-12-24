import { randomUUID } from "node:crypto";
import { SealedSecret } from "@shoutory/core/crypto";
import type { EgressResponse } from "@shoutory/provider-sdk/egress";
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

// A feed with a queue puts each new item in the next free slot, to be approved wherever the workspace has a policy. An
// item that cannot go there stays a draft that says why, and never stops the items after it.
const manifest = manifestSchema.parse(fixtureOAuthManifest);
const imagesOnly = manifestSchema.parse({
  ...fixtureOAuthManifest,
  id: "fixture_images",
  capabilities: ["image"],
});
const adapter = createFixtureAdapter({ baseUrl: "http://127.0.0.1:1", clientId: "c" });
const providers = {
  fixture_oauth: { adapter, manifest },
  fixture_images: { adapter, manifest: imagesOnly },
};
let fx: Fixture;
let ws: string;
let editor: string;
let admin: string;
let channel: string;
let lost: string;
let pictures: string;
let editorCookie: string;
let adminCookie: string;
// A zone where it is about noon now, so no run of these rows meets the midnight of its queue and the rows read the
// same at every hour.
let noon: string;

const query = async (sql: string, params: unknown[] = []) =>
  (await fx.admin((client) => client.query(sql, params))).rows;

async function member(label: string, role: "editor" | "admin") {
  const made = await signedUser(fx, label);
  await addWorkspaceMember(fx, ws, made.id, role);
  return made;
}

beforeAll(async () => {
  fx = await startFixture({ channels: { providers, fetch, pepper: new SealedSecret(PEPPER) } });
  const founder = await signedUser(fx, "feed-queue-org");
  ws = await seedWorkspace(fx, await seedOrganization(fx, founder.id));
  await addWorkspaceMember(fx, ws, founder.id, "owner");
  ({ id: editor, cookie: editorCookie } = await member("feed-queue-editor", "editor"));
  ({ id: admin, cookie: adminCookie } = await member("feed-queue-admin", "admin"));
  channel = await seedChannel(fx, ws, "connected", "queue-c1", "fixture_oauth");
  lost = await seedChannel(fx, ws, "needs_reconnect", "queue-c2", "fixture_oauth");
  pictures = await seedChannel(fx, ws, "connected", "queue-c3", "fixture_images");
  const [zone] = await query(
    `SELECT name FROM pg_timezone_names
      WHERE name LIKE 'Etc/GMT%' AND (now() AT TIME ZONE name)::time >= '12:00' AND (now() AT TIME ZONE name)::time < '13:00'
      ORDER BY name LIMIT 1`,
  );
  noon = zone?.name as string;
});
afterAll(() => fx.close());
afterEach(async () => {
  await query("UPDATE app.rss_feeds SET active = false WHERE workspace_id = $1", [ws]);
  await query("UPDATE app.approval_policies SET active = false WHERE workspace_id = $1", [ws]);
});

// A slot every four hours of every day, so there is always a next one; or none at all.
async function makeQueue({ slots = true, paused = false, served = [channel, lost, pictures] } = {}) {
  const [made] = await query(
    `INSERT INTO app.queues (workspace_id, name, tz, paused_at)
     VALUES ($1, $2, $3, CASE WHEN $4 THEN now() END) RETURNING id`,
    [ws, `feed queue ${randomUUID()}`, noon, paused],
  );
  const queue = made?.id as string;
  await query(
    `INSERT INTO app.queue_channels (workspace_id, queue_id, channel_id)
     SELECT $1, $2, c FROM unnest($3::uuid[]) AS c`,
    [ws, queue, served],
  );
  if (!slots) return queue;
  await query(
    `INSERT INTO app.queue_slots (workspace_id, queue_id, weekday, local_time)
     SELECT $1, $2, day, make_time(hour * 4, 0, 0)
       FROM generate_series(1, 7) AS day, generate_series(0, 5) AS hour`,
    [ws, queue],
  );
  return queue;
}

async function approvalBy(
  approver: string,
  origins: string[] | null = null,
  also: string[] = [],
): Promise<void> {
  const [policy] = await query(
    "INSERT INTO app.approval_policies (workspace_id, covered_origins) VALUES ($1, $2) RETURNING id",
    [ws, origins],
  );
  const [step] = await query(
    `INSERT INTO app.approval_policy_steps (workspace_id, policy_id, step_no, kind, min_approvals)
     VALUES ($1, $2, 1, 'members', 1) RETURNING id`,
    [ws, policy?.id],
  );
  await query(
    `INSERT INTO app.approval_step_approvers (workspace_id, step_id, user_id)
     SELECT $1, $2, u FROM unnest($3::uuid[]) AS u`,
    [ws, step?.id, [approver, ...also]],
  );
}

const setQueue = (feed: string, queue: string) =>
  query("UPDATE app.rss_feeds SET queue_id = $2 WHERE id = $1", [feed, queue]);

// Past its baseline, so what the first run reads is new.
async function addFeed(queue: string | null, channels: string[] = [channel]): Promise<string> {
  const [made] = await query(
    `INSERT INTO app.rss_feeds (workspace_id, url, created_by, last_fetched_at)
     VALUES ($1, $2, $3, now()) RETURNING id`,
    [ws, `https://${randomUUID()}.example.test/rss`, editor],
  );
  const feed = made?.id as string;
  await query(
    `INSERT INTO app.rss_feed_channels (workspace_id, feed_id, channel_id)
     SELECT $1, $2, c FROM unnest($3::uuid[]) AS c`,
    [ws, feed, channels],
  );
  if (queue !== null) await setQueue(feed, queue);
  return feed;
}

interface Entry {
  guid: string;
  title: string;
}
const entry = (title: string): Entry => ({ guid: randomUUID(), title });
const documentOf = (entries: Entry[]) =>
  `<?xml version="1.0"?><rss version="2.0"><channel><title>T</title>${entries
    .map((one) => `<item><title>${one.title}</title><guid>${one.guid}</guid></item>`)
    .join("")}</channel></rss>`;

const read = (feed: string, entries: Entry[]) => readDocument(feed, documentOf(entries));

async function readDocument(feed: string, document: string): Promise<void> {
  await query(
    "UPDATE app.rss_feeds SET next_fetch_at = now() - interval '1 second', claimed_until = NULL WHERE id = $1",
    [feed],
  );
  const body = new TextEncoder().encode(document);
  const answer = async (): Promise<EgressResponse> => ({
    url: "https://a.example.test/rss",
    status: 200,
    headers: { "content-type": "application/rss+xml" },
    body,
  });
  const deps = {
    pool: fx.db.pool("worker"),
    logger: createLogger({ secrets: [], stream: { write: (line: string) => void fx.logged.push(line) } }),
    getFeed: answer,
    now: () => new Date(),
    manifestDigests: { fixture_oauth: "digest", fixture_images: "digest" },
    providers,
  };
  await fetchDueFeeds(deps);
}

// What became of each item: the post's state, its targets', whether it holds a slot, and why it is a draft.
const outcomes = (feed: string) =>
  query(
    `SELECT p.status,
        (SELECT array_agg(DISTINCT v.schedule_state) FROM app.post_variants AS v
          WHERE v.workspace_id = p.workspace_id AND v.post_id = p.id) AS targets,
        EXISTS (SELECT 1 FROM app.queue_slot_claims AS c
          WHERE c.workspace_id = p.workspace_id AND c.post_id = p.id) AS slotted,
        i.skip_reason AS reason
      FROM app.rss_items AS i JOIN app.posts AS p ON p.workspace_id = i.workspace_id AND p.id = i.post_id
      WHERE i.feed_id = $1 ORDER BY p.created_at, p.id`,
    [feed],
  );
const queued = { status: "scheduled", targets: ["scheduled"], slotted: true, reason: null };
const waiting = { status: "in_review", targets: ["needs_approval"], slotted: true, reason: null };
const draft = (reason: string | null) => ({ status: "draft", targets: ["draft"], slotted: false, reason });

describe("a feed with a queue", () => {
  it("leaves the items of a feed without one as drafts", async () => {
    const feed = await addFeed(null);
    await read(feed, [entry("No queue")]);
    expect(await outcomes(feed)).toEqual([draft(null)]);
  });

  it("puts a new item in a free slot of a workspace with no policy", async () => {
    const feed = await addFeed(await makeQueue());
    await read(feed, [entry("Straight in")]);
    expect(await outcomes(feed)).toEqual([queued]);
  });

  it.each([
    ["covers every origin", null],
    ["covers only the API, so not the feed's own posts", ["api"]],
  ])("holds the item for approval under a policy that %s, the creator unmarked", async (_what, origins) => {
    await approvalBy(admin, origins);
    const feed = await addFeed(await makeQueue());
    await read(feed, [entry("Waits")]);
    expect(await outcomes(feed)).toEqual([waiting]);
  });

  it("makes one post in one slot of an item read twice", async () => {
    const feed = await addFeed(await makeQueue());
    const same = entry("Once only");
    await read(feed, [same]);
    await read(feed, [same]);
    expect(await outcomes(feed)).toEqual([queued]);
  });
});

describe("what a feed's queue holds it to", () => {
  it("leaves the eleventh item of a day as a draft", async () => {
    const feed = await addFeed(await makeQueue());
    const ten = Array.from({ length: 10 }, (_, at) => entry(`Item ${at}`));
    await read(feed, ten);
    await read(feed, [...ten, entry("The eleventh")]);
    expect(await outcomes(feed)).toEqual([...ten.map(() => queued), draft("daily_cap")]);
  });

  it("takes ten more on the next day of the queue's zone", async () => {
    const feed = await addFeed(await makeQueue());
    const ten = (day: string) => Array.from({ length: 10 }, (_, at) => entry(`${day} ${at}`));
    await read(feed, ten("First"));
    await query("UPDATE app.rss_items SET queued_at = queued_at - interval '1 day' WHERE feed_id = $1", [
      feed,
    ]);
    await read(feed, ten("Second"));
    expect(await outcomes(feed)).toEqual(Array.from({ length: 20 }, () => queued));
  });

  it("is not its creator's to decide, where another approver of the policy may", async () => {
    await approvalBy(editor, null, [admin]);
    const feed = await addFeed(await makeQueue());
    await read(feed, [entry("Another's to approve")]);
    const [request] = await query(
      `SELECT r.id FROM app.approval_requests AS r
         JOIN app.rss_items AS i ON i.workspace_id = r.workspace_id AND i.post_id = r.post_id
        WHERE i.feed_id = $1`,
      [feed],
    );
    const decide = async (cookie: string) =>
      (
        await fx.request(`/api/v1/workspaces/${ws}/approval-requests/${request?.id}/decide`, {
          method: "POST",
          headers: { cookie, "idempotency-key": randomUUID() },
          body: { decision: "approve" },
        })
      ).status;
    expect([await decide(editorCookie), await decide(adminCookie)]).toEqual([403, 200]);
  });
});

describe("an item that cannot go into the queue", () => {
  it.each([
    // Over the network's 500 and within the 512 a feed's title may have.
    ["too long for the channel", "x".repeat(510), "too_long"],
    ["holding a variable with no value", "Hello {{name}}", "variable_unresolved"],
  ])("leaves one %s as a draft and queues the next", async (_what, title, reason) => {
    const feed = await addFeed(await makeQueue());
    await read(feed, [entry(title), entry("The next one")]);
    expect(await outcomes(feed)).toEqual(expect.arrayContaining([draft(reason), queued]));
  });

  const bothDrafted = async (feed: string, reason: string) => {
    await read(feed, [entry("First"), entry("Second")]);
    expect(await outcomes(feed)).toEqual([draft(reason), draft(reason)]);
  };

  it("drafts for a network that takes no text on its own", async () => {
    await bothDrafted(await addFeed(await makeQueue(), [pictures]), "unsupported");
  });

  it("drafts while one of the feed's channels is not connected", async () => {
    await bothDrafted(await addFeed(await makeQueue(), [channel, lost]), "channel_not_connected");
  });

  it("drafts while the queue is paused", async () => {
    await bothDrafted(await addFeed(await makeQueue({ paused: true })), "queue_paused");
  });

  it("drafts when the queue no longer serves one of the feed's channels", async () => {
    await bothDrafted(await addFeed(await makeQueue({ served: [pictures] })), "channel_not_in_queue");
  });

  it("drafts when the queue has no free slot", async () => {
    await bothDrafted(await addFeed(await makeQueue({ slots: false })), "no_free_slot");
  });

  it("drafts when only the feed's creator could approve", async () => {
    await approvalBy(editor);
    await bothDrafted(await addFeed(await makeQueue()), "no_eligible_approver");
  });
});

async function savedText(kind: "signature" | "variable", name: string, body: string): Promise<string> {
  const [made] = await query(
    "INSERT INTO app.snippets (workspace_id, kind, name, body, created_by) VALUES ($1, $2, $3, $4, $5) RETURNING id",
    [ws, kind, name, body, editor],
  );
  return made?.id as string;
}

// A connected channel with a signature of its own, and a campaign for its links where one is named.
async function signedChannel(signature: string, campaign?: string): Promise<string> {
  const id = await seedChannel(fx, ws, "connected", `signed-${randomUUID()}`, "fixture_oauth");
  const sign = await savedText("signature", `sign ${randomUUID()}`, signature);
  const [preset] =
    campaign === undefined
      ? []
      : await query(
          `INSERT INTO app.utm_presets (workspace_id, name, source, medium, campaign, created_by)
           VALUES ($1, $2, 'feed', 'social', $2, $3) RETURNING id`,
          [ws, campaign, editor],
        );
  await query("UPDATE app.channels SET default_signature_id = $2, default_utm_preset_id = $3 WHERE id = $1", [
    id,
    sign,
    preset?.id ?? null,
  ]);
  return id;
}

const signing = (feed: string) =>
  query("UPDATE app.rss_feeds SET add_signature = true WHERE id = $1", [feed]);

// The text each channel's variant of the feed's one post holds.
async function textsOf(feed: string): Promise<Record<string, string>> {
  const [made] = await query(
    `SELECT v.snapshot FROM app.rss_items AS i
       JOIN app.post_versions AS v ON v.workspace_id = i.workspace_id AND v.post_id = i.post_id
      WHERE i.feed_id = $1`,
    [feed],
  );
  const snapshot = made?.snapshot as { draft: { variants: { channel_id: string; text: string }[] } };
  const { variants } = snapshot.draft;
  return Object.fromEntries(variants.map((one) => [one.channel_id, one.text]));
}

describe("a feed that adds each channel's signature", () => {
  const linked = async (feed: string) => {
    const body = `<?xml version="1.0"?><rss version="2.0"><channel><title>T</title><item><title>News</title>
      <link>https://news.example.test/a</link><guid>${randomUUID()}</guid></item></channel></rss>`;
    await readDocument(feed, body);
  };

  it("adds nothing unless it is asked to", async () => {
    const signed = await signedChannel("- One");
    const feed = await addFeed(null, [signed]);
    await linked(feed);
    expect(await textsOf(feed)).toEqual({ [signed]: "News\nhttps://news.example.test/a" });
  });

  it("gives each channel its own signature and campaign", async () => {
    const first = await signedChannel("- One", "spring");
    const second = await signedChannel("- Two");
    const feed = await addFeed(null, [first, second, channel]);
    await signing(feed);
    await linked(feed);
    expect(await textsOf(feed)).toEqual({
      [first]:
        "News\nhttps://news.example.test/a?utm_source=feed&utm_medium=social&utm_campaign=spring\n\n- One",
      [second]: "News\nhttps://news.example.test/a\n\n- Two",
      [channel]: "News\nhttps://news.example.test/a",
    });
  });

  it("counts what it adds against the channel's limit", async () => {
    const signed = await signedChannel("s".repeat(200));
    const feed = await addFeed(await makeQueue({ served: [signed] }), [signed]);
    await signing(feed);
    await read(feed, [entry("t".repeat(400))]);
    expect(await outcomes(feed)).toEqual([draft("too_long")]);
  });

  it("writes a variable of the signature with its value in", async () => {
    await savedText("variable", "brand", "Acme");
    const signed = await signedChannel("- {{brand}}");
    const feed = await addFeed(await makeQueue({ served: [signed] }), [signed]);
    await signing(feed);
    await read(feed, [entry("Branded")]);
    expect([await outcomes(feed), await textsOf(feed)]).toEqual([
      [queued],
      { [signed]: "Branded\n\n- Acme" },
    ]);
  });
});
