import { z } from "zod";
import { type Resolution, resolveLocal, zoneIsKnown } from "./resolve-local.js";

// A recurring post is a small subset of RFC 5545 section 3.3.10 kept as text: daily, weekly and monthly rules with
// INTERVAL, COUNT or a local-date UNTIL, plus BYDAY (weekly) and BYMONTHDAY (monthly). The time of day and the zone sit
// beside the rule, so 09:00 stays 09:00 on the wall across a clock change.

export const RULE_LIMITS = {
  nameLength: 80,
  textLength: 200,
  count: 999,
  interval: 99,
  steps: 5000,
} as const;

type Freq = "DAILY" | "WEEKLY" | "MONTHLY";

export interface ParsedRule {
  readonly freq: Freq;
  readonly interval: number;
  readonly count: number | null;
  /** A local date, `2027-12-31`. */
  readonly until: string | null;
  /** Weekdays, 1 is Monday as Temporal counts, ascending. */
  readonly byDay: readonly number[] | null;
  readonly byMonthDay: readonly number[] | null;
}

export interface RuleRefusal {
  readonly ok: false;
  readonly part: string;
  readonly reason: "unsupported" | "invalid" | "repeated" | "conflict" | "too_long";
}

export type ParseResult = { readonly ok: true; readonly rule: ParsedRule } | RuleRefusal;

const refuse = (part: string, reason: RuleRefusal["reason"]): RuleRefusal => ({ ok: false, part, reason });
const isRefusal = (value: unknown): value is RuleRefusal =>
  typeof value === "object" && value !== null && "ok" in value && value.ok === false;

const PARTS = new Set(["FREQ", "INTERVAL", "COUNT", "UNTIL", "BYDAY", "BYMONTHDAY"]);
const FREQS = new Set<string>(["DAILY", "WEEKLY", "MONTHLY"]);
const WEEKDAYS = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"];
const NUMBER = /^-?\d{1,4}$/;
const UNTIL_DATE = /^(\d{4})(\d\d)(\d\d)$/;

function splitParts(text: string): Map<string, string> | RuleRefusal {
  const parts = new Map<string, string>();
  for (const piece of text.split(";")) {
    const at = piece.indexOf("=");
    const name = (at < 0 ? piece : piece.slice(0, at)).toUpperCase();
    if (name === "") return refuse("RRULE", "invalid");
    if (!PARTS.has(name)) return refuse(name, "unsupported");
    if (parts.has(name)) return refuse(name, "repeated");
    parts.set(name, at < 0 ? "" : piece.slice(at + 1).toUpperCase());
  }
  return parts;
}

function readNumber(part: string, text: string | undefined, max: number): number | null | RuleRefusal {
  if (text === undefined) return null;
  const value = NUMBER.test(text) ? Number(text) : 0;
  return value >= 1 && value <= max ? value : refuse(part, "invalid");
}

function readUntil(text: string | undefined): string | null | RuleRefusal {
  if (text === undefined) return null;
  const match = UNTIL_DATE.exec(text);
  if (match === null) return refuse("UNTIL", "invalid");
  const day = `${match[1]}-${match[2]}-${match[3]}`;
  try {
    return Temporal.PlainDate.from(day).toString() === day ? day : refuse("UNTIL", "invalid");
  } catch (error) {
    if (error instanceof RangeError) return refuse("UNTIL", "invalid");
    throw error;
  }
}

function readByDay(text: string | undefined): number[] | null | RuleRefusal {
  if (text === undefined) return null;
  const days = text.split(",").map((name) => WEEKDAYS.indexOf(name) + 1);
  const distinct = new Set(days);
  return distinct.has(0) || distinct.size !== days.length
    ? refuse("BYDAY", "invalid")
    : [...distinct].sort((a, b) => a - b);
}

function readByMonthDay(text: string | undefined): number[] | null | RuleRefusal {
  if (text === undefined) return null;
  const days = text.split(",").map((day) => (NUMBER.test(day) ? Number(day) : 0));
  const inRange = days.every((day) => day !== 0 && day >= -31 && day <= 31);
  return inRange && new Set(days).size === days.length ? days : refuse("BYMONTHDAY", "invalid");
}

function onlyWith(parts: Map<string, string>, freq: Freq): RuleRefusal | null {
  if (parts.has("BYDAY") && freq !== "WEEKLY") return refuse("BYDAY", "unsupported");
  if (parts.has("BYMONTHDAY") && freq !== "MONTHLY") return refuse("BYMONTHDAY", "unsupported");
  if (parts.has("COUNT") && parts.has("UNTIL")) return refuse("UNTIL", "conflict");
  return null;
}

