import { describe, expect, it } from "vitest";
import {
  dateParts,
  dstNote,
  expandRule,
  localDateAt,
  nextOccurrences,
  parseRule,
  RULE_LIMITS,
  recurrenceCreateInput,
  recurrenceUpdateInput,
  startsOnInRange,
} from "./rrule.js";

function parsed(text: string) {
  const result = parseRule(text);
  if (!result.ok) throw new Error(`${text} was refused at ${result.part}`);
  return result.rule;
}

interface Options {
  time?: string;
  tz?: string;
  after?: string | null;
  from?: string;
  max?: number;
}

function expand(text: string, startsOn: string, options: Options = {}) {
  const { time = "09:00", tz = "UTC", after = null, from = "2000-01-01T00:00:00Z", max = 10 } = options;
  return expandRule(parsed(text), startsOn, time, tz, after, from, max);
}

const dates = (text: string, startsOn: string, options?: Options) =>
  expand(text, startsOn, options).occurrences.map((one) => one.occurrenceLocal.slice(0, 10));

// Each row was counted by hand on the 2027 calendar: 1 January is a Friday, so 4 January is the first Monday.
const VECTORS: [string, string, string, number, string[]][] = [
  [
    "weekly on Monday and Wednesday every second week",
    "FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE",
    "2027-01-04",
    6,
    ["2027-01-04", "2027-01-06", "2027-01-18", "2027-01-20", "2027-02-01", "2027-02-03"],
  ],
  [
    "the weekdays come out in calendar order whatever order the rule names them",
    "FREQ=WEEKLY;BYDAY=FR,MO",
    "2027-01-04",
    4,
    ["2027-01-04", "2027-01-08", "2027-01-11", "2027-01-15"],
  ],
  [
    "the 31st skips the months that lack it",
    "FREQ=MONTHLY;BYMONTHDAY=31",
    "2027-01-31",
    7,
    ["2027-01-31", "2027-03-31", "2027-05-31", "2027-07-31", "2027-08-31", "2027-10-31", "2027-12-31"],
  ],
  [
    "the last day of the month, with a leap February",
    "FREQ=MONTHLY;BYMONTHDAY=-1",
    "2027-12-15",
    4,
    ["2027-12-31", "2028-01-31", "2028-02-29", "2028-03-31"],
  ],
  [
    "the 31st and the last day meet on one date once",
    "FREQ=MONTHLY;BYMONTHDAY=31,-1",
    "2027-01-01",
    3,
    ["2027-01-31", "2027-02-28", "2027-03-31"],
  ],
  ["every third day", "FREQ=DAILY;INTERVAL=3", "2027-01-01", 3, ["2027-01-01", "2027-01-04", "2027-01-07"]],
  ["COUNT ends the rule", "FREQ=DAILY;COUNT=3", "2027-01-01", 10, ["2027-01-01", "2027-01-02", "2027-01-03"]],
  [
    "UNTIL is inclusive",
    "FREQ=DAILY;UNTIL=20270103",
    "2027-01-01",
    10,
    ["2027-01-01", "2027-01-02", "2027-01-03"],
  ],
  [
    "a weekday that comes before the start in the first week is not an occurrence",
    "FREQ=WEEKLY;BYDAY=MO,WE",
    "2027-01-06",
    3,
    ["2027-01-06", "2027-01-11", "2027-01-13"],
  ],
];

describe("the expander matches the subset vectors", () => {
  it.each(VECTORS)("%s", (_title, text, startsOn, max, expected) => {
    expect(dates(text, startsOn, { max })).toEqual(expected);
  });
});

describe("limits and defaults", () => {
  it.each([
    [
      "a weekly rule without BYDAY takes the weekday of the start",
      "FREQ=WEEKLY",
      "2027-01-06",
      ["2027-01-06", "2027-01-13", "2027-01-20"],
    ],
    [
      "a monthly rule without BYMONTHDAY takes the day of the start",
      "FREQ=MONTHLY",
      "2027-01-31",
      ["2027-01-31", "2027-03-31", "2027-05-31"],
    ],
    [
      "the months that lack the 31st are not counted",
      "FREQ=MONTHLY;BYMONTHDAY=31;COUNT=3",
      "2027-01-31",
      ["2027-01-31", "2027-03-31", "2027-05-31"],
    ],
  ])("%s", (_title, text, startsOn, expected) => {
    expect(dates(text, startsOn, { max: 3 })).toEqual(expected);
  });
});

