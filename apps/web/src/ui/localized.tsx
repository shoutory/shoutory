import { useLingui } from "@lingui/react";
import type { ReactNode } from "react";
import { I18nProvider as AriaI18nProvider } from "react-aria-components";
import { readZone, useDigits } from "../account/prefs";
import { type FormatPrefs, formatDate, formatNumber, type Locale, tagOf } from "../i18n/i18n";
import { DirText } from "./dir-text";

export function useFormatPrefs(): FormatPrefs {
  const { i18n } = useLingui();
  return { locale: i18n.locale as Locale, digits: useDigits() };
}

// Without it React Aria follows the browser's language: its own strings and its keyboard direction would ignore the
// language and digits the user chose.
export function AriaLocale({ children }: { children: ReactNode }) {
  return <AriaI18nProvider locale={tagOf(useFormatPrefs())}>{children}</AriaI18nProvider>;
}

export function LocalizedNumber({ value }: { value: number }) {
  return <DirText dir="ltr">{formatNumber(value, useFormatPrefs())}</DirText>;
}

/** A date and time of day, with the zone named. */
export const DATE_TIME: Intl.DateTimeFormatOptions = {
  year: "numeric",
  month: "long",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  timeZoneName: "short",
};

/** For a table cell that holds a date: a table that scrolls sideways would still squeeze it to one word a line. */
export const DATE_CELL = "min-w-52";

/** An instant, named with its zone: the reader's own unless the time belongs to another. */
export function LocalizedDateTime({ value, timeZone = readZone() }: { value: Date; timeZone?: string }) {
  return (
    <time dateTime={value.toISOString()}>{formatDate(value, useFormatPrefs(), timeZone, DATE_TIME)}</time>
  );
}
