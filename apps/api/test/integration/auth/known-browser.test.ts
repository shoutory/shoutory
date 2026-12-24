import { SealedSecret } from "@shoutory/core/crypto";
import { pepperDigest } from "@shoutory/core/crypto/digest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { OidcSim, SIM_CLIENT_SECRET } from "../../support/oidc-sim.js";
import { cookieOf, type Fixture, Jar, PASSWORD, PEPPER, startFixture, tokenOf, totpAt } from "./harness.js";
import { configure, login } from "./social-fake.js";
import { attempt, company } from "./sso-support.js";

const KNOWN = "__Host-shoutory_known";
const NEW_PASSWORD = "another-password-5678";
const WRONG = "wrong-password-0000";

const sim = await new OidcSim().ready();
let fx: Fixture;
beforeAll(async () => {
  fx = await startFixture({ ssoFetch: sim.fetch, secrets: [SIM_CLIENT_SECRET] });
  await configure(fx, "google");
});
afterAll(() => fx.close());
beforeEach(() => fx.social.install());
afterEach(() => fx.social.restore());

let counter = 0;
const unique = (tag: string) => `known-${tag}-${++counter}@example.test`;

const knownLine = (answer: Response) =>
  answer.headers
    .getSetCookie()
    .find((line) => line.startsWith(`${KNOWN}=`) && !line.startsWith(`${KNOWN}=;`));
function knownOf(answer: Response): string {
  const line = knownLine(answer);
  expect(line, "the answer sets the known-browser cookie").toBeDefined();
  return (line as string).split(";")[0] as string;
}

const post = (path: string, body: object, cookie?: string, peer?: string) =>
  fx.request(`/api/auth/${path}`, {
    body,
    ...(cookie ? { headers: { cookie } } : {}),
    ...(peer ? { peer } : {}),
  });
const signIn = (email: string, cookie?: string, password = PASSWORD, peer?: string) =>
  post("sign-in/email", { email, password }, cookie, peer);

interface Member {
  readonly email: string;
  readonly known: string;
  readonly session: string;
}
async function member(tag: string): Promise<Member> {
  const email = unique(tag);
  await fx.signedIn(email);
  const answer = await signIn(email);
  return { email, known: knownOf(answer), session: new Jar().add(answer).header.cookie ?? "" };
}

const digest = (scope: string, subject: string) => pepperDigest(new SealedSecret(PEPPER), scope, subject);
const setTokens = (scope: string, subject: string, tokens: number) =>
  fx.admin((client) =>
    client.query(
      `INSERT INTO app.rate_buckets (scope, key, tokens) VALUES ($1, $2, $3)
         ON CONFLICT (scope, key) DO UPDATE SET tokens = excluded.tokens, refilled_at = clock_timestamp()`,
      [scope, digest(scope, subject), tokens],
    ),
  );
const tokensOf = (scope: string, subject: string) =>
  fx.admin(async (client) => {
    const found = await client.query("SELECT tokens FROM app.rate_buckets WHERE scope = $1 AND key = $2", [
      scope,
      digest(scope, subject),
    ]);
    return found.rows[0]?.tokens as number | undefined;
  });
const lockShared = (email: string) => setTokens("login_account", email, 0);
const wrongTries = async (email: string, cookie: string, times: number) => {
  for (let i = 0; i < times; i++) expect((await signIn(email, cookie, WRONG)).status).toBe(401);
};
const refusalBody = async (answer: Response) => {
  const { error } = (await answer.json()) as { error: Record<string, unknown> };
  const { requestId: _id, ...rest } = error;
  return { status: answer.status, error: rest };
};

async function resetPassword(email: string): Promise<Response> {
  await post("request-password-reset", { email });
  const mail = (await fx.mails(email)).find((one) => one.template === "reset_password");
  return post("reset-password", { token: tokenOf(mail), newPassword: NEW_PASSWORD });
}

