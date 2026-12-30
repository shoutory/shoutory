import { aiKeyAad } from "@shoutory/core/ai/key-aad";
import {
  type Aad,
  CREDENTIAL_KINDS,
  type CredentialKind,
  EnvelopeError,
  FORMAT_VERSION,
  NIL_SCOPE,
  type StoredSecret,
} from "@shoutory/core/crypto";
import type { AppPool } from "@shoutory/db/pool";
import { shortenerKeyAad } from "../../links/shortener.js";
import { emailLinkAad } from "../../mail/enqueue.js";
import { notificationTargetAad } from "../../notify/targets/secret.js";
import { webhookSecretAad } from "../../webhooks/secret.js";

export type Row = { readonly id: string } & Readonly<Record<string, unknown>>;

export const storedOf = (row: Row, prefix: string): StoredSecret => ({
  formatVersion: row[`${prefix}format_version`] as number,
  keyId: row[`${prefix}key_id`] as string,
  iv: row[`${prefix}iv`] as Buffer,
  ciphertext: row[`${prefix}ciphertext`] as Buffer,
  tag: row[`${prefix}auth_tag`] as Buffer,
  wrapIv: row[`${prefix}wrap_iv`] as Buffer,
  wrapTag: row[`${prefix}wrap_tag`] as Buffer,
  wrappedDek: row[`${prefix}wrapped_dek`] as Buffer,
});

/** One sealed table: its batch and write definers and what its secret is bound to. */
export interface SealedTable {
  readonly batch: string;
  readonly write: string;
  readonly prefix: string;
  readonly generationOf: (row: Row) => number;
  readonly aadOf: (row: Row, generation: number) => Aad;
  readonly saltOf?: (row: Row) => Buffer | undefined;
}

const credentialKindOf = (row: Row): CredentialKind => {
  const kind = row.kind as CredentialKind;
  // A kind the envelope does not know was never sealed by this release; it is counted as skipped.
  if (!CREDENTIAL_KINDS.includes(kind)) throw new EnvelopeError("unknown credential kind");
  return kind;
};

// An app of the instance is sealed under its own row id, with the nil scope and no salt.
const instanceAppAad = (row: Row, generation: number): Aad => ({
  formatVersion: FORMAT_VERSION,
  scopeId: NIL_SCOPE,
  ownerId: row.id as string,
  credentialKind: "provider_instance_app",
  generation,
});

// A company sign-in secret is sealed under its organization, bound to the provider (or to the session) it belongs to.
const ssoAad = (row: Row, credentialKind: CredentialKind, generation: number): Aad => ({
  formatVersion: FORMAT_VERSION,
  scopeId: row.organization_id as string,
  ownerId: row.id,
  credentialKind,
  generation,
});

export const SEALED_TABLES: readonly SealedTable[] = [
  {
    batch: "ai_credentials_reseal_batch",
    write: "ai_credentials_reseal_write",
    prefix: "key_",
    generationOf: (row) => row.generation as number,
    aadOf: (row, generation) =>
      aiKeyAad((row.workspace_id ?? row.organization_id) as string, row.id, generation),
    saltOf: (row) => (row.salt as Buffer | null) ?? undefined,
  },
  {
    batch: "email_outbox_reseal_batch",
    write: "email_outbox_reseal_write",
    prefix: "link_",
    generationOf: (row) => row.link_generation as number,
    aadOf: (row, generation) => emailLinkAad(row.id, row.workspace_id as string | null, generation),
  },
  {
    batch: "channel_credentials_reseal_batch",
    write: "channel_credentials_reseal_write",
    prefix: "",
    generationOf: (row) => row.generation as number,
    aadOf: (row, generation) => ({
      formatVersion: FORMAT_VERSION,
      scopeId: row.workspace_id as string,
      ownerId: row.channel_id as string,
      credentialKind: credentialKindOf(row),
      generation,
    }),
    saltOf: (row) => (row.salt as Buffer | null) ?? undefined,
  },
  {
    batch: "link_shortener_configs_reseal_batch",
    write: "link_shortener_configs_reseal_write",
    prefix: "key_",
    generationOf: (row) => row.generation as number,
    aadOf: (row, generation) => shortenerKeyAad(row.workspace_id as string, row.id, generation),
    saltOf: (row) => (row.salt as Buffer | null) ?? undefined,
  },
  {
    batch: "notification_targets_reseal_batch",
    write: "notification_targets_reseal_write",
    prefix: "secret_",
    generationOf: (row) => row.generation as number,
    aadOf: (row, generation) => notificationTargetAad(row.workspace_id as string, row.id, generation),
    saltOf: (row) => (row.salt as Buffer | null) ?? undefined,
  },
  {
    batch: "webhook_endpoints_reseal_batch",
    write: "webhook_endpoints_reseal_write",
    prefix: "secret_",
    generationOf: (row) => row.generation as number,
    aadOf: (row, generation) => webhookSecretAad(row.workspace_id as string, row.id, generation),
    saltOf: (row) => (row.salt as Buffer | null) ?? undefined,
  },
  {
    batch: "webhook_previous_secrets_reseal_batch",
    write: "webhook_previous_secrets_reseal_write",
    prefix: "previous_secret_",
    generationOf: (row) => row.generation as number,
    aadOf: (row, generation) => webhookSecretAad(row.workspace_id as string, row.id, generation),
    saltOf: (row) => (row.salt as Buffer | null) ?? undefined,
  },
  {
    batch: "sso_providers_reseal_batch",
    write: "sso_providers_reseal_write",
    prefix: "secret_",
    generationOf: (row) => row.generation as number,
    aadOf: (row, generation) => ssoAad(row, "sso_client_secret", generation),
    saltOf: (row) => (row.salt as Buffer | null) ?? undefined,
  },
  {
    batch: "sso_session_tokens_reseal_batch",
    write: "sso_session_tokens_reseal_write",
    prefix: "secret_",
    generationOf: (row) => row.generation as number,
    aadOf: (row, generation) => ssoAad(row, "sso_refresh_token", generation),
    saltOf: (row) => (row.salt as Buffer | null) ?? undefined,
  },
  {
    batch: "instance_apps_reseal_batch",
    write: "instance_apps_reseal_write",
    prefix: "secret_",
    generationOf: (row) => row.secret_generation as number,
    aadOf: instanceAppAad,
  },
  {
    batch: "instance_settings_reseal_batch",
    write: "instance_settings_reseal_write",
    prefix: "",
    generationOf: (row) => row.generation as number,
    // The settings key is the row id: each provider's secret is bound to its own name.
    aadOf: (row, generation) => ({
      formatVersion: FORMAT_VERSION,
      scopeId: NIL_SCOPE,
      ownerId: row.id,
      credentialKind: "social_client_secret",
      generation,
    }),
  },
  {
    batch: "provider_apps_reseal_batch",
    write: "provider_apps_reseal_write",
    prefix: "secret_",
    generationOf: (row) => row.secret_generation as number,
    aadOf: instanceAppAad,
  },
];

/** A page of the table's rows in id order, leaving out those under the key id `but`; an empty `but` leaves out none. */
export async function sealedRows(
  pool: AppPool,
  table: SealedTable,
  page: { limit: number; but: string; after: string | null },
): Promise<Row[]> {
  const found = await pool.query(`SELECT * FROM app.${table.batch}($1, $2, $3)`, [
    page.limit,
    page.but,
    page.after,
  ]);
  return found.rows as Row[];
}
