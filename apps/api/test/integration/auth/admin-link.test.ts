import { randomBytes, randomUUID } from "node:crypto";
import { createRoleLogin, type RoleLogin } from "@shoutory/db/testing";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { run } from "../../../src/cli/main.js";
import { type HeadStore, headStore } from "../../support/audit-seed.js";
import { OidcSim, SIM_CLIENT_SECRET } from "../../support/oidc-sim.js";
import { seedOrganization, seedWorkspace } from "../../support/tenancy.js";
import {
  type Fixture,
  Jar,
  ORIGIN,
  PASSWORD,
  PEPPER,
  SECRET,
  startFixture,
  env as testEnv,
} from "./harness.js";
import { configure, login, OWNER_EMAIL, ownerSession, usersWith } from "./social-fake.js";
import { attempt, company } from "./sso-support.js";

const NEW_PASSWORD = "another-password-5678";
const sim = await new OidcSim().ready();
const logins: Partial<Record<"app" | "worker" | "auth", RoleLogin>> = {};
beforeAll(async () => {
  for (const role of ["app", "worker", "auth"] as const) logins[role] = await createRoleLogin(testEnv, role);
});
afterAll(async () => {
  await Promise.all(Object.values(logins).map((one) => one.drop()));
});

let counter = 0;
const unique = (tag: string) => `admin-${tag}-${++counter}@example.test`;

// The environment a command run inside the app container would have, on the fixture's database and keys.
function cliEnv(fx: Fixture): NodeJS.ProcessEnv {
  const roles = ["owner", "app", "worker", "auth", "readonly"] as const;
  const url = (role: (typeof roles)[number]) =>
    role === "owner" || role === "readonly"
      ? `postgres://shoutory_${role}:${role}-test-secret-1@localhost:5432/${fx.db.name}`
      : (logins[role] as RoleLogin).url(fx.db.name);
  return {
    TZ: "UTC",
    SHOUTORY_ACTIVE_KEY_ID: "k1",
    SHOUTORY_KEK_K1: Buffer.alloc(32, 1).toString("base64"),
    SHOUTORY_HMAC_PEPPER: PEPPER,
    SHOUTORY_SESSION_SECRET: SECRET,
    SHOUTORY_PUBLIC_ORIGIN: ORIGIN,
    ...Object.fromEntries(
      roles.flatMap((role) => [
        [`SHOUTORY_DATABASE_PASSWORD_${role.toUpperCase()}`, `${role}-test-secret-1`],
        [`SHOUTORY_DATABASE_URL_${role.toUpperCase()}`, url(role)],
      ]),
    ),
  };
}

async function command(fx: Fixture, email?: string) {
  const out: string[] = [];
  const err: string[] = [];
  const argv = ["admin", "link", ...(email === undefined ? [] : ["--email", email])];
  const io = {
    stdout: (line: string) => void out.push(line),
    stderr: (line: string) => void err.push(line),
  };
  const code = await run(argv, cliEnv(fx), io);
  return { code, out: out.join("\n"), err: err.join("\n") };
}

async function linkToken(fx: Fixture, email?: string): Promise<string> {
  const answer = await command(fx, email);
  expect([answer.code, answer.err]).toEqual([0, ""]);
  const token = new RegExp(`${ORIGIN}/auth/admin#([\\w.~-]+)`).exec(answer.out)?.[1];
  expect(token, "the command prints the link").toBeDefined();
  return token as string;
}

const redeem = (fx: Fixture, body: object, cookie?: string) =>
  fx.request("/api/auth/admin-link", { body, ...(cookie ? { headers: { cookie } } : {}) });
const person = (token: string, email: string, password = PASSWORD) => ({
  token,
  name: "Test",
  email,
  password,
});
const codeOf = async (answer: Response) =>
  ((await answer.json()) as { error?: { code: string } }).error?.code;
const signIn = (fx: Fixture, email: string, password = PASSWORD, cookie?: string) =>
  fx.request("/api/auth/sign-in/email", {
    body: { email, password },
    ...(cookie ? { headers: { cookie } } : {}),
  });

const admins = (fx: Fixture) =>
  fx.admin(async (client) =>
    (
      await client.query(
        `SELECT u.email FROM app.instance_admins a JOIN auth."user" u ON u.id = a.user_id ORDER BY u.email`,
      )
    ).rows.map((row) => row.email as string),
  );
