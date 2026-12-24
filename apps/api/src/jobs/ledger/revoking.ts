import { withSystem } from "@shoutory/db/context/system";
import type { AppPool } from "@shoutory/db/pool";
import {
  type ChannelProvider,
  type CredentialService,
  claimRevoke,
  REVOKE_LEASE,
  type RevokeCandidate,
} from "../../channels/credentials.js";
import type { Logger } from "../../logging/logger.js";

export interface RevokingDeps {
  readonly pool: AppPool;
  readonly credentials: CredentialService;
  readonly providers: Readonly<Record<string, ChannelProvider>>;
  readonly logger: Logger;
  readonly closing?: AbortSignal | undefined;
}

// A disconnect that stopped between its two transactions leaves a credential `revoking`. After the lease the provider is
// asked once more and the secret bytes are overwritten whatever it answers; a credential another process has claimed is
// left to it.
export async function finishRevoking({
  pool,
  credentials,
  providers,
  logger,
  closing,
}: RevokingDeps): Promise<number> {
  const stale = await withSystem(pool, "ledger", (tx) =>
    tx.query<RevokeCandidate & { provider_id: string }>(
      "SELECT * FROM app.credentials_revoking_stale($1::interval)",
      [REVOKE_LEASE],
    ),
  );
  let finished = 0;
  for (const row of stale.rows) {
    if (closing?.aborted) break;
    if (!(await claimRevoke(pool, "ledger", row))) continue;
    finished += 1;
    const provider = Object.hasOwn(providers, row.provider_id) ? providers[row.provider_id] : undefined;
    const outcome = provider
      ? await credentials.revoke(row.workspace_id, row.channel_id, provider)
      : "unsupported";
    await withSystem(pool, "ledger", (tx) =>
      tx.query("SELECT app.credential_destroy($1, $2)", [row.workspace_id, row.channel_id]),
    );
    logger.info(
      { event: "credential_revoking_finished", channel: row.channel_id, revoke: outcome },
      "finished a disconnect",
    );
  }
  return finished;
}