describe("the cursor, COUNT and the step limit", () => {
  it("COUNT counts the occurrences the cursor and the start instant have passed", () => {
    const found = expand("FREQ=DAILY;COUNT=5", "2027-01-01", { after: "2027-01-02T09:00", max: 10 });
    expect(found.occurrences.map((one) => one.occurrenceLocal)).toEqual([
      "2027-01-03T09:00",
      "2027-01-04T09:00",
      "2027-01-05T09:00",
    ]);
    const late = expand("FREQ=DAILY;COUNT=5", "2027-01-01", { from: "2027-01-04T09:00:00Z" });
    expect(late.occurrences.map((one) => one.occurrenceLocal)).toEqual(["2027-01-05T09:00"]);
    expect(late.cursor).toBe("2027-01-05T09:00");
  });

  it("a gap occurrence counts", () => {
    const found = expand("FREQ=DAILY;COUNT=3", "2027-03-27", { time: "02:30", tz: "Europe/Berlin" });
    expect(found.occurrences.map((one) => one.resolution)).toEqual(["unique", "gap_shifted", "unique"]);
  });

  it("the cursor is strict and the start instant is not itself an occurrence to create", () => {
    const found = expand("FREQ=DAILY", "2027-01-01", { after: "2027-01-02T09:00", max: 2 });
    expect(found.occurrences.map((one) => one.occurrenceLocal)).toEqual([
      "2027-01-03T09:00",
      "2027-01-04T09:00",
    ]);
    const same = expand("FREQ=DAILY", "2027-01-01", { from: "2027-01-03T09:00:00Z", max: 1 });
    expect(same.occurrences.map((one) => one.occurrenceLocal)).toEqual(["2027-01-04T09:00"]);
    expect(same.cursor).toBe("2027-01-04T09:00");
  });

  it("an empty run keeps the cursor it was given", () => {
    const found = expand("FREQ=DAILY;COUNT=2", "2027-01-01", { after: "2027-01-02T09:00" });
    expect(found).toEqual({ occurrences: [], cursor: "2027-01-02T09:00", truncated: false });
  });

  it("5000 candidate steps stop the expander and the next call goes on from its cursor", () => {
    const first = expand("FREQ=DAILY", "2005-01-01", { from: "2027-01-01T00:00:00Z" });
    expect(first).toEqual({ occurrences: [], cursor: "2018-09-09T09:00", truncated: true });
    const second = expand("FREQ=DAILY", "2005-01-01", { from: "2027-01-01T00:00:00Z", after: first.cursor });
    expect(second.truncated).toBe(false);
    expect(second.occurrences).toHaveLength(10);
    expect(second.occurrences[0]?.occurrenceLocal).toBe("2027-01-01T09:00");
    expect(RULE_LIMITS.steps).toBe(5000);
  });

  it("asking for none gives none", () => {
    expect(expand("FREQ=DAILY", "2027-01-01", { max: 0 }).occurrences).toEqual([]);
  });
});