const plantUser = (fx: Fixture, email: string) =>
  fx.admin(async (client) => {
    const made = await client.query(
      `INSERT INTO auth."user" (name, email, email_verified) VALUES ('Planted', $1, true) RETURNING id`,
      [email],
    );
    return made.rows[0].id as string;
  });
const makeAdmin = (fx: Fixture, email: string) =>
  fx.admin((client) =>
    client.query(
      `INSERT INTO app.instance_admins (user_id, granted_by)
         SELECT id, (SELECT user_id FROM app.instance_admins LIMIT 1) FROM auth."user" WHERE email = $1`,
      [email],
    ),
  );
const dropAdmins = (fx: Fixture) => fx.admin((client) => client.query("DELETE FROM app.instance_admins"));

// Google is saved by an admin through the admin route; the instance is left with no admin again.
async function withGoogle(fx: Fixture): Promise<void> {
  const placeholder = unique("placeholder");
  await plantUser(fx, placeholder);
  await makeAdmin(fx, placeholder);
  await ownerSession(fx);
  await dropAdmins(fx);
  await makeAdmin(fx, OWNER_EMAIL);
  expect((await configure(fx, "google")).status).toBe(200);
  await dropAdmins(fx);
}

async function invite(fx: Fixture, email: string): Promise<void> {
  const inviter = await plantUser(fx, unique("inviter"));
  const workspace = await seedWorkspace(fx, await seedOrganization(fx, inviter));
  await fx.admin((client) =>
    client.query(
      `INSERT INTO app.invitations (workspace_id, email, role_id, token_hash, expires_at, invited_by)
         SELECT $1, $2, id, $3, now() + interval '1 day', $4 FROM app.roles LIMIT 1`,
      [workspace, email, randomBytes(32), inviter],
    ),
  );
}

// Makes one kind of write fail, as a lost connection or a full disk would, until the answered function is called.
async function failing(fx: Fixture, event: string, table: string): Promise<() => Promise<unknown>> {
  await fx.admin((client) =>
    client.query(
      `CREATE FUNCTION public.planted_failure() RETURNS trigger LANGUAGE plpgsql
         AS $$ BEGIN RAISE EXCEPTION 'planted failure'; END $$;
       CREATE TRIGGER planted_failure BEFORE ${event} ON ${table}
         FOR EACH ROW EXECUTE FUNCTION public.planted_failure()`,
    ),
  );
  return () => fx.admin((client) => client.query("DROP FUNCTION public.planted_failure() CASCADE"));
}

const expireLinks = (fx: Fixture) =>
  fx.admin((client) => client.query("UPDATE app.admin_links SET expires_at = now() - interval '1 second'"));

describe("an instance with no admin", () => {
  let fx: Fixture;
  beforeAll(async () => {
    fx = await startFixture({ admin: false, ssoFetch: sim.fetch, secrets: [SIM_CLIENT_SECRET] });
  });
  afterAll(() => fx.close());
  beforeEach(() => fx.social.install());
  afterEach(() => fx.social.restore());

  it("with no admin, no sign-up makes an admin and only company sign-in makes an account", async () => {
    await withGoogle(fx);
    const signup = await fx.request("/api/v1/instance/signup", { method: "GET" });
    expect(await signup.json()).toMatchObject({ data: { admin: false } });
    const [plain, invited, social] = [unique("plain"), unique("invited"), unique("google")];
    await invite(fx, invited);
    for (const email of [plain, invited]) {
      await fx.request("/api/auth/sign-up/email", { body: { name: "Test", email, password: PASSWORD } });
    }
    fx.social.google.set("code-none", { sub: "sub-none", email: social, email_verified: true });
    await login(fx, "google", "code-none");
    expect(await Promise.all([plain, invited, social].map((email) => usersWith(fx, email)))).toEqual([
      0, 0, 0,
    ]);
    await fx.admin((client) =>
      client.query("DELETE FROM app.instance_settings WHERE key = 'signup_enabled'"),
    );
    const { domain } = await company(fx);
    const member = `admin-sso-${randomUUID().slice(0, 8)}@${domain}`;
    await attempt(fx, sim, member, { grant: { sub: "sub-sso", email: member } });
    expect(await usersWith(fx, member)).toBe(1);
    expect(await admins(fx)).toEqual([]);
  });
});

