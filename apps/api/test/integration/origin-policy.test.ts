import type { OriginPolicy } from "@shoutory/core/http/origin-policy";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { keyFor, type McpWorld, rpc, startMcpWorld } from "../support/mcp-world.js";
import { loadPage, NEW_LINK, plantPortal } from "../support/portal.js";
import { addWorkspaceMember, signedUser } from "../support/tenancy.js";
import { ORIGIN } from "./auth/harness.js";

// One organization gets a portal host of its own; a double stands in for the cloud's cache of verified hostnames.
const PORTAL_A = "https://portal-a.example.test";
const PORTAL_B = "https://portal-b.example.test";
const EVIL = "evil.example.test";
const failing = { ask: false, base: false };
const asked = { count: 0 };
const bases = new Map<string, string>();
const policy: OriginPolicy = {
  isAllowed: async (origin, routeClass) => {
    asked.count += 1;
    if (failing.ask) throw new Error("the lookup failed");
    return origin === ORIGIN || (routeClass === "portal" && [...bases.values()].includes(origin));
  },
  linkBase: (kind, { organizationId }) => {
    if (failing.base) throw new Error("the cache failed");
    return kind === "portal" ? (bases.get(organizationId) ?? ORIGIN) : ORIGIN;
  },
};

let w: McpWorld;
let orgB: string;
let admin: { id: string; cookie: string };
beforeAll(async () => {
  w = await startMcpWorld({ originPolicy: policy });
  orgB = String(
    (await w.fx.admin((c) => c.query("SELECT organization_id FROM app.workspaces WHERE id = $1", [w.other])))
      .rows[0].organization_id,
  );
  bases.set(w.org, PORTAL_A);
  bases.set(orgB, PORTAL_B);
  admin = await signedUser(w.fx, "origin-policy-admin");
  await addWorkspaceMember(w.fx, w.ws, admin.id, "admin");
}, 120_000);
afterAll(() => w.fx.close());

const forged = [
  ["Host", { host: EVIL }],
  ["X-Forwarded-Host", { "x-forwarded-host": EVIL }],
  ["Forwarded", { forwarded: `host=${EVIL};proto=https` }],
  ["all three", { host: EVIL, "x-forwarded-host": EVIL, forwarded: `host=${EVIL}` }],
] as const;

const expired = (workspace = w.ws, organization = w.org, by = w.owner.id) =>
  plantPortal(w.fx, organization, by, { state: "expired", workspace });
const ask = async (token: string, headers: Record<string, string> = {}) => {
  const page = await loadPage(w.fx);
  return w.fx.request(NEW_LINK, {
    headers: { cookie: page.cookie, ...headers },
    body: { token, nonce: page.nonce },
  });
};
const linkOf = async (email: string): Promise<string | undefined> => (await w.fx.mails(email))[0]?.link;
let keys = 0;
const grant = (contact: string, headers: Record<string, string> = {}) =>
  w.fx.request(`/api/v1/workspaces/${w.ws}/portal/grants`, {
    headers: { cookie: admin.cookie, "idempotency-key": `origin-policy-key-${++keys}`, ...headers },
    body: { contact_id: contact, scope: "workspace_review_scope" },
  });
const shareLink = (kind: string, headers: Record<string, string> = {}) =>
  w.fx.request(`/api/v1/workspaces/${w.ws}/share-links`, {
    headers: { cookie: admin.cookie, "idempotency-key": `origin-policy-key-${++keys}`, ...headers },
    body: { kind, expires_in_days: 14, ...(kind === "connect" ? { provider_id: "fixture_oauth" } : {}) },
  });

describe("a link is built from the policy's base, never from the request", () => {
  it.each(forged)(
    "%s naming another site: new-link mails the portal base of the organization",
    async (_name, headers) => {
      const world = await expired();
      expect((await ask(world.token, headers)).status).toBe(200);
      expect(await linkOf(world.email)).toMatch(new RegExp(`^${PORTAL_A}/review#token=`));
    },
  );

  it.each(forged)(
    "%s naming another site: a review grant is mailed with the portal base",
    async (_name, headers) => {
      const world = await expired();
      const made = await grant(world.contact, headers);
      expect(made.status).toBe(201);
      expect(await linkOf(world.email)).toMatch(new RegExp(`^${PORTAL_A}/review#token=`));
    },
  );

  it.each([
    ["calendar", PORTAL_A],
    ["connect", ORIGIN],
  ])("a %s share link starts with %s", async (kind, base) => {
    const made = await shareLink(kind, forged[3][1]);
    const url = ((await made.json()) as { data: { url: string } }).data.url;
    expect([made.status, url.startsWith(`${base}/share/${kind}#token=`)]).toEqual([201, true]);
  });

  it("one organization's base never appears in another organization's mail", async () => {
    const mine = await expired();
    const theirs = await expired(w.other, orgB, w.foreign.id);
    await ask(mine.token);
    await ask(theirs.token);
    const [first, second] = [await linkOf(mine.email), await linkOf(theirs.email)];
    expect([first?.startsWith(PORTAL_A), second?.startsWith(PORTAL_B)]).toEqual([true, true]);
    expect([first?.includes("portal-b"), second?.includes("portal-a")]).toEqual([false, false]);
  });
});

