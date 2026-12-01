import { describe, expect, it } from "vitest";
import {
  dstNote,
  instantText,
  nextOccurrences,
  occurrenceAt,
  openSlots,
  queueSaveInput,
  type Slot,
} from "./queue.js";

const EVERY_DAY = (localTime: string): Slot[] =>
  [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({ weekday, localTime }));
const ON = (weekday: number, localTime: string): Slot => ({ weekday, localTime });

// Each row was worked out by hand from the zone's offsets that day. A slot is a weekday and a local time in one zone.
const OCCURRENCES: [string, Slot[], string, string, number, string[]][] = [
  [
    "a Berlin Sunday 09:00 stays 09:00 local across spring-forward",
    [ON(7, "09:00")],
    "Europe/Berlin",
    "2027-03-20T00:00:00Z",
    3,
    ["2027-03-21T08:00:00Z", "2027-03-28T07:00:00Z", "2027-04-04T07:00:00Z"],
  ],
  [
    "a Berlin 02:30 on the spring-forward day lands at 03:30 local",
    EVERY_DAY("02:30"),
    "Europe/Berlin",
    "2027-03-27T12:00:00Z",
    3,
    ["2027-03-28T01:30:00Z", "2027-03-29T00:30:00Z", "2027-03-30T00:30:00Z"],
  ],
  [
    "a Berlin 02:30 on the fall-back day takes the earlier instant",
    EVERY_DAY("02:30"),
    "Europe/Berlin",
    "2026-10-24T12:00:00Z",
    3,
    ["2026-10-25T00:30:00Z", "2026-10-26T01:30:00Z", "2026-10-27T01:30:00Z"],
  ],
  [
    "a Santiago Sunday 00:30 inside the gap lands at 01:30 local",
    [ON(7, "00:30")],
    "America/Santiago",
    "2026-09-01T00:00:00Z",
    2,
    ["2026-09-06T04:30:00Z", "2026-09-13T03:30:00Z"],
  ],
  [
    "a Santiago Saturday 23:30 in the fold takes the earlier instant",
    [ON(6, "23:30")],
    "America/Santiago",
    "2027-03-27T00:00:00Z",
    2,
    ["2027-03-28T02:30:00Z", "2027-04-04T02:30:00Z"],
  ],
  [
    "a Chatham Sunday 03:00 keeps its local time across the 45-minute offset and the fold",
    [ON(7, "03:00")],
    "Pacific/Chatham",
    "2027-03-27T00:00:00Z",
    2,
    ["2027-03-27T13:15:00Z", "2027-04-03T13:15:00Z"],
  ],
  [
    "two slots on one instant yield one",
    [ON(7, "02:30"), ON(7, "03:30")],
    "Europe/Berlin",
    "2027-03-27T12:00:00Z",
    2,
    ["2027-03-28T01:30:00Z", "2027-04-04T00:30:00Z"],
  ],
  [
    "an occurrence at exactly the start is not later than it",
    EVERY_DAY("09:00"),
    "Europe/Berlin",
    "2027-01-10T08:00:00Z",
    2,
    ["2027-01-11T08:00:00Z", "2027-01-12T08:00:00Z"],
  ],
  ["no slots give no occurrence", [], "Europe/Berlin", "2027-01-10T08:00:00Z", 3, []],
  ["asking for none gives none", [ON(1, "09:00")], "Europe/Berlin", "2027-01-10T08:00:00Z", 0, []],
];

describe("weekly slots keep the local time across spring-forward and fall-back; gap shifted, fold earlier, equal instants deduped", () => {
  it.each(OCCURRENCES)("%s", (_title, slots, zone, from, count, expected) => {
    expect(nextOccurrences(slots, zone, from, count)).toEqual(expected);
  });
});

describe("the daylight-saving note of the preview", () => {
  const ROWS: [string, Slot[], string, string, ReturnType<typeof dstNote>][] = [
    [
      "a change inside the next ten Berlin occurrences names the slot and where it lands",
      EVERY_DAY("09:00"),
      "Europe/Berlin",
      "2027-03-20T00:00:00Z",
      { changeAt: "2027-03-28T01:00:00Z", localTime: "09:00", instant: "2027-03-28T07:00:00Z" },
    ],
    ["a zone without changes has no note", EVERY_DAY("09:00"), "UTC", "2027-03-20T00:00:00Z", null],
    [
      "a change after the tenth occurrence has no note",
      [ON(1, "09:00")],
      "Europe/Berlin",
      "2027-01-04T00:00:00Z",
      null,
    ],
  ];
  it.each(ROWS)("%s", (_title, slots, zone, from, expected) => {
    expect(dstNote(slots, zone, from)).toEqual(expected);
  });
});

