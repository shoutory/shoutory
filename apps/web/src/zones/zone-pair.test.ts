import { describe, expect, it } from "vitest";
import { ensureTemporal, zonePair } from "./zone-pair";

describe("zonePair", () => {
  it.each([
    ["en", "2026-12-01T11:00", "Africa/Cairo", "Europe/Berlin", "", "11:00 Cairo, 10:00 Berlin"],
    ["ar", "2026-12-01T11:00", "Africa/Cairo", "Europe/Berlin", "", "11:00 القاهرة، 10:00 برلين"],
    ["en", "2026-11-01T01:30", "America/New_York", "Europe/Berlin", "later", "01:30 New York, 07:30 Berlin"],
    [
      "en",
      "2026-11-01T01:30",
      "America/New_York",
      "Europe/Berlin",
      "earlier",
      "01:30 New York, 06:30 Berlin",
    ],
    ["en", "2026-12-01T11:00", "Africa/Cairo", "Africa/Cairo", "", null],
    ["en", "2027-03-14T02:30", "America/New_York", "Europe/Berlin", "", null],
    ["en", "2026-11-01T01:30", "America/New_York", "Europe/Berlin", "", null],
    ["en", "soon", "Africa/Cairo", "Europe/Berlin", "", null],
  ] as const)("%s %s in %s for a viewer in %s (fold %j)", (locale, local, post, viewer, fold, expected) => {
    expect(zonePair(local, post, viewer, fold, { locale, digits: "latn" })).toBe(expected);
  });
});

describe("ensureTemporal", () => {
  it("installs the polyfill only when the browser has no Temporal", async () => {
    const native = Object.getOwnPropertyDescriptor(globalThis, "Temporal");
    await ensureTemporal();
    expect(Object.getOwnPropertyDescriptor(globalThis, "Temporal")).toEqual(native);
    Reflect.deleteProperty(globalThis, "Temporal");
    try {
      await ensureTemporal();
      expect("Temporal" in globalThis).toBe(true);
    } finally {
      if (native) Object.defineProperty(globalThis, "Temporal", native);
    }
  });
});
