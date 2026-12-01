import { describe, expect, it } from "vitest";
import {
  EVERGREEN_LIMITS,
  type EvergreenItem,
  type FillInput,
  type PoolFacts,
  type PoolItemFacts,
  planFills,
  planPool,
} from "./pick.js";

const NOW = "2026-12-01T00:00:00Z";
const DAY = 86_400_000;
const START = Temporal.Instant.from(NOW).epochMilliseconds;
const at = (days: number, extraMs = 0): string =>
  Temporal.Instant.fromEpochMilliseconds(START + days * DAY + extraMs).toString();

const item = (id: string, overrides: Partial<EvergreenItem> = {}): EvergreenItem => ({
  id,
  lastUsedAt: at(-60),
  uses: 1,
  windowDays: 0,
  marginSeconds: 0,
  blocked: null,
  ...overrides,
});
const input = (overrides: Partial<FillInput>): FillInput => ({
  now: NOW,
  minGapDays: 7,
  slots: [at(1)],
  items: [item("a")],
  ...overrides,
});

describe("the pick rule: least recently used, minimum gap in days and the strictest duplicate window", () => {
  const PICKS: [string, Partial<FillInput>, { slot: string; itemId: string }[]][] = [
    [
      "the least recently used item is first",
      { items: [item("new", { lastUsedAt: at(-10) }), item("old", { lastUsedAt: at(-50) })] },
      [{ slot: at(1), itemId: "old" }],
    ],
    [
      "fewer uses win a tie on the last use",
      { items: [item("often", { uses: 5 }), item("never", { uses: 0 })] },
      [{ slot: at(1), itemId: "never" }],
    ],
    ["the id breaks a full tie", { items: [item("b"), item("a")] }, [{ slot: at(1), itemId: "a" }]],
    [
      "a slot exactly the gap after the last use is allowed",
      { items: [item("a", { lastUsedAt: at(-6) })] },
      [{ slot: at(1), itemId: "a" }],
    ],
    [
      "the gap is measured from the slot instant, in both directions: a last use ahead of the slot counts",
      { slots: [at(1)], items: [item("a", { lastUsedAt: at(8) })] },
      [{ slot: at(1), itemId: "a" }],
    ],
    [
      "a duplicate window longer than the gap is the one that holds",
      { items: [item("a", { lastUsedAt: at(-6), windowDays: 30 }), item("b", { lastUsedAt: at(-6) })] },
      [{ slot: at(1), itemId: "b" }],
    ],
  ];
  it.each(PICKS)("%s", (_title, overrides, picks) => {
    expect(planFills(input(overrides)).picks.map(({ slot, itemId }) => ({ slot, itemId }))).toEqual(picks);
  });
});

describe("a slot with no eligible item stays free and says why", () => {
  const MISSES: [string, Partial<FillInput>, string][] = [
    ["an empty pool", { items: [] }, "pool_empty"],
    ["one millisecond short of the gap", { items: [item("a", { lastUsedAt: at(-6, 1) })] }, "within_gap"],
    [
      "a last use ahead of the slot closer than the gap",
      { items: [item("a", { lastUsedAt: at(5) })] },
      "within_gap",
    ],
    [
      "a duplicate window of the strictest channel",
      { items: [item("a", { lastUsedAt: at(-20), windowDays: 30 })] },
      "within_gap",
    ],
    [
      "a slot closer than the dispatch margin of a target channel",
      { items: [item("a", { marginSeconds: 2 * 86_400 })] },
      "too_soon",
    ],
    [
      "every item blocked gives the block of the first",
      {
        items: [
          item("a", { lastUsedAt: at(-50), blocked: "channel_not_in_queue" }),
          item("b", { lastUsedAt: at(-10), blocked: "source_deleted" }),
        ],
      },
      "channel_not_in_queue",
    ],
    [
      "an unblocked item that is within the gap names the gap, not the block of another",
      {
        items: [
          item("a", { lastUsedAt: at(-50), blocked: "source_deleted" }),
          item("b", { lastUsedAt: at(-2) }),
        ],
      },
      "within_gap",
    ],
  ];
  it.each(MISSES)("leaves the slot free with a reason: %s", (_title, overrides, reason) => {
    const plan = planFills(input(overrides));
    expect(plan.picks).toEqual([]);
    expect(plan.misses).toEqual([{ slot: at(1), reason }]);
  });

  it("skips a blocked item and picks the next one", () => {
    const plan = planFills(
      input({ items: [item("a", { lastUsedAt: at(-50), blocked: "channel_not_connected" }), item("b")] }),
    );
    expect(plan.picks.map((pick) => pick.itemId)).toEqual(["b"]);
  });
});