describe("the origin check follows the route class", () => {
  it.each([
    ["new-link, a portal route, from the portal host of the organization", PORTAL_A, 200],
    ["new-link, a portal route, from another site", `https://${EVIL}`, 403],
  ])("%s answers %i", async (_name, origin, status) => {
    const world = await expired();
    expect((await ask(world.token, { origin })).status).toBe(status);
    expect((await w.fx.mails(world.email)).length).toBe(status === 200 ? 1 : 0);
  });

  it("a portal origin is refused on an app route even with Sec-Fetch-Site same-origin, and the handler never runs", async () => {
    const world = await expired();
    const answer = await grant(world.contact, { origin: PORTAL_A, "sec-fetch-site": "same-origin" });
    expect([answer.status, await w.fx.mailCount(world.email)]).toEqual([403, 0]);
  });
});

describe("a refused origin stops every class of route before its handler", () => {
  const UNKNOWN = "00000000-0000-4000-8000-000000000001";
  const codeOf = async (answer: Response) => {
    const body = (await answer.clone().json()) as { error?: { code?: string } };
    return body.error?.code ?? "none";
  };

  it.each([
    [
      "an either route called with a session and no key",
      (headers: Record<string, string>) =>
        w.fx.request(`/api/v1/workspaces/${w.ws}/approval-requests/${UNKNOWN}/decide`, {
          headers: { cookie: admin.cookie, "idempotency-key": `origin-policy-key-${++keys}`, ...headers },
          body: { decision: "approve" },
        }),
    ],
    [
      "a step-up route",
      (headers: Record<string, string>) =>
        w.fx.request("/api/auth/social/unlink", {
          headers: { cookie: admin.cookie, ...headers },
          body: { accountId: UNKNOWN },
        }),
    ],
    [
      "the sign-in route, which sets a session cookie",
      (headers: Record<string, string>) =>
        w.fx.request("/api/auth/sign-in/email", {
          headers,
          body: { email: "nobody@example.test", password: "origin-policy-pass-1" },
        }),
    ],
  ])("%s refuses a portal origin as csrf_rejected, and sets no cookie", async (_name, send) => {
    const answer = await send({ origin: PORTAL_A, "sec-fetch-site": "same-origin" });
    expect([answer.status, await codeOf(answer), answer.headers.getSetCookie()]).toEqual([
      403,
      "csrf_rejected",
      [],
    ]);
  });

  it("a program route with csrf none is outside the policy: it is never asked", async () => {
    asked.count = 0;
    const answer = await w.fx.request("/api/auth/oauth2/register", {
      headers: { origin: `https://${EVIL}` },
      body: {},
    });
    expect([await codeOf(answer), asked.count]).toEqual([expect.not.stringMatching(/csrf_rejected/), 0]);
  });

  it("a portal origin is refused on /mcp", async () => {
    const { key } = await keyFor(w, ["posts:read"]);
    const answer = await rpc(w, "tools/list", {}, { auth: key, headers: { origin: PORTAL_A } });
    expect(answer.status).toBe(403);
  });
});

describe("a policy that fails never allows", () => {
  it("a throwing lookup answers 503 on a route and on /mcp, and a refused request changes nothing", async () => {
    const world = await expired();
    failing.ask = true;
    try {
      const route = await grant(world.contact);
      const mcp = await rpc(w, "tools/list", {}, { auth: "unused" });
      expect([route.status, mcp.status, await w.fx.mailCount(world.email)]).toEqual([503, 503, 0]);
    } finally {
      failing.ask = false;
    }
  });

  it("a throwing link base answers 503 and the new-link transaction rolls back: no mail, the old grant stays", async () => {
    const world = await expired();
    failing.base = true;
    try {
      expect((await ask(world.token)).status).toBe(503);
    } finally {
      failing.base = false;
    }
    const rows = await w.fx.admin((c) =>
      c.query("SELECT revoked_at FROM app.portal_grants WHERE portal_contact_id = $1", [world.contact]),
    );
    expect([await w.fx.mailCount(world.email), rows.rows.length]).toEqual([0, 1]);
  });
});
