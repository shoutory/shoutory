import { randomUUID } from "node:crypto";
import { SealedSecret } from "@shoutory/core/crypto";
import { type EgressRequest, type EgressResponse, egressFetch } from "@shoutory/provider-sdk/egress";
import { EgressError } from "@shoutory/provider-sdk/egress/errors";
import { createOperatorPolicy } from "@shoutory/provider-sdk/egress/policy";
import { manifestSchema } from "@shoutory/provider-sdk/manifest";
import { fixtureOAuthManifest } from "@shoutory/testkit/fixture-oauth/manifest";
import { createFixtureAdapter } from "@shoutory/testkit/fixture-provider/adapter";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { fetchDueFeeds } from "../../src/jobs/rss-fetch.js";
import { createLogger } from "../../src/logging/logger.js";
import { bearer, mintKey } from "../support/public-posts-world.js";
import {
  addWorkspaceMember,
  seedChannel,
  seedOrganization,
  seedWorkspace,
  signedUser,
} from "../support/tenancy.js";
import { type Fixture, PEPPER, startFixture, WEB } from "./auth/harness.js";

// The feed routes and the feed job are the two places a member-chosen URL is fetched: what each refuses before any
// connection, who may call each route, what another workspace's ids answer, and what no log, audit row or answer holds.
type User = { id: string; cookie: string };
const manifest = manifestSchema.parse({
  ...fixtureOAuthManifest,
  providerDefault: { max_length: 280, sensitive: false, tag: "x" },
});
let fx: Fixture;
let ws: string;
let org: string;
let other: string;
let channel: string;
let theirChannel: string;
const users: Record<string, User> = {};
const user = (name: string): User => {
  const found = users[name];
  if (!found) throw new Error(`no user ${name}`);
  return found;
};
const SEATS = ["owner", "admin", "editor", "approver", "viewer"] as const;
const MAY_EDIT: Record<string, boolean> = {
  owner: true,
  admin: true,
  editor: true,
  approver: false,
  viewer: false,
};
const base = (workspace: string) => `/api/v1/workspaces/${workspace}/rss-feeds`;
let counter = 0;
let nextHost = 0;
const send = (
  who: User,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
) =>
  fx.app.request(
    path,
    {
      method,
      headers: { ...WEB, cookie: who.cookie, "content-type": "application/json", ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
    { incoming: { socket: { remoteAddress: `192.0.2.${(++nextHost % 250) + 1}` } } },
  );
const errorOf = async (answer: Response) =>
  ((await answer.json()) as { error?: { code: string; details?: Record<string, unknown> } }).error;
const dataOf = async (answer: Response) => ((await answer.json()) as { data: Record<string, unknown> }).data;
const key = () => ({ "idempotency-key": `feed-key-${++counter}` });

const CANARY = "feed-canary-value-0001";
const feedXml = (title: string) =>
  `<?xml version="1.0"?><rss version="2.0"><channel><title>${title}</title><item><title>${title}</title><link>https://a.example.test/1</link><guid>g1</guid></item></channel></rss>`;
let reply: (request: EgressRequest) => Promise<EgressResponse> = async ({ url }) => ({
  url,
  status: 200,
  headers: { "content-type": "application/rss+xml" },
  body: new TextEncoder().encode(feedXml("A site")),
});
const feedFetch = (request: EgressRequest) => reply(request);
// The job's pool and a logger that writes where the fixture's own log lines go, so one assertion reads both.
const runJob = (fetch: (request: EgressRequest) => Promise<EgressResponse>) =>
  fetchDueFeeds({
    pool: fx.db.pool("worker"),
    logger: createLogger({ secrets: [CANARY], stream: { write: (line) => void fx.logged.push(line) } }),
    getFeed: fetch,
    now: () => new Date(),
    manifestDigests: { fixture_oauth: "digest" },
    providers: { fixture_oauth: { manifest } },
  });
const guarded = createOperatorPolicy({ allowCidrs: [] });
const guardedFetch = (request: EgressRequest) =>
  egressFetch(request, { request: { kind: "user_url" }, operator: guarded });

beforeAll(async () => {
  fx = await startFixture({
    feedFetch,
    secrets: [CANARY],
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
  const founder = await signedUser(fx, "feed-org");
  org = await seedOrganization(fx, founder.id);
  ws = await seedWorkspace(fx, org);
  for (const seatName of SEATS) {
    users[seatName] = await signedUser(fx, `feed-${seatName}`);
    await addWorkspaceMember(fx, ws, user(seatName).id, seatName);
  }
  users.foreign = await signedUser(fx, "feed-foreign");
  other = await seedWorkspace(fx, await seedOrganization(fx, user("foreign").id));
  await addWorkspaceMember(fx, other, user("foreign").id, "owner");
  channel = await seedChannel(fx, ws, "connected", "feed-c1", "fixture_oauth");
  theirChannel = await seedChannel(fx, other, "connected", "feed-c2", "fixture_oauth");
});
afterAll(() => fx.close());
afterEach(async () => {
  reply = async ({ url }) => ({
    url,
    status: 200,
    headers: { "content-type": "application/rss+xml" },
    body: new TextEncoder().encode(feedXml("A site")),
  });
  await fx.admin(async (client) => {
    await client.query("DELETE FROM app.rss_items WHERE workspace_id = ANY ($1::uuid[])", [[ws, other]]);
    await client.query("DELETE FROM app.rss_feed_channels WHERE workspace_id = ANY ($1::uuid[])", [
      [ws, other],
    ]);
    await client.query("DELETE FROM app.rss_feeds WHERE workspace_id = ANY ($1::uuid[])", [[ws, other]]);
  });
});

const create = (who: User, url: string, channels = [channel], headers: Record<string, string> = key()) =>
  send(who, "POST", base(ws), { url, interval_minutes: 60, channel_ids: channels }, headers);
async function feedOf(workspace = ws, owner = "editor", url = `https://feed-${++counter}.example.test/rss`) {
  const channels = workspace === ws ? [channel] : [theirChannel];
  const made = await send(
    user(owner),
    "POST",
    base(workspace),
    { url, interval_minutes: 60, channel_ids: channels },
    key(),
  );
  expect(made.status, fx.logged.slice(-3).join("\n")).toBe(201);
  return (await dataOf(made)) as { id: string; version: number };
}

const BLOCKED = [
  ["a loopback address", "https://127.0.0.1/rss"],
  ["IPv6 loopback", "https://[::1]/rss"],
  ["a private address", "https://10.0.0.5/rss"],
  ["a private range written in decimal", "https://2130706433/rss"],
  ["a private range written in hex", "https://0x7f.0.0.1/rss"],
  ["the metadata address", "https://169.254.169.254/latest/meta-data/"],
  ["localhost", "https://localhost/rss"],
  ["a URL with credentials", "https://user:pass@feed.example.test/rss"],
] as const;

describe("a feed URL the guard refuses is never fetched at save", () => {
  it.each(BLOCKED)("a save of %s answers address_not_allowed and stores nothing", async (_what, url) => {
    reply = guardedFetch;
    const refused = await create(user("editor"), url);
    const error = await errorOf(refused);
    expect([refused.status, error?.code, error?.details?.reason]).toEqual([
      422,
      "unprocessable_content",
      "address_not_allowed",
    ]);
    expect(
      (await fx.admin((client) => client.query("SELECT 1 FROM app.rss_feeds WHERE workspace_id = $1", [ws])))
        .rowCount,
    ).toBe(0);
  });

  it("a save of an http URL answers http_not_allowed and fetches nothing", async () => {
    let fetched = 0;
    reply = async () => {
      fetched += 1;
      throw new Error("must not be called");
    };
    const refused = await create(user("editor"), "http://feed.example.test/rss");
    expect([refused.status, (await errorOf(refused))?.details?.reason, fetched]).toEqual([
      422,
      "http_not_allowed",
      0,
    ]);
  });
});

describe("a feed URL the guard refuses is never fetched by the job", () => {
  const HOPS: [EgressError["class"], string][] = [
    ["blocked_address", "address_not_allowed"],
    ["blocked_url", "address_not_allowed"],
    ["invalid_url", "address_not_allowed"],
    ["host_not_allowed", "address_not_allowed"],
    ["redirect_refused", "address_not_allowed"],
    ["too_many_redirects", "address_not_allowed"],
    ["size_exceeded", "too_large"],
    ["timeout", "fetch_failed"],
  ];
  const plant = (url: string) =>
    fx.admin(async (client) => {
      const made = await client.query(
        `INSERT INTO app.rss_feeds (workspace_id, url, created_by, next_fetch_at, last_fetched_at)
         VALUES ($1, $2, $3, now() - interval '1 minute', now()) RETURNING id`,
        [ws, url, user("editor").id],
      );
      await client.query(
        "INSERT INTO app.rss_feed_channels (workspace_id, feed_id, channel_id) VALUES ($1, $2, $3)",
        [ws, made.rows[0].id, channel],
      );
      return made.rows[0].id as string;
    });
  const run = (fetch: (request: EgressRequest) => Promise<EgressResponse>) => runJob(fetch);
  const statusOf = async (feed: string) =>
    (
      await fx.admin((client) =>
        client.query("SELECT failures, last_status FROM app.rss_feeds WHERE id = $1", [feed]),
      )
    ).rows[0];

  it.each(BLOCKED.filter(([, url]) => !url.includes("@")))(
    "the job refuses %s at fetch time and records it",
    async (_what, url) => {
      const feed = await plant(url);
      await run(guardedFetch);
      expect(await statusOf(feed)).toEqual({ failures: 1, last_status: "address_not_allowed" });
    },
  );

  it.each(HOPS)("an egress failure of class %s is recorded as %s", async (failureClass, status) => {
    const feed = await plant("https://feed.example.test/rss");
    await run(async () => {
      throw new EgressError({ class: failureClass, host: "hop.example.test" });
    });
    expect(await statusOf(feed)).toEqual({ failures: 1, last_status: status });
  });
});

describe("who may call the feed routes", () => {
  type Route = {
    name: string;
    write: boolean;
    call: (who: User, feed: { id: string; version: number }) => Promise<Response> | Response;
  };
  const ROUTES: Route[] = [
    { name: "list", write: false, call: (who) => send(who, "GET", base(ws)) },
    { name: "create", write: true, call: (who) => create(who, `https://seat-${++counter}.example.test/rss`) },
    {
      name: "pause",
      write: true,
      call: (who, feed) =>
        send(who, "PATCH", `${base(ws)}/${feed.id}`, { expected_version: feed.version, active: false }),
    },
    { name: "delete", write: true, call: (who, feed) => send(who, "DELETE", `${base(ws)}/${feed.id}`) },
  ];
  const CASES = ROUTES.flatMap((route) => SEATS.map((seatName) => [route.name, seatName] as const));
  it.each(CASES)(
    "%s: %s is allowed or answers 403 by the permission the route needs",
    async (name, seatName) => {
      const route = ROUTES.find((one) => one.name === name) as Route;
      const feed = await feedOf(ws, "owner");
      const answered = await route.call(user(seatName), feed);
      if (route.write && !MAY_EDIT[seatName]) {
        expect([answered.status, (await errorOf(answered))?.code]).toEqual([403, "forbidden"]);
      } else {
        expect(answered.status).toBeLessThan(300);
      }
    },
  );

  it.each(["pause", "delete"])(
    "%s answers not_found for a feed of another workspace and changes nothing",
    async (name) => {
      const theirs = await feedOf(other, "foreign");
      const route = ROUTES.find((one) => one.name === name) as Route;
      const answered = await route.call(user("owner"), theirs);
      expect([answered.status, (await errorOf(answered))?.code]).toEqual([404, "not_found"]);
      expect((await dataOf(await send(user("foreign"), "GET", base(other)))).items).toHaveLength(1);
    },
  );
});

describe("what the feed routes answer for foreign ids and a missing key", () => {
  it("a save naming another workspace's channel answers exactly as one naming a missing channel", async () => {
    const [foreign, missing] = [
      await create(user("editor"), "https://foreign-channel.example.test/rss", [theirChannel]),
      await create(user("editor"), "https://missing-channel.example.test/rss", [randomUUID()]),
    ];
    const same = (error: Awaited<ReturnType<typeof errorOf>>) => ({ ...error, requestId: undefined });
    expect([foreign.status, same(await errorOf(foreign))]).toEqual([
      missing.status,
      same(await errorOf(missing)),
    ]);
    expect(foreign.status).toBeGreaterThanOrEqual(400);
  });

  it("a save without an Idempotency-Key is 400 idempotency_key_required and fetches nothing", async () => {
    let fetched = 0;
    reply = async ({ url }) => {
      fetched += 1;
      return { status: 200, headers: {}, body: new Uint8Array(), url };
    };
    const refused = await create(user("editor"), "https://no-key.example.test/rss", [channel], {});
    const error = await errorOf(refused);
    expect([refused.status, error?.code, error?.details?.reason, fetched]).toEqual([
      400,
      "validation_failed",
      "idempotency_key_required",
      0,
    ]);
  });
});

describe("what a log, an audit row and an answer never hold", () => {
  const FORMS = [
    CANARY,
    encodeURIComponent(CANARY),
    Buffer.from(CANARY).toString("hex"),
    Buffer.from(CANARY).toString("base64"),
    JSON.stringify(CANARY).slice(1, -1),
  ];
  const holdsNone = async (...answers: string[]) => {
    const audit = JSON.stringify(
      (await fx.admin((client) => client.query("SELECT * FROM app.audit_logs"))).rows,
    );
    const everything = [fx.logged.join("\n"), audit, ...answers].join("\n");
    for (const form of FORMS) expect(everything).not.toContain(form);
  };

  it("the URL's token, the refused host, the feed title and the body of a feed that is saved, refused and fetched", async () => {
    const saved = await create(user("editor"), `https://feed.example.test/rss?token=${CANARY}`);
    expect(saved.status).toBe(201);
    reply = async () => {
      throw new EgressError({ class: "blocked_address", host: `${CANARY}.internal.test` });
    };
    const refused = await create(user("editor"), `https://${CANARY}.example.test/rss?token=${CANARY}`);
    const refusedBody = await refused.text();
    expect(refused.status).toBe(422);
    reply = answer({ body: new TextEncoder().encode(feedXml(CANARY)) });
    const rejected = await create(user("editor"), "https://body-canary.example.test/rss");
    const rejectedBody = await rejected.text();
    await fx.admin((client) =>
      client.query(
        "UPDATE app.rss_feeds SET next_fetch_at = now() - interval '1 minute', last_fetched_at = now() WHERE workspace_id = $1",
        [ws],
      ),
    );
    await runJob(async () => {
      throw new EgressError({ class: "blocked_address", host: `${CANARY}.internal.test` });
    });
    await holdsNone(refusedBody, rejectedBody);
  });
});

describe("the address a feed list shows", () => {
  it.each(SEATS)("reads a feed address as %s", async (seatName) => {
    const saved = await create(user("editor"), `https://feed.example.test/rss?token=${CANARY}#frag`);
    expect(saved.status).toBe(201);
    const listed = await send(user(seatName), "GET", base(ws));
    expect(listed.status).toBe(200);
    const text = await listed.text();
    const items = (JSON.parse(text) as { data: { items: { url: string }[] } }).data.items;
    expect(items).toHaveLength(1);
    if (MAY_EDIT[seatName]) {
      expect(items[0]?.url).toContain(`token=${CANARY}`);
      return;
    }
    expect(items[0]?.url).toBe("https://feed.example.test/rss");
    for (const form of [CANARY, encodeURIComponent(CANARY), Buffer.from(CANARY).toString("base64")]) {
      expect(text).not.toContain(form);
    }
  });
});

const answer = (over: Partial<EgressResponse>) => async (): Promise<EgressResponse> => ({
  status: 200,
  headers: { "content-type": "application/rss+xml" },
  body: new TextEncoder().encode(feedXml("A site")),
  url: "https://a.example.test/rss",
  ...over,
});
const failWith = (failureClass: EgressError["class"]) => async (): Promise<EgressResponse> => {
  throw new EgressError({ class: failureClass, host: "feed.example.test" });
};

describe("what a save refuses", () => {
  const REFUSED: [string, () => Promise<EgressResponse>, string][] = [
    ["a page that is not a feed", answer({ body: new TextEncoder().encode("<html></html>") }), "not_a_feed"],
    ["an encoded reply", answer({ headers: { "content-encoding": "gzip" } }), "encoded_reply"],
    ["a body over the cap", failWith("size_exceeded"), "too_large"],
    ["a timeout", failWith("timeout"), "fetch_failed"],
    ["an error status", answer({ status: 503 }), "error_status"],
  ];
  it.each(REFUSED)("refuses %s with its own reason and stores nothing", async (_what, make, reason) => {
    reply = make;
    const refused = await create(user("editor"), "https://refused.example.test/rss");
    expect([refused.status, (await errorOf(refused))?.details?.reason]).toEqual([422, reason]);
    expect((await dataOf(await send(user("editor"), "GET", base(ws)))).items).toEqual([]);
  });
});

describe("what a save answers twice and what a member may change", () => {
  it("answers a replayed save with the same feed and reads the address once", async () => {
    let reads = 0;
    reply = async () => {
      reads += 1;
      return answer({})();
    };
    const headers = { "idempotency-key": "feed-replay-1" };
    const first = await create(user("editor"), "https://replay.example.test/rss", [channel], headers);
    const second = await create(user("editor"), "https://replay.example.test/rss", [channel], headers);
    expect([first.status, second.status, reads]).toEqual([201, 201, 1]);
    expect((await dataOf(second)).id).toBe((await dataOf(first)).id);
  });

  it("refuses an address another member kept, without reading it", async () => {
    await create(user("admin"), "https://shared.example.test/rss");
    let reads = 0;
    reply = async () => {
      reads += 1;
      return answer({})();
    };
    const refused = await create(user("editor"), "https://shared.example.test/rss");
    expect([refused.status, (await errorOf(refused))?.details?.reason, reads]).toEqual([
      409,
      "duplicate_address",
      0,
    ]);
  });
});

describe("what a save refuses before it reads", () => {
  it("refuses the 21st feed of a workspace", async () => {
    await fx.admin(async (client) => {
      for (let at = 0; at < 20; at += 1) {
        await client.query("INSERT INTO app.rss_feeds (workspace_id, url, created_by) VALUES ($1, $2, $3)", [
          ws,
          `https://cap-${at}.example.test/rss`,
          user("owner").id,
        ]);
      }
    });
    let reads = 0;
    reply = async () => {
      reads += 1;
      return answer({})();
    };
    const refused = await create(user("editor"), "https://cap-20.example.test/rss");
    expect([refused.status, (await errorOf(refused))?.details?.reason, reads]).toEqual([429, "feed_cap", 0]);
  });

  it("refuses a second save of an address by the same member with other settings, without reading it", async () => {
    const first = await create(user("editor"), "https://settings.example.test/rss");
    expect(first.status).toBe(201);
    let reads = 0;
    reply = async () => {
      reads += 1;
      return answer({})();
    };
    const changed = await send(
      user("editor"),
      "POST",
      base(ws),
      { url: "https://settings.example.test/rss", interval_minutes: 120, channel_ids: [channel] },
      key(),
    );
    expect([changed.status, (await errorOf(changed))?.details?.reason, reads]).toEqual([
      409,
      "duplicate_address",
      0,
    ]);
  });

  it("pauses and resumes a feed by its version and refuses a stale one", async () => {
    const made = await feedOf(ws, "editor");
    const patch = (version: number, active: boolean) =>
      send(user("editor"), "PATCH", `${base(ws)}/${made.id}`, { expected_version: version, active });
    const paused = await dataOf(await patch(made.version, false));
    expect([paused.active, paused.pause_reason, paused.version]).toEqual([false, "user", made.version + 1]);
    const stale = await patch(made.version, true);
    expect([stale.status, (await errorOf(stale))?.details?.reason]).toEqual([409, "stale"]);
    expect((await dataOf(await patch(made.version + 1, true))).active).toBe(true);
  });

  it("names a feed's host and channels and never the title of its items", async () => {
    reply = answer({ body: new TextEncoder().encode(feedXml("Secret feed title")) });
    const made = await dataOf(await create(user("editor"), "https://listed.example.test/rss"));
    expect(JSON.stringify(made)).not.toContain("Secret feed title");
    expect(made.channels).toEqual([{ id: channel, name: expect.any(String) }]);
  });
});

async function queueIn(workspace: string, serves = true): Promise<string> {
  return fx.admin(async (client) => {
    const made = await client.query(
      "INSERT INTO app.queues (workspace_id, name, tz) VALUES ($1, $2, 'UTC') RETURNING id",
      [workspace, `queue ${++counter}`],
    );
    const queue = made.rows[0].id as string;
    if (serves) {
      await client.query(
        "INSERT INTO app.queue_channels (workspace_id, queue_id, channel_id) VALUES ($1, $2, $3)",
        [workspace, queue, workspace === ws ? channel : theirChannel],
      );
    }
    return queue;
  });
}
const change = (feed: { id?: unknown; version?: unknown }, body: Record<string, unknown>) =>
  send(user("editor"), "PATCH", `${base(ws)}/${feed.id}`, { expected_version: feed.version, ...body });
const withQueue = (queue: string, headers: Record<string, string>) => ({
  method: "POST",
  path: base(ws),
  body: {
    url: `https://queued-${++counter}.example.test/rss`,
    interval_minutes: 60,
    channel_ids: [channel],
    queue_id: queue,
  },
  headers,
});
const createQueued = (who: User, queue: string) => {
  const made = withQueue(queue, key());
  return send(who, made.method, made.path, made.body, made.headers);
};

describe("a feed's queue over the routes", () => {
  it("is set when the feed is made and can be changed later", async () => {
    const [first, second] = [await queueIn(ws), await queueIn(ws)];
    const made = await createQueued(user("editor"), first);
    expect(made.status).toBe(201);
    const feed = await dataOf(made);
    expect([feed.queue_id, feed.daily_cap]).toEqual([first, 10]);
    const changed = await send(user("editor"), "PATCH", `${base(ws)}/${feed.id}`, {
      expected_version: feed.version,
      queue_id: second,
      daily_cap: 3,
    });
    expect(changed.status).toBe(200);
    expect(await dataOf(changed)).toMatchObject({ queue_id: second, daily_cap: 3 });
  });

  it("answers a queue of another workspace as a missing one, at create and at a change", async () => {
    const theirs = await queueIn(other);
    const made = await createQueued(user("editor"), theirs);
    const feed = await feedOf();
    const changed = await send(user("editor"), "PATCH", `${base(ws)}/${feed.id}`, {
      expected_version: feed.version,
      queue_id: theirs,
    });
    expect([made.status, changed.status]).toEqual([404, 404]);
  });

  it("refuses a queue that does not serve the feed's channel, at create and at a change", async () => {
    const queue = await queueIn(ws, false);
    const made = await createQueued(user("editor"), queue);
    const changed = await change(await feedOf(), { queue_id: queue });
    for (const answer of [made, changed]) {
      expect([answer.status, (await errorOf(answer))?.details?.reason]).toEqual([
        422,
        "channel_not_in_queue",
      ]);
    }
  });
});

describe("a feed saved with a cap and no queue", () => {
  it("keeps the cap, and the same save again answers the same feed", async () => {
    const body = {
      url: "https://capped.example.test/rss",
      interval_minutes: 60,
      channel_ids: [channel],
      daily_cap: 4,
    };
    const first = await send(user("editor"), "POST", base(ws), body, key());
    const again = await send(user("editor"), "POST", base(ws), body, key());
    expect([first.status, again.status]).toEqual([201, 201]);
    const [made, same] = [await dataOf(first), await dataOf(again)];
    expect([made.queue_id, made.daily_cap, same.id]).toEqual([null, 4, made.id]);
  });

  it("keeps the choice to add signatures, off when not given", async () => {
    const body = { url: "https://signed.example.test/rss", interval_minutes: 60, channel_ids: [channel] };
    const plain = await send(user("editor"), "POST", base(ws), { ...body, url: `${body.url}?a` }, key());
    const signed = await send(user("editor"), "POST", base(ws), { ...body, add_signature: true }, key());
    const other = await send(user("editor"), "POST", base(ws), body, key());
    expect([(await dataOf(plain)).add_signature, (await dataOf(signed)).add_signature, other.status]).toEqual(
      [false, true, 409],
    );
  });

  it("changes the choice to add signatures, and another change keeps it", async () => {
    const feed = await feedOf();
    const on = await dataOf(await change(feed, { add_signature: true }));
    const kept = await dataOf(await change(on, { daily_cap: 3 }));
    const off = await dataOf(await change(kept, { add_signature: false }));
    expect([on.add_signature, kept.add_signature, off.add_signature]).toEqual([true, true, false]);
  });
});

describe("a feed's queue after it is set", () => {
  it("turns a feed back to drafts when its queue is deleted", async () => {
    const queue = await queueIn(ws);
    const feed = await dataOf(await createQueued(user("editor"), queue));
    const gone = await fx.request(`/api/v1/workspaces/${ws}/queues/${queue}`, {
      method: "DELETE",
      headers: { cookie: user("editor").cookie, "if-match": '"1"' },
    });
    expect(gone.status).toBe(204);
    const listed = await dataOf(await send(user("editor"), "GET", base(ws)));
    const items = listed.items as { id: string; queue_id: string | null }[];
    expect(items.find((one) => one.id === feed.id)?.queue_id).toBeNull();
  });

  it("refuses a cap of 0 or 51 and a change of a feed read before the last change", async () => {
    const feed = await feedOf();
    const low = await change(feed, { daily_cap: 0 });
    const high = await change(feed, { daily_cap: 51 });
    expect([low.status, high.status]).toEqual([400, 400]);
    expect((await change(feed, { daily_cap: 2 })).status).toBe(200);
    const stale = await change(feed, { daily_cap: 3 });
    expect([stale.status, (await errorOf(stale))?.details?.reason]).toEqual([409, "stale"]);
  });
});

describe("what the list says for the feeds page", () => {
  it("says to an editor whether the workspace has an approval policy", async () => {
    const listed = async () => (await dataOf(await send(user("editor"), "GET", base(ws)))).approval_policy;
    expect(await listed()).toBe(false);
    const policy = "INSERT INTO app.approval_policies (workspace_id, covered_origins) VALUES ($1, $2)";
    await fx.admin((client) => client.query(policy, [ws, null]));
    expect(await listed()).toBe(true);
    await fx.admin((client) =>
      client.query("UPDATE app.approval_policies SET active = false WHERE workspace_id = $1", [ws]),
    );
  });
});

describe("who may set a feed's queue", () => {
  const outsiders: [string, () => Promise<Record<string, string>>, number[]][] = [
    ["a viewer", async () => ({ cookie: user("viewer").cookie }), [403]],
    ["a custom role without posts.edit", customRole, [403]],
    ["an API key", apiKey, [401, 403]],
    ["a member of another workspace", async () => ({ cookie: user("foreign").cookie }), [404]],
  ];
  it.each(outsiders)("refuses %s at create and at a change", async (_who, headersOf, statuses) => {
    const queue = await queueIn(ws);
    const feed = await feedOf();
    const headers: Record<string, string> = { ...(await headersOf()), ...key() };
    // Who calls is in the headers, which stand over the empty session here.
    const nobody = { id: "", cookie: "" };
    const made = withQueue(queue, headers);
    const answers = [
      await send(nobody, made.method, made.path, made.body, made.headers),
      await send(
        nobody,
        "PATCH",
        `${base(ws)}/${feed.id}`,
        { expected_version: feed.version, queue_id: queue },
        headers,
      ),
    ];
    for (const answer of answers) expect(statuses).toContain(answer.status);
  });
});

async function customRole(): Promise<Record<string, string>> {
  const made = await send(
    user("owner"),
    "POST",
    `/api/v1/workspaces/${ws}/roles`,
    { name: `Reads posts ${++counter}`, permissions: ["posts.view"] },
    key(),
  );
  const role = (await dataOf(made)).id as string;
  const reader = await signedUser(fx, `feed-reader-${counter}`);
  await fx.admin((client) =>
    client.query("INSERT INTO app.workspace_members (workspace_id, user_id, role_id) VALUES ($1, $2, $3)", [
      ws,
      reader.id,
      role,
    ]),
  );
  return { cookie: reader.cookie };
}

async function apiKey(): Promise<Record<string, string>> {
  const made = await mintKey({ fx, org, ws, owner: user("owner") }, ["posts:read", "drafts:create"]);
  return bearer(made.key);
}
