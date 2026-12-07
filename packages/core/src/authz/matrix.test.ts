import { describe, expect, it } from "vitest";

const load = () => import("./matrix.js");

describe("the permission matrix", () => {
  it("lists the owner-only codes once, and Admin lacks exactly those", async () => {
    const { ADMIN_LACKS, PERMISSIONS, ROLE_PERMISSIONS } = await load();
    expect([...ADMIN_LACKS].sort()).toEqual([
      "keys.auto_approve",
      "publish.override",
      "sso.manage",
      "workspace.danger",
    ]);
    expect(PERMISSIONS.filter((code) => !ROLE_PERMISSIONS.admin.includes(code)).sort()).toEqual(
      [...ADMIN_LACKS].sort(),
    );
  });

  it.each([
    ["owner", true],
    ["admin", true],
    ["editor", false],
    ["approver", false],
    ["viewer", false],
  ] as const)("a %s holds portal.manage and share.manage: %s", async (role, holds) => {
    const { PERMISSIONS, ROLE_PERMISSIONS } = await load();
    expect(PERMISSIONS).toEqual(expect.arrayContaining(["portal.manage", "share.manage"]));
    const held = ROLE_PERMISSIONS[role] as readonly string[];
    expect([held.includes("portal.manage"), held.includes("share.manage")]).toEqual([holds, holds]);
  });

  it.each([
    ["owner", true],
    ["admin", true],
    ["editor", false],
    ["approver", false],
    ["viewer", false],
  ] as const)("a %s holds branding.manage: %s", async (role, holds) => {
    const { ADMIN_LACKS, PERMISSIONS, ROLE_PERMISSIONS } = await load();
    expect(PERMISSIONS).toContain("branding.manage");
    expect(ADMIN_LACKS).not.toContain("branding.manage");
    expect((ROLE_PERMISSIONS[role] as readonly string[]).includes("branding.manage")).toBe(holds);
  });

  it.each([
    ["owner", true],
    ["admin", true],
    ["editor", false],
    ["approver", false],
    ["viewer", false],
  ] as const)("a %s holds data.export: %s, and an Admin is not refused it", async (role, holds) => {
    const { ADMIN_LACKS, PERMISSIONS, ROLE_PERMISSIONS } = await load();
    expect(PERMISSIONS).toContain("data.export");
    expect(ADMIN_LACKS).not.toContain("data.export");
    expect((ROLE_PERMISSIONS[role] as readonly string[]).includes("data.export")).toBe(holds);
  });
});
