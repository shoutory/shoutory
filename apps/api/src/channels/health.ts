import { type Health, healthOf } from "@shoutory/core/channels/health";
import type { ProviderResult } from "@shoutory/provider-sdk/result";
import { snapshotOf } from "@shoutory/provider-sdk/snapshot";
import { type ChannelProvider, CredentialError, type CredentialService } from "./credentials.js";
import type { StoredLimits } from "./stored-limits.js";

export type HealthProvider = ChannelProvider;

export interface HealthCheckerDeps {
  readonly credentials: CredentialService;
  readonly now: () => Date;
}

export function createHealthChecker(deps: HealthCheckerDeps) {
  // A server that answered nothing of its limits keeps the ones it stated before. Only a network that runs on a server
  // of the channel's own states any, so elsewhere a release can still lower a limit.
  const snapshotWith = (provider: HealthProvider, stored: StoredLimits, result?: ProviderResult) => {
    const snapshot = snapshotOf(provider.manifest, deps.now());
    const kept = provider.manifest.egressHostSource === "channel" ? stored : {};
    return { ...snapshot, limits: { ...snapshot.limits, ...(result?.limits ?? kept) } };
  };

  async function observe(
    workspaceId: string,
    channelId: string,
    provider: HealthProvider,
    stored: StoredLimits,
  ) {
    const failing = (health: Health) => ({ health, snapshot: snapshotWith(provider, stored) });
    try {
      let token = await deps.credentials.open(workspaceId, channelId);
      if (token.refreshDue) {
        const outcome = await deps.credentials.refresh(workspaceId, channelId);
        if (outcome.kind === "retry_later") return failing("degraded");
        if (outcome.kind !== "refreshed" && outcome.kind !== "lost_race") return failing("failing");
        token = await deps.credentials.open(workspaceId, channelId);
      }
      const result = await deps.credentials.inspectChannel(workspaceId, channelId, provider, token);
      return { health: healthOf(result), snapshot: snapshotWith(provider, stored, result) };
    } catch (error) {
      // A channel with no usable credential cannot be read: that is a failing channel, not a fault of the request.
      if (error instanceof CredentialError) return failing("failing");
      throw error;
    }
  }

  return { observe };
}

export type HealthChecker = ReturnType<typeof createHealthChecker>;
