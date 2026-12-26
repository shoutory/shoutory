import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sendBeforeSessionInsert, takeOver } from "../../support/session-insert-gate.js";
import { seedOrganization, seedWorkspace, userIdOf } from "../../support/tenancy.js";
import { type Fixture, freshPeer, Jar, ORIGIN, PASSWORD, startFixture, totpAt } from "./harness.js";
import {
  accountsOf,
  auditActions,
  bare,
  CANARY,
  callback,
  configure,
  GITHUB_TOKEN_URL,
  login,
  OWNER_EMAIL,
  ownerSession,
  STATE_COOKIE,
  sessionCookieOf,
  start,
  usersWith,
} from "./social-fake.js";

// The return contract is a fixed web path per outcome and a short reason word.
const DONE_PATH = "/auth/social/done";
const FAILED_PATH = "/auth/social/error";
const MFA_PATH = "/mfa";

let fx: Fixture;
beforeAll(async () => {
  fx = await startFixture();
  // No assertion here: a missing route must show in each test that needs it, not hide them all.
  await configure(fx, "google");
  await configure(fx, "github");
});
afterAll(() => fx.close());
beforeEach(() => fx.social.install());
afterEach(() => fx.social.restore());

let counter = 0;
const unique = (prefix: string) => `${prefix}-${++counter}@example.test`;
const where = (response: Response) => {
  const location = response.headers.get("location") ?? "";
  const url = new URL(location, ORIGIN);
  return {
    status: response.status,
    origin: url.origin,
    path: url.pathname,
    reason: url.searchParams.get("reason"),
  };
};
const totalSessions = () =>
  fx.admin(async (client) => Number((await client.query("SELECT count(*) FROM auth.session")).rows[0].count));
const emailVerified = (email: string) =>
  fx.admin(
    async (client) =>
      (await client.query('SELECT email_verified FROM auth."user" WHERE email = $1', [email])).rows[0]
        ?.email_verified,
  );

const googleLogin = (code: string, claims: Parameters<typeof fx.social.google.set>[1], jar = new Jar()) => {
  fx.social.google.set(code, claims);
  return login(fx, "google", code, jar);
};

describe("a provider answer counts as a verified email only when it is the boolean true", () => {
  it.each([
    [true, true],
    ["true", false],
    ["false", false],
    [false, false],
    [undefined, false],
    [1, false],
  ])("email_verified %j gives a session: %s", async (value, accepted) => {
    const email = unique("strict");
    const before = await totalSessions();
    const { response } = await googleLogin(`code-${counter}`, {
      sub: `sub-${counter}`,
      email,
      email_verified: value,
    });
    expect(await usersWith(fx, email)).toBe(accepted ? 1 : 0);
    expect(Boolean(sessionCookieOf(response))).toBe(accepted);
    expect(await totalSessions()).toBe(before + (accepted ? 1 : 0));
    expect(where(response).path).toBe(accepted ? DONE_PATH : FAILED_PATH);
  });

  it("an unverified provider email creates no user and no session", async () => {
    const email = unique("unverified");
    const before = await totalSessions();
    const { response } = await googleLogin(`code-${counter}`, {
      sub: `sub-${counter}`,
      email,
      email_verified: false,
    });
    expect(await usersWith(fx, email)).toBe(0);
    expect(sessionCookieOf(response)).toBeUndefined();
    expect(await totalSessions()).toBe(before);
    expect(where(response)).toMatchObject({ origin: ORIGIN, path: FAILED_PATH, reason: "unverified" });
  });
});

describe("regression guards: the library alone already refuses these, so they cannot fail first", () => {
  it("an unverified-email social login does not link", async () => {
    const email = unique("guard-link");
    await fx.signedIn(email);
    const { response } = await googleLogin(`code-${counter}`, {
      sub: `sub-${counter}`,
      email,
      email_verified: false,
    });
    expect((await accountsOf(fx, email)).map((row) => row.provider_id)).toEqual(["credential"]);
    expect(sessionCookieOf(response)).toBeUndefined();
  });
});

