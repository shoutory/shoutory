import { i18n, type Messages } from "@lingui/core";
import { readZone } from "../account/prefs";
import { browserKnowsZone, shownZone } from "../zones/known-zone";
import { reloadReasonWords } from "./reason-words";

const LOCALES = ["en", "ar"] as const;
export type Locale = (typeof LOCALES)[number];
export type Digits = "latn" | "arab";
export type FormatPrefs = { locale: Locale; digits: Digits };

const LOCALE_KEY = "shoutory.locale";
const DIRECTION: Record<Locale, "ltr" | "rtl"> = { en: "ltr", ar: "rtl" };

const isLocale = (value: string | null | undefined): value is Locale =>
  LOCALES.some((locale) => locale === value);

export function applyLocale(locale: Locale) {
  document.documentElement.lang = locale;
  document.documentElement.dir = DIRECTION[locale];
}

export function detectLocale(stored: string | null, languages: readonly string[]): Locale {
  if (isLocale(stored)) return stored;
  for (const tag of languages) {
    const language = tag.split("-")[0]?.toLowerCase();
    if (isLocale(language)) return language;
  }
  return "en";
}

export function storedLocale(): string | null {
  try {
    return localStorage.getItem(LOCALE_KEY);
  } catch {
    return null;
  }
}

export function storeLocale(locale: Locale) {
  try {
    localStorage.setItem(LOCALE_KEY, locale);
  } catch (error) {
    // Blocked or full storage is a normal answer: the choice holds for this page only.
    if (!(error instanceof DOMException)) throw error;
  }
}

const catalogs = import.meta.glob<{ messages: Messages }>("../messages/*.po");

// The catalogue arrives after the call, so a screen that has gone by then cancels with `signal`: its language must not
// replace the one of whatever is shown now.
/** The messages of one language, for a screen that shows another language than the page's own. */
export async function catalogOf(locale: Locale): Promise<Messages> {
  const load = catalogs[`../messages/${locale}.po`];
  if (!load) throw new Error(`no message catalog for ${locale}`);
  return (await load()).messages;
}

export async function activateLocale(locale: Locale, signal?: AbortSignal) {
  const [messages] = await Promise.all([catalogOf(locale), reloadReasonWords(locale)]);
  if (signal?.aborted) return;
  i18n.load(locale, messages);
  i18n.activate(locale);
  applyLocale(locale);
}

// An Arabic or Persian keyboard types its own digits, which neither `\d` nor NFKC turns into ASCII; codes are ASCII.
export function cleanCode(text: string) {
  return text
    .replaceAll(/\s/g, "")
    .replaceAll(/[٠-٩۰-۹]/g, (digit) => String((digit.codePointAt(0) ?? 0) & 0xf));
}

// Digits and calendar are always explicit, so a locale's own default (Arabic-Indic, Hijri) never leaks in.
export const tagOf = ({ locale, digits }: FormatPrefs) => `${locale}-u-nu-${digits}-ca-gregory`;

export function formatNumber(value: number, prefs: FormatPrefs, options?: Intl.NumberFormatOptions) {
  return new Intl.NumberFormat(tagOf(prefs), options).format(value);
}

// A zone is written only where it is not the person's own, which every other time on the page is in.
export function formatDate(
  date: Date,
  prefs: FormatPrefs,
  timeZone: string,
  options: Intl.DateTimeFormatOptions = { dateStyle: "long" },
) {
  const known = browserKnowsZone(timeZone);
  const { timeZoneName, ...plain } = options;
  const named = timeZoneName !== undefined && timeZone === readZone() ? plain : options;
  const shown = new Intl.DateTimeFormat(tagOf(prefs), { ...named, timeZone: shownZone(timeZone) });
  const text = shown.format(date);
  // A time of day moved to UTC says so, unless its format names the zone already.
  const timed = options.hour !== undefined || options.timeStyle !== undefined;
  return known || !timed || options.timeZoneName !== undefined ? text : `${text} UTC`;
}
