import { describe, expect, it } from "vitest";
import { weekRange } from "./all-clients-data";

// The week of the all-clients calendar starts at midnight of the viewer's zone and is stepped by calendar days, so a
// daylight-saving change inside it moves neither the first day nor the length of a day.
describe("the week of the all-clients calendar", () => {
  it.each([
    [
      "a week that crosses the 8 March change",
      0,
      "America/New_York",
      "2026-03-02T15:00:00Z",
      "2026-03-02T05:00:00.000Z",
      "2026-03-09T04:00:00.000Z",
    ],
    [
      "the next week, which starts after the 25 October change",
      1,
      "Europe/Berlin",
      "2026-10-20T10:00:00Z",
      "2026-10-26T23:00:00.000Z",
      "2026-11-02T23:00:00.000Z",
    ],
    [
      "a moment that is still the day before in the zone",
      0,
      "America/New_York",
      "2026-03-02T04:30:00Z",
      "2026-03-01T05:00:00.000Z",
      "2026-03-08T05:00:00.000Z",
    ],
    [
      "a day whose midnight the change skips starts at its first valid instant",
      0,
      "America/Santiago",
      "2026-09-06T12:00:00Z",
      "2026-09-06T04:00:00.000Z",
      "2026-09-13T03:00:00.000Z",
    ],
    [
      "the next week, whose first day is the one whose midnight is skipped",
      1,
      "America/Santiago",
      "2026-08-30T12:00:00Z",
      "2026-09-06T04:00:00.000Z",
      "2026-09-13T03:00:00.000Z",
    ],
  ])("%s", (_title, offset, zone, now, from, to) => {
    const range = weekRange(offset, zone, new Date(now));
    expect(new Date(range.from).toISOString()).toBe(from);
    expect(new Date(range.to).toISOString()).toBe(to);
  });
});
