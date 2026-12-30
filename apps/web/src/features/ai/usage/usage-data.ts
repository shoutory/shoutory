import { z } from "zod";
import { cleanCode } from "../../../i18n/i18n";

// The shapes of the usage and limits routes, and money: a credit is one millionth of a US dollar, so every amount
// here stays a whole number of credits or of cents.

const PER_DOLLAR = 1_000_000;
const PER_CENT = 10_000;
export const MIN_CAP = PER_DOLLAR;
export const MAX_CAP = 10_000 * PER_DOLLAR;

const served = z.object({
  provider: z.string(),
  server_id: z.string().nullable(),
  source: z.enum(["workspace", "org"]),
  base_url: z.string().nullable(),
});
export type Served = z.infer<typeof served>;

export const usageSchema = z.object({
  ai_enabled: z.boolean(),
  daily_credit_cap: z.number().int(),
  used_credits: z.number().int(),
  by_feature: z.record(z.string(), z.number().int()),
  day: z.string(),
  zone: z.string(),
  provider: z.string().nullable(),
  server_id: z.string().nullable(),
  base_url: z.string().nullable(),
  model: z.string().nullable(),
  providers: z.array(served),
});
export type Usage = z.infer<typeof usageSchema>;

export const modelsSchema = z.object({
  provider: z.string(),
  verdict: z.string(),
  models: z.array(z.string()),
});

export const aiPath = (workspace: string) => `/api/v1/workspaces/${workspace}/ai`;

/** A provider or a server, as one value of the list. */
export const choiceOf = (one: { provider: string; server_id: string | null }) =>
  one.server_id ?? one.provider;

/** Dollars for showing, never less than what was spent: the next cent up. */
export const dollarsOf = (credits: number) => Math.ceil(credits / PER_CENT) / 100;

// A thousands mark counts only before a group of three, so "1,5" is not read as fifteen.
const TYPED_DOLLARS = /^\$?([1-9]\d{0,2}(?:[,٬]\d{3})+|\d{1,5})(?:\.(\d{1,2}))?$/;

/** A limit a person typed, in dollars with at most two decimals, as credits; nothing else is taken. */
export function parseLimit(text: string): number | null {
  const typed = TYPED_DOLLARS.exec(cleanCode(text).replace("٫", "."));
  if (!typed) return null;
  const [, marked = "", cents = ""] = typed;
  const dollars = marked.replace(/[,٬]/g, "");
  const credits = Number(dollars) * PER_DOLLAR + Number(cents.padEnd(2, "0")) * PER_CENT;
  return credits >= MIN_CAP && credits <= MAX_CAP ? credits : null;
}

/** What the field holds for a saved limit. */
export function limitText(credits: number): string {
  const cents = Math.floor(credits / PER_CENT);
  return `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, "0")}`;
}
