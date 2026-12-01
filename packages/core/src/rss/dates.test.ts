import { describe, expect, it } from "vitest";
import { readAtomDate, readRfc822Date } from "./dates.js";

const at = (...parts: [number, number, number, number, number, number]) =>
  Date.UTC(parts[0], parts[1] - 1, parts[2], parts[3], parts[4], parts[5]);

describe("readRfc822Date", () => {
  const READ: [string, string, number][] = [
    ["the specification's example", "Sun, 19 May 2002 15:21:36 GMT", at(2002, 5, 19, 15, 21, 36)],
    ["no weekday and no seconds", "19 May 2002 15:21 GMT", at(2002, 5, 19, 15, 21, 0)],
    ["a numeric offset", "Sun, 19 May 2002 15:21:36 +0200", at(2002, 5, 19, 13, 21, 36)],
    ["a negative offset", "Sun, 19 May 2002 15:21:36 -0530", at(2002, 5, 19, 20, 51, 36)],
    ["a named zone", "Sun, 19 May 2002 15:21:36 EST", at(2002, 5, 19, 20, 21, 36)],
    ["UT", "19 May 2002 15:21:36 UT", at(2002, 5, 19, 15, 21, 36)],
    ["a two-digit year below 50", "19 May 02 15:21 GMT", at(2002, 5, 19, 15, 21, 0)],
    ["a two-digit year of 50 or more", "19 May 99 15:21 GMT", at(1999, 5, 19, 15, 21, 0)],
    ["a leap day", "Sat, 29 Feb 2020 00:00:00 GMT", at(2020, 2, 29, 0, 0, 0)],
    ["a lower-case month", "19 may 2002 15:21 gmt", at(2002, 5, 19, 15, 21, 0)],
  ];
  it.each(READ)("reads %s", (_what, text, expected) => {
    expect(readRfc822Date(text)).toBe(expected);
  });

  const REFUSED: [string, string][] = [
    ["a day past the month", "30 Feb 2020 10:00 GMT"],
    ["a day of zero", "0 May 2002 10:00 GMT"],
    ["a month that is not one", "19 Mayy 2002 10:00 GMT"],
    ["an hour of 24", "19 May 2002 24:00 GMT"],
    ["a minute of 60", "19 May 2002 10:60 GMT"],
    ["an unknown zone", "19 May 2002 10:00 XYZ"],
    ["an ISO date", "2002-05-19T10:00:00Z"],
    ["text", "yesterday"],
    ["an empty string", ""],
    ["a three-digit year", "19 May 202 10:00 GMT"],
  ];
  it.each(REFUSED)("refuses %s", (_what, text) => {
    expect(readRfc822Date(text)).toBeNull();
  });
});

describe("readAtomDate", () => {
  const READ: [string, string, number][] = [
    ["a UTC time", "2003-12-13T18:30:02Z", at(2003, 12, 13, 18, 30, 2)],
    ["a positive offset", "2003-12-13T18:30:02+01:00", at(2003, 12, 13, 17, 30, 2)],
    ["a negative offset", "2003-12-13T18:30:02-05:30", at(2003, 12, 14, 0, 0, 2)],
    ["a fraction", "2003-12-13T18:30:02.25Z", at(2003, 12, 13, 18, 30, 2) + 250],
    ["lower-case separators", "2003-12-13t18:30:02z", at(2003, 12, 13, 18, 30, 2)],
  ];
  it.each(READ)("reads %s", (_what, text, expected) => {
    expect(readAtomDate(text)).toBe(expected);
  });

  const REFUSED: [string, string][] = [
    ["a month of 13", "2003-13-01T00:00:00Z"],
    ["a day past the month", "2003-02-30T00:00:00Z"],
    ["a date with no time", "2003-12-13"],
    ["a time with no zone", "2003-12-13T18:30:02"],
    ["an RFC 822 date", "Sun, 19 May 2002 15:21:36 GMT"],
    ["a leap second", "2003-12-13T18:30:60Z"],
    ["an offset hour of 24", "2003-12-13T18:30:02+24:00"],
    ["an empty string", ""],
  ];
  it.each(REFUSED)("refuses %s", (_what, text) => {
    expect(readAtomDate(text)).toBeNull();
  });
});
