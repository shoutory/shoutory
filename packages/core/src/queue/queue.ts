import { z } from "zod";
import { resolveLocal, zoneIsKnown } from "../time/resolve-local.js";

// A queue is a list of weekly slots in one zone. A slot is a weekday (1 is Monday, 7 is Sunday, as Temporal counts)
// and a local time, so 09:00 stays 09:00 on the wall across a clock change.

export const QUEUE_LIMITS = {
  queues: 50,
  slots: 50,
  channels: 50,
  nameLength: 80,
  candidates: 100,
  horizonDays: 60,
} as const;

export interface Slot {
  readonly weekday: number;
  readonly localTime: string;
}

const LOCAL_TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const slotInput = z.strictObject({
  weekday: z.int().min(1).max(7),
  local_time: z.string().regex(LOCAL_TIME),
});

const distinct = (values: readonly string[]) => new Set(values).size === values.length;

export const queueSaveInput = z.strictObject({
  name: z.string().trim().min(1).max(QUEUE_LIMITS.nameLength),
  tz: z.string().refine(zoneIsKnown, "unknown zone"),
  slots: z
    .array(slotInput)
    .max(QUEUE_LIMITS.slots)
    .refine((slots) => distinct(slots.map((slot) => `${slot.weekday} ${slot.local_time}`)), "a slot twice"),
  channel_ids: z
    .array(z.uuid())
    .max(QUEUE_LIMITS.channels)
    .refine((ids) => distinct(ids), "a channel twice"),
});
type QueueSaveInput = z.infer<typeof queueSaveInput>;

export const slotsOf = (input: QueueSaveInput["slots"]): Slot[] =>
  input.map((slot) => ({ weekday: slot.weekday, localTime: slot.local_time }));

interface Occurrence {
  readonly instant: string;
  readonly slot: Slot;
}

const millis = (instant: string): number => Temporal.Instant.from(instant).epochMilliseconds;

const DAYS_PER_WEEK = 7;
// A gap moves a slot forward inside its own day, so the day before the start is the earliest that can still land after it.
const DAYS_BEFORE = 1;

function occurrences(slots: readonly Slot[], tz: string, from: string, count: number): Occurrence[] {
  if (slots.length === 0 || count <= 0 || !zoneIsKnown(tz)) return [];
  const after = millis(from);
  const ordered = [...slots].sort((a, b) => a.localTime.localeCompare(b.localTime));
  const found = new Map<string, Occurrence>();
  let day = Temporal.Instant.from(from).toZonedDateTimeISO(tz).toPlainDate().subtract({ days: DAYS_BEFORE });
  for (
    let step = 0;
    step < DAYS_PER_WEEK * count + DAYS_PER_WEEK + DAYS_BEFORE && found.size < count;
    step++
  ) {
    for (const slot of ordered.filter((one) => one.weekday === day.dayOfWeek)) {
      const resolved = resolveLocal(`${day.toString()}T${slot.localTime}`, tz, "automatic");
      if (resolved.ok && millis(resolved.instant) > after && !found.has(resolved.instant)) {
        found.set(resolved.instant, { instant: resolved.instant, slot });
      }
    }
    day = day.add({ days: 1 });
  }
  return [...found.values()].sort((a, b) => millis(a.instant) - millis(b.instant)).slice(0, count);
}

/**
 * The next `count` instants after `from` at which a slot falls, in ascending order, with equal instants given once and
 * none after `until` when it is given.
 */
export function nextOccurrences(
  slots: readonly Slot[],
  tz: string,
  from: string,
  count: number,
  until?: string,
): string[] {
  const found = occurrences(slots, tz, from, count).map((one) => one.instant);
  return until === undefined ? found : found.filter((instant) => millis(instant) <= millis(until));
}

/**
 * The slots after `from` up to `until` that no claim holds, in order, at most `limit`. A held slot inside the range
 * costs one occurrence, so asking for that many more always reaches the first open ones.
 */
export function openSlots(
  slots: readonly Slot[],
  tz: string,
  from: string,
  until: string,
  held: ReadonlySet<string>,
  limit: number,
): string[] {
  const listed = nextOccurrences(slots, tz, from, held.size + limit, until);
  return listed.filter((instant) => !held.has(instant)).slice(0, limit);
}

/** An instant as the expander writes it (`2026-12-01T08:00:00Z`), from a text or a date. */
export const instantText = (at: string | Date): string =>
  typeof at === "string"
    ? Temporal.Instant.from(at).toString()
    : Temporal.Instant.fromEpochMilliseconds(at.getTime()).toString();

/** The instant when it is exactly an occurrence of the slots in the zone, else null. */
export function occurrenceAt(slots: readonly Slot[], tz: string, instant: string): string | null {
  const at = Temporal.Instant.from(instant);
  const [first] = nextOccurrences(slots, tz, at.subtract({ seconds: 1 }).toString(), 1);
  return first !== undefined && millis(first) === at.epochMilliseconds ? first : null;
}

export interface DstNote {
  /** The instant of the clock change. */
  readonly changeAt: string;
  /** The local time of the slot that the change moves. */
  readonly localTime: string;
  /** Where that slot lands after the change. */
  readonly instant: string;
}

const PREVIEW = 10;

/** The note under the preview: set only when a clock change falls before its last occurrence. */
export function dstNote(
  slots: readonly Slot[],
  tz: string,
  from: string,
  preview: number = PREVIEW,
): DstNote | null {
  const shown = occurrences(slots, tz, from, preview).at(-1);
  if (shown === undefined) return null;
  const change = Temporal.Instant.from(from).toZonedDateTimeISO(tz).getTimeZoneTransition("next");
  if (change === null) return null;
  const changeAt = change.toInstant().toString();
  if (millis(changeAt) >= millis(shown.instant)) return null;
  const landed = occurrences(slots, tz, changeAt, 1)[0];
  return landed === undefined
    ? null
    : { changeAt, localTime: landed.slot.localTime, instant: landed.instant };
}
