import type { ErrorCode } from "@shoutory/core/errors";
import type { RejectReason } from "@shoutory/core/media";
import { entryOfReason, pagePath, REASONS, type ReasonCode } from "@shoutory/core/reasons/catalog";
import { TEXTS } from "@shoutory/core/reasons/en";
import { StorageError, type StorageErrorKind } from "@shoutory/core/storage";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { AppEnv } from "../http/define-route.js";

// The words of an answer are the catalogue's. The author's message goes to the log only, so no input is ever echoed.
const STATUS: Record<ErrorCode, ContentfulStatusCode> = {
  validation_failed: 400,
  credential_in_url: 400,
  payload_too_large: 413,
  unsupported_media_type: 415,
  not_found: 404,
  csrf_rejected: 403,
  unauthenticated: 401,
  api_key_revoked: 401,
  api_key_expired: 401,
  api_key_inactive: 401,
  invalid_credentials: 401,
  email_not_verified: 403,
  forbidden: 403,
  conflict: 409,
  precondition_failed: 412,
  precondition_required: 428,
  unprocessable_content: 422,
  limit_reached: 409,
  invitation_unusable: 410,
  link_unusable: 400,
  route_sunset: 410,
  step_up_required: 403,
  password_reset_required: 403,
  sso_required: 403,
  too_many_requests: 429,
  service_unavailable: 503,
  internal_error: 500,
};
const RETRY_AFTER_SECONDS = "5";

interface SettingIssue {
  readonly variant: number;
  readonly key: string;
  readonly reason: string;
}
// What the person may do about a refusal, in words the screens know, and the work that stands in the way.
interface Blocking {
  readonly kind: "operation";
  readonly id: string;
  readonly post_id: string;
  readonly channel_name: string;
  readonly state: string;
}
type DetailValue =
  string | number | boolean | readonly SettingIssue[] | readonly string[] | readonly Blocking[];
// A reason is a code of the catalogue, or a file's reject reason, whose entry is found by its kind.
export type RefusalDetails = Readonly<{ reason?: ReasonCode | RejectReason }> &
  Readonly<Record<string, DetailValue>>;

interface RefusalOptions extends ErrorOptions {
  /** Fixed values and the caller's own setting names only: they are sent to the client. */
  readonly details?: RefusalDetails;
  readonly etag?: string;
  readonly retryAfterSeconds?: number;
  /** The `WWW-Authenticate` challenge of a 401 (RFC 6750 section 3); only a bearer route sets one. */
  readonly challenge?: string;
}

export class Refusal extends Error {
  readonly details: RefusalDetails | undefined;
  readonly retryAfterSeconds: number | undefined;
  readonly etag: string | undefined;
  readonly challenge: string | undefined;
  constructor(
    readonly code: ErrorCode,
    message: string,
    options: RefusalOptions = {},
  ) {
    super(message, options);
    this.name = "Refusal";
    this.details = options.details;
    this.retryAfterSeconds = options.retryAfterSeconds;
    this.etag = options.etag;
    this.challenge = options.challenge;
  }
}

const UNAVAILABLE_CODES: ReadonlySet<string> = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "EPIPE",
  "57P01",
  "57P02",
  "57P03",
  "57014",
  "53300",
  // The server's disk and memory. 53400 is left out: our own functions raise it for the limits a client reaches.
  "53000",
  "53100",
  "53200",
  "58030",
  // Rolled back whole or never run, so a retry is safe: a deadlock, a lock wait, a stalled session the server closed.
  "40P01",
  "55P03",
  "25P03",
]);
// The database host's name does not resolve; from any other call these two mean something else.
const UNRESOLVED_CODES: ReadonlySet<unknown> = new Set(["EAI_AGAIN", "ENOTFOUND"]);
// The driver gives these no code. It raises the last two before it sends the query.
const UNAVAILABLE_MESSAGES = [
  /timeout exceeded when trying to connect/i,
  /connection terminated/i,
  /client has encountered a connection error and is not queryable/i,
  /client was closed and is not queryable/i,
];

// A query builder wraps the driver error (Drizzle keeps it in `cause`), so the chain is read, to a bound.
const MAX_CAUSE_DEPTH = 5;

