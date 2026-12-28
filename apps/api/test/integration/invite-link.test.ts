import { createHash, randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { authorize, type OAuthWorld, seedClient, startOAuthWorld } from "../support/oauth-world.js";
import {
  addWorkspaceMember,
  seedOrganization,
  seedWorkspace,
  signedUser,
  unique,
} from "../support/tenancy.js";
import { chooseArabic, type Fixture, ORIGIN, PASSWORD, startFixture, tokenOf } from "./auth/harness.js";

type User = { id: string; cookie: string };
let fx: Fixture;
let ws: string;
let admin: User;
let org: { id: string; owner: string; cookie: string };

beforeAll(async () => {
  fx = await startFixture();
  const owner = await signedUser(fx, "link-org");
  org = { id: await seedOrganization(fx, owner.id), owner: owner.id, cookie: owner.cookie };
  ws = await seedWorkspace(fx, org.id);
  admin = await signedUser(fx, "link-admin");
  await addWorkspaceMember(fx, ws, admin.id, "admin");
});
afterAll(() => fx.close());

const newEmail = () => `${unique("linked")}@example.test`;
const sql = (text: string, values: unknown[] = []) =>
  fx.admin(async (client) => (await client.query(text, values)).rows);
const invite = (email: string, extra: Record<string, unknown> = {}) =>
  fx.request(`/api/v1/workspaces/${ws}/invitations`, {
    method: "POST",
    headers: { cookie: admin.cookie },
    body: { email, role_key: "editor", ...extra },
  });
const peek = (token: string) => fx.request("/api/auth/invite/peek", { body: { kind: "workspace", token } });
const mailedToken = async (email: string) => {
  const [mail] = await fx.mails(email);
  return new URL(String(mail?.link)).hash.slice(1);
};
const invitationOf = async (email: string) =>
  (await sql("SELECT * FROM app.invitations WHERE email = $1", [email]))[0];
const formsOf = (token: string) => [
  token,
  Buffer.from(token).toString("hex"),
  Buffer.from(token).toString("base64"),
  Buffer.from(token, "base64url").toString("hex"),
  encodeURIComponent(token),
];
// Everywhere a token could be left behind by a request that only handled it.
const traces = async () =>
  [
    fx.logged.join("\n"),
    JSON.stringify(await sql("SELECT metadata, request_id, resource_id FROM app.audit_logs")),
    await (
      await fx.request(`/api/v1/workspaces/${ws}/invitations`, { headers: { cookie: admin.cookie } })
    ).text(),
  ].join("\n");

describe("an invitation link to copy, where the server has mail", () => {
  it("gives no confirmed address: the account it starts stays unconfirmed, cannot sign in and joins nothing", async () => {
    const email = newEmail();
    const made = await invite(email, { send_mail: false });
    expect(made.status).toBe(201);
    const { data } = (await made.json()) as { data: { link?: string } };
    expect(data.link).toMatch(new RegExp(`^${ORIGIN}/invite#[A-Za-z0-9_-]{43}$`));
    expect(await fx.mailCount(email)).toBe(0);
    const signUp = { name: "Test", email, password: PASSWORD };
    expect((await fx.request("/api/auth/sign-up/email", { body: signUp })).status).toBe(200);
    const signIn = await fx.request("/api/auth/sign-in/email", { body: { email, password: PASSWORD } });
    expect(signIn.status).not.toBe(200);
    const [state] = await sql(
      `SELECT u.email_verified AS confirmed,
         (SELECT count(*) FROM app.workspace_members AS m WHERE m.user_id = u.id)::int AS joined
       FROM auth."user" AS u WHERE u.email = $1`,
      [email],
    );
    expect(state).toEqual({ confirmed: false, joined: 0 });
  });
});

const ended = (change: string) => async (email: string) => {
  await sql(`UPDATE app.invitations SET ${change} WHERE email = $1`, [email]);
};
const inviterLeft = async (email: string) => {
  const inviter = await signedUser(fx, "link-gone");
  await sql("UPDATE app.invitations SET invited_by = $2 WHERE email = $1", [email, inviter.id]);
};
// An inviter who holds the right and was then suspended.
const inviterSuspended = async (email: string) => {
  const inviter = await signedUser(fx, "link-suspended");
  await addWorkspaceMember(fx, ws, inviter.id, "admin");
  await sql("UPDATE app.invitations SET invited_by = $2 WHERE email = $1", [email, inviter.id]);
  await sql('UPDATE auth."user" SET suspended_at = now() WHERE id = $1', [inviter.id]);
};
const ENDS: [string, string, (email: string) => Promise<void>][] = [
  ["expired", "expired", ended("expires_at = now() - interval '1 minute'")],
  ["used", "used", ended("accepted_at = now()")],
  ["withdrawn", "revoked", ended("revoked_at = now()")],
  ["whose inviter lost the right", "revoked", inviterLeft],
  ["whose inviter is suspended", "revoked", inviterSuspended],
];

describe("looking at an invitation link", () => {
  it("answers a live link with the address, the workspace, the role and the domain, and changes nothing", async () => {
    const email = newEmail();
    expect((await invite(email)).status).toBe(201);
    const before = await invitationOf(email);
    const answer = await peek(await mailedToken(email));
    const [space] = await sql("SELECT name FROM app.workspaces WHERE id = $1", [ws]);
    expect([answer.status, await answer.json()]).toEqual([
      200,
      { data: { state: "live", email, name: space?.name, role: "editor", company_domain: false } },
    ]);
    expect(await invitationOf(email)).toEqual(before);
  });

  it.each(ENDS)("answers a link %s with its state alone", async (_name, state, end) => {
    const email = newEmail();
    await invite(email);
    const token = await mailedToken(email);
    await end(email);
    const answer = await peek(token);
    expect([answer.status, await answer.json()]).toEqual([200, { data: { state } }]);
  });

  it("names a role the workspace made by the name the workspace gave it", async () => {
    const email = newEmail();
    await invite(email);
    const [role] = await sql(
      `INSERT INTO app.roles (workspace_id, key, name, permissions)
         SELECT $1, $2, 'Proof reader', permissions FROM app.roles WHERE workspace_id IS NULL AND key = 'viewer'
         RETURNING id`,
      [ws, unique("proof")],
    );
    await sql("UPDATE app.invitations SET role_id = $2 WHERE email = $1", [email, role?.id]);
    const answer = await peek(await mailedToken(email));
    expect(await answer.json()).toMatchObject({ data: { state: "live", role_name: "Proof reader" } });
  });

  it("knows no link nobody made", async () => {
    const answer = await peek("u".repeat(43));
    expect([answer.status, await answer.json()]).toEqual([200, { data: { state: "unknown" } }]);
  });
});

// Planted as the invitation routes of an organization would leave it.
const plantedOrganizationLink = async (email: string) => {
  const token = randomBytes(32);
  await sql(
    `INSERT INTO app.organization_invitations (organization_id, email, org_role, token_hash, expires_at, invited_by)
       VALUES ($1, $2, 'admin', $3, now() + interval '1 day', $4)`,
    [org.id, email, createHash("sha256").update(token).digest(), org.owner],
  );
  return token.toString("base64url");
};
const peekOrganization = (token: string) =>
  fx.request("/api/auth/invite/peek", { body: { kind: "organization", token } });

describe("looking at an organization's invitation link", () => {
  it("answers with the organization's name and role, and says another organization verified the domain", async () => {
    const domain = `${unique("firm")}.example`;
    const other = await seedOrganization(fx, (await signedUser(fx, "link-firm")).id);
    await sql(
      "INSERT INTO app.organization_sso_domains (organization_id, domain, verified_at) VALUES ($1, $2, now())",
      [other, domain],
    );
    const email = `invited@${domain}`;
    const token = await plantedOrganizationLink(email);
    const [own] = await sql("SELECT name FROM app.organizations WHERE id = $1", [org.id]);
    expect(await (await peekOrganization(token)).json()).toEqual({
      data: { state: "live", email, name: own?.name, role: "admin", company_domain: true },
    });
    // A token of one kind opens nothing of the other.
    expect(await (await peek(token)).json()).toEqual({ data: { state: "unknown" } });
  });

  it("answers an invitation whose inviter is no longer an owner or admin as revoked", async () => {
    const email = newEmail();
    const token = await plantedOrganizationLink(email);
    await sql("UPDATE app.organization_invitations SET invited_by = $2 WHERE email = $1", [email, admin.id]);
    expect(await (await peekOrganization(token)).json()).toEqual({ data: { state: "revoked" } });
  });
});

interface Shown {
  data: { id: string; email: string; link?: string };
}
const shownIn = async (answer: Response) => ((await answer.json()) as Shown).data;
const tokenIn = (link: string | undefined) => new URL(String(link)).hash.slice(1);
const auditOf = async (id: string) =>
  (
    await sql("SELECT metadata FROM app.audit_logs WHERE resource_id = $1 AND action LIKE '%_created'", [id])
  )[0]?.metadata;
const newLink = (id: string) =>
  fx.request(`/api/v1/workspaces/${ws}/invitations/${id}/link`, {
    method: "POST",
    headers: { cookie: admin.cookie },
  });
// The routes that invite have their own limit, which these rows would spend.
const unlimited = () => sql("DELETE FROM app.rate_buckets");

describe("an invitation that shows its link", () => {
  beforeAll(unlimited);

  it("says so in the audit and queues no mail; a mailed one answers no link", async () => {
    const [email, other] = [newEmail(), newEmail()];
    const shown = await shownIn(await invite(email, { send_mail: false }));
    expect(await fx.mailCount(email)).toBe(0);
    expect(await auditOf(shown.id)).toEqual({ role: "editor", link_shown: true });
    const mailed = await shownIn(await invite(other));
    expect(mailed).not.toHaveProperty("link");
    expect(await auditOf(mailed.id)).toEqual({ role: "editor" });
  });

  it("is replaced by a new link with the same address, role and length, expired or not", async () => {
    const email = newEmail();
    const first = await shownIn(await invite(email, { send_mail: false, expires_in: 172_800 }));
    // Made three days ago to last two: expired yesterday.
    const [aged] = await sql(
      `UPDATE app.invitations SET id = uuidv7(interval '-3 days'), expires_at = now() - interval '1 day'
         WHERE email = $1 RETURNING id`,
      [email],
    );
    const answer = await newLink(String(aged?.id));
    expect(answer.status).toBe(201);
    const second = await shownIn(answer);
    expect(second).toMatchObject({ email, role_key: "editor" });
    const [row] = await sql(
      "SELECT extract(epoch FROM expires_at - now())::int AS left_s FROM app.invitations WHERE id = $1",
      [second.id],
    );
    expect(Math.abs(Number(row?.left_s) - 172_800)).toBeLessThan(60);
    expect(await auditOf(second.id)).toEqual({ role: "editor", link_shown: true });
    expect(await (await peek(tokenIn(first.link))).json()).toEqual({ data: { state: "revoked" } });
    expect(await (await peek(tokenIn(second.link))).json()).toMatchObject({ data: { state: "live", email } });
    const left = await traces();
    for (const form of [first, second].flatMap((made) => formsOf(tokenIn(made.link)))) {
      expect(left).not.toContain(form);
    }
  });

  it.each(["accepted_at = now()", "revoked_at = now()"])("gives no new link once %s", async (change) => {
    const email = newEmail();
    const made = await shownIn(await invite(email));
    await ended(change)(email);
    const answer = await newLink(made.id);
    expect([answer.status, await answer.json()]).toMatchObject([
      409,
      { error: { details: { reason: "invitation_already_ended" } } },
    ]);
    const [count] = await sql("SELECT count(*)::int AS n FROM app.invitations WHERE email = $1", [email]);
    expect(count?.n).toBe(1);
  });
});

describe("an invitation mailed to a person who chose a language", () => {
  beforeAll(unlimited);

  it.each([
    ["a workspace", (email: string) => invite(email)],
    [
      "an organization",
      (email: string) => asOrganizationOwner("", { email, org_role: "member", send_mail: true }),
    ],
  ])("to %s is in that language, for a request in English", async (_name, send) => {
    const person = await signedUser(fx, "link-arabic");
    const [row] = await sql('SELECT email FROM auth."user" WHERE id = $1', [person.id]);
    const email = String(row?.email);
    expect((await chooseArabic(fx, email)).rowCount).toBe(1);
    await sql("DELETE FROM app.email_outbox WHERE recipient = $1", [email]);
    expect((await send(email)).status).toBe(201);
    expect((await fx.mails(email)).map((mail) => [mail.template, mail.locale])).toEqual([
      ["invitation", "ar"],
    ]);
  });
});

const stepUpAged = (minutes: number) =>
  sql("UPDATE app.session_step_ups SET at = at - make_interval(mins => $2) WHERE user_id = $1", [
    org.owner,
    minutes,
  ]);
const asOrganizationOwner = (path: string, body?: Record<string, unknown>) =>
  fx.request(`/api/v1/organizations/${org.id}/invitations${path}`, {
    method: "POST",
    headers: { cookie: org.cookie },
    ...(body ? { body } : {}),
  });

describe("an organization's invitation that shows its link", () => {
  beforeAll(unlimited);

  it("needs a recent step-up for a new link, which replaces the old one", async () => {
    const email = newEmail();
    const made = await asOrganizationOwner("", { email, org_role: "member", send_mail: false });
    expect(made.status).toBe(201);
    const first = await shownIn(made);
    expect(first.link).toMatch(new RegExp(`^${ORIGIN}/org-invite#[A-Za-z0-9_-]{43}$`));
    expect(await fx.mailCount(email)).toBe(0);
    await stepUpAged(11);
    const refused = await asOrganizationOwner(`/${first.id}/link`);
    expect([refused.status, await refused.json()]).toMatchObject([
      403,
      { error: { code: "step_up_required" } },
    ]);
    expect(await (await peekOrganization(tokenIn(first.link))).json()).toMatchObject({
      data: { state: "live" },
    });
    await stepUpAged(-11);
    const answer = await asOrganizationOwner(`/${first.id}/link`);
    expect(answer.status).toBe(201);
    const second = await shownIn(answer);
    expect(second).toMatchObject({ email, org_role: "member" });
    expect(await auditOf(second.id)).toEqual({ role: "member", link_shown: true });
    expect(await (await peekOrganization(tokenIn(first.link))).json()).toEqual({
      data: { state: "revoked" },
    });
    expect(await (await peekOrganization(tokenIn(second.link))).json()).toMatchObject({
      data: { state: "live", email, role: "member" },
    });
  });
});

describe("the invitation token", () => {
  it("stands after # in the mailed link and is in no log, audit row, list or mailed-create answer", async () => {
    const email = newEmail();
    const created = await (await invite(email)).text();
    const [mail] = await fx.mails(email);
    const link = new URL(String(mail?.link));
    expect([link.pathname, link.search]).toEqual(["/invite", ""]);
    const token = link.hash.slice(1);
    expect((await peek(token)).status).toBe(200);
    const left = `${created}\n${await traces()}`;
    for (const form of formsOf(token)) expect(left).not.toContain(form);
  });
});

// The same instance and database with no mail server: a second app, so a row can cross from one to the other.
type App = ReturnType<Fixture["appNoMail"]>;
let bare: App;
const onBare = (path: string, body: unknown, cookie?: string) =>
  fx.request(path, { body, ...(cookie ? { headers: { cookie } } : {}) }, bare);
const bareInvite = async (email: string, space = ws, inviter = admin) =>
  shownIn(
    await fx.request(
      `/api/v1/workspaces/${space}/invitations`,
      {
        method: "POST",
        headers: { cookie: inviter.cookie },
        body: { email, role_key: "editor", send_mail: false },
      },
      bare,
    ),
  );
const join = (token: string, extra: Record<string, unknown> = {}, on: App = bare) =>
  fx.request(
    "/api/auth/invite/join",
    { body: { kind: "workspace", token, name: "Joiner", password: PASSWORD, ...extra } },
    on,
  );
const signInBare = (email: string, password = PASSWORD) =>
  onBare("/api/auth/sign-in/email", { email, password });
const stateOf = async (email: string) => {
  const [row] = await sql(
    `SELECT u.email_verified AS confirmed, p.joined_by_link_at IS NOT NULL AS marked,
       (SELECT count(*) FROM app.workspace_members AS m WHERE m.user_id = u.id)::int AS joined,
       (SELECT a.password FROM auth.account AS a WHERE a.user_id = u.id AND a.provider_id = 'credential') AS hash
     FROM auth."user" AS u LEFT JOIN app.user_profiles AS p ON p.user_id = u.id WHERE u.email = $1`,
    [email],
  );
  return row;
};
const accounts = async (email: string) =>
  (await sql('SELECT count(*)::int AS n FROM auth."user" WHERE email = $1', [email]))[0]?.n;

const onNoMail = async () => {
  bare = fx.appNoMail();
  await unlimited();
};

describe("joining by a link where no mail is set", () => {
  beforeAll(onNoMail);

  it("makes one account and one membership, which signs in again and accepts a second invitation", async () => {
    const email = newEmail();
    const made = await bareInvite(email);
    expect((await join(tokenIn(made.link))).status).toBe(200);
    expect(await stateOf(email)).toMatchObject({ confirmed: false, marked: true, joined: 1 });
    const signedIn = await signInBare(email);
    expect(signedIn.status).toBe(200);
    const cookie = String(signedIn.headers.getSetCookie()[0]).split(";")[0] as string;
    const other = await seedWorkspace(fx, org.id);
    await addWorkspaceMember(fx, other, admin.id, "admin");
    const second = await bareInvite(email, other);
    const accepted = await onBare("/api/v1/invitations/accept", { token: tokenIn(second.link) }, cookie);
    expect(accepted.status).toBe(200);
    expect(await stateOf(email)).toMatchObject({ confirmed: false, joined: 2 });
    const left = await traces();
    for (const made2 of [made, second]) {
      for (const form of formsOf(tokenIn(made2.link))) expect(left).not.toContain(form);
    }
  });
});

describe("a join that must make nothing", () => {
  beforeAll(onNoMail);

  const REFUSED: [string, (email: string, made: Shown["data"]) => Promise<unknown>][] = [
    ["expired", (email) => ended("expires_at = now() - interval '1 minute'")(email)],
    ["used", (email) => ended("accepted_at = now()")(email)],
    ["withdrawn", (email) => ended("revoked_at = now()")(email)],
    ["replaced by a new link", (_email, made) => newLink(made.id)],
    ["whose inviter lost the right", (email) => inviterLeft(email)],
    ["whose inviter is suspended", (email) => inviterSuspended(email)],
  ];

  it.each(REFUSED)("a link %s makes nothing", async (_name, end) => {
    const email = newEmail();
    const made = await bareInvite(email);
    await end(email, made);
    const answer = await join(tokenIn(made.link));
    expect(answer.ok).toBe(false);
    expect(await accounts(email)).toBe(0);
  });

  it("an address on a verified company domain, enforced or not, is refused and nothing is made", async () => {
    const domain = `${unique("bare-firm")}.example`;
    const other = await seedOrganization(fx, (await signedUser(fx, "bare-firm")).id);
    await sql(
      "INSERT INTO app.organization_sso_domains (organization_id, domain, verified_at) VALUES ($1, $2, now())",
      [other, domain],
    );
    const email = `person@${domain}`;
    const made = await bareInvite(email);
    const answer = await join(tokenIn(made.link));
    expect(await answer.json()).toMatchObject({ error: { code: "sso_required" } });
    expect(await accounts(email)).toBe(0);
  });

  it("an address that has an account is a conflict and its password stays", async () => {
    const email = newEmail();
    await fx.signedIn(email);
    const before = await stateOf(email);
    const made = await bareInvite(email);
    const answer = await join(tokenIn(made.link), { password: "another-password-9999" });
    expect(await answer.json()).toMatchObject({
      error: { code: "conflict", details: { reason: "email_taken" } },
    });
    expect(await stateOf(email)).toEqual(before);
    expect(before?.joined).toBe(0);
  });

  it("a link of one kind joins nothing of the other", async () => {
    const email = newEmail();
    const made = await bareInvite(email);
    const answer = await join(tokenIn(made.link), { kind: "organization" });
    expect(answer.ok).toBe(false);
    expect(await accounts(email)).toBe(0);
  });
});

describe("joins that race or come at the wrong time", () => {
  beforeAll(onNoMail);

  it("two joins at once make one account and one membership, and answer the other with a conflict", async () => {
    const email = newEmail();
    const made = await bareInvite(email);
    const answers = await Promise.all([join(tokenIn(made.link)), join(tokenIn(made.link))]);
    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 409]);
    expect(await accounts(email)).toBe(1);
    expect(await stateOf(email)).toMatchObject({ joined: 1 });
  });

  it("a join that loses to a revoke makes no membership and no mark, and deletes nothing", async () => {
    const email = newEmail();
    const made = await bareInvite(email);
    fx.hibp.during = () => ended("revoked_at = now()")(email);
    const answer = await join(tokenIn(made.link));
    expect(answer.ok).toBe(false);
    expect(await accounts(email)).toBe(1);
    expect(await stateOf(email)).toMatchObject({ joined: 0, marked: false });
  });

  it("is refused where mail is set, which makes nothing", async () => {
    const email = newEmail();
    const made = await bareInvite(email);
    const answer = await join(tokenIn(made.link), {}, fx.app);
    expect(await answer.json()).toMatchObject({
      error: { code: "conflict", details: { reason: "mail_set_up" } },
    });
    expect(await accounts(email)).toBe(0);
  });

  it("leaves a password sign-up without an invitation closed", async () => {
    const email = newEmail();
    const answer = await onBare("/api/auth/sign-up/email", { name: "A", email, password: PASSWORD });
    expect(await answer.json()).toMatchObject({ error: { details: { reason: "mail_not_set_up" } } });
    expect(await accounts(email)).toBe(0);
  });
});

