import { describe, expect, it } from "vitest";
import { approvalDb, IP, requestId } from "../support/approval-db.js";
import { digest, type OrgScene, plantOrgScene, plantUser } from "../support/custom-roles-seed.js";
import { asUser } from "../support/members-seed.js";

const t = approvalDb();

const CREATE = "SELECT app.organization_invitation_create($1, $2, $3, interval '1 day', $4, $5, $6) AS id";
const REVOKE = "SELECT app.organization_invitation_revoke($1, $2, $3, $4)";
const ACCEPT = "SELECT app.organization_invitation_accept($1, $2, $3) AS organization_id";

const create = (who: string, org: string, email: string, role: string) =>
  t.exec(asUser(who), CREATE, [org, email, role, digest(), requestId(), IP]);
const accept = (who: string, token: Buffer) => t.exec(asUser(who), ACCEPT, [token, requestId(), IP]);
const plain = (answer: { error?: { code?: string; message?: string } | undefined }) => ({
  code: answer.error?.code,
  message: answer.error?.message,
});

async function invited(o: { role?: string; verified?: boolean; byMember?: boolean } = {}) {
  return t.admin(async (client) => {
    const scene = await plantOrgScene(client);
    const invitee = await plantUser(client, "org-invitee");
    if (o.verified === false)
      await client.query('UPDATE auth."user" SET email_verified = false WHERE id = $1', [invitee.id]);
    const token = digest();
    const id = (
      await client.query(
        `INSERT INTO app.organization_invitations (organization_id, email, org_role, token_hash, invited_by, expires_at)
         VALUES ($1, $2, $3, $4, $5, now() + interval '1 day') RETURNING id`,
        [scene.org, invitee.email, o.role ?? "member", token, o.byMember ? scene.member : scene.admin],
      )
    ).rows[0].id as string;
    return { scene, invitee, token, id };
  });
}

describe("organization invitations: creating and revoking", () => {
  it("an organization Admin invites a member and the row carries the role", async () => {
    const scene: OrgScene = await t.admin(plantOrgScene);
    const made = await create(scene.admin, scene.org, "invited-by-admin@example.test", "member");
    expect(made.error).toBeUndefined();
    const row = (
      await t.rows("SELECT org_role, invited_by FROM app.organization_invitations WHERE id = $1", [
        made.rows[0]?.id,
      ])
    )[0];
    expect(row).toEqual({ org_role: "member", invited_by: scene.admin });
  });

  it.each([
    [
      "a plain member invites anyone",
      "member",
      "member",
      { code: "42501", message: "organization_invitation_create: refused" },
    ],
    [
      "an Admin invites an Owner",
      "admin",
      "owner",
      { code: "SH403", message: "organization_invitation_create: rank too low" },
    ],
    [
      "an Owner invites an Owner (ownership is never invited)",
      "owner",
      "owner",
      { code: "SH403", message: "organization_invitation_create: rank too low" },
    ],
  ] as const)("%s and is refused", async (_title, caller, role, expected) => {
    const scene: OrgScene = await t.admin(plantOrgScene);
    const answer = await create(scene[caller], scene.org, "refused@example.test", role);
    expect(plain(answer)).toEqual(expected);
  });

  it("an Admin of another organization creates and revokes nothing here", async () => {
    const home = await invited();
    const created = await create(home.scene.otherAdmin, home.scene.org, "stranger@example.test", "member");
    const revoked = await t.exec(asUser(home.scene.otherAdmin), REVOKE, [
      home.scene.org,
      home.id,
      requestId(),
      IP,
    ]);
    expect([plain(created), plain(revoked)]).toEqual([
      { code: "42501", message: "organization_invitation_create: refused" },
      { code: "42501", message: "organization_invitation_revoke: refused" },
    ]);
  });
});

describe("organization invitations: the rows of one organization stay in it", () => {
  // The session reaches the organization of its caller; the query names the organization whose rows it wants.
  const rows = (asked: string, sessionOrg: string, who: string) =>
    t.exec(
      { ...asUser(who), organizationId: sessionOrg },
      "SELECT id FROM app.organization_invitations WHERE organization_id = $1",
      [asked],
    );

  it("an Admin of the organization reads its invitations and an Admin of another organization reads none", async () => {
    const home = await invited();
    const own = await rows(home.scene.org, home.scene.org, home.scene.admin);
    const foreign = await rows(home.scene.org, home.scene.otherOrg, home.scene.otherAdmin);
    expect([own.rows.length, foreign.rows.length]).toEqual([1, 0]);
  });

  it("the runtime role cannot read the token digest or write a row directly", async () => {
    const home = await invited();
    const ctx = { ...asUser(home.scene.admin), organizationId: home.scene.org };
    const digestRead = await t.exec(ctx, "SELECT token_hash FROM app.organization_invitations");
    const direct = await t.exec(
      ctx,
      "UPDATE app.organization_invitations SET org_role = 'admin' WHERE id = $1",
      [home.id],
    );
    expect([digestRead.error?.code, direct.error?.code]).toEqual(["42501", "42501"]);
  });
});

describe("organization invitations: accepting", () => {
  it("joins the organization with the role of the row, once", async () => {
    const home = await invited({ role: "admin" });
    const first = await accept(home.invitee.id, home.token);
    expect(first.error).toBeUndefined();
    expect(first.rows[0]?.organization_id).toBe(home.scene.org);
    const held = await t.rows(
      "SELECT org_role FROM app.organization_members WHERE organization_id = $1 AND user_id = $2",
      [home.scene.org, home.invitee.id],
    );
    expect(held).toEqual([{ org_role: "admin" }]);
    const again = await accept(home.invitee.id, home.token);
    expect(plain(again)).toEqual({ code: "SH410", message: "organization_invitation_accept: used" });
  });

  it("refuses an address other than the invited one, and an unverified one", async () => {
    const home = await invited();
    const other = await t.admin((client) => plantUser(client, "someone-else"));
    const unverified = await invited({ verified: false });
    expect(plain(await accept(other.id, home.token))).toEqual({
      code: "SH403",
      message: "organization_invitation_accept: email_mismatch",
    });
    expect(plain(await accept(unverified.invitee.id, unverified.token))).toEqual({
      code: "SH403",
      message: "organization_invitation_accept: email_unverified",
    });
  });

  it("is refused once the inviter no longer holds the organization role to invite with", async () => {
    const home = await invited({ byMember: true });
    const answer = await accept(home.invitee.id, home.token);
    expect(plain(answer)).toEqual({ code: "SH410", message: "organization_invitation_accept: revoked" });
    const members = await t.rows(
      "SELECT 1 FROM app.organization_members WHERE organization_id = $1 AND user_id = $2",
      [home.scene.org, home.invitee.id],
    );
    expect(members.length).toBe(0);
  });

  it("an unknown token is refused as for a workspace invitation, and a revoked one says it was revoked", async () => {
    const home = await invited();
    await t.exec(asUser(home.scene.admin), REVOKE, [home.scene.org, home.id, requestId(), IP]);
    const revoked = await accept(home.invitee.id, home.token);
    const unknown = await accept(home.invitee.id, digest());
    expect(plain(unknown)).toEqual({ code: "42501", message: "organization_invitation_accept: refused" });
    expect(plain(revoked)).toEqual({ code: "SH410", message: "organization_invitation_accept: revoked" });
  });
});
