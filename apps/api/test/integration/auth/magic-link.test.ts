import { SealedSecret } from "@shoutory/core/crypto";
import { pepperDigest } from "@shoutory/core/crypto/digest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { leaks } from "../../support/canary.js";
import {
  type Fixture,
  freshPeer,
  Jar,
  PASSWORD,
  PEPPER,
  SECRET,
  signedInWhileOpen,
  startFixture,
  tokenOf,
  totpAt,
} from "./harness.js";

let fx: Fixture;
beforeAll(async () => {
  fx = await startFixture();
});
afterAll(() => fx.close());

const REQUEST = "/api/auth/sign-in/magic-link";
const CONFIRM = "/api/auth/magic-link/confirm";
const SESSION = "__Host-shoutory_session";

interface Refused {
  error: { code: string; details?: { reason?: string } };
}
const refusalOf = async (answer: Response) => {
  const { error } = (await answer.json()) as Refused;
  return { status: answer.status, code: error.code, reason: error.details?.reason };
};
const codeOf = async (answer: Response) => ((await answer.json()) as Refused).error.code;

const ask = (
  email: string,
  jar: Jar = new Jar(),
  peer: string = freshPeer(),
  extra: Record<string, string> = {},
) => fx.request(REQUEST, { body: { email }, headers: { ...jar.header, ...extra }, peer });
const confirm = (token: string, jar: Jar, peer: string = freshPeer()) =>
  fx.request(CONFIRM, { body: { token }, headers: jar.header, peer });
const sessionCookie = (answer: Response) =>
  answer.headers.getSetCookie().find((line) => line.startsWith(`${SESSION}=`) && !/=;/.test(line));

/** A verified account and a link mailed to it for the browser whose jar is returned. */
async function linked(email: string) {
  await fx.signedIn(email);
  const jar = new Jar();
  jar.add(await ask(email, jar));
  const token = tokenOf((await fx.mails(email)).find((mail) => mail.template === "magic_link"));
  return { jar, token };
}

const sessionRows = (email: string) => fx.sessionCount(email);
const newestVerification = () =>
  fx.admin(
    async (client) =>
      (
        await client.query(
          "SELECT id, identifier, value FROM auth.verification ORDER BY created_at DESC LIMIT 1",
        )
      ).rows[0] as { id: string; identifier: string; value: string },
  );

describe("magic link: scanner safety and single use", () => {
  it("GET and HEAD of the library verify path answer 404 and a later POST still signs in", async () => {
    const { jar, token } = await linked("magic-scan-1@example.test");
    for (const method of ["GET", "HEAD"]) {
      const answer = await fx.request(`/api/auth/magic-link/verify?token=${token}`, { method });
      expect(answer.status, method).toBe(404);
    }
    const answer = await confirm(token, jar);
    expect(answer.status).toBe(200);
    expect(sessionCookie(answer)).toBeDefined();
  });

  it("a POST from a scanner that never ran the page's script has no nonce and burns nothing", async () => {
    const { jar, token } = await linked("magic-scan-2@example.test");
    const scanner = await confirm(token, new Jar());
    expect(await refusalOf(scanner)).toEqual({ status: 400, code: "link_unusable", reason: "no_nonce" });
    expect((await confirm(token, jar)).status).toBe(200);
  });

  it("one POST signs in with no token in the answer; the second POST is link_unusable", async () => {
    const email = "magic-once-1@example.test";
    const { jar, token } = await linked(email);
    const before = await sessionRows(email);
    const asked = new Jar(jar.header.cookie);
    const first = await confirm(token, jar);
    expect(first.status).toBe(200);
    expect(first.headers.get("location")).toBeNull();
    const body = (await first.json()) as Record<string, unknown>;
    expect(JSON.stringify(body)).not.toContain(token);
    expect(JSON.stringify(body)).not.toMatch(/"token"/);
    expect(await sessionRows(email)).toBe(before + 1);
    // The browser that confirmed has dropped its nonce, so a replay comes from a second tab that still holds it.
    const second = await confirm(token, asked);
    expect(await refusalOf(second)).toEqual({ status: 400, code: "link_unusable", reason: "unusable" });
  });

  it("two concurrent POSTs of one link create exactly one session", async () => {
    const email = "magic-race-1@example.test";
    const { jar, token } = await linked(email);
    const before = await sessionRows(email);
    const answers = await Promise.all([confirm(token, jar), confirm(token, jar)]);
    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 400]);
    expect(await sessionRows(email)).toBe(before + 1);
  });
});