describe("a known browser", () => {
  it("a known browser signs in when the account's budget is empty and an unknown one does not", async () => {
    const who = await member("empty");
    await lockShared(who.email);
    expect((await signIn(who.email)).status).toBe(401);
    expect((await signIn(who.email, who.known)).status).toBe(200);
  });

  it("its cookie is a host cookie that scripts cannot read, for at most 400 days", async () => {
    const email = unique("flags");
    await fx.signedIn(email);
    const answer = await signIn(email);
    knownOf(answer);
    const line = knownLine(answer) ?? "";
    for (const flag of [/;\s*HttpOnly/i, /;\s*Secure/i, /;\s*SameSite=Lax/i, /;\s*Path=\/(;|$)/i]) {
      expect(line).toMatch(flag);
    }
    expect(line).not.toMatch(/;\s*Domain=/i);
    const maxAge = Number(/;\s*Max-Age=(\d+)/i.exec(line)?.[1]);
    expect(maxAge).toBeGreaterThan(0);
    expect(maxAge).toBeLessThanOrEqual(400 * 86_400);
  });
});

type Arrange = (who: Member) => Promise<{ cookie: string; password: string }>;
const same = (cookie: string) => ({ cookie, password: PASSWORD });
const otherSession = async (who: Member) => cookieOf(await signIn(who.email));

const UNKNOWN: readonly (readonly [string, Arrange])[] = [
  ["another account's cookie", async () => same((await member("other")).known)],
  [
    "a changed cookie",
    async (who) => same(`${who.known.slice(0, -2)}${who.known.endsWith("AA") ? "BB" : "AA"}`),
  ],
  [
    "a cookie from before a password change",
    async (who) => {
      const body = { currentPassword: PASSWORD, newPassword: NEW_PASSWORD };
      expect((await post("change-password", body, who.session)).status).toBe(200);
      return { cookie: who.known, password: NEW_PASSWORD };
    },
  ],
  [
    "a cookie from before a reset",
    async (who) => {
      expect((await resetPassword(who.email)).status).toBe(200);
      return { cookie: who.known, password: NEW_PASSWORD };
    },
  ],
  [
    "a cookie from before the other sessions were ended",
    async (who) => {
      const session = await otherSession(who);
      expect((await post("sessions/revoke-others", {}, session)).status).toBe(200);
      return same(who.known);
    },
  ],
];

const STILL_KNOWN: readonly (readonly [string, Arrange])[] = [
  [
    "after a sign-out",
    async (who) => {
      expect((await post("sign-out", {}, who.session)).status).toBe(200);
      return same(who.known);
    },
  ],
  [
    "after its session was ended from another",
    async (who) => {
      const session = await otherSession(who);
      const listed = await fx.request("/api/auth/sessions", { headers: { cookie: session } });
      const rows = ((await listed.json()) as { data: { id: string; current: boolean }[] }).data;
      const id = rows.find((row) => !row.current)?.id;
      expect((await post("sessions/revoke", { id }, session)).status).toBe(200);
      return same(who.known);
    },
  ],
];

describe("which cookies count", () => {
  it.each(UNKNOWN)("%s counts as unknown", async (_name, arrange) => {
    const who = await member("unknown");
    const { cookie, password } = await arrange(who);
    await lockShared(who.email);
    expect((await signIn(who.email, cookie, password)).status).toBe(401);
  });

  it.each(STILL_KNOWN)("a cookie still counts %s", async (_name, arrange) => {
    const who = await member("still");
    const { cookie, password } = await arrange(who);
    await lockShared(who.email);
    expect((await signIn(who.email, cookie, password)).status).toBe(200);
  });

  it("the browser that ended the other sessions gets a new cookie that counts", async () => {
    const who = await member("renewed");
    const answer = await post("sessions/revoke-others", {}, `${who.session}; ${who.known}`);
    const renewed = knownOf(answer);
    await lockShared(who.email);
    expect((await signIn(who.email, renewed)).status).toBe(200);
  });

  it("ending the other sessions gives no new tries, and none to a browser that was not known", async () => {
    const who = await member("spent");
    await wrongTries(who.email, who.known, 10);
    const renewed = knownOf(await post("sessions/revoke-others", {}, `${who.session}; ${who.known}`));
    await lockShared(who.email);
    expect((await signIn(who.email, renewed)).status).toBe(401);
    const bare = await post("sessions/revoke-others", {}, who.session);
    expect([bare.status, knownLine(bare)]).toEqual([200, undefined]);
  });
});

