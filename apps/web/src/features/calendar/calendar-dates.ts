import { Temporal } from "temporal-polyfill";
import { type FormatPrefs, tagOf } from "../../i18n/i18n";
import type { View } from "./query-range";

/** The date in the address when it is a real `YYYY-MM-DD`, else today in the viewer's zone. */
export const dateOf = (text: string | null, zone: string): string => {
  if (text !== null && /^\d{4}-\d\d-\d\d$/.test(text)) {
    try {
      return Temporal.PlainDate.from(text).toString();
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
    }
  }
  return Temporal.Now.plainDateISO(zone).toString();
};

export const todayIn = (zone: string): string => Temporal.Now.plainDateISO(zone).toString();

/** The day a step forward or back lands on: a month in the month view, a week in the week and list views. */
export const stepOf = (view: View, date: string, direction: 1 | -1): string => {
  const from = Temporal.PlainDate.from(date);
  if (view === "month") return from.add({ months: direction }).toString();
  return from.add({ days: (view === "day" ? 1 : 7) * direction }).toString();
};

// A calendar date has no zone, so it is read as a date at noon UTC and shown in UTC.
const atNoon = (value: Temporal.PlainDate) => new Date(`${value.toString()}T12:00:00Z`);

/** The days a view shows as one heading. */
export function headingOf(view: View, date: string, prefs: FormatPrefs, firstDay: number): string {
  const day = Temporal.PlainDate.from(date);
  const tag = tagOf(prefs);
  const format = (options: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat(tag, { ...options, timeZone: "UTC" });
  if (view === "month") return format({ month: "long", year: "numeric" }).format(atNoon(day));
  if (view === "day") return format({ dateStyle: "full" }).format(atNoon(day));
  const first = day.subtract({ days: (day.dayOfWeek - firstDay + 7) % 7 });
  // The month is asked for by name: the medium date style writes it as a number in Arabic.
  return format({ day: "numeric", month: "short", year: "numeric" }).formatRange(
    atNoon(first),
    atNoon(first.add({ days: 6 })),
  );
}

/** Where a new post would be planned for a click on an empty cell: 09:00 of that day in the month view, else the cell's time. */
export function emptyCellSlot(view: View, at: Date, zone: string, now: number): string | null {
  if (view !== "month") return at.getTime() > now ? at.toISOString() : null;
  const day = Temporal.Instant.fromEpochMilliseconds(at.getTime()).toZonedDateTimeISO(zone).toPlainDate();
  return slotOf(day.toString(), zone, now);
}

/** 09:00 of a day in the viewer's zone as an instant, or null once that time has passed. */
export function slotOf(date: string, zone: string, now: number): string | null {
  const at = Temporal.PlainDate.from(date).toZonedDateTime({ timeZone: zone, plainTime: "09:00" });
  return at.epochMilliseconds > now ? at.toInstant().toString() : null;
}
