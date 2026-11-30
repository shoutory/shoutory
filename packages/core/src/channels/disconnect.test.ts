import { describe, expect, it } from "vitest";
import { impactOf, LIST_BOUND, type QueueUse } from "./disconnect.js";

const queues = (count: number): QueueUse[] =>
  Array.from({ length: count }, (_, at) => ({ id: `queue-${at}`, name: `Queue ${at}` }));

describe("the disconnect preview lists the queues that use the channel", () => {
  it("keeps every queue under the bound, truncates beyond it and never lets a queue stand in the way", () => {
    expect(impactOf([], [], queues(3))).toMatchObject({
      queues: queues(3),
      truncated: false,
      canDisconnect: true,
    });
    const over = impactOf([], [], queues(LIST_BOUND + 1));
    expect([over.queues.length, over.truncated, over.canDisconnect]).toEqual([LIST_BOUND, true, true]);
  });

  it("lists no queue when none is given", () => {
    expect(impactOf([], [], []).queues).toEqual([]);
  });
});