type BadLink = (fx: Fixture) => Promise<string>;
const BAD_LINKS: readonly (readonly [string, BadLink])[] = [
  [
    "a used",
    async (fx) => {
      const token = await linkToken(fx);
      expect((await redeem(fx, person(token, unique("first")))).status).toBe(200);
      return token;
    },
  ],
  [
    "an expired",
    async (fx) => {
      const token = await linkToken(fx);
      await expireLinks(fx);
      return token;
    },
  ],
  [
    "a wrong",
    async (fx) => {
      await linkToken(fx);
      return "no-such-token-1";
    },
  ],
  [
    "an older",
    async (fx) => {
      const older = await linkToken(fx);
      await linkToken(fx);
      return older;
    },
  ],
];

// A new instance for every test: each one starts with no admin.
function freshFixture(): () => Fixture {
  let fx: Fixture;
  beforeEach(async () => {
    fx = await startFixture({ admin: false });
  });
  afterEach(() => fx.close());
  return () => fx;
}

describe("a link that gives nothing, or one admin", () => {
  const current = freshFixture();
  let fx: Fixture;
  beforeEach(() => {
    fx = current();
  });

  it.each(BAD_LINKS)("%s link gives nothing and makes no account", async (_name, arrange) => {
    const token = await arrange(fx);
    const before = await admins(fx);
    const email = unique("late");
    const answer = await redeem(fx, person(token, email));
    expect(await codeOf(answer)).toBe("link_unusable");
    expect([await usersWith(fx, email), await admins(fx)]).toEqual([0, before]);
  });

  it("two uses at once make one admin and one account", async () => {
    const token = await linkToken(fx);
    const emails = [unique("race"), unique("race")] as const;
    const answers = await Promise.all(emails.map((email) => redeem(fx, person(token, email))));
    expect(answers.map((answer) => answer.status === 200).sort()).toEqual([false, true]);
    expect((await usersWith(fx, emails[0])) + (await usersWith(fx, emails[1]))).toBe(1);
    expect(await admins(fx)).toHaveLength(1);
  });

  it("an address with an account is refused and the link works afterwards", async () => {
    const taken = unique("taken");
    await plantUser(fx, taken);
    const token = await linkToken(fx);
    const refused = await redeem(fx, person(token, taken));
    expect([refused.status >= 400, await admins(fx)]).toEqual([true, []]);
    const email = unique("after");
    expect((await redeem(fx, person(token, email))).status).toBe(200);
    expect(await admins(fx)).toEqual([email]);
  });
});

describe("using an admin link", () => {
  const current = freshFixture();
  let fx: Fixture;
  beforeEach(() => {
    fx = current();
  });

  it("a claim holds the link until its time has passed", async () => {
    const token = await linkToken(fx);
    const claimedUntil = (offset: string) =>
      fx.admin((client) =>
        client.query("UPDATE app.admin_links SET claimed_until = now() + $1::interval", [offset]),
      );
    await claimedUntil("1 minute");
    expect(await codeOf(await redeem(fx, person(token, unique("held"))))).toBe("link_unusable");
    await claimedUntil("-1 second");
    expect((await redeem(fx, person(token, unique("freed")))).status).toBe(200);
  });

  it("a password the account cannot take leaves the link usable", async () => {
    const token = await linkToken(fx);
    const email = unique("weak");
    fx.hibp.breached.add(NEW_PASSWORD);
    const refused = await redeem(fx, person(token, email, NEW_PASSWORD));
    expect([refused.status >= 400, await usersWith(fx, email)]).toEqual([true, 0]);
    expect((await redeem(fx, person(token, email))).status).toBe(200);
    expect((await signIn(fx, email)).status).toBe(200);
  });

  it("signed in, the button makes this account an admin, also when there is one already", async () => {
    const first = unique("first");
    expect((await redeem(fx, person(await linkToken(fx), first))).status).toBe(200);
    const email = unique("member");
    const cookie = await fx.signedIn(email);
    const token = await linkToken(fx);
    expect((await redeem(fx, { token }, cookie)).status).toBe(200);
    expect(await admins(fx)).toEqual([first, email].sort());
  });

  it("the link is audited and never logged", async () => {
    const audited = () =>
      fx.admin(
        async (client) =>
          (await client.query("SELECT * FROM app.audit_logs WHERE action LIKE '%admin%'")).rows,
      );
    const before = (await audited()).length;
    const token = await linkToken(fx);
    expect((await audited()).length).toBe(before + 1);
    expect((await redeem(fx, person(token, unique("audit")))).status).toBe(200);
    const rows = await audited();
    expect(rows.length).toBe(before + 2);
    expect(JSON.stringify(rows)).not.toContain(token);
    expect(fx.logged.join("\n")).not.toContain(token);
  });
});

