import { parseEgressAllowCidrs } from "@shoutory/core/config";
import type { SealedSecret } from "@shoutory/core/crypto";
import type { KeyProvider } from "@shoutory/core/keys";
import type { AppPool } from "@shoutory/db/pool";
import { builtInManifests, createBuiltInAdapters } from "@shoutory/provider-registry";
import { closeEgress } from "@shoutory/provider-sdk/egress";
import { createOperatorPolicy } from "@shoutory/provider-sdk/egress/policy";
import { createRegistry } from "@shoutory/provider-sdk/registry";
import { channelProvidersOf, createCredentialService } from "../channels/credentials.js";
import { providerEgress } from "../channels/provider-egress.js";
import { refuseEgress } from "../jobs/ledger/held.js";
import { revokeWorkspaceTokens } from "../jobs/purge-revoke.js";
import type { Logger } from "../logging/logger.js";

/**
 * The revoke the worker's purge uses, for the purges a restore replay runs: the registry's providers, the instance's
 * keys and the operator's egress policy. `close` ends the policy's connections.
 */
export function openRestoreRevoke(deps: {
  readonly env: NodeJS.ProcessEnv;
  readonly pool: AppPool;
  readonly keys: KeyProvider;
  readonly pepper: SealedSecret;
  readonly logger: Logger;
}) {
  const operator = createOperatorPolicy({ allowCidrs: parseEgressAllowCidrs(deps.env) });
  const providers = channelProvidersOf(createRegistry(builtInManifests), createBuiltInAdapters());
  const credentials = createCredentialService({
    pool: deps.pool,
    keys: deps.keys,
    pepper: deps.pepper,
    fetch: refuseEgress(),
    fetchFor: providerEgress(operator),
    now: () => new Date(),
    logger: deps.logger,
    providers,
  });
  return {
    revoke: (workspaceId: string) =>
      revokeWorkspaceTokens({ pool: deps.pool, credentials, providers, logger: deps.logger }, workspaceId),
    close: () => closeEgress(operator),
  };
}
