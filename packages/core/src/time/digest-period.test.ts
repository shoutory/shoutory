import { describe, expect, it } from "vitest";
import { type DigestSchedule, digestPeriod, isNewPeriod } from "./digest-period.js";

const daily = (zone: string, localTime = "08:00"): DigestSchedule => ({
  frequency: "daily",
  localTime,
  zone,
});
const weekly = (zone: string, localTime = "08:00"): DigestSchedule => ({
  frequency: "weekly",
  localTime,
  zone,
});

const PERIODS: [string, string, DigestSchedule, string, string][] = [
  [
    "daily in UTC, after the time",
    "2026-03-10T09:00:00Z",
    daily("UTC"),
    "2026-03-09T08:00:00Z",
    "2026-03-10T08:00:00Z",
  ],
  [
    "daily in UTC, before the time",
    "2026-03-10T07:00:00Z",
    daily("UTC"),
    "2026-03-08T08:00:00Z",
    "2026-03-09T08:00:00Z",
  ],
  [
    "a custom time",
    "2026-03-10T20:00:00Z",
    daily("UTC", "17:45"),
    "2026-03-09T17:45:00Z",
    "2026-03-10T17:45:00Z",
  ],
  [
    "a custom zone",
    "2026-03-10T09:00:00Z",
    daily("Asia/Riyadh"),
    "2026-03-09T05:00:00Z",
    "2026-03-10T05:00:00Z",
  ],
  [
    "weekly, which ends on the Monday of its week (2026-03-09)",
    "2026-03-12T09:00:00Z",
    weekly("UTC"),
    "2026-03-02T08:00:00Z",
    "2026-03-09T08:00:00Z",
  ],
  [
    "weekly on the Monday before its time, which ends the Monday before",
    "2026-03-09T07:00:00Z",
    weekly("UTC"),
    "2026-02-23T08:00:00Z",
    "2026-03-02T08:00:00Z",
  ],
];

describe("the period of a digest", () => {
  it.each(PERIODS)("%s", (_name, now, schedule, start, end) => {
    expect(digestPeriod(now, schedule)).toEqual({ start, end });
  });

  it("is 25 hours across the end of daylight time in Pacific/Chatham and 08:00 local on both sides", () => {
    // Daylight time ends 2026-04-05 03:45 local, so 08:00 is at +13:45 on the 4th and at +12:45 on the 5th: 25 hours.
    const period = digestPeriod("2026-04-04T20:00:00Z", daily("Pacific/Chatham"));
    expect(period).toEqual({ start: "2026-04-03T18:15:00Z", end: "2026-04-04T19:15:00Z" });
    expect(Date.parse(period?.end ?? "") - Date.parse(period?.start ?? "")).toBe(25 * 3_600_000);
  });

  it.each([
    ["no earlier period", null, true],
    ["an earlier start", "2026-03-08T08:00:00Z", true],
    ["the same start", "2026-03-09T08:00:00Z", false],
    ["a later start", "2026-03-10T08:00:00Z", false],
  ])("a period is new when the member has %s", (_name, last, expected) => {
    expect(isNewPeriod({ start: "2026-03-09T08:00:00Z", end: "2026-03-10T08:00:00Z" }, last)).toBe(expected);
  });

  it("shifts a time that does not exist forward instead of skipping the day", () => {
    // 02:30 does not exist on 2026-03-08 in New York; the period ends at 03:30 local that day.
    expect(digestPeriod("2026-03-08T12:00:00Z", daily("America/New_York", "02:30"))?.end).toBe(
      "2026-03-08T07:30:00Z",
    );
  });

  it.each([["Not/AZone"], ["+05:00"]])("answers null for the zone %s", (zone) => {
    expect(digestPeriod("2026-03-10T09:00:00Z", daily(zone))).toBeNull();
  });
});
