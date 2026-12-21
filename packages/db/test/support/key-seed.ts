import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Client } from "pg";
import type { TenantCtx } from "../../src/context/with-tenant.js";
import { OA } from "./members-seed.js";

// Keys planted as the superuser, so a definer test names exactly the state it needs: who made the key, which workspaces
// it lists and whether it is revoked or expired. The context is the one a request under that key carries.
export interface PlantKey {
  createdBy: string;
  workspaces: string[];
  revoked?: boolean;
  expired?: boolean;
  scopes?: string[];
  noPolicy?: boolean;
}

export async function plantKey(admin: Client, o: PlantKey): Promise<string> {
  const publicId = randomBytes(10).toString("hex").slice(0, 16).toUpperCase();
  const id = (
    await admin.query(
      `INSERT INTO app.api_keys (organization_id, public_id, secret_hmac, name, scopes, expires_at,
         never_expires_reason, revoked_at, created_by_actor_ref)
       VALUES ($1, $2, $3, 'definer test key', $8::text[], $4, $5, $6, $7) RETURNING id`,
      [
        OA,
        publicId,
        createHash("sha256").update(randomUUID()).digest(),
        o.expired ? new Date(Date.now() - 3_600_000) : null,
        o.expired ? null : "a key planted for a definer test",
        o.revoked ? new Date() : null,
        o.createdBy,
        o.scopes ?? ["posts:create"],
      ],
    )
  ).rows[0].id as string;
  for (const workspace of o.workspaces) {
    await admin.query(
      "INSERT INTO app.api_key_workspaces (api_key_id, organization_id, workspace_id) VALUES ($1, $2, $3)",
      [id, OA, workspace],
    );
    if (!o.noPolicy) {
      await admin.query(
        `INSERT INTO app.agent_policies (workspace_id, api_key_id, mode, daily_post_cap, allowed_kinds)
         VALUES ($1, $2, 'bounded', 1000, ARRAY['create_draft', 'schedule', 'publish_now', 'delete'])`,
        [workspace, id],
      );
    }
  }
  return id;
}

export const keySeat = (
  key: string,
  workspace: string,
  serviceKind: "api_key" | "oauth_client" | "agent_runner" = "api_key",
): TenantCtx => ({
  principalKind: "service",
  serviceKind,
  principalId: key,
  organizationId: OA,
  workspaceIds: [workspace],
  writeWorkspaceId: workspace,
});

export const EMPTY_SNAPSHOT = JSON.stringify({
  version: 1,
  draft: { variants: [] },
  resolved: { variants: [] },
  media: {},
  manifestDigest: {},
});
export const snapshotHash = (label: string): Buffer => createHash("sha256").update(label).digest();
