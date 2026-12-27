import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addOrganizationMember, seedOrganization, signedUser, unique, userIdOf } from "../support/tenancy.js";
import { type Fixture, startFixture } from "./auth/harness.js";

type User = { id: string; cookie: string };
let fx: Fixture;
let org: string;
let owner: User;
let admin: User;

beforeAll(async () => {
  fx = await startFixture();
  owner = await signedUser(fx, "org-routes-owner");
  org = await seedOrganization(fx, owner.id);
  admin = await signedUser(fx, "org-routes-admin");
  await addOrganizationMember(fx, org, admin.id, "admin");
});
afterAll(() => fx.close());

const base = `/api/v1/organizations`;
const send = (who: User, method: string, path: string, body?: Record<string, unknown>) =>
  fx.request(path, { method, headers: { cookie: who.cookie }, ...(body ? { body } : {}) });
const errorOf = async (answer: Response) => {
  const { error } = (await answer.json()) as { error: { code: string; details?: { reason?: string } } };
  return [answer.status, error.code, error.details?.reason];
};
const rowsOf = async (answer: Response) =>
  ((await answer.json()) as { data: Array<Record<string, unknown>> }).data;
const tokenOf = async (email: string) => {
  const [mail] = await fx.mails(email);
  return String(mail?.link).split("/org-invite#")[1] ?? "";
};

describe("organization invitations over the routes", () => {
  it("an Admin invites, the invitee accepts with the mailed token, and the member list shows the role", async () => {
    const email = `${unique("org-invitee")}@example.test`;
    const invited = await send(admin, "POST", `${base}/${org}/invitations`, { email, org_role: "member" });
    expect(invited.status).toBe(201);
    const pending = await rowsOf(await send(admin, "GET", `${base}/${org}/invitations`));
    expect(pending.map((row) => row.email)).toContain(email);
    // Read before the invitee signs in: the sign-in link is the newest mail of the address afterwards.
    const token = await tokenOf(email);
    const invitee = { id: "", cookie: await fx.signedIn(email) };
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const joined = await send(
      invitee as User,
      "POST",
      `${base.replace("organizations", "organization-invitations")}/accept`,
      { token },
    );
    expect(joined.status).toBe(200);
    const members = await rowsOf(await send(owner, "GET", `${base}/${org}/members`));
    const id = await userIdOf(fx, email);
    expect(members.find((row) => row.user_id === id)).toMatchObject({ org_role: "member" });
    const again = await send(
      invitee as User,
      "POST",
      `${base.replace("organizations", "organization-invitations")}/accept`,
      { token },
    );
    expect(await errorOf(again)).toEqual([410, "invitation_unusable", "used"]);
  });

  it("the organization invitation mail names the person who invited", async () => {
    const email = `${unique("org-mail")}@example.test`;
    await fx.admin((client) =>
      client.query('UPDATE auth."user" SET name = $2 WHERE id = $1', [admin.id, "Inviting Person"]),
    );
    await send(admin, "POST", `${base}/${org}/invitations`, { email, org_role: "member" });
    const queued = await fx.admin(
      async (client) =>
        (await client.query("SELECT vars FROM app.email_outbox WHERE recipient = $1", [email])).rows,
    );
    expect(queued).toEqual([{ vars: expect.objectContaining({ inviterName: "Inviting Person" }) }]);
  });

  it("refuses an Owner invitation and a plain member's list", async () => {
    const asOwner = await send(admin, "POST", `${base}/${org}/invitations`, {
      email: `${unique("nope")}@example.test`,
      org_role: "owner",
    });
    expect(asOwner.status).toBe(400);
    const plain = await signedUser(fx, "org-routes-plain");
    await addOrganizationMember(fx, org, plain.id, "member");
    expect(await errorOf(await send(plain, "GET", `${base}/${org}/members`))).toEqual([
      404,
      "not_found",
      undefined,
    ]);
  });
});

describe("removing a member from an organization over the route", () => {
  it("ends the member's sessions after the commit, and refuses an Admin removing an Owner", async () => {
    const email = `${unique("org-removed")}@example.test`;
    const cookie = await fx.signedIn(email);
    const id = await userIdOf(fx, email);
    await addOrganizationMember(fx, org, id, "member");
    await fx.signedIn(email);
    expect(await fx.sessionCount(email)).toBeGreaterThanOrEqual(2);
    const ownerRemoved = await send(admin, "DELETE", `${base}/${org}/members/${owner.id}`);
    expect(await errorOf(ownerRemoved)).toEqual([403, "forbidden", "owner_not_removable"]);
    const removed = await send(admin, "DELETE", `${base}/${org}/members/${id}`);
    expect(removed.status).toBe(200);
    expect(await fx.sessionCount(email)).toBe(0);
    expect(cookie.length).toBeGreaterThan(0);
  });
});
