import { createHash, randomUUID } from "node:crypto";
import type { Client, Pool, PoolClient } from "pg";
import type { TenantCtx } from "../../src/context/with-tenant.js";
import type { Answer } from "./approval-db.js";
import type { Step } from "./approval-seed.js";
import { OA, U } from "./members-seed.js";
import { openTx } from "./race.js";

// Plants the portal tables by plain SQL as the superuser, so no feature code is involved.

export async function plantContact(
  admin: Client,
  ws: string,
  o: { email?: string; status?: string } = {},
): Promise<string> {
  return (
    await admin.query(
      `INSERT INTO app.portal_contacts (workspace_id, email, display_name, locale, status)
       VALUES ($1, $2, 'portal-reviewer', 'en', $3) RETURNING id`,
      [ws, o.email ?? `reviewer-${randomUUID()}@example.test`, o.status ?? "active"],
    )
  ).rows[0].id as string;
}

export type GrantState = "live" | "revoked" | "expired";
export interface Item {
  post: string;
  version: string;
}

// The item rows carry the same expiry and revocation as the grant, as the issue and revoke definers keep them.
export async function plantGrant(
  admin: Client,
  ws: string,
  contact: string,
  o: { scope?: string; items?: Item[]; state?: GrantState; device?: Buffer } = {},
): Promise<{ grant: string; device: Buffer }> {
  const state = o.state ?? "live";
  const device = o.device ?? createHash("sha256").update(`device-${randomUUID()}`).digest();
  const expires = state === "expired" ? "now() - interval '1 hour'" : "now() + interval '14 days'";
  const revoked = state === "revoked" ? "now()" : "NULL";
  const grant = (
    await admin.query(
      `INSERT INTO app.portal_grants (workspace_id, portal_contact_id, scope, expires_at, revoked_at, created_by,
         token_hash, device_cookie_hash)
       VALUES ($1, $2, $3, ${expires}, ${revoked}, $4, $5, $6) RETURNING id`,
      [
        ws,
        contact,
        o.scope ?? "items",
        U.admin,
        createHash("sha256").update(`token-${randomUUID()}`).digest(),
        device,
      ],
    )
  ).rows[0].id as string;
  for (const item of o.items ?? []) {
    await admin.query(
      `INSERT INTO app.client_review_items (workspace_id, grant_id, post_id, version_id, expires_at, revoked_at)
       VALUES ($1, $2, $3, $4, ${expires}, ${revoked})`,
      [ws, grant, item.post, item.version],
    );
  }
  return { grant, device };
}

export interface PortalPlan {
  step_no: number;
  kind: "portal";
  min_approvals: number;
  contacts: string[];
}

export async function plantPortalPolicy(
  admin: Client,
  ws: string,
  contacts: string[],
  min = 1,
): Promise<{ policy: string; plan: Step[] }> {
  const policy = (
    await admin.query("INSERT INTO app.approval_policies (workspace_id) VALUES ($1) RETURNING id", [ws])
  ).rows[0].id as string;
  const step = (
    await admin.query(
      `INSERT INTO app.approval_policy_steps (workspace_id, policy_id, step_no, kind, min_approvals)
       VALUES ($1, $2, 1, 'portal', $3) RETURNING id`,
      [ws, policy, min],
    )
  ).rows[0].id as string;
  for (const contact of contacts) {
    await admin.query(
      "INSERT INTO app.approval_step_portal_contacts (workspace_id, step_id, portal_contact_id) VALUES ($1, $2, $3)",
      [ws, step, contact],
    );
  }
  const plan: PortalPlan[] = [{ step_no: 1, kind: "portal", min_approvals: min, contacts }];
  return { policy, plan: plan as unknown as Step[] };
}

export const portalCtx = (ws: string, grant: string): TenantCtx => ({
  principalKind: "portal",
  portalGrantId: grant,
  organizationId: OA,
  workspaceIds: [ws],
});

export type LinkKind = NonNullable<TenantCtx["portalLinkKind"]>;

export function openPortalTx(pool: Pool, ctx: TenantCtx, kind: LinkKind = "review"): Promise<PoolClient> {
  return openTx(pool, { ...ctx, portalLinkKind: kind });
}

export async function portalExec(
  pool: Pool,
  ctx: TenantCtx,
  kind: LinkKind | null,
  sql: string,
  params: unknown[] = [],
): Promise<Answer> {
  const client = kind === null ? await openTx(pool, ctx) : await openPortalTx(pool, ctx, kind);
  const answer: Answer = { rows: [], error: undefined };
  try {
    answer.rows = (await client.query(sql, params)).rows;
    await client.query("COMMIT");
  } catch (error) {
    answer.error = error as Answer["error"];
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
  return answer;
}

export const PORTAL_DECIDE =
  "SELECT * FROM app.portal_decide($1, $2, $3, $4, $5::jsonb, $6, $7, $8::inet, $9, $10)";
export const portalDecideParams = (
  ws: string,
  request: string,
  facts: string,
  requestId: string,
  ip: Buffer,
  decision = "approve",
  note: string | null = null,
  address = "203.0.113.7",
) => [ws, request, decision, note, facts, requestId, ip, address, "A Client", "client@example.test"];
