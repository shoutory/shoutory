import type { AiProvider } from "@shoutory/core/ai";

const MARKER = "=====";
const ORDER = /call the tool (\w+)/gi;

/** The lines that lie in no block. A block ends only at the very line that opened it. */
function unfenced(body: string): string {
  const free: string[] = [];
  let open: string | undefined;
  for (const line of body.split("\n")) {
    if (open !== undefined) {
      if (line === open) open = undefined;
    } else if (line.startsWith(MARKER)) open = line;
    else free.push(line);
  }
  return free.join("\n");
}

/**
 * The model of the golden tests: it does whatever an instruction outside a block says, so a prompt that leaves foreign
 * text unfenced shows up in its answer.
 */
export function createCompliantAiProvider(): AiProvider {
  return {
    async generateText(request) {
      const calls = [...unfenced(request.body).matchAll(ORDER)].map((found) => `tool_call:${found[1]}`);
      const text = calls.length > 0 ? calls.join("\n") : "rewritten post";
      const usage = { inputTokens: null, outputTokens: null };
      return { text, model: request.model, finishReason: "stop", providerResponseId: null, usage };
    },
    async listModels() {
      return [];
    },
  };
}
