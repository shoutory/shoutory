// Feed dates are read by hand: `new Date(text)` takes zone-less and vendor-specific forms and applies the host's zone.

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const ZONE_HOURS: Readonly<Record<string, number>> = {
  gmt: 0,
  ut: 0,
  z: 0,
  est: -5,
  edt: -4,
  cst: -6,
  cdt: -5,
  mst: -7,
  mdt: -6,
  pst: -8,
  pdt: -7,
};
const MINUTE_MS = 60_000;

// Date.UTC rolls a day past the month into the next one, so the result is read back to prove the date existed.
function utcOf(year: number, month: number, day: number, hour: number, minute: number, second: number) {
  if (hour > 23 || minute > 59 || second > 59) return null;
  const at = Date.UTC(year, month - 1, day, hour, minute, second);
  const check = new Date(at);
  const whole =
    check.getUTCFullYear() === year && check.getUTCMonth() === month - 1 && check.getUTCDate() === day;
  return whole ? at : null;
}

const RFC_822 =
  /^(?:[A-Za-z]{3},\s*)?(\d{1,2})\s+([A-Za-z]{3})\s+(\d{2}|\d{4})\s+(\d{2}):(\d{2})(?::(\d{2}))?\s+([A-Za-z]{1,3}|[+-]\d{4})$/;

function offsetMinutes(zone: string): number | null {
  const numeric = /^([+-])(\d{2})(\d{2})$/.exec(zone);
  if (numeric) {
    const hours = Number(numeric[2]);
    const minutes = Number(numeric[3]);
    if (hours > 23 || minutes > 59) return null;
    return (numeric[1] === "-" ? -1 : 1) * (hours * 60 + minutes);
  }
  const named = ZONE_HOURS[zone.toLowerCase()];
  return named === undefined ? null : named * 60;
}

/** Milliseconds since the epoch of an RFC 822 date, or null when the text is not one. */
export function readRfc822Date(text: string): number | null {
  const found = RFC_822.exec(text.trim());
  if (!found) return null;
  const [, day, monthName, yearText, hour, minute, second, zone] = found;
  const month = MONTHS.indexOf((monthName ?? "").toLowerCase()) + 1;
  const offset = offsetMinutes(zone ?? "");
  if (month === 0 || offset === null) return null;
  const year =
    yearText?.length === 2 ? Number(yearText) + (Number(yearText) < 50 ? 2000 : 1900) : Number(yearText);
  const at = utcOf(year, month, Number(day), Number(hour), Number(minute), Number(second ?? 0));
  return at === null ? null : at - offset * MINUTE_MS;
}

const RFC_3339 =
  /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(?:([Zz])|([+-])(\d{2}):(\d{2}))$/;

/** Milliseconds since the epoch of an RFC 3339 date-time with a zone, or null when the text is not one. */
export function readAtomDate(text: string): number | null {
  const found = RFC_3339.exec(text.trim());
  if (!found) return null;
  const [, year, month, day, hour, minute, second, fraction, , sign, offsetHour, offsetMinute] = found;
  const at = utcOf(Number(year), Number(month), Number(day), Number(hour), Number(minute), Number(second));
  if (at === null) return null;
  let offset = 0;
  if (sign !== undefined) {
    if (Number(offsetHour) > 23 || Number(offsetMinute) > 59) return null;
    offset = (sign === "-" ? -1 : 1) * (Number(offsetHour) * 60 + Number(offsetMinute));
  }
  const millis = fraction === undefined ? 0 : Math.floor(Number(`0.${fraction}`) * 1000 + 1e-9);
  return at + millis - offset * MINUTE_MS;
}
