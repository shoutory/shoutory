import type { Effect } from "../result.js";

export type EgressErrorClass =
  | "invalid_url"
  | "blocked_url"
  | "blocked_address"
  | "host_not_allowed"
  | "too_many_redirects"
  | "redirect_refused"
  | "dns"
  | "connect_timeout"
  | "connect"
  | "refused"
  | "tls"
  | "timeout"
  | "size_exceeded"
  | "network";

// It never carries the original error: undici errors can hold the full URL with query tokens and the request headers.
export class EgressError extends Error {
  readonly class: EgressErrorClass;
  readonly host: string;
  readonly status: number | undefined;
  /** For a refused redirect: the host the `Location` header named. */
  readonly locationHost: string | undefined;
  readonly effect: Effect;

  constructor(init: {
    class: EgressErrorClass;
    host: string;
    status?: number;
    locationHost?: string;
    effect?: Effect;
  }) {
    super(`egress ${init.class} for ${init.host}`);
    this.name = "EgressError";
    this.class = init.class;
    this.host = init.host;
    this.status = init.status;
    this.locationHost = init.locationHost;
    this.effect = init.effect ?? "none";
  }
}

const BEFORE_SENDING: Readonly<Record<string, EgressErrorClass>> = {
  UND_ERR_CONNECT_TIMEOUT: "connect_timeout",
  ECONNREFUSED: "refused",
  EHOSTUNREACH: "connect",
  ENETUNREACH: "connect",
  ENOTFOUND: "dns",
  EAI_AGAIN: "dns",
  ENODATA: "dns",
  ETIMEOUT: "dns",
  ESERVFAIL: "dns",
};
const AFTER_SENDING: Readonly<Record<string, EgressErrorClass>> = {
  UND_ERR_HEADERS_TIMEOUT: "timeout",
  UND_ERR_BODY_TIMEOUT: "timeout",
  UND_ERR_RES_EXCEEDED_MAX_SIZE: "size_exceeded",
};

// The failures that can only happen during the handshake, so nothing was sent: the certificate checks (OpenSSL names
// them without a prefix) and the handshake's own timeout.
const HANDSHAKE_CODES: ReadonlySet<string> = new Set([
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "ERR_TLS_HANDSHAKE_TIMEOUT",
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "CERT_REVOKED",
  "CERT_UNTRUSTED",
  "CERT_REJECTED",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "HOSTNAME_MISMATCH",
]);
// Any other TLS failure can also end a read after the request went out, so it never says that nothing was sent.
const isLateTlsCode = (code: string): boolean => code.startsWith("ERR_TLS_") || code.startsWith("ERR_SSL_");

// The classes where the operator policy or the request's host binding refused the call before anything was sent.
const POLICY_REFUSALS: ReadonlySet<EgressErrorClass> = new Set([
  "invalid_url",
  "blocked_url",
  "blocked_address",
  "host_not_allowed",
  "too_many_redirects",
  "redirect_refused",
]);

/** Whether an error an adapter's `fetch` threw is the egress policy refusing the address (see `fetchOf`). */
export function isPolicyRefusal(error: unknown): boolean {
  const cause =
    error instanceof Error
      ? (error.cause as { code?: string; egress?: EgressErrorClass } | undefined)
      : undefined;
  // A reset carries the class too, and a redirect refused after sending is not "nothing was sent".
  return cause?.code === "ECONNREFUSED" && cause.egress !== undefined && POLICY_REFUSALS.has(cause.egress);
}

// Linux also reports these on a connection that is already open, so they say "nothing was sent" only when the connect
// itself failed: the system call named `connect`, or the `AggregateError` of the attempts to every address.
// https://nodejs.org/api/net.html#socketconnectoptions-connectlistener
const CONNECT_ONLY: ReadonlySet<string> = new Set(["ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH"]);
const failedToConnect = (error: Error): boolean =>
  error instanceof AggregateError || (error as { syscall?: unknown }).syscall === "connect";

/** The error on the cause chain that carries a code; the text of an error is never read. */
function codedOf(error: unknown): (Error & { code: string }) | undefined {
  for (let current = error, depth = 0; current instanceof Error && depth < 4; depth += 1) {
    if (typeof (current as { code?: unknown }).code === "string") return current as Error & { code: string };
    current = current.cause;
  }
  return undefined;
}

function beforeSending(coded: Error & { code: string }, host: string): EgressError | undefined {
  const cls = BEFORE_SENDING[coded.code];
  if (cls === undefined) return undefined;
  const open = CONNECT_ONLY.has(coded.code) && !failedToConnect(coded);
  return new EgressError({ class: cls, host, effect: open ? "possible" : "none" });
}

export function wrapNetworkError(error: unknown, host: string): EgressError {
  for (let current = error, depth = 0; current instanceof Error && depth < 4; depth += 1) {
    if (current instanceof EgressError) return current;
    current = current.cause;
  }
  const coded = codedOf(error);
  const code = coded?.code;
  if (code !== undefined && HANDSHAKE_CODES.has(code))
    return new EgressError({ class: "tls", host, effect: "none" });
  if (code !== undefined && isLateTlsCode(code))
    return new EgressError({ class: "tls", host, effect: "possible" });
  const refused = coded && beforeSending(coded, host);
  if (refused) return refused;
  const after = code === undefined ? undefined : AFTER_SENDING[code];
  const timedOut = error instanceof Error && error.name === "TimeoutError";
  const cls = after ?? (timedOut ? "timeout" : "network");
  return new EgressError({ class: cls, host, effect: "possible" });
}
