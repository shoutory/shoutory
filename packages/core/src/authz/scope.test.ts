import { describe, expect, it } from "vitest";
import { type Permission, ROLE_PERMISSIONS, type WorkspaceRole } from "./matrix.js";

// The module is loaded inside the tests so that a missing scope module fails each case with its own reason.
const load = () => import("./scope.js");

const WORKSPACE = "0198c0de-0000-7000-8000-000000000001";
const ORGANIZATION = "0198c0de-0000-7000-8000-000000000002";
const OTHER = "0198c0de-0000-7000-8000-000000000003";
const PRINCIPAL = "0198c0de-0000-7000-8000-000000000004";

// What the database answers for a built-in role: its key and the codes it holds; an unknown key holds none.
const held = (roleKey: string): readonly string[] =>
  Object.hasOwn(ROLE_PERMISSIONS, roleKey) ? ROLE_PERMISSIONS[roleKey as WorkspaceRole] : [];
const rows = (roleKey: string) => [
  { workspace_id: WORKSPACE, organization_id: ORGANIZATION, role_key: roleKey, permissions: held(roleKey) },
  { workspace_id: OTHER, organization_id: ORGANIZATION, role_key: "owner", permissions: held("owner") },
];

describe("mintScope", () => {
  it.each<[string, string, Permission | undefined, "granted" | "forbidden"]>([
    ["editor", "posts.edit", "posts.edit", "granted"],
    ["editor", "settings.manage", "settings.manage", "forbidden"],
    ["viewer", "no permission asked (membership only)", undefined, "granted"],
    ["admin", "settings.manage", "settings.manage", "granted"],
    ["admin", "workspace.danger", "workspace.danger", "forbidden"],
    ["owner", "workspace.danger", "workspace.danger", "granted"],
    ["custom-role", "posts.view", "posts.view", "forbidden"],
  ])("a %s asking for %s is %s", async (roleKey, _label, permission, expected) => {
    const { mintScope } = await load();
    expect(mintScope(rows(roleKey), PRINCIPAL, WORKSPACE, permission).kind).toBe(expected);
  });

  it.each([
    ["a workspace the caller does not reach", rows("owner"), crypto.randomUUID()],
    ["no resolved rows at all", [], WORKSPACE],
  ])("%s is not_found, never forbidden", async (_label, resolved, target) => {
    const { mintScope } = await load();
    expect(mintScope(resolved, PRINCIPAL, target, "posts.view").kind).toBe("not_found");
  });

  it.each(["owner", "admin", "editor", "approver", "viewer", "custom-role"])(
    "a granted scope of a %s carries that role's permission set, and an unknown role holds none",
    async (roleKey) => {
      const { mintScope } = await load();
      const { ROLE_PERMISSIONS } = await import("./matrix.js");
      const result = mintScope(rows(roleKey), PRINCIPAL, WORKSPACE);
      if (result.kind !== "granted") throw new Error("expected a grant");
      const known = Object.hasOwn(ROLE_PERMISSIONS, roleKey);
      const expected = known ? ROLE_PERMISSIONS[roleKey as keyof typeof ROLE_PERMISSIONS] : [];
      expect([...result.scope.permissions].sort()).toEqual([...expected].sort());
    },
  );
});

describe("mintScope reads the codes the database returned", () => {
  it.each<[string, string, string[], Permission, "granted" | "forbidden"]>([
    [
      "a custom role is granted a code in its array",
      "custom_0a1b2c",
      ["posts.view", "library.view"],
      "library.view",
      "granted",
    ],
    [
      "a custom role is refused a code outside its array",
      "custom_0a1b2c",
      ["posts.view", "library.view"],
      "posts.edit",
      "forbidden",
    ],
    [
      "a row keyed editor is refused what its own array lacks (the key never selects a matrix)",
      "editor",
      ["posts.view"],
      "posts.edit",
      "forbidden",
    ],
    [
      "a row keyed viewer is granted what its own array holds",
      "viewer",
      ["posts.view", "settings.manage"],
      "settings.manage",
      "granted",
    ],
  ])("%s", async (_title, roleKey, permissions, asked, expected) => {
    const { mintScope } = await load();
    const resolved = [
      { workspace_id: WORKSPACE, organization_id: ORGANIZATION, role_key: roleKey, permissions },
    ];
    const result = mintScope(resolved, PRINCIPAL, WORKSPACE, asked);
    expect(result.kind).toBe(expected);
    if (result.kind === "granted")
      expect([...result.scope.permissions].sort()).toEqual([...permissions].sort());
  });

  it("a granted scope names the workspace and its organization taken from the resolved row", async () => {
    const { mintScope } = await load();
    const result = mintScope(rows("editor"), PRINCIPAL, WORKSPACE, "posts.edit");
    if (result.kind !== "granted") throw new Error("expected a grant");
    expect(result.scope).toMatchObject({ workspaceId: WORKSPACE, organizationId: ORGANIZATION });
  });
});
