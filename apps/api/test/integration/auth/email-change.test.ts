import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type HeadStore, headStore } from "../../support/audit-seed.js";
import { addWorkspaceMember, seedOrganization, seedWorkspace, userIdOf } from "../../support/tenancy.js";
import {
  chooseArabic,
  cookieOf,
  type Fixture,
  Jar,
  ORIGIN,
  PASSWORD,
  startFixture,
  tokenOf,
} from "./harness.js";
import { configure, login, sessionCookieOf } from "./social-fake.js";
import { company } from "./sso-support.js";

const NEW_PASSWORD = "another-password-5678";
let fx: Fixture;
let store: HeadStore;
beforeAll(async () => {
  // The erasure route exists only in an app with a storage driver.
  store = await headStore();
  fx = await startFixture({ storage: store.storage });
  await configure(fx, "google");
});
afterAll(async () => {
  await fx.close();
  await store.drop();
});
beforeEach(() => fx.social.install());
afterEach(() => fx.social.restore());

let counter = 0;
const unique = (tag: string) => `change-${tag}-${++counter}@example.test`;

interface Member {
  readonly email: string;
  readonly cookie: string;
}
async function member(tag: string, email = unique(tag)): Promise<Member> {
  return { email, cookie: await fx.signedIn(email) };
}
const post = (path: string, body: object, cookie?: string) =>
  fx.request(`/api/auth/${path}`, { body, ...(cookie ? { headers: { cookie } } : {}) });
const ask = (cookie: string, newEmail: string) => post("email-change", { newEmail }, cookie);
const confirm = (token: string, cookie?: string) => post("email-change/confirm", { token }, cookie);
const signIn = (email: string, cookie?: string) =>
  post("sign-in/email", { email, password: PASSWORD }, cookie);
const codeOf = async (answer: Response) =>
  ((await answer.json()) as { error?: { code: string } }).error?.code;
const comparable = async (answer: Response) => {
  const body = (await answer.json()) as { error?: Record<string, unknown> };
  if (body.error) delete body.error.requestId;
  return { status: answer.status, body };
};

// A new session for an account whose earlier ones have ended.
const signedInAgain = async (email: string) =>
  cookieOf(await post("sign-in/email", { email, password: NEW_PASSWORD }));

const sql = <T = Record<string, unknown>>(text: string, values: unknown[] = []) =>
  fx.admin(async (client) => (await client.query(text, values)).rows as T[]);
const addressOf = async (id: string) =>
  (await sql<{ email: string }>('SELECT email FROM auth."user" WHERE id = $1', [id]))[0]?.email;
const queued = async (recipient: string) => fx.mailCount(recipient);
const templatesTo = async (recipient: string) =>
  (
    await sql<{ template: string }>(
      "SELECT template FROM app.email_outbox WHERE recipient = $1 ORDER BY created_at, id",
      [recipient],
    )
  ).map((row) => row.template);

interface Requested extends Member {
  readonly id: string;
  readonly next: string;
  readonly token: string;
}
async function request(who: Member, next = unique("next")): Promise<Requested> {
  const id = await userIdOf(fx, who.email);
  expect((await ask(who.cookie, next)).status).toBe(200);
  const [mail] = await fx.mails(next);
  return { ...who, id, next, token: tokenOf(mail) };
}
const requested = async (tag: string) => request(await member(tag));

async function resetPassword(email: string): Promise<void> {
  await post("request-password-reset", { email });
  const mail = (await fx.mails(email)).find((one) => one.template === "reset_password");
  expect((await post("reset-password", { token: tokenOf(mail), newPassword: NEW_PASSWORD })).status).toBe(
    200,
  );
}

describe("the language of an email change", () => {
  it("is the one the person chose, in both mails, for a request in English", async () => {
    const who = await member("arabic");
    expect((await chooseArabic(fx, who.email)).rowCount).toBe(1);
    await sql("DELETE FROM app.email_outbox WHERE recipient = $1", [who.email]);
    const { next } = await request(who);
    const written = await sql<{ locale: string }>(
      "SELECT locale FROM app.email_outbox WHERE recipient = ANY($1)",
      [[who.email, next]],
    );
    expect(written.map((row) => row.locale)).toEqual(["ar", "ar"]);
  });
});