const ZONES: [string, string, string, string, [string, string, string][]][] = [
  [
    "Berlin 02:30 in the gap lands at 03:30 local",
    "Europe/Berlin",
    "02:30",
    "2027-03-27",
    [
      ["2027-03-27T01:30:00Z", "2027-03-27T02:30", "unique"],
      ["2027-03-28T01:30:00Z", "2027-03-28T03:30", "gap_shifted"],
      ["2027-03-29T00:30:00Z", "2027-03-29T02:30", "unique"],
    ],
  ],
  [
    "Berlin 02:30 in the fold takes the earlier instant",
    "Europe/Berlin",
    "02:30",
    "2027-10-30",
    [
      ["2027-10-30T00:30:00Z", "2027-10-30T02:30", "unique"],
      ["2027-10-31T00:30:00Z", "2027-10-31T02:30", "fold_earlier"],
      ["2027-11-01T01:30:00Z", "2027-11-01T02:30", "unique"],
    ],
  ],
  [
    "Santiago 00:30 in the gap lands at 01:30 local",
    "America/Santiago",
    "00:30",
    "2026-09-05",
    [
      ["2026-09-05T04:30:00Z", "2026-09-05T00:30", "unique"],
      ["2026-09-06T04:30:00Z", "2026-09-06T01:30", "gap_shifted"],
      ["2026-09-07T03:30:00Z", "2026-09-07T00:30", "unique"],
    ],
  ],
  [
    "Santiago 23:30 in the fold takes the earlier instant",
    "America/Santiago",
    "23:30",
    "2027-04-02",
    [
      ["2027-04-03T02:30:00Z", "2027-04-02T23:30", "unique"],
      ["2027-04-04T02:30:00Z", "2027-04-03T23:30", "fold_earlier"],
      ["2027-04-05T03:30:00Z", "2027-04-04T23:30", "unique"],
    ],
  ],
];

describe("clock changes keep the wall time", () => {
  it.each(ZONES)("%s", (_title, tz, time, startsOn, expected) => {
    const found = expand("FREQ=DAILY", startsOn, { tz, time, max: 3 }).occurrences;
    expect(found.map((one) => [one.instant, one.localDue, one.resolution])).toEqual(expected);
    expect(found.map((one) => one.occurrenceLocal.slice(11))).toEqual(expected.map(() => time));
  });

  it("daily 09:00 in Berlin is 09:00 local on both change days and the instants are 23 h and 25 h apart", () => {
    const spring = expand("FREQ=DAILY", "2027-03-27", { tz: "Europe/Berlin", max: 3 }).occurrences;
    expect(spring.map((one) => one.instant)).toEqual([
      "2027-03-27T08:00:00Z",
      "2027-03-28T07:00:00Z",
      "2027-03-29T07:00:00Z",
    ]);
    const autumn = expand("FREQ=DAILY", "2027-10-30", { tz: "Europe/Berlin", max: 3 }).occurrences;
    expect(autumn.map((one) => one.instant)).toEqual([
      "2027-10-30T07:00:00Z",
      "2027-10-31T08:00:00Z",
      "2027-11-01T08:00:00Z",
    ]);
    expect(Date.parse(spring[1]?.instant ?? "") - Date.parse(spring[0]?.instant ?? "")).toBe(23 * 3_600_000);
    expect(Date.parse(autumn[1]?.instant ?? "") - Date.parse(autumn[0]?.instant ?? "")).toBe(25 * 3_600_000);
    expect(autumn.map((one) => one.localDue)).toEqual([
      "2027-10-30T09:00",
      "2027-10-31T09:00",
      "2027-11-01T09:00",
    ]);
  });
});