describe("the known browser's budget", () => {
  it("is empty after 10 tries and spends nothing of the account's", async () => {
    const who = await member("ten");
    const shared = (await tokensOf("login_account", who.email)) ?? 100;
    await wrongTries(who.email, who.known, 10);
    expect((await signIn(who.email, who.known)).status).toBe(401);
    expect(await tokensOf("login_account", who.email)).toBeCloseTo(shared, 0);
    expect((await signIn(who.email)).status).toBe(200);
  });

  it("is given back by a success, and the account's is not", async () => {
    const who = await member("refill");
    await setTokens("login_account", who.email, 5);
    for (let round = 0; round < 2; round++) {
      await wrongTries(who.email, who.known, 9);
      expect((await signIn(who.email, who.known)).status).toBe(200);
    }
    expect(await tokensOf("login_account", who.email)).toBeCloseTo(5, 0);
  });

  it("is refused in the same words and bytes as the account's", async () => {
    const who = await member("bytes");
    await wrongTries(who.email, who.known, 10);
    const known = await refusalBody(await signIn(who.email, who.known));
    await lockShared(who.email);
    const shared = await refusalBody(await signIn(who.email));
    expect(known).toEqual(shared);
    expect(known.status).toBe(401);
  });

  it("does not get round the per-IP limit", async () => {
    const who = await member("ip");
    const peer = "198.51.100.7";
    await setTokens("login_ip", peer, 0);
    expect((await signIn(who.email, who.known, PASSWORD, peer)).status).toBe(429);
  });
});

async function byMagicLink(): Promise<Response> {
  const email = unique("magic");
  await fx.signedIn(email);
  const jar = new Jar();
  jar.add(await post("sign-in/magic-link", { email }));
  const token = tokenOf((await fx.mails(email)).find((mail) => mail.template === "magic_link"));
  return post("magic-link/confirm", { token }, jar.header.cookie);
}

async function byFactor(path: string, code: (secret: string, codes: string[]) => string): Promise<Response> {
  const enrolled = await fx.enrolled(unique("factor"));
  const { jar } = await fx.challenged(enrolled.email);
  return post(path, { code: code(enrolled.secret, enrolled.backupCodes) }, jar.header.cookie);
}

const COMPLETIONS: readonly (readonly [string, () => Promise<Response>])[] = [
  [
    "a password",
    async () => {
      const email = unique("password");
      await fx.signedIn(email);
      return signIn(email);
    },
  ],
  ["an authenticator code", () => byFactor("two-factor/verify-totp", (secret) => totpAt(secret, 1))],
  ["a recovery code", () => byFactor("two-factor/verify-backup-code", (_secret, codes) => codes[0] ?? "")],
  ["a magic link", byMagicLink],
  [
    "a social sign-in",
    async () => {
      const email = unique("social");
      const code = `code-${counter}`;
      fx.social.google.set(code, { sub: `sub-${counter}`, email, email_verified: true });
      return (await login(fx, "google", code)).response;
    },
  ],
  [
    "a company sign-in",
    async () => {
      const { domain } = await company(fx);
      const email = `known-${++counter}@${domain}`;
      return (await attempt(fx, sim, email, { grant: { sub: `sub-${counter}`, email } })).response;
    },
  ],
  [
    "a completed reset",
    async () => {
      const email = unique("reset");
      await fx.signedIn(email);
      await lockShared(email);
      return resetPassword(email);
    },
  ],
];

describe("who gets the cookie", () => {
  it.each(COMPLETIONS)("%s sets it", async (_name, complete) => {
    knownOf(await complete());
  });

  it("a correct password with the second factor still to come gets none", async () => {
    const enrolled = await fx.enrolled(unique("pending"));
    const { jar, answer } = await fx.challenged(enrolled.email);
    expect(knownLine(answer)).toBeUndefined();
    const done = await post(
      "two-factor/verify-totp",
      { code: totpAt(enrolled.secret, 1) },
      jar.header.cookie,
    );
    knownOf(done);
  });

  it("a suspended account gets none", async () => {
    const who = await member("suspended");
    await fx.admin((client) =>
      client.query('UPDATE auth."user" SET suspended_at = now() WHERE email = $1', [who.email]),
    );
    expect(knownLine(await signIn(who.email))).toBeUndefined();
  });
});