// Whoever signed up with the address, or joined while there was no mail, holds these ways in until the mailbox answers.
const plantWays = async (id: unknown) => {
  await sql(
    "INSERT INTO auth.two_factor (secret, backup_codes, user_id) VALUES ('planted-factor', 'planted-codes', $1)",
    [id],
  );
  await sql('UPDATE auth."user" SET two_factor_enabled = true WHERE id = $1', [id]);
  await sql("INSERT INTO auth.account (account_id, provider_id, user_id) VALUES ('linked-1', 'google', $1)", [
    id,
  ]);
};
const waysOf = async (id: unknown) =>
  (
    await sql(
      `SELECT u.two_factor_enabled AS factor,
         (SELECT count(*) FROM auth.two_factor AS f WHERE f.user_id = u.id)::int AS factors,
         (SELECT count(*) FROM auth.session AS s WHERE s.user_id = u.id)::int AS sessions,
         (SELECT string_agg(a.provider_id, ',') FROM auth.account AS a WHERE a.user_id = u.id) AS providers,
         (SELECT count(*) FROM app.workspace_members AS m WHERE m.user_id = u.id)::int AS joined
       FROM auth."user" AS u WHERE u.id = $1`,
      [id],
    )
  )[0];

describe("an account nobody confirmed, joined or not", () => {
  beforeAll(onNoMail);

  it("gives an account from a time with mail that nobody confirmed a sign-in and nothing else", async () => {
    const email = newEmail();
    const signUp = { name: "Early", email, password: PASSWORD };
    expect((await fx.request("/api/auth/sign-up/email", { body: signUp })).status).toBe(200);
    await bareInvite(email);
    const signedIn = await signInBare(email);
    expect(signedIn.status).toBe(200);
    expect(await stateOf(email)).toMatchObject({ confirmed: false, joined: 0, marked: false });
    const cookie = String(signedIn.headers.getSetCookie()[0]).split(";")[0] as string;
    const organization = await onBare("/api/v1/organizations", { name: "Own", type: "team" }, cookie);
    expect(await organization.json()).toMatchObject({
      error: { details: { reason: "email_unverified" } },
    });
  });

  it("is undone for whoever joined once mail is set: the mailbox chooses the password and the membership stays", async () => {
    const email = newEmail();
    const made = await bareInvite(email);
    await join(tokenIn(made.link));
    await signInBare(email);
    const [user] = await sql('SELECT id FROM auth."user" WHERE email = $1', [email]);
    await plantWays(user?.id);
    const resent = await fx.request("/api/auth/send-verification-email", {
      body: { email, password: PASSWORD },
    });
    expect(resent.status).toBe(200);
    const [mail] = await fx.mails(email);
    expect(mail?.template).toBe("choose_password");
    const chosen = await fx.request("/api/auth/choose-password", {
      body: { token: tokenOf(mail), newPassword: "chosen-password-5678" },
    });
    expect(chosen.status).toBe(200);
    expect(await waysOf(user?.id)).toEqual({
      factor: false,
      factors: 0,
      sessions: 0,
      providers: "credential",
      joined: 1,
    });
    expect(
      (await fx.request("/api/auth/sign-in/email", { body: { email, password: PASSWORD } })).status,
    ).toBe(401);
  });
});

