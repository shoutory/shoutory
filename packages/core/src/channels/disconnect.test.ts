import { describe, expect, it } from "vitest";
import { impactOf, LIST_BOUND, type QueueUse, type RecurrenceUse } from "./disconnect.js";

const queues = (count: number): QueueUse[] =>
  Array.from({ length: count }, (_, at) => ({ id: `queue-${at}`, name: `Queue ${at}` }));
const rules = (count: number): RecurrenceUse[] =>
  Array.from({ length: count }, (_, at) => ({ id: `rule-${at}`, name: `Rule ${at}` }));

describe("the disconnect preview lists the queues that use the channel", () => {
  it("keeps every queue under the bound, truncates beyond it and never lets a queue stand in the way", () => {
    expect(impactOf([], [], queues(3), [])).toMatchObject({
      queues: queues(3),
      truncated: false,
      canDisconnect: true,
    });
    const over = impactOf([], [], queues(LIST_BOUND + 1), []);
    expect([over.queues.length, over.truncated, over.canDisconnect]).toEqual([LIST_BOUND, true, true]);
  });

  it("lists no queue when none is given", () => {
    expect(impactOf([], [], [], []).queues).toEqual([]);
  });
});

describe("the disconnect preview lists the recurrence rules that use the channel", () => {
  it("keeps every rule under the bound, truncates beyond it and never lets a rule stand in the way", () => {
    expect(impactOf([], [], [], rules(3))).toMatchObject({
      recurrences: rules(3),
      truncated: false,
      canDisconnect: true,
    });
    const over = impactOf([], [], [], rules(LIST_BOUND + 1));
    expect([over.recurrences.length, over.truncated, over.canDisconnect]).toEqual([LIST_BOUND, true, true]);
  });

  it("lists no rule when none is given", () => {
    expect(impactOf([], [], [], []).recurrences).toEqual([]);
  });
});