describe("the Google id token claims are checked locally", () => {
  const SOON = Math.floor(Date.now() / 1000) + 3600;
  it.each([
    ["a foreign issuer", { iss: "https://accounts.example.test" }, false],
    ["another client as audience", { aud: "another-client-id-1" }, false],
    ["an expired token", { exp: Math.floor(Date.now() / 1000) - 60 }, false],
    ["the issuer without the scheme", { iss: "accounts.google.com", exp: SOON }, true],
  ])("%s", async (_name, claims, accepted) => {
    const email = unique("claims");
    const { response } = await googleLogin(`code-${counter}`, {
      sub: `sub-${counter}`,
      email,
      email_verified: true,
      ...claims,
    });
    expect(await usersWith(fx, email)).toBe(accepted ? 1 : 0);
    expect(Boolean(sessionCookieOf(response))).toBe(accepted);
  });
});

describe("GitHub identity", () => {
  const github = (code: string, profile: Parameters<typeof fx.social.github.set>[1]) => {
    fx.social.github.set(code, profile);
    return login(fx, "github", code);
  };

  it("GitHub uses only the primary verified email", async () => {
    const primary = unique("gh-primary");
    const publicEmail = unique("gh-public");
    const { response } = await github(`gh-${counter}`, {
      id: 1000 + counter,
      publicEmail,
      emails: [
        { email: publicEmail, primary: false, verified: true },
        { email: primary, primary: true, verified: true },
      ],
    });
    expect(await usersWith(fx, primary)).toBe(1);
    expect(await usersWith(fx, publicEmail)).toBe(0);
    expect(sessionCookieOf(response)).toBeDefined();
  });

  it("GitHub signs in an account whose verified primary address is past the first thirty entries", async () => {
    const primary = unique("gh-late-primary");
    const others = Array.from({ length: 30 }, (_, index) => ({
      email: unique(`gh-other-${index}`),
      primary: false,
      verified: true,
    }));
    const { response } = await github(`gh-${counter}`, {
      id: 2500 + counter,
      emails: [...others, { email: primary, primary: true, verified: true }],
    });
    expect(await usersWith(fx, primary)).toBe(1);
    expect(sessionCookieOf(response)).toBeDefined();
  });

  it("a GitHub primary address that is unverified refuses", async () => {
    const primary = unique("gh-unverified");
    const publicEmail = unique("gh-verified-public");
    const { response } = await github(`gh-${counter}`, {
      id: 2000 + counter,
      publicEmail,
      emails: [
        { email: primary, primary: true, verified: false },
        { email: publicEmail, primary: false, verified: true },
      ],
    });
    expect([await usersWith(fx, primary), await usersWith(fx, publicEmail)]).toEqual([0, 0]);
    expect(sessionCookieOf(response)).toBeUndefined();
  });

  it("asks only for the user:email scope and sends the profile calls through the egress fetch", async () => {
    const { started } = await github(`gh-${counter}`, {
      id: 3000 + counter,
      emails: [{ email: unique("gh-scope"), primary: true, verified: true }],
    });
    expect(started.url.searchParams.get("scope")).toBe("user:email");
    expect(fx.social.requested).toContain(GITHUB_TOKEN_URL);
    expect(fx.social.requested.filter((url) => url.startsWith("https://api.github.com/"))).toEqual([
      "https://api.github.com/user",
      "https://api.github.com/user/emails?per_page=100",
    ]);
  });
});