describe("magic link: expiry and the browser's existing session", () => {
  it("an expired link is refused: the row is backdated because the library reads the system clock", async () => {
    const { jar, token } = await linked("magic-expired-1@example.test");
    const { id } = await newestVerification();
    await fx.admin((client) =>
      client.query(
        "UPDATE auth.verification SET expires_at = clock_timestamp() - interval '1 minute' WHERE id = $1",
        [id],
      ),
    );
    expect(await refusalOf(await confirm(token, jar))).toEqual({
      status: 400,
      code: "link_unusable",
      reason: "unusable",
    });
  });

  it("a sign-in from the link revokes the browser's existing session before the new one is issued", async () => {
    const email = "magic-revoke-1@example.test";
    const jar = new Jar(await fx.signedIn(email));
    jar.add(await ask(email, jar));
    const token = tokenOf((await fx.mails(email)).find((mail) => mail.template === "magic_link"));
    expect(await sessionRows(email)).toBe(1);
    const answer = await confirm(token, jar);
    expect(answer.status).toBe(200);
    expect(await sessionRows(email)).toBe(1);
  });
});

describe("magic link: the nonce binds the link to the browser that asked", () => {
  it("another browser's nonce is refused and the token stays usable by the right browser", async () => {
    const email = "magic-nonce-1@example.test";
    await fx.signedIn(email);
    const mine = new Jar();
    mine.add(await ask(email, mine));
    const mineToken = tokenOf((await fx.mails(email)).find((mail) => mail.template === "magic_link"));
    const other = new Jar();
    other.add(await ask(email, other));
    // The second request is another browser's: it must not have replaced my nonce.
    expect(await refusalOf(await confirm(mineToken, other))).toEqual({
      status: 400,
      code: "link_unusable",
      reason: "unusable",
    });
    expect((await confirm(mineToken, mine)).status).toBe(200);
  });

  it("a second request in the same browser replaces the nonce, so the older link dies", async () => {
    const email = "magic-nonce-2@example.test";
    await fx.signedIn(email);
    const jar = new Jar();
    jar.add(await ask(email, jar));
    const oldToken = tokenOf((await fx.mails(email)).find((mail) => mail.template === "magic_link"));
    jar.add(await ask(email, jar));
    const [newest] = (await fx.mails(email)).filter((mail) => mail.template === "magic_link");
    expect(await refusalOf(await confirm(oldToken, jar))).toMatchObject({ code: "link_unusable" });
    expect((await confirm(tokenOf(newest), jar)).status).toBe(200);
  });

  it("the library's own sign-in call without a nonce in scope is refused and stores nothing", async () => {
    const email = "magic-hasher-1@example.test";
    await fx.signedIn(email);
    const before = await newestVerification().catch(() => undefined);
    await expect(
      fx.auth.library.api.signInMagicLink({
        body: { email },
        headers: new Headers({ origin: "https://app.example.test" }),
      }),
    ).rejects.toThrow();
    expect(await newestVerification().catch(() => undefined)).toEqual(before);
  });
});

