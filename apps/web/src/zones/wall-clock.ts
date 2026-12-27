import { browserKnowsZone } from "./known-zone";

/** A wall-clock time as `YYYY-MM-DDTHH:mm` in a zone, the form the schedule takes; read, never computed with. */
export function wallClock(zone: string, at: Date): string {
  // No wall time is guessed for a zone this browser does not know; the field says why it is empty.
  if (!browserKnowsZone(zone)) return "";
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: zone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).formatToParts(at);
  const part = (type: string) => parts.find((one) => one.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}T${part("hour")}:${part("minute")}`;
}
