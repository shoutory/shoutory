import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chooseArabic, type Fixture, PASSWORD, startFixture, tokenOf } from "./harness.js";
import { company } from "./sso-support.js";

const CHOSEN = "chosen-password-5678";
let fx: Fixture;
beforeAll(async () => {
  fx = await startFixture();
});
afterAll(() => fx.close());

const sql = (text: string, values: unknown[] = []) =>
  fx.admin(async (client) => (await client.query(text, values)).rows);
const signUp = (email: string) =>
  fx.request("/api/auth/sign-up/email", { body: { name: "Test", email, password: PASSWORD } });
const forgot = (email: string) => fx.request("/api/auth/request-password-reset", { body: { email } });
const resend = (email: string, password?: string) =>
  fx.request("/api/auth/send-verification-email", {
    body: { email, ...(password === undefined ? {} : { password }) },
  });
const signIn = (email: string, password: string) =>
  fx.request("/api/auth/sign-in/email", { body: { email, password } });
const choose = (token: string, newPassword = CHOSEN) =>
  fx.request("/api/auth/choose-password", { body: { token, newPassword } });
const newest = async (email: string) => (await fx.mails(email))[0];
const codeOf = async (answer: Response) => ((await answer.json()) as { error: { code: string } }).error.code;

const account = async (email: string) =>
  (
    await sql(
      `SELECT u.email_verified AS confirmed, a.password FROM auth."user" AS u
         LEFT JOIN auth.account AS a ON a.user_id = u.id AND a.provider_id = 'credential' WHERE u.email = $1`,
      [email],
    )
  )[0];

// A session as a server with no mail would have left one: the account cannot sign in while mail is set.
const plantSession = (email: string) =>
  sql(
    `INSERT INTO auth.session (expires_at, token, user_id)
       SELECT now() + interval '1 day', $2, u.id FROM auth."user" AS u WHERE u.email = $1`,
    [email, `choose-session-${randomUUID()}`],
  );

/** A stranger signed up with the address; the owner of the mailbox then asks for the password. */
async function asked(email: string): Promise<string> {
  await signUp(email);
  await forgot(email);
  return tokenOf(await newest(email));
}

