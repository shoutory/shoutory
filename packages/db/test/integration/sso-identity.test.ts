import { describe, expect, it } from "vitest";
import { approvalDb } from "../support/approval-db.js";
import { plantUser } from "../support/custom-roles-seed.js";
import {
  plantDomain,
  plantProvider,
  plantSsoScene,
  type SsoScene,
  saveProvider,
} from "../support/sso-seed.js";

const t = approvalDb();
const ISSUER = "https://idp.example.test";

const DECIDE = "SELECT outcome, user_id FROM app.sso_identity_decide($1, $2, $3, 'req-decide', NULL)";
const BIND = "SELECT app.sso_identity_bind($1, $2, $3)";
const decide = (provider: string, sub: string, email: string) =>
  t.exec(null, DECIDE, [provider, sub, email], "auth");

interface World {
  s: SsoScene;
  provider: string;
  otherProvider: string;
}

// Organization one has a provider and a verified domain; organization two has a provider on the same issuer.
async function world(): Promise<World> {
  return t.admin(async (client) => {
    const s = await plantSsoScene(client);
    const provider = await plantProvider(client, s.org, { issuer: ISSUER });
    const otherProvider = await plantProvider(client, s.otherOrg, { issuer: ISSUER });
    await plantDomain(client, s.org, s.domain, { verified: true });
    return { s, provider, otherProvider };
  });
}

const mailOn = (w: World, local: string) => `${local}@${w.s.domain}`;
const plantAccount = async (_w: World, email: string) =>
  t.admin(async (client) => {
    const user = await plantUser(client, "sso-existing");
    await client.query('UPDATE auth."user" SET email = $2 WHERE id = $1', [user.id, email]);
    return user.id;
  });

describe("who an identity provider's answer is", () => {
  it("an identity that is already bound wins, even when the email changed at the provider", async () => {
    const w = await world();
    const userId = await plantAccount(w, mailOn(w, "bound"));
    await t.admin((c) =>
      c.query(
        "INSERT INTO app.sso_identity (issuer, sub, user_id, organization_id) VALUES ($1, 'sub-1', $2, $3)",
        [ISSUER, userId, w.s.org],
      ),
    );
    const answer = await decide(w.provider, "sub-1", mailOn(w, "renamed"));
    expect(answer.rows).toEqual([{ outcome: "existing", user_id: userId }]);
  });

  it("another subject with the email of a bound account is not that account", async () => {
    const w = await world();
    const userId = await plantAccount(w, mailOn(w, "bound"));
    await t.admin((c) =>
      c.query(
        "INSERT INTO app.sso_identity (issuer, sub, user_id, organization_id) VALUES ($1, 'sub-bound-2', $2, $3)",
        [ISSUER, userId, w.s.org],
      ),
    );
    const answer = await decide(w.provider, "sub-other", mailOn(w, "bound"));
    expect(answer.rows[0]?.outcome).toBe("refused");
  });
});

describe("linking to an account that already exists", () => {
  it("links when the provider vouches for the email, the organization verified the domain and the account is plain", async () => {
    const w = await world();
    const userId = await plantAccount(w, mailOn(w, "plain"));
    const answer = await decide(w.provider, "sub-2", mailOn(w, "plain"));
    expect(answer.rows).toEqual([{ outcome: "link", user_id: userId }]);
  });

  it.each([
    ["the domain is not verified by this organization", async () => ({ email: "a@unverified.example.test" })],
    [
      "the domain belongs to the other organization",
      async (w: World) => {
        await t.admin((c) => plantDomain(c, w.s.otherOrg, w.s.otherDomain, { verified: true }));
        return { email: `a@${w.s.otherDomain}` };
      },
    ],
    ["the address is on a domain nobody has verified", async () => ({ email: "a@freemail.example.test" })],
  ])("refuses an existing account when %s", async (_title, prepare) => {
    const w = await world();
    const { email } = await prepare(w);
    await t.admin(async (c) => {
      const user = await plantUser(c, "sso-victim");
      await c.query('UPDATE auth."user" SET email = $2 WHERE id = $1', [user.id, email]);
    });
    const answer = await decide(w.provider, "sub-3", email);
    expect(answer.rows[0]?.outcome).toBe("refused");
  });
});

