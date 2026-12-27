import { createHash, randomUUID } from "node:crypto";
import { SealedSecret } from "@shoutory/core/crypto";
import { createMastodonAdapter } from "@shoutory/provider-mastodon/adapter";
import { mastodonManifest } from "@shoutory/provider-mastodon/manifest";
import { startMastodonSimulator } from "@shoutory/provider-mastodon/simulator";
import type { RevokeInput } from "@shoutory/provider-sdk/adapter";
import { egressFetch } from "@shoutory/provider-sdk/egress";
import { fetchOf } from "@shoutory/provider-sdk/egress/fetch-adapter";
import { createOperatorPolicy } from "@shoutory/provider-sdk/egress/policy";
import { manifestSchema } from "@shoutory/provider-sdk/manifest";
import { fixtureOAuthManifest } from "@shoutory/testkit/fixture-oauth/manifest";
import { startFixtureOAuthSimulator } from "@shoutory/testkit/fixture-oauth/simulator";
import { createFixtureAdapter } from "@shoutory/testkit/fixture-provider/adapter";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ipSubject } from "../../src/auth/throttle.js";
import { leaks } from "../support/canary.js";
import { FAKE_CLIENT } from "../support/oauth-fake.js";
import { bucketTokens, cookieNamed, DEVICE_COOKIE, newToken } from "../support/portal.js";
import { sendAsSessionsEnd } from "../support/session-ends.js";
import { drainBucket, postShareOpen, type ShareKind } from "../support/share.js";
import { addWorkspaceMember, seedOrganization, seedWorkspace, signedUser } from "../support/tenancy.js";
import { type Fixture, freshPeer, PEPPER, startFixture } from "./auth/harness.js";

// A client connects an account through a connect link: no seat, one provider fixed by the link, the channel waiting for
// a member. The routes answer only to a live session of the connect kind.
const GENERIC = "fixture_oauth";
const SECRET = "fixture_secret";
const HANDLE = "Client-Handle";
const CONNECT = "connect" as unknown as ShareKind;
const START = "/api/share/connect/start";
const PAGE = "/api/share/connect";
const INTERNAL = "internal.example.test";
const PUBLIC_HOST = "public.example.test";

type User = { id: string; cookie: string };
let fx: Fixture;
let sim: Awaited<ReturnType<typeof startFixtureOAuthSimulator>>;
let mastodonSim: Awaited<ReturnType<typeof startMastodonSimulator>>;
let org: string;
let workspace: string;
let admin: User;
const revoked: string[] = [];
// Runs right after the provider has granted access, so a row can end something while the client is away.
let afterGrant: (() => Promise<unknown>) | undefined;
const hostsFetched: (string | undefined)[] = [];

function fixtureAdapter() {
  const real = createFixtureAdapter({ baseUrl: sim.url, clientId: FAKE_CLIENT, issuer: sim.url });
  const connect = real.connect;
  if (connect === undefined || connect.identity === undefined || connect.exchangeCode === undefined)
    throw new Error("the fixture adapter has no connect");
  const { identity, exchangeCode } = connect;
  return {
    ...real,
    connect: {
      ...connect,
      exchangeCode: async (...args: Parameters<typeof exchangeCode>) => {
        const answer = await exchangeCode(...args);
        await afterGrant?.();
        return answer;
      },
      identity: async (...args: Parameters<typeof identity>) => {
        const answer = await identity(...args);
        return answer.identity ? { ...answer, identity: { ...answer.identity, handle: HANDLE } } : answer;
      },
    },
    revoke: async (_context: unknown, input: RevokeInput) => {
      revoked.push(input.accessToken.expose());
    },
  };
}

const operator = createOperatorPolicy({
  allowCidrs: [],
  lookup: async (host) => [{ address: host === INTERNAL ? "10.0.0.5" : "93.184.216.34", family: 4 }],
});
const toMastodon: typeof fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  return fetch(new URL(`${url.pathname}${url.search}`, mastodonSim.url), init);
};
const fetchFor = (manifest: { id: string }, host: string | undefined): typeof fetch => {
  if (manifest.id === GENERIC) return fetch;
  hostsFetched.push(host);
  return host === INTERNAL
    ? fetchOf((req) => egressFetch(req, { request: { kind: "instance", host }, operator }))
    : toMastodon;
};

