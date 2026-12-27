import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { leaks } from "../../support/canary.js";
import { type Grant, OidcSim, SIM_CLIENT_ID, SIM_CLIENT_SECRET, SIM_ISSUER } from "../../support/oidc-sim.js";
import { sendBeforeSessionInsert, takeOver } from "../../support/session-insert-gate.js";
import { userIdOf } from "../../support/tenancy.js";
import { type Fixture, Jar, PASSWORD, startFixture } from "./harness.js";
import { sessionCookieOf } from "./social-fake.js";
import { type Attempt, attempt, company, currentNumber, sessionsOf, where } from "./sso-support.js";

const sim = await new OidcSim().ready();
let fx: Fixture;

beforeAll(async () => {
  fx = await startFixture({ ssoFetch: sim.fetch, secrets: [SIM_CLIENT_SECRET] });
  await fx.signedIn("instance-owner-sso@example.test");
});
afterAll(() => fx.close());

const organizations = () =>
  fx.admin(async (client) =>
    Number((await client.query("SELECT count(*) FROM app.organizations")).rows[0].count),
  );

const memberRows = (email: string, org: string) =>
  fx.admin(
    async (client) =>
      (
        await client.query(
          `SELECT m.org_role, (SELECT count(*) FROM app.workspace_members w WHERE w.user_id = u.id)::int AS workspaces
             FROM auth."user" u JOIN app.organization_members m ON m.user_id = u.id AND m.organization_id = $2
            WHERE u.email = $1`,
          [email, org],
        )
      ).rows,
  );

const signInMethods = (email: string) =>
  fx.admin(
    async (client) =>
      (
        await client.query(
          `SELECT l.metadata ->> 'method' AS method FROM app.audit_logs l JOIN auth."user" u ON u.id::text = l.actor_ref
            WHERE l.action = 'auth.sign_in' AND u.email = $1`,
          [email],
        )
      ).rows,
  );

describe("a company sign-in after the provider was saved again", () => {
  it("opens the client secret that the second save sealed, so the code is exchanged", async () => {
    const co = await company(fx);
    const ownerEmail = `owner-resave-${currentNumber()}@elsewhere.example.test`;
    const cookie = await fx.signedIn(ownerEmail);
    await fx.admin((client) =>
      client.query(
        `INSERT INTO app.organization_members (organization_id, user_id, org_role)
           SELECT $1, id, 'owner' FROM auth."user" WHERE email = $2`,
        [co.org, ownerEmail],
      ),
    );
    const save = () =>
      fx.request(`/api/v1/organizations/${co.org}/sso/provider`, {
        method: "PUT",
        headers: { cookie },
        body: {
          issuer: SIM_ISSUER,
          client_id: SIM_CLIENT_ID,
          client_secret: SIM_CLIENT_SECRET,
          groups_claim: "groups",
          admin_mapping_enabled: false,
        },
      });
    const saves = [(await save()).status, (await save()).status];
    const email = `resave-${currentNumber()}@${co.domain}`;
    const { response } = await attempt(fx, sim, email, { grant: { sub: `sub-${currentNumber()}`, email } });
    expect([saves, where(response).path, Boolean(sessionCookieOf(response))]).toEqual([
      [200, 200],
      "/sso/done",
      true,
    ]);
  });
});

describe("a company sign-in that is right", () => {
  it("makes a member of the organization, with no workspace, while sign-up is closed", async () => {
    const co = await company(fx);
    const email = `new-${currentNumber()}@${co.domain}`;
    const before = await organizations();
    const { response } = await attempt(fx, sim, email, { grant: { sub: `sub-${currentNumber()}`, email } });
    expect([
      where(response).path,
      Boolean(sessionCookieOf(response)),
      await memberRows(email, co.org),
      await organizations(),
    ]).toEqual(["/sso/done", true, [{ org_role: "member", workspaces: 0 }], before]);
    expect(await signInMethods(email)).toEqual([{ method: "sso" }]);
  });
});

const g = (email: string, claims: Record<string, unknown> = {}): Grant => ({
  sub: `sub-${currentNumber()}`,
  email,
  claims,
});