export function parseRule(text: string): ParseResult {
  if (text.length > RULE_LIMITS.textLength) return refuse("RRULE", "too_long");
  const parts = splitParts(text);
  if (isRefusal(parts)) return parts;
  const freq = parts.get("FREQ");
  if (freq === undefined || !FREQS.has(freq))
    return refuse("FREQ", freq === undefined ? "invalid" : "unsupported");
  const conflict = onlyWith(parts, freq as Freq);
  if (conflict !== null) return conflict;
  const interval = readNumber("INTERVAL", parts.get("INTERVAL"), RULE_LIMITS.interval);
  const count = readNumber("COUNT", parts.get("COUNT"), RULE_LIMITS.count);
  const until = readUntil(parts.get("UNTIL"));
  const byDay = readByDay(parts.get("BYDAY"));
  const byMonthDay = readByMonthDay(parts.get("BYMONTHDAY"));
  const bad = [interval, count, until, byDay, byMonthDay].find(isRefusal);
  if (bad !== undefined) return bad;
  return {
    ok: true,
    rule: {
      freq: freq as Freq,
      interval: (interval as number | null) ?? 1,
      count: count as number | null,
      until: until as string | null,
      byDay: byDay as number[] | null,
      byMonthDay: byMonthDay as number[] | null,
    },
  };
}

const LOCAL_TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

const ruleFields = {
  name: z.string().trim().min(1).max(RULE_LIMITS.nameLength),
  rule: z.string().superRefine((text, context) => {
    const parsed = parseRule(text);
    if (!parsed.ok) context.addIssue({ code: "custom", message: `${parsed.part} ${parsed.reason}` });
  }),
  local_time: z.string().regex(LOCAL_TIME),
  tz: z.string().refine(zoneIsKnown, "unknown zone"),
  starts_on: z.iso.date(),
  template_post_id: z.uuid(),
};

const untilNotBeforeStart = (input: { rule: string; starts_on: string }): boolean => {
  const parsed = parseRule(input.rule);
  return !parsed.ok || parsed.rule.until === null || parsed.rule.until >= input.starts_on;
};
const UNTIL_BEFORE_START = { path: ["rule"], message: "UNTIL before the start" };

export const recurrenceCreateInput = z
  .strictObject(ruleFields)
  .refine(untilNotBeforeStart, UNTIL_BEFORE_START);
/** A saved rule names the version it was read at. */
export const recurrenceUpdateInput = z
  .strictObject({ ...ruleFields, version: z.int().positive() })
  .refine(untilNotBeforeStart, UNTIL_BEFORE_START);

/** The local date it is at an instant in a zone, `2027-03-20`. */
export const localDateAt = (instant: string, zone: string): string =>
  Temporal.Instant.from(instant).toZonedDateTimeISO(zone).toPlainDate().toString();

/** The weekday (1 is Monday) and the day of the month of a local date. */
export function dateParts(date: string): { weekday: number; day: number } {
  const parsed = Temporal.PlainDate.from(date);
  return { weekday: parsed.dayOfWeek, day: parsed.day };
}

/** A rule may start at most a year back or ahead of today (both local dates, `2027-01-31`). */
export function startsOnInRange(startsOn: string, today: string): boolean {
  const day = Temporal.PlainDate.from(today);
  const start = Temporal.PlainDate.from(startsOn);
  return (
    Temporal.PlainDate.compare(start, day.subtract({ years: 1 })) >= 0 &&
    Temporal.PlainDate.compare(start, day.add({ years: 1 })) <= 0
  );
}

/** One date a rule yields: the nominal local time, where the zone puts it, and the instant. */
export interface Occurrence {
  readonly occurrenceLocal: string;
  readonly localDue: string;
  readonly instant: string;
  readonly resolution: Resolution;
}

export interface Expansion {
  readonly occurrences: Occurrence[];
  /** The nominal local time of the last candidate looked at, kept or passed; the given cursor when none was. */
  readonly cursor: string | null;
  /** The step limit stopped the walk before the rule or `max` did. */
  readonly truncated: boolean;
}

// Dates come in ascending order, none before the start. A month-day the month lacks comes as null: a step that is not an
// occurrence and is not counted, which also bounds a rule that never finds a date (the 31st every twelve months from February).
function* periods(rule: ParsedRule, start: Temporal.PlainDate): Generator<Temporal.PlainDate | null> {
  const weekStart = start.subtract({ days: start.dayOfWeek - 1 });
  const monthStart = start.with({ day: 1 });
  for (let period = 0; ; period++) {
    const at = period * rule.interval;
    if (rule.freq === "DAILY") yield start.add({ days: at });
    else if (rule.freq === "WEEKLY") {
      const week = weekStart.add({ weeks: at });
      for (const day of rule.byDay ?? [start.dayOfWeek]) {
        const date = week.add({ days: day - 1 });
        if (Temporal.PlainDate.compare(date, start) >= 0) yield date;
      }
    } else yield* monthDays(rule.byMonthDay ?? [start.day], monthStart.add({ months: at }), start);
  }
}

