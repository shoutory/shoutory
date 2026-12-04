import { CALENDAR_STATES } from "@shoutory/core/calendar";
import { describe, expect, it } from "vitest";
import type { CalendarItem } from "./calendar-data";
import { factsOfItem, GROUP_KEYS, needsAttention, STATUS_GROUPS, statesOf } from "./status-groups";

// The states are the server's own list, so a state added there and not placed in a group fails the first row.
const API_STATES = CALENDAR_STATES;

const item = (state: string, holdReason: string | null = null): CalendarItem => ({
  variant_id: "v",
  post_id: "p",
  channel_id: "c",
  locale: null,
  due_at: "2026-12-01T09:00:00.000Z",
  local_due: "2026-12-01T10:00:00",
  due_tz: "UTC",
  state,
  hold_reason: holdReason,
  author_kind: "user",
  excerpt: null,
  labels: [],
  actions: [],
  move_reason: null,
  approval_covers: false,
});

describe("the status groups", () => {
  it("place every state of the calendar read in exactly one group, cancelled apart", () => {
    const placed = GROUP_KEYS.flatMap((group) => [...STATUS_GROUPS[group]]);
    expect(new Set(placed).size).toBe(placed.length);
    expect([...placed, "cancelled"].sort()).toEqual([...API_STATES].sort());
  });

  it.each([
    [null, null],
    ["draft", "draft"],
    ["published", "published,settled"],
  ] as const)("sends the states of %s", (group, states) => {
    expect(statesOf(group)).toBe(states);
  });

  it.each([
    ["missed", null, true],
    ["needs_human", null, true],
    ["scheduled", "held_media", true],
    ["scheduled", null, false],
    ["published", null, false],
  ])("a %s item with hold reason %s needs attention: %s", (state, hold, expected) => {
    expect(needsAttention(item(state, hold))).toBe(expected);
  });

  it.each([
    ["draft", null, "draft"],
    ["held", null, "scheduled"],
    ["settled", "published", "scheduled"],
    ["in_progress", "processing", "scheduled"],
    ["needs_human", "needs_human", "scheduled"],
  ])("reads %s as the operation state %s for the status words", (state, operation, schedule) => {
    expect(factsOfItem(item(state))).toMatchObject({ state: operation, scheduleState: schedule });
  });
});
