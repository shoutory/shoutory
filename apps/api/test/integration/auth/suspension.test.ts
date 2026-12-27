import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { OidcSim, SIM_CLIENT_SECRET } from "../../support/oidc-sim.js";
import { type Fixture, Jar, PASSWORD, startFixture, tokenOf, totpAt } from "./harness.js";
import { configure, login } from "./social-fake.js";
import { attempt, company, nextNumber } from "./sso-support.js";

const sim = await new OidcSim().ready();
let fx: Fixture;
beforeAll(async () => {
  fx = await startFixture({ ssoFetch: sim.fetch, secrets: [SIM_CLIENT_SECRET] });
  await configure(fx, "google");
});
afterAll(() => fx.close());
beforeEach(() => fx.social.install());
afterEach(() => fx.social.restore());

const SESSION = "__Host-shoutory_session";
const sessionCookie = (answer: Response) =>
  answer.headers.getSetCookie().find((line) => line.startsWith(`${SESSION}=`) && !/=;/.test(line));
const setSuspension = (email: string, suspended: boolean) =>
  fx.admin((client) =>
    client.query('UPDATE auth."user" SET suspended_at = CASE WHEN $2 THEN now() END WHERE email = $1', [
      email,
      suspended,
    ]),
  );
const lastSignIn = (email: string) =>
  fx.admin(
    async (client) =>
      (await client.query('SELECT last_sign_in_at FROM auth."user" WHERE email = $1', [email])).rows[0]
        ?.last_sign_in_at as Date | null,
  );

const SUSPENDED = [403, "forbidden", "account_suspended"];
const refusalOf = async (answer: Response) => {
  const { error } = (await answer.json()) as { error: { code: string; details?: { reason?: string } } };
  return [answer.status, error.code, error.details?.reason];
};

const passwordSignIn = (email: string) =>
  fx.request("/api/auth/sign-in/email", { body: { email, password: PASSWORD } });

async function magicLinkSignIn(email: string): Promise<Response> {
  const jar = new Jar();
  jar.add(await fx.request("/api/auth/sign-in/magic-link", { body: { email }, headers: jar.header }));
  const token = tokenOf((await fx.mails(email)).find((mail) => mail.template === "magic_link"));
  return fx.request("/api/auth/magic-link/confirm", { body: { token }, headers: jar.header });
}

// The person is suspended after the way of signing in was prepared and before it makes its session.
type Suspend = () => Promise<void>;
async function secondFactorSignIn(email: string, suspend: Suspend): Promise<Response> {
  const enrolled = await fx.enrolled(email);
  const { jar } = await fx.challenged(email);
  await suspend();
  return fx.request("/api/auth/two-factor/verify-totp", {
    body: { code: totpAt(enrolled.secret, 1) },
    headers: jar.header,
  });
}

// A suspended person is refused at the one place a session is made, so each way of signing in is one row.
const PATHS: [string, string, boolean, (email: string, suspend: Suspend) => Promise<Response>][] = [
  [
    "password",
    "suspended-password-1@example.test",
    true,
    async (email, suspend) => {
      await fx.signedIn(email);
      await suspend();
      return passwordSignIn(email);
    },
  ],
  [
    "magic link",
    "suspended-link-1@example.test",
    true,
    async (email, suspend) => {
      await fx.signedIn(email);
      await suspend();
      return magicLinkSignIn(email);
    },
  ],
  ["second factor", "suspended-factor-1@example.test", false, secondFactorSignIn],
];

describe("a suspended person gets no session by any way of signing in", () => {
  it.each(PATHS)("%s: refused with no session and no cookie", async (name, email, _again, signIn) => {
    let before = -1;
    const refused = await signIn(email, async () => {
      before = await fx.sessionCount(email);
      await setSuspension(email, true);
    });
    expect(await refusalOf(refused), name).toEqual(SUSPENDED);
    expect(sessionCookie(refused)).toBeUndefined();
    expect(await fx.sessionCount(email)).toBe(before);
  });

  // These two make the user on the first visit, so the person exists before the suspension and is refused on the second.
  const federated: [string, (email: string) => Promise<Response>][] = [
    [
      "social sign-in",
      async (email) => {
        const code = `suspended-code-${nextNumber()}`;
        fx.social.google.set(code, { sub: `sub-${code}`, email, email_verified: true });
        return (await login(fx, "google", code)).response;
      },
    ],
    [
      "company sign-in",
      async (email) => {
        const { response } = await attempt(fx, sim, email, { grant: { sub: `sub-${email}`, email } });
        return response;
      },
    ],
  ];
  it.each(federated)("%s: refused with no session and no cookie", async (name, signIn) => {
    const email = name.startsWith("company")
      ? `suspended-company-${nextNumber()}@${(await company(fx)).domain}`
      : `suspended-social-${nextNumber()}@example.test`;
    await signIn(email);
    expect(await fx.sessionCount(email)).toBe(1);
    await setSuspension(email, true);
    const before = await fx.sessionCount(email);
    const refused = await signIn(email);
    // A federated door answers by sending the browser on, with the reason in the address it goes to.
    expect(refused.headers.get("location") ?? (await refused.text()), name).toContain("account_suspended");
    expect(sessionCookie(refused), name).toBeUndefined();
    expect(await fx.sessionCount(email)).toBe(before);
  });
});

describe("what a suspension leaves as it was", () => {
  it("answers a wrong password like any wrong password", async () => {
    const [suspended, known] = ["suspended-wrong-1@example.test", "suspended-wrong-2@example.test"];
    await fx.signedIn(suspended);
    await fx.signedIn(known);
    await setSuspension(suspended, true);
    const wrong = async (email: string) =>
      refusalOf(
        await fx.request("/api/auth/sign-in/email", { body: { email, password: `${PASSWORD}-not` } }),
      );
    expect(await wrong(suspended)).toEqual(await wrong(known));
  });

  it("signs in again once the suspension is lifted", async () => {
    const email = "suspended-lifted-1@example.test";
    await fx.signedIn(email);
    await setSuspension(email, true);
    expect((await passwordSignIn(email)).status).toBeGreaterThanOrEqual(400);
    await setSuspension(email, false);
    expect((await passwordSignIn(email)).status).toBe(200);
  });
});

describe("the last sign-in is written when a session is made", () => {
  it("is empty before the first session after sign-up and set after a password sign-in", async () => {
    const email = "last-sign-in-1@example.test";
    await fx.signedIn(email);
    const first = await lastSignIn(email);
    expect(first).toBeInstanceOf(Date);
    await fx.admin((client) =>
      client.query('UPDATE auth."user" SET last_sign_in_at = NULL WHERE email = $1', [email]),
    );
    expect((await passwordSignIn(email)).status).toBe(200);
    expect(await lastSignIn(email)).toBeInstanceOf(Date);
  });
});