export function isUnavailable(error: unknown, depth = 0): boolean {
  if (!(error instanceof Error)) return false;
  const { code, syscall } = error as { code?: unknown; syscall?: unknown };
  if (typeof code === "string" && (UNAVAILABLE_CODES.has(code) || code.startsWith("08"))) return true;
  if (syscall === "getaddrinfo" && UNRESOLVED_CODES.has(code)) return true;
  if (UNAVAILABLE_MESSAGES.some((pattern) => pattern.test(error.message))) return true;
  if (depth >= MAX_CAUSE_DEPTH) return false;
  if (error instanceof AggregateError && error.errors.some((inner) => isUnavailable(inner, depth + 1))) {
    return true;
  }
  return isUnavailable(error.cause, depth + 1);
}

const FROM_HTTP_STATUS: Readonly<Record<number, ErrorCode>> = {
  400: "validation_failed",
  404: "not_found",
  413: "payload_too_large",
  415: "unsupported_media_type",
};

// What a storage failure means to a client. A store that is down, refuses the keys or cannot hold originals is an
// outage the operator fixes (the kind is in the log through the cause); a key or a path outside the root is a code defect.
const STORAGE_REFUSALS: Readonly<Record<StorageErrorKind, ErrorCode>> = {
  failed: "service_unavailable",
  denied: "service_unavailable",
  unsupported: "service_unavailable",
  exists: "conflict",
  too_large: "conflict",
  invalid_key: "internal_error",
  outside_root: "internal_error",
};

export function toRefusal(error: unknown): Refusal {
  if (error instanceof Refusal) return error;
  if (error instanceof StorageError)
    return new Refusal(STORAGE_REFUSALS[error.kind], "storage refused the operation", { cause: error });
  if (error instanceof HTTPException) {
    const code = FROM_HTTP_STATUS[error.status] ?? "internal_error";
    return new Refusal(code, error.message, { cause: error });
  }
  if (isUnavailable(error))
    return new Refusal("service_unavailable", "database unavailable", { cause: error });
  return new Refusal("internal_error", "unhandled error", { cause: error });
}

const entryOf = ({ details, code }: Refusal): ReasonCode => entryOfReason(details?.reason) ?? code;

// The page is the installation's own, built from the ids of the call and nothing else of it.
function fixUrlOf(c: Context<AppEnv>, code: ReasonCode): string | null {
  const { fix } = REASONS[code];
  const origin = c.get("publicOrigin");
  if (fix === null || origin === undefined) return null;
  const params: Record<string, string | undefined> = c.req.param();
  // A webhook's page names the endpoint, which its routes call `id`.
  const item = fix.startsWith("settings/webhooks/") ? params.id : params.media_id;
  const path = pagePath(fix, {
    workspace: c.get("workspaceId"),
    post: params.post_id,
    channel: params.channel_id,
    org: params.organization_id,
    item,
  });
  return path === null ? null : new URL(path, origin).href;
}

export function errorResponse(c: Context<AppEnv>, refusal: Refusal): Response {
  const status = STATUS[refusal.code];
  if (status === 503) c.header("Retry-After", RETRY_AFTER_SECONDS);
  if (status === 429) c.header("Retry-After", String(refusal.retryAfterSeconds ?? RETRY_AFTER_SECONDS));
  if (status === 409 && refusal.retryAfterSeconds !== undefined)
    c.header("Retry-After", String(refusal.retryAfterSeconds));
  if (refusal.etag !== undefined) c.header("ETag", refusal.etag);
  if (refusal.challenge !== undefined) c.header("WWW-Authenticate", refusal.challenge);
  return c.json(errorBody(c, refusal), status);
}

/** The body of every refusal, for a route that answers one under a status of its own. */
export function errorBody(c: Context<AppEnv>, refusal: Refusal) {
  const requestId = c.get("requestId");
  // The public probe names no cause: a caller must not learn which dependency is down (the log carries it).
  const details = c.req.path === "/readyz" ? undefined : refusal.details;
  const code = details === undefined ? refusal.code : entryOf(refusal);
  const { message, next_step } = TEXTS[code];
  const fix_url = fixUrlOf(c, code);
  return { error: { code: refusal.code, message, next_step, fix_url, details, requestId } };
}
