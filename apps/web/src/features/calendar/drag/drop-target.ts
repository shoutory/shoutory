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

/** What the grid gets of an item: its id, the instant and the excerpt as plain text, and whether it may be dragged. */
export const eventOf = (
  item: CalendarItem,
): { id: string; title: string; start: string; editable: boolean } => ({
  id: item.variant_id,
  title: item.excerpt ?? "",
  start: item.due_at,
  editable: canMove(item),
});
