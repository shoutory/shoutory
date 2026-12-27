import { randomUUID } from "node:crypto";
import { SealedSecret } from "@shoutory/core/crypto";
import { createMastodonAdapter } from "@shoutory/provider-mastodon/adapter";
import { mastodonManifest } from "@shoutory/provider-mastodon/manifest";
import { egressFetch } from "@shoutory/provider-sdk/egress";
import { fetchOf } from "@shoutory/provider-sdk/egress/fetch-adapter";
import { createOperatorPolicy } from "@shoutory/provider-sdk/egress/policy";
import { manifestSchema } from "@shoutory/provider-sdk/manifest";
import { snapshotOf } from "@shoutory/provider-sdk/snapshot";
import { fixtureOAuthManifest } from "@shoutory/testkit/fixture-oauth/manifest";
import { createFixtureAdapter } from "@shoutory/testkit/fixture-provider/adapter";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createCredentialService } from "../../src/channels/credentials.js";
import { createLogger } from "../../src/logging/logger.js";
import { leaks } from "../support/canary.js";
import {
  addWorkspaceMember,
  seedChannel,
  seedOrganization,
  seedWorkspace,
  signedUser,
} from "../support/tenancy.js";
import { type Fixture, keys, PEPPER, startFixture } from "./auth/harness.js";

// The mention picker's lookup: who may call it, that a refused call never reaches the provider, what it stores and answers,
// what a failing provider or the egress policy does to it, and that neither the token nor the query reaches an answer or
// a log. The provider is the real adapter against a stand-in for the instance.
type User = { id: string; cookie: string };
const TOKEN = "lookup-access-token-canary-1";
const QUERY = "needle-query-canary";
const PRIVATE_NAME = "internal.example.test";
const SEATS = ["owner", "editor", "viewer"] as const;

let fx: Fixture;
let ws: string;
let other: string;
let lookupChannel: string;
let plainChannel: string;
let outbound: string[] = [];
let mode: "ok" | "error" | "rate" | "empty" | "stall" = "ok";
const users: Record<string, User> = {};
const user = (name: string): User => {
  const found = users[name];
  if (!found) throw new Error(`no user ${name}`);
  return found;
};

// 80 accounts whose handles start like the query: the route must cut them to 10 before it stores or returns any.
const eighty = Array.from({ length: 80 }, (_, at) => ({
  id: `account-${at}`,
  username: `${QUERY}-${at}`,
  acct: `${QUERY}-${at}@example.social`,
  display_name: `Person ${at}`,
}));
const standIn: typeof fetch = async (input, init) => {
  outbound.push(String(input instanceof Request ? input.url : input));
  if (mode === "stall") {
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
    });
  }
  if (mode === "error") return new Response("down", { status: 503 });
  if (mode === "rate") return new Response("slow down", { status: 429, headers: { "retry-after": "30" } });
  return Response.json(mode === "empty" ? [] : eighty);
};
const operator = createOperatorPolicy({
  allowCidrs: [],
  lookup: async (host) => [{ address: host === PRIVATE_NAME ? "10.0.0.5" : "93.184.216.34", family: 4 }],
});
const fetchFor = (_manifest: unknown, host: string | undefined): typeof fetch =>
  host === PRIVATE_NAME || host === "169.254.169.254"
    ? fetchOf((req) => egressFetch(req, { request: { kind: "instance", host }, operator }))
    : standIn;

const fixtureManifest = manifestSchema.parse(fixtureOAuthManifest);
const providers = {
  mastodon: { adapter: createMastodonAdapter(), manifest: mastodonManifest },
  fixture_oauth: {
    adapter: createFixtureAdapter({ baseUrl: "http://127.0.0.1:1", clientId: "c" }),
    manifest: fixtureManifest,
  },
};
async function connected(workspace: string, host: string): Promise<string> {
  const credentials = createCredentialService({
    pool: fx.db.pool("worker"),
    keys,
    pepper: new SealedSecret(PEPPER),
    fetch,
    now: () => new Date(),
    logger: createLogger({ secrets: [], stream: { write: () => undefined } }),
    providers,
  });
  const made = await credentials.connect({
    principal: { principalKind: "job", principalId: randomUUID(), workspaceIds: [workspace] },
    workspaceId: workspace,
    identity: {
      providerId: "mastodon",
      accountKind: "profile",
      providerAccountId: `${host}/${randomUUID()}`,
      instanceHost: host,
      displayName: "Lookup channel",
    },
    tokens: { access_token: TOKEN },
    accessExpiresAt: new Date(Date.now() + 3_600_000),
    snapshot: snapshotOf(mastodonManifest, new Date()),
    audit: { requestId: "req-connect", ipHmac: null },
  });
  return made.channelId;
}

