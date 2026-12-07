import { randomBytes, randomUUID } from "node:crypto";
import { domainToASCII } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ssoRequired } from "../../../src/auth/sso/enforcement.js";
import { type Fixture, Jar, ORIGIN, PASSWORD, startFixture, tokenOf, totpAt } from "./harness.js";
import { configure, login, sessionCookieOf } from "./social-fake.js";

let fx: Fixture;
beforeAll(async () => {
  fx = await startFixture();
  await configure(fx, "google");
});
afterAll(() => fx.close());
beforeEach(() => fx.social.install());
afterEach(() => fx.social.restore());

let counter = 0;

interface Enforced {
  readonly email: string;
  readonly domain: string;
  readonly org: string;
}

// An organization with a provider and a verified, enforced domain, and a verified person with a password on it.
async function enforcedPerson(o: { breakGlass?: boolean } = {}): Promise<Enforced> {
  const tag = `${++counter}-${randomUUID().slice(0, 6)}`;
  const domain = `enforced-${tag}.example.test`;
  const email = `person-${tag}@${domain}`;
  await fx.signedIn(email);
  return plantEnforcedOrg(tag, domain, email, o.breakGlass === true);
}

async function plantEnforcedOrg(
  tag: string,
  domain: string,
  email: string,
  breakGlass: boolean,
): Promise<Enforced> {
  const org = await fx.admin(async (client) => {
    const { id } = (
      await client.query(
        "INSERT INTO app.organizations (name, slug, type) VALUES ($1, $1, 'team') RETURNING id",
        [`sso-enf-${tag}`],
      )
    ).rows[0];
    await client.query(
      `INSERT INTO app.organization_members (organization_id, user_id, org_role, break_glass)
         SELECT $1, id, 'owner', $3 FROM auth."user" WHERE email = $2`,
      [id, email, breakGlass],
    );
    await client.query(
      `INSERT INTO app.sso_providers (organization_id, issuer, client_id, secret_format_version, secret_key_id,
         secret_iv, secret_ciphertext, secret_auth_tag, secret_wrap_iv, secret_wrap_tag, secret_wrapped_dek)
       VALUES ($1, 'https://idp.fixture.example', 'c', 1, 'k1', $2, $3, $4, $2, $4, $5)`,
      [id, randomBytes(12), randomBytes(24), randomBytes(16), randomBytes(32)],
    );
    await client.query(
      `INSERT INTO app.organization_sso_domains (organization_id, domain, verified_at, enforced)
       VALUES ($1, $2, now(), true)`,
      [id, domain],
    );
    return id as string;
  });
  return { email, domain, org };
}

const unenforce = (org: string) =>
  fx.admin((client) =>
    client.query("UPDATE app.organization_sso_domains SET enforced = false WHERE organization_id = $1", [
      org,
    ]),
  );
const enforceAgain = (org: string) =>
  fx.admin((client) =>
    client.query("UPDATE app.organization_sso_domains SET enforced = true WHERE organization_id = $1", [org]),
  );
const refusal = async (answer: Response) => ({
  status: answer.status,
  code: ((await answer.clone().json()) as { error?: { code?: string } }).error?.code,
});
const REQUIRED = { status: 403, code: "sso_required" };

describe("an enforced domain: the address is read the way the table holds it", () => {
  const asked = (email: string) => ssoRequired(fx.db.pool("auth"), email);

  it("an upper-case domain and a trailing dot are the same domain", async () => {
    const { domain } = await enforcedPerson();
    const [local, loud, dotted] = [
      `someone@${domain}`,
      `someone@${domain.toUpperCase()}`,
      `someone@${domain}.`,
    ];
    expect([await asked(local), await asked(loud), await asked(dotted)]).toEqual([true, true, true]);
  });

  it("an international domain is looked up by its punycode form", async () => {
    const tag = `${++counter}-${randomUUID().slice(0, 6)}`;
    const unicode = `bücher-${tag}.example`;
    await fx.signedIn(`idn-${tag}@example.test`);
    await plantEnforcedOrg(tag, domainToASCII(unicode), `idn-${tag}@example.test`, false);
    expect(await asked(`someone@${unicode}`)).toBe(true);
  });
});

describe("an enforced domain: every path that can make a session refuses", () => {
  it("password sign-in", async () => {
    const { email } = await enforcedPerson();
    const answer = await fx.request("/api/auth/sign-in/email", { body: { email, password: PASSWORD } });
    expect([await refusal(answer), sessionCookieOf(answer)]).toEqual([REQUIRED, undefined]);
  });

  it("sending a sign-in link", async () => {
    const { email } = await enforcedPerson();
    const before = await fx.mailCount(email);
    const answer = await fx.request("/api/auth/sign-in/magic-link", { body: { email } });
    expect([await refusal(answer), (await fx.mailCount(email)) - before]).toEqual([REQUIRED, 0]);
  });

  it("confirming a sign-in link that was sent before the domain was enforced", async () => {
    const person = await enforcedPerson();
    await unenforce(person.org);
    const jar = new Jar();
    const sent = await fx.request("/api/auth/sign-in/magic-link", { body: { email: person.email } });
    jar.add(sent);
    const token = tokenOf((await fx.mails(person.email))[0]);
    await enforceAgain(person.org);
    const answer = await fx.request("/api/auth/magic-link/confirm", { body: { token }, headers: jar.header });
    expect([await refusal(answer), sessionCookieOf(answer)]).toEqual([REQUIRED, undefined]);
  });

  it("a social sign-in with the same address", async () => {
    const { email } = await enforcedPerson();
    fx.social.google.set("enforced-code", { sub: `sub-${counter}`, email, email_verified: true });
    const { response } = await login(fx, "google", "enforced-code");
    const where = new URL(response.headers.get("location") ?? "", ORIGIN);
    expect([where.pathname, where.searchParams.get("reason"), sessionCookieOf(response)]).toEqual([
      "/auth/social/error",
      "sso_required",
      undefined,
    ]);
  });
});

