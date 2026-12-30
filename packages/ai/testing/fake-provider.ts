import { AiError, type AiProvider, type AiTextRequest } from "@shoutory/core/ai";

export interface FakeAiProvider extends AiProvider {
  readonly requests: readonly AiTextRequest[];
}

/** A provider that answers from a script, for tests of the code that uses one. */
export function createFakeAiProvider(
  script: readonly (string | AiError)[],
  models: readonly string[] = [],
): FakeAiProvider {
  const requests: AiTextRequest[] = [];
  return {
    requests,
    async generateText(request) {
      const answer = script[requests.push(request) - 1];
      if (answer === undefined) throw new Error("no scripted answer");
      if (answer instanceof AiError) throw answer;
      const usage = { inputTokens: null, outputTokens: null };
      return { text: answer, model: request.model, finishReason: "stop", providerResponseId: null, usage };
    },
    async listModels() {
      return models;
    },
  };
}
