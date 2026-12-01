import { describe, expect, it } from "vitest";
import { intervalOf, nextRun } from "./schedule.js";

const NOW = new Date(Date.UTC(2030, 0, 1, 12, 0, 0));
const minutes = (count: number) => new Date(NOW.getTime() + count * 60_000);

describe("intervalOf", () => {
  const CASES: [string, number, number | null, number][] = [
    ["the member's interval when the feed asks for less", 60, 30, 60],
    ["the feed's ttl as a floor", 15, 120, 120],
    ["no ttl", 45, null, 45],
    ["a ttl above a day, cut to a day", 60, 100000, 1440],
  ];
  it.each(CASES)("is %s", (_what, interval, ttl, expected) => {
    expect(intervalOf(interval, ttl)).toBe(expected);
  });
});

describe("nextRun", () => {
  const FAILED = { kind: "failure" } as const;
  const state = (failures: number, change: { interval?: number; ttl?: number | null } = {}) => ({
    failures,
    interval: 60,
    ttl: null,
    ...change,
  });
  const CASES: [string, Parameters<typeof nextRun>[1], Parameters<typeof nextRun>[2], number, number][] = [
    ["a success", state(0), { kind: "fetched" }, 0, 60],
    ["a 304 after failures", state(2), { kind: "not_modified" }, 0, 60],
    ["a success that ends a long streak", state(7), { kind: "fetched" }, 0, 60],
    ["the first failure", state(0), FAILED, 1, 60],
    ["the fourth failure", state(3), FAILED, 4, 60],
    ["the fifth failure, backed off once", state(4), FAILED, 5, 120],
    ["the sixth failure, backed off twice", state(5), FAILED, 6, 240],
    ["a long streak, cut to a day", state(30), FAILED, 31, 1440],
    ["a failure under a ttl floor", state(0, { interval: 15, ttl: 90 }), FAILED, 1, 90],
  ];
  it.each(CASES)("after %s", (_what, from, outcome, failures, delay) => {
    expect(nextRun(NOW, from, outcome)).toEqual({ failures, nextFetchAt: minutes(delay) });
  });
});