beforeAll(async () => {
  sim = await startFixtureOAuthSimulator({ now: () => new Date() });
  mastodonSim = await startMastodonSimulator({ now: () => new Date() });
  fx = await startFixture({
    channels: {
      providers: {
        [GENERIC]: { adapter: fixtureAdapter(), manifest: manifestSchema.parse(fixtureOAuthManifest) },
        [mastodonManifest.id]: { adapter: createMastodonAdapter(), manifest: mastodonManifest },
        [SECRET]: {
          adapter: createFixtureAdapter({ baseUrl: sim.url }),
          manifest: manifestSchema.parse({
            ...fixtureOAuthManifest,
            id: SECRET,
            displayName: "Secret Network",
            auth: { method: "bot_token" },
          }),
        },
      },
      fetch,
      fetchFor,
      pepper: new SealedSecret(PEPPER),
    },
  });
  const founder = await signedUser(fx, "connect-link-founder");
  org = await seedOrganization(fx, founder.id);
  workspace = await seedWorkspace(fx, org);
  admin = await signedUser(fx, "connect-link-admin");
  await addWorkspaceMember(fx, workspace, admin.id, "admin");
}, 90_000);
afterAll(async () => {
  await sim.close();
  await mastodonSim.close();
  await fx.close();
});

const q = <T>(sql: string, params: unknown[] = []) =>
  fx.admin(async (c) => (await c.query(sql, params)).rows as T[]);
const linksUrl = (ws = workspace) => `/api/v1/workspaces/${ws}/share-links`;
let linkKeys = 0;
const makeLink = (who: User, body: Record<string, unknown> = {}, ws = workspace) =>
  fx.request(linksUrl(ws), {
    method: "POST",
    headers: { cookie: who.cookie, "idempotency-key": `link-key-${++linkKeys}` },
    body: { kind: "connect", provider_id: GENERIC, expires_in_days: 14, ...body },
  });
const tokenOf = async (answer: Response): Promise<string> => {
  const { url } = ((await answer.json()) as { data: { url: string } }).data;
  return new URL(url, "https://app.example.test").hash.replace("#token=", "");
};

// A client with a live session of a fresh link: the device cookie its open answer set.
async function session(body: Record<string, unknown> = {}, maker: User = admin, ws = workspace) {
  const made = await makeLink(maker, body, ws);
  expect([made.status, "the connect link is created"]).toEqual([201, "the connect link is created"]);
  const token = await tokenOf(made);
  const peer = freshPeer();
  const { response } = await postShareOpen(fx, token, CONNECT, { peer });
  const device = cookieNamed(response, DEVICE_COOKIE)?.value;
  if (!device) throw new Error("the open route did not open a connect link");
  const link =
    (await q<{ id: string }>("SELECT id FROM app.share_links ORDER BY id DESC LIMIT 1"))[0]?.id ?? "";
  return { token, peer, link, cookie: `${DEVICE_COOKIE}=${device}` };
}
type Session = Awaited<ReturnType<typeof session>>;

const startAs = (s: Session, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}) =>
  fx.request(START, { method: "POST", peer: s.peer, headers: { cookie: s.cookie, ...headers }, body: extra });
const authorizeUrl = async (answer: Response) =>
  ((await answer.json()) as { data: { authorize_url: string } }).data.authorize_url;
async function approved(url: string): Promise<URLSearchParams> {
  const answer = await fetch(url, { redirect: "manual" });
  return new URL(answer.headers.get("location") ?? "").searchParams;
}
const callbackAs = (s: Session, params: URLSearchParams, provider = GENERIC) =>
  fx.request(`/api/v1/connect/${provider}/callback?${params}`, {
    peer: s.peer,
    headers: { cookie: s.cookie },
  });
async function runFlow(s: Session) {
  const answer = await startAs(s);
  expect(answer.status).toBe(200);
  const url = await authorizeUrl(answer);
  const state = new URL(url).searchParams.get("state") ?? "";
  const back = await callbackAs(s, await approved(url));
  return {
    url,
    state,
    back,
    location: new URL(back.headers.get("location") ?? "", "https://app.example.test"),
  };
}
const reasonOf = (answer: Response) =>
  new URL(answer.headers.get("location") ?? "", "https://app.example.test").searchParams.get("reason");
