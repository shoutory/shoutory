import { afterEach, describe, expect, it, vi } from "vitest";
import { closeApp, combobox, openApp, settle, stubApi, type } from "../../test/support/app";
import { forgetZone, UNKNOWN } from "../../test/support/unknown-zone";
import { formatDate } from "../i18n/i18n";

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  closeApp();
});

const AT = new Date("2026-12-02T09:00:00Z");
const CLOCK = { hour: "numeric", minute: "2-digit" } as const;
const NAMED = { ...CLOCK, timeZoneName: "short" } as const;
const EN = { locale: "en", digits: "latn" } as const;

describe("a moment in a zone this browser does not know", () => {
  it.each([
    ["a time of day says it", CLOCK, UNKNOWN, "9:00 AM UTC"],
    ["a format that names its zone says it once", NAMED, UNKNOWN, "9:00 AM UTC"],
    ["a date alone is the date in UTC", { dateStyle: "long" }, UNKNOWN, "December 2, 2026"],
    ["a zone both know is as before", CLOCK, "Europe/Berlin", "10:00 AM"],
  ] as const)("%s", (_name, options, zone, expected) => {
    forgetZone();
    expect(formatDate(AT, EN, zone, options).replaceAll(/\s/g, " ")).toBe(expected);
  });
});

describe("the zone picker", () => {
  it("opens without the zones this browser does not know", async () => {
    forgetZone();
    stubApi();
    const { host } = await openApp("/account/profile");
    await settle();
    const input = combobox(host, "Time zone");
    const listed = async (city: string) => {
      type(input, city);
      await settle();
      return [...document.querySelectorAll('[role="option"]')].filter((one) =>
        one.textContent?.startsWith(city),
      );
    };
    expect(await listed("Santiago")).not.toHaveLength(0);
    expect(await listed("Coyhaique")).toHaveLength(0);
  });
});