beforeAll(async () => {
  fx = await startFixture({
    secrets: [TOKEN],
    channels: {
      providers: { ...providers },
      fetch: standIn,
      fetchFor,
      pepper: new SealedSecret(PEPPER),
    },
  });
  const founder = await signedUser(fx, "mentions-org");
  ws = await seedWorkspace(fx, await seedOrganization(fx, founder.id));
  for (const seat of SEATS) {
    users[seat] = await signedUser(fx, `mentions-${seat}`);
    await addWorkspaceMember(fx, ws, user(seat).id, seat);
  }
  users.foreign = await signedUser(fx, "mentions-foreign");
  other = await seedWorkspace(fx, await seedOrganization(fx, user("foreign").id));
  await addWorkspaceMember(fx, other, user("foreign").id, "owner");
  lookupChannel = await connected(ws, "social.example");
  plainChannel = await seedChannel(fx, ws, "connected", "mentions-plain", "fixture_oauth");
});
afterAll(() => fx.close());
beforeEach(async () => {
  outbound = [];
  mode = "ok";
  await fx.admin((client) => client.query("DELETE FROM app.mention_cache"));
});

const lookup = (who: User, channel = lookupChannel, query = QUERY, workspace = ws) =>
  fx.request(`/api/v1/workspaces/${workspace}/channels/${channel}/mentions?q=${encodeURIComponent(query)}`, {
    method: "GET",
    headers: { cookie: who.cookie },
  });
const errorOf = async (answer: Response) =>
  ((await answer.json()) as { error?: { code: string; details?: Record<string, unknown> } }).error;
const cached = async () =>
  Number(
    (await fx.admin((client) => client.query("SELECT count(*) AS n FROM app.mention_cache"))).rows[0]?.n,
  );
const setState = (state: string) =>
  fx.admin((client) =>
    client.query("UPDATE app.channels SET connection_state = $2 WHERE id = $1", [lookupChannel, state]),
  );

describe("who may call the lookup", () => {
  it.each([
    ["a viewer", () => lookup(user("viewer")), 403],
    ["a member of another workspace", () => lookup(user("foreign")), 404],
    ["a channel of another workspace", () => lookup(user("owner"), randomUUID()), 404],
  ])("%s is refused and the provider is never called", async (_who, call, status) => {
    expect((await lookup(user("editor"))).status).toBe(200);
    outbound = [];
    expect((await call()).status).toBe(status);
    expect(outbound).toEqual([]);
  });

  it("an archived workspace is refused 409 workspace_archived with no provider call", async () => {
    await fx.admin((client) =>
      client.query("UPDATE app.workspaces SET archived_at = now() WHERE id = $1", [ws]),
    );
    const answer = await lookup(user("editor"));
    await fx.admin((client) =>
      client.query("UPDATE app.workspaces SET archived_at = NULL WHERE id = $1", [ws]),
    );
    expect([answer.status, (await errorOf(answer))?.details?.reason]).toEqual([409, "workspace_archived"]);
    expect(outbound).toEqual([]);
  });

  it.each(["disabled", "needs_reconnect", "disconnected"])(
    "a channel in %s is refused 409 channel_not_connected with no provider call",
    async (state) => {
      await setState(state);
      const answer = await lookup(user("editor"));
      await setState("connected");
      expect([answer.status, (await errorOf(answer))?.details?.reason]).toEqual([
        409,
        "channel_not_connected",
      ]);
      expect(outbound).toEqual([]);
    },
  );

  it.each(["a", "a".repeat(65)])(
    "a query of %j characters is refused 400 with no provider call",
    async (query) => {
      expect((await lookup(user("editor"), lookupChannel, query)).status).toBe(400);
      expect(outbound).toEqual([]);
    },
  );

  it("a provider that cannot look accounts up answers none, calls no one and caches nothing", async () => {
    const answer = await lookup(user("editor"), plainChannel);
    expect([answer.status, ((await answer.json()) as { data: unknown[] }).data]).toEqual([200, []]);
    expect(outbound).toEqual([]);
    expect(await cached()).toBe(0);
  });
});