describe("a stranger signed up with someone's address", () => {
  it("the owner of the mailbox asks for a sign-in link, uses the mail and chooses the password: the stranger's is refused, the address is confirmed and the sessions are gone", async () => {
    const email = "choose-stranger-1@example.test";
    await signUp(email);
    await plantSession(email);
    await fx.request("/api/auth/sign-in/magic-link", { body: { email } });
    const mail = await newest(email);
    expect(mail?.template).toBe("choose_password");
    expect(mail?.link).toMatch(/^https:\/\/app\.example\.test\/auth\/choose-password#token=[^&?]+$/);
    expect((await choose(tokenOf(mail))).status).toBe(200);
    expect(await fx.sessionCount(email)).toBe(0);
    expect((await account(email))?.confirmed).toBe(true);
    expect((await signIn(email, PASSWORD)).status).toBe(401);
    expect((await signIn(email, CHOSEN)).status).toBe(200);
  });
});

type Ask = (email: string) => Promise<Response>;
const ASKS: [string, string, Ask][] = [
  ["a forgotten password", "choose_password", forgot],
  ["a resend with no password", "choose_password", (email) => resend(email)],
  ["a resend with a wrong password", "choose_password", (email) => resend(email, "wrong-password-0000")],
  ["a resend with the account's own password", "verify_email", (email) => resend(email, PASSWORD)],
];

describe("the mail an account nobody confirmed gets", () => {
  it.each(ASKS)("%s is mailed in the language the person chose", async (name, template, ask) => {
    const email = `choose-ar-${createHash("sha256").update(name).digest("hex").slice(0, 12)}@example.test`;
    await signUp(email);
    expect((await chooseArabic(fx, email)).rowCount).toBe(1);
    await ask(email);
    const mail = await newest(email);
    expect([mail?.template, mail?.locale]).toEqual([template, "ar"]);
  });

  it.each(ASKS)("%s sends %s", async (name, template, ask) => {
    const email = `choose-ask-${createHash("sha256").update(name).digest("hex").slice(0, 12)}@example.test`;
    await signUp(email);
    const answer = await ask(email);
    expect([answer.status, await answer.json()]).toEqual([200, { status: true }]);
    expect((await newest(email))?.template).toBe(template);
  });
});

const askedAt = async (tag: string) => {
  const email = `choose-dead-${tag}@example.test`;
  return { email, token: await asked(email) };
};
const change = (text: string) => async (tag: string) => {
  const made = await askedAt(tag);
  await sql(text, [made.email]);
  return made;
};
const EXPIRE = `UPDATE auth.verification SET expires_at = now() - interval '1 minute'
  WHERE identifier = 'choose-password:' || (SELECT id FROM auth."user" WHERE email = $1)`;

async function used(tag: string) {
  const made = await askedAt(tag);
  expect((await choose(made.token)).status).toBe(200);
  return made;
}
async function replaced(tag: string) {
  const made = await askedAt(tag);
  await forgot(made.email);
  return made;
}
async function enforced(tag: string) {
  const firm = await company(fx);
  const email = `choose-dead-${tag}@${firm.domain}`;
  const token = await asked(email);
  await sql("UPDATE app.organization_sso_domains SET enforced = true WHERE organization_id = $1", [firm.org]);
  return { email, token };
}

const DEAD: [string, string, (tag: string) => Promise<{ email: string; token: string }>][] = [
  ["used", "link_unusable", used],
  ["expired", "link_unusable", change(EXPIRE)],
  ["replaced", "link_unusable", replaced],
  [
    "already confirmed",
    "link_unusable",
    change('UPDATE auth."user" SET email_verified = true WHERE email = $1'),
  ],
  ["suspended", "link_unusable", change('UPDATE auth."user" SET suspended_at = now() WHERE email = $1')],
  ["of an enforced company domain", "sso_required", enforced],
];

describe("a choose-password link that cannot be used", () => {
  it.each(DEAD)("%s is refused as %s and nothing changes", async (name, code, make) => {
    const { email, token } = await make(name.replaceAll(" ", "-"));
    const before = await account(email);
    const answer = await choose(token, "another-password-9012");
    expect(await codeOf(answer)).toBe(code);
    expect(await account(email)).toEqual(before);
  });
});

// Everything whoever holds an account could have made to stay in it.
async function plantHoldings(email: string): Promise<void> {
  const [user] = await sql('SELECT id FROM auth."user" WHERE email = $1', [email]);
  const [org, ws, client] = [randomUUID(), randomUUID(), `holding-${randomUUID()}`];
  await sql("INSERT INTO app.organizations (id, name, slug, type) VALUES ($1, $2, $2, 'team')", [
    org,
    `holding-${org}`,
  ]);
  await sql(
    "INSERT INTO app.workspaces (id, organization_id, name, slug, colour) VALUES ($1, $2, $3, $3, '#3366cc')",
    [ws, org, `holding-${ws}`],
  );
  await sql(
    `INSERT INTO app.workspace_members (workspace_id, user_id, role_id)
       SELECT $1, $2, r.id FROM app.roles AS r WHERE r.workspace_id IS NULL AND r.key = 'owner'`,
    [ws, user?.id],
  );
  await plantKeyOf(user?.id, org, ws);
  await plantGrantOf(user?.id, ws, client);
  await sql(
    `INSERT INTO auth.device_code (device_code, user_code, user_id, expires_at, status)
       VALUES ($1, $2, $3, now() + interval '10 minutes', 'approved')`,
    [randomUUID(), randomUUID().slice(0, 8), user?.id],
  );
}

async function plantKeyOf(user: unknown, org: string, ws: string): Promise<void> {
  const [key] = await sql(
    `INSERT INTO app.api_keys (organization_id, public_id, secret_hmac, name, scopes, never_expires_reason,
       created_by_actor_ref)
     VALUES ($1, $2, $3, 'an agent key', ARRAY['posts:create'], 'planted by a test', $4) RETURNING id`,
    [org, randomUUID().replaceAll("-", "").slice(0, 16).toUpperCase(), Buffer.alloc(32, 7), user],
  );
  await sql(
    "INSERT INTO app.api_key_workspaces (api_key_id, organization_id, workspace_id) VALUES ($1, $2, $3)",
    [key?.id, org, ws],
  );
  await sql(
    `INSERT INTO app.agent_policies (workspace_id, api_key_id, mode, daily_post_cap, allowed_kinds)
       VALUES ($1, $2, 'bounded', 10, ARRAY['create_draft'])`,
    [ws, key?.id],
  );
}

async function plantGrantOf(user: unknown, ws: string, client: string): Promise<void> {
  await sql(
    `INSERT INTO auth.oauth_client (client_id, redirect_uris, scopes, token_endpoint_auth_method, registration_kind)
     VALUES ($1, '{https://client.example.test/callback}', '{posts:read,offline_access}', 'none', 'dcr')`,
    [client],
  );
  await sql(
    `INSERT INTO app.oauth_workspace_grants (client_id, user_id, workspace_id, scopes)
       VALUES ($1, $2, $3, '{posts:read}')`,
    [client, user, ws],
  );
  for (const table of ["auth.oauth_access_token", "auth.oauth_refresh_token"]) {
    await sql(
      `INSERT INTO ${table} (token, client_id, user_id, scopes, expires_at)
         VALUES ($1, $2, $3, '{posts:read}', now() + interval '1 day')`,
      [randomUUID(), client, user],
    );
  }
}

const holdingsOf = async (email: string) =>
  (
    await sql(
      `SELECT
         (SELECT count(*) FROM app.api_keys WHERE created_by_actor_ref = u.id AND revoked_at IS NULL)::int AS keys,
         (SELECT count(*) FROM app.oauth_workspace_grants WHERE user_id = u.id AND revoked_at IS NULL)::int
           AS grants,
         (SELECT count(*) FROM auth.oauth_access_token WHERE user_id = u.id AND revoked IS NULL)::int AS access,
         (SELECT count(*) FROM auth.oauth_refresh_token WHERE user_id = u.id AND revoked IS NULL)::int
           AS refresh,
         (SELECT count(*) FROM auth.device_code WHERE user_id = u.id)::int AS devices
       FROM auth."user" AS u WHERE u.email = $1`,
      [email],
    )
  )[0];

describe("what the holder of the account could have made", () => {
  it("ends with the hand-over: API and agent keys, app grants with their tokens and device sign-ins; another person's stay", async () => {
    const [email, other] = ["choose-holder-1@example.test", "choose-holder-2@example.test"];
    await signUp(other);
    await plantHoldings(other);
    await signUp(email);
    await plantHoldings(email);
    await forgot(email);
    expect((await choose(tokenOf(await newest(email)))).status).toBe(200);
    expect(await holdingsOf(email)).toEqual({ keys: 0, grants: 0, access: 0, refresh: 0, devices: 0 });
    expect(await holdingsOf(other)).toEqual({ keys: 1, grants: 1, access: 1, refresh: 1, devices: 1 });
  });
});
