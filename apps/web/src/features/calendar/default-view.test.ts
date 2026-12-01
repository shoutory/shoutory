import { describe, expect, it } from "vitest";
import { defaultView } from "./default-view";

describe("the view the calendar opens in", () => {
  it.each([
    ["the address wins over everything", { url: "month", stored: "day", width: 320 }, "month"],
    ["an address that is not a view is ignored", { url: "year", stored: null, width: 1200 }, "week"],
    ["the list under 360 px beats the stored view", { url: null, stored: "month", width: 359 }, "list"],
    ["the stored view at 360 px and over", { url: null, stored: "month", width: 360 }, "month"],
    ["a stored value that is not a view is ignored", { url: null, stored: "agenda", width: 1200 }, "week"],
    ["week on a desktop", { url: null, stored: null, width: 1280 }, "week"],
    ["day on a phone over 360 px", { url: null, stored: null, width: 400 }, "day"],
  ] as const)("takes %s", (_name, choice, view) => {
    expect(defaultView(choice)).toBe(view);
  });
});
