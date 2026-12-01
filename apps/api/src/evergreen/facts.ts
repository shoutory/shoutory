import type { ItemBlock, PoolFacts, ProviderLimits } from "@shoutory/core/evergreen/pick";

// What the database definers say about a pool, and how the worker and the preview turn it into what core plans from.

export interface PoolRow {
  pool_id: string;
  workspace_id: string;
  version: number;
  min_gap_days: number;
  tz: string;
  paused: boolean;
  slots: { weekday: number; local_time: string }[];
  held: string[];
  author_rank: number;
  items: {
    id: string;
    last_used_at: string;
    uses: number;
    provider_ids: string[];
    blocked: ItemBlock | null;
  }[];
}

export const factsOf = (row: PoolRow): PoolFacts => ({
  minGapDays: row.min_gap_days,
  tz: row.tz,
  paused: row.paused,
  authorRank: row.author_rank,
  slots: row.slots.map((slot) => ({ weekday: slot.weekday, localTime: slot.local_time })),
  held: row.held,
  items: row.items.map((item) => ({
    id: item.id,
    lastUsedAt: item.last_used_at,
    uses: item.uses,
    providerIds: item.provider_ids,
    blocked: item.blocked,
  })),
});

interface ProviderManifest {
  readonly id: string;
  readonly dispatchMarginSeconds: number;
  readonly duplicateContentWindowDays?: number | undefined;
}

/** The dispatch margin and the duplicate window of each provider; a provider that declares no window has none. */
export const providerLimits = (manifests: readonly ProviderManifest[]): ProviderLimits => ({
  margins: Object.fromEntries(manifests.map((m) => [m.id, m.dispatchMarginSeconds])),
  windows: Object.fromEntries(manifests.map((m) => [m.id, m.duplicateContentWindowDays ?? 0])),
});
