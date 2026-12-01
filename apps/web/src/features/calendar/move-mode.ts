import { Temporal } from "temporal-polyfill";

/**
 * The days an arrow key moves a post: the sideways arrows by one day (mirrored on an Arabic page, where the arrow that
 * points toward the start of the line goes to the next day), up and down by a week. Any other key is not a move.
 */
export function keyDelta(key: string, rtl: boolean): number | null {
  switch (key) {
    case "ArrowRight":
      return rtl ? -1 : 1;
    case "ArrowLeft":
      return rtl ? 1 : -1;
    case "ArrowDown":
      return 7;
    case "ArrowUp":
      return -7;
    default:
      return null;
  }
}

/** The wall time `days` later or earlier on the calendar, the time of day kept: `2026-12-03T09:00`. */
export function shiftLocal(local: string, days: number): string {
  return Temporal.PlainDateTime.from(local.slice(0, 16)).add({ days }).toString({ smallestUnit: "minute" });
}
