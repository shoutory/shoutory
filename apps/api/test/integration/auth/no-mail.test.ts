import { SealedSecret } from "@shoutory/core/crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { adminLinkDigest } from "../../../src/auth/admin-link.js";
import { makeInstanceAdmin } from "../../support/instance-admin.js";
import { OidcSim, SIM_CLIENT_SECRET } from "../../support/oidc-sim.js";
import { NEW_LINK, newToken, plantPortal } from "../../support/portal.js";
import {
  addWorkspaceMember,
  seedOrganization,
  seedWorkspace,
  signedUser,
  unique,
} from "../../support/tenancy.js";
import { type Fixture, PASSWORD, PEPPER, startFixture } from "./harness.js";
import { configure, login, sessionCookieOf, usersWith } from "./social-fake.js";
import { attempt, company } from "./sso-support.js";

const sim = await new OidcSim().ready();
let fx: Fixture;
let owner: { id: string; cookie: string };
let ws: string;
let organization: string;
let contact: string;
let grant: string;
let known: string;

const address = () => `${unique("no-mail")}@example.test`;

// The accounts and rows are made while mail works; then the instance runs with no mail server.
beforeAll(async () => {
  fx = await startFixture({ ssoFetch: sim.fetch, secrets: [SIM_CLIENT_SECRET] });
  owner = await signedUser(fx, "no-mail-owner");
  organization = await seedOrganization(fx, owner.id);
  ws = await seedWorkspace(fx, organization);
  await addWorkspaceMember(fx, ws, owner.id, "owner");
  const planted = await plantPortal(fx, organization, owner.id, { workspace: ws });
  contact = planted.contact;
  grant = planted.grant;
  known = address();
  await fx.signedIn(known);
  await fx.admin((client) => makeInstanceAdmin(client, owner.id));
  await configure(fx, "google");
  await invite(invited);
  await fx.admin((client) => client.query("DELETE FROM app.instance_settings WHERE key = 'signup_enabled'"));
  Object.assign(fx.auth, { mailConfigured: false });
});
afterAll(() => fx.close());

const invited = `${unique("no-mail-invited")}@example.test`;
const invite = async (email: string) => {
  const sent = await asOwner(`/api/v1/workspaces/${ws}/invitations`, { email, role_key: "editor" });
  expect(sent.status).toBe(201);
};

const rows = () =>
  fx.admin(async (client) => {
    const counted = await client.query(
      `SELECT (SELECT count(*) FROM app.email_outbox) AS mails, (SELECT count(*) FROM auth."user") AS users,
         (SELECT count(*) FROM auth.verification) AS links, (SELECT count(*) FROM app.invitations) AS invitations,
         (SELECT count(*) FROM app.organization_invitations) AS organization_invitations,
         (SELECT count(*) FROM app.portal_grants) AS grants`,
    );
    return counted.rows[0];
  });

const asOwner = (path: string, body?: Record<string, unknown>) =>
  fx.request(path, {
    method: "POST",
    headers: { cookie: owner.cookie, "idempotency-key": unique("no-mail-key") },
    ...(body ? { body } : {}),
  });
const anonymous = (path: string, body: Record<string, unknown>) => fx.request(path, { body });

const PATHS: readonly [string, () => Promise<Response>][] = [
  [
    "password sign-up",
    () => anonymous("/api/auth/sign-up/email", { name: "A", email: address(), password: PASSWORD }),
  ],
  ["a new verification link", () => anonymous("/api/auth/send-verification-email", { email: known })],
  ["password reset of an account", () => anonymous("/api/auth/request-password-reset", { email: known })],
  ["password reset of nobody", () => anonymous("/api/auth/request-password-reset", { email: address() })],
  ["a sign-in link to an account", () => anonymous("/api/auth/sign-in/magic-link", { email: known })],
  ["a sign-in link to nobody", () => anonymous("/api/auth/sign-in/magic-link", { email: address() })],
  ["an email change", () => asOwner("/api/auth/email-change", { newEmail: address() })],
  [
    "a workspace invitation",
    () => asOwner(`/api/v1/workspaces/${ws}/invitations`, { email: address(), role_key: "editor" }),
  ],
  [
    "an organization invitation",
    () =>
      asOwner(`/api/v1/organizations/${organization}/invitations`, { email: address(), org_role: "admin" }),
  ],
  [
    "a portal invite",
    () =>
      asOwner(`/api/v1/workspaces/${ws}/portal/grants`, {
        contact_id: contact,
        scope: "workspace_review_scope",
      }),
  ],
  ["a portal invite sent again", () => asOwner(`/api/v1/workspaces/${ws}/portal/grants/${grant}/resend`)],
  ["a new portal link", () => anonymous(NEW_LINK, { token: newToken(), nonce: newToken() })],
  ["the admin's mail check", () => asOwner("/api/v1/admin/mail/check")],
  ["the admin's test message", () => asOwner("/api/v1/admin/mail/test")],
];

