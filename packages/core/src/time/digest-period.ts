import { resolveLocal, zoneIsKnown } from "./resolve-local.js";
import { localDateAt } from "./rrule.js";

export interface DigestSchedule {
  readonly frequency: "daily" | "weekly";
  /** `HH:MM`, the wall time in the zone. */
  readonly localTime: string;
  readonly zone: string;
}

export interface DigestPeriod {
  /** Instants, `2026-03-10T08:00:00Z`: the period is from the start up to the end. */
  readonly start: string;
  readonly end: string;
}

/** True when the period begins after the start of the member's last one, so it was not made yet. */
export const isNewPeriod = (period: DigestPeriod, lastStart: string | null): boolean =>
  lastStart === null || Temporal.Instant.compare(period.start, lastStart) > 0;

/**
 * The latest period of a digest that has ended by `now`: it ends at the latest scheduled wall time that is not after now
 * (today's, or the Monday of this week for a weekly one) and begins one day or one week before. The wall times go through
 * the one zone helper, so a change of the clock in the zone moves the instants and a period is never made twice. Null for
 * a zone or a time the helper does not know.
 */
export function digestPeriod(now: string, schedule: DigestSchedule): DigestPeriod | null {
  const { frequency, localTime, zone } = schedule;
  if (!zoneIsKnown(zone)) return null;
  const span = { days: frequency === "weekly" ? 7 : 1 };
  const today = Temporal.PlainDate.from(localDateAt(now, zone));
  const at = (day: Temporal.PlainDate): string | null => {
    const resolved = resolveLocal(`${day.toString()}T${localTime}`, zone, "automatic");
    return resolved.ok ? resolved.instant : null;
  };
  let day = frequency === "weekly" ? today.subtract({ days: today.dayOfWeek - 1 }) : today;
  let end = at(day);
  if (end !== null && Temporal.Instant.compare(Temporal.Instant.from(end), Temporal.Instant.from(now)) > 0) {
    day = day.subtract(span);
    end = at(day);
  }
  const start = at(day.subtract(span));
  return start === null || end === null ? null : { start, end };
}
