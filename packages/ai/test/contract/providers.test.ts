import { AI_PROVIDER_KINDS, type AiProviderKind } from "@shoutory/core/ai";
import { SealedSecret } from "@shoutory/core/crypto";
import { AI_SIMULATED_TEXT, type AiSimulator, startAiSimulator } from "@shoutory/testkit/simulator/ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAiProvider } from "../../src/vercel-adapter.js";

const KEY = "ai-key-canary-0002";
const ENV_KEY = "env-key-canary-0002";
const ENV_URL = "https://env-canary.example.test";
const BASE_URLS: Readonly<Record<AiProviderKind, string>> = {
  openai: "https://api.openai.com/v1",
  anthropic: "https://api.anthropic.com/v1",
  groq: "https://api.groq.com/openai/v1",
  deepseek: "https://api.deepseek.com",
  openai_compatible: "https://llm.example.test/v1",
};
const VENDOR_VARIABLES = ["OPENAI", "ANTHROPIC", "GROQ", "DEEPSEEK", "AI_GATEWAY"];

const realFetch = globalThis.fetch;
let simulator: AiSimulator | undefined;
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await simulator?.close();
  simulator = undefined;
});

const simulatedFetch: typeof fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  return realFetch(`${simulator?.url}${url.pathname}${url.search}`, init);
};
const providerOf = (kind: AiProviderKind) =>
  createAiProvider({ kind, baseURL: BASE_URLS[kind], apiKey: new SealedSecret(KEY), fetch: simulatedFetch });

describe("one reservation, one request", () => {
  const cases = AI_PROVIDER_KINDS.flatMap((kind) => [429, 500].map((status) => [kind, status] as const));
  it.each(cases)("one call is one request on 429 and 5xx: %s %i", async (kind, status) => {
    simulator = await startAiSimulator();
    simulator.failNext(status);
    await expect(
      providerOf(kind).generateText({ model: "model-a", instruction: "shorten", body: "text" }),
    ).rejects.toMatchObject({ status });
    expect(simulator.requests).toHaveLength(1);
  });
});

describe("the road out of every provider package", () => {
  it.each(AI_PROVIDER_KINDS)(
    "every provider package calls only the injected fetch, with global fetch throwing and env key and base URL canaries set: %s",
    async (kind) => {
      for (const vendor of VENDOR_VARIABLES) {
        vi.stubEnv(`${vendor}_API_KEY`, ENV_KEY);
        vi.stubEnv(`${vendor}_BASE_URL`, ENV_URL);
      }
      const global = vi.fn<typeof fetch>(async () => {
        throw new Error("global fetch was called");
      });
      vi.stubGlobal("fetch", global);
      const asked: URL[] = [];
      const injected: typeof fetch = async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : input);
        asked.push(url);
        simulator ??= await startAiSimulator();
        return realFetch(`${simulator.url}${url.pathname}${url.search}`, init);
      };
      const base = BASE_URLS[kind];
      const provider = createAiProvider({
        kind,
        baseURL: base,
        apiKey: new SealedSecret(KEY),
        fetch: injected,
      });

      const answer = await provider.generateText({ model: "model-a", instruction: "shorten", body: "text" });
      const models = await provider.listModels();

      expect(answer.text).toBe(AI_SIMULATED_TEXT);
      expect(models.length).toBeGreaterThan(0);
      expect(global).not.toHaveBeenCalled();
      expect(asked.map((url) => url.origin)).toEqual([new URL(base).origin, new URL(base).origin]);
      const sent = JSON.stringify(simulator?.requests.map((one) => one.headers));
      expect(sent).toContain(KEY);
      expect(sent).not.toContain(ENV_KEY);
    },
  );
});
