import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { localOf, resolveLocal, zoneIsKnown } from "./resolve-local.js";

const ZONES = Intl.supportedValuesOf("timeZone").filter(zoneIsKnown);
// Before this, some zones kept offsets with seconds, which a minute cannot say.
const FIRST_MS = Date.UTC(1972, 0, 1);
const LAST_MS = Date.UTC(2090, 0, 1);

const minuteOf = (wall: Temporal.PlainDateTime) => wall.toString({ smallestUnit: "minute" });
const instants = fc
  .integer({ min: FIRST_MS / 60_000, max: LAST_MS / 60_000 })
  .map((minutes) => Temporal.Instant.fromEpochMilliseconds(minutes * 60_000));

const anyTime = fc.record({ zone: fc.constantFrom(...ZONES), from: instants }).map(({ zone, from }) => ({
  zone,
  local: minuteOf(from.toZonedDateTimeISO("UTC").toPlainDateTime()),
}));

// A time drawn at random almost never meets a clock change, so half are drawn around one.
const nearAChange = fc
  .record({
    zone: fc.constantFrom(...ZONES),
    from: instants,
    minutes: fc.integer({ min: -180, max: 180 }),
  })
  .map(({ zone, from, minutes }) => {
    const zoned = from.toZonedDateTimeISO(zone);
    const change = zoned.getTimeZoneTransition("next") ?? zoned;
    return { zone, local: minuteOf(change.toPlainDateTime().add({ minutes })) };
  });

describe("resolveLocal for any time of any zone", () => {
  it("reads back as the time asked for, or is one of the two clock-change cases", () => {
    fc.assert(
      fc.property(fc.oneof(anyTime, nearAChange), ({ zone, local }) => {
        const result = resolveLocal(local, zone, "automatic");
        if (!result.ok) throw new Error(result.code);
        const shown = localOf(result.instant, zone);
        const readBack = `${shown.date}T${shown.time}`;
        const strict = resolveLocal(local, zone, { user: null });
        // A skipped time moves later, never earlier.
        if (result.resolution === "gap_shifted") {
          expect(readBack > local).toBe(true);
          expect(strict).toEqual({ ok: false, code: "local_time_nonexistent" });
          return;
        }
        expect(readBack).toBe(local);
        if (result.resolution === "fold_earlier")
          expect(strict).toEqual({ ok: false, code: "local_time_ambiguous" });
        else expect(strict).toEqual(result);
      }),
      // The seed is fixed, so that a red run comes back with the same cases.
      { numRuns: 1500, seed: 20_260_101 },
    );
  });
});
