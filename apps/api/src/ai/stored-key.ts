import type { StoredAiKey } from "@shoutory/ai/key-use";
import { AI_PROVIDER_KINDS } from "@shoutory/core/ai";
import { z } from "zod";

// The row a definer hands out for one use of a key: `app.ai_key_for_use` and `app.ai_key_sealed` answer the same.

const bytes = z.instanceof(Buffer);
export const keyRow = z.object({
  id: z.uuid(),
  scope: z.enum(["workspace", "org"]),
  organization_id: z.uuid(),
  workspace_id: z.uuid().nullable(),
  generation: z.number().int(),
  provider_kind: z.enum(AI_PROVIDER_KINDS),
  host_entry_id: z.uuid().nullable(),
  scheme: z.enum(["http", "https"]).nullable(),
  host: z.string().nullable(),
  port: z.number().int().nullable(),
  base_path: z.string().nullable(),
  salt: bytes,
  key_format_version: z.number().int(),
  key_key_id: z.string(),
  key_iv: bytes,
  key_ciphertext: bytes,
  key_auth_tag: bytes,
  key_wrap_iv: bytes,
  key_wrap_tag: bytes,
  key_wrapped_dek: bytes,
});
export type KeyRow = z.infer<typeof keyRow>;

const serverOf = (row: KeyRow): StoredAiKey["server"] =>
  row.scheme === null || row.host === null || row.port === null
    ? null
    : { scheme: row.scheme, host: row.host, port: row.port, basePath: row.base_path ?? "" };

export const storedKeyOf = (row: KeyRow): StoredAiKey => ({
  id: row.id,
  kind: row.provider_kind,
  scopeId: row.workspace_id ?? row.organization_id,
  generation: row.generation,
  salt: row.salt,
  server: serverOf(row),
  sealed: {
    formatVersion: row.key_format_version,
    keyId: row.key_key_id,
    iv: row.key_iv,
    ciphertext: row.key_ciphertext,
    tag: row.key_auth_tag,
    wrapIv: row.key_wrap_iv,
    wrapTag: row.key_wrap_tag,
    wrappedDek: row.key_wrapped_dek,
  },
});