describe("a fill plan over several slots", () => {
  it("never gives one item twice inside the gap, because each pick counts as a use at its slot", () => {
    const plan = planFills(input({ slots: [at(1), at(3)], items: [item("a")] }));
    expect(plan.picks.map((pick) => pick.slot)).toEqual([at(1)]);
    expect(plan.misses).toEqual([{ slot: at(3), reason: "within_gap" }]);
  });

  it("gives the same item again once the gap has passed, and hands the apply the state each pick was made from", () => {
    const plan = planFills(input({ slots: [at(1), at(9)], items: [item("a", { uses: 2 })] }));
    expect(plan.picks).toEqual([
      { slot: at(1), itemId: "a", lastUsedAt: at(-60), uses: 2 },
      { slot: at(9), itemId: "a", lastUsedAt: at(1), uses: 3 },
    ]);
  });

  it("spreads two items over two close slots", () => {
    const plan = planFills(input({ slots: [at(1), at(2)], items: [item("a"), item("b")] }));
    expect(plan.picks.map((pick) => pick.itemId)).toEqual(["a", "b"]);
  });

  it("stops at the pick limit and leaves later slots unplanned", () => {
    const slots = Array.from({ length: EVERGREEN_LIMITS.picksPerPlan + 5 }, (_, day) => at(day + 1));
    const items = slots.map((_, number) => item(`item-${String(number).padStart(3, "0")}`));
    const plan = planFills(input({ slots, items }));
    expect(plan.picks).toHaveLength(EVERGREEN_LIMITS.picksPerPlan);
    expect(plan.misses).toEqual([]);
  });
});

const DAILY = [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({ weekday, localTime: "09:00" }));
const NINE = (days: number): string => at(days, 9 * 3_600_000);
const fact = (id: string, overrides: Partial<PoolItemFacts> = {}): PoolItemFacts => ({
  id,
  lastUsedAt: at(-60),
  uses: 1,
  providerIds: ["p"],
  blocked: null,
  ...overrides,
});
const pool = (overrides: Partial<PoolFacts> = {}): PoolFacts => ({
  minGapDays: 7,
  tz: "UTC",
  paused: false,
  authorRank: 3,
  slots: DAILY,
  held: [],
  items: [fact("a")],
  ...overrides,
});
const NO_LIMITS = { margins: {}, windows: {} };
const slotsOf = (facts: PoolFacts, limits = NO_LIMITS) =>
  planPool(facts, NOW, limits).picks.map((pick) => pick.slot);

describe("the plan of a whole pool", () => {
  const STATUSES: [string, Partial<PoolFacts>, string][] = [
    ["every slot of the week filled", { items: "abcdefg".split("").map((id) => fact(id)) }, "ok"],
    ["a slot left free inside the gap names the gap", {}, "within_gap"],
    ["an empty pool", { items: [] }, "pool_empty"],
    ["a paused queue", { paused: true }, "queue_paused"],
    ["an author below an editor", { authorRank: 2 }, "author_unavailable"],
    ["no free slot in the horizon", { held: [0, 1, 2, 3, 4, 5, 6].map(NINE) }, "no_free_slot"],
  ];
  it.each(STATUSES)("%s gives the status %s", (_title, overrides, status) => {
    expect(planPool(pool(overrides), NOW, NO_LIMITS).status).toBe(status);
  });

  it("plans a seven-day horizon of free slots, one item inside the gap at a time", () => {
    expect(slotsOf(pool())).toEqual([NINE(0)]);
    expect(slotsOf(pool({ items: "abcdefg".split("").map((id) => fact(id)) }))).toEqual(
      [0, 1, 2, 3, 4, 5, 6].map(NINE),
    );
  });

  it("leaves a slot a post already holds to that post", () => {
    expect(slotsOf(pool({ held: [NINE(0)] }))).toEqual([NINE(1)]);
  });

  it("plans nothing for a paused queue or an author below an editor", () => {
    expect(slotsOf(pool({ paused: true }))).toEqual([]);
    expect(slotsOf(pool({ authorRank: 1 }))).toEqual([]);
  });

  it("reads the duplicate window and the dispatch margin of the providers an item goes to", () => {
    const wide = { margins: {}, windows: { p: 90 } };
    expect(planPool(pool(), NOW, wide)).toMatchObject({ picks: [], status: "within_gap" });
    const late = { margins: { p: 2 * 86_400 }, windows: {} };
    expect(slotsOf(pool(), late)).toEqual([NINE(2)]);
    expect(slotsOf(pool(), { margins: { other: 9 }, windows: { other: 99 } })).toEqual([NINE(0)]);
  });
});
