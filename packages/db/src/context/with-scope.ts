import type { Permission } from "@shoutory/core/authz";
import { type AuthorizedScope, mintScope, type ResolvedAccess } from "@shoutory/core/authz/scope";
import type { Pool } from "pg";
import { type TenantTx, withTenant } from "./with-tenant.js";

// A denial rolls the transaction back, so the handler never holds a connection that is wider than its scope.

export interface ScopeRequest {
  readonly target: string;
  /** Absent: membership alone grants. */
  readonly permission?: Permission;
  /** Set only for a method that changes data: the one workspace the transaction may write. */
  readonly write: boolean;
}

export type ScopeDenial =
  | "not_found"
  | "forbidden"
  | "invalid"
  | "limit_reached"
  | "archived"
  | "deletion_pending";
export type ScopeResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly denial: ScopeDenial };

class Denied extends Error {
  constructor(readonly denial: ScopeDenial) {
    super(`scope denied: ${denial}`);
  }
}

// The definer's own refusals are answers to the caller, not defects; any other state stays an error.
const DEFINER_DENIALS: Readonly<Record<string, ScopeDenial>> = {
  "42501": "not_found",
  "22023": "invalid",
  "54000": "limit_reached",
};

const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// The whole set when no workspace is named, else only that workspace.
async function resolveAccess(tx: TenantTx, workspaceId?: string): Promise<ResolvedAccess[]> {
  try {
    const found =
      workspaceId === undefined
        ? await tx.query<ResolvedAccess>(
            "SELECT workspace_id, organization_id, role_key, permissions FROM app.resolve_workspace_access()",
          )
        : await tx.query<ResolvedAccess>(
            "SELECT workspace_id, organization_id, role_key, permissions FROM app.resolve_workspace_access_one($1::uuid)",
            [workspaceId],
          );
    return found.rows;
  } catch (error) {
    const state = (error as { code?: unknown }).code;
    const denial = typeof state === "string" ? DEFINER_DENIALS[state] : undefined;
    if (denial) throw new Denied(denial);
    throw error;
  }
}

async function setReach(
  tx: TenantTx,
  organizationId: string,
  workspaceIds: readonly string[],
  writeWorkspaceId: string,
): Promise<void> {
  await tx.query(
    `SELECT set_config('app.organization_id', $1, true), set_config('app.workspace_ids', $2, true),
            set_config('app.write_workspace_id', $3, true)`,
    [organizationId, `{${workspaceIds.join(",")}}`, writeWorkspaceId],
  );
}

async function narrow(tx: TenantTx, scope: AuthorizedScope, write: boolean): Promise<void> {
  await setReach(tx, scope.organizationId, [scope.workspaceId], write ? scope.workspaceId : "");
  if (!write) return;
  const found = await tx.query<{ deleting: boolean }>(
    "SELECT deletion_requested_at IS NOT NULL AS deleting FROM app.workspaces WHERE id = $1 AND archived_at IS NOT NULL",
    [scope.workspaceId],
  );
  if (found.rowCount) throw new Denied(found.rows[0]?.deleting ? "deletion_pending" : "archived");
}

/** The reachable, active workspaces of one organization with the role the caller holds in each. */
export interface OrganizationScope {
  readonly principalId: string;
  readonly organizationId: string;
  readonly workspaces: readonly {
    readonly workspace_id: string;
    readonly role_key: string;
    readonly permissions: readonly string[];
  }[];
}

const ORG_ADMIN_ROLES = new Set(["owner", "admin"]);

// The organization row and the caller's own membership are read only after the reach is set to the caller's own
// workspaces; a caller with no reach and no membership gets the same answer as an absent organization.
async function enterOrganization(
  tx: TenantTx,
  principalId: string,
  organizationId: string,
): Promise<OrganizationScope> {
  const reached = (await resolveAccess(tx)).filter((row) => row.organization_id === organizationId);
  await setReach(
    tx,
    organizationId,
    reached.map((row) => row.workspace_id),
    "",
  );
  const org = await tx.query<{ type: string; org_role: string | null }>(
    `SELECT o.type, (SELECT m.org_role FROM app.organization_members AS m
        WHERE m.organization_id = o.id AND m.user_id = $2) AS org_role
       FROM app.organizations AS o WHERE o.id = $1`,
    [organizationId, principalId],
  );
  const found = org.rows[0];
  if (!found || found.type === "personal") throw new Denied("not_found");
  const live = await tx.query<{ id: string }>(
    "SELECT id FROM app.workspaces WHERE archived_at IS NULL AND deletion_requested_at IS NULL",
  );
  const active = new Set(live.rows.map((row) => row.id));
  const workspaces = reached.filter((row) => active.has(row.workspace_id));
  const admin = found.org_role !== null && ORG_ADMIN_ROLES.has(found.org_role);
  if (!admin && workspaces.length < 2) throw new Denied("not_found");
  await setReach(
    tx,
    organizationId,
    workspaces.map((row) => row.workspace_id),
    "",
  );
  return {
    principalId,
    organizationId,
    workspaces: workspaces.map(({ workspace_id, role_key, permissions }) => ({
      workspace_id,
      role_key,
      permissions,
    })),
  };
}

/**
 * A transaction over the caller's reachable, active workspaces of one organization with no write workspace, so row
 * security refuses a write to any of them. It opens for an organization Owner or Admin and for a member who reaches
 * more than one workspace there; anything else, and an organization that does not exist, is the same `not_found`.
 */
export async function withOrganization<T>(
  pool: Pool,
  principalId: string,
  organizationId: string,
  run: (tx: TenantTx, scope: OrganizationScope) => Promise<T>,
): Promise<ScopeResult<T>> {
  try {
    const value = await withTenant(pool, { principalKind: "user", principalId }, async (tx) =>
      run(tx, await enterOrganization(tx, principalId, organizationId)),
    );
    return { ok: true, value };
  } catch (error) {
    if (error instanceof Denied) return { ok: false, denial: error.denial };
    throw error;
  }
}

export function withUser<T>(pool: Pool, principalId: string, run: (tx: TenantTx) => Promise<T>): Promise<T> {
  return withTenant(pool, { principalKind: "user", principalId }, run);
}

export async function withScope<T>(
  pool: Pool,
  principalId: string,
  request: ScopeRequest,
  run: (tx: TenantTx, scope: AuthorizedScope) => Promise<T>,
): Promise<ScopeResult<T>> {
  if (!CANONICAL_UUID.test(request.target)) return { ok: false, denial: "not_found" };
  try {
    const value = await withTenant(pool, { principalKind: "user", principalId }, async (tx) => {
      const rows = await resolveAccess(tx, request.target);
      const minted = mintScope(rows, principalId, request.target, request.permission);
      if (minted.kind !== "granted") throw new Denied(minted.kind);
      await narrow(tx, minted.scope, request.write);
      return run(tx, minted.scope);
    });
    return { ok: true, value };
  } catch (error) {
    if (error instanceof Denied) return { ok: false, denial: error.denial };
    throw error;
  }
}
