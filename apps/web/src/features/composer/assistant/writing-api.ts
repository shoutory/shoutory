import { AI_PROVIDER_KINDS, type AiPurpose } from "@shoutory/core/ai";
import { z } from "zod";
import { type ApiError, request, uuidv7 } from "../../../http/client";
import { dollarsOf } from "../../ai/usage/usage-data";

// The shapes of the writing routes, and what a failed request leaves a person able to do.

export const estimateSchema = z.object({
  /** The most one request on the text can cost, whichever action it is. */
  each: z.number().int(),
  /** The most fitting one channel can cost; null where none can be fitted. */
  fitted: z.number().int().nullable(),
  provider: z.enum(AI_PROVIDER_KINDS),
  model: z.string(),
  key_source: z.string(),
});
export type Estimate = z.infer<typeof estimateSchema>;

export const answerSchema = z.object({
  id: z.string(),
  text: z.string(),
  state: z.string(),
  new_links: z.array(z.string()),
  banned_words: z.array(z.string()),
});
export type Answer = z.infer<typeof answerSchema>;

/** What a person asked for: a repeat sends exactly this again, whatever the post reads by then. */
export interface Asked {
  action: AiPurpose;
  text: string;
  language?: "ar" | "en" | undefined;
  channel_ids: string[];
}

export interface Sent extends Asked {
  request_id: string;
}

// A credit is one millionth of a US dollar.
const CREDITS_PER_DOLLAR = 1_000_000;

// A model is waited for far longer than the server's own routes.
const RUN_TIMEOUT_MS = 130_000;

const base = (workspace: string) => `/api/v1/workspaces/${workspace}/ai/writing`;

/** What the price is asked of: no action, since only the server knows which one costs most. */
export type Wanted = Pick<Asked, "text" | "channel_ids">;

export const readEstimate = (workspace: string, wanted: Wanted, signal: AbortSignal) =>
  request(estimateSchema, `${base(workspace)}/estimate`, { method: "POST", body: wanted, signal });

/** `maxCost` is the figure on the screen: the server sends nothing that would reserve more. */
export const runWriting = (workspace: string, sent: Sent, maxCost: number) =>
  request(answerSchema, `${base(workspace)}/run`, {
    method: "POST",
    body: { ...sent, max_cost: maxCost },
    timeoutMs: RUN_TIMEOUT_MS,
  });

export const acceptAnswer = (workspace: string, id: string) =>
  request(z.unknown(), `${base(workspace)}/${id}/accept`, { method: "POST", envelope: false });

/** The same request keeps its id while its answer is not known, so that it is counted once. */
export const sentAs = (asked: Asked, before: readonly Sent[]): Sent => {
  const words = (one: Asked) =>
    JSON.stringify([one.action, one.text, one.language ?? null, [...one.channel_ids].sort()]);
  const same = before.find((one) => words(one) === words(asked));
  return same ?? { ...asked, request_id: uuidv7() };
};

/** Why the workspace takes no request at all for now. */
const BLOCKING: ReadonlySet<string> = new Set([
  "ai_no_key",
  "ai_not_chosen",
  "ai_off",
  "ai_credit_cap_reached",
  "ai_busy",
  "ai_key_gone",
  "ai_key_not_granted",
  "ai_writing_off",
]);

export type Failure =
  | "lost"
  | "running"
  | "gone"
  | "no_answer"
  | "key_refused"
  | "too_long"
  | "price_changed"
  | "blocked"
  | "refused";

const BY_REASON: Readonly<Record<string, Failure>> = {
  ai_still_running: "running",
  ai_answer_lost: "gone",
  ai_no_answer: "no_answer",
  ai_key_refused: "key_refused",
  ai_text_too_long: "too_long",
  ai_price_changed: "price_changed",
};

export function failureOf(error: ApiError): Failure {
  const reason = error.details?.reason ?? "";
  if (Object.hasOwn(BY_REASON, reason)) return BY_REASON[reason] as Failure;
  if (BLOCKING.has(reason)) return "blocked";
  // No answer of the server's own: the request may have left and been counted.
  const unheard = error.code === "network" || error.code === "invalid_response" || error.status >= 500;
  return unheard ? "lost" : "refused";
}

/** The answer is not known yet, so the request is kept to be sent again as it is. */
export const stillOpen = (failure: Failure) => failure === "lost" || failure === "running";

/** Try again is the same request: its answer may still come, or nothing of it was sent over the price. */
export const sameRequest = (failure: Failure) => stillOpen(failure) || failure === "price_changed";

/** A figure as it is worded on the screen, rounded up to a cent, in credits again. */
export const asShown = (credits: number) => Math.round(dollarsOf(credits) * CREDITS_PER_DOLLAR);
