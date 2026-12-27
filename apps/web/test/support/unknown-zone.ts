import { Temporal as Imported } from "temporal-polyfill";
import { onTestFinished, vi } from "vitest";
import { forgetZoneAnswers } from "../../src/zones/known-zone";

// A browser whose zone data is older than the server's: it throws for a zone the server knows.
export const UNKNOWN = "America/Coyhaique";

const named = (value: unknown): boolean =>
  value === UNKNOWN ||
  (typeof value === "object" && value !== null && "timeZone" in value && value.timeZone === UNKNOWN);

function refuse() {
  throw new RangeError(`invalid time zone: ${UNKNOWN}`);
}

type Methods = Record<string, (...args: unknown[]) => unknown>;

function refusing(owner: object, name: string) {
  const methods = owner as Methods;
  const real = methods[name] as (...args: unknown[]) => unknown;
  vi.spyOn(methods, name).mockImplementation(function (this: unknown, ...args: unknown[]) {
    if (args.some(named)) refuse();
    return real.apply(this, args);
  });
}

/** `Intl` and `Temporal` refuse the zone until the file's `vi.restoreAllMocks`. */
export function forgetZone() {
  forgetZoneAnswers();
  onTestFinished(forgetZoneAnswers);
  const Real = Intl.DateTimeFormat;
  vi.spyOn(Intl, "DateTimeFormat").mockImplementation(function (locales?: unknown, options?: unknown) {
    if (named(options)) refuse();
    return new Real(locales as string, options as Intl.DateTimeFormatOptions);
  } as unknown as typeof Intl.DateTimeFormat);
  const all = new Set([Imported, (globalThis as { Temporal?: typeof Imported }).Temporal ?? Imported]);
  for (const one of all) {
    refusing(one.PlainDate.prototype, "toZonedDateTime");
    refusing(one.PlainDateTime.prototype, "toZonedDateTime");
    refusing(one.Instant.prototype, "toZonedDateTimeISO");
    refusing(one.ZonedDateTime.prototype, "withTimeZone");
    refusing(one.Now, "plainDateISO");
  }
}
