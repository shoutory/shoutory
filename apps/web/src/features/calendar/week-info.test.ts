import { describe, expect, it } from "vitest";
import { localeWeek, resolveWeek } from "./week-info";

// A browser that answers the week of a language the way the platform does, and one that answers nothing.
class WithMethod {
  getWeekInfo() {
    return { firstDay: 1, weekend: [6, 7] };
  }
}
class WithAccessor {
  get weekInfo() {
    return { firstDay: 2, weekend: [6] };
  }
}
class WithNothing {}

const WORKSPACE = { week_start: 3, weekend_days: [5] };

describe("the week of a language", () => {
  it.each([
    ["en", 7, [6, 7]],
    ["ar", 6, [5, 6]],
  ] as const)(
    "falls back to the fixed table for %s when the browser reports none",
    (locale, first, weekend) => {
      expect(localeWeek(locale, WithNothing)).toEqual({ firstDay: first, weekend });
    },
  );

  it("reads getWeekInfo first and the weekInfo accessor next", () => {
    expect(localeWeek("en", WithMethod)).toEqual({ firstDay: 1, weekend: [6, 7] });
    expect(localeWeek("en", WithAccessor)).toEqual({ firstDay: 2, weekend: [6] });
  });
});

describe("which week start and weekend wins", () => {
  it.each([
    ["the person's own start over the workspace's", { user: 2, workspace: WORKSPACE, locale: "en" }, 2, [5]],
    ["the workspace's over the language's", { user: null, workspace: WORKSPACE, locale: "en" }, 3, [5]],
    [
      "the language's when the workspace sets none",
      { user: null, workspace: { week_start: null, weekend_days: null }, locale: "ar" },
      6,
      [5, 6],
    ],
    [
      "the language's when the workspace read failed",
      { user: null, workspace: null, locale: "en" },
      7,
      [6, 7],
    ],
  ] as const)("takes %s", (_name, choice, first, weekend) => {
    expect(
      resolveWeek({ ...choice, workspace: choice.workspace && { ...choice.workspace } }, WithNothing),
    ).toEqual({
      firstDay: first,
      weekend,
    });
  });
});
