import type { EgressRequest, EgressResponse } from "@shoutory/provider-sdk/egress";
import { EgressError, type EgressErrorClass } from "@shoutory/provider-sdk/egress/errors";
import type { Logger } from "../../logging/logger.js";
import { requestFor, type TargetKind } from "./kinds.js";

// The helper every team-chat send goes through, and the one the signed webhooks of the API reuse: the request leaves
// with no redirect following, and whatever happens comes back as one of a few closed causes, never as text from the
// answer or the error, which could hold the address.
export type TargetFetch = (request: EgressRequest) => Promise<EgressResponse>;
export type TargetFetchFor = (kind: TargetKind) => TargetFetch;

type Cause =
  | "blocked_address"
  | "redirect_refused"
  | "timeout"
  | "size_exceeded"
  | "unreachable"
  | "upstream_error"
  | "upstream_rejected";

export type Sent =
  | { readonly result: "sent" }
  | { readonly result: "rate_limited"; readonly retryAfter: number }
  | { readonly result: "failed"; readonly cause: Cause; readonly retry: boolean };

const FAILURE: Readonly<Record<EgressErrorClass, { cause: Cause; retry: boolean }>> = {
  invalid_url: { cause: "blocked_address", retry: false },
  blocked_url: { cause: "blocked_address", retry: false },
  blocked_address: { cause: "blocked_address", retry: false },
  host_not_allowed: { cause: "blocked_address", retry: false },
  too_many_redirects: { cause: "redirect_refused", retry: false },
  redirect_refused: { cause: "redirect_refused", retry: false },
  size_exceeded: { cause: "size_exceeded", retry: false },
  timeout: { cause: "timeout", retry: true },
  connect_timeout: { cause: "timeout", retry: true },
  dns: { cause: "unreachable", retry: true },
  connect: { cause: "unreachable", retry: true },
  refused: { cause: "unreachable", retry: true },
  tls: { cause: "unreachable", retry: true },
  network: { cause: "unreachable", retry: true },
};

// A chat that says nothing readable is waited for a minute.
const UNREADABLE_WAIT_SECONDS = 60;

// The seconds of the header (a number, or an HTTP date counted from now) or, for Telegram, of `parameters.retry_after` in
// the body. The delivery definer caps the wait.
function waitOf(response: EgressResponse, now: number): number {
  const raw = response.headers["retry-after"];
  const header = (Array.isArray(raw) ? raw[0] : raw)?.trim() ?? "";
  if (/^\d+(\.\d+)?$/.test(header)) return Math.max(1, Math.ceil(Number(header)));
  const date = header === "" ? Number.NaN : Date.parse(header);
  if (!Number.isNaN(date)) return Math.max(1, Math.ceil((date - now) / 1000));
  try {
    const body = JSON.parse(new TextDecoder().decode(response.body)) as {
      parameters?: { retry_after?: unknown };
    };
    const seconds = body.parameters?.retry_after;
    if (typeof seconds === "number" && Number.isFinite(seconds) && seconds >= 0)
      return Math.max(1, Math.ceil(seconds));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  return UNREADABLE_WAIT_SECONDS;
}

function judge(response: EgressResponse, now: number): Sent {
  const { status } = response;
  if (status >= 200 && status < 300) return { result: "sent" };
  if (status >= 300 && status < 400) return { result: "failed", cause: "redirect_refused", retry: false };
  if (status === 429) return { result: "rate_limited", retryAfter: waitOf(response, now) };
  if (status >= 500) return { result: "failed", cause: "upstream_error", retry: true };
  return { result: "failed", cause: "upstream_rejected", retry: false };
}

export async function sendToTarget(
  fetcher: TargetFetch,
  kind: TargetKind,
  secret: string,
  text: string,
  options: { readonly logger: Logger; readonly now?: () => number },
): Promise<Sent> {
  const { logger, now = Date.now } = options;
  try {
    return judge(await fetcher(requestFor(kind, secret, text)), now());
  } catch (error) {
    if (error instanceof EgressError) return { result: "failed", ...FAILURE[error.class] };
    // Anything else is a defect, and its text may hold the address: only its class is kept.
    logger.error(
      { error: error instanceof Error ? error.name : "NonError" },
      "a team chat send failed unexpectedly",
    );
    throw new Error("a team chat send failed unexpectedly");
  }
}
