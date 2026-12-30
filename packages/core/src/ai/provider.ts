import { z } from "zod";

export const AI_PROVIDER_KINDS = ["openai", "anthropic", "groq", "deepseek", "openai_compatible"] as const;
export type AiProviderKind = (typeof AI_PROVIDER_KINDS)[number];

/** What the writing assistant asks a model to do. */
export const AI_PURPOSES = ["rewrite", "formal", "casual", "translate", "shorten", "adapt"] as const;
export type AiPurpose = (typeof AI_PURPOSES)[number];

/** The most characters one request may carry. */
export const AI_INPUT_LIMITS = { body: 20_000, instruction: 5_000 } as const;

export type AiErrorClass =
  /** The request is over a limit or not what the contract takes; nothing was sent. */
  | "refused_input"
  | "aborted"
  | "timed_out"
  | "answer_too_large"
  | "blocked_address"
  | "redirect"
  | "rejected_key"
  | "rate_limited"
  | "unreachable"
  | "bad_answer";

/** What an AI call fails with. It carries no cause: the provider's own error holds the request. */
export class AiError extends Error {
  constructor(
    readonly errorClass: AiErrorClass,
    readonly status: number | undefined,
    /** The provider's answer text, capped and with the key removed. */
    readonly body: string,
    /** True only where the request is known never to have left; unknown counts as sent. */
    readonly nothingSent: boolean = false,
  ) {
    super(`ai call failed: ${errorClass}`);
    this.name = "AiError";
  }
}

export const aiTextRequest = z.object({
  model: z.string().min(1).max(200),
  instruction: z.string().max(AI_INPUT_LIMITS.instruction),
  body: z.string().max(AI_INPUT_LIMITS.body),
  /** Bytes only: nothing is ever downloaded for a request. */
  files: z.array(z.object({ mediaType: z.string().max(100), data: z.instanceof(Uint8Array) })).optional(),
  /** What the call was reserved for: an answer with no bound has no price. */
  maxOutputTokens: z.int().min(1).max(1_000_000),
  signal: z.instanceof(AbortSignal).optional(),
});
export type AiTextRequest = z.input<typeof aiTextRequest>;

export interface AiTextResult {
  readonly text: string;
  readonly model: string;
  readonly finishReason: string;
  /** The provider's id of the answer, cleaned and cut; `null` where it named none. Never taken as unique. */
  readonly providerResponseId: string | null;
  /** `null` where the provider reported no count: a zero would book a free call. */
  readonly usage: { readonly inputTokens: number | null; readonly outputTokens: number | null };
}

export interface AiProvider {
  generateText(request: AiTextRequest): Promise<AiTextResult>;
  listModels(options?: { readonly signal?: AbortSignal }): Promise<readonly string[]>;
}
