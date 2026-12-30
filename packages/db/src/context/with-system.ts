import type { Pool } from "pg";
import { z } from "zod";
import { type TenantTx, withTenant } from "./with-tenant.js";

// The purpose names the job in the context only; each definer still sets its own purpose to read a table.
export const SYSTEM_PURPOSES = [
  "outbox_relay",
  "mail_sender",
  "maintenance",
  "audit_head_close",
  "audit_export",
  "heartbeat",
  "ledger",
  "credential_refresh",
  "sso_domain_reverify",
  "sso_sweep",
  "connect_challenge_poll",
  "provider_documents",
  "calendar_events",
  "portal_context",
  "portal_open",
  "portal_link",
  "share_open",
  "share_context",
  "workspace_export",
  "erasure",
  "erasure_replay",
  "purge",
  "restore",
  "access_ledger",
  "ai_call_sweep",
] as const;
export type SystemPurpose = (typeof SYSTEM_PURPOSES)[number];

const purposeSchema = z.enum(SYSTEM_PURPOSES);

export async function withSystem<T>(
  pool: Pool,
  purpose: SystemPurpose,
  run: (tx: TenantTx) => Promise<T>,
): Promise<T> {
  return withTenant(pool, { principalKind: "job", jobPurpose: purposeSchema.parse(purpose) }, run);
}