describe("an address the provider vouches for that is not an address", () => {
  const countUsers = () =>
    fx.admin(async (client) =>
      Number((await client.query('SELECT count(*) FROM auth."user"')).rows[0].count),
    );
  const signIn = {
    google: (email: string) =>
      googleLogin(`bad-${++counter}`, { sub: `bad-sub-${counter}`, email, email_verified: true }),
    github: (email: string) => {
      const profile = { id: 4000 + ++counter, emails: [{ email, primary: true, verified: true }] };
      fx.social.github.set(`bad-${counter}`, profile);
      return login(fx, "github", `bad-${counter}`);
    },
  };

  it.each([
    ["google", "no at sign", "not-an-address"],
    ["google", "a line break inside", "a\r\nbcc:x@example.test"],
    ["github", "no at sign", "not-an-address"],
    ["github", "an ampersand before the at sign", "a&b@example.test"],
  ] as const)("a %s address with %s makes no user and no session", async (provider, _title, email) => {
    const before = [await countUsers(), await totalSessions()];
    const { response } = await signIn[provider](email);
    expect([await countUsers(), await totalSessions()]).toEqual(before);
    expect(where(response)).toMatchObject({ path: FAILED_PATH, reason: "address_refused" });
  });

  it("logs the refusal with its word and never the address", async () => {
    const from = fx.logged.length;
    await signIn.google("logged-but-no-address");
    const written = fx.logged.slice(from);
    const refusals = written.filter((line) => line.includes("social_sign_in_refused"));
    expect(refusals.map((line) => JSON.parse(line))).toEqual([
      expect.objectContaining({ provider: "google", reason: "address_refused" }),
    ]);
    expect(written.join("")).not.toContain("logged-but-no-address");
  });
});

describe("linking by a verified email", () => {
  it("a verified social login matching an unverified local account does not link and does not sign in", async () => {
    const email = unique("prehijack");
    await fx.request("/api/auth/sign-up/email", { body: { name: "Test", email, password: PASSWORD } });
    const before = await totalSessions();
    const { response } = await googleLogin(`code-${counter}`, {
      sub: `sub-${counter}`,
      email,
      email_verified: true,
    });
    expect(sessionCookieOf(response)).toBeUndefined();
    expect(await totalSessions()).toBe(before);
    expect((await accountsOf(fx, email)).map((row) => row.provider_id)).toEqual(["credential"]);
    expect(await emailVerified(email)).toBe(false);
    expect(where(response)).toMatchObject({ path: FAILED_PATH, reason: "not_linked" });
  });

  it("a verified social login links to a verified account once and writes an audit row", async () => {
    const email = unique("link-once");
    await fx.signedIn(email);
    const sub = `sub-${++counter}`;
    const first = await googleLogin(`code-a-${counter}`, { sub, email, email_verified: true });
    expect(sessionCookieOf(first.response)).toBeDefined();
    await googleLogin(`code-b-${counter}`, { sub, email, email_verified: true });
    const accounts = await accountsOf(fx, email);
    expect(accounts.map((row) => row.provider_id).sort()).toEqual(["credential", "google"]);
    const rows = await auditActions(fx, email);
    expect(rows.filter((row) => row.action === "auth.social_link")).toHaveLength(1);
    expect(
      rows.filter((row) => row.action === "auth.sign_in" && row.metadata.method === "social"),
    ).toHaveLength(2);
    expect(rows.find((row) => row.action === "auth.social_link")?.metadata).toMatchObject({
      provider: "google",
    });
  });

  it("concurrent callbacks for one new provider identity make one account", async () => {
    const email = unique("link-race");
    await fx.signedIn(email);
    const sub = `sub-${++counter}`;
    fx.social.google.set("code-race-1", { sub, email, email_verified: true });
    fx.social.google.set("code-race-2", { sub, email, email_verified: true });
    const [one, two] = [await start(fx, "google"), await start(fx, "google")];
    await Promise.all([
      callback(fx, "google", { code: "code-race-1", state: one.state }, one.jar),
      callback(fx, "google", { code: "code-race-2", state: two.state }, two.jar),
    ]);
    expect((await accountsOf(fx, email)).filter((row) => row.provider_id === "google")).toHaveLength(1);
  });
});

