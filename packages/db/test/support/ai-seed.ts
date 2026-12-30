import { randomBytes } from "node:crypto";
import type { Client } from "pg";

// Keys, grants and host entries planted as the superuser. The sealed bytes are random: no test here opens them.
export const SEALED_COLUMNS = [
  "key_iv",
  "key_ciphertext",
  "key_auth_tag",
  "key_wrap_iv",
  "key_wrap_tag",
  "key_wrapped_dek",
] as const;

const idOf = async (admin: Client, sql: string, params: unknown[]): Promise<string> =>
  (await admin.query(sql, params)).rows[0]?.id as string;

export const plantEntry = (admin: Client, organization: string, user: string, path = "/v1") =>
  idOf(
    admin,
    `INSERT INTO app.ai_host_allowlist (organization_id, provider_kind, scheme, host, port, base_path, created_by)
     VALUES ($1, 'openai_compatible', 'https', 'llm.example.test', 443, $2, $3) RETURNING id`,
    [organization, path, user],
  );

export interface PlantedKey {
  readonly scope: "org" | "workspace";
  readonly organization: string;
  readonly user: string;
  readonly workspace?: string;
  readonly kind?: string;
  readonly entry?: string;
}

export const plantAiKey = (admin: Client, key: PlantedKey) =>
  idOf(
    admin,
    `INSERT INTO app.ai_credentials (scope, organization_id, workspace_id, provider_kind, host_entry_id, label, last4,
       generation, key_format_version, key_key_id, ${SEALED_COLUMNS.join(", ")}, created_by)
     VALUES ($1, $2, $3, $4, $5, 'planted', '0001', 1, 1, 'k1', $6, $7, $8, $9, $10, $11, $12) RETURNING id`,
    [
      key.scope,
      key.organization,
      key.workspace ?? null,
      key.kind ?? "openai",
      key.entry ?? null,
      ...[12, 48, 16, 12, 16, 48].map((length) => randomBytes(length)),
      key.user,
    ],
  );

export const plantGrant = (
  admin: Client,
  grant: { organization: string; key: string; workspace: string; user: string },
) =>
  admin.query(
    `INSERT INTO app.ai_credential_workspaces (organization_id, credential_id, workspace_id, granted_by)
     VALUES ($1, $2, $3, $4)`,
    [grant.organization, grant.key, grant.workspace, grant.user],
  );
