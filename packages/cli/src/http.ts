// The only file of this package that reaches the network.
import { randomUUIDv7 } from "node:crypto";
import { z } from "zod";
import { CliError, EXIT, exitForStatus } from "./errors.js";

export const REQUEST_TIMEOUT_MS = 30_000;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1"]);

export interface Api {
  readonly server: URL;
  readonly transport: typeof fetch;
  readonly token?: string;
}

export interface ApiRequest {
  readonly method: string;
  readonly path: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string | URLSearchParams | Uint8Array<ArrayBuffer>;
}

export const systemTransport: typeof fetch = (input, init) => fetch(input, init);

// The certificate codes are Node's: each refuses the server during the handshake, before the request.
const NEVER_SENT = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "UND_ERR_CONNECT_TIMEOUT",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_CRL",
  "UNABLE_TO_DECRYPT_CERT_SIGNATURE",
  "UNABLE_TO_DECRYPT_CRL_SIGNATURE",
  "UNABLE_TO_DECODE_ISSUER_PUBLIC_KEY",
  "CERT_SIGNATURE_FAILURE",
  "CRL_SIGNATURE_FAILURE",
  "CERT_NOT_YET_VALID",
  "CERT_HAS_EXPIRED",
  "CRL_NOT_YET_VALID",
  "CRL_HAS_EXPIRED",
  "ERROR_IN_CERT_NOT_BEFORE_FIELD",
  "ERROR_IN_CERT_NOT_AFTER_FIELD",
  "ERROR_IN_CRL_LAST_UPDATE_FIELD",
  "ERROR_IN_CRL_NEXT_UPDATE_FIELD",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "CERT_CHAIN_TOO_LONG",
  "CERT_REVOKED",
  "INVALID_CA",
  "PATH_LENGTH_EXCEEDED",
  "INVALID_PURPOSE",
  "CERT_UNTRUSTED",
  "CERT_REJECTED",
  "HOSTNAME_MISMATCH",
]);
// These two can also break a connection that already carried the request.
const NEVER_CONNECTED = new Set(["ENETUNREACH", "EHOSTUNREACH"]);

/** Whether a request failed before any of it left this computer, so the server cannot have used it. */
export function neverSent(error: unknown): boolean {
  const cause = (error as { cause?: { code?: string; syscall?: string } }).cause;
  const code = cause?.code ?? "";
  return NEVER_SENT.has(code) || (cause?.syscall === "connect" && NEVER_CONNECTED.has(code));
}

export function parseServerUrl(text: string): URL {
  const url = URL.parse(text);
  const secure = url?.protocol === "https:" || (url?.protocol === "http:" && LOCAL_HOSTS.has(url.hostname));
  if (!url || !secure || url.href !== `${url.origin}/`) {
    throw new CliError(
      EXIT.usage,
      "give the server as https://host with no path (http only for localhost or 127.0.0.1)",
    );
  }
  return url;
}

async function bounded(response: Response): Promise<Response> {
  if (response.body === null) return response;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > MAX_RESPONSE_BYTES) throw new CliError(EXIT.other, "the server's answer is too large");
    chunks.push(chunk);
  }
  return new Response(Buffer.concat(chunks), { status: response.status, headers: response.headers });
}

/** Sends to the server's own origin only, follows no redirect and reads a bounded answer in bounded time. */
export async function send(api: Api, request: ApiRequest): Promise<Response> {
  const url = new URL(request.path, api.server);
  if (url.origin !== api.server.origin) {
    throw new CliError(EXIT.other, "the request would leave the server's origin");
  }
  const headers = new Headers(request.headers);
  if (api.token !== undefined) headers.set("authorization", `Bearer ${api.token}`);
  const response = await api.transport(url, {
    method: request.method,
    headers,
    redirect: "error",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    ...(request.body === undefined ? {} : { body: request.body }),
  });
  return bounded(response);
}

// The message is the same for every refusal of a code; what was wrong is in `details.reason`.
const why = z.object({ reason: z.string().max(100).optional() });
const problem = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    requestId: z.string().optional(),
    details: why.optional().catch(undefined),
  }),
});

// What a person can do about the reasons they meet most.
const NEXT_STEPS: Readonly<Record<string, string>> = {
  agent_policy_required: "An Owner or Admin gives this sign-in a policy under workspace Settings > Agents.",
  agent_kind_not_allowed: "An Owner or Admin allows this kind of action under workspace Settings > Agents.",
  channel_not_connected: "Connect the channel again with shoutory-cli channels connect.",
  in_the_past: "Give a later time with --at.",
  not_partial: "Only a thread that stopped part way can be resumed; see shoutory-cli posts status.",
  post_in_flight: "It is being sent now; look again later with shoutory-cli posts status.",
  media_unavailable: "Upload the file again with shoutory-cli media upload and use the new id.",
  storage_full: "Delete files from the media library, or ask an Admin for more room.",
  too_large: "Use a smaller file.",
};

/** A refusal in the server's own terms, for the command that has more to say about it. */
export class ApiError extends CliError {
  constructor(
    exit: CliError["exit"],
    message: string,
    details: readonly string[],
    readonly code: string,
    readonly reason: string | undefined,
  ) {
    super(exit, message, details);
  }
}

const unreadable = () => new CliError(EXIT.other, "the server's answer was not understood");

