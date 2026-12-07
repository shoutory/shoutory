import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OidcSim, SIM_CLIENT_SECRET } from "../../support/oidc-sim.js";
import { type Fixture, type Jar, startFixture, totpAt } from "./harness.js";
import { sessionCookieOf } from "./social-fake.js";
import { attempt, company, currentNumber, where } from "./sso-support.js";

const sim = await new OidcSim().ready();
let fx: Fixture;

beforeAll(async () => {
  fx = await startFixture({ ssoFetch: sim.fetch, secrets: [SIM_CLIENT_SECRET] });
  await fx.signedIn("instance-owner-sso-mfa@example.test");
});
afterAll(() => fx.close());

const stateOf = (email: string, org: string) =>
  fx.admin(async (client) => {
    const count = async (sql: string) => Number((await client.query(sql, [email, org])).rows[0].count);
    return {
      identities: await count(
        `SELECT count(*) FROM app.sso_identity i JOIN auth."user" u ON u.id = i.user_id WHERE u.email = $1 AND i.organization_id = $2`,
      ),
      members: await count(
        `SELECT count(*) FROM app.organization_members m JOIN auth."user" u ON u.id = m.user_id WHERE u.email = $1 AND m.organization_id = $2`,
      ),
      tokens: await count(
        `SELECT count(*) FROM app.sso_session_tokens k JOIN auth.session s ON s.id = k.session_id
           JOIN auth."user" u ON u.id = s.user_id WHERE u.email = $1 AND k.organization_id = $2`,
      ),
    };
  });

// The person signs up and enrols before their domain is enforced, as a real one does.
const enforce = (org: string) =>
  fx.admin((client) =>
    client.query("UPDATE app.organization_sso_domains SET enforced = true WHERE organization_id = $1", [org]),
  );

const verify = (jar: Jar, secret: string) =>
  fx.request("/api/auth/two-factor/verify-totp", { body: { code: totpAt(secret, 1) }, headers: jar.header });

const viaBackupCode = (jar: Jar, codes: string[]) =>
  fx.request("/api/auth/two-factor/verify-backup-code", {
    body: { code: codes[0] ?? "" },
    headers: jar.header,
  });

describe("a company sign-in of a person with a second factor", () => {
  it.each([
    ["a code from the app", (jar: Jar, e: { secret: string }) => verify(jar, e.secret)],
    ["a backup code", (jar: Jar, e: { backupCodes: string[] }) => viaBackupCode(jar, e.backupCodes)],
  ])(
    "on an enforced domain, finishes with %s, registers the session with the provider and only then binds the identity",
    async (_how, finish) => {
      const co = await company(fx);
      const email = `mfa-${currentNumber()}@${co.domain}`;
      const enrolled = await fx.enrolled(email);
      await enforce(co.org);
      const grant = { sub: `sub-${currentNumber()}`, email, refreshToken: "refresh-mfa-fixture" };
      const { response, jar } = await attempt(fx, sim, email, { grant });
      const before = await stateOf(email, co.org);
      const done = await finish(jar, enrolled);
      expect([
        where(response).path,
        before,
        done.status,
        Boolean(sessionCookieOf(done)),
        await stateOf(email, co.org),
      ]).toEqual([
        "/mfa",
        { identities: 0, members: 0, tokens: 0 },
        200,
        true,
        { identities: 1, members: 1, tokens: 1 },
      ]);
    },
  );
});

describe("a company sign-in whose waiting row is damaged or cannot be finished", () => {
  it("reads a damaged waiting row as no company sign-in, so an enforced domain still refuses and nothing is bound", async () => {
    const co = await company(fx);
    const email = `mfa-damaged-${currentNumber()}@${co.domain}`;
    const enrolled = await fx.enrolled(email);
    await enforce(co.org);
    const grant = { sub: `sub-damaged-${currentNumber()}`, email };
    const { jar } = await attempt(fx, sim, email, { grant });
    await fx.admin((client) =>
      client.query("UPDATE auth.verification SET value = 'not json' WHERE value LIKE $1", [
        `%"sub":"${grant.sub}"%`,
      ]),
    );
    const done = await verify(jar, enrolled.secret);
    expect([done.status, Boolean(sessionCookieOf(done)), await stateOf(email, co.org)]).toEqual([
      403,
      false,
      { identities: 0, members: 0, tokens: 0 },
    ]);
  });

  it("drops the waiting row when finishing the sign-in fails", async () => {
    const co = await company(fx);
    const email = `mfa-failed-${currentNumber()}@${co.domain}`;
    const enrolled = await fx.enrolled(email);
    await enforce(co.org);
    const grant = { sub: `sub-failed-${currentNumber()}`, email };
    const { jar } = await attempt(fx, sim, email, { grant });
    await fx.admin((client) =>
      client.query("DELETE FROM app.sso_providers WHERE organization_id = $1", [co.org]),
    );
    const done = await verify(jar, enrolled.secret);
    const left = await fx.admin(
      async (client) =>
        (
          await client.query("SELECT count(*)::int AS n FROM auth.verification WHERE value LIKE $1", [
            `%"sub":"${grant.sub}"%`,
          ])
        ).rows[0].n as number,
    );
    expect([done.status, left]).toEqual([403, 0]);
  });
});

describe("a company sign-in whose code is wrong", () => {
  it("binds nothing and applies no role while the code is wrong", async () => {
    const co = await company(fx);
    const email = `mfa-wrong-${currentNumber()}@${co.domain}`;
    await fx.enrolled(email);
    const grant = { sub: `sub-${currentNumber()}`, email };
    const { jar } = await attempt(fx, sim, email, { grant });
    const wrong = await fx.request("/api/auth/two-factor/verify-totp", {
      body: { code: "000000" },
      headers: jar.header,
    });
    expect([wrong.status, await stateOf(email, co.org)]).toEqual([
      401,
      { identities: 0, members: 0, tokens: 0 },
    ]);
  });
});