const enforce = (domain: string) =>
  sql("UPDATE app.organization_sso_domains SET enforced = true WHERE domain = $1", [domain]);

// Each row answers the account, the address it asks for and the session that asks.
type Asking = () => Promise<{ who: Member; next: string }>;
const onEnforcedDomain = async (breakGlass: boolean) => {
  const { org, domain } = await company(fx);
  const who = await member("enforced", `change-held-${++counter}@${domain}`);
  if (breakGlass) {
    await sql(
      `INSERT INTO app.organization_members (organization_id, user_id, org_role, break_glass)
         SELECT $1, id, 'owner', true FROM auth."user" WHERE email = $2`,
      [org, who.email],
    );
  }
  await enforce(domain);
  return { who, next: unique("next") };
};

const REFUSED_REQUESTS: readonly (readonly [string, Asking])[] = [
  [
    "no recent step-up",
    async () => {
      const who = await member("stale");
      await sql(
        `UPDATE app.session_step_ups SET at = clock_timestamp() - interval '11 minutes'
           WHERE user_id = (SELECT id FROM auth."user" WHERE email = $1)`,
        [who.email],
      );
      return { who, next: unique("next") };
    },
  ],
  [
    "an account with only a social sign-in",
    async () => {
      const email = unique("social");
      const code = `code-${counter}`;
      fx.social.google.set(code, { sub: `sub-${counter}`, email, email_verified: true });
      const { response } = await login(fx, "google", code);
      const cookie = sessionCookieOf(response)?.split(";")[0] ?? "";
      expect(cookie).not.toBe("");
      return { who: { email, cookie }, next: unique("next") };
    },
  ],
  ["a current address on an enforced domain", () => onEnforcedDomain(false)],
  [
    "a new address on an enforced domain",
    async () => {
      const { domain } = await company(fx, { enforced: true });
      return { who: await member("into"), next: `change-into-${++counter}@${domain}` };
    },
  ],
  ["a break-glass account", () => onEnforcedDomain(true)],
];

interface Refused {
  readonly answer: Response;
  readonly address: string;
}
type Confirming = (asked: Requested) => Promise<Refused>;
const tried = async (asked: Requested, address = asked.email, cookie = asked.cookie): Promise<Refused> => ({
  answer: await confirm(asked.token, cookie),
  address,
});

const DEAD_LINKS: readonly (readonly [string, Confirming])[] = [
  [
    "a used link",
    async (asked) => {
      expect((await confirm(asked.token, asked.cookie)).status).toBe(200);
      return tried(asked, asked.next);
    },
  ],
  [
    "an expired link",
    async (asked) => {
      await sql("UPDATE auth.verification SET expires_at = now() - interval '1 second'");
      return tried(asked);
    },
  ],
  [
    "a taken address",
    async (asked) => {
      await member("holder", asked.next);
      return tried(asked);
    },
  ],
  [
    "an address changed since the request",
    async (asked) => {
      const moved = unique("moved");
      await sql('UPDATE auth."user" SET email = $2 WHERE id = $1', [asked.id, moved]);
      return tried(asked, moved);
    },
  ],
  [
    "a reset since the request",
    async (asked) => {
      await resetPassword(asked.email);
      return tried(asked, asked.email, await signedInAgain(asked.email));
    },
  ],
  [
    "a password change since the request",
    async (asked) => {
      const body = { currentPassword: PASSWORD, newPassword: NEW_PASSWORD };
      expect((await post("change-password", body, asked.cookie)).status).toBe(200);
      return tried(asked, asked.email, await signedInAgain(asked.email));
    },
  ],
  [
    "the other sessions ended since the request",
    async (asked) => {
      expect((await post("sessions/revoke-others", {}, asked.cookie)).status).toBe(200);
      return tried(asked);
    },
  ],
  [
    "the older link after a newer request",
    async (asked) => {
      expect((await ask(asked.cookie, unique("newer"))).status).toBe(200);
      return tried(asked);
    },
  ],
];