/** A server may repeat what was sent to it; secrets are taken out of its words. */
function hidden(text: string, secrets: readonly string[]): string {
  const known = secrets.filter((secret) => secret !== "");
  const clean = known.reduce((rest, secret) => rest.replaceAll(secret, "[hidden]"), text);
  return clean.replace(/shy_[A-Za-z0-9_-]+/g, "[hidden]");
}

export async function jsonOf(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

// The sign-in routes refuse in the words of RFC 6749 5.2 instead.
const signInProblem = z.object({
  error: z.string().max(100),
  error_description: z.string().max(300).optional().catch(undefined),
});

const SIGN_IN_STEPS: Readonly<Record<string, string>> = {
  invalid_client: "this server does not take command line sign-ins",
};

function signInLines(body: unknown): readonly string[] {
  const told = signInProblem.safeParse(body);
  if (!told.success) return [];
  const { error, error_description: description } = told.data;
  const next = Object.hasOwn(SIGN_IN_STEPS, error) ? SIGN_IN_STEPS[error] : undefined;
  return [`error: ${error}`, description, next].filter((line) => line !== undefined);
}

/** The failure to print for an answer that refused, with the secrets that were sent to it taken out. */
export function failureOf(status: number, body: unknown, secrets: readonly string[]): CliError {
  const told = problem.safeParse(body);
  if (!told.success) {
    const lines = signInLines(body).map((line) => hidden(line, secrets));
    return new CliError(exitForStatus(status), `the server answered ${status}`, lines);
  }
  const { code, message, requestId, details } = told.data.error;
  const reason = details?.reason;
  const known = reason !== undefined && Object.hasOwn(NEXT_STEPS, reason) ? NEXT_STEPS[reason] : undefined;
  // A revoked app or key is answered like any other stranger, so the answer itself says nothing to do.
  const next = status === 401 ? "Sign in again with shoutory-cli login." : known;
  const lines = [
    `code: ${code}`,
    ...(reason === undefined ? [] : [`reason: ${reason}`]),
    ...(requestId === undefined ? [] : [`request id: ${requestId}`]),
    ...(next === undefined ? [] : [next]),
  ];
  return new ApiError(
    exitForStatus(status),
    hidden(message, secrets),
    lines.map((line) => hidden(line, secrets)),
    code,
    reason,
  );
}

/** The body of a successful answer; anything else becomes the failure to print. */
export async function answerOf<T>(
  response: Response,
  schema: z.ZodType<T>,
  secrets: readonly string[] = [],
): Promise<T> {
  const body = await jsonOf(response);
  if (!response.ok) throw failureOf(response.status, body, secrets);
  const read = schema.safeParse(body);
  if (!read.success) throw unreadable();
  return read.data;
}

/** Where the person looks for what a write of a post, or of a file, did. */
export const IN_POSTS = "with shoutory-cli posts list";
export const IN_MEDIA = "in the media library";

const TRIES = 3;
const LONGEST_WAIT_SECONDS = 60;

type Outcome = { readonly response: Response } | { readonly failure: Error };

async function attempt(api: Api, request: ApiRequest): Promise<Outcome> {
  try {
    return { response: await send(api, request) };
  } catch (error) {
    if (error instanceof TypeError) return { failure: error };
    if (error instanceof Error && error.name === "TimeoutError") return { failure: error };
    throw error;
  }
}

/** How long to wait before the same write may be sent again, or nothing when it may not. */
function waitFor(outcome: Outcome, tried: number): number | undefined {
  if ("failure" in outcome) return tried * 1000;
  const { status, headers } = outcome.response;
  if (status !== 409 && status !== 429) return undefined;
  const seconds = Number(headers.get("retry-after") ?? Number.NaN);
  return seconds >= 0 && seconds <= LONGEST_WAIT_SECONDS ? seconds * 1000 : undefined;
}

export interface Write {
  readonly sleep: (milliseconds: number) => Promise<void>;
  /** Where the person looks for what a write did, as in "look with shoutory-cli posts list". */
  readonly look: string;
}

/** The failure of a write the server may have carried out: repeating the command could do it twice. */
async function unknownOutcome(api: Api, outcome: Outcome, look: string): Promise<CliError> {
  const line = `It may have gone through: look ${look} before trying again.`;
  if ("failure" in outcome) {
    const timedOut = outcome.failure.name === "TimeoutError";
    const said = timedOut ? "the server did not answer in time" : "the server could not be reached";
    return new CliError(EXIT.other, said, [line]);
  }
  const secrets = api.token === undefined ? [] : [api.token];
  const told: unknown = await answerOf(outcome.response, z.never(), secrets).catch((error: unknown) => error);
  if (!(told instanceof CliError)) throw told;
  return new CliError(told.exit, told.message, [...told.details, line]);
}

/** A write with its own idempotency key, sent again under that key only when that cannot repeat it. */
export async function sendWrite(api: Api, request: ApiRequest, { sleep, look }: Write): Promise<Response> {
  const keyed = { ...request, headers: { ...request.headers, "idempotency-key": randomUUIDv7() } };
  // Whether a try that got no answer may have reached the server.
  let lost = false;
  for (let tried = 1; ; tried += 1) {
    const outcome = await attempt(api, keyed);
    const failed = "failure" in outcome;
    lost ||= failed && !neverSent(outcome.failure);
    const wait = tried < TRIES ? waitFor(outcome, tried) : undefined;
    if (wait !== undefined) {
      await sleep(wait);
      continue;
    }
    if (failed ? lost : outcome.response.status >= 500) throw await unknownOutcome(api, outcome, look);
    if (failed) throw outcome.failure;
    return outcome.response;
  }
}