const ROWS: [string, (email: string) => Attempt, string][] = [
  [
    "a state that was never issued",
    (e) => ({ grant: g(e), query: (q) => ({ ...q, state: "never-issued" }) }),
    "link_expired",
  ],
  ["a state used a second time", (e) => ({ grant: g(e), twice: true }), "link_expired"],
  ["no state", (e) => ({ grant: g(e), query: ({ state: _s, ...q }) => q }), "link_expired"],
  ["a token answer with no id token", (e) => ({ grant: { ...g(e), noIdToken: true } }), "provider_refused"],
  [
    "a group name the database refuses, after the library made the session",
    (e) => ({ grant: g(e, { groups: ["x".repeat(300)] }) }),
    "no_access",
  ],
  ["an id token with no nonce", (e) => ({ grant: g(e, { nonce: undefined }) }), "provider_refused"],
  ["an id token with another nonce", (e) => ({ grant: g(e, { nonce: "replayed" }) }), "provider_refused"],
  [
    "another issuer in the id token",
    (e) => ({ grant: g(e, { iss: "https://evil.fixture.example" }) }),
    "provider_refused",
  ],
  ["another audience", (e) => ({ grant: g(e, { aud: "someone-else" }) }), "provider_refused"],
  [
    "an azp that is not the client",
    (e) => ({ grant: g(e, { aud: ["client-fixture-1", "x"], azp: "x" }) }),
    "provider_refused",
  ],
  ["an expired id token", (e) => ({ grant: g(e, { exp: 1 }) }), "provider_refused"],
  ["an unsecured id token", (e) => ({ grant: { ...g(e), unsecured: true } }), "provider_refused"],
  [
    "an id token signed by another key",
    (e) => ({ grant: { ...g(e), foreignKey: true } }),
    "provider_refused",
  ],
  [
    "an iss parameter that differs",
    (e) => ({ grant: g(e), query: (q) => ({ ...q, iss: "https://evil.fixture.example" }) }),
    "provider_refused",
  ],
  [
    "no iss parameter from a provider that advertises it",
    (e) => ({ grant: g(e), query: ({ iss: _i, ...q }) => q }),
    "provider_refused",
  ],
  [
    "an email the provider does not vouch for",
    (e) => ({ grant: g(e, { email_verified: "false" }) }),
    "unverified",
  ],
  ["a groups overage claim", (e) => ({ grant: g(e, { _claim_names: { groups: "src1" } }) }), "no_access"],
  [
    "an email claim that is not an address",
    (e) => ({ grant: g(e, { email: "not-an-address" }) }),
    "address_refused",
  ],
];

describe("a callback that must be refused, with no session and no cookie", () => {
  it.each(ROWS)("%s", async (_title, make, reason) => {
    const co = await company(fx);
    const email = `row-${currentNumber()}@${co.domain}`;
    const before = await sessionsOf(fx);
    const made = make(email);
    const { response } = await attempt(fx, sim, email, made);
    // A replay follows a first callback that was right, and that one made its session; the replay makes none.
    expect([where(response), sessionCookieOf(response), await sessionsOf(fx)]).toEqual([
      { path: "/sso/error", reason },
      undefined,
      before + (made.twice ? 1 : 0),
    ]);
  });

  it("logs the refusal with its word and never the address", async () => {
    const co = await company(fx);
    const email = `logged-${currentNumber()}@${co.domain}`;
    const from = fx.logged.length;
    await attempt(fx, sim, email, { grant: g(email, { email: "logged-but-no-address" }) });
    const written = fx.logged.slice(from);
    const refusals = written.filter((line) => line.includes("sso_sign_in_refused"));
    expect(refusals.map((line) => JSON.parse(line))).toEqual([
      expect.objectContaining({ provider: "sso", reason: "email_invalid" }),
    ]);
    expect(written.join("")).not.toMatch(/logged-but-no-address|logged-\d+@/);
  });

  it("a subject longer than the database keeps is refused before any account is made", async () => {
    const co = await company(fx);
    const email = `long-${currentNumber()}@${co.domain}`;
    const { response } = await attempt(fx, sim, email, { grant: { sub: "s".repeat(300), email } });
    const accounts = await fx.admin(async (client) =>
      Number(
        (await client.query('SELECT count(*) FROM auth."user" WHERE email = $1', [email])).rows[0].count,
      ),
    );
    expect([where(response), accounts]).toEqual([{ path: "/sso/error", reason: "no_access" }, 0]);
  });

  it("an address on a domain the organization has not verified", async () => {
    const co = await company(fx, { verified: false });
    const email = `row-${currentNumber()}@${co.domain}`;
    const started = await fx.request("/api/auth/sso/start", { body: { email } });
    expect(started.status).toBe(404);
  });
});