const BARRED: readonly (readonly [string, Confirming])[] = [
  [
    "a suspended account",
    async (asked) => {
      await sql('UPDATE auth."user" SET suspended_at = now() WHERE id = $1', [asked.id]);
      return tried(asked);
    },
  ],
  [
    "an account being erased",
    async (asked) => {
      const erased = await fx.request("/api/v1/me/erasure", {
        body: { confirm: true },
        headers: { cookie: asked.cookie, "Idempotency-Key": `test-${randomUUID()}` },
      });
      expect(erased.status).toBe(201);
      return tried(asked);
    },
  ],
];

describe("a change that is not allowed", () => {
  it.each(REFUSED_REQUESTS)("is not started with %s", async (_name, arrange) => {
    const { who, next } = await arrange();
    const id = await userIdOf(fx, who.email);
    const before = await queued(who.email);
    const answer = await ask(who.cookie, next);
    expect(answer.status).not.toBe(404);
    expect(answer.status).toBeGreaterThanOrEqual(400);
    expect([await addressOf(id), await queued(next), await queued(who.email)]).toEqual([
      who.email,
      0,
      before,
    ]);
  });

  it.each(DEAD_LINKS)("is not made by %s", async (_name, arrange) => {
    const asked = await requested("dead");
    const { answer, address } = await arrange(asked);
    expect(await codeOf(answer)).toBe("link_unusable");
    expect(await addressOf(asked.id)).toBe(address);
  });

  it.each(BARRED)("is not made for %s", async (_name, arrange) => {
    const asked = await requested("barred");
    const { answer, address } = await arrange(asked);
    expect(answer.status).toBeGreaterThanOrEqual(400);
    expect(await addressOf(asked.id)).toBe(address);
  });

  it.each(["old", "new"] as const)(
    "is not made once the %s address's domain requires company sign-in",
    async (side) => {
      const { domain } = await company(fx);
      const held = `change-late-${++counter}@${domain}`;
      const who = await member("late", side === "old" ? held : unique("late"));
      const asked = await request(who, side === "new" ? held : unique("next"));
      await enforce(domain);
      expect(await codeOf(await confirm(asked.token, asked.cookie))).toBe("link_unusable");
      expect(await addressOf(asked.id)).toBe(asked.email);
    },
  );

  it("is not started for the address the account already has, and no mail is sent", async () => {
    const who = await member("same");
    const before = await queued(who.email);
    const answer = await ask(who.cookie, who.email.toUpperCase());
    expect(answer.status).toBe(400);
    expect(await answer.text()).toContain("same_address");
    expect(await queued(who.email)).toBe(before);
  });

  it("is not made by a link that was opened and not confirmed", async () => {
    const asked = await requested("opened");
    expect([await addressOf(asked.id), (await signIn(asked.email)).status]).toEqual([asked.email, 200]);
  });
});

describe("a confirm that is not from the account's session", () => {
  it("is not made without a session of that account, and the link stays usable", async () => {
    const asked = await requested("stranger");
    const other = await member("bystander");
    const signedOut = await confirm(asked.token);
    const another = await confirm(asked.token, other.cookie);
    expect([signedOut.status, another.status]).toEqual([401, 403]);
    expect(await another.text()).toContain("other_account");
    expect(await addressOf(asked.id)).toBe(asked.email);
    expect((await confirm(asked.token, asked.cookie)).status).toBe(200);
    expect(await addressOf(asked.id)).toBe(asked.next);
  });
});