describe("what the provider hands over is not kept", () => {
  it("no provider token is stored", async () => {
    const email = unique("no-tokens");
    await fx.signedIn(email);
    const { response } = await googleLogin(`code-${counter}`, {
      sub: `sub-${counter}`,
      email,
      email_verified: true,
    });
    expect(sessionCookieOf(response)).toBeDefined();
    const [row] = (await accountsOf(fx, email)).filter((account) => account.provider_id === "google");
    expect([row?.access_token, row?.refresh_token, row?.id_token]).toEqual([null, null, null]);
    const tables = await fx.admin(async (client) =>
      JSON.stringify([
        (await client.query("SELECT * FROM auth.account")).rows,
        (await client.query("SELECT * FROM auth.verification")).rows,
      ]),
    );
    for (const canary of Object.values(CANARY)) {
      expect(tables).not.toContain(canary);
    }
  });
});

describe("the second factor", () => {
  it("a social login of an account with TOTP asks for the code, no session row and no session cookie before it", async () => {
    const email = unique("social-2fa");
    const enrolled = await fx.enrolled(email);
    const before = await fx.sessionCount(email);
    const { response, jar } = await googleLogin(`code-${counter}`, {
      sub: `sub-${counter}`,
      email,
      email_verified: true,
    });
    expect(where(response)).toMatchObject({ origin: ORIGIN, path: MFA_PATH });
    expect(sessionCookieOf(response)).toBeUndefined();
    expect(await fx.sessionCount(email)).toBe(before);
    expect(
      (await auditActions(fx, email))
        .filter((row) => row.action === "auth.sign_in")
        .map((row) => row.metadata.method),
    ).toEqual(["password"]);
    // The provider was attached to the account even though no sign-in happened yet, so the link is on record.
    expect(
      (await auditActions(fx, email))
        .filter((row) => row.action === "auth.social_link")
        .map((row) => [row.metadata.method, row.metadata.provider]),
    ).toEqual([["social", "google"]]);
    const done = await fx.request("/api/auth/two-factor/verify-totp", {
      body: { code: totpAt(enrolled.secret, 1) },
      headers: jar.header,
    });
    expect(done.status).toBe(200);
    expect(sessionCookieOf(done)).toBeDefined();
  });

  it("a backup code completes a social sign-in that asked for the second factor", async () => {
    const email = unique("social-backup");
    const enrolled = await fx.enrolled(email);
    const { jar } = await googleLogin(`code-${counter}`, {
      sub: `sub-${counter}`,
      email,
      email_verified: true,
    });
    const done = await fx.request("/api/auth/two-factor/verify-backup-code", {
      body: { code: enrolled.backupCodes[0] },
      headers: jar.header,
    });
    expect(done.status).toBe(200);
    expect(sessionCookieOf(done)).toBeDefined();
  });
});

describe("sign-up through a provider", () => {
  it("an open instance creates a verified user with a provider account and no password", async () => {
    const email = unique("open-signup");
    const { response } = await googleLogin(`code-${counter}`, {
      sub: `sub-${counter}`,
      email,
      email_verified: true,
    });
    expect(sessionCookieOf(response)).toBeDefined();
    expect(await emailVerified(email)).toBe(true);
    expect((await accountsOf(fx, email)).map((row) => [row.provider_id, row.password])).toEqual([
      ["google", null],
    ]);
  });

  // Dropping a database makes PostgreSQL write out all it holds unsaved, which can take seconds on a developer's disk:
  // the row below leaves that to a hook, so its time limit measures the sign-up.
  const spare: Fixture[] = [];
  afterAll(() => Promise.all(spare.map((one) => one.close())));

  it("a provider sign-up makes nobody an instance admin", async () => {
    const empty = await startFixture();
    spare.push(empty);
    try {
      empty.social.install();
      expect((await configure(empty, "google")).status).toBe(200);
      // The operator who saved the credentials is removed again: only the fixture's own admin is left.
      await empty.admin((client) =>
        client.query(
          `DELETE FROM app.instance_admins WHERE user_id IN (SELECT id FROM auth."user" WHERE email = $1)`,
          [OWNER_EMAIL],
        ),
      );
      const email = unique("first-owner");
      empty.social.google.set("code-owner-1", { sub: "sub-owner-1", email, email_verified: true });
      await login(empty, "google", "code-owner-1");
      const admins = await empty.admin(async (client) =>
        (
          await client.query(
            'SELECT u.email FROM app.instance_admins a JOIN auth."user" u ON u.id = a.user_id',
          )
        ).rows.map((row) => row.email as string),
      );
      expect(await usersWith(empty, email)).toBe(1);
      expect(admins).toEqual(["absent-admin@example.test"]);
    } finally {
      empty.social.restore();
    }
  });
});

