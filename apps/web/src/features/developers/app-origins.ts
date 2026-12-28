import { useLingui } from "@lingui/react/macro";
import { z } from "zod";

/** Where a person's own keys and apps post from; their screens never go through any of these. */
export const APP_ORIGINS = ["api", "mcp", "cli"] as const;
export const appOrigins = z.array(z.enum(APP_ORIGINS));
export type AppOrigin = (typeof APP_ORIGINS)[number];

/**
 * The covered ways of sending and the others, each as a list in words. Nothing where every way or no way is covered, as
 * then there is nothing to tell apart.
 */
export function useOriginSplit(): (covered: readonly AppOrigin[]) => { held: string; free: string } | null {
  const { i18n, t } = useLingui();
  const names: Record<AppOrigin, string> = {
    api: t({ id: "app_origin.api", message: "the API" }),
    mcp: t({ id: "app_origin.mcp", message: "an AI assistant" }),
    cli: t({ id: "app_origin.cli", message: "the command line" }),
  };
  return (covered) => {
    const held = APP_ORIGINS.filter((origin) => covered.includes(origin));
    if (held.length === 0 || held.length === APP_ORIGINS.length) return null;
    // The names stand in a sentence, so the list joins them with "and" rather than as bare items.
    const joined = new Intl.ListFormat(i18n.locale, { type: "conjunction" });
    const words = (origins: readonly AppOrigin[]) => joined.format(origins.map((origin) => names[origin]));
    return { held: words(held), free: words(APP_ORIGINS.filter((origin) => !covered.includes(origin))) };
  };
}