const flowCount = async () =>
  Number((await q<{ n: string }>("SELECT count(*) AS n FROM app.oauth_flows"))[0]?.n);

describe("creating a connect link", () => {
  it.each([
    ["owner", 201],
    ["admin", 201],
    ["editor", 403],
    ["approver", 403],
    ["viewer", 403],
  ] as const)("creating a connect link as %s gets %i: it needs channels.manage", async (role, status) => {
    const ws = await seedWorkspace(fx, org);
    const who = await signedUser(fx, `connect-link-${role}`);
    await addWorkspaceMember(fx, ws, who.id, role);
    const answer = await makeLink(who, {}, ws);
    expect(answer.status).toBe(status);
    if (status === 201) {
      const { url } = ((await answer.json()) as { data: { url: string } }).data;
      expect(new URL(url, "https://app.example.test").pathname).toBe("/share/connect");
      expect(answer.headers.get("cache-control")).toContain("no-store");
    }
  });
});

describe("a connect link asked for by a session that ends under the request", () => {
  it("is not made", async () => {
    const who = await signedUser(fx, "connect-link-ended");
    await addWorkspaceMember(fx, workspace, who.id, "admin");
    const answer = await sendAsSessionsEnd(fx, who.id, () => makeLink(who));
    const made = await q("SELECT 1 FROM app.share_links WHERE created_by = $1", [who.id]);
    expect([answer.status, made]).toEqual([401, []]);
  });
});

describe("which providers and hosts a connect link accepts", () => {
  const MASTODON = mastodonManifest.id;
  it.each([
    ["a provider that cannot be linked (it takes a pasted secret)", { provider_id: SECRET }, 400],
    ["a provider that is not registered", { provider_id: "no_such_provider" }, 400],
    ["no provider", { provider_id: undefined }, 400],
    ["a provider with hosts and no host", { provider_id: MASTODON }, 422],
    ["a host for a provider that has none", { provider_id: GENERIC, instance_host: PUBLIC_HOST }, 422],
    ["a host that is not a host", { provider_id: MASTODON, instance_host: "not a host/path?x" }, 422],
    ["a provider with hosts and a valid host", { provider_id: MASTODON, instance_host: PUBLIC_HOST }, 201],
    ["a provider with no hosts and none given", { provider_id: GENERIC }, 201],
  ])("answers %s with %i", async (_name, body, status) => {
    const before = Number((await q<{ n: string }>("SELECT count(*) AS n FROM app.share_links"))[0]?.n);
    const answer = await makeLink(admin, body);
    expect(answer.status).toBe(status);
    const after = Number((await q<{ n: string }>("SELECT count(*) AS n FROM app.share_links"))[0]?.n);
    expect(after).toBe(before + (status === 201 ? 1 : 0));
  });
});

describe("the host a connect link fixes", () => {
  it("the link host goes through egressFetch: a private host is refused and a public one starts", async () => {
    const refused = await session({ provider_id: mastodonManifest.id, instance_host: INTERNAL });
    const answer = await startAs(refused);
    const body = (await answer.json()) as { error?: { code: string; details?: { reason?: string } } };
    expect([answer.status, body.error?.details?.reason]).toEqual([422, "address_not_allowed"]);
    expect(hostsFetched).toContain(INTERNAL);
    const open = await session({ provider_id: mastodonManifest.id, instance_host: PUBLIC_HOST });
    const started = await startAs(open);
    expect(started.status).toBe(200);
    expect(new URL(await authorizeUrl(started)).host).toBe(PUBLIC_HOST);
  });
});

