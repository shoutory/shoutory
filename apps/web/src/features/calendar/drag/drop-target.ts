import { Temporal } from "temporal-polyfill";
import type { CalendarItem } from "../calendar-data";
import { canMove } from "../move-reason";
import type { View } from "../query-range";

// A drop in the month view lands on a day: the post keeps its own time of day and zone, so a day cell never invents a
// time. A drop in a time grid lands on an instant in the viewer's zone, which is written as the wall time of the post's zone.
export function droppedLocal(drop: { view: View; start: Date; viewerZone: string; item: CalendarItem }): {
  local: string;
  zone: string;
} {
  const { item } = drop;
  const seen = Temporal.Instant.fromEpochMilliseconds(drop.start.getTime()).toZonedDateTimeISO(
    drop.viewerZone,
  );
  if (drop.view === "month") {
    return { local: `${seen.toPlainDate().toString()}T${item.local_due.slice(11, 16)}`, zone: item.due_tz };
  }
  const there = seen.withTimeZone(item.due_tz).toPlainDateTime();
  return { local: there.toString({ smallestUnit: "minute" }), zone: item.due_tz };
}

export const dropAllowed = (start: Date, now: Date): boolean => start.getTime() > now.getTime();

// The grid gives an event without an end one hour, and an hour that crosses midnight draws the card in two day columns.
// A post has no length, so its card ends at the hour or at midnight of the viewer's day, whichever comes first.
export function endOf(dueAt: string, zone: string): string {
  const start = Temporal.Instant.from(dueAt).toZonedDateTimeISO(zone);
  const midnight = start.toPlainDate().add({ days: 1 }).toZonedDateTime(zone);
  return new Date(
    Math.min(start.add({ hours: 1 }).epochMilliseconds, midnight.epochMilliseconds),
  ).toISOString();
}

/**
 * What the grid gets of an item: its id, the instant and the excerpt as plain text, where its card ends, and whether it
 * may be dragged.
 */
export const eventOf = (
  item: CalendarItem,
  zone: string,
): { id: string; title: string; start: string; end: string; editable: boolean } => ({
  id: item.variant_id,
  title: item.excerpt ?? "",
  start: item.due_at,
  end: endOf(item.due_at, zone),
  editable: canMove(item),
});