describe("asking for a change", () => {
  it("a free and a taken address get the same answer and jobs, and over budget is refused", async () => {
    const taken = (await member("taken")).email;
    const run = async (next: string) => {
      const who = await member("asker");
      const before = [await queued(next), await queued(who.email)] as const;
      const answer = await comparable(await ask(who.cookie, next));
      const added = [
        (await templatesTo(next)).slice(before[0]),
        (await templatesTo(who.email)).slice(before[1]),
      ];
      return { who, answer, jobs: added.map((templates) => templates.length), templates: added };
    };
    const free = await run(unique("free"));
    const held = await run(taken);
    expect(free.answer.status).toBe(200);
    expect(held.answer).toEqual(free.answer);
    expect([free.jobs, held.jobs]).toEqual([
      [1, 1],
      [1, 1],
    ]);
    expect(held.templates).toEqual(free.templates);
    let last = 200;
    for (let i = 0; i < 40 && last === 200; i++) last = (await ask(free.who.cookie, unique("more"))).status;
    expect(last).toBe(429);
  });

  it("is not started by a session that a reset ends while the request waits", async () => {
    const who = await member("racing");
    const id = await userIdOf(fx, who.email);
    const next = unique("next");
    const waiting =
      "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'";
    const answer = await fx.admin(async (client) => {
      await client.query("BEGIN");
      await client.query('SELECT 1 FROM auth."user" WHERE id = $1 FOR UPDATE', [id]);
      await client.query("DELETE FROM auth.session WHERE user_id = $1", [id]);
      const asking = ask(who.cookie, next);
      await expect.poll(async () => (await sql(waiting)).length, { timeout: 10_000 }).toBe(1);
      await client.query("COMMIT");
      return asking;
    });
    expect([answer.status, await queued(next)]).toEqual([401, 0]);
  });

  it("tells the old address at once, with a link to reset the password", async () => {
    const asked = await requested("told");
    const links = (await fx.mails(asked.email)).map((mail) => mail.link);
    expect(links).toContain(`${ORIGIN}/forgot`);
    expect(await templatesTo(asked.next)).toHaveLength(1);
  });
});

async function inviteBoth(email: string): Promise<void> {
  const inviter = await userIdOf(fx, (await member("inviter")).email);
  const org = await seedOrganization(fx, inviter);
  const workspace = await seedWorkspace(fx, org);
  await sql(
    `INSERT INTO app.invitations (workspace_id, email, role_id, token_hash, expires_at, invited_by)
       SELECT $1, $2, id, $3, now() + interval '1 day', $4 FROM app.roles LIMIT 1`,
    [workspace, email, randomBytes(32), inviter],
  );
  await sql(
    `INSERT INTO app.organization_invitations (organization_id, email, org_role, token_hash, expires_at, invited_by)
       VALUES ($1, $2, 'member', $3, now() + interval '1 day', $4)`,
    [org, email, randomBytes(32), inviter],
  );
}
const openInvitations = async (email: string) =>
  (
    await sql(
      `SELECT id FROM app.invitations WHERE email = $1 AND revoked_at IS NULL
         UNION ALL SELECT id FROM app.organization_invitations WHERE email = $1 AND revoked_at IS NULL`,
      [email],
    )
  ).length;

async function apiKeyOf(who: Member): Promise<() => Promise<number>> {
  const id = await userIdOf(fx, who.email);
  const org = await seedOrganization(fx, id);
  const workspace = await seedWorkspace(fx, org);
  await addWorkspaceMember(fx, workspace, id, "owner");
  const made = await fx.request(`/api/v1/organizations/${org}/api-keys`, {
    body: { workspace_ids: [workspace], name: "change-key", scopes: ["posts:read"] },
    headers: { cookie: who.cookie },
  });
  expect(made.status).toBe(201);
  const { key } = ((await made.json()) as { data: { key: string } }).data;
  return async () =>
    (await fx.request("/api/v1/me", { method: "GET", headers: { authorization: `Bearer ${key}` } })).status;
}

// Everything a person holds under the old address before they ask to leave it.
async function holdings(who: Member) {
  const other = cookieOf(await signIn(who.email));
  const known = new Jar().add(await signIn(who.email)).header.cookie ?? "";
  await post("request-password-reset", { email: who.email });
  const reset = tokenOf((await fx.mails(who.email)).find((mail) => mail.template === "reset_password"));
  const browser = new Jar();
  browser.add(await post("sign-in/magic-link", { email: who.email }));
  const magic = tokenOf((await fx.mails(who.email)).find((mail) => mail.template === "magic_link"));
  await inviteBoth(who.email);
  const keyStatus = await apiKeyOf(who);
  expect(await keyStatus()).toBe(200);
  return { other, known, reset, magic, browser, keyStatus };
}
const sessionStatus = async (cookie: string) =>
  (await fx.request("/api/auth/get-session", { method: "GET", headers: { cookie } })).status;

