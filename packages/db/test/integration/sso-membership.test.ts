import { describe, expect, it } from "vitest";
import { approvalDb } from "../support/approval-db.js";
import { plantUser } from "../support/custom-roles-seed.js";
import { IP, ownerCtx, plantProvider, plantSsoScene, requestId, type SsoScene } from "../support/sso-seed.js";

const t = approvalDb();

const APPLY = "SELECT app.sso_membership_apply($1, $2, $3::text[])";
const MAP = "SELECT app.sso_mapping_set($1, $2, $3, $4, $5)";

interface World {
  s: SsoScene;
  provider: string;
}

async function world(adminMapping = false): Promise<World> {
  return t.admin(async (client) => {
    const s = await plantSsoScene(client);
    return { s, provider: await plantProvider(client, s.org, { adminMapping }) };
  });
}

const apply = (w: World, userId: string, groups: string[]) =>
  t.exec(null, APPLY, [w.provider, userId, groups], "auth");
// A call that must work: an answer with an error fails the test at once, so a missing definer never reads as "unchanged".
const applyOk = async (w: World, userId: string, groups: string[]) => {
  const answer = await apply(w, userId, groups);
  expect(answer.error).toBeUndefined();
  return answer;
};
const roleOf = async (w: World, userId: string) =>
  (
    await t.rows(
      "SELECT org_role FROM app.organization_members WHERE organization_id = $1 AND user_id = $2",
      [w.s.org, userId],
    )
  )[0]?.org_role;
const map = (w: World, group: string, role: string) =>
  t.exec(ownerCtx(w.s.owner), MAP, [w.s.org, group, role, requestId(), IP]);

describe("a first sign-in", () => {
  it("makes an organization member with no workspace and no instance ownership", async () => {
    const w = await world();
    const answer = await apply(w, w.s.stranger.id, []);
    const workspaces = await t.rows(
      "SELECT count(*)::int AS n FROM app.workspace_members WHERE user_id = $1",
      [w.s.stranger.id],
    );
    const admins = await t.rows("SELECT count(*)::int AS n FROM app.instance_admins");
    expect(answer.error).toBeUndefined();
    expect(await roleOf(w, w.s.stranger.id)).toBe("member");
    expect([workspaces[0]?.n, admins[0]?.n]).toEqual([0, 0]);
  });
});

describe("group mapping", () => {
  it("never changes an Owner, whatever the groups say", async () => {
    const w = await world(true);
    await map(w, "staff", "member");
    await map(w, "root", "admin");
    await applyOk(w, w.s.owner, ["staff", "root"]);
    expect(await roleOf(w, w.s.owner)).toBe("owner");
  });

  it("never gives Owner: a mapping to owner is refused", async () => {
    const w = await world(true);
    const refused = await map(w, "root", "owner");
    expect(refused.error?.code).toBe("22023");
  });

  it("gives Admin only while the Owner switch is on", async () => {
    const off = await world(false);
    const refusedOff = await map(off, "ops", "admin");
    const on = await world(true);
    const allowedOn = await map(on, "ops", "admin");
    expect([refusedOff.error?.code, allowedOn.error]).toEqual(["SH403", undefined]);
  });
});

describe("group mapping: how it is applied", () => {
  it("applies at every sign-in and moves a member between the mapped roles", async () => {
    const w = await world(true);
    await map(w, "ops", "admin");
    await map(w, "billing-team", "billing");
    await applyOk(w, w.s.stranger.id, ["ops"]);
    const first = await roleOf(w, w.s.stranger.id);
    await applyOk(w, w.s.stranger.id, ["billing-team"]);
    const second = await roleOf(w, w.s.stranger.id);
    await applyOk(w, w.s.stranger.id, []);
    expect([first, second, await roleOf(w, w.s.stranger.id)]).toEqual(["admin", "billing", "member"]);
  });

  it("does not overwrite a role someone set by hand", async () => {
    const w = await world(true);
    await map(w, "staff", "member");
    await t.admin((c) =>
      c.query(
        "UPDATE app.organization_members SET org_role = 'billing', org_role_manual = true WHERE organization_id = $1 AND user_id = $2",
        [w.s.org, w.s.member],
      ),
    );
    await applyOk(w, w.s.member, ["staff"]);
    expect(await roleOf(w, w.s.member)).toBe("billing");
  });

  it("applies the groups of the provider's organization only", async () => {
    const w = await world(true);
    const stranger = await t.admin((c) => plantUser(c, "sso-elsewhere"));
    await t.admin((c) =>
      c.query(
        "INSERT INTO app.sso_group_mappings (organization_id, idp_group, role_key) VALUES ($1, 'ops', 'admin')",
        [w.s.otherOrg],
      ),
    );
    await applyOk(w, stranger.id, ["ops"]);
    expect(await roleOf(w, stranger.id)).toBe("member");
  });

  it("fails closed on more than 100 groups and leaves the member as they were", async () => {
    const w = await world(true);
    await map(w, "g0", "admin");
    const groups = Array.from({ length: 101 }, (_unused, index) => `g${index}`);
    const refused = await apply(w, w.s.stranger.id, groups);
    expect(refused.error?.code).toBe("22023");
    expect(await roleOf(w, w.s.stranger.id)).toBeUndefined();
  });
});

describe("the people of other organizations", () => {
  it("a sign-in through one organization's provider touches no member row of another", async () => {
    const w = await world();
    await applyOk(w, w.s.otherOwner, []);
    const rows = await t.rows(
      "SELECT organization_id, org_role FROM app.organization_members WHERE user_id = $1 AND organization_id = $2",
      [w.s.otherOwner, w.s.otherOrg],
    );
    expect(rows).toEqual([{ organization_id: w.s.otherOrg, org_role: "owner" }]);
  });
});
