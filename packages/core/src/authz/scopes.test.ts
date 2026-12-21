import { describe, expect, it } from "vitest";
import { PERMISSIONS, ROLE_PERMISSIONS } from "./matrix.js";
import {
  effectivePermissions,
  expandScopes,
  permissionsOfScopes,
  SCOPES,
  scopesAddableBy,
} from "./scopes.js";

describe("the scope catalog", () => {
  it("is the closed list the rulings name, and every scope expands to known permission codes", () => {
    expect([...SCOPES].sort()).toEqual(
      [
        "analytics:read",
        "approvals:decide",
        "channels:manage",
        "channels:read",
        "drafts:create",
        "inbox:read",
        "inbox:read_dm",
        "media:read",
        "posts:create",
        "posts:delete",
        "posts:read",
        "posts:schedule",
        "requests:read",
        "webhooks:manage",
      ].sort(),
    );
    for (const scope of SCOPES) {
      for (const code of permissionsOfScopes([scope])) expect(PERMISSIONS).toContain(code);
    }
  });
});

describe("what a scope list expands to", () => {
  it.each([
    ["posts:read never covers channels", ["posts:read"], ["posts.view"]],
    ["channels:read", ["channels:read"], ["channels.view"]],
    [
      "posts:create implies channels:read and drafts:create, which reaches the library",
      ["posts:create"],
      ["channels.view", "library.edit", "posts.edit"],
    ],
    ["posts:schedule implies channels:read", ["posts:schedule"], ["channels.view", "posts.edit"]],
    [
      "drafts:create alone does not imply channels:read, and asks the library code for uploads",
      ["drafts:create"],
      ["library.edit", "posts.edit"],
    ],
    ["posts:delete", ["posts:delete"], ["posts.edit"]],
    ["channels:manage", ["channels:manage"], ["channels.manage"]],
    ["webhooks:manage and requests:read", ["webhooks:manage", "requests:read"], ["developers.manage"]],
    ["inbox:read and inbox:read_dm", ["inbox:read", "inbox:read_dm"], ["inbox.view"]],
    ["analytics:read", ["analytics:read"], ["analytics.view"]],
  ] as const)("%s", (_name, scopes, expected) => {
    expect([...permissionsOfScopes(scopes)].sort()).toEqual([...expected].sort());
  });
});

describe("the scopes a scope list holds", () => {
  it.each([
    [
      "posts:create holds drafts:create and channels:read",
      ["posts:create"],
      ["channels:read", "drafts:create", "posts:create"],
    ],
    ["posts:schedule holds channels:read only", ["posts:schedule"], ["channels:read", "posts:schedule"]],
    ["drafts:create holds nothing more", ["drafts:create"], ["drafts:create"]],
  ] as const)("%s", (_name, scopes, expected) => {
    expect([...expandScopes(scopes)].sort()).toEqual([...expected].sort());
  });
});

describe("a key's effective permission", () => {
  it.each([
    [
      "an Admin creator keeps the scope's codes",
      ["posts:create"],
      ROLE_PERMISSIONS.admin,
      ["channels.view", "library.edit", "posts.edit"],
    ],
    ["a demoted viewer creator loses the edit code", ["posts:create"], ROLE_PERMISSIONS.viewer, []],
    [
      "a viewer keeps what both hold",
      ["posts:read", "analytics:read"],
      ROLE_PERMISSIONS.viewer,
      ["analytics.view", "posts.view"],
    ],
    [
      "an Admin lacks the Owner-only codes, so a scope never reaches them",
      ["webhooks:manage"],
      ROLE_PERMISSIONS.admin,
      ["developers.manage"],
    ],
    ["an Editor holds no developers code", ["webhooks:manage"], ROLE_PERMISSIONS.editor, []],
  ] as const)("%s", (_name, scopes, held, expected) => {
    expect([...effectivePermissions(scopes, held)].sort()).toEqual([...expected].sort());
  });
});

describe("approvals:decide", () => {
  const scope = "approvals:decide";

  it("is in the catalog and asks for the permission to decide approvals and nothing else", () => {
    expect(SCOPES as readonly string[]).toContain(scope);
    expect(permissionsOfScopes([scope] as never)).toEqual(["approval.decide"]);
  });

  it.each([
    [["posts.edit"], []],
    [["approval.decide"], ["approval.decide"]],
  ])("reaches what a creator holding %j holds of it: %j", (held, reaches) => {
    expect([...effectivePermissions([scope] as never, held)]).toEqual(reaches);
  });

  it("is addable by an Owner and an Admin", () => {
    expect(scopesAddableBy("owner") as readonly string[]).toContain(scope);
    expect(scopesAddableBy("admin") as readonly string[]).toContain(scope);
  });
});

describe("posts:delete", () => {
  it.each([
    ["owner", true],
    ["admin", true],
    ["editor", false],
    ["approver", false],
    ["viewer", false],
    ["custom_0123456789abcdef", false],
  ])("may be added by a %s: %s", (role, allowed) => {
    expect(scopesAddableBy(role).includes("posts:delete")).toBe(allowed);
  });

  it("is in no default scope set", () => {
    expect(scopesAddableBy("viewer")).not.toContain("posts:delete");
    expect(scopesAddableBy("owner").filter((scope) => scope !== "posts:delete")).toHaveLength(
      SCOPES.length - 1,
    );
  });
});
