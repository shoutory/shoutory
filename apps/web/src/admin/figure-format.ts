import { type FormatPrefs, formatNumber, tagOf } from "../i18n/i18n";

const BYTE_UNITS = ["byte", "kilobyte", "megabyte", "gigabyte", "terabyte"] as const;

export function formatBytes(bytes: number, prefs: FormatPrefs): string {
  let size = bytes;
  let step = 0;
  while (size >= 1024 && step < BYTE_UNITS.length - 1) {
    size /= 1024;
    step += 1;
  }
  const unit = BYTE_UNITS[step] ?? "byte";
  // The short word for a byte has no plural ("255 byte"); the larger units read well short.
  const unitDisplay = unit === "byte" ? "long" : "short";
  return formatNumber(size, prefs, { style: "unit", unit, unitDisplay, maximumFractionDigits: 1 });
}

// The largest unit in which the time is still at least two, so that 90 seconds is not rounded to 2 minutes.
function unitOf(seconds: number): [number, "second" | "minute" | "hour" | "day"] {
  if (seconds < 120) return [seconds, "second"];
  if (seconds < 7200) return [seconds / 60, "minute"];
  if (seconds < 172_800) return [seconds / 3600, "hour"];
  return [seconds / 86_400, "day"];
}

export function formatDuration(seconds: number, prefs: FormatPrefs): string {
  const [value, unit] = unitOf(seconds);
  return formatNumber(Math.round(value), prefs, { style: "unit", unit, unitDisplay: "short" });
}

export function formatAgo(seconds: number, prefs: FormatPrefs): string {
  const [value, unit] = unitOf(Math.max(0, seconds));
  return new Intl.RelativeTimeFormat(tagOf(prefs), { numeric: "always" }).format(-Math.round(value), unit);
}
