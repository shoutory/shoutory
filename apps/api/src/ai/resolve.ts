import { type FetchFor, openKeyClient, sourceKeyClient } from "@shoutory/ai/key-use";
import type { AiProvider, AiProviderKind } from "@shoutory/core/ai";
import type { AiKeySource } from "@shoutory/core/ai/key-source";
import type { KeyProvider } from "@shoutory/core/keys";
import { type TenantCtx, withTenant } from "@shoutory/db/context";
import type { AppPool } from "@shoutory/db/pool";
import { type KeyRow, keyRow, storedKeyOf } from "./stored-key.js";

export interface AiKeyDeps {
  readonly pool: AppPool;
  readonly keys: KeyProvider;
  readonly fetchFor: FetchFor;
  readonly source?: AiKeySource;
}

export interface AiKeyWanted {
  readonly principal: TenantCtx;
  readonly workspaceId: string;
  readonly kind: AiProviderKind;
  /** Names the customer's own server; a fixed vendor has none. */
  readonly hostEntryId?: string;
}

export interface ResolvedAiKey {
  readonly credentialId: string | null;
  readonly keySource: "workspace" | "org" | "managed";
  readonly kind: AiProviderKind;
  /** The stored key's generation and server, which a call's start names; a key source's key has neither. */
  readonly generation: number | null;
  readonly hostEntryId: string | null;
  readonly client: AiProvider;
}

/** The stored key's row, still sealed. A short transaction of its own: the provider is called outside it. */
export const heldKey = (deps: Pick<AiKeyDeps, "pool">, wanted: AiKeyWanted): Promise<KeyRow | undefined> =>
  withTenant(deps.pool, wanted.principal, async (tx) => {
    const found = await tx.query("SELECT * FROM app.ai_key_for_use($1, $2, $3)", [
      wanted.workspaceId,
      wanted.kind,
      wanted.hostEntryId ?? null,
    ]);
    return found.rows[0] === undefined ? undefined : keyRow.parse(found.rows[0]);
  });

async function managedKey(deps: AiKeyDeps, wanted: AiKeyWanted): Promise<ResolvedAiKey | null> {
  const { kind, workspaceId } = wanted;
  if (kind === "openai_compatible") return null;
  const secret = await deps.source?.keyFor(workspaceId, kind);
  if (!secret) return null;
  const client = sourceKeyClient(kind, secret, deps.fetchFor);
  return { credentialId: null, keySource: "managed", kind, generation: null, hostEntryId: null, client };
}

/**
 * The key of one call: the workspace's own, else the organization's granted to it, else the key source's. `null` is
 * "no key". Read at every call, so a removed grant or a revoke stops the next one.
 */
export async function resolveAiKey(deps: AiKeyDeps, wanted: AiKeyWanted): Promise<ResolvedAiKey | null> {
  const row = await heldKey(deps, wanted);
  if (!row) return managedKey(deps, wanted);
  const client = openKeyClient(storedKeyOf(row), deps.keys, deps.fetchFor);
  const { id, scope, provider_kind: kind, generation, host_entry_id: hostEntryId } = row;
  return { credentialId: id, keySource: scope, kind, generation, hostEntryId, client };
}