describe("a slot a member names must be exactly an occurrence", () => {
  const NINE = [{ weekday: 7, localTime: "09:00" }];
  const GAP = [{ weekday: 7, localTime: "02:30" }];
  it.each([
    ["an occurrence", NINE, "Europe/Berlin", "2027-03-28T07:00:00Z", "2027-03-28T07:00:00Z"],
    [
      "an occurrence written with milliseconds",
      NINE,
      "Europe/Berlin",
      "2027-03-28T07:00:00.000Z",
      "2027-03-28T07:00:00Z",
    ],
    ["seventeen seconds after an occurrence", NINE, "Europe/Berlin", "2027-03-28T07:00:17Z", null],
    ["the day after an occurrence", NINE, "Europe/Berlin", "2027-03-29T07:00:00Z", null],
    [
      "a gap slot at the time the gap shifts it to",
      GAP,
      "Europe/Berlin",
      "2027-03-28T01:30:00Z",
      "2027-03-28T01:30:00Z",
    ],
  ])("%s", (_title, slots, zone, named, expected) => {
    expect(occurrenceAt(slots, zone, named)).toBe(expected);
  });

  it("leaves out what falls after the until instant", () => {
    const daily = EVERY_DAY("09:00");
    const found = nextOccurrences(daily, "Europe/Berlin", "2027-01-10T08:00:00Z", 5, "2027-01-12T08:00:00Z");
    expect(found).toEqual(["2027-01-11T08:00:00Z", "2027-01-12T08:00:00Z"]);
  });

  it("writes an instant the way the expander does", () => {
    expect(instantText("2027-03-28T07:00:00.000Z")).toBe("2027-03-28T07:00:00Z");
    expect(instantText(new Date("2027-03-28T07:00:00.250Z"))).toBe("2027-03-28T07:00:00.25Z");
  });
});

describe("the queue input a member may save", () => {
  const VALID = {
    name: "Mornings",
    tz: "Europe/Berlin",
    slots: [{ weekday: 1, local_time: "09:00" }],
    channel_ids: ["0190a000-0000-7000-8000-0000000000d1"],
  };
  const slotsOf = (count: number) =>
    Array.from({ length: count }, (_, at) => ({
      weekday: (at % 7) + 1,
      local_time: `${String(at % 24).padStart(2, "0")}:${at < 24 ? "00" : "30"}`,
    }));
  const channelsOf = (count: number) =>
    Array.from({ length: count }, (_, at) => `0190a000-0000-7000-8000-${String(at).padStart(12, "0")}`);
  it.each([
    ["a valid queue", VALID, true],
    ["a name of 80 characters", { ...VALID, name: "n".repeat(80) }, true],
    ["a name of 81 characters", { ...VALID, name: "n".repeat(81) }, false],
    ["an empty name", { ...VALID, name: "  " }, false],
    ["50 slots", { ...VALID, slots: slotsOf(50) }, true],
    ["51 slots", { ...VALID, slots: slotsOf(51) }, false],
    ["50 channels", { ...VALID, channel_ids: channelsOf(50) }, true],
    ["51 channels", { ...VALID, channel_ids: channelsOf(51) }, false],
    ["weekday 0", { ...VALID, slots: [{ weekday: 0, local_time: "09:00" }] }, false],
    ["weekday 8", { ...VALID, slots: [{ weekday: 8, local_time: "09:00" }] }, false],
    ["a local time of 24:00", { ...VALID, slots: [{ weekday: 1, local_time: "24:00" }] }, false],
    ["a local time with seconds", { ...VALID, slots: [{ weekday: 1, local_time: "09:00:30" }] }, false],
    ["the same weekday and time twice", { ...VALID, slots: [VALID.slots[0], VALID.slots[0]] }, false],
    ["an offset in place of a zone", { ...VALID, tz: "+05:00" }, false],
    ["an unknown zone", { ...VALID, tz: "Mars/Base" }, false],
    ["a zone the city list lacks", { ...VALID, tz: "US/Pacific" }, true],
  ])("%s", (_title, input, ok) => {
    expect(queueSaveInput.safeParse(input).success).toBe(ok);
  });
});

describe("the open slots of a queue", () => {
  const DAILY = EVERY_DAY("09:00");
  const FROM = "2027-01-10T08:00:00Z";
  const UNTIL = "2027-01-20T08:00:00Z";
  const DAY_ONE = "2027-01-11T08:00:00Z";
  const DAY_TWO = "2027-01-12T08:00:00Z";
  const DAY_THREE = "2027-01-13T08:00:00Z";
  const DAY_FOUR = "2027-01-14T08:00:00Z";

  const ROWS: [string, string[], number, string, string[]][] = [
    ["every slot of the range when none is held", [], 3, UNTIL, [DAY_ONE, DAY_TWO, DAY_THREE]],
    [
      "a held slot is skipped, not counted",
      [DAY_ONE, DAY_THREE],
      3,
      UNTIL,
      [DAY_TWO, DAY_FOUR, "2027-01-15T08:00:00Z"],
    ],
    ["nothing after the until instant", [], 5, DAY_TWO, [DAY_ONE, DAY_TWO]],
    ["a held slot outside the range changes nothing", ["2027-02-01T08:00:00Z"], 2, UNTIL, [DAY_ONE, DAY_TWO]],
  ];
  it.each(ROWS)("%s", (_title, held, limit, until, expected) => {
    expect(openSlots(DAILY, "Europe/Berlin", FROM, until, new Set(held), limit)).toEqual(expected);
  });
});
