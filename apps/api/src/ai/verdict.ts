import { AiError, type AiErrorClass, type AiProvider } from "@shoutory/core/ai";

/** What a key test says, and all it says: never the provider's answer. */
export type KeyVerdict =
  "ok" | "rejected_key" | "unreachable" | "blocked_address" | "redirect" | "rate_limited" | "bad_answer";

const VERDICTS: Readonly<Record<AiErrorClass, KeyVerdict>> = {
  aborted: "unreachable",
  timed_out: "unreachable",
  unreachable: "unreachable",
  answer_too_large: "bad_answer",
  bad_answer: "bad_answer",
  refused_input: "bad_answer",
  blocked_address: "blocked_address",
  redirect: "redirect",
  rejected_key: "rejected_key",
  rate_limited: "rate_limited",
};

/** The verdict of a failure the provider's client reports; anything else is thrown on. */
export function verdictOf(error: unknown): KeyVerdict {
  if (error instanceof AiError) return VERDICTS[error.errorClass];
  throw error;
}

/** Lists the models, never an inference, so a test costs the key's owner nothing. */
export async function keyVerdict(client: AiProvider): Promise<KeyVerdict> {
  try {
    await client.listModels();
    return "ok";
  } catch (error) {
    return verdictOf(error);
  }
}
