import { SealedSecret } from "@shoutory/core/crypto";
import { pepperDigest } from "@shoutory/core/crypto/digest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ipSubject } from "../../../src/auth/throttle.js";
import { seedOrganization, seedWorkspace } from "../../support/tenancy.js";
import { type Fixture, PASSWORD, PEPPER, startFixture } from "./harness.js";

// The mail's language comes from the request; the account, if any, never sets it.
const ARABIC = { "accept-language": "ar-EG,ar;q=0.9,en;q=0.8" };
const signUp = (fx: Fixture, email: string) =>
  fx.request("/api/auth/sign-up/email", {
    body: { name: "Test", email, password: PASSWORD },
    headers: ARABIC,
  });
const users = (fx: Fixture, email: string) =>
  fx.admin(async (client) =>
    Number((await client.query('SELECT count(*) AS n FROM auth."user" WHERE email = $1', [email])).rows[0].n),
  );

async function plantInvitation(fx: Fixture, email: string, invitedBy: string): Promise<void> {
  const organization = await seedOrganization(fx, invitedBy);
  const workspace = await seedWorkspace(fx, organization);
  await fx.admin((client) =>
    client.query(
      `INSERT INTO app.invitations (workspace_id, email, role_id, token_hash, invited_by, expires_at)
       VALUES ($1, $2, (SELECT id FROM app.roles WHERE workspace_id IS NULL AND key = 'editor'),
         sha256(convert_to($2, 'UTF8')), $3, now() + interval '1 day')`,
      [workspace, email, invitedBy],
    ),
  );
}

async function plantOrganizationInvitation(fx: Fixture, email: string, invitedBy: string): Promise<void> {
  const organization = await seedOrganization(fx, invitedBy);
  await fx.admin((client) =>
    client.query(
      `INSERT INTO app.organization_invitations (organization_id, email, org_role, token_hash, invited_by, expires_at)
       VALUES ($1, $2, 'member', sha256(convert_to($2, 'UTF8')), $3, now() + interval '1 day')`,
      [organization, email, invitedBy],
    ),
  );
}

const suspendedInviter = (fx: Fixture) =>
  fx.admin(
    async (client) =>
      (
        await client.query(
          `INSERT INTO auth."user" (name, email, email_verified, suspended_at)
           VALUES ('Gone', 'gate-gone-' || gen_random_uuid()::text || '@example.test', true, now()) RETURNING id`,
        )
      ).rows[0].id as string,
  );

async function plantInvitees(fx: Fixture, founder: string): Promise<void> {
  await plantInvitation(fx, "gate-invited-1@example.test", founder);
  await fx.admin((client) =>
    client.query(
      `INSERT INTO auth."user" (name, email, email_verified) VALUES ('Existing', 'gate-existing-1@example.test', true)`,
    ),
  );
  await plantInvitation(fx, "gate-existing-1@example.test", founder);
  await plantOrganizationInvitation(fx, "gate-org-1@example.test", founder);
  await plantInvitation(fx, "gate-barred-1@example.test", await suspendedInviter(fx));
  await plantOrganizationInvitation(fx, "gate-barred-2@example.test", await suspendedInviter(fx));
}

// [who signs up, their address (the founder's when empty), the accounts afterwards, the mail they get]
const SIGN_UPS: [string, string, number, string][] = [
  ["an uninvited new address", "gate-uninvited-1@example.test", 0, "signup_closed_notice"],
  ["an invited new address", "gate-invited-1@example.test", 1, "verify_email"],
  ["an existing uninvited account", "", 1, "signup_closed_notice"],
  ["an address invited to an organization", "gate-org-1@example.test", 1, "verify_email"],
  ["a workspace invitee of a suspended person", "gate-barred-1@example.test", 0, "signup_closed_notice"],
  ["an organization invitee of a suspended person", "gate-barred-2@example.test", 0, "signup_closed_notice"],
  [
    "an invited address that already has an account",
    "gate-existing-1@example.test",
    1,
    "existing_account_notice",
  ],
];

describe("a closed instance", () => {
  let fx: Fixture;
  const founderEmail = "gate-founder@example.test";
  beforeAll(async () => {
    fx = await startFixture({ signupOpen: false });
    const founder = await fx.admin(
      async (client) =>
        (
          await client.query(
            `INSERT INTO auth."user" (name, email, email_verified) VALUES ('Founder', $1, true) RETURNING id`,
            [founderEmail],
          )
        ).rows[0].id as string,
    );
    await plantInvitees(fx, founder);
  });
  afterAll(() => fx.close());

  it.each(SIGN_UPS)(
    "creates no user for an uninvited address, answers it exactly as an invited one and mails it in the request's language: %s",
    async (_title, address, userCount, template) => {
      const email = address === "" ? founderEmail : address;
      const mailsBefore = (await fx.mails(email)).length;
      const answer = await signUp(fx, email);
      expect(answer.status).toBe(200);
      expect(await answer.json()).toEqual({ user: { name: "Test", email, emailVerified: false } });
      expect(answer.headers.getSetCookie()).toEqual([]);
      expect(await users(fx, email)).toBe(userCount);
      const after = await fx.mails(email);
      expect(after.length - mailsBefore).toBe(1);
      expect([after[0]?.template, after[0]?.locale]).toEqual([template, "ar"]);
    },
  );

  it("signUpEmail called in process, bypassing the mount, creates no user", async () => {
    const email = "gate-bypass-1@example.test";
    const run = fx.auth.library.api.signUpEmail({ body: { name: "Test", email, password: PASSWORD } });
    await expect(run).rejects.toThrow();
    expect(await users(fx, email)).toBe(0);
  });
});

