import { i18n } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import type { ReasonCode } from "@shoutory/core/reasons/catalog";
import type { ApiError } from "../http/client";
import type { Locale } from "./i18n";

// The catalogue and one language come with the signed-in shell, never with the sign-in page.
type Catalog = typeof import("@shoutory/core/reasons/catalog");
type Words = { readonly message: string; readonly next_step: string };
type Texts = Readonly<Record<ReasonCode, Words>>;

const LANGUAGES: Record<Locale, () => Promise<{ TEXTS: Texts }>> = {
  en: () => import("@shoutory/core/reasons/en"),
  ar: () => import("@shoutory/core/reasons/ar"),
};

const GENERAL = msg({
  id: "system.error.general",
  message: "Try again. If it keeps happening, send the reference to the person who runs Shoutory.",
});

const texts: Partial<Record<string, Texts>> = {};
let catalog: Catalog | undefined;
let asked = false;

export async function loadReasonWords(locale: Locale): Promise<void> {
  asked = true;
  await Promise.all([import("@shoutory/core/reasons/catalog"), LANGUAGES[locale]()]).then(
    ([entries, language]) => {
      catalog = entries;
      texts[locale] = language.TEXTS;
    },
    // The shell opens without them: a refusal then shows its title and the general sentence.
    () => undefined,
  );
}

/** For a change of language: the other one is loaded only where this page already asked for words. */
export const reloadReasonWords = (locale: Locale): Promise<void> =>
  asked ? loadReasonWords(locale) : Promise.resolve();

/** An entry by its key: a code or reason, `<field>.<code>` for an issue, `file.<code>` for a file. */
export function keyWords(key: string): Words | undefined {
  return catalog?.isReasonCode(key) ? texts[i18n.locale]?.[key] : undefined;
}

/** The entry of a refusal: its reason's, else its code's, else the general one. Undefined with no words loaded. */
export function refusalEntry(error: ApiError): ReasonCode | undefined {
  if (!catalog) return undefined;
  const byReason = catalog.entryOfReason(error.details?.reason);
  if (byReason) return byReason;
  if (error.code === "network") return "service_unavailable";
  return catalog.isReasonCode(error.code) ? error.code : "internal_error";
}

export const reasonCatalog = () => catalog;

/** An entry as one line, and the general sentence where there is none or no words were loaded. */
export function reasonText(key: string | undefined): string {
  const words = key ? keyWords(key) : undefined;
  return words ? `${words.message} ${words.next_step}` : i18n._(GENERAL);
}

/** What is wrong and what to do next, in the person's language; a screen's own words stand instead where given. */
export function refusalText<T = never>(error: ApiError | undefined, own?: T): T | string {
  if (own !== undefined) return own;
  return reasonText(error && refusalEntry(error));
}