describe("an instance with no mail server", { timeout: 30_000 }, () => {
  it.each(PATHS)("says mail is not set up for %s, and makes nothing", async (_name, send) => {
    const before = await rows();
    const answer = await send();
    const { error } = (await answer.json()) as {
      error?: { code: string; details?: { reason?: string } };
    };
    expect([answer.status, error?.code, error?.details?.reason]).toEqual([
      409,
      "conflict",
      "mail_not_set_up",
    ]);
    expect(await rows()).toEqual(before);
  });

  it("tells the sign-up screen, so that it offers no form that cannot work", async () => {
    const answer = await fx.request("/api/v1/instance/signup");
    expect(await answer.json()).toMatchObject({ data: { mail: false } });
  });

  it("still signs an account in with its password", async () => {
    const answer = await anonymous("/api/auth/sign-in/email", { email: known, password: PASSWORD });
    expect(answer.status).toBe(200);
  });
});

const INVITES = [
  ["a workspace", () => `/api/v1/workspaces/${ws}/invitations`, { role_key: "editor" }, "invite"],
  [
    "an organization",
    () => `/api/v1/organizations/${organization}/invitations`,
    { org_role: "member" },
    "org-invite",
  ],
] as const;

describe("what needs no mail", { timeout: 30_000 }, () => {
  it.each(INVITES)(
    "makes %s invitation that shows its link, and a new link for it",
    async (_name, path, role, page) => {
      const linkOf = async (answer: Response) => {
        expect(answer.status).toBe(201);
        return ((await answer.json()) as { data: { id: string; link: string } }).data;
      };
      const before = await rows();
      const made = await linkOf(await asOwner(path(), { email: address(), ...role, send_mail: false }));
      const again = await linkOf(await asOwner(`${path()}/${made.id}/link`));
      for (const { link } of [made, again]) expect(link).toContain(`/${page}#`);
      expect((await rows()).mails).toBe(before.mails);
    },
  );

  it("an invited person signs up with a provider", async () => {
    fx.social.install();
    fx.social.google.set("code-no-mail", { sub: "sub-no-mail", email: invited, email_verified: true });
    const { response } = await login(fx, "google", "code-no-mail");
    fx.social.restore();
    expect(sessionCookieOf(response)).toBeDefined();
    expect(await usersWith(fx, invited)).toBe(1);
  });

  it("a person signs in through their company and gets an account", async () => {
    const { domain } = await company(fx);
    const email = `no-mail-company@${domain}`;
    await attempt(fx, sim, email, { grant: { sub: "sub-no-mail-company", email } });
    expect(await usersWith(fx, email)).toBe(1);
  });

  it("the admin link makes an account and an admin", async () => {
    const token = `a.${newToken()}`;
    await fx.admin((client) =>
      client.query("SELECT app.admin_link_create($1, NULL, NULL, 'req-no-mail')", [
        adminLinkDigest(new SealedSecret(PEPPER), token),
      ]),
    );
    const email = address();
    const answer = await anonymous("/api/auth/admin-link", {
      token,
      name: "A",
      email,
      password: PASSWORD,
    });
    expect(answer.status).toBe(200);
    expect(await usersWith(fx, email)).toBe(1);
  });
});