describe("magic link: the cookie and the address digest", () => {
  it("the nonce cookie is __Host-, Secure, HttpOnly, Lax, Path=/, with no Domain and the link's lifetime", async () => {
    const email = "magic-cookie-1@example.test";
    await fx.signedIn(email);
    const answer = await ask(email);
    const line = answer.headers
      .getSetCookie()
      .find((entry) => entry.startsWith("__Host-") && !entry.startsWith(SESSION));
    expect(line).toBeDefined();
    expect(line).toMatch(/;\s*Secure/i);
    expect(line).toMatch(/;\s*HttpOnly/i);
    expect(line).toMatch(/;\s*SameSite=Lax/i);
    expect(line).toMatch(/;\s*Path=\//i);
    expect(line).not.toMatch(/;\s*Domain=/i);
    expect(line).toMatch(/;\s*Max-Age=900(;|$)/i);
  });

  it("the new session stores the keyed digest of the client address", async () => {
    const email = "magic-iphmac-1@example.test";
    await fx.signedIn(email);
    const peer = "192.0.2.231";
    const jar = new Jar();
    jar.add(await ask(email, jar, peer));
    const token = tokenOf((await fx.mails(email)).find((mail) => mail.template === "magic_link"));
    await confirm(token, jar, peer);
    const rows = await fx.admin(async (client) =>
      (
        await client.query(
          'SELECT s.ip_hmac FROM auth.session s JOIN auth."user" u ON u.id = s.user_id WHERE u.email = $1 ORDER BY s.created_at DESC LIMIT 1',
          [email],
        )
      ).rows.map((row) => row.ip_hmac as string),
    );
    expect(rows[0]).toBe(pepperDigest(new SealedSecret(PEPPER), "session_ip", peer));
  });
});

describe("magic link: uniform answers and strict bodies", () => {
  it("a known, an unverified and an unknown address get the same status, body and header names", async () => {
    await fx.signedIn("magic-known-1@example.test");
    await fx.request("/api/auth/sign-up/email", {
      body: { name: "Test", email: "magic-unverified-1@example.test", password: PASSWORD },
    });
    const seen = [];
    for (const email of [
      "magic-known-1@example.test",
      "magic-unverified-1@example.test",
      "magic-nobody-1@example.test",
    ]) {
      const answer = await ask(email);
      seen.push({
        status: answer.status,
        body: await answer.json(),
        headers: [...answer.headers.keys()].sort(),
        cookies: answer.headers.getSetCookie().map((line) => line.split("=")[0]),
      });
    }
    expect(seen[0]).toMatchObject({ status: 200, body: { status: true } });
    expect(seen[1]).toEqual(seen[0]);
    expect(seen[2]).toEqual(seen[0]);
  });

  it("an unknown address is mailed a notice with no sign-in link and no account is created", async () => {
    const email = "magic-nobody-2@example.test";
    await ask(email);
    const mails = await fx.mails(email);
    expect(mails).toHaveLength(1);
    expect(mails[0]?.template).toBe("magic_link_unknown_notice");
    const users = await fx.admin(
      async (client) =>
        (await client.query('SELECT count(*) FROM auth."user" WHERE email = $1', [email])).rows[0],
    );
    expect(Number(users.count)).toBe(0);
  });
});

describe("magic link: strict bodies", () => {
  it.each([
    ["callbackURL", { callbackURL: "/dashboard" }],
    ["newUserCallbackURL", { newUserCallbackURL: "/welcome" }],
    ["errorCallbackURL", { errorCallbackURL: "/oops" }],
    ["name", { name: "Someone" }],
    ["metadata", { metadata: { any: "thing" } }],
  ])("the request body refuses %s", async (_name, extra) => {
    const answer = await fx.request(REQUEST, { body: { email: "magic-strict-1@example.test", ...extra } });
    expect([answer.status, await codeOf(answer)]).toEqual([400, "validation_failed"]);
  });

  it.each([
    ["callbackURL", { callbackURL: "/dashboard" }],
    ["errorCallbackURL", { errorCallbackURL: "/oops" }],
    ["a missing token", {}],
  ])("the confirm body refuses %s and never redirects", async (_name, extra) => {
    const body = _name === "a missing token" ? extra : { token: "token-sample-1", ...extra };
    const answer = await fx.request(CONFIRM, { body });
    expect([answer.status, await codeOf(answer), answer.headers.get("location")]).toEqual([
      400,
      "validation_failed",
      null,
    ]);
  });

  it("a verification row that is not a magic link (an OAuth state class) is refused as a token", async () => {
    const email = "magic-state-1@example.test";
    const { jar } = await linked(email);
    await fx.admin((client) =>
      client.query(
        `INSERT INTO auth.verification (identifier, value, expires_at)
         VALUES ('oauth-state-sample-1', '{"callbackURL":"/","codeVerifier":"verifier-sample-1"}', now() + interval '10 minutes')`,
      ),
    );
    const before = await sessionRows(email);
    expect(await refusalOf(await confirm("oauth-state-sample-1", jar))).toMatchObject({
      code: "link_unusable",
    });
    expect(await sessionRows(email)).toBe(before);
  });
});

describe("magic link: accounts and second factor", () => {
  it("a TOTP account gets the challenge and no session until the code; a verified code then signs in", async () => {
    const enrolled = await fx.enrolled("magic-totp-1@example.test");
    const before = await sessionRows(enrolled.email);
    const jar = new Jar();
    jar.add(await ask(enrolled.email, jar));
    const token = tokenOf((await fx.mails(enrolled.email)).find((mail) => mail.template === "magic_link"));
    const answer = await confirm(token, jar);
    expect(await answer.clone().json()).toMatchObject({ twoFactorRedirect: true });
    expect(sessionCookie(answer)).toBeUndefined();
    expect(answer.headers.getSetCookie().some((line) => line.startsWith("__Host-shoutory_two_factor="))).toBe(
      true,
    );
    jar.add(answer);
    expect(await sessionRows(enrolled.email)).toBe(before);
    const done = await fx.request("/api/auth/two-factor/verify-totp", {
      body: { code: totpAt(enrolled.secret, 1) },
      headers: jar.header,
    });
    expect(done.status).toBe(200);
    expect(sessionCookie(done)).toBeDefined();
    expect(await sessionRows(enrolled.email)).toBe(before + 1);
  });

  it("a backup code completes the link's challenge and the link step wrote no sign-in audit row", async () => {
    const enrolled = await fx.enrolled("magic-backup-1@example.test");
    const jar = new Jar();
    jar.add(await ask(enrolled.email, jar));
    const token = tokenOf((await fx.mails(enrolled.email)).find((mail) => mail.template === "magic_link"));
    jar.add(await confirm(token, jar));
    const methods = await fx.admin(async (client) =>
      (
        await client.query(
          `SELECT l.metadata->>'method' AS method FROM app.audit_logs l JOIN auth."user" u ON u.id::text = l.actor_ref
           WHERE u.email = $1 AND l.action = 'auth.sign_in'`,
          [enrolled.email],
        )
      ).rows.map((row) => row.method as string),
    );
    expect(methods).not.toContain("magic_link");
    const code = enrolled.backupCodes[0] ?? "";
    const done = await fx.request("/api/auth/two-factor/verify-backup-code", {
      body: { code },
      headers: jar.header,
    });
    expect(done.status).toBe(200);
    expect(sessionCookie(done)).toBeDefined();
  });
});

describe("magic link: audit and secrets", () => {
  it("a link sign-in writes the audit row before the cookie leaves, and records no step-up", async () => {
    const email = "magic-audit-1@example.test";
    const { jar, token } = await linked(email);
    const answer = await confirm(token, jar);
    expect(answer.status).toBe(200);
    const rows = await fx.admin(async (client) => ({
      audit: (
        await client.query(
          `SELECT l.metadata->>'method' AS method FROM app.audit_logs l JOIN auth."user" u ON u.id::text = l.actor_ref
           WHERE u.email = $1 AND l.action = 'auth.sign_in' ORDER BY l.at`,
          [email],
        )
      ).rows.map((row) => row.method as string),
      stepUps: (
        await client.query(
          `SELECT s.method FROM app.session_step_ups s JOIN auth."user" u ON u.id = s.user_id WHERE u.email = $1`,
          [email],
        )
      ).rows.map((row) => row.method as string),
    }));
    expect(rows.audit).toEqual(["password", "magic_link"]);
    expect(rows.stepUps).toEqual(["password"]);
  });

  it("the token never appears in logs, answers, the verification table or the audit log", async () => {
    const email = "magic-canary-1@example.test";
    const { jar, token } = await linked(email);
    const requestAnswer = await ask(email);
    const confirmed = await confirm(token, jar);
    const stored = await fx.admin(async (client) => ({
      verification: JSON.stringify(
        (await client.query("SELECT identifier, value FROM auth.verification")).rows,
      ),
      audit: JSON.stringify((await client.query("SELECT metadata, request_id FROM app.audit_logs")).rows),
    }));
    const haystack = [
      fx.logged.join("\n"),
      await requestAnswer.text(),
      await confirmed.text(),
      JSON.stringify([...confirmed.headers]),
      stored.verification,
      stored.audit,
    ].join("\n");
    expect(leaks(haystack, [token])).toEqual([]);
    expect(haystack).not.toContain(SECRET);
  });
});

describe("magic link: an unverified account", () => {
  it("gets the link to choose the password, no sign-in link mail and no session", async () => {
    const email = "magic-unverified-2@example.test";
    await fx.request("/api/auth/sign-up/email", { body: { name: "Test", email, password: PASSWORD } });
    const templates = async () => (await fx.mails(email)).map((mail) => mail.template);
    expect(await templates()).toEqual(["verify_email"]);
    const jar = new Jar();
    jar.add(await ask(email, jar));
    expect(await templates()).toEqual(["choose_password", "verify_email"]);
    const [newest] = await fx.mails(email);
    const answer = await confirm(tokenOf(newest), jar);
    expect(answer.status).toBe(400);
    expect(sessionCookie(answer)).toBeUndefined();
    expect(await sessionRows(email)).toBe(0);
  });
});

describe("magic link: throttles, scopes and CSRF", () => {
  it("the 6th send per email, the 21st per address and the 11th guess per address are refused with Retry-After", async () => {
    const email = "magic-limit-1@example.test";
    // Sent at once: each send takes the mail step's time, and the buckets count them the same in any order.
    const byEmail = await Promise.all(Array.from({ length: 6 }, async () => (await ask(email)).status));
    expect(byEmail.sort()).toEqual([200, 200, 200, 200, 200, 429]);
    const peer = "192.0.2.232";
    const byIp = await Promise.all(
      Array.from({ length: 20 }, async (_, i) => {
        return (await ask(`magic-limit-ip-${i}@example.test`, new Jar(), peer)).status;
      }),
    );
    expect(byIp).toEqual(Array(20).fill(200));
    const refused = await ask("magic-limit-ip-21@example.test", new Jar(), peer);
    expect([refused.status, await codeOf(refused)]).toEqual([429, "too_many_requests"]);
    expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0);
    const guessPeer = "192.0.2.233";
    const guesses: number[] = [];
    for (let i = 0; i < 10; i++)
      guesses.push((await confirm(`guess-token-${i}`, new Jar(), guessPeer)).status);
    expect(guesses).toEqual(Array(10).fill(400));
    const eleventh = await confirm("guess-token-11", new Jar(), guessPeer);
    expect([eleventh.status, await codeOf(eleventh)]).toEqual([429, "too_many_requests"]);
    expect(Number(eleventh.headers.get("retry-after"))).toBeGreaterThan(0);
  });
});