describe("what the lookup stores and answers", () => {
  it("an answer of 80 accounts returns and stores 10, and a second call within 30 days is the cache", async () => {
    const first = await lookup(user("editor"));
    const text = await first.text();
    const listed = (JSON.parse(text) as { data: { handle: string }[] }).data;
    expect([first.status, listed.length, await cached()]).toEqual([200, 10, 10]);
    expect(outbound).toHaveLength(1);
    expect(new URL(outbound[0] ?? "").searchParams.get("q")).toBe(QUERY);
    expect(new URL(outbound[0] ?? "").searchParams.get("limit")).toBe("10");
    const second = await lookup(user("editor"));
    expect(outbound).toHaveLength(1);
    expect((await second.json()) as unknown).toEqual(JSON.parse(text));
    const everything = [text, ...fx.logged].join("\n");
    expect(leaks(everything, [TOKEN])).toEqual([]);
    expect(fx.logged.join("\n")).not.toContain(QUERY);
  });

  it("a row older than 30 days is fetched again", async () => {
    await lookup(user("editor"));
    await fx.admin((client) =>
      client.query("UPDATE app.mention_cache SET fetched_at = now() - interval '31 days'"),
    );
    await lookup(user("editor"));
    expect(outbound).toHaveLength(2);
  });

  it("a query nobody matches answers none and caches nothing", async () => {
    mode = "empty";
    const answer = await lookup(user("editor"));
    expect([answer.status, ((await answer.json()) as { data: unknown[] }).data, await cached()]).toEqual([
      200,
      [],
      0,
    ]);
  });
});

describe("a lookup that fails", () => {
  it.each([
    ["a provider that is down", "error", 503, "service_unavailable", "mention_lookup_failed"],
    ["a provider that limits the account", "rate", 429, "too_many_requests", undefined],
    ["an instance that never answers", "stall", 503, "service_unavailable", "mention_lookup_failed"],
  ] as const)(
    "%s is a refusal, never an empty list, and caches nothing",
    async (_what, how, status, code, reason) => {
      mode = how;
      const answer = await lookup(user("editor"));
      const error = await errorOf(answer);
      expect([answer.status, error?.code, error?.details?.reason]).toEqual([status, code, reason]);
      expect(await cached()).toBe(0);
      expect(fx.logged.join("\n")).not.toContain(QUERY);
    },
    15_000,
  );

  it.each(["169.254.169.254", PRIVATE_NAME])(
    "an instance at %s is refused by the egress policy with the same refusal, and caches nothing",
    async (host) => {
      const channel = await connected(ws, host);
      const answer = await lookup(user("editor"), channel);
      const error = await errorOf(answer);
      expect([answer.status, error?.code, error?.details?.reason]).toEqual([
        503,
        "service_unavailable",
        "mention_lookup_failed",
      ]);
      expect(outbound).toEqual([]);
      expect(await cached()).toBe(0);
    },
  );

  it("60 lookups of one channel in 5 minutes are allowed and the next is 429 with a Retry-After", async () => {
    const channel = await connected(ws, "throttled.example");
    for (let at = 0; at < 60; at++) {
      expect((await lookup(user("editor"), channel, `prefix-${at}`)).status).toBe(200);
    }
    const refused = await lookup(user("editor"), channel, "one-more");
    expect([refused.status, Number(refused.headers.get("retry-after")) > 0]).toEqual([429, true]);
  });
});
