import { type Aad, EnvelopeError, FORMAT_VERSION, open, type StoredSecret } from "@shoutory/core/crypto";
import type { KeyProvider } from "@shoutory/core/keys";
import type { TenantTx } from "@shoutory/db/context";
import { z } from "zod";
import type { TargetKind } from "./kinds.js";

/** The secret of a target is bound to its workspace, its id and the generation it was sealed under. */
export const notificationTargetAad = (workspaceId: string, targetId: string, generation: number): Aad => ({
  formatVersion: FORMAT_VERSION,
  scopeId: workspaceId,
  ownerId: targetId,
  credentialKind: "notification_target",
  generation,
});

const bytes = z.instanceof(Buffer);
const rowSchema = z.object({
  id: z.uuid(),
  kind: z.enum(["slack", "discord", "telegram"]),
  generation: z.number().int(),
  secret_format_version: z.number().int(),
  secret_key_id: z.string(),
  secret_iv: bytes,
  secret_ciphertext: bytes,
  secret_auth_tag: bytes,
  secret_wrap_iv: bytes,
  secret_wrap_tag: bytes,
  secret_wrapped_dek: bytes,
  salt: bytes.nullable(),
});

export type OpenedTarget =
  | { readonly state: "none" }
  | { readonly state: "unusable" }
  | { readonly state: "ready"; readonly kind: TargetKind; readonly secret: string };

/** The address of a target opened in memory, once per use; `unusable` is a retired key or a missing salt. */
export async function openTarget(
  tx: TenantTx,
  keys: KeyProvider,
  workspaceId: string,
  targetId: string,
): Promise<OpenedTarget> {
  const found = await tx.query("SELECT * FROM app.notification_target_open($1, $2)", [workspaceId, targetId]);
  if (found.rows.length === 0) return { state: "none" };
  const row = rowSchema.parse(found.rows[0]);
  if (row.salt === null) return { state: "unusable" };
  const stored: StoredSecret = {
    formatVersion: row.secret_format_version,
    keyId: row.secret_key_id,
    iv: row.secret_iv,
    ciphertext: row.secret_ciphertext,
    tag: row.secret_auth_tag,
    wrapIv: row.secret_wrap_iv,
    wrapTag: row.secret_wrap_tag,
    wrappedDek: row.secret_wrapped_dek,
  };
  try {
    const secret = open(stored, notificationTargetAad(workspaceId, row.id, row.generation), keys, row.salt);
    return { state: "ready", kind: row.kind, secret: secret.expose() };
  } catch (error) {
    if (error instanceof EnvelopeError) return { state: "unusable" };
    throw error;
  }
}