describe("an unconfirmed account at the authorization request once mail is set", () => {
  let apps: OAuthWorld;
  let clientId: string;
  beforeAll(async () => {
    apps = await startOAuthWorld();
    clientId = await seedClient(apps);
  }, 90_000);
  afterAll(() => apps.fx.close());

  it("is sent to sign in on its first request, with no consent asked", async () => {
    await apps.fx.admin((client) =>
      client.query('UPDATE auth."user" SET email_verified = false WHERE id = $1', [apps.owner.id]),
    );
    const answer = await authorize(apps, apps.owner, { clientId });
    const target = new URL(answer.headers.get("location") ?? "/", ORIGIN);
    expect([answer.status, target.pathname]).toEqual([302, "/sign-in"]);
  });
});

// An account made where there was no mail stays unconfirmed; once mail is set its sessions count for nothing.
describe("an unconfirmed account once mail is set", () => {
  it("has its old session refused and ended on the first request", async () => {
    const email = newEmail();
    const cookie = await fx.signedIn(email);
    await sql('UPDATE auth."user" SET email_verified = false WHERE email = $1', [email]);
    const answer = await fx.request("/api/auth/get-session", { headers: { cookie } });
    expect(answer.status).toBe(401);
    expect(await fx.sessionCount(email)).toBe(0);
  });
});
