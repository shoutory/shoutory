import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OidcSim, SIM_CLIENT_SECRET } from "../../support/oidc-sim.js";
import { addOrganizationMember, signedUser, unique } from "../../support/tenancy.js";
import { type Fixture, startFixture } from "./harness.js";
import { attempt, company, currentNumber } from "./sso-support.js";

const sim = await new OidcSim().ready();
let fx: Fixture;

beforeAll(async () => {
  fx = await startFixture({ ssoFetch: sim.fetch, secrets: [SIM_CLIENT_SECRET] });
  await fx.signedIn("instance-owner-sso-hand@example.test");
});
afterAll(() => fx.close());

const roleOf = (email: string, org: string) =>
  fx.admin(
    async (client) =>
      (
        await client.query(
          `SELECT m.org_role, m.org_role_manual FROM app.organization_members m
             JOIN auth."user" u ON u.id = m.user_id WHERE u.email = $1 AND m.organization_id = $2`,
          [email, org],
        )
      ).rows[0],
  );

// A person who joined by invitation holds the role the Owner chose; the provider's groups never move it.
describe("a role the Owner chose by invitation", () => {
  it("is kept when the person later signs in through the provider with a group that maps to Admin", async () => {
    const co = await company(fx, { admin: true });
    await fx.admin((client) =>
      client.query(
        "INSERT INTO app.sso_group_mappings (organization_id, idp_group, role_key) VALUES ($1, 'admins', 'admin')",
        [co.org],
      ),
    );
    const owner = await signedUser(fx, "sso-hand-owner");
    await addOrganizationMember(fx, co.org, owner.id, "owner");
    const email = `${unique("hand")}@${co.domain}`;
    const invited = await fx.request(`/api/v1/organizations/${co.org}/invitations`, {
      method: "POST",
      headers: { cookie: owner.cookie },
      body: { email, org_role: "billing" },
    });
    const [mail] = await fx.mails(email);
    const token = String(mail?.link).split("/org-invite/")[1] ?? "";
    const cookie = await fx.signedIn(email);
    const accepted = await fx.request("/api/v1/organization-invitations/accept", {
      method: "POST",
      headers: { cookie },
      body: { token },
    });
    const grant = { sub: `sub-${currentNumber()}`, email, claims: { groups: ["admins"] } };
    await attempt(fx, sim, email, { grant });
    expect([invited.status, accepted.status, await roleOf(email, co.org)]).toEqual([
      201,
      200,
      { org_role: "billing", org_role_manual: true },
    ]);
  });
});