describe("linking to an account that is not a plain one", () => {
  it("refuses an account that owns an organization", async () => {
    const w = await world();
    await t.admin(async (c) => {
      await c.query('UPDATE auth."user" SET email = $2 WHERE id = $1', [w.s.owner, mailOn(w, "owner")]);
    });
    const answer = await decide(w.provider, "sub-4", mailOn(w, "owner"));
    expect(answer.rows[0]?.outcome).toBe("refused");
  });

  it("refuses an account that already holds an identity under another issuer", async () => {
    const w = await world();
    const userId = await plantAccount(w, mailOn(w, "twice"));
    await t.admin((c) =>
      c.query(
        "INSERT INTO app.sso_identity (issuer, sub, user_id, organization_id) VALUES ('https://elsewhere.example.test', 'x', $1, $2)",
        [userId, w.s.otherOrg],
      ),
    );
    const answer = await decide(w.provider, "sub-5", mailOn(w, "twice"));
    expect(answer.rows[0]?.outcome).toBe("refused");
  });
});

const TAKEOVER = "SELECT outcome, user_id FROM app.sso_identity_decide($1, $2, $3, 'req-take-over', $4)";
const takeOver = (provider: string, sub: string, email: string) =>
  t.exec(null, TAKEOVER, [provider, sub, email, Buffer.alloc(32, 1)], "auth");
// Whoever signed up with the address holds a password, a second factor, a session, another sign-in and a seat.
const plantUnconfirmed = async (w: World, local: string) => {
  const email = mailOn(w, local);
  const id = await plantAccount(w, email);
  await t.admin(async (c) => {
    await c.query('UPDATE auth."user" SET email_verified = false, two_factor_enabled = true WHERE id = $1', [
      id,
    ]);
    await c.query(
      `INSERT INTO auth.account (account_id, provider_id, user_id, password)
         VALUES ($1::uuid::text, 'credential', $1::uuid, 'planted-hash'),
          ('linked-' || $1::uuid::text, 'google', $1::uuid, NULL)`,
      [id],
    );
    await c.query(
      "INSERT INTO auth.two_factor (secret, backup_codes, user_id) VALUES ('planted-factor', 'planted-codes', $1)",
      [id],
    );
    await c.query(
      "INSERT INTO auth.session (expires_at, token, user_id) VALUES (now() + interval '1 day', $2, $1)",
      [id, `take-over-${local}`],
    );
    await c.query(
      "INSERT INTO app.organization_members (organization_id, user_id, org_role) VALUES ($1, $2, 'member')",
      [w.s.otherOrg, id],
    );
  });
  return { id, email };
};
const heldBy = async (id: string) =>
  (
    await t.rows(
      `SELECT u.email_verified AS confirmed, u.two_factor_enabled AS factor,
         (SELECT count(*) FROM auth.account AS a WHERE a.user_id = u.id)::int AS accounts,
         (SELECT count(*) FROM auth.two_factor AS f WHERE f.user_id = u.id)::int AS factors,
         (SELECT count(*) FROM auth.session AS s WHERE s.user_id = u.id)::int AS sessions,
         (SELECT count(*) FROM app.organization_members AS m WHERE m.user_id = u.id)::int AS memberships
       FROM auth."user" AS u WHERE u.id = $1`,
      [id],
    )
  )[0];
const AS_PLANTED = { confirmed: false, factor: true, accounts: 2, factors: 1, sessions: 1 };

