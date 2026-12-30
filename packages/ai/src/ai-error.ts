import { AiError, type AiErrorClass } from "@shoutory/core/ai";

const MAX_BODY_BYTES = 4096;
const CAUSE_DEPTH = 6;

/** What the egress `fetch` puts on the cause of the error it throws. */
const EGRESS_CLASSES: Readonly<Record<string, AiErrorClass>> = {
  timeout: "timed_out",
  size_exceeded: "answer_too_large",
  invalid_url: "blocked_address",
  blocked_url: "blocked_address",
  blocked_address: "blocked_address",
  host_not_allowed: "blocked_address",
  redirect_refused: "redirect",
  too_many_redirects: "redirect",
};

function classOfStatus(status: number): AiErrorClass {
  if (status === 401 || status === 403) return "rejected_key";
  if (status === 429) return "rate_limited";
  if (status >= 300 && status < 400) return "redirect";
  return status >= 500 ? "unreachable" : "bad_answer";
}

function classOfThrown(error: unknown): AiErrorClass {
  if (!(error instanceof Error)) return "unreachable";
  if (error.name === "TimeoutError") return "timed_out";
  const egress = (error.cause as { egress?: unknown } | undefined)?.egress;
  return (typeof egress === "string" ? EGRESS_CLASSES[egress] : undefined) ?? "unreachable";
}

// The egress `fetch` puts this code on a failure that left nothing behind it: a refused connection or address. A
// redirect carries it too, but it answers a request that did leave, so the provider may bill it.
const neverSent = (error: unknown): boolean =>
  (error as { cause?: { code?: unknown } } | null)?.cause?.code === "ECONNREFUSED" &&
  classOfThrown(error) !== "redirect";

/** The road out, with every failure of it turned into our own error: the original can quote a header. */
export function guardedFetch(road: typeof fetch): typeof fetch {
  return async (input, init) => {
    try {
      return await road(input, init);
    } catch (error) {
      throw new AiError(classOfThrown(error), undefined, "", neverSent(error));
    }
  };
}

const escaped = (value: string) => JSON.stringify(value).slice(1, -1);

// A provider may quote the request back, once or twice escaped, and the key in other spellings.
function spellingsOf(secrets: Secrets): string[] {
  const key = Buffer.from(secrets.key);
  return [
    secrets.key,
    encodeURIComponent(secrets.key),
    key.toString("base64"),
    key.toString("hex"),
    ...[secrets.key, ...secrets.content].flatMap((one) => [one, escaped(one), escaped(escaped(one))]),
  ].filter((one) => one !== "");
}

function capped(text: string): string {
  const bytes = Buffer.from(text);
  if (bytes.length <= MAX_BODY_BYTES) return text;
  // `stream` leaves out a character the cut would split, so the result never grows past the cap.
  return new TextDecoder().decode(bytes.subarray(0, MAX_BODY_BYTES), { stream: true });
}

export interface Secrets {
  readonly key: string;
  /** The request's own text, which no error keeps. */
  readonly content: readonly string[];
}

/** The error for an answer the provider gave: its status, and its text with the secrets removed. */
export function replyError(status: number | undefined, body: string, secrets: Secrets): AiError {
  const clean = spellingsOf(secrets).reduce((text, secret) => text.replaceAll(secret, "[removed]"), body);
  return new AiError(status === undefined ? "unreachable" : classOfStatus(status), status, capped(clean));
}

/** Our own error where it sits among the causes of a library's error. */
export function ownError(error: unknown): AiError | undefined {
  for (let current = error, depth = 0; current instanceof Error && depth < CAUSE_DEPTH; depth += 1) {
    if (current instanceof AiError) return current;
    current = current.cause;
  }
  return undefined;
}