// The other two invitations the gate knows, through the provider's door as well.
describe("an organization invitee on a closed instance signs up through a provider", () => {
  it.each([
    ["is let in", false, 1],
    ["is refused when the person who invited them is suspended", true, 0],
  ] as const)("%s", async (_name, suspended, accounts) => {
    const closed = await startFixture({ signupOpen: false });
    try {
      closed.social.install();
      await ownerSession(closed);
      const founder = await userIdOf(closed, OWNER_EMAIL);
      expect((await configure(closed, "google")).status).toBe(200);
      const email = unique("closed-organization");
      const organization = await seedOrganization(closed, founder);
      await closed.admin(async (client) => {
        await client.query(
          `INSERT INTO app.organization_invitations (organization_id, email, org_role, token_hash, invited_by, expires_at)
           VALUES ($1, $2, 'member', sha256(convert_to($2, 'UTF8')), $3, now() + interval '1 day')`,
          [organization, email, founder],
        );
        if (suspended)
          await client.query('UPDATE auth."user" SET suspended_at = now() WHERE id = $1', [founder]);
      });
      closed.social.google.set("code-org-1", { sub: "sub-org-1", email, email_verified: true });
      await login(closed, "google", "code-org-1");
      expect(await usersWith(closed, email)).toBe(accounts);
    } finally {
      closed.social.restore();
      await closed.close();
    }
  });
});

describe("sign-up through a provider on a closed instance", () => {
  it("social sign-up on a closed instance is refused unless invited", async () => {
    const closed = await startFixture({ signupOpen: false });
    try {
      closed.social.install();
      await ownerSession(closed);
      expect((await configure(closed, "google")).status).toBe(200);
      const email = unique("closed-signup");
      closed.social.google.set("code-closed-1", { sub: "sub-closed-1", email, email_verified: true });
      const { response } = await login(closed, "google", "code-closed-1");
      expect(await usersWith(closed, email)).toBe(0);
      expect(sessionCookieOf(response)).toBeUndefined();
      expect(where(response)).toMatchObject({ path: FAILED_PATH, reason: "closed" });
      expect(await closed.mailCount(email)).toBe(0);
    } finally {
      closed.social.restore();
      await closed.close();
    }
  });

  it("social sign-up on a closed instance is accepted for an invited address", async () => {
    const closed = await startFixture({ signupOpen: false });
    try {
      closed.social.install();
      await ownerSession(closed);
      const founder = { id: await userIdOf(closed, OWNER_EMAIL) };
      expect((await configure(closed, "google")).status).toBe(200);
      const email = unique("closed-invited");
      const workspace = await seedWorkspace(closed, await seedOrganization(closed, founder.id));
      await closed.admin((client) =>
        client.query(
          `INSERT INTO app.invitations (workspace_id, email, role_id, token_hash, invited_by, expires_at)
           VALUES ($1, $2, (SELECT id FROM app.roles WHERE workspace_id IS NULL AND key = 'editor'),
             sha256(convert_to($2, 'UTF8')), $3, now() + interval '1 day')`,
          [workspace, email, founder.id],
        ),
      );
      closed.social.google.set("code-invited-1", { sub: "sub-invited-1", email, email_verified: true });
      const { response } = await login(closed, "google", "code-invited-1");
      expect(await usersWith(closed, email)).toBe(1);
      expect(sessionCookieOf(response)).toBeDefined();
      expect(where(response)).toMatchObject({ path: DONE_PATH });
    } finally {
      closed.social.restore();
      await closed.close();
    }
  });
});

