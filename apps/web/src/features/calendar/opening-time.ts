import type { CalendarRef, EventInput } from "@fullcalendar/react";
import { type RefObject, useEffect, useRef } from "react";
import { Temporal } from "temporal-polyfill";

// Where a time grid with no post on it opens: the product has no setting for working hours.
const DAY_STARTS = 8;
// The grid draws its rows a few frames after the view is chosen.
const FRAMES = 30;

const pad = (value: number) => String(value).padStart(2, "0");

// The earliest time of day a shown post holds, as the half hour of the row it is drawn in.
function firstSlot(events: readonly EventInput[], zone: string, from: number, to: number): string {
  // Every event of this grid starts at an instant the server gave.
  const minutes = events.flatMap((event) => {
    const instant = Temporal.Instant.from(String(event.start));
    const at = instant.epochMilliseconds;
    if (!(at >= from && at < to)) return [];
    const seen = instant.toZonedDateTimeISO(zone);
    return [seen.hour * 60 + seen.minute];
  });
  const first = minutes.length === 0 ? DAY_STARTS * 60 : Math.min(...minutes);
  return `${pad(Math.floor(first / 60))}:${first % 60 < 30 ? "00" : "30"}:00`;
}

interface Grid {
  shown: string;
  date: string;
  zone: string;
  answer: string | undefined;
  events: readonly EventInput[];
  calendar: RefObject<CalendarRef | null>;
}

// The library draws its rows before it gives them their height: until it has measured an hour's label, only the rows
// with a label are tall, and an hour found then stands about half as far down as it will.
function sized(region: HTMLElement): boolean {
  const tops = ["00:00:00", "00:30:00", "01:00:00"].map(
    (time) => region.querySelector(`[data-time="${time}"]`)?.getBoundingClientRect().top,
  );
  const [midnight, half, one] = tops;
  if (midnight === undefined || half === undefined || one === undefined) return false;
  return Math.abs(half - midnight - (one - half)) < 1;
}

// False while the grid has not drawn its rows, or not at their height.
function place(region: HTMLElement, grid: Grid): boolean {
  const view = grid.calendar.current?.getApi().view;
  const top = region.querySelector('[data-time="00:00:00"]');
  if (!view || !top || !sized(region)) return false;
  const slot = firstSlot(grid.events, grid.zone, view.activeStart.getTime(), view.activeEnd.getTime());
  const row = region.querySelector(`[data-time="${slot}"]`);
  if (!row) return false;
  region.scrollTop = row.getBoundingClientRect().top - top.getBoundingClientRect().top;
  return true;
}

/**
 * The region of a grid. A day or week time grid scrolls inside it to its first post, once for each view, day and
 * answer, so a later read from the same address leaves the place the person scrolled to.
 */
export function useOpeningTime(grid: Grid) {
  const region = useRef<HTMLElement>(null);
  const latest = useRef(grid);
  latest.current = grid;
  const { shown, date, answer } = grid;
  const scrolls = shown.startsWith("timeGrid");
  useEffect(() => {
    void [date, answer];
    if (!scrolls) return;
    let frames = 0;
    let frame = requestAnimationFrame(function again() {
      const drawn = region.current !== null && place(region.current, latest.current);
      if (!drawn && ++frames < FRAMES) frame = requestAnimationFrame(again);
    });
    return () => cancelAnimationFrame(frame);
  }, [scrolls, date, answer]);
  return { ref: region, scrollClass: scrolls ? " max-h-[40rem] scroll-pt-16 overflow-y-auto" : "" };
}
