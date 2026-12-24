import type { TenantTx } from "@shoutory/db/context";
import type { Manifest } from "@shoutory/provider-sdk/manifest";
import type { ReadLimit } from "@shoutory/provider-sdk/result";
import { z } from "zod";

export type StoredLimits = Readonly<Record<string, ReadLimit>>;

const readLimit = z.object({ value: z.number(), source: z.string(), checked: z.string() });
export const limitsSchema = z.record(z.string(), readLimit);

/** The limits the last check of each channel stored; a channel that was never read is absent. */
export async function storedLimitsOf(
  tx: TenantTx,
  workspaceId: string,
  channelIds: readonly string[],
): Promise<Map<string, StoredLimits>> {
  const { rows } = await tx.query<{ channel_id: string; limits: unknown }>(
    `SELECT DISTINCT ON (channel_id) channel_id, limits FROM app.channel_capability_snapshots
      WHERE workspace_id = $1 AND channel_id = ANY ($2::uuid[]) ORDER BY channel_id, epoch DESC`,
    [workspaceId, channelIds],
  );
  return new Map(rows.map((row) => [row.channel_id, limitsSchema.parse(row.limits)]));
}

/** As `storedLimitsOf` for one channel; none for a channel that was never read. */
export async function storedLimits(
  tx: TenantTx,
  workspaceId: string,
  channelId: string,
): Promise<StoredLimits> {
  const found = await storedLimitsOf(tx, workspaceId, [channelId]);
  return [...found.values()][0] ?? {};
}

/**
 * The manifest a channel is held to. A server of the channel's own states limits the manifest cannot know; a network
 * with limits of its own is held to the manifest, which a release may have changed since the last check.
 */
export function channelManifest(manifest: Manifest, stored: StoredLimits = {}): Manifest {
  if (manifest.egressHostSource !== "channel") return manifest;
  return { ...manifest, limits: { ...manifest.limits, ...stored } };
}
