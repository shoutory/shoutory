import { withSystem } from "@shoutory/db/context/system";
import type { AppPool } from "@shoutory/db/pool";
import {
  type ChannelProvider,
  type CredentialService,
  claimRevoke,
  REVOKE_LEASE,
  type RevokeCandidate,
} from "../channels/credentials.js";
import type { Logger } from "../logging/logger.js";

export interface PurgeRevokeDeps {
  readonly pool: AppPool;
  readonly credentials: CredentialService;
  readonly providers: Readonly<Record<string, ChannelProvider>>;
  readonly logger: Logger;
  readonly closing?: AbortSignal | undefined;
}

/**
 * Asks each provider of the workspace that can end a token to end it, with no transaction open, and destroys each token
 * it settled. A provider that has no way to end one counts as settled. False while any provider refused or could not
 * be reached: the credential stays `revoking` and the purge, which keeps the salt, asks again on the first run after
 * the lease. A token another process has claimed is left to it; the purge answers `waiting` while it is `revoking`.
 */
export async function revokeWorkspaceTokens(deps: PurgeRevokeDeps, workspaceId: string): Promise<boolean> {
  const pending = await withSystem(deps.pool, "purge", (tx) =>
    tx.query<{ channel_id: string; provider_id: string; revoking_since: string }>(
      "SELECT channel_id, provider_id, revoking_since FROM app.purge_revoke_begin($1, $2::interval)",
      [workspaceId, REVOKE_LEASE],
    ),
  );
  let settled = true;
  for (const row of pending.rows) {
    // Stopped here the revoke is still pending, so the purge asks again on a later run.
    if (deps.closing?.aborted) return false;
    const candidate: RevokeCandidate = { workspace_id: workspaceId, ...row };
    if (!(await claimRevoke(deps.pool, "purge", candidate))) continue;
    const provider = Object.hasOwn(deps.providers, row.provider_id)
      ? deps.providers[row.provider_id]
      : undefined;
    const outcome = provider
      ? await deps.credentials.revoke(workspaceId, row.channel_id, provider)
      : "unsupported";
    if (outcome === "failed") {
      settled = false;
      continue;
    }
    await withSystem(deps.pool, "ledger", (tx) =>
      tx.query("SELECT app.credential_destroy($1, $2)", [workspaceId, row.channel_id]),
    );
  }
  if (!settled)
    deps.logger.warn({ event: "purge_revoke_pending", workspaceId }, "a provider did not end a token");
  return settled;
}
