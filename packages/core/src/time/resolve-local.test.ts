import { describe, expect, it } from "vitest";
import { VECTORS } from "../../test/support/resolve-local.vectors.js";
import {
  localOf,
  nextValidLocal,
  type Resolution,
  type ResolvePolicy,
  resolveLocal,
  zoneIsKnown,
} from "./resolve-local.js";

// Each row was worked out by hand from the zone's offsets that day.
describe("resolveLocal automatic", () => {
  const ROWS: [string, string, string, string, Resolution][] = [
    [
      "a New York gap shifts forward by the gap",
      "2027-03-14T02:30",
      "America/New_York",
      "2027-03-14T07:30:00Z",
      "gap_shifted",
    ],
    [
      "the minute after a New York gap",
      "2027-03-14T03:00",
      "America/New_York",
      "2027-03-14T07:00:00Z",
      "unique",
    ],
    [
      "the minute after a New York fold",
      "2027-11-07T02:00",
      "America/New_York",
      "2027-11-07T07:00:00Z",
      "unique",
    ],
    ["a skipped day in Apia", "2011-12-30T12:00", "Pacific/Apia", "2011-12-30T22:00:00Z", "gap_shifted"],
    [
      "a New York fold takes the earlier time",
      "2027-11-07T01:30",
      "America/New_York",
      "2027-11-07T05:30:00Z",
      "fold_earlier",
    ],
    [
      "a unique time with seconds",
      "2027-06-15T09:00:30",
      "America/New_York",
      "2027-06-15T13:00:30Z",
      "unique",
    ],
    ["midnight in Tokyo", "2027-01-01T00:00", "Asia/Tokyo", "2026-12-31T15:00:00Z", "unique"],
  ];
  it.each(ROWS)("%s", (_what, local, zone, instant, resolution) => {
    expect(resolveLocal(local, zone, "automatic")).toEqual({ ok: true, instant, resolution });
  });
});

describe("resolveLocal user policy", () => {
  const NY = "America/New_York";
  const ROWS: [string, string, "earlier" | "later" | null | undefined, object][] = [
    ["a gap is refused", "2027-03-14T02:30", "earlier", { ok: false, code: "local_time_nonexistent" }],
    ["a fold needs a choice", "2027-11-07T01:30", null, { ok: false, code: "local_time_ambiguous" }],
    [
      "a fold with no choice made at all",
      "2027-11-07T01:30",
      undefined,
      { ok: false, code: "local_time_ambiguous" },
    ],
    [
      "a fold with the earlier choice",
      "2027-11-07T01:30",
      "earlier",
      { ok: true, instant: "2027-11-07T05:30:00Z", resolution: "fold_earlier" },
    ],
    [
      "a fold with the later choice",
      "2027-11-07T01:30",
      "later",
      { ok: true, instant: "2027-11-07T06:30:00Z", resolution: "fold_later" },
    ],
    [
      "a unique time needs no choice",
      "2027-06-15T09:00",
      null,
      { ok: true, instant: "2027-06-15T13:00:00Z", resolution: "unique" },
    ],
  ];
  it.each(ROWS)("%s", (_what, local, choice, expected) => {
    expect(resolveLocal(local, NY, { user: choice } as ResolvePolicy)).toEqual(expected);
  });
});

describe("resolveLocal refusals", () => {
  const ROWS: [string, string, string, string][] = [
    ["an unknown zone", "2027-03-14T10:00", "Mars/Base", "invalid_zone"],
    ["an empty zone", "2027-03-14T10:00", "", "invalid_zone"],
    ["an offset in place of a zone", "2027-03-14T10:00", "+05:00", "invalid_zone"],
    ["an over-long zone", "2027-03-14T10:00", "x".repeat(65), "invalid_zone"],
    ["a zone spelled in lower case", "2027-03-14T10:00", "america/new_york", "invalid_zone"],
    ["a leap second", "2027-06-30T23:59:60", "UTC", "invalid_local"],
    ["a day that does not exist", "2027-02-30T10:00", "UTC", "invalid_local"],
    ["a date with no time", "2027-03-14", "UTC", "invalid_local"],
    ["an hour of 25", "2027-03-14T25:00", "UTC", "invalid_local"],
    ["a time with a Z", "2027-03-14T02:30Z", "UTC", "invalid_local"],
    ["a time with an offset", "2027-03-14T02:30+01:00", "UTC", "invalid_local"],
    ["an over-long text", "x".repeat(40), "UTC", "invalid_local"],
  ];
  it.each(ROWS)("%s", (_what, local, zone, code) => {
    expect(resolveLocal(local, zone, "automatic")).toEqual({ ok: false, code });
  });
});

describe("zoneIsKnown", () => {
  it.each([
    ["a city zone", "Europe/Berlin", true],
    ["UTC", "UTC", true],
    ["the old spelling of Kolkata", "Asia/Calcutta", true],
    ["the new spelling of Kolkata", "Asia/Kolkata", true],
    ["the old spelling of Kyiv", "Europe/Kiev", true],
    ["an offset", "+02:00", false],
    ["an offset in words", "UTC+2", false],
    ["an unknown zone", "Mars/Base", false],
    ["an empty text", "", false],
    ["a zone spelled in lower case", "europe/berlin", false],
  ])("%s", (_what, zone, known) => {
    expect(zoneIsKnown(zone)).toBe(known);
  });
});

describe("localOf", () => {
  it.each([
    ["a zone with no clock change", "2026-12-09T09:00:00Z", "Asia/Riyadh", "2026-12-09", "12:00"],
    ["a summer instant in New York", "2031-07-01T12:00:00Z", "America/New_York", "2031-07-01", "08:00"],
    [
      "an instant that is the next day there",
      "2026-12-09T22:30:00Z",
      "Pacific/Auckland",
      "2026-12-10",
      "11:30",
    ],
  ])("%s", (_what, instant, zone, date, time) => {
    expect(localOf(instant, zone)).toEqual({ date, time });
  });
});

describe("nextValidLocal", () => {
  it.each([
    ["a one-hour gap in Berlin", "2026-03-29T02:30", "Europe/Berlin", "2026-03-29T03:00"],
    ["a 30-minute gap in Lord_Howe", "2026-10-04T02:15", "Australia/Lord_Howe", "2026-10-04T02:30"],
    ["a gap at midnight in Santiago", "2026-09-06T00:30", "America/Santiago", "2026-09-06T01:00"],
    ["a skipped day in Apia", "2011-12-30T12:00", "Pacific/Apia", "2011-12-31T00:00"],
    ["a time that exists", "2026-03-29T03:00", "Europe/Berlin", null],
    ["a time in a fold", "2026-10-25T02:30", "Europe/Berlin", null],
    ["an unknown zone", "2026-03-29T02:30", "Mars/Base", null],
    ["a text that is no time", "soon", "Europe/Berlin", null],
  ])("%s", (_what, local, zone, expected) => {
    expect(nextValidLocal(local, zone)).toBe(expected);
  });
});

// Instants from the IANA release of the runtime's own zone data. A gap refuses `earlier` and `later` under the user
// policy, which only a fold can honour.
describe("resolveLocal matches the zone vector table for every zone and both policies", () => {
  it("holds the whole table", () => {
    expect(VECTORS).toHaveLength(78);
  });
  it.each(VECTORS)("%s %s %s", (zone, local, mode, expected) => {
    const policy: ResolvePolicy = mode === "compatible" ? "automatic" : { user: mode };
    const answer = resolveLocal(local, zone, policy);
    expect(answer.ok ? answer.instant : answer.code).toBe(expected);
  });
});