describe("an enforced domain: the paths that finish an earlier step", () => {
  it("completing a password reset", async () => {
    const person = await enforcedPerson();
    await unenforce(person.org);
    await fx.request("/api/auth/request-password-reset", { body: { email: person.email } });
    const token = tokenOf((await fx.mails(person.email)).find((mail) => mail.template === "reset_password"));
    await enforceAgain(person.org);
    const answer = await fx.request("/api/auth/reset-password", {
      body: { token, newPassword: "another-password-5678" },
    });
    expect(await refusal(answer)).toEqual(REQUIRED);
  });

  it("completing the second factor after a password sign-in made before enforcement", async () => {
    const person = await enforcedPerson();
    await unenforce(person.org);
    const enrolled = await fx.enrolled(person.email);
    const challenged = await fx.challenged(person.email);
    await enforceAgain(person.org);
    const answer = await fx.request("/api/auth/two-factor/verify-totp", {
      body: { code: totpAt(enrolled.secret, 1) },
      headers: challenged.jar.header,
    });
    expect([await refusal(answer), sessionCookieOf(answer)]).toEqual([REQUIRED, undefined]);
  });
});

describe("an enforced domain: the last break-glass Owner keeps the second factor", () => {
  it("turning it off is refused with the reason, and goes through once no domain is enforced", async () => {
    const tag = `${++counter}-${randomUUID().slice(0, 6)}`;
    const domain = `enforced-${tag}.example.test`;
    const email = `last-${tag}@${domain}`;
    const enrolled = await fx.enrolled(email);
    const { org } = await plantEnforcedOrg(tag, domain, email, true);
    const disable = () =>
      fx.request("/api/auth/two-factor/disable", {
        body: { password: PASSWORD },
        headers: enrolled.jar.header,
      });
    const refused = await disable();
    const body = (await refused.clone().json()) as {
      error?: { code?: string; details?: { reason?: string } };
    };
    await unenforce(org);
    const allowed = await disable();
    expect([refused.status, body.error?.code, body.error?.details?.reason, allowed.status]).toEqual([
      409,
      "conflict",
      "no_break_glass",
      200,
    ]);
  });
});

describe("an enforced domain: two break-glass Owners turn their second factor off at once", () => {
  it("one is refused, so one usable break-glass Owner is left", async () => {
    const tag = `${++counter}-${randomUUID().slice(0, 6)}`;
    const domain = `enforced-${tag}.example.test`;
    const first = await fx.enrolled(`both-a-${tag}@${domain}`);
    const second = await fx.enrolled(`both-b-${tag}@${domain}`);
    const { org } = await plantEnforcedOrg(tag, domain, `both-a-${tag}@${domain}`, true);
    await fx.admin((client) =>
      client.query(
        `INSERT INTO app.organization_members (organization_id, user_id, org_role, break_glass)
           SELECT $1, id, 'owner', true FROM auth."user" WHERE email = $2`,
        [org, `both-b-${tag}@${domain}`],
      ),
    );
    const disable = (jar: Jar) =>
      fx.request("/api/auth/two-factor/disable", { body: { password: PASSWORD }, headers: jar.header });
    const answers = await Promise.all([disable(first.jar), disable(second.jar)]);
    const factors = await fx.admin(
      async (client) =>
        (
          await client.query(
            `SELECT count(*)::int AS n FROM auth.two_factor f JOIN auth."user" u ON u.id = f.user_id
              WHERE u.email IN ($1, $2)`,
            [`both-a-${tag}@${domain}`, `both-b-${tag}@${domain}`],
          )
        ).rows[0].n as number,
    );
    expect([answers.map((a) => a.status).sort(), factors]).toEqual([[200, 409], 1]);
  });
});

describe("an enforced domain: the exception", () => {
  it("a break-glass Owner signs in by password, and the sign-in is audited and announced to every Owner", async () => {
    const person = await enforcedPerson({ breakGlass: true });
    const answer = await fx.request("/api/auth/sign-in/email", {
      body: { email: person.email, password: PASSWORD },
    });
    const audit = await fx.admin(
      async (client) =>
        (await client.query("SELECT action FROM app.audit_logs WHERE action = 'sso.break_glass_used'")).rows
          .length,
    );
    const announced = await fx.mailCount(person.email);
    expect([answer.status, Boolean(sessionCookieOf(answer)), audit >= 1, announced >= 1]).toEqual([
      200,
      true,
      true,
      true,
    ]);
  });
});
