import type { Variant } from "@shoutory/core/content";
import type { UtmValues } from "@shoutory/core/links";
import { validatePostRequest } from "@shoutory/core/posts/validate";
import { instantText, openSlots, QUEUE_LIMITS, slotsOf } from "@shoutory/core/queue";
import type { Manifest } from "@shoutory/provider-sdk/manifest";
import { channelManifest, limitsSchema } from "../channels/stored-limits.js";

// What the job alone can say about a feed with a queue: the free slots, which need the zone arithmetic of core, and
// whether an item fits its channels, which needs the providers' manifests. The definer decides everything else.

export type FeedProviders = Readonly<Record<string, { readonly manifest: Manifest }>>;

export interface FeedChannel {
  id: string;
  provider_id: string;
  limits: unknown;
  /** Both null for a feed that does not add them. */
  signature: string | null;
  utm: UtmValues | null;
}

export interface QueueFacts {
  queue_tz: string | null;
  queue_slots: { weekday: number; local_time: string }[];
  queue_held: string[];
  channels: FeedChannel[];
}

const DAY_MS = 86_400_000;

const manifestOf = (providers: FeedProviders, channel: FeedChannel): Manifest | undefined =>
  Object.hasOwn(providers, channel.provider_id) ? providers[channel.provider_id]?.manifest : undefined;

// A time closer than the longest dispatch margin of the feed's providers is no use.
export function queuePlan(row: QueueFacts, providers: FeedProviders, now: Date) {
  if (row.queue_tz === null) return {};
  const lead = Math.max(
    0,
    ...row.channels.map((one) => manifestOf(providers, one)?.dispatchMarginSeconds ?? 0),
  );
  const candidates = openSlots(
    slotsOf(row.queue_slots),
    row.queue_tz,
    instantText(new Date(now.getTime() + lead * 1000)),
    instantText(new Date(now.getTime() + QUEUE_LIMITS.horizonDays * DAY_MS)),
    new Set(row.queue_held),
    QUEUE_LIMITS.candidates,
  );
  return { candidates, lead_seconds: lead };
}

/** Why the item cannot go out as it is, by the check a written post gets; undefined when it can. */
export function holdOf(
  variants: readonly Variant[],
  channels: readonly FeedChannel[],
  providers: FeedProviders,
): string | undefined {
  const rules = new Map<string, Manifest>();
  for (const channel of channels) {
    const manifest = manifestOf(providers, channel);
    if (manifest === undefined) return "unsupported";
    rules.set(channel.id, channelManifest(manifest, limitsSchema.parse(channel.limits ?? {})));
  }
  const verdict = validatePostRequest(variants, rules, new Map());
  return verdict.channels.flatMap((one) => one.issues)[0]?.code;
}