function* monthDays(
  wanted: readonly number[],
  month: Temporal.PlainDate,
  start: Temporal.PlainDate,
): Generator<Temporal.PlainDate | null> {
  const days = new Set<number>();
  for (const day of wanted) {
    const resolved = day > 0 ? day : month.daysInMonth + 1 + day;
    if (resolved >= 1 && resolved <= month.daysInMonth) days.add(resolved);
    else yield null;
  }
  for (const day of [...days].sort((a, b) => a - b)) {
    const date = month.with({ day });
    if (Temporal.PlainDate.compare(date, start) >= 0) yield date;
  }
}

// The rule's own end: COUNT and UNTIL stop the walk, and only real dates count.
function* walk(rule: ParsedRule, start: Temporal.PlainDate): Generator<Temporal.PlainDate | null> {
  const until = rule.until === null ? null : Temporal.PlainDate.from(rule.until);
  let counted = 0;
  for (const date of periods(rule, start)) {
    if (date !== null) {
      if (until !== null && Temporal.PlainDate.compare(date, until) > 0) return;
      if (rule.count !== null && counted >= rule.count) return;
      counted++;
    }
    yield date;
  }
}

const millis = (instant: string): number => Temporal.Instant.from(instant).epochMilliseconds;

function occurrenceOf(nominal: string, tz: string): Occurrence {
  const resolved = resolveLocal(nominal, tz, "automatic");
  if (!resolved.ok) throw new RangeError(`${nominal} in ${tz} is ${resolved.code}`);
  const localDue = Temporal.Instant.from(resolved.instant)
    .toZonedDateTimeISO(tz)
    .toPlainDateTime()
    .toString({ smallestUnit: "minute" });
  return { occurrenceLocal: nominal, localDue, instant: resolved.instant, resolution: resolved.resolution };
}

/**
 * The occurrences of a rule after the cursor (`afterLocal`, a nominal local time, exclusive) and after `fromInstant`,
 * at most `max`. COUNT counts from `startsOn`, so every candidate before the cursor and before `fromInstant` still
 * counts; the walk stops after the step limit of candidates past the cursor, and the cursor says where it got to.
 */
export function expandRule(
  rule: ParsedRule,
  startsOn: string,
  localTime: string,
  tz: string,
  afterLocal: string | null,
  fromInstant: string,
  max: number,
): Expansion {
  const found: Occurrence[] = [];
  let cursor = afterLocal;
  if (max <= 0) return { occurrences: found, cursor, truncated: false };
  const from = millis(fromInstant);
  let steps = 0;
  for (const date of walk(rule, Temporal.PlainDate.from(startsOn))) {
    const nominal = date === null ? null : `${date.toString()}T${localTime}`;
    if (nominal !== null && afterLocal !== null && nominal <= afterLocal) continue;
    if (++steps > RULE_LIMITS.steps) return { occurrences: found, cursor, truncated: true };
    if (nominal === null) continue;
    cursor = nominal;
    const one = occurrenceOf(nominal, tz);
    if (millis(one.instant) <= from) continue;
    found.push(one);
    if (found.length >= max) break;
  }
  return { occurrences: found, cursor, truncated: false };
}

/** The next `count` occurrences after `from`, for the preview under the rule form. */
export const nextOccurrences = (
  rule: ParsedRule,
  startsOn: string,
  localTime: string,
  tz: string,
  from: string,
  count: number,
): Occurrence[] => expandRule(rule, startsOn, localTime, tz, null, from, count).occurrences;

export interface DstNote {
  /** The instant of the clock change. */
  readonly changeAt: string;
  /** The local time the rule asks for. */
  readonly localTime: string;
  /** The first occurrence after the change. */
  readonly instant: string;
  /** How the zone placed it: a gap moves it forward, a fold takes the earlier instant. */
  readonly resolution: Resolution;
}

const PREVIEW = 5;

/** The note under the preview: set only when a clock change falls before its last occurrence. */
export function dstNote(
  rule: ParsedRule,
  startsOn: string,
  localTime: string,
  tz: string,
  from: string,
  preview: number = PREVIEW,
): DstNote | null {
  const shown = nextOccurrences(rule, startsOn, localTime, tz, from, preview);
  const last = shown.at(-1);
  const change = Temporal.Instant.from(from).toZonedDateTimeISO(tz).getTimeZoneTransition("next");
  if (last === undefined || change === null) return null;
  const changeAt = change.toInstant().toString();
  const landed = shown.find((one) => millis(one.instant) > millis(changeAt));
  if (landed === undefined || millis(changeAt) >= millis(last.instant)) return null;
  return { changeAt, localTime, instant: landed.instant, resolution: landed.resolution };
}