describe("a link whose maker can no longer manage channels", () => {
  const read = async (answer: Response) => [
    answer.status,
    ((await answer.json()) as { error?: { code: string } }).error?.code,
  ];
  it.each([
    ["removed", "DELETE FROM app.workspace_members WHERE workspace_id = $1 AND user_id = $2"],
    [
      "demoted",
      `UPDATE app.workspace_members SET role_id = (SELECT r.id FROM app.roles AS r
         WHERE r.workspace_id IS NULL AND r.key = 'viewer') WHERE workspace_id = $1 AND user_id = $2`,
    ],
  ])("answers the page and the start as it does for a revoked link (maker %s)", async (name, change) => {
    const maker = await signedUser(fx, `connect-link-maker-${name}`);
    await addWorkspaceMember(fx, workspace, maker.id, "admin");
    const s = await session({}, maker);
    const revokedLink = await session();
    await q("UPDATE app.share_links SET revoked_at = now() WHERE id = $1", [revokedLink.link]);
    await q(change, [workspace, maker.id]);
    const flowsBefore = await flowCount();
    const hostsBefore = hostsFetched.length;
    const asked = (link: Session) =>
      Promise.all([
        fx.request(PAGE, { peer: link.peer, headers: { cookie: link.cookie } }).then(read),
        startAs(link).then(read),
      ]);
    expect(await asked(s)).toEqual(await asked(revokedLink));
    expect(await asked(s)).toEqual([
      [401, "unauthenticated"],
      [401, "unauthenticated"],
    ]);
    expect([await flowCount(), hostsFetched.length]).toEqual([flowsBefore, hostsBefore]);
  });
});

describe("what the link callback answers", () => {
  it("the link callback URL carries no workspace, channel id or redirect parameter", async () => {
    const s = await session();
    const redirect = await startAs(s, { redirect_url: "https://evil.example.test/", return_to: "/x" });
    expect(redirect.status).toBe(400);
    const { location, back } = await runFlow(s);
    expect(back.status).toBe(302);
    expect([
      location.pathname,
      [...new Set(location.searchParams.keys())],
      location.searchParams.get("reason"),
    ]).toEqual(["/share/connect", ["reason"], "connected"]);
    const [channel] = await q<{ id: string }>(
      "SELECT id FROM app.channels WHERE connected_via_share_link_id = $1",
      [s.link],
    );
    expect([workspace, channel?.id ?? "", s.link].filter((id) => location.href.includes(id))).toEqual([]);
    // A new account waits for a member's confirmation and is not announced; a channel the link connects again is.
    const events = () =>
      q("SELECT type, payload->>'state' AS state FROM app.outbox WHERE payload->>'channel_id' = $1", [
        channel?.id,
      ]);
    expect(await events()).toEqual([]);
    const renewedAt = () =>
      q<{ at: Date | null }>("SELECT link_renewed_at AS at FROM app.channels WHERE id = $1", [channel?.id]);
    expect((await renewedAt())[0]?.at).toBeNull();
    await q("UPDATE app.channels SET connection_state = 'needs_reconnect' WHERE id = $1", [channel?.id]);
    const again = await runFlow(await session());
    expect(await events()).toEqual([{ type: "channel.connected", state: "connected" }]);
    // The client is told the account is connected, and the channel remembers that a link renewed it.
    expect(again.location.searchParams.get("reason")).toBe("renewed");
    expect((await renewedAt())[0]?.at).toBeInstanceOf(Date);
  });

  it("connecting a different account than expected is refused with the reason, and the unused grant is revoked", async () => {
    const s = await session({ expected_account: "someone-else" });
    const before = revoked.length;
    const { location } = await runFlow(s);
    expect([location.pathname, location.searchParams.get("reason")]).toEqual([
      "/share/connect",
      "connect_wrong_account",
    ]);
    expect(await q("SELECT id FROM app.channels WHERE connected_via_share_link_id = $1", [s.link])).toEqual(
      [],
    );
    expect(revoked.length).toBe(before + 1);
    const matching = await session({ expected_account: `@${HANDLE.toLowerCase()}` });
    const ok = await runFlow(matching);
    // The row above connected this account already, so this link renews it.
    expect(ok.location.searchParams.get("reason")).toBe("renewed");
  });
});

