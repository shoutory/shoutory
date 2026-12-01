import { describe, expect, it } from "vitest";
import { calendarPath, type Filters, queryRange } from "./query-range";

const NONE: Filters = { channels: [], labels: [], campaigns: [], status: null, kinds: [] };

// The same rows run in the Chatham project (a host zone with a 45-minute offset): the range is the viewer's zone, never the host's.
const RANGES = [
  // Berlin leaves summer time on 2026-10-25: the month grid starts 2026-09-28 (+02:00) and ends 2026-11-09 (+01:00).
  [
    "a six-week month across a clock change",
    "month",
    "2026-10-15",
    1,
    "Europe/Berlin",
    "2026-09-27T22:00:00Z",
    "2026-11-08T23:00:00Z",
  ],
  [
    "a month grid that starts on Sunday",
    "month",
    "2026-12-10",
    7,
    "UTC",
    "2026-11-29T00:00:00Z",
    "2027-01-10T00:00:00Z",
  ],
  [
    "a week that starts on Monday",
    "week",
    "2026-12-02",
    1,
    "UTC",
    "2026-11-30T00:00:00Z",
    "2026-12-07T00:00:00Z",
  ],
  [
    "a week that starts on Saturday",
    "week",
    "2026-12-02",
    6,
    "Asia/Riyadh",
    "2026-11-27T21:00:00Z",
    "2026-12-04T21:00:00Z",
  ],
  ["a list over one week", "list", "2026-12-02", 7, "UTC", "2026-11-29T00:00:00Z", "2026-12-06T00:00:00Z"],
  [
    "a day with a spring-forward in it",
    "day",
    "2027-03-28",
    1,
    "Europe/Berlin",
    "2027-03-27T23:00:00Z",
    "2027-03-28T22:00:00Z",
  ],
] as const;

describe("the instants a view covers", () => {
  it.each(RANGES)("is %s", (_name, view, date, firstDay, zone, from, to) => {
    expect(queryRange(view, date, firstDay, zone)).toEqual({ from, to });
  });
});

describe("the path of the calendar read", () => {
  const range = { from: "2026-12-01T00:00:00Z", to: "2026-12-08T00:00:00Z" };
  const ID = "0190a000-0000-7000-8000-0000000000a1";

  it("sends the range and no filter that is empty", () => {
    const query = new URLSearchParams(calendarPath("ws-1", range, NONE).split("?")[1]);
    expect([...query.keys()]).toEqual(["from", "to"]);
  });

  it("sends each filter as its list of ids and the status group as its states, at most ten ids", () => {
    const many = Array.from({ length: 12 }, (_, at) => `id-${at}`);
    const path = calendarPath("ws-1", range, {
      channels: [ID],
      labels: many,
      campaigns: [],
      status: "draft",
      kinds: ["user"],
    });
    const query = new URLSearchParams(path.split("?")[1]);
    expect(path.startsWith("/api/v1/workspaces/ws-1/calendar?")).toBe(true);
    expect(query.get("channels")).toBe(ID);
    expect(query.get("labels")?.split(",")).toHaveLength(10);
    expect(query.get("states")).toBe("draft");
    expect(query.get("author_kinds")).toBe("user");
    expect(query.has("campaigns")).toBe(false);
  });
});