describe("the credential reader is unavailable", () => {
  it("start answers 503 and the callback returns with the reason unavailable, creating nothing", async () => {
    let clock = Date.now();
    const broken = await startFixture({ now: () => clock });
    try {
      broken.social.install();
      expect((await configure(broken, "google")).status).toBe(200);
      const email = unique("broken-reader");
      broken.social.google.set("code-broken-1", { sub: "sub-broken-1", email, email_verified: true });
      const started = await start(broken, "google");
      expect(started.response.status).toBe(200);
      await broken.admin((client) =>
        client.query("REVOKE EXECUTE ON FUNCTION app.social_providers_runtime() FROM shoutory_auth"),
      );
      clock += 31_000;
      const refused = await broken.request("/api/auth/social/start", { body: { provider: "google" } });
      expect(refused.status).toBe(503);
      const returned = await callback(
        broken,
        "google",
        { code: "code-broken-1", state: started.state },
        started.jar,
      );
      expect(where(returned)).toEqual({
        status: 302,
        origin: ORIGIN,
        path: FAILED_PATH,
        reason: "unavailable",
      });
      expect(sessionCookieOf(returned)).toBeUndefined();
      expect(await usersWith(broken, email)).toBe(0);
    } finally {
      broken.social.restore();
      await broken.close();
    }
  });
});

describe("an unexpected failure while the provider answers", () => {
  it("returns with the reason unavailable, creates nothing and sets no session", async () => {
    const email = unique("profile-down");
    fx.social.github.set("code-profile-down", {
      id: 7001,
      emails: [{ email, primary: true, verified: true }],
    });
    const started = await start(fx, "github");
    fx.social.profileDown = true;
    try {
      const returned = await callback(
        fx,
        "github",
        { code: "code-profile-down", state: started.state },
        started.jar,
      );
      expect(where(returned)).toEqual({
        status: 302,
        origin: ORIGIN,
        path: FAILED_PATH,
        reason: "unavailable",
      });
      expect(sessionCookieOf(returned)).toBeUndefined();
      expect(await usersWith(fx, email)).toBe(0);
    } finally {
      fx.social.profileDown = false;
    }
  });
});

