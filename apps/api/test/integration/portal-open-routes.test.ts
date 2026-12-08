import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ipSubject } from "../../src/auth/throttle.js";
import {
  bucketTokens,
  cookieNamed,
  cookiesOf,
  DEVICE_COOKIE,
  grantRow,
  ipBucket,
  linkBucket,
  loadPage,
  NONCE_COOKIE,
  newToken,
  OPEN,
  PAGE,
  type PortalWorld,
  plantPortal,
  postOpen,
  probe,
  probeState,
} from "../support/portal.js";
import { seedOrganization, signedUser } from "../support/tenancy.js";
import { type Fixture, freshPeer, startFixture, WEB } from "./auth/harness.js";

let fx: Fixture;
let org: string;
let owner: string;
beforeAll(async () => {
  fx = await startFixture();
  const founder = await signedUser(fx, "portal-open");
  owner = founder.id;
  org = await seedOrganization(fx, founder.id);
});
afterAll(() => fx.close());

const plant = (options: Parameters<typeof plantPortal>[3] = {}): Promise<PortalWorld> =>
  plantPortal(fx, org, owner, options);
const deviceOf = (response: Response) => cookieNamed(response, DEVICE_COOKIE);
const DAY = 86_400;

describe("a scanner that opens the emailed link", () => {
  it("GET twice, HEAD and a prefetch leave the grant unopened and create no session", async () => {
    const world = await plant();
    const requests = [
      fx.request(PAGE),
      fx.request(PAGE),
      fx.request(PAGE, { method: "HEAD" }),
      fx.request(OPEN, { method: "GET" }),
      fx.request(OPEN, { method: "HEAD" }),
      fx.request("/review", { headers: { purpose: "prefetch", "sec-purpose": "prefetch" } }),
    ];
    const answers = await Promise.all(requests);
    for (const answer of answers) expect(cookiesOf(answer).map((c) => c.name)).not.toContain(DEVICE_COOKIE);
    expect(answers[0]?.status).toBe(200);
    expect(answers[0]?.headers.get("cache-control")).toBe("no-store");
    const row = await grantRow(fx, world.grant);
    expect([row.token_consumed_at, row.device_cookie_hash]).toEqual([null, null]);
    expect(await linkBucket(fx, world.token)).toBeUndefined();
    expect(await probeState(fx, world.device)).toBe("none");
  });
});

describe("the open POST needs the page that loaded it", () => {
  const SPENT = "an open POST without the nonce echoed from its cookie, or with a missing x-shoutory-client";

  it.each([
    ["no nonce cookie", { cookieNonce: false }],
    ["no nonce in the body", { nonce: null }],
    ["a different nonce in the body", { nonce: "Zm9yZ2VkLW5vbmNlLXZhbHVlLTE" }],
  ] as const)(
    `${SPENT} (%s): refused, the grant is untouched and only the IP bucket is spent`,
    async (_title, how) => {
      const world = await plant();
      const peer = freshPeer();
      const { response } = await postOpen(fx, world.token, { peer, ...how });
      expect([response.status, ((await response.json()) as { error: { code: string } }).error.code]).toEqual([
        400,
        "link_unusable",
      ]);
      expect((await grantRow(fx, world.grant)).token_consumed_at).toBeNull();
      expect(await ipBucket(fx, peer)).toBeLessThan(10);
      expect(await linkBucket(fx, world.token)).toBeUndefined();
    },
  );

  it.each([
    [
      "a missing x-shoutory-client header",
      { "content-type": "application/json", "sec-fetch-site": "same-origin", origin: WEB.origin },
    ],
    [
      "a cross-origin request",
      { ...WEB, "sec-fetch-site": "cross-site", origin: "https://evil.example.test" },
    ],
  ])("%s is refused as a forged request before anything is spent", async (_title, headers) => {
    const world = await plant();
    const peer = freshPeer();
    const page = await loadPage(fx, peer);
    const answer = await fx.app.request(
      OPEN,
      {
        method: "POST",
        headers: { ...headers, cookie: page.cookie },
        body: JSON.stringify({ token: world.token, nonce: page.nonce, remember: false }),
      },
      { incoming: { socket: { remoteAddress: peer } } },
    );
    expect(answer.status).toBe(403);
    expect(((await answer.json()) as { error: { code: string } }).error.code).toBe("csrf_rejected");
    expect((await grantRow(fx, world.grant)).token_consumed_at).toBeNull();
    expect(await linkBucket(fx, world.token)).toBeUndefined();
  });
});

