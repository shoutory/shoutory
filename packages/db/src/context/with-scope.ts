import type { Permission } from "@shoutory/core/authz";
import { type AuthorizedScope, mintScope, type ResolvedAccess } from "@shoutory/core/authz/scope";
import { effectivePermissions, type Scope } from "@shoutory/core/authz/scopes";
import type { Pool, QueryResultRow } from "pg";
import { type TenantCtx, type TenantTx, withTenant } from "./with-tenant.js";

// A denial rolls the transaction back, so the handler never holds a connection that is wider than its scope.

export interface ScopeRequest {
  readonly target: string;
  /** Absent: membership alone grants. */
  readonly permission?: Permission;
  /** Set only for a method that changes data: the one workspace the transaction may write. */
  readonly write: boolean;
}

export type ScopeDenial =
  "not_found" | "forbidden" | "invalid" | "limit_reached" | "archived" | "deletion_pending";
export type ScopeResult<T> =
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly denial: ScopeDenial };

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

type WorkspaceState = "active" | "archived" | "deletion_pending";

async function askDefiner<R extends QueryResultRow>(
  tx: TenantTx,
  text: string,
  values?: unknown[],
): Promise<R[]> {
  try {
    return (await tx.query<R>(text, values)).rows;
  } catch (error) {
    const state = (error as { code?: unknown }).code;
    const denial = typeof state === "string" ? DEFINER_DENIALS[state] : undefined;
    if (denial) throw new Denied(denial);
    throw error;
  }
}

// The access answer and the reach are one statement. The reach comes from the definer's row alone, so a caller that is
// not a member gets no row and sets nothing; the `set_config` texts it returns are discarded.
const RESOLVE_ONE = `SELECT r.workspace_id, r.organization_id, r.role_key, r.permissions, r.workspace_state,
  set_config('app.organization_id', r.organization_id::text, true),
  set_config('app.workspace_ids', '{' || r.workspace_id::text || '}', true),
  set_config('app.write_workspace_id', CASE WHEN $2::boolean THEN r.workspace_id::text ELSE '' END, true)
  FROM app.resolve_workspace_access_one($1::uuid) AS r`;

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

/**
 * Which of the asked origins an active approval policy covers, for each workspace that has any. The ids are the
 * caller's own, from its list of workspaces and never from input: the reach is set to them, with no write workspace.
 */
export async function coveredOrigins(
  tx: TenantTx,
  workspaceIds: readonly string[],
  asked: readonly string[],
): Promise<ReadonlyMap<string, readonly string[]>> {
  if (workspaceIds.length === 0) return new Map();
  await setReach(tx, "", workspaceIds, "");
  const found = await tx.query<{ workspace_id: string; origins: string[] }>(
    `SELECT p.workspace_id, array_agg(DISTINCT o.origin) AS origins
       FROM app.approval_policies AS p
       JOIN unnest($2::text[]) AS o(origin) ON p.covered_origins IS NULL OR o.origin = ANY (p.covered_origins)
      WHERE p.active AND p.workspace_id = ANY ($1::uuid[])
      GROUP BY p.workspace_id`,
    [workspaceIds, asked],
  );
  return new Map(found.rows.map((row) => [row.workspace_id, row.origins]));
}

/**
 * Sets the reach to workspaces of one organization with no write workspace. The ids are the caller's own, from its list
 * of workspaces and never from input.
 */
export async function reachListed(
  tx: TenantTx,
  organizationId: string,
  workspaceIds: readonly string[],
): Promise<void> {
  await setReach(tx, organizationId, workspaceIds, "");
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
  const everything = await askDefiner<ResolvedAccess>(
    tx,
    "SELECT workspace_id, organization_id, role_key, permissions FROM app.resolve_workspace_access()",
  );
  const reached = everything.filter((row) => row.organization_id === organizationId);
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

type Narrow = (held: readonly string[]) => readonly string[];

async function enterScope<T>(
  pool: Pool,
  ctx: TenantCtx,
  narrow: Narrow,
  request: ScopeRequest,
  run: (tx: TenantTx, scope: AuthorizedScope) => Promise<T>,
): Promise<ScopeResult<T>> {
  if (!CANONICAL_UUID.test(request.target)) return { ok: false, denial: "not_found" };
  const principalId = ctx.principalId as string;
  try {
    const value = await withTenant(pool, ctx, async (tx) => {
      const [row] = await askDefiner<ResolvedAccess & { workspace_state: WorkspaceState }>(tx, RESOLVE_ONE, [
        request.target,
        request.write,
      ]);
      if (!row) throw new Denied("not_found");
      const held = { ...row, permissions: narrow(row.permissions) };
      const minted = mintScope([held], principalId, request.target, request.permission);
      if (minted.kind !== "granted") throw new Denied(minted.kind);
      if (request.write && row.workspace_state !== "active") throw new Denied(row.workspace_state);
      return run(tx, minted.scope);
    });
    return { ok: true, value };
  } catch (error) {
    if (error instanceof Denied) return { ok: false, denial: error.denial };
    throw error;
  }
}

export function withScope<T>(
  pool: Pool,
  principalId: string,
  request: ScopeRequest,
  run: (tx: TenantTx, scope: AuthorizedScope) => Promise<T>,
): Promise<ScopeResult<T>> {
  return enterScope(pool, { principalKind: "user", principalId }, (held) => held, request, run);
}

/**
 * The same transaction for an API key: the database answers with its creator's live access to a workspace of the key's
 * list, and what the key may do there is that access narrowed to the codes its scopes ask for. A workspace outside the
 * list is `not_found`.
 */
export function withKeyScope<T>(
  pool: Pool,
  key: {
    readonly kind: "api_key" | "oauth_client";
    readonly keyId: string;
    readonly scopes: readonly Scope[];
  },
  request: ScopeRequest,
  run: (tx: TenantTx, scope: AuthorizedScope) => Promise<T>,
): Promise<ScopeResult<T>> {
  const ctx: TenantCtx = { principalKind: "service", serviceKind: key.kind, principalId: key.keyId };
  const narrow: Narrow = (held) => [...effectivePermissions(key.scopes, held)];
  return enterScope(pool, ctx, narrow, request, run);
}