describe("a link connect of an account whose channel a member turned off", () => {
  it("is refused with the reason, leaves an audit row and ends the unused grant", async () => {
    const own = await seedWorkspace(fx, org);
    await addWorkspaceMember(fx, own, admin.id, "admin");
    const s = await session({}, admin, own);
    await runFlow(s);
    const [channel] = await q<{ id: string }>(
      "SELECT id FROM app.channels WHERE connected_via_share_link_id = $1",
      [s.link],
    );
    await q(
      `UPDATE app.channels SET connection_state = 'disabled', state_reason = 'admin_disabled',
         reconnect_deadline = now() + interval '10 days' WHERE id = $1`,
      [channel?.id],
    );
    const before = revoked.length;
    const { location } = await runFlow(s);
    expect([location.pathname, location.searchParams.get("reason")]).toEqual([
      "/share/connect",
      "connect_refused",
    ]);
    expect(revoked.length).toBe(before + 1);
    const state = await q<{ connection_state: string }>(
      "SELECT connection_state FROM app.channels WHERE id = $1",
      [channel?.id],
    );
    expect(state).toEqual([{ connection_state: "disabled" }]);
    const audited = await q<{ n: string }>(
      "SELECT count(*) AS n FROM app.audit_logs WHERE action = 'channel.connect_refused' AND resource_id = $1",
      [channel?.id],
    );
    expect(Number(audited[0]?.n)).toBe(1);
  });
});

describe("a connect that stores nothing after the provider granted access", () => {
  const linkEnds = async () => {
    const s = await session();
    afterGrant = () => q("UPDATE app.share_links SET revoked_at = now() WHERE id = $1", [s.link]);
    return (await runFlow(s)).location.searchParams.get("reason");
  };
  const memberReconnectsAnotherAccount = async () => {
    const [target] = await q<{ id: string }>(
      `INSERT INTO app.channels (workspace_id, provider_id, account_kind, provider_account_id, display_name,
         connection_state) VALUES ($1, $2, 'profile', $3, 'reconnect target', 'needs_reconnect') RETURNING id`,
      [workspace, GENERIC, randomUUID()],
    );
    const started = await fx.request(`/api/v1/workspaces/${workspace}/connect/${GENERIC}/start`, {
      method: "POST",
      headers: { cookie: admin.cookie, "idempotency-key": randomUUID() },
      body: { channel_id: target?.id },
    });
    expect(started.status).toBe(200);
    const back = await fx.request(
      `/api/v1/connect/${GENERIC}/callback?${await approved(await authorizeUrl(started))}`,
      { headers: { cookie: admin.cookie } },
    );
    return reasonOf(back);
  };

  it.each([
    ["the link ends while the client is away", linkEnds, "connect_refused"],
    ["a member's reconnect returns another account", memberReconnectsAnotherAccount, "connect_wrong_account"],
  ])("%s: the unused grant is ended at the provider", async (_name, scenario, reason) => {
    const before = revoked.length;
    try {
      expect(await scenario()).toBe(reason);
    } finally {
      afterGrant = undefined;
    }
    expect(revoked.length).toBe(before + 1);
  });
});

describe("what a connect session may spend", () => {
  it("start and callback are throttled per IP and per link", async () => {
    const s = await session();
    expect((await startAs(s)).status).toBe(200);
    await drainBucket(fx, "connect_link", s.link);
    const perLink = await startAs(s);
    expect([perLink.status, perLink.headers.get("retry-after") !== null]).toEqual([429, true]);
    const t = await session();
    expect((await startAs(t)).status).toBe(200);
    await drainBucket(fx, "connect_link_ip", t.peer);
    expect((await startAs(t)).status).toBe(429);
    const u = await session();
    await callbackAs(u, await approved(await authorizeUrl(await startAs(u))));
    const params = await approved(await authorizeUrl(await startAs(u)));
    await drainBucket(fx, "connect_link_callback", u.link);
    const limited = await callbackAs(u, params);
    expect(reasonOf(limited)).toBe("connect_rate_limited");
    const v = await session();
    const viaIp = await approved(await authorizeUrl(await startAs(v)));
    await drainBucket(fx, "connect_link_ip", v.peer);
    expect(reasonOf(await callbackAs(v, viaIp))).toBe("connect_rate_limited");
  });

  it("a return with a cookie that opens nothing takes one portal read of its address", async () => {
    const peer = freshPeer();
    const stranger = () =>
      callbackAs(
        { token: "", peer, link: "", cookie: `${DEVICE_COOKIE}=${newToken()}` },
        new URLSearchParams({ state: "unknown-state-1" }),
      );
    expect(reasonOf(await stranger())).toBe("connect_sign_in");
    expect(Math.round((await bucketTokens(fx, "portal_read", ipSubject(peer))) ?? 0)).toBe(119);
    await drainBucket(fx, "portal_read", ipSubject(peer));
    expect(reasonOf(await stranger())).toBe("connect_rate_limited");
  });

  it("CSRF: the H-09 start POST from another origin, or without the web client header, starts nothing", async () => {
    const s = await session();
    const before = await flowCount();
    const answers = await Promise.all([
      startAs(s, {}, { "sec-fetch-site": "cross-site", origin: "https://evil.example.test" }),
      startAs(s, {}, { "x-shoutory-client": "other" }),
    ]);
    const codes = await Promise.all(
      answers.map(async (a) => [a.status, ((await a.json()) as { error: { code: string } }).error.code]),
    );
    expect(codes).toEqual([
      [403, "csrf_rejected"],
      [403, "csrf_rejected"],
    ]);
    expect(await flowCount()).toBe(before);
  });
});