describe("the cookies", () => {
  it("every cookie attribute of the nonce and the device cookie is asserted", async () => {
    const world = await plant();
    const page = await loadPage(fx);
    const nonce = cookieNamed(page.response, NONCE_COOKIE);
    expect(nonce?.attributes).toEqual({
      "max-age": "600",
      path: "/",
      httponly: true,
      secure: true,
      samesite: "Strict",
    });
    expect(nonce?.value).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(nonce?.value).toBe(page.nonce);
    const opened = await postOpen(fx, world.token);
    expect(opened.body.data?.state).toBe("opened");
    const device = deviceOf(opened.response);
    expect(device?.attributes).toEqual({ path: "/", httponly: true, secure: true, samesite: "Lax" });
    expect(device?.value).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const cleared = cookieNamed(opened.response, NONCE_COOKIE);
    expect(cleared?.value).toBe("");
    expect(cleared?.attributes["max-age"]).toBe("0");
    expect(opened.response.headers.get("cache-control")).toBe("no-store");
  });

  it.each([
    ["a grant that ends in 14 days", 14, 14 * DAY],
    ["a grant that ends in 60 days", 60, 30 * DAY],
  ])(
    "remember this device: Max-Age = min(30 d, expiry - now) for %s, otherwise no Max-Age",
    async (_title, days, expected) => {
      const remembered = await plant({ expiresInDays: days });
      const kept = await postOpen(fx, remembered.token, { remember: true });
      expect(Math.abs(Number(deviceOf(kept.response)?.attributes["max-age"]) - expected)).toBeLessThan(10);
      const session = await plant({ expiresInDays: days });
      const plain = await postOpen(fx, session.token, { remember: false });
      expect(deviceOf(plain.response)?.attributes["max-age"]).toBeUndefined();
    },
  );
});

describe("one open only", () => {
  it("the first open POST consumes the token; a second POST of it opens nothing and sets no cookie, even with the first device's own cookie", async () => {
    const world = await plant();
    const first = await postOpen(fx, world.token);
    expect(first.body.data?.state).toBe("opened");
    const device = deviceOf(first.response)?.value ?? "";
    const stored = await grantRow(fx, world.grant);
    expect(stored.token_consumed_at).not.toBeNull();
    expect(stored.device_cookie_hash).not.toBeNull();
    expect(await probeState(fx, device)).toBe("ready");
    const second = await postOpen(fx, world.token, { device });
    expect(second.body.data?.state).toBe("opened");
    expect(deviceOf(second.response)).toBeUndefined();
    expect(await probeState(fx, device)).toBe("ready");
    expect((await grantRow(fx, world.grant)).device_cookie_hash).toEqual(stored.device_cookie_hash);
  });
});

describe("a device cookie and another link", () => {
  const worlds = async (state: "consumed" | "revoked") => {
    const a = await plant({ expiresInDays: 14 });
    const opened = await postOpen(fx, a.token);
    const deviceA = deviceOf(opened.response)?.value ?? "";
    const b = await plant({ state, expiresInDays: 20 });
    return { a, deviceA, b };
  };
  const readsOnlyA = async (world: Awaited<ReturnType<typeof worlds>>) => {
    const answer = (await (await probe(fx, world.deviceA)).json()) as {
      data: { state: string; expires_at: string };
    };
    expect(answer.data.state).toBe("ready");
    expect(
      Math.abs(
        new Date(answer.data.expires_at).getTime() - (await grantRow(fx, world.a.grant)).expires_at.getTime(),
      ),
    ).toBeLessThan(1000);
  };

  it.each(["consumed", "revoked"] as const)(
    "device cookie A with link B's open POST (B %s) is refused, the cookie is untouched and A still reads only A",
    async (state) => {
      const world = await worlds(state);
      const before = await grantRow(fx, world.b.grant);
      const refused = await postOpen(fx, world.b.token, { device: world.deviceA });
      expect(refused.body.data?.state).toBe(state === "consumed" ? "consumed" : "dead");
      expect(deviceOf(refused.response)).toBeUndefined();
      expect(await grantRow(fx, world.b.grant)).toEqual(before);
      await readsOnlyA(world);
    },
  );

  it("a fresh link B opened with cookie A present opens B and replaces the cookie: the last opened link wins", async () => {
    const world = await worlds("consumed");
    const fresh = await plant({ expiresInDays: 20 });
    const opened = await postOpen(fx, fresh.token, { device: world.deviceA });
    expect(opened.body.data?.state).toBe("opened");
    const deviceB = deviceOf(opened.response)?.value ?? "";
    expect(deviceB).not.toBe(world.deviceA);
    const answer = (await (await probe(fx, deviceB)).json()) as {
      data: { state: string; expires_at: string };
    };
    expect(answer.data.state).toBe("ready");
    expect(
      Math.abs(
        new Date(answer.data.expires_at).getTime() - (await grantRow(fx, fresh.grant)).expires_at.getTime(),
      ),
    ).toBeLessThan(1000);
  });
});