describe("a done change", () => {
  it("ends other sessions, earlier links, invitations and unsent mail; an API key still works", async () => {
    const who = await member("done");
    const held = await holdings(who);
    const asked = await request(who);
    const done = await confirm(asked.token, who.cookie);
    expect(done.status).toBe(200);
    const [user] = await sql('SELECT email, email_verified FROM auth."user" WHERE id = $1', [asked.id]);
    expect(user).toEqual({ email: asked.next, email_verified: true });
    expect([await sessionStatus(who.cookie), await sessionStatus(held.other)]).toEqual([200, 401]);
    expect([await queued(who.email), await openInvitations(who.email)]).toEqual([2, 0]);
    expect(new Set(await templatesTo(who.email)).size).toBe(2);
    const reset = await post("reset-password", { token: held.reset, newPassword: NEW_PASSWORD });
    expect(await codeOf(reset)).toBe("link_unusable");
    const magic = await post("magic-link/confirm", { token: held.magic }, held.browser.header.cookie);
    expect(magic.status).toBeGreaterThanOrEqual(400);
    const audit = await sql(
      "SELECT action FROM app.audit_logs WHERE actor_ref = $1 AND action LIKE '%email%'",
      [asked.id],
    );
    expect(audit).toHaveLength(1);
    expect(await held.keyStatus()).toBe(200);
    // The new address gets its bucket with its first try; only then is there something to empty.
    expect((await signIn(asked.next)).status).toBe(200);
    await sql("UPDATE app.rate_buckets SET tokens = 0 WHERE scope = 'login_account'");
    expect((await signIn(asked.next, held.known)).status).toBe(401);
    const fresh = new Jar().add(done).header.cookie ?? "";
    expect(fresh).toContain("__Host-shoutory_known=");
    expect((await signIn(asked.next, fresh)).status).toBe(200);
  });
});

describe("what a done change leaves alone", () => {
  // Another feature's row may hold text that is no JSON value for the database.
  it("is made although another row holds text the database cannot read as JSON", async () => {
    const asked = await requested("unreadable");
    await sql(
      `INSERT INTO auth.verification (identifier, value, expires_at)
         VALUES ('unreadable-row', $1, now() + interval '1 hour')`,
      ['{"type":"other","name":"\\u0000"}'],
    );
    expect((await confirm(asked.token, asked.cookie)).status).toBe(200);
    expect(
      await sql("DELETE FROM auth.verification WHERE identifier = 'unreadable-row' RETURNING 1"),
    ).toHaveLength(1);
  });

  it("keeps the mail a portal sent to the same address", async () => {
    const asked = await requested("contact");
    await sql(
      `INSERT INTO app.email_outbox (id, recipient, template, locale, vars)
         VALUES (uuidv7(), $1, 'portal_link_locked', 'en', '{}')`,
      [asked.email],
    );
    expect((await confirm(asked.token, asked.cookie)).status).toBe(200);
    expect(await templatesTo(asked.email)).toContain("portal_link_locked");
  });

  it("two accounts confirming one address leave it to exactly one", async () => {
    const next = unique("wanted");
    const first = await member("first");
    const second = await member("second");
    await request(first, next);
    expect((await ask(second.cookie, next)).status).toBe(200);
    const tokens = (await fx.mails(next)).map((mail) => tokenOf(mail));
    expect(new Set(tokens).size).toBe(2);
    const cookies = new Map<string, string>();
    for (const who of [first, second]) cookies.set(await userIdOf(fx, who.email), who.cookie);
    const answers = await Promise.all(
      tokens.map((token) => confirm(token, cookies.get(token.split(".")[0] ?? ""))),
    );
    expect(answers.map((answer) => answer.status === 200).sort()).toEqual([false, true]);
    const holders = await sql('SELECT id FROM auth."user" WHERE email = $1', [next]);
    expect(holders).toHaveLength(1);
  });
});
