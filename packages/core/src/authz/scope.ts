import { PERMISSIONS, type Permission } from "./matrix.js";

// The brand symbol is never exported, so the only way to hold a scope is to get it from `mintScope`.

declare const scopeBrand: unique symbol;

export interface AuthorizedScope {
  readonly [scopeBrand]: true;
  readonly principalId: string;
  readonly workspaceId: string;
  readonly organizationId: string;
  readonly permissions: ReadonlySet<Permission>;
}

/** What the database answers for one workspace the caller reaches: the role's key and the codes it holds. */
export interface ResolvedAccess {
  readonly workspace_id: string;
  readonly organization_id: string;
  readonly role_key: string;
  readonly permissions: readonly string[];
}

export type MintResult =
  | { readonly kind: "granted"; readonly scope: AuthorizedScope }
  | { readonly kind: "not_found" }
  | { readonly kind: "forbidden" };

const KNOWN: ReadonlySet<string> = new Set(PERMISSIONS);

// The codes come from the database row, never from the role's name; a code this build does not know is dropped.
function permissionsOf(codes: readonly string[]): ReadonlySet<Permission> {
  return new Set(codes.filter((code): code is Permission => KNOWN.has(code)));
}

// A workspace outside the resolved rows is `not_found`, so the caller cannot learn it exists. Without a permission any
// resolved row grants (membership only).
export function mintScope(
  rows: readonly ResolvedAccess[],
  principalId: string,
  target: string,
  permission?: Permission,
): MintResult {
  const row = rows.find((candidate) => candidate.workspace_id === target);
  if (!row) return { kind: "not_found" };
  const permissions = permissionsOf(row.permissions);
  if (permission !== undefined && !permissions.has(permission)) return { kind: "forbidden" };
  const scope = {
    principalId,
    workspaceId: row.workspace_id,
    organizationId: row.organization_id,
    permissions,
  } as AuthorizedScope;
  return { kind: "granted", scope };
}
