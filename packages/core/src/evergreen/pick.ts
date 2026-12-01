import { openSlots, type Slot } from "../queue/queue.js";

// The fill plan of an evergreen pool: which item goes into which free slot. Pure: the worker reads the pool, plans here
// and hands the plan to the definer that applies it, so the ranking needs no database and no manifest.

export const EVERGREEN_LIMITS = {
  /** How far ahead a fill looks for free slots. */
  horizonDays: 7,
  /** The most picks one plan holds. */
  picksPerPlan: 50,
  /** The most pools one tick of the worker checks. */
  poolsPerTick: 10,
} as const;

/** Why an item cannot be used at all right now, decided by the reader from the stored facts. */
export type ItemBlock =
  | "channel_not_in_queue"
  | "channel_not_connected"
  | "source_deleted"
  | "media_unavailable";
/** Why a slot stays free. */
export type MissReason = ItemBlock | "pool_empty" | "too_soon" | "within_gap";

export interface EvergreenItem {
  readonly id: string;
  /** The instant of the item's last use, or the source's publish time before it was ever used. */
  readonly lastUsedAt: string;
  readonly uses: number;
  /** The longest duplicate window, in days, of the providers of the item's channels; zero when none declares one. */
  readonly windowDays: number;
  /** The longest dispatch margin, in seconds, of the same providers. */
  readonly marginSeconds: number;
  readonly blocked: ItemBlock | null;
}

export interface FillInput {
  readonly now: string;
  readonly minGapDays: number;
  /** The free slots, in ascending order. */
  readonly slots: readonly string[];
  readonly items: readonly EvergreenItem[];
}

/** A pick carries the use count and last use the item had just before it, so the apply can compare them. */
export interface Pick {
  readonly slot: string;
  readonly itemId: string;
  readonly lastUsedAt: string;
  readonly uses: number;
}

export interface Miss {
  readonly slot: string;
  readonly reason: MissReason;
}

export interface FillPlan {
  readonly picks: Pick[];
  readonly misses: Miss[];
}

const DAY_MS = 86_400_000;
const SECOND_MS = 1000;
const millis = (instant: string): number => Temporal.Instant.from(instant).epochMilliseconds;

interface Candidate {
  readonly item: EvergreenItem;
  lastUsed: number;
  lastUsedText: string;
  uses: number;
}

const byUse = (a: Candidate, b: Candidate): number =>
  a.lastUsed - b.lastUsed || a.uses - b.uses || a.item.id.localeCompare(b.item.id);

function refusal(candidate: Candidate, slot: number, now: number, minGapDays: number): MissReason | null {
  const { item } = candidate;
  if (item.blocked !== null) return item.blocked;
  if (slot <= now + item.marginSeconds * SECOND_MS) return "too_soon";
  const gap = Math.max(minGapDays, item.windowDays) * DAY_MS;
  return Math.abs(slot - candidate.lastUsed) >= gap ? null : "within_gap";
}

// An unblocked item that is refused says why before a blocked one does, because that is the reason a member can wait out.
function missReason(refused: [Candidate, MissReason][]): MissReason {
  const open = refused.find(([candidate]) => candidate.item.blocked === null);
  return (open ?? refused[0])?.[1] ?? "pool_empty";
}

/**
 * Gives each free slot, in order, the least recently used item that the slot's distance from its last use, the strictest
 * duplicate window and the dispatch margin allow. A pick counts as a use at its slot for the slots after it, so one item
 * is never given twice inside the gap. The gap is the absolute distance, so a last use after the slot counts too.
 */