describe("an account nobody confirmed, on a verified domain", () => {
  it("is taken over: password, factor, sessions and other sign-ins end, the memberships stay", async () => {
    const w = await world();
    const { id, email } = await plantUnconfirmed(w, "unconfirmed");
    expect((await takeOver(w.provider, "sub-take-1", email)).rows).toEqual([
      { outcome: "link", user_id: id },
    ]);
    expect(await heldBy(id)).toEqual({
      confirmed: true,
      factor: false,
      accounts: 0,
      factors: 0,
      sessions: 0,
      memberships: 1,
    });
  });

  it.each([
    [
      "owns an organization",
      (w: World, id: string) =>
        t.admin((c) =>
          c.query(
            "UPDATE app.organization_members SET org_role = 'owner' WHERE organization_id = $1 AND user_id = $2",
            [w.s.otherOrg, id],
          ),
        ),
    ],
    [
      "already holds an identity",
      (w: World, id: string) =>
        t.admin((c) =>
          c.query(
            "INSERT INTO app.sso_identity (issuer, sub, user_id, organization_id) VALUES ('https://elsewhere.example.test', $2, $1, $3)",
            [id, `held-${id}`, w.s.otherOrg],
          ),
        ),
    ],
  ])("is refused and left alone when it %s", async (_what, prepare) => {
    const w = await world();
    const { id, email } = await plantUnconfirmed(w, `held-${_what.length}`);
    await prepare(w, id);
    expect((await takeOver(w.provider, "sub-take-2", email)).rows[0]?.outcome).toBe("refused");
    expect(await heldBy(id)).toEqual({ ...AS_PLANTED, memberships: 1 });
  });
});

describe("a person with no account", () => {
  it("is created on a verified domain even when sign-up is closed", async () => {
    const w = await world();
    await t.admin((c) =>
      c.query(
        `INSERT INTO app.instance_admins (user_id, granted_by) VALUES ($1, NULL)
           ON CONFLICT DO NOTHING`,
        [w.s.owner],
      ),
    );
    const open = await t.exec(
      null,
      "SELECT app.signup_gate($1) AS open",
      ["someone@elsewhere.example.test"],
      "auth",
    );
    const answer = await decide(w.provider, "sub-6", mailOn(w, "new"));
    expect(open.rows[0]?.open).toBe(false);
    expect(answer.rows[0]?.outcome).toBe("create");
  });

  it("is refused on a domain the organization has not verified", async () => {
    const w = await world();
    const answer = await decide(w.provider, "sub-7", "new@unverified.example.test");
    expect(answer.rows[0]?.outcome).toBe("refused");
  });

  it("never becomes the instance owner through the definers", async () => {
    const w = await world();
    const user = await plantAccount(w, mailOn(w, "first"));
    const before = await t.rows("SELECT count(*)::int AS n FROM app.instance_admins");
    const bound = await t.exec(null, BIND, [w.provider, user, "sub-8"], "auth");
    const after = await t.rows("SELECT count(*)::int AS n FROM app.instance_admins");
    expect([bound.error, after]).toEqual([undefined, before]);
  });
});

describe("binding an identity", () => {
  it("the first organization to bind keeps the identity; another organization on the issuer is refused alike", async () => {
    const w = await world();
    const user = await plantAccount(w, mailOn(w, "bind"));
    const first = await t.exec(null, BIND, [w.provider, user, "sub-9"], "auth");
    const second = await t.exec(null, BIND, [w.otherProvider, user, "sub-9"], "auth");
    expect(first.error).toBeUndefined();
    expect([second.error?.code, second.error?.message]).toEqual(["SH409", "sso_identity_bind: refused"]);
  });

  it("an account holds one identity in an organization", async () => {
    const w = await world();
    const user = await plantAccount(w, mailOn(w, "single"));
    await t.exec(null, BIND, [w.provider, user, "sub-10"], "auth");
    const again = await t.exec(null, BIND, [w.provider, user, "sub-11"], "auth");
    expect(again.error?.code).toBe("SH409");
  });
});

describe("the issuer is fixed once someone has signed in", () => {
  it("changes while no identity exists, and afterwards refuses a change but accepts the same issuer", async () => {
    const w = await world();
    const before = await saveProvider(t, w.s.owner, w.s.org, { issuer: "https://moved-idp.example.test" });
    const user = await plantAccount(w, mailOn(w, "fixed"));
    await t.exec(null, BIND, [w.provider, user, "sub-12"], "auth");
    const after = await saveProvider(t, w.s.owner, w.s.org, { issuer: "https://moved-again.example.test" });
    const kept = await saveProvider(t, w.s.owner, w.s.org, { issuer: "https://moved-idp.example.test" });
    expect(before.error).toBeUndefined();
    expect([after.error?.code, after.error?.message]).toEqual(["SH409", "sso_provider_save: issuer_locked"]);
    expect(kept.error).toBeUndefined();
  });
});
