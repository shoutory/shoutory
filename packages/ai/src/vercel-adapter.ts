import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import {
  AiError,
  type AiProvider,
  type AiProviderKind,
  type AiTextRequest,
  type AiTextResult,
  aiTextRequest,
} from "@shoutory/core/ai";
import type { SealedSecret } from "@shoutory/core/crypto";
import { headerKey } from "@shoutory/core/crypto/header-key";
import { APICallError, generateText } from "ai";
import { guardedFetch, ownError, replyError, type Secrets } from "./ai-error.js";
import { listModelIds } from "./models.js";
import { takingResponseId } from "./response-id.js";

// The library prints its warnings to the console unless told not to.
globalThis.AI_SDK_LOG_WARNINGS = false;

export interface AiProviderOptions {
  readonly kind: AiProviderKind;
  readonly baseURL: string;
  readonly apiKey: SealedSecret;
  /** The only road out: the caller binds it to the host of this call. */
  readonly fetch: typeof fetch;
}

/** Always with the key, the address and the `fetch`: without them the libraries read the environment. */
function modelOf(options: AiProviderOptions, apiKey: string, modelId: string, road: typeof fetch) {
  const common = { baseURL: options.baseURL, apiKey, fetch: guardedFetch(road) };
  if (options.kind === "openai") return createOpenAI(common).chat(modelId);
  if (options.kind === "anthropic") return createAnthropic(common)(modelId);
  return createOpenAICompatible({ ...common, name: options.kind })(modelId);
}

function keyOf(options: AiProviderOptions): string {
  const key = options.apiKey.expose();
  if (!headerKey.safeParse(key).success) throw new AiError("rejected_key", undefined, "", true);
  return key;
}

/** Every thrown value becomes our own error: the library's holds the address, the request and the answer. */
function toAiError(error: unknown, signal: AbortSignal | undefined, secrets: Secrets): AiError {
  if (signal?.aborted) return new AiError("aborted", undefined, "");
  const own = ownError(error);
  if (own) return own;
  if (APICallError.isInstance(error)) return replyError(error.statusCode, error.responseBody ?? "", secrets);
  return new AiError("bad_answer", undefined, "");
}

/** The library asks before every call, with an empty list when every file is bytes. */
const refuseDownload = async (wanted: readonly unknown[]): Promise<never[]> => {
  if (wanted.length > 0) throw new AiError("refused_input", undefined, "", true);
  return [];
};

async function ask(options: AiProviderOptions, key: string, request: AiTextRequest): Promise<AiTextResult> {
  const files = (request.files ?? []).map((file) => ({ type: "file" as const, ...file }));
  let providerResponseId: string | null = null;
  const road = takingResponseId(options.fetch, (id) => {
    providerResponseId = id;
  });
  const result = await generateText({
    model: modelOf(options, key, request.model, road),
    instructions: request.instruction,
    messages: [{ role: "user", content: [{ type: "text", text: request.body }, ...files] }],
    maxOutputTokens: request.maxOutputTokens,
    // One reservation, one request.
    maxRetries: 0,
    telemetry: { isEnabled: false },
    experimental_download: refuseDownload,
    ...(request.signal ? { abortSignal: request.signal } : {}),
  });
  return {
    text: result.text,
    model: result.response.modelId,
    finishReason: result.finishReason,
    providerResponseId,
    usage: {
      inputTokens: reportedCount(result.usage.raw, "input", result.usage.inputTokens),
      outputTokens: reportedCount(result.usage.raw, "output", result.usage.outputTokens),
    },
  };
}

// The providers' own names for the two counts.
const COUNT_FIELDS = {
  input: ["prompt_tokens", "input_tokens"],
  output: ["completion_tokens", "output_tokens"],
} as const;

/** The libraries read a count the provider left out as 0, so only a count in the provider's own answer is taken. */
function reportedCount(
  raw: Readonly<Record<string, unknown>> | undefined,
  side: keyof typeof COUNT_FIELDS,
  total: number | undefined,
): number | null {
  const reported = COUNT_FIELDS[side].some((field) => typeof raw?.[field] === "number");
  return reported ? (total ?? null) : null;
}

export function createAiProvider(options: AiProviderOptions): AiProvider {
  return {
    async generateText(input) {
      const parsed = aiTextRequest.safeParse(input);
      if (!parsed.success) throw new AiError("refused_input", undefined, "", true);
      const key = keyOf(options);
      const request = parsed.data;
      try {
        return await ask(options, key, request);
      } catch (error) {
        throw toAiError(error, request.signal, { key, content: [request.body, request.instruction] });
      }
    },
    async listModels({ signal } = {}) {
      const key = keyOf(options);
      const { kind, baseURL } = options;
      try {
        return await listModelIds({ kind, baseURL, key, fetch: guardedFetch(options.fetch), signal });
      } catch (error) {
        throw toAiError(error, signal, { key, content: [] });
      }
    },
  };
}
