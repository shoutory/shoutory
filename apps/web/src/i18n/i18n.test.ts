import { i18n } from "@lingui/core";
import { describe, expect, it } from "vitest";
import {
  activateLocale,
  applyLocale,
  cleanCode,
  detectLocale,
  formatDate,
  formatNumber,
  type Locale,
} from "./i18n.js";

describe("cleanCode", () => {
  it.each([
    ["Arabic-Indic digits", "١٢٣٤٥٦", "123456"],
    ["Persian digits", "۱۲۳۴۵۶", "123456"],
    ["mixed digits grouped by spaces", "١۲3 ٤ 5٦", "123456"],
    ["a recovery code", " abcde-12345 ", "abcde-12345"],
  ])("%s become the code the server reads", (_name, typed, sent) => {
    expect(cleanCode(typed)).toBe(sent);
  });
});

describe("applyLocale", () => {
  it("Arabic locale sets dir=rtl and lang=ar on the document", () => {
    applyLocale("ar");
    expect(document.documentElement.dir).toBe("rtl");
    expect(document.documentElement.lang).toBe("ar");
  });

  it("English locale sets dir=ltr and lang=en on the document", () => {
    applyLocale("en");
    expect(document.documentElement.dir).toBe("ltr");
    expect(document.documentElement.lang).toBe("en");
  });
});

describe("activateLocale", () => {
  const start = () => {
    i18n.load("en", {});
    i18n.activate("en");
    applyLocale("en");
  };
  const state = () => [i18n.locale, document.documentElement.lang, document.documentElement.dir];

  it("switches the language and the page direction once its catalogue has come", async () => {
    start();
    await activateLocale("ar");
    expect(state()).toEqual(["ar", "ar", "rtl"]);
  });

  it("changes nothing when it is cancelled before its catalogue has come", async () => {
    start();
    const control = new AbortController();
    const pending = activateLocale("ar", control.signal);
    control.abort();
    await pending;
    expect(state()).toEqual(["en", "en", "ltr"]);
  });
});

describe("detectLocale", () => {
  it.each<[string, string | null, string[], Locale]>([
    ["a stored locale wins", "ar", ["en-US"], "ar"],
    ["the first supported browser language", null, ["fr", "ar-EG", "en"], "ar"],
    ["an unsupported stored value is ignored", "xx", ["ar"], "ar"],
    ["no supported language falls back to English", null, ["fr", "de"], "en"],
  ])("%s", (_name, stored, languages, expected) => {
    expect(detectLocale(stored, languages)).toBe(expected);
  });
});

// Compact notation is not pinned: its text changes with ICU.
const INSTANT = new Date("2026-11-19T12:00:00Z");

describe("digits and calendar per locale for fixed instants", () => {
  it.each([
    ["en", "latn", "1,234,567.89", "November 19, 2026"],
    ["en", "arab", "١٬٢٣٤٬٥٦٧٫٨٩", "November ١٩, ٢٠٢٦"],
    ["ar", "latn", "1,234,567.89", "19 نوفمبر 2026"],
    ["ar", "arab", "١٬٢٣٤٬٥٦٧٫٨٩", "١٩ نوفمبر ٢٠٢٦"],
  ] as const)("%s with %s digits", (locale, digits, number, date) => {
    const prefs = { locale, digits };
    expect(formatNumber(1234567.89, prefs)).toBe(number);
    expect(formatDate(INSTANT, prefs, "UTC")).toBe(date);
  });

  it.each([
    ["the person's own, unnamed", "Africa/Cairo", /^2:00 PM$/],
    ["another's, named", "UTC", /^12:00 PM UTC$/],
    ["another with the same clock, named still", "Europe/Helsinki", /^2:00 PM GMT\+2$/],
  ])("a time in a zone that is %s", (_name, zone, shown) => {
    localStorage.setItem("shoutory.zone", "Africa/Cairo");
    const time = { hour: "numeric", minute: "2-digit", timeZoneName: "short" } as const;
    expect(formatDate(INSTANT, { locale: "en", digits: "latn" }, zone, time)).toMatch(shown);
    localStorage.clear();
  });

  it("a date is shown in the zone it is given", () => {
    const prefs = { locale: "en", digits: "latn" } as const;
    expect(formatDate(INSTANT, prefs, "Pacific/Chatham")).toBe("November 20, 2026");
  });
});