const orgMembers = (org: string) =>
  fx.admin(async (client) =>
    Number(
      (await client.query("SELECT count(*) FROM app.organization_members WHERE organization_id = $1", [org]))
        .rows[0].count,
    ),
  );

describe("a company sign-in as a person whose address nobody confirmed", () => {
  it("takes the account over: the password, the factor and the sessions end, the membership stays", async () => {
    const co = await company(fx);
    const email = `early-${currentNumber()}@${co.domain}`;
    const signUp = { name: "Early", email, password: PASSWORD };
    expect((await fx.request("/api/auth/sign-up/email", { body: signUp })).status).toBe(200);
    await fx.admin(async (client) => {
      const found = await client.query('SELECT id FROM auth."user" WHERE email = $1', [email]);
      const id = found.rows[0].id;
      await client.query(
        "INSERT INTO auth.two_factor (secret, backup_codes, user_id) VALUES ('planted-factor', 'planted-codes', $1)",
        [id],
      );
      await client.query('UPDATE auth."user" SET two_factor_enabled = true WHERE id = $1', [id]);
      await client.query(
        "INSERT INTO auth.session (expires_at, token, user_id) VALUES (now() + interval '1 day', $2, $1)",
        [id, `early-session-${currentNumber()}`],
      );
    });
    const { response } = await attempt(fx, sim, email, { grant: { sub: `sub-${currentNumber()}`, email } });
    expect([where(response).path, Boolean(sessionCookieOf(response))]).toEqual(["/sso/done", true]);
    expect(await fx.sessionCount(email)).toBe(1);
    expect(
      (await fx.request("/api/auth/sign-in/email", { body: { email, password: PASSWORD } })).status,
    ).toBe(401);
    expect(await memberRows(email, co.org)).toHaveLength(1);
  });
});

describe("the exchange and the state of a company sign-in", () => {
  it("always uses PKCE S256, and the token request carries the verifier of that challenge", async () => {
    const co = await company(fx);
    const email = `pkce-${currentNumber()}@${co.domain}`;
    const jar = new Jar();
    const started = await fx.request("/api/auth/sso/start", { body: { email }, headers: jar.header });
    jar.add(started);
    const url = new URL(((await started.json()) as { url: string }).url);
    const query = sim.authorize(url, g(email));
    await fx.request(`/api/auth/callback/sso?${new URLSearchParams(query)}`, {
      method: "GET",
      headers: { ...jar.header, "sec-fetch-site": "cross-site" },
    });
    const token = sim.seen.filter((call) => call.url.endsWith("/token")).at(-1);
    const verifier = new URLSearchParams(token?.body).get("code_verifier") ?? "";
    expect([
      url.searchParams.get("code_challenge_method"),
      Boolean(url.searchParams.get("nonce")),
      createHash("sha256").update(verifier).digest("base64url") === url.searchParams.get("code_challenge"),
    ]).toEqual(["S256", true, true]);
  });

  it("a state minted for one organization cannot complete a sign-in as a person of another", async () => {
    const [home, other] = [await company(fx), await company(fx)];
    const email = `crossing-${currentNumber()}@${other.domain}`;
    const jar = new Jar();
    const started = await fx.request("/api/auth/sso/start", {
      body: { email: `x-${currentNumber()}@${home.domain}` },
      headers: jar.header,
    });
    jar.add(started);
    const url = new URL(((await started.json()) as { url: string }).url);
    const before = await sessionsOf(fx);
    const answer = await fx.request(
      `/api/auth/callback/sso?${new URLSearchParams(sim.authorize(url, g(email)))}`,
      { method: "GET", headers: { ...jar.header, "sec-fetch-site": "cross-site" } },
    );
    expect([
      where(answer).path,
      sessionCookieOf(answer),
      await sessionsOf(fx),
      await orgMembers(other.org),
    ]).toEqual(["/sso/error", undefined, before, 1]);
  });
});