describe("a rule the parser refuses names the part", () => {
  const WIDE = `FREQ=DAILY${";".repeat(RULE_LIMITS.textLength - 9)}`;
  it.each([
    ["BYSETPOS", "FREQ=MONTHLY;BYDAY=MO;BYSETPOS=1", "BYSETPOS", "unsupported"],
    ["FREQ=HOURLY", "FREQ=HOURLY", "FREQ", "unsupported"],
    ["FREQ=YEARLY", "FREQ=YEARLY", "FREQ", "unsupported"],
    ["a rule with no FREQ", "COUNT=3", "FREQ", "invalid"],
    ["WKST", "FREQ=WEEKLY;WKST=SU", "WKST", "unsupported"],
    ["BYHOUR", "FREQ=DAILY;BYHOUR=9", "BYHOUR", "unsupported"],
    ["COUNT with UNTIL", "FREQ=DAILY;COUNT=3;UNTIL=20270110", "UNTIL", "conflict"],
    ["UNTIL with Z", "FREQ=DAILY;UNTIL=20270110T000000Z", "UNTIL", "invalid"],
    ["UNTIL with a time", "FREQ=DAILY;UNTIL=20270110T090000", "UNTIL", "invalid"],
    ["UNTIL on a day that does not exist", "FREQ=DAILY;UNTIL=20270230", "UNTIL", "invalid"],
    ["INTERVAL 0", "FREQ=DAILY;INTERVAL=0", "INTERVAL", "invalid"],
    ["INTERVAL 100", "FREQ=DAILY;INTERVAL=100", "INTERVAL", "invalid"],
    ["INTERVAL 99", "FREQ=DAILY;INTERVAL=99", null, null],
    ["COUNT 0", "FREQ=DAILY;COUNT=0", "COUNT", "invalid"],
    ["COUNT 1000", "FREQ=DAILY;COUNT=1000", "COUNT", "invalid"],
    ["COUNT 999", "FREQ=DAILY;COUNT=999", null, null],
    ["a part twice", "FREQ=DAILY;COUNT=2;COUNT=3", "COUNT", "repeated"],
    ["BYDAY on a daily rule", "FREQ=DAILY;BYDAY=MO", "BYDAY", "unsupported"],
    ["BYDAY with an ordinal", "FREQ=WEEKLY;BYDAY=1MO", "BYDAY", "invalid"],
    ["the same weekday twice", "FREQ=WEEKLY;BYDAY=MO,MO", "BYDAY", "invalid"],
    ["all seven weekdays", "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR,SA,SU", null, null],
    ["BYMONTHDAY on a weekly rule", "FREQ=WEEKLY;BYMONTHDAY=1", "BYMONTHDAY", "unsupported"],
    ["BYMONTHDAY 0", "FREQ=MONTHLY;BYMONTHDAY=0", "BYMONTHDAY", "invalid"],
    ["BYMONTHDAY 32", "FREQ=MONTHLY;BYMONTHDAY=32", "BYMONTHDAY", "invalid"],
    ["BYMONTHDAY -32", "FREQ=MONTHLY;BYMONTHDAY=-32", "BYMONTHDAY", "invalid"],
    ["BYMONTHDAY -31 and 31", "FREQ=MONTHLY;BYMONTHDAY=-31,31", null, null],
    ["the same month day twice", "FREQ=MONTHLY;BYMONTHDAY=5,5", "BYMONTHDAY", "invalid"],
    ["an empty part", "FREQ=DAILY;", "RRULE", "invalid"],
    ["a rule over the length cap", WIDE, "RRULE", "too_long"],
  ])("%s", (_title, text, part, reason) => {
    const result = parseRule(text);
    if (part === null) expect(result.ok).toBe(true);
    else expect(result).toEqual({ ok: false, part, reason });
  });

  it("reads the parts into the rule", () => {
    expect(parsed("freq=weekly;interval=2;byday=su,mo;until=20271231")).toEqual({
      freq: "WEEKLY",
      interval: 2,
      count: null,
      until: "2027-12-31",
      byDay: [1, 7],
      byMonthDay: null,
    });
  });
});

describe("the preview and its note", () => {
  const BERLIN = ["FREQ=DAILY", "2027-03-20", "09:00", "Europe/Berlin"] as const;
  it("gives the next occurrences after the start instant", () => {
    const found = nextOccurrences(
      parsed(BERLIN[0]),
      BERLIN[1],
      BERLIN[2],
      BERLIN[3],
      "2027-03-26T12:00:00Z",
      3,
    );
    expect(found.map((one) => one.instant)).toEqual([
      "2027-03-27T08:00:00Z",
      "2027-03-28T07:00:00Z",
      "2027-03-29T07:00:00Z",
    ]);
  });

  it.each([
    [
      "a change inside the preview names the time and where it lands",
      "FREQ=DAILY",
      "2027-03-24T00:00:00Z",
      "09:00",
      {
        changeAt: "2027-03-28T01:00:00Z",
        localTime: "09:00",
        instant: "2027-03-28T07:00:00Z",
        resolution: "unique",
      },
    ],
    [
      "a rule time inside the gap says it was shifted",
      "FREQ=DAILY",
      "2027-03-26T00:00:00Z",
      "02:30",
      {
        changeAt: "2027-03-28T01:00:00Z",
        localTime: "02:30",
        instant: "2027-03-28T01:30:00Z",
        resolution: "gap_shifted",
      },
    ],
    [
      "a change after the last preview date has no note",
      "FREQ=WEEKLY",
      "2027-01-04T00:00:00Z",
      "09:00",
      null,
    ],
  ])("%s", (_title, text, from, time, expected) => {
    expect(dstNote(parsed(text), "2027-01-04", time, "Europe/Berlin", from)).toEqual(expected);
  });

  it("a zone without changes has no note", () => {
    expect(dstNote(parsed("FREQ=DAILY"), "2027-01-04", "09:00", "UTC", "2027-03-20T00:00:00Z")).toBeNull();
  });
});

