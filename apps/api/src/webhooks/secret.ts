import { randomBytes } from "node:crypto";
import {
  type Aad,
  EnvelopeError,
  FORMAT_VERSION,
  open,
  type StoredSecret,
  seal,
} from "@shoutory/core/crypto";
import type { KeyProvider } from "@shoutory/core/keys";
import type { TenantTx } from "@shoutory/db/context";
import { z } from "zod";

/** A secret is bound to its workspace, its endpoint and the generation it was sealed under. */
export const webhookSecretAad = (workspaceId: string, endpointId: string, generation: number): Aad => ({
  formatVersion: FORMAT_VERSION,
  scopeId: workspaceId,
  ownerId: endpointId,
  credentialKind: "webhook_secret",
  generation,
});

/** A new signing secret: 256 bits, in a form a receiver can paste. */
export const newWebhookSecret = (): string => `whsec_${randomBytes(32).toString("base64url")}`;

export const sealWebhookSecret = (
  secret: string,
  aad: Aad,
  keys: KeyProvider,
  salt: Uint8Array,
): StoredSecret => seal(secret, aad, keys, salt);

const bytes = z.instanceof(Buffer);
const sealed = (prefix: string) => ({
  [`${prefix}format_version`]: z.number().int(),
  [`${prefix}key_id`]: z.string(),
  [`${prefix}iv`]: bytes,
  [`${prefix}ciphertext`]: bytes,
  [`${prefix}auth_tag`]: bytes,
  [`${prefix}wrap_iv`]: bytes,
  [`${prefix}wrap_tag`]: bytes,
  [`${prefix}wrapped_dek`]: bytes,
});
const rowSchema = z.object({
  id: z.uuid(),
  url: z.string(),
  generation: z.number().int(),
  previous_generation: z.number().int().nullable(),
  overlap_until: z.date().nullable(),
  salt: bytes.nullable(),
  ...sealed("secret_"),
  ...Object.fromEntries(
    Object.entries(sealed("previous_secret_")).map(([key, type]) => [key, type.nullable()]),
  ),
});

const storedOf = (row: Record<string, unknown>, prefix: string): StoredSecret => ({
  formatVersion: row[`${prefix}format_version`] as number,
  keyId: row[`${prefix}key_id`] as string,
  iv: row[`${prefix}iv`] as Buffer,
  ciphertext: row[`${prefix}ciphertext`] as Buffer,
  tag: row[`${prefix}auth_tag`] as Buffer,
  wrapIv: row[`${prefix}wrap_iv`] as Buffer,
  wrapTag: row[`${prefix}wrap_tag`] as Buffer,
  wrappedDek: row[`${prefix}wrapped_dek`] as Buffer,
});

export type OpenedEndpoint =
  | { readonly state: "none" }
  | { readonly state: "unusable" }
  | {
      readonly state: "ready";
      readonly url: string;
      readonly current: string;
      readonly previous: string | undefined;
      readonly overlapUntil: number | undefined;
    };

/** The secrets of an endpoint opened in memory, once per use; `unusable` is a retired key or a missing salt. */
export async function openEndpoint(
  tx: TenantTx,
  keys: KeyProvider,
  workspaceId: string,
  endpointId: string,
  now: number,
): Promise<OpenedEndpoint> {
  const found = await tx.query("SELECT * FROM app.webhook_endpoint_open($1, $2)", [workspaceId, endpointId]);
  if (found.rows.length === 0) return { state: "none" };
  const row = rowSchema.parse(found.rows[0]) as z.infer<typeof rowSchema> & {
    previous_secret_ciphertext: Buffer | null;
  };
  if (row.salt === null) return { state: "unusable" };
  try {
    const current = open(
      storedOf(row, "secret_"),
      webhookSecretAad(workspaceId, row.id, row.generation),
      keys,
      row.salt,
    );
    // An overlap that has ended leaves the old secret sealed: it signs nothing, so it cannot fail the endpoint.
    const overlapUntil = row.overlap_until?.getTime();
    const previous =
      overlapUntil === undefined ||
      overlapUntil <= now ||
      row.previous_generation === null ||
      row.previous_secret_ciphertext === null
        ? undefined
        : open(
            storedOf(row, "previous_secret_"),
            webhookSecretAad(workspaceId, row.id, row.previous_generation),
            keys,
            row.salt,
          ).expose();
    return {
      state: "ready",
      url: row.url,
      current: current.expose(),
      previous,
      overlapUntil,
    };
  } catch (error) {
    if (error instanceof EnvelopeError) return { state: "unusable" };
    throw error;
  }
}
