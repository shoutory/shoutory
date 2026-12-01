import { afterEach, describe, expect, it, vi } from "vitest";
import { closeApp, json, openApp, PROFILE, settle } from "../../../test/support/app";
import { byId, stubComposerApi } from "../../../test/support/composer-api";
import { startingWhen } from "./composer-data";

// A new post opened from a time on the calendar starts with that time in the schedule field; nothing else about the
// composer changes, and a value that is missing, unreadable or past is ignored.
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  closeApp();
});

const NOW = new Date("2026-11-30T12:00:00Z");

describe("the time the address names", () => {
  it.each([
    [
      "a time to come, as the wall time in the zone",
      "2026-12-02T09:00:00.000Z",
      "Africa/Cairo",
      "2026-12-02T11:00",
    ],
    ["a time to come with an offset", "2026-12-02T09:00:00+02:00", "UTC", "2026-12-02T07:00"],
    ["a time that has passed", "2026-11-29T09:00:00.000Z", "UTC", undefined],
    ["the present moment", "2026-11-30T12:00:00.000Z", "UTC", undefined],
    ["text that is not a time", "tomorrow at nine", "UTC", undefined],
    ["a date with no time", "2026-12-02", "UTC", undefined],
    ["nothing", null, "UTC", undefined],
  ])("reads %s", (_name, raw, zone, expected) => {
    expect(startingWhen(raw, zone, NOW)).toBe(expected);
  });
});

describe("a new post opened with a time", () => {
  const open = async (query: string) => {
    stubComposerApi({ workspaceProfile: () => json({ data: { ...PROFILE, default_tz: "Africa/Cairo" } }) });
    await openApp(`/w/w1/posts/new${query}`);
    await settle();
    await vi.waitFor(() => expect(byId("schedule-when")).not.toBeNull());
    return (byId("schedule-when") as HTMLInputElement).value;
  };

  it("shows the time in the schedule field", async () => {
    expect(await open("?date=2099-01-01T09:00:00.000Z")).toBe("2099-01-01T11:00");
  });

  it.each([
    ["no time", ""],
    ["a time that is not one", "?date=soon"],
    ["a time that has passed", "?date=2020-01-01T09:00:00.000Z"],
  ])("leaves the schedule field empty for %s", async (_name, query) => {
    expect(await open(query)).toBe("");
  });
});