describe("a dead link and a consumed link", () => {
  const dead = async (kind: string): Promise<{ token: string; grant?: string }> => {
    if (kind === "unknown") return { token: newToken() };
    if (kind === "superseded") {
      const first = await plant();
      await fx.admin((client) =>
        client.query("UPDATE app.portal_grants SET revoked_at = now() WHERE id = $1", [first.grant]),
      );
      await plant({ contact: { id: first.contact, email: first.email }, workspace: first.ws });
      return first;
    }
    return plant({ state: kind as "expired" | "revoked" });
  };

  it("unknown, expired, revoked and superseded links answer one shape and write only a counter; a consumed link answers its own state", async () => {
    const answers: { status: number; body: unknown; cookies: string[]; cache: string | null }[] = [];
    for (const kind of ["unknown", "expired", "revoked", "superseded"]) {
      const { token, grant } = await dead(kind);
      const before = grant === undefined ? undefined : await grantRow(fx, grant);
      const audits = await fx.admin(async (c) =>
        Number((await c.query("SELECT count(*) FROM app.audit_logs")).rows[0].count),
      );
      const { response, body } = await postOpen(fx, token);
      answers.push({
        status: response.status,
        body,
        cookies: cookiesOf(response)
          .map((c) => c.name)
          .filter((name) => name === DEVICE_COOKIE),
        cache: response.headers.get("cache-control"),
      });
      if (grant !== undefined) expect(await grantRow(fx, grant)).toEqual(before);
      const after = await fx.admin(async (c) =>
        Number((await c.query("SELECT count(*) FROM app.audit_logs")).rows[0].count),
      );
      expect(after, kind).toBe(audits);
    }
    for (const answer of answers) expect(answer).toEqual(answers[0]);
    expect(answers[0]).toMatchObject({ status: 200, body: { data: { state: "dead" } }, cookies: [] });
    const used = await plant({ state: "consumed" });
    const own = await postOpen(fx, used.token);
    expect(own.body).toEqual({ data: { state: "consumed" } });
  });
});

describe("the read allowance is spent once per request", () => {
  const readTokens = (peer: string) => bucketTokens(fx, "portal_read", ipSubject(peer));
  const unknownDevice = () => `${DEVICE_COOKIE}=${randomBytes(32).toString("base64url")}`;

  it.each([
    ["the link page", PAGE],
    ["the session probe", "/api/portal/session"],
  ])("%s takes one token", async (_name, path) => {
    const peer = freshPeer();
    expect((await fx.request(path, { peer })).status).toBe(200);
    expect(Math.round((await readTokens(peer)) ?? 0)).toBe(119);
  });

  it("the open POST takes one token besides the page that loaded it", async () => {
    const world = await plant();
    const peer = freshPeer();
    await postOpen(fx, world.token, { peer });
    expect(Math.round((await readTokens(peer)) ?? 0)).toBe(118);
  });

  it("an unknown device cookie on a read route takes one token, and the drained bucket answers 429", async () => {
    const peer = freshPeer();
    const read = () => fx.request("/api/portal/shell", { peer, headers: { cookie: unknownDevice() } });
    const first = await read();
    const spent = Math.round((await readTokens(peer)) ?? 0);
    const statuses: number[] = [first.status];
    for (let at = 1; at < 121; at += 1) statuses.push((await read()).status);
    expect([spent, statuses.slice(0, 120).includes(429), statuses[120]]).toEqual([119, false, 429]);
  });
});