describe("magic link: scopes, CSRF and the guess bucket", () => {
  it("a successful confirm spends the guess bucket too", async () => {
    const email = "magic-spend-1@example.test";
    const { jar, token } = await linked(email);
    const peer = "192.0.2.234";
    const key = pepperDigest(new SealedSecret(PEPPER), "magic_link_guess_ip", peer);
    await confirm(token, jar, peer);
    const tokens = await fx.admin(
      async (client) =>
        (
          await client.query(
            "SELECT tokens FROM app.rate_buckets WHERE scope = 'magic_link_guess_ip' AND key = $1",
            [key],
          )
        ).rows[0]?.tokens as number | undefined,
    );
    expect(tokens).toBe(9);
  });

  it.each(["magic_link_send_email", "magic_link_send_ip", "magic_link_guess_ip"])(
    "the bucket table accepts the scope %s",
    async (scope) => {
      const inserted = await fx.admin((client) =>
        client.query("INSERT INTO app.rate_buckets (scope, key, tokens) VALUES ($1, $2, 1) RETURNING scope", [
          scope,
          pepperDigest(new SealedSecret(PEPPER), scope, "scope-check-1"),
        ]),
      );
      expect(inserted.rows[0]?.scope).toBe(scope);
    },
  );

  it.each([
    [REQUEST, { email: "magic-csrf-1@example.test" }],
    [CONFIRM, { token: "token-sample-1" }],
  ])("POST %s refuses a cross-site origin and a missing client header", async (path, body) => {
    const crossSite = await fx.request(path, {
      body,
      headers: { "sec-fetch-site": "cross-site", origin: "https://evil.example.test" },
    });
    expect([crossSite.status, await codeOf(crossSite)]).toEqual([403, "csrf_rejected"]);
    const noClient = await fx.request(path, { body, headers: { "x-shoutory-client": "" } });
    expect([noClient.status, await codeOf(noClient)]).toEqual([403, "csrf_rejected"]);
  });
});