describe("the state of a sign-in", () => {
  it("start sends S256 PKCE, a state of at least 32 characters and the registered redirect address", async () => {
    const started = await start(fx, "google");
    expect(started.response.status).toBe(200);
    const params = started.url.searchParams;
    expect(started.url.origin + started.url.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(params.get("code_challenge_method")).toBe("S256");
    expect(params.get("code_challenge")).toBeTruthy();
    expect(started.state.length).toBeGreaterThanOrEqual(32);
    expect(params.get("redirect_uri")).toBe(`${ORIGIN}/api/auth/callback/google`);
    expect(params.get("include_granted_scopes")).toBeNull();
    const cookie = started.response.headers
      .getSetCookie()
      .find((line) => line.startsWith(`${STATE_COOKIE}=`));
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/Secure/i);
    expect(cookie).toMatch(/Path=\//);
  });

  it.each([
    ["an absolute address", "https://evil.example.test/"],
    ["a protocol-relative address", "//evil.example.test/"],
  ])("return_to is not accepted by the server, %s", async (_name, returnTo) => {
    const answer = await fx.request("/api/auth/social/start", {
      body: { provider: "google", return_to: returnTo },
    });
    expect(answer.status).toBe(400);
  });
});

describe("the state is single use and bound to the browser", () => {
  it("OAuth state replayed or used across browsers is refused", async () => {
    const email = unique("state");
    fx.social.google.set("code-state-1", { sub: "sub-state-1", email, email_verified: true });
    const started = await start(fx, "google");
    const stranger = new Jar();
    const across = await callback(fx, "google", { code: "code-state-1", state: started.state }, stranger);
    expect(where(across)).toMatchObject({ path: FAILED_PATH, reason: "state" });
    const first = await callback(fx, "google", { code: "code-state-1", state: started.state }, started.jar);
    expect(sessionCookieOf(first)).toBeDefined();
    const replay = await callback(fx, "google", { code: "code-state-1", state: started.state }, started.jar);
    expect(where(replay)).toMatchObject({ path: FAILED_PATH, reason: "state" });
    expect(sessionCookieOf(replay)).toBeUndefined();
    expect(await usersWith(fx, email)).toBe(1);
  });

  it("a callback with no state or no state cookie is refused", async () => {
    const started = await start(fx, "google");
    const noState = await callback(fx, "google", { code: "code-none" }, started.jar);
    const noCookie = await callback(fx, "google", { code: "code-none", state: started.state }, new Jar());
    expect([where(noState).reason, where(noCookie).reason]).toEqual(["state", "state"]);
  });

  it("a callback by POST is refused and creates nothing", async () => {
    const started = await start(fx, "google");
    const answer = await fx.request("/api/auth/callback/google", {
      method: "POST",
      body: { code: "code-post", state: started.state },
      headers: started.jar.header,
    });
    expect(answer.status).toBeGreaterThanOrEqual(400);
    expect(sessionCookieOf(answer)).toBeUndefined();
  });
});

describe("every way back is a fixed location on the public origin", () => {
  const cases: Array<[string, () => Promise<Response>, string]> = [
    [
      "an unknown state",
      async () => callback(fx, "google", { code: "x", state: "s".repeat(32) }, new Jar()),
      "state",
    ],
    [
      "the provider refusing the code",
      async () => (await login(fx, "google", "code-refused")).response,
      "provider_refused",
    ],
    [
      "the person denying access at the provider",
      async () => {
        const started = await start(fx, "google");
        return callback(
          fx,
          "google",
          { error: "access_denied", error_description: "https://evil.example.test/", state: started.state },
          started.jar,
        );
      },
      "denied",
    ],
  ];
  it.each(cases)("%s", async (_name, run, reason) => {
    const response = await run();
    expect(where(response)).toEqual({ status: 302, origin: ORIGIN, path: FAILED_PATH, reason });
    const location = response.headers.get("location") ?? "";
    expect(location).not.toContain("error_description");
    expect(location).not.toContain("evil.example.test");
    expect(sessionCookieOf(response)).toBeUndefined();
  });
});

describe("the browser's earlier session and a failing audit", () => {
  it("the browser's earlier session is revoked before the new one", async () => {
    const earlier = unique("earlier");
    const jar = new Jar(await fx.signedIn(earlier));
    expect(await fx.sessionCount(earlier)).toBe(1);
    const email = unique("later");
    const { response } = await googleLogin(
      `code-${counter}`,
      { sub: `sub-${counter}`, email, email_verified: true },
      jar,
    );
    expect(sessionCookieOf(response)).toBeDefined();
    expect(await fx.sessionCount(earlier)).toBe(0);
  });

  it("a failing audit write leaves no session and sends no cookie", async () => {
    const writer = "app.audit_insert_instance(text, text, text, text, bytea, jsonb)";
    await fx.admin((client) => client.query(`REVOKE EXECUTE ON FUNCTION ${writer} FROM shoutory_auth`));
    try {
      const email = unique("audit-down");
      const before = await totalSessions();
      const { response } = await googleLogin(`code-${counter}`, {
        sub: `sub-${counter}`,
        email,
        email_verified: true,
      });
      expect(sessionCookieOf(response)).toBeUndefined();
      expect(await totalSessions()).toBe(before);
    } finally {
      await fx.admin((client) => client.query(`GRANT EXECUTE ON FUNCTION ${writer} TO shoutory_auth`));
    }
  });
});

describe("start and callback spend the login address bucket", () => {
  it.each([
    ["start", (peer: string) => fx.request("/api/auth/social/start", { body: { provider: "google" }, peer })],
    ["callback", (peer: string) => callback(fx, "google", { code: "x" }, new Jar(), peer)],
  ])("%s is throttled per client address", async (name, call) => {
    const peer = freshPeer();
    let last: Response | undefined;
    for (let i = 0; i < 61; i++) last = await call(peer);
    if (name === "start") expect(last?.status).toBe(429);
    else expect(where(last as Response)).toMatchObject({ path: FAILED_PATH, reason: "throttled" });
  });
});

describe("only configured providers are offered", () => {
  it("a provider with no credentials is not offered, start answers 404, callback refuses", async () => {
    const plain = await startFixture();
    try {
      plain.social.install();
      await plain.signedIn(unique("plain-owner"));
      const listed = await plain.request("/api/auth/social/providers");
      expect(await bare(listed)).toEqual([]);
      const started = await plain.request("/api/auth/social/start", { body: { provider: "github" } });
      expect(started.status).toBe(404);
      const returned = await callback(plain, "github", { code: "x", state: "s".repeat(32) }, new Jar());
      expect(where(returned).path).toBe(FAILED_PATH);
      expect(sessionCookieOf(returned)).toBeUndefined();
    } finally {
      plain.social.restore();
      await plain.close();
    }
  });

  it("credentials saved at runtime are offered at once and cleared ones stop within the cache lifetime", async () => {
    let clock = Date.now();
    const live = await startFixture({ now: () => clock });
    try {
      live.social.install();
      const names = async () => {
        const list = await bare<Array<{ id: string; name: string }>>(
          await live.request("/api/auth/social/providers"),
        );
        return list.map((entry) => entry.id);
      };
      expect(await names()).toEqual([]);
      expect((await configure(live, "google")).status).toBe(200);
      expect(await names()).toEqual(["google"]);
      expect((await start(live, "google")).response.status).toBe(200);
      expect((await configure(live, "google", { clear: true })).status).toBe(200);
      clock += 31_000;
      expect(await names()).toEqual([]);
      expect((await start(live, "google")).response.status).toBe(404);
    } finally {
      live.social.restore();
      await live.close();
    }
  });
});

describe("a person who signed up with a provider can still pass the step-up", () => {
  it("sets a password through the reset mail, then signs in with it and records a step-up", async () => {
    const email = unique("social-only");
    await googleLogin(`code-${counter}`, { sub: `sub-${counter}`, email, email_verified: true });
    await fx.request("/api/auth/request-password-reset", { body: { email } });
    const [mail] = await fx
      .mails(email)
      .then((mails) => mails.filter((m) => m.template === "reset_password"));
    const token = new URL(mail?.link ?? "").hash.replace(/^#token=/, "");
    const reset = await fx.request("/api/auth/reset-password", {
      body: { token, newPassword: "another-password-5678" },
    });
    expect(reset.status).toBe(200);
    const signedIn = await fx.request("/api/auth/sign-in/email", {
      body: { email, password: "another-password-5678" },
    });
    expect(signedIn.status).toBe(200);
    const cookie = sessionCookieOf(signedIn)?.split(";")[0] ?? "";
    const link = await fx.request("/api/auth/social/link", {
      body: { provider: "github" },
      headers: { cookie },
    });
    expect(link.status).toBe(200);
    expect(typeof (await bare(link)).url).toBe("string");
  });
});

const OWNERS_ACCOUNT = `INSERT INTO auth.account (account_id, provider_id, user_id)
  VALUES ('the-owners-own-sub', 'google', $1)`;

describe("a provider sign-in under way while the account is taken over", () => {
  it.each([
    ["and left without the link", false],
    ["and linked to another account of the provider by its owner", true],
  ])("makes no session when the account is taken over %s", async (_name, again) => {
    const email = unique("overtaken");
    const claims = { sub: `sub-${counter}`, email, email_verified: true };
    await googleLogin(`code-first-${counter}`, claims);
    const id = await userIdOf(fx, email);
    await fx.admin((client) => client.query("DELETE FROM auth.session WHERE user_id = $1", [id]));
    fx.social.google.set(`code-second-${counter}`, claims);
    const change = async (client: Parameters<typeof takeOver>[0]) => {
      await takeOver(client, id);
      if (again) await client.query(OWNERS_ACCOUNT, [id]);
    };
    const response = await sendBeforeSessionInsert(
      fx,
      change,
      async () => (await login(fx, "google", `code-second-${counter}`)).response,
    );
    expect([sessionCookieOf(response), await fx.sessionCount(email)]).toEqual([undefined, 0]);
  });
});
