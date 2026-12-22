import { EgressError, type EgressErrorClass } from "@shoutory/provider-sdk/egress/errors";
import type { WebhookEgress } from "./address.js";

type AttemptClass =
  | "delivered"
  | "redirect"
  | "client_error"
  | "server_error"
  | "timeout"
  | "tls"
  | "dns"
  | "refused"
  | "blocked"
  | "too_large"
  | "unreachable";

export interface Attempt {
  readonly class: AttemptClass;
  readonly status?: number;
  /** For a redirect: the host the receiver pointed to. The redirect is never followed. */
  readonly locationHost?: string;
  /** At most 2 KiB of the answer with credentials removed; empty when nothing was read. */
  readonly excerpt: string;
}

const TOTAL_TIMEOUT_MS = 10_000;
const MAX_ANSWER_BYTES = 64 * 1024;
const EXCERPT_BYTES = 2 * 1024;

const OF_EGRESS: Readonly<Record<EgressErrorClass, AttemptClass>> = {
  invalid_url: "blocked",
  blocked_url: "blocked",
  blocked_address: "blocked",
  host_not_allowed: "blocked",
  too_many_redirects: "redirect",
  redirect_refused: "redirect",
  dns: "dns",
  refused: "refused",
  tls: "tls",
  connect_timeout: "timeout",
  timeout: "timeout",
  size_exceeded: "too_large",
  connect: "unreachable",
  network: "unreachable",
};

const CREDENTIAL_PATTERNS: readonly RegExp[] = [
  /bearer\s+\S+/gi,
  /(authorization|token|secret|password|passwd|api[_-]?key|signature)["']?\s*[:=]\s*\S+/gi,
];

// Bytes that are no text become the replacement character; a character the cut would split is left out.
const decodedUpTo = (bytes: Uint8Array): string =>
  new TextDecoder().decode(bytes.subarray(0, EXCERPT_BYTES), { stream: bytes.length > EXCERPT_BYTES });

// The excerpt is stored as text of at most 2 KiB: the database refuses a NUL, and a replacement character is longer
// than the byte it stands for.
function excerptOf(body: Uint8Array): string {
  const text = decodedUpTo(body).replaceAll("\u0000", "");
  const clean = CREDENTIAL_PATTERNS.reduce((shown, pattern) => shown.replace(pattern, "[removed]"), text);
  return decodedUpTo(Buffer.from(clean));
}

function classOfStatus(status: number): AttemptClass {
  if (status >= 200 && status < 300) return "delivered";
  if (status >= 300 && status < 400) return "redirect";
  if (status >= 400 && status < 500) return "client_error";
  return status >= 500 ? "server_error" : "unreachable";
}

// Receivers answer with codes of their own such as 999, which are no HTTP status.
const statusOf = (status: number | undefined): { status?: number } =>
  status === undefined || status < 100 || status > 599 ? {} : { status };

/**
 * One signed request and its outcome: no redirect is followed, the answer is read up to 64 KiB, and whatever happens
 * comes back as a class, never as the text of an error (which could hold the address).
 */
export async function sendWebhook(
  viaEgress: WebhookEgress["fetch"],
  request: {
    readonly url: string;
    readonly body: string;
    readonly headers: Readonly<Record<string, string>>;
  },
): Promise<Attempt> {
  try {
    const answer = await viaEgress({
      url: request.url,
      method: "POST",
      headers: request.headers,
      body: request.body,
      followRedirects: false,
      timeoutMs: TOTAL_TIMEOUT_MS,
      maxBytes: MAX_ANSWER_BYTES,
    });
    return {
      class: classOfStatus(answer.status),
      ...statusOf(answer.status),
      excerpt: excerptOf(answer.body),
    };
  } catch (error) {
    if (!(error instanceof EgressError)) throw error;
    // The status says what the receiver did with the event, even when its answer is longer than what is read.
    const answered = error.class === "size_exceeded" ? error.status : undefined;
    return {
      class: answered === undefined ? OF_EGRESS[error.class] : classOfStatus(answered),
      ...statusOf(error.status),
      ...(error.locationHost === undefined ? {} : { locationHost: error.locationHost }),
      excerpt: "",
    };
  }
}
