import { localOf } from "@shoutory/core/time";
import { dateParts } from "@shoutory/core/time/rrule";
import { describe, expect, it } from "vitest";
import { type AttentionInput, attentionOf } from "./attention.js";

const NOW = new Date("2026-03-04T10:00:00Z"); // a Wednesday
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const at = (offsetMs: number) => new Date(NOW.getTime() + offsetMs);

const quiet: AttentionInput = {
  now: NOW,
  channels: [],
  expiring: [],
  queues: [],
  approvals: [],
  unapprovable: [],
  needsPerson: [],
};
const events = (input: Partial<AttentionInput>) =>
  attentionOf({ ...quiet, ...input }).map((item) => `${item.event}:${item.subject.id}`);

// A queue whose one slot falls exactly at the instant, in the zone given, so a case names its distance from now.
function queueAt(instant: Date, tz = "UTC", claimed: Date[] = [], paused = false) {
  const shown = localOf(instant.toISOString(), tz);
  return {
    id: "queue-1",
    name: "queue",
    tz,
    paused,
    slots: [{ weekday: dateParts(shown.date).weekday, localTime: shown.time }],
    claimed,
  };
}

describe("attention: a channel whose token ends and cannot refresh", () => {
  it.each([
    ["ends in 6 days 23 hours", 7 * DAY - HOUR, true],
    ["ends in 5 minutes", 5 * 60_000, true],
  ])("lists a channel that %s", (_name, offset, listed) => {
    const found = events({
      channels: [{ id: "channel-1", name: "channel", state: "connected" }],
      expiring: [{ channel_id: "channel-1", access_expires_at: at(offset) }],
    });
    expect(found.includes("channel.token_expiring:channel-1")).toBe(listed);
  });

  it.each([
    ["needs_reconnect", true],
    ["revoked_by_provider", true],
    ["connected", false],
    ["disabled", false],
    ["disconnected", false],
  ])("a channel in the state %s needs a reconnect: %s", (state, listed) => {
    const found = events({ channels: [{ id: "channel-1", name: "channel", state }] });
    expect(found.includes("channel.needs_reconnect:channel-1")).toBe(listed);
  });
});

describe("attention: a day in the next 7 with a queue slot and no claim", () => {
  it.each([
    ["a slot 6 days 23 hours ahead is inside the 7 days", queueAt(at(7 * DAY - HOUR)), true],
    [
      "a slot that passed an hour ago comes round again 6 days 23 hours ahead, still inside",
      queueAt(at(-HOUR)),
      true,
    ],
    ["a slot later today counts", queueAt(at(HOUR)), true],
    ["a claim on the slot's day clears it", queueAt(at(2 * DAY), "UTC", [at(2 * DAY)]), false],
    ["a claim on another day does not clear it", queueAt(at(2 * DAY), "UTC", [at(3 * DAY)]), true],
    [
      "a claim earlier on the same day clears it, though it is past",
      { ...queueAt(at(HOUR)), claimed: [at(-HOUR)] },
      false,
    ],
    ["a paused queue is not asked to hold posts", queueAt(at(2 * DAY), "UTC", [], true), false],
    ["a queue with no slot has no empty day", { ...queueAt(at(2 * DAY)), slots: [] }, false],
  ])("%s", (_name, queue, listed) => {
    expect(events({ queues: [queue] }).includes("queue.day_empty:queue-1")).toBe(listed);
  });

  it("reads the day in the queue's zone, not in UTC", () => {
    // 2026-03-10 23:30 UTC is already the 11th in Auckland; the claim at 2026-03-11 02:00 UTC is the 11th there as well.
    const slot = new Date("2026-03-10T23:30:00Z");
    const claim = new Date("2026-03-11T02:00:00Z");
    const queue = queueAt(slot, "Pacific/Auckland", [claim]);
    expect(events({ queues: [queue] })).toEqual([]);
    expect(events({ queues: [queueAt(slot, "Pacific/Auckland", [])] })).toEqual(["queue.day_empty:queue-1"]);
  });

  it("names the day in the queue's zone", () => {
    const [item] = attentionOf({
      ...quiet,
      queues: [queueAt(new Date("2026-03-10T23:30:00Z"), "Pacific/Auckland")],
    });
    expect([item?.at, item?.zone]).toEqual(["2026-03-11", "Pacific/Auckland"]);
  });
});

describe("attention: an approval waiting more than 24 hours", () => {
  it.each([
    ["24 hours 1 minute", 24 * HOUR + 60_000, true],
    ["exactly 24 hours", 24 * HOUR, false],
    ["23 hours 59 minutes", 24 * HOUR - 60_000, false],
  ])("an approval open for %s is listed: %s", (_name, waited, listed) => {
    const found = events({ approvals: [{ post_id: "post-1", title: "t", created_at: at(-waited) }] });
    expect(found.includes("approval.waiting_overdue:post-1")).toBe(listed);
  });
});

describe("attention: a post that needs a person", () => {
  it("lists each post the reads handed over, newest first, with its fix page", () => {
    const found = attentionOf({
      ...quiet,
      needsPerson: [
        { post_id: "post-1", title: "first", updated_at: at(-HOUR) },
        { post_id: "post-2", title: "second", updated_at: at(-2 * HOUR) },
      ],
    });
    expect(found.map((item) => [item.subject.id, item.fix, item.reason])).toEqual([
      ["post-1", "posts", "post_needs_a_person"],
      ["post-2", "posts", "post_needs_a_person"],
    ]);
  });
});

describe("attention: the whole list", () => {
  it("holds at most 50 items and puts the rules in the order channel, queue, approval, post", () => {
    const needsPerson = Array.from({ length: 60 }, (_, index) => ({
      post_id: `post-${index}`,
      title: "t",
      updated_at: at(-index * HOUR),
    }));
    const found = attentionOf({
      ...quiet,
      channels: [{ id: "channel-1", name: "channel", state: "needs_reconnect" }],
      approvals: [{ post_id: "post-a", title: "t", created_at: at(-30 * HOUR) }],
      unapprovable: [{ post_id: "post-b", title: "t", created_at: at(-HOUR) }],
      needsPerson,
    });
    expect(found).toHaveLength(50);
    expect(found.slice(0, 3).map((item) => item.event)).toEqual([
      "channel.needs_reconnect",
      "approval.nobody_can_decide",
      "approval.waiting_overdue",
    ]);
  });
});