describe("a use that fails", () => {
  const current = freshFixture();
  let fx: Fixture;
  beforeEach(() => {
    fx = current();
  });

  it("a spend that fails leaves no account, and the link usable", async () => {
    const token = await linkToken(fx);
    const email = unique("broken");
    const restore = await failing(fx, "INSERT", "app.instance_admins");
    const answer = await redeem(fx, person(token, email));
    await restore();
    expect([answer.status, await usersWith(fx, email)]).toEqual([500, 0]);
    expect((await redeem(fx, person(token, email))).status).toBe(200);
  });

  it("an address on a domain with company sign-in makes no account, and the link stays usable", async () => {
    const token = await linkToken(fx);
    const { domain } = await company(fx, { enforced: true });
    const held = `admin-held-${++counter}@${domain}`;
    const answer = await redeem(fx, person(token, held));
    expect([await codeOf(answer), await usersWith(fx, held)]).toEqual(["sso_required", 0]);
    expect((await redeem(fx, person(token, unique("own")))).status).toBe(200);
  });
});

async function pendingChange(fx: Fixture, cookie: string): Promise<string> {
  const next = unique("next");
  const asked = await fx.request("/api/auth/email-change", { body: { newEmail: next }, headers: { cookie } });
  expect(asked.status).toBe(200);
  const [mail] = await fx.mails(next);
  return new URL(mail?.link ?? ORIGIN).hash.replace(/^#token=/, "");
}

const REFUSED_ADDRESSES: readonly (readonly [string, (fx: Fixture) => Promise<string>])[] = [
  ["an unknown address", async () => unique("unknown")],
  [
    "a suspended account",
    async (fx) => {
      const email = unique("suspended");
      await plantUser(fx, email);
      await fx.admin((client) =>
        client.query('UPDATE auth."user" SET suspended_at = now() WHERE email = $1', [email]),
      );
      return email;
    },
  ],
  [
    "an address whose domain signs in through its company",
    async (fx) => {
      const email = `lost-${++counter}@enforced-admin.example.test`;
      await plantUser(fx, email);
      const { org } = await company(fx);
      await fx.admin((client) =>
        client.query(
          "UPDATE app.organization_sso_domains SET domain = $2, enforced = true WHERE organization_id = $1",
          [org, email.split("@")[1]],
        ),
      );
      return email;
    },
  ],
];

function sharedFixture(): () => Fixture {
  let fx: Fixture;
  beforeAll(async () => {
    fx = await startFixture();
  });
  afterAll(() => fx.close());
  return () => fx;
}

describe("an --email link for an address that may not have one", () => {
  const current = sharedFixture();

  it.each(REFUSED_ADDRESSES)("an --email link is refused for %s", async (_name, arrange) => {
    const answer = await command(current(), await arrange(current()));
    expect([answer.code, answer.out]).toEqual([1, ""]);
    expect(answer.err).not.toBe("");
  });
});

// A confirmed account keeps its second factor; one nobody confirmed is taken over, and its factor ends with it.
const RECOVERED: [string, boolean, object][] = [
  ["a confirmed account, keeping its second factor", true, { twoFactorRedirect: true }],
  ["one nobody confirmed, without the factor its maker set", false, { user: {} }],
];

/** Whether the address is confirmed, and how many changes of it still wait. */
const confirmedAndPending = (fx: Fixture, email: string, change: string) =>
  fx.admin(async (client) => {
    const user = await client.query('SELECT email_verified FROM auth."user" WHERE email = $1', [email]);
    const waiting = await client.query(
      "SELECT 1 FROM auth.verification WHERE identifier = 'email-change:' || $1",
      [change.split(".")[0]],
    );
    return [user.rows[0].email_verified, waiting.rowCount];
  });

describe("a link for an address with a lost password", () => {
  const current = sharedFixture();
  let fx: Fixture;
  beforeAll(() => {
    fx = current();
  });

  it.each(RECOVERED)(
    "an --email link recovers %s, without opening a session",
    async (_n, confirmed, answered) => {
      const { email, jar } = await fx.enrolled(unique("lost"));
      const before = await signIn(fx, email);
      expect(before.status).toBe(200);
      const change = await pendingChange(fx, jar.header.cookie ?? "");
      await fx.admin((client) =>
        client.query('UPDATE auth."user" SET email_verified = $2 WHERE email = $1', [email, confirmed]),
      );
      const token = await linkToken(fx, email);
      const used = await redeem(fx, { token, password: NEW_PASSWORD });
      expect(used.status).toBe(200);
      expect(used.headers.getSetCookie().join()).not.toMatch(/__Host-shoutory_session=[^;]/);
      expect(await fx.sessionCount(email)).toBe(0);
      expect(await admins(fx)).toContain(email);
      expect(await confirmedAndPending(fx, email, change)).toEqual([true, 0]);
      const after = await signIn(fx, email, NEW_PASSWORD);
      expect(await after.json()).toMatchObject(answered);
    },
  );

  it("an --email link gives an account with only a social sign-in its first password", async () => {
    const email = unique("social-only");
    await plantUser(fx, email);
    const token = await linkToken(fx, email);
    expect((await redeem(fx, { token, password: NEW_PASSWORD })).status).toBe(200);
    expect((await signIn(fx, email, NEW_PASSWORD)).status).toBe(200);
  });

  it("an --email link makes an older known-browser cookie unknown", async () => {
    const email = unique("known");
    await fx.signedIn(email);
    const known = new Jar().add(await signIn(fx, email)).header.cookie ?? "";
    expect(known).toContain("__Host-shoutory_known=");
    const token = await linkToken(fx, email);
    expect((await redeem(fx, { token, password: NEW_PASSWORD })).status).toBe(200);
    for (let i = 0; i < 100; i++) await signIn(fx, email, "wrong-password-0000");
    expect((await signIn(fx, email, NEW_PASSWORD, known)).status).toBe(401);
  }, 60_000);
});

const heldBy = (fx: Fixture, email: string) =>
  fx.admin(
    async (client) =>
      (
        await client.query(
          `SELECT a.password FROM auth.account a JOIN auth."user" u ON u.id = a.user_id
            WHERE u.email = $1 AND a.provider_id = 'credential'`,
          [email],
        )
      ).rows[0].password as string,
  );

const MEANWHILE: readonly (readonly [string, (fx: Fixture, email: string) => Promise<unknown>])[] = [
  ["a newer link was printed", (fx, email) => linkToken(fx, email)],
  [
    "the account was suspended",
    (fx, email) =>
      fx.admin((client) =>
        client.query('UPDATE auth."user" SET suspended_at = now() WHERE email = $1', [email]),
      ),
  ],
];

describe("a recovery link that may no longer change its account", () => {
  const current = sharedFixture();
  let fx: Fixture;
  beforeAll(() => {
    fx = current();
  });

  it.each(MEANWHILE)("an --email link changes nothing when %s during the use", async (_name, meanwhile) => {
    const email = unique("meanwhile");
    await fx.signedIn(email);
    const before = [await heldBy(fx, email), await fx.sessionCount(email)];
    const token = await linkToken(fx, email);
    fx.hibp.during = () => meanwhile(fx, email);
    const used = await redeem(fx, { token, password: NEW_PASSWORD });
    expect(await codeOf(used)).toBe("link_unusable");
    expect([await heldBy(fx, email), await fx.sessionCount(email)]).toEqual(before);
    expect(await admins(fx)).not.toContain(email);
  });

  it("an --email link changes nothing once the domain signs in through its company", async () => {
    const domain = `late-${++counter}.example.test`;
    const email = `person@${domain}`;
    await fx.signedIn(email);
    const before = await heldBy(fx, email);
    const token = await linkToken(fx, email);
    const { org } = await company(fx);
    await fx.admin((client) =>
      client.query(
        "UPDATE app.organization_sso_domains SET domain = $2, enforced = true WHERE organization_id = $1",
        [org, domain],
      ),
    );
    expect(await codeOf(await redeem(fx, { token, password: NEW_PASSWORD }))).toBe("link_unusable");
    expect(await heldBy(fx, email)).toBe(before);
    expect(await admins(fx)).not.toContain(email);
  });
});

describe("a recovery whose password write fails", () => {
  const current = sharedFixture();

  it("an --email link whose password write fails leaves the account as it was", async () => {
    const fx = current();
    const email = unique("unwritten");
    await fx.signedIn(email);
    await fx.admin((client) =>
      client.query('UPDATE auth."user" SET email_verified = false WHERE email = $1', [email]),
    );
    const state = async () => [
      await heldBy(fx, email),
      await fx.sessionCount(email),
      (await admins(fx)).includes(email),
      await fx.admin(
        async (client) =>
          (await client.query('SELECT email_verified FROM auth."user" WHERE email = $1', [email])).rows[0],
      ),
    ];
    const before = await state();
    const token = await linkToken(fx, email);
    const restore = await failing(fx, "UPDATE OF password", "auth.account");
    const used = await redeem(fx, { token, password: NEW_PASSWORD });
    await restore();
    expect([used.status, await state()]).toEqual([500, before]);
    expect((await redeem(fx, { token, password: NEW_PASSWORD })).status).toBe(200);
  });
});

// A new instance with no admin for every test; the erasure route exists only in an app with a storage driver.
function erasingFixture(): () => Fixture {
  let fx: Fixture;
  let store: HeadStore;
  beforeAll(async () => {
    store = await headStore();
  });
  afterAll(() => store.drop());
  beforeEach(async () => {
    fx = await startFixture({ admin: false, storage: store.storage });
  });
  afterEach(() => fx.close());
  return () => fx;
}

// A suspended placeholder keeps sign-up open for these members and is no admin who counts.
async function twoAccounts(fx: Fixture): Promise<{ email: string; cookie: string }[]> {
  const placeholder = unique("placeholder");
  await plantUser(fx, placeholder);
  await makeAdmin(fx, placeholder);
  const made = [];
  for (const tag of ["one", "two"]) {
    const email = unique(tag);
    made.push({ email, cookie: await fx.signedIn(email) });
  }
  await fx.admin((client) =>
    client.query('UPDATE auth."user" SET suspended_at = now() WHERE email = $1', [placeholder]),
  );
  return made;
}

const erase = (fx: Fixture, cookie: string) =>
  fx.request("/api/v1/me/erasure", {
    body: { confirm: true },
    headers: { cookie, "Idempotency-Key": `test-${randomUUID()}` },
  });

describe("an admin whose erasure is queued", () => {
  const current = erasingFixture();

  it("suspends nobody and takes no link once their own erasure is queued", async () => {
    const fx = current();
    const [one, two] = await twoAccounts(fx);
    for (const each of [one, two]) await makeAdmin(fx, each?.email ?? "");
    expect((await erase(fx, one?.cookie ?? "")).status).toBe(201);
    const [other] = await fx.admin(
      async (client) =>
        (await client.query('SELECT id FROM auth."user" WHERE email = $1', [two?.email])).rows,
    );
    const suspension = await fx.request(`/api/v1/admin/users/${other.id}/suspension`, {
      body: { suspended: true },
      headers: { cookie: one?.cookie ?? "", "Idempotency-Key": `test-${randomUUID()}` },
    });
    const token = await linkToken(fx, one?.email ?? "");
    const recovery = await redeem(fx, { token, password: NEW_PASSWORD });
    const suspended = await fx.admin(
      async (client) =>
        (
          await client.query('SELECT 1 FROM auth."user" WHERE id = $1 AND suspended_at IS NOT NULL', [
            other.id,
          ])
        ).rowCount,
    );
    // The admin routes answer a refusal as a route that does not exist.
    expect([suspension.status, suspended, await codeOf(recovery)]).toEqual([404, 0, "link_unusable"]);
  });
});

describe("the last admin", () => {
  const current = erasingFixture();
  let fx: Fixture;
  beforeEach(() => {
    fx = current();
  });

  const refusedAsLast = async (answer: Response) => {
    expect(answer.status).toBe(409);
    expect(await answer.text()).toContain("last_admin");
  };

  it("cannot erase their account while the other admin is suspended", async () => {
    const [one] = await twoAccounts(fx);
    await makeAdmin(fx, one?.email ?? "");
    await refusedAsLast(await erase(fx, one?.cookie ?? ""));
  });

  it("cannot erase their account once the other admin has asked to be erased", async () => {
    const [one, two] = await twoAccounts(fx);
    await makeAdmin(fx, one?.email ?? "");
    await makeAdmin(fx, two?.email ?? "");
    expect((await erase(fx, one?.cookie ?? "")).status).toBe(201);
    await refusedAsLast(await erase(fx, two?.cookie ?? ""));
  });

  it("stays when two admins ask at once", async () => {
    const both = await twoAccounts(fx);
    for (const one of both) await makeAdmin(fx, one.email);
    const answers = await Promise.all(both.map((one) => erase(fx, one.cookie)));
    expect(answers.map((answer) => answer.status).sort()).toEqual([201, 409]);
  });
});