describe("the rule a member may save", () => {
  const VALID = {
    name: "Monday news",
    rule: "FREQ=WEEKLY;BYDAY=MO",
    local_time: "09:00",
    tz: "Europe/Berlin",
    starts_on: "2027-01-04",
    template_post_id: "0190a000-0000-7000-8000-0000000000d1",
  };
  it.each([
    ["a valid rule", VALID, true],
    ["no template", { ...VALID, template_post_id: undefined }, false],
    ["a template that is not an id", { ...VALID, template_post_id: "post" }, false],
    ["a name of 80 characters", { ...VALID, name: "n".repeat(80) }, true],
    ["a name of 81 characters", { ...VALID, name: "n".repeat(81) }, false],
    ["an empty name", { ...VALID, name: " " }, false],
    ["an unsupported rule", { ...VALID, rule: "FREQ=HOURLY" }, false],
    ["UNTIL on the start day", { ...VALID, rule: "FREQ=DAILY;UNTIL=20270104" }, true],
    ["UNTIL the day before the start", { ...VALID, rule: "FREQ=DAILY;UNTIL=20270103" }, false],
    ["a local time of 24:00", { ...VALID, local_time: "24:00" }, false],
    ["a start that is not a date", { ...VALID, starts_on: "2027-02-30" }, false],
    ["an unknown zone", { ...VALID, tz: "Mars/Base" }, false],
    ["a field that is not part of the rule", { ...VALID, active: true }, false],
  ])("%s", (_title, input, ok) => {
    expect(recurrenceCreateInput.safeParse(input).success).toBe(ok);
  });

  it.each([
    ["a version", { ...VALID, version: 3 }, true],
    ["no version", VALID, false],
    ["version 0", { ...VALID, version: 0 }, false],
    ["UNTIL before the start", { ...VALID, version: 1, rule: "FREQ=DAILY;UNTIL=20270103" }, false],
  ])("an update with %s", (_title, input, ok) => {
    expect(recurrenceUpdateInput.safeParse(input).success).toBe(ok);
  });
});

describe("local dates", () => {
  it.each([
    ["the date in the zone before UTC midnight", "2027-03-20T23:30:00Z", "Europe/Berlin", "2027-03-21"],
    ["the date in the zone after UTC midnight", "2027-03-21T01:00:00Z", "America/New_York", "2027-03-20"],
  ])("%s", (_title, instant, zone, expected) => {
    expect(localDateAt(instant, zone)).toBe(expected);
  });

  it("names the weekday and the day of the month of a date", () => {
    expect(dateParts("2027-01-31")).toEqual({ weekday: 7, day: 31 });
    expect(dateParts("2027-01-04")).toEqual({ weekday: 1, day: 4 });
  });
});

describe("a start a year either side of today", () => {
  it.each([
    ["today", "2027-06-15", true],
    ["a year back", "2026-06-15", true],
    ["a year and a day back", "2026-06-14", false],
    ["a year ahead", "2028-06-15", true],
    ["a year and a day ahead", "2028-06-16", false],
  ])("%s", (_title, startsOn, ok) => {
    expect(startsOnInRange(startsOn, "2027-06-15")).toBe(ok);
  });
});