describe("magic link: the mail queue and a closed instance", () => {
  it("the outbox row of a sign-in link holds the link only sealed", async () => {
    const email = "magic-outbox-1@example.test";
    const { token } = await linked(email);
    const rows = await fx.admin(
      async (client) =>
        (await client.query("SELECT * FROM app.email_outbox WHERE recipient = $1", [email])).rows,
    );
    const columns = rows.flatMap((row) =>
      Object.values(row).map((value) => (Buffer.isBuffer(value) ? value.toString("latin1") : String(value))),
    );
    expect(rows.length).toBeGreaterThan(0);
    expect(leaks(columns.join("\n"), [token])).toEqual([]);
  });

  it("a closed instance gives an unknown address the same answer as a known one", async () => {
    const closed = await startFixture({ signupOpen: false });
    try {
      await signedInWhileOpen(closed, "magic-closed-1@example.test");
      const answers = [];
      for (const email of ["magic-closed-1@example.test", "magic-closed-2@example.test"]) {
        const answer = await closed.request(REQUEST, { body: { email } });
        answers.push({
          status: answer.status,
          body: await answer.json(),
          cookies: answer.headers.getSetCookie().length,
        });
      }
      expect(answers[1]).toEqual(answers[0]);
      const [notice] = await closed.mails("magic-closed-2@example.test");
      expect(notice?.template).toBe("magic_link_unknown_notice");
    } finally {
      await closed.close();
    }
  });
});

