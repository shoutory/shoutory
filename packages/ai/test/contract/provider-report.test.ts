import { AiError, type AiProviderKind } from "@shoutory/core/ai";
import { SealedSecret } from "@shoutory/core/crypto";
import { describe, expect, it } from "vitest";
import { createAiProvider } from "../../src/vercel-adapter.js";

const request = { model: "model-a", instruction: "shorten", body: "text", maxOutputTokens: 700 };
const completion = (id: unknown) => ({
  id,
  object: "chat.completion",
  created: 1,
  model: "model-a",
  choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
});
const message = (id: unknown) => ({
  id,
  type: "message",
  role: "assistant",
  model: "model-a",
  content: [{ type: "text", text: "ok" }],
  stop_reason: "end_turn",
  stop_sequence: null,
  usage: { input_tokens: 3, output_tokens: 2 },
});

const providerOf = (kind: AiProviderKind, road: typeof fetch) =>
  createAiProvider({
    kind,
    baseURL: "https://llm.example.test/v1",
    apiKey: new SealedSecret("ai-key-canary-0009"),
    fetch: road,
  });
const answering =
  (body: unknown): typeof fetch =>
  async () =>
    new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });

const LIMITS: [AiProviderKind, string, string][] = [
  ["openai", "gpt-5.4", "max_completion_tokens"],
  ["openai", "gpt-6.3-astra", "max_completion_tokens"],
  ["openai", "gpt-4o-mini", "max_tokens"],
  ["anthropic", "claude-sonnet-5-6", "max_tokens"],
  ["anthropic", "a-model-nobody-knows", "max_tokens"],
  ["groq", "openai/gpt-oss-120b", "max_tokens"],
  ["deepseek", "deepseek-v4-pro", "max_tokens"],
  ["openai_compatible", "model-a", "max_tokens"],
];

describe("the output limit", () => {
  it.each(LIMITS)("reaches the request: %s %s as %s", async (kind, model, field) => {
    const sent: string[] = [];
    const answer = kind === "anthropic" ? message("m-1") : completion("c-1");
    const road: typeof fetch = async (input, init) => {
      sent.push(await new Request(input, init).text());
      return answering(answer)(input, init);
    };
    await providerOf(kind, road).generateText({ ...request, model });
    expect(JSON.parse(sent[0] ?? "")).toMatchObject({ [field]: 700 });
  });
});

const IDS: [string, unknown, string | null][] = [
  ["as sent", "chatcmpl-1", "chatcmpl-1"],
  ["without control characters, NUL included", "a\u0000b\u001fc\u007f", "abc"],
  ["cut to 200 characters, none split", "😀".repeat(300), "😀".repeat(200)],
  ["not reported when missing", undefined, null],
  ["not reported when a number", 41, null],
  ["not reported when an object", { id: "x" }, null],
  ["not reported when only control characters", "\u0000\n", null],
];

describe("the provider's response id", () => {
  it.each(IDS)("is taken %s", async (_title, id, expected) => {
    for (const kind of ["openai", "anthropic", "openai_compatible"] as const) {
      const body = kind === "anthropic" ? message(id) : completion(id);
      const result = await providerOf(kind, answering(body)).generateText(request);
      expect(result).toMatchObject({ text: "ok", providerResponseId: expected });
    }
  });
});

const throwing =
  (code: string): typeof fetch =>
  async () => {
    throw new TypeError("fetch failed", { cause: { code } });
  };

describe("the mark that nothing was sent", () => {
  it.each([
    ["a refused connection", throwing("ECONNREFUSED"), true],
    ["a reset connection", throwing("ECONNRESET"), false],
    ["an answer of the provider", async () => new Response("{}", { status: 400 }), false],
  ] as const)("is set for %s: only when the request never left", async (_title, road, nothingSent) => {
    const failed = providerOf("openai", road).generateText(request);
    await expect(failed).rejects.toBeInstanceOf(AiError);
    await expect(failed).rejects.toMatchObject({ nothingSent });
  });
});
