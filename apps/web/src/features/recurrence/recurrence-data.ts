import { dateParts, localDateAt, type ParsedRule, parseRule } from "@shoutory/core/time/rrule";
import { z } from "zod";
import { shownZone } from "../../zones/known-zone";

// A rule as the API answers it. The occurrences are posts of their own; a rule keeps its text, its wall time and its zone.
export const ruleSchema = z.object({
  id: z.string(),
  name: z.string(),
  template_post_id: z.string(),
  rule: z.string(),
  local_time: z.string(),
  tz: z.string(),
  starts_on: z.string(),
  active: z.boolean(),
  pause_reason: z.string().nullable(),
  version: z.number(),
  last_expanded_local: z.string().nullable(),
  replaceable_count: z.number(),
});
export type Rule = z.infer<typeof ruleSchema>;

export const savedSchema = ruleSchema.extend({ replaced: z.number().default(0) });
export const pausedSchema = ruleSchema.extend({ removed: z.number() });

export const draftRowSchema = z.object({ id: z.string(), excerpt: z.string().nullable() });
export type DraftRow = z.infer<typeof draftRowSchema>;

export type Freq = "DAILY" | "WEEKLY" | "MONTHLY";
export type End = "never" | "on" | "after";

/** A rule as the form holds it: every field is the text a person types, and `textOf` builds the rule text from them. */
export interface RuleDraft {
  name: string;
  template: string;
  freq: Freq;
  interval: string;
  /** 1 is Monday and 7 is Sunday, as the server counts. */
  weekdays: number[];
  monthDays: string;
  time: string;
  tz: string;
  startsOn: string;
  end: End;
  endDate: string;
  endCount: string;
}

/** The date it is now in the zone, `2027-03-20`. The clock is read once, as a date, so a test can fix it. */
export const todayIn = (zone: string): string => localDateAt(new Date().toISOString(), shownZone(zone));

export const WEEKDAYS = [1, 2, 3, 4, 5, 6, 7] as const;
/** A fixed Monday gives each day its own name in any language. */
export const weekdayDate = (weekday: number): Date => new Date(Date.UTC(2024, 0, weekday));
const BYDAY = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"];

export function textOf(draft: RuleDraft): string {
  const parts = [`FREQ=${draft.freq}`];
  if (Number(draft.interval) !== 1) parts.push(`INTERVAL=${draft.interval.trim()}`);
  if (draft.freq === "WEEKLY" && draft.weekdays.length > 0) {
    parts.push(
      `BYDAY=${[...draft.weekdays]
        .sort()
        .map((day) => BYDAY[day - 1])
        .join(",")}`,
    );
  }
  if (draft.freq === "MONTHLY" && draft.monthDays.trim() !== "") {
    parts.push(
      `BYMONTHDAY=${draft.monthDays
        .split(",")
        .map((day) => day.trim())
        .join(",")}`,
    );
  }
  if (draft.end === "on") parts.push(`UNTIL=${draft.endDate.replaceAll("-", "")}`);
  if (draft.end === "after") parts.push(`COUNT=${draft.endCount.trim()}`);
  return parts.join(";");
}

/** What a save sends; the server checks it again. */
export const bodyOf = (draft: RuleDraft) => ({
  name: draft.name.trim(),
  template_post_id: draft.template,
  rule: textOf(draft),
  local_time: draft.time,
  tz: draft.tz,
  starts_on: draft.startsOn,
});

/** A new rule starts weekly on the weekday of its start date, at 09:00, in the member's zone. */
export function blankDraft(tz: string, startsOn: string, template: string): RuleDraft {
  const start = dateParts(startsOn);
  return {
    name: "",
    template,
    freq: "WEEKLY",
    interval: "1",
    weekdays: [start.weekday],
    monthDays: String(start.day),
    time: "09:00",
    tz,
    startsOn,
    end: "never",
    endDate: startsOn,
    endCount: "10",
  };
}

const endOf = (rule: ParsedRule, startsOn: string): Pick<RuleDraft, "end" | "endDate" | "endCount"> => {
  if (rule.until !== null) return { end: "on", endDate: rule.until, endCount: "10" };
  if (rule.count !== null) return { end: "after", endDate: startsOn, endCount: String(rule.count) };
  return { end: "never", endDate: startsOn, endCount: "10" };
};

/** A saved rule as the form holds it; a rule text that does not read opens as a new weekly rule. */
export function draftOfRule(rule: Rule): RuleDraft {
  const parsed = parseRule(rule.rule);
  const base = {
    ...blankDraft(rule.tz, rule.starts_on, rule.template_post_id),
    name: rule.name,
    time: rule.local_time,
  };
  if (!parsed.ok) return base;
  return {
    ...base,
    freq: parsed.rule.freq,
    interval: String(parsed.rule.interval),
    weekdays: parsed.rule.byDay === null ? base.weekdays : [...parsed.rule.byDay],
    monthDays: parsed.rule.byMonthDay === null ? base.monthDays : parsed.rule.byMonthDay.join(", "),
    ...endOf(parsed.rule, rule.starts_on),
  };
}