const PEER = "198.51.100.77";
const invitedSignUp = (fx: Fixture, email: string, invited: string, peer = PEER) =>
  fx.request("/api/auth/sign-up/email", {
    body: {
      name: "Test",
      email,
      password: PASSWORD,
      // The planted row keeps the SHA-256 of the invited address, so its token is that address.
      invitation_token: Buffer.from(invited).toString("base64url"),
    },
    peer,
  });
const founderId = async (fx: Fixture, email: string) => {
  await fx.signedIn(email);
  const found = await fx.admin((client) =>
    client.query('SELECT id FROM auth."user" WHERE email = $1', [email]),
  );
  return found.rows[0].id as string;
};
const drainGeneralBucket = (fx: Fixture) =>
  fx.admin((client) =>
    client.query(
      `INSERT INTO app.rate_buckets (scope, key, tokens) VALUES ('verification_resend', $1, 0)
       ON CONFLICT (scope, key) DO UPDATE SET tokens = 0, refilled_at = clock_timestamp() + interval '1 hour'`,
      [pepperDigest(new SealedSecret(PEPPER), "verification_resend", ipSubject(PEER))],
    ),
  );

describe("a sign-up that carries an invitation's token", () => {
  let fx: Fixture;
  beforeAll(async () => {
    fx = await startFixture();
  });
  afterAll(() => fx.close());

  it("has a limit of its own for the invited address, and no other address gets it", async () => {
    const owner = await fx.signedIn("gate-founder-9@example.test");
    const found = await fx.admin((client) =>
      client.query('SELECT id FROM auth."user" WHERE email = $1', ["gate-founder-9@example.test"]),
    );
    const invited = "gate-own-bucket-1@example.test";
    await plantInvitation(fx, invited, found.rows[0].id as string);
    await drainGeneralBucket(fx);
    expect((await invitedSignUp(fx, invited, invited)).status).toBe(200);
    expect((await invitedSignUp(fx, "gate-not-invited-9@example.test", invited)).status).toBe(429);
    expect(owner).not.toBe("");
  });

  it("counts an organization's invitation too", async () => {
    const invited = "gate-own-bucket-2@example.test";
    await plantOrganizationInvitation(fx, invited, await founderId(fx, "gate-founder-10@example.test"));
    await drainGeneralBucket(fx);
    expect((await invitedSignUp(fx, invited, invited)).status).toBe(200);
  });

  it("runs out by itself, and leaves the network's limit for other addresses", async () => {
    const invited = "gate-own-bucket-3@example.test";
    const peer = "198.51.100.78";
    await plantInvitation(fx, invited, await founderId(fx, "gate-founder-11@example.test"));
    const statuses: number[] = [];
    for (let i = 0; i < 8; i++) statuses.push((await invitedSignUp(fx, invited, invited, peer)).status);
    expect([statuses[0], statuses.at(-1)]).toEqual([200, 429]);
    const other = await invitedSignUp(fx, "gate-not-invited-8@example.test", invited, peer);
    expect(other.status).toBe(200);
  });

  it.each([
    ["used", "SET accepted_at = now(), accepted_by = invited_by"],
    ["revoked", "SET revoked_at = now()"],
    ["expired", "SET expires_at = now() - interval '1 second'"],
  ])("gives the token of a %s invitation the general limit", async (title, change) => {
    const invited = `gate-own-bucket-${title}@example.test`;
    await plantInvitation(fx, invited, await founderId(fx, `gate-founder-${title}@example.test`));
    await fx.admin((client) => client.query(`UPDATE app.invitations ${change} WHERE email = $1`, [invited]));
    await drainGeneralBucket(fx);
    expect((await invitedSignUp(fx, invited, invited)).status).toBe(429);
  });
});

describe("an instance with no admin yet", () => {
  let fx: Fixture;
  beforeAll(async () => {
    fx = await startFixture({ admin: false });
  });
  afterAll(() => fx.close());

  it("creates no account although the switch is on, and tells the address sign-up is closed", async () => {
    const email = "gate-early-1@example.test";
    expect((await signUp(fx, email)).status).toBe(200);
    expect(await users(fx, email)).toBe(0);
    expect((await fx.mails(email)).map((mail) => mail.template)).toEqual(["signup_closed_notice"]);
  });
});
