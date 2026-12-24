import { describe, expect, it } from "vitest";
import { approvalDb, IP, requestId } from "../support/approval-db.js";
import { digest, plantOrgScene } from "../support/custom-roles-seed.js";
import { asUser } from "../support/members-seed.js";

const t = approvalDb();

const MEMBERS = "SELECT * FROM app.organization_member_list($1, $2, $3)";
const INVITATIONS = "SELECT * FROM app.organization_invitation_list($1, $2, $3)";

describe("the organization member and invitation lists", () => {
  it("name every member with the role in the organization, in key order, to an Admin", async () => {
    const scene = await t.admin(plantOrgScene);
    const answer = await t.exec(asUser(scene.admin), MEMBERS, [scene.org, 10, null]);
    expect(answer.error).toBeUndefined();
    expect(answer.rows.map((row) => [row.user_id, row.org_role]).sort()).toEqual(
      [
        [scene.owner, "owner"],
        [scene.admin, "admin"],
        [scene.member, "member"],
      ].sort(),
    );
    expect(answer.rows.every((row) => typeof row.name === "string" && row.name.length > 0)).toBe(true);
    const ids = answer.rows.map((row) => row.user_id as string);
    expect(ids).toEqual([...ids].sort());
  });

  it("page by key and refuse a limit outside 1 to 100", async () => {
    const scene = await t.admin(plantOrgScene);
    const first = await t.exec(asUser(scene.owner), MEMBERS, [scene.org, 2, null]);
    const next = await t.exec(asUser(scene.owner), MEMBERS, [scene.org, 2, first.rows[1]?.user_id]);
    expect([first.rows.length, next.rows.length]).toEqual([2, 1]);
    const bad = await t.exec(asUser(scene.owner), MEMBERS, [scene.org, 101, null]);
    expect(bad.error?.code).toBe("22023");
  });
});

describe("who the organization lists refuse, and what the invitation list holds", () => {
  it.each([
    ["a plain member", "member"],
    ["an Admin of another organization", "otherAdmin"],
  ] as const)("refuse %s alike", async (_title, who) => {
    const scene = await t.admin(plantOrgScene);
    const members = await t.exec(asUser(scene[who]), MEMBERS, [scene.org, 10, null]);
    const invitations = await t.exec(asUser(scene[who]), INVITATIONS, [scene.org, 10, null]);
    expect([members.error?.code, members.error?.message]).toEqual([
      "42501",
      "organization_member_list: refused",
    ]);
    expect([invitations.error?.code, invitations.error?.message]).toEqual([
      "42501",
      "organization_invitation_list: refused",
    ]);
  });

  it("list the invitations neither used nor withdrawn, expired ones too, without a token digest", async () => {
    const scene = await t.admin(plantOrgScene);
    const made = await t.exec(
      asUser(scene.admin),
      "SELECT app.organization_invitation_create($1, $2, 'member', interval '1 day', $3, $4, $5) AS id",
      [scene.org, "listed@example.test", digest(), requestId(), IP],
    );
    const ended = await t.exec(
      asUser(scene.admin),
      "SELECT app.organization_invitation_create($1, $2, 'billing', interval '1 day', $3, $4, $5) AS id",
      [scene.org, "ended@example.test", digest(), requestId(), IP],
    );
    await t.exec(asUser(scene.admin), "SELECT app.organization_invitation_revoke($1, $2, $3, $4)", [
      scene.org,
      ended.rows[0]?.id,
      requestId(),
      IP,
    ]);
    await t.admin((c) =>
      c.query(
        "UPDATE app.organization_invitations SET expires_at = now() - interval '1 minute' WHERE id = $1",
        [made.rows[0]?.id],
      ),
    );
    const listed = await t.exec(asUser(scene.owner), INVITATIONS, [scene.org, 10, null]);
    expect(listed.rows).toEqual([
      expect.objectContaining({ id: made.rows[0]?.id, email: "listed@example.test", org_role: "member" }),
    ]);
    expect(Object.keys(listed.rows[0] ?? {}).sort()).toEqual(["email", "expires_at", "id", "org_role"]);
  });
});