describe("a channel a link connected", () => {
  it("answers 409 to a disable while it waits for confirmation, and offers confirm instead", async () => {
    const [channel] = await q<{ id: string }>(
      `INSERT INTO app.channels (workspace_id, provider_id, account_kind, provider_account_id, display_name,
         connection_state) VALUES ($1, $2, 'profile', 'acct-pending-route', 'Waiting', 'pending_confirmation')
       RETURNING id`,
      [workspace, GENERIC],
    );
    const base = `/api/v1/workspaces/${workspace}/channels/${channel?.id}`;
    const disable = await fx.request(`${base}/disable`, {
      method: "POST",
      headers: { cookie: admin.cookie },
    });
    expect(disable.status).toBe(409);
    const shown = await fx.request(base, { headers: { cookie: admin.cookie } });
    const { data } = (await shown.json()) as { data: { connection_state: string; actions: string[] } };
    expect([data.connection_state, data.actions]).toEqual([
      "pending_confirmation",
      ["confirm", "rename", "disconnect"],
    ]);
  });
});

describe("confirming a channel a link connected", () => {
  const waiting = async (): Promise<string> =>
    String(
      (
        await q<{ id: string }>(
          `INSERT INTO app.channels (workspace_id, provider_id, account_kind, provider_account_id, display_name,
             connection_state) VALUES ($1, $2, 'profile', $3, 'Waiting', 'pending_confirmation') RETURNING id`,
          [workspace, GENERIC, `acct-confirm-${Math.random()}`],
        )
      )[0]?.id,
    );
  const confirm = (who: User, channel: string) =>
    fx.request(`/api/v1/workspaces/${workspace}/channels/${channel}/confirm`, {
      method: "POST",
      headers: { cookie: who.cookie },
    });

  it("lets an admin confirm it once, answers 409 to a second confirm and refuses a viewer", async () => {
    const channel = await waiting();
    const viewer = await signedUser(fx, "connect-link-confirm-viewer");
    await addWorkspaceMember(fx, workspace, viewer.id, "viewer");
    expect((await confirm(viewer, channel)).status).toBe(403);
    const done = await confirm(admin, channel);
    expect(done.status).toBe(200);
    expect(((await done.json()) as { data: { connection_state: string } }).data.connection_state).toBe(
      "connected",
    );
    expect((await confirm(admin, channel)).status).toBe(409);
  });
});

describe("what a connect link leaves behind", () => {
  it("the link token and the state are absent from URLs, logs and answers in every encoded form", async () => {
    const s = await session();
    const page = await fx.request(PAGE, { peer: s.peer, headers: { cookie: s.cookie } });
    expect(page.status).toBe(200);
    const { state, back } = await runFlow(s);
    const seen = [
      await page.text(),
      back.headers.get("location") ?? "",
      await back.text(),
      fx.logged.join("\n"),
    ];
    const forms = [s.token, state, createHash("sha256").update(s.token).digest("hex")];
    expect(leaks(seen.join("\n"), forms)).toEqual([]);
    const tokenInUrl = await fx.request(`${PAGE}?token=${s.token}`, {
      peer: s.peer,
      headers: { cookie: s.cookie },
    });
    expect(tokenInUrl.status).toBeGreaterThanOrEqual(400);
  });
});