export function planFills(input: FillInput): FillPlan {
  const now = millis(input.now);
  const limit = EVERGREEN_LIMITS.picksPerPlan;
  const pool: Candidate[] = input.items.map((item) => ({
    item,
    lastUsed: millis(item.lastUsedAt),
    lastUsedText: item.lastUsedAt,
    uses: item.uses,
  }));
  const plan: FillPlan = { picks: [], misses: [] };
  for (const slot of input.slots) {
    if (plan.picks.length >= limit) break;
    const at = millis(slot);
    const refused: [Candidate, MissReason][] = [];
    let chosen: Candidate | undefined;
    for (const candidate of [...pool].sort(byUse)) {
      const reason = refusal(candidate, at, now, input.minGapDays);
      if (reason === null) {
        chosen = candidate;
        break;
      }
      refused.push([candidate, reason]);
    }
    if (chosen === undefined) {
      plan.misses.push({ slot, reason: missReason(refused) });
      continue;
    }
    plan.picks.push({ slot, itemId: chosen.item.id, lastUsedAt: chosen.lastUsedText, uses: chosen.uses });
    chosen.lastUsed = at;
    chosen.lastUsedText = slot;
    chosen.uses += 1;
  }
  return plan;
}

/** What the database says about one item of a pool. */
export interface PoolItemFacts {
  readonly id: string;
  readonly lastUsedAt: string;
  readonly uses: number;
  readonly providerIds: readonly string[];
  readonly blocked: ItemBlock | null;
}

/** What the database says about a pool and its queue: the slots, the instants already held, and who authors its posts. */
export interface PoolFacts {
  readonly minGapDays: number;
  readonly tz: string;
  readonly paused: boolean;
  readonly authorRank: number;
  readonly slots: readonly Slot[];
  readonly held: readonly string[];
  readonly items: readonly PoolItemFacts[];
}

/** The duplicate window in days and the dispatch margin in seconds of each provider; one that is not listed has none. */
export interface ProviderLimits {
  readonly windows: Readonly<Record<string, number>>;
  readonly margins: Readonly<Record<string, number>>;
}

/** Why the last fill left a slot free, or `ok` when it left none. */
export type FillStatus = "ok" | MissReason | "author_unavailable" | "queue_paused" | "no_free_slot";

export interface PoolPlan extends FillPlan {
  readonly status: FillStatus;
}

const SECONDS_PER_DAY = 86_400;

/** How far ahead the slots held by other posts matter: the horizon plus the longest dispatch margin of any provider. */
export const heldWindowSeconds = (limits: ProviderLimits): number =>
  EVERGREEN_LIMITS.horizonDays * SECONDS_PER_DAY + Math.max(0, ...Object.values(limits.margins));

const EDITOR_RANK = 3;
const HOURS_PER_DAY = 24;

const largest = (ids: readonly string[], table: Readonly<Record<string, number>>): number =>
  Math.max(0, ...ids.map((id) => (Object.hasOwn(table, id) ? (table[id] ?? 0) : 0)));

function statusOf(free: number, plan: FillPlan): FillStatus {
  if (free === 0) return "no_free_slot";
  return plan.misses[0]?.reason ?? "ok";
}

/**
 * The plan of one pool at one instant: the free slots of its queue in the horizon, given by `planFills` to the items,
 * with the duplicate window and the dispatch margin of each item's providers. A paused queue or an author who can no
 * longer write plans nothing. The one function the worker's fill and the screen's preview both call, so they agree.
 */
export function planPool(facts: PoolFacts, now: string, limits: ProviderLimits): PoolPlan {
  if (facts.paused) return { picks: [], misses: [], status: "queue_paused" };
  if (facts.authorRank < EDITOR_RANK) return { picks: [], misses: [], status: "author_unavailable" };
  const until = Temporal.Instant.from(now).add({ hours: EVERGREEN_LIMITS.horizonDays * HOURS_PER_DAY });
  const free = openSlots(
    facts.slots,
    facts.tz,
    now,
    until.toString(),
    new Set(facts.held),
    EVERGREEN_LIMITS.picksPerPlan,
  );
  const items = facts.items.map(
    (one): EvergreenItem => ({
      id: one.id,
      lastUsedAt: one.lastUsedAt,
      uses: one.uses,
      windowDays: largest(one.providerIds, limits.windows),
      marginSeconds: largest(one.providerIds, limits.margins),
      blocked: one.blocked,
    }),
  );
  const plan = planFills({ now, minGapDays: facts.minGapDays, slots: free, items });
  return { ...plan, status: statusOf(free.length, plan) };
}