describe("the state and the button of a company sign-in", () => {
  it("offering the button makes no call to any provider", async () => {
    const co = await company(fx);
    sim.seen.length = 0;
    const answer = await fx.request("/api/auth/sso/discover", {
      body: { email: `a-${currentNumber()}@${co.domain}` },
    });
    expect([answer.status, sim.seen.length]).toEqual([200, 0]);
  });

  it("a person who has a second factor still meets its challenge after the provider sign-in", async () => {
    const co = await company(fx);
    const email = `totp-${currentNumber()}@${co.domain}`;
    await fx.enrolled(email);
    const { response } = await attempt(fx, sim, email, { grant: g(email) });
    expect([where(response).path, sessionCookieOf(response)]).toEqual(["/mfa", undefined]);
  });
});

describe("a company sign-in never leaks the client secret", () => {
  it("the answers, the addresses sent to the provider and the logs hold none of its forms", async () => {
    const co = await company(fx);
    const email = `leak-${currentNumber()}@${co.domain}`;
    const { response } = await attempt(fx, sim, email, { grant: { sub: `sub-${currentNumber()}`, email } });
    const surfaces = [
      response.headers.get("location") ?? "",
      [...response.headers.entries()].join("\n"),
      fx.logged.join(""),
      sim.seen
        .filter((call) => call.method === "GET")
        .map((call) => call.url)
        .join("\n"),
    ].join("\n");
    expect(leaks(surfaces, [SIM_CLIENT_SECRET])).toEqual([]);
  });
});

const OWNERS_ACCOUNT = `INSERT INTO auth.account (account_id, provider_id, user_id)
  VALUES ('the-owners-own-sub', 'sso', $1)`;

describe("a company sign-in under way while the account is taken over", () => {
  it.each([
    ["and left without the link", false],
    ["and linked to another account of the provider by its owner", true],
  ])("makes no session when the account is taken over %s", async (_name, again) => {
    const co = await company(fx);
    const email = `overtaken-${currentNumber()}@${co.domain}`;
    const grant = { sub: `sub-${currentNumber()}`, email };
    await attempt(fx, sim, email, { grant });
    const id = await userIdOf(fx, email);
    await fx.admin((client) => client.query("DELETE FROM auth.session WHERE user_id = $1", [id]));
    const change = async (client: Parameters<typeof takeOver>[0]) => {
      await takeOver(client, id);
      if (again) await client.query(OWNERS_ACCOUNT, [id]);
    };
    const response = await sendBeforeSessionInsert(
      fx,
      change,
      async () => (await attempt(fx, sim, email, { grant })).response,
    );
    expect([sessionCookieOf(response), await fx.sessionCount(email)]).toEqual([undefined, 0]);
  });
});

const BOUND_ELSEWHERE = `INSERT INTO app.sso_identity (issuer, sub, user_id, organization_id)
  VALUES ($1, $2, $3, $4)`;

describe("an identity that is bound to another person before this sign-in binds it", () => {
  it("ends in the neutral failure, with no session and nothing about whose it is", async () => {
    const co = await company(fx);
    const email = `second-${currentNumber()}@${co.domain}`;
    const grant = { sub: `sub-${currentNumber()}`, email };
    const other = await userIdOf(fx, "instance-owner-sso@example.test");
    const response = await sendBeforeSessionInsert(
      fx,
      async (client) => {
        await client.query(BOUND_ELSEWHERE, [SIM_ISSUER, grant.sub, other, co.org]);
      },
      async () => (await attempt(fx, sim, email, { grant })).response,
    );
    expect([response.status < 500, where(response), sessionCookieOf(response)]).toEqual([
      true,
      { path: "/sso/error", reason: "no_access" },
      undefined,
    ]);
    expect(await fx.sessionCount(email)).toBe(0);
    expect(fx.logged.join("")).toContain("sso_identity_bind: refused");
  });
});
