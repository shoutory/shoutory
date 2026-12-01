import type { Locale } from "../../i18n/i18n";

// A week as the calendar shows it: the first day and the weekend, as ISO weekdays (1 is Monday, 7 is Sunday).
export interface Week {
  readonly firstDay: number;
  readonly weekend: readonly number[];
}

// The fallback when the browser reports no week data: the usual week of each language we ship.
const FIXED: Record<Locale, Week> = {
  en: { firstDay: 7, weekend: [6, 7] },
  ar: { firstDay: 6, weekend: [5, 6] },
};

interface LocaleWithWeek {
  getWeekInfo?: () => Week;
  weekInfo?: Week;
}
type LocaleConstructor = new (tag: string) => object;

/** The week of a language: `getWeekInfo()`, then the older `weekInfo` accessor, then the fixed table. */
export function localeWeek(locale: Locale, Ctor: LocaleConstructor = Intl.Locale): Week {
  const info: LocaleWithWeek = new Ctor(locale);
  const found = typeof info.getWeekInfo === "function" ? info.getWeekInfo() : info.weekInfo;
  if (found === undefined) return FIXED[locale];
  return { firstDay: found.firstDay, weekend: found.weekend };
}

export interface WorkspaceWeek {
  readonly week_start: number | null;
  readonly weekend_days: readonly number[] | null;
}

/** The week to show: the person's own start, then the workspace's setting, then the language's. */
export function resolveWeek(
  choice: { user: number | null; workspace: WorkspaceWeek | null; locale: Locale },
  Ctor?: LocaleConstructor,
): Week {
  const base = localeWeek(choice.locale, Ctor);
  return {
    firstDay: choice.user ?? choice.workspace?.week_start ?? base.firstDay,
    weekend: choice.workspace?.weekend_days ?? base.weekend,
  };
}

/** The ISO weekdays, Monday first. */
export const WEEKDAYS = [1, 2, 3, 4, 5, 6, 7] as const;

/** The name of an ISO weekday in a language tag; 1 January 2024 was a Monday, and a weekday name has no zone. */
export const weekdayName = (day: number, tag: string): string =>
  new Intl.DateTimeFormat(tag, { weekday: "long", timeZone: "UTC" }).format(new Date(Date.UTC(2024, 0, day)));

/** FullCalendar counts Sunday as 0; an ISO weekday 7 is its 0. */
export const fcFirstDay = (firstDay: number): number => firstDay % 7;