describe("magic link: a failure after the link was consumed", () => {
  it("leaves no session behind and sends no cookie when the audit row cannot be written", async () => {
    const email = "magic-after-1@example.test";
    const { jar, token } = await linked(email);
    const before = await sessionRows(email);
    await fx.admin(async (client) => {
      await client.query(
        `CREATE FUNCTION public.audit_down() RETURNS trigger LANGUAGE plpgsql AS
         $$ BEGIN RAISE EXCEPTION 'the audit log is down' USING ERRCODE = '57P03'; END $$`,
      );
      await client.query(
        `CREATE TRIGGER audit_down BEFORE INSERT ON app.audit_logs
         FOR EACH ROW EXECUTE FUNCTION public.audit_down()`,
      );
    });
    try {
      const answer = await confirm(token, jar);
      expect(answer.status).toBeGreaterThanOrEqual(500);
      expect(sessionCookie(answer)).toBeUndefined();
      expect(await sessionRows(email)).toBe(before);
    } finally {
      await fx.admin(async (client) => {
        await client.query("DROP TRIGGER audit_down ON app.audit_logs");
        await client.query("DROP FUNCTION public.audit_down()");
      });
    }
  });
});

describe("magic link: the language of the mail follows the request", () => {
  it.each([
    ["a verified account's sign-in link", "magic-lang-1@example.test", "magic_link", true],
    ["an unverified account's password link", "magic-lang-2@example.test", "choose_password", false],
    ["an unknown address's notice", "magic-lang-3@example.test", "magic_link_unknown_notice", undefined],
  ])("%s is written in Arabic when the request asks for it", async (_name, email, template, verified) => {
    if (verified) await fx.signedIn(email);
    if (verified === false) {
      await fx.request("/api/auth/sign-up/email", { body: { name: "Test", email, password: PASSWORD } });
    }
    await ask(email, new Jar(), freshPeer(), { "accept-language": "ar-EG,ar;q=0.9,en;q=0.8" });
    const [newest] = await fx.mails(email);
    expect({ template: newest?.template, locale: newest?.locale }).toEqual({ template, locale: "ar" });
  });
});
