import type { Permission } from "./matrix.js";

// The closed list of scopes a key can carry, each mapped onto the permission codes it needs. The same list is repeated
// in the database check on `api_keys.scopes`; a contract test compares the two.
export const SCOPES = [
  "posts:read",
  "posts:create",
  "posts:schedule",
  "posts:delete",
  "drafts:create",
  "channels:read",
  "channels:manage",
  "webhooks:manage",
  "requests:read",
  "inbox:read",
  "inbox:read_dm",
  "analytics:read",
  "media:read",
  "approvals:decide",
] as const;
export type Scope = (typeof SCOPES)[number];

/** A key holds these; an app a person connects is never offered or given them. */
export const KEY_ONLY_SCOPES: ReadonlySet<string> = new Set<Scope>(["webhooks:manage"]);
export const APP_SCOPES: readonly Scope[] = SCOPES.filter((scope) => !KEY_ONLY_SCOPES.has(scope));

const CODES: Readonly<Record<Scope, readonly Permission[]>> = {
  "posts:read": ["posts.view"],
  "posts:create": ["posts.edit"],
  "posts:schedule": ["posts.edit"],
  "posts:delete": ["posts.edit"],
  "drafts:create": ["posts.edit", "library.edit"],
  "channels:read": ["channels.view"],
  "channels:manage": ["channels.manage"],
  "webhooks:manage": ["developers.manage"],
  "requests:read": ["developers.manage"],
  "inbox:read": ["inbox.view"],
  "inbox:read_dm": ["inbox.view"],
  "analytics:read": ["analytics.view"],
  "media:read": ["library.view"],
  "approvals:decide": ["approval.decide"],
};

// A poster can always see the channels it posts to. Reading posts gives each post's channel name and nothing more: the
// channel list and a channel's details still need channels:read. A key that may create and schedule may also make a
// draft. Both scopes ask for the same permission code, so the database list needs no row.
const IMPLIED: Readonly<Partial<Record<Scope, readonly Scope[]>>> = {
  "posts:create": ["channels:read", "drafts:create"],
  "posts:schedule": ["channels:read"],
};

// No default key holds this scope, and the role of the creator decides who may add it.
const OWNER_OR_ADMIN_ONLY: readonly Scope[] = ["posts:delete"];
const MAY_ADD_ALL: ReadonlySet<string> = new Set(["owner", "admin"]);

/** The scopes with the ones they imply. */
export function expandScopes(scopes: readonly Scope[]): ReadonlySet<Scope> {
  return new Set<Scope>(scopes.flatMap((scope) => [scope, ...(IMPLIED[scope] ?? [])]));
}

/** The permission codes the scopes ask for, implied scopes included, sorted. */
export function permissionsOfScopes(scopes: readonly Scope[]): Permission[] {
  return [...new Set([...expandScopes(scopes)].flatMap((scope) => CODES[scope]))].sort();
}

/** What a key may do in a workspace: the codes its scopes ask for that its creator holds there now. */
export function effectivePermissions(
  scopes: readonly Scope[],
  held: readonly string[],
): ReadonlySet<Permission> {
  const creator = new Set(held);
  return new Set(permissionsOfScopes(scopes).filter((code) => creator.has(code)));
}

export function scopesAddableBy(roleKey: string): readonly Scope[] {
  return MAY_ADD_ALL.has(roleKey) ? SCOPES : SCOPES.filter((scope) => !OWNER_OR_ADMIN_ONLY.includes(scope));
}
