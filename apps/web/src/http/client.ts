import { type ErrorCode, errorCodeSchema } from "@shoutory/core/errors";
import { type ZodType, z } from "zod";

export type FailureState = "session_expired" | "maintenance" | "forbidden" | "not_found" | "error";

// The browser is sent only to an https address from the server's answer, never one from a query, prop or storage.
export function httpsAddress(value: string): string | null {
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.href : null;
  } catch (error) {
    if (error instanceof TypeError || error instanceof DOMException) return null;
    throw error;
  }
}

export class ApiError extends Error {
  readonly state: FailureState;
  readonly code: ErrorCode | "network" | "invalid_response";
  readonly status: number;
  readonly requestId: string | undefined;
  readonly details: Readonly<Record<string, string>> | undefined;
  /** The list-valued parts of the details (the issues of a refused draft, the work blocking a disconnect). */
  readonly lists: Readonly<Record<string, readonly unknown[]>> | undefined;
  /** The yes-or-no parts of the details (a list that was cut short). */
  readonly flags: Readonly<Record<string, boolean>> | undefined;

  constructor(
    code: ApiError["code"],
    status: number,
    requestId?: string,
    options?: {
      cause?: unknown;
      details?: Readonly<Record<string, string>>;
      lists?: Readonly<Record<string, readonly unknown[]>>;
      flags?: Readonly<Record<string, boolean>>;
    },
  ) {
    super(`api call failed: ${code}`, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = "ApiError";
    this.code = code;
    this.status = status;
    this.requestId = requestId;
    this.details = options?.details;
    this.lists = options?.lists;
    this.flags = options?.flags;
    this.state = stateOf(code, status);
  }
}

/** A change whose answer was lost, or could not be read, may have been made. */
export const outcomeUnknown = (error: ApiError) =>
  error.code === "network" || error.code === "invalid_response" || error.status >= 500;

// A 401 carrying another code of ours (wrong credentials, a wrong code) belongs to its own form, never an ended session.
function stateOf(code: ApiError["code"], status: number): FailureState {
  if (code === "unauthenticated" || (status === 401 && code === "invalid_response")) return "session_expired";
  if (code === "service_unavailable" || code === "network" || status === 503) return "maintenance";
  if (code === "forbidden") return "forbidden";
  if (code === "not_found") return "not_found";
  return "error";
}

const errorEnvelope = z.object({
  error: z.object({
    code: errorCodeSchema,
    requestId: z.string().optional(),
    // Anything but a map is no details: the refusal itself still counts.
    details: z.record(z.string(), z.unknown()).optional().catch(undefined),
  }),
});

// The text entries are the details, the list entries the lists and the yes-or-no entries the flags; any other value
// is not shown to a person.
function partsOf(raw: Record<string, unknown> | undefined) {
  if (raw === undefined) return {};
  const text = Object.entries(raw).filter((entry): entry is [string, string] => typeof entry[1] === "string");
  const lists = Object.entries(raw).filter((entry): entry is [string, unknown[]] => Array.isArray(entry[1]));
  const flags = Object.entries(raw).filter(
    (entry): entry is [string, boolean] => typeof entry[1] === "boolean",
  );
  return {
    ...(text.length > 0 ? { details: Object.fromEntries(text) } : {}),
    ...(lists.length > 0 ? { lists: Object.fromEntries(lists) } : {}),
    ...(flags.length > 0 ? { flags: Object.fromEntries(flags) } : {}),
  };
}

const TIMEOUT_MS = 15_000;
// A file of up to 2 MiB on a slow link.
const FILE_TIMEOUT_MS = 60_000;

export interface RequestInit {
  method?: string;
  body?: unknown;
  /** `false`: the answer has no `{data}` envelope (a library-forwarded one). */
  envelope?: boolean;
  idempotencyKey?: string;
  headers?: Readonly<Record<string, string>>;
  /** For a call that sends a file: a large one needs longer than the default on a slow link. */
  timeoutMs?: number;
  /** Ends the call early, such as a read the screen no longer wants. */
  signal?: AbortSignal;
}

// Only these failures are treated as maintenance; anything else is a bug and is not hidden.
// happy-dom reports an unreadable body as an EncodingError.
const UNREACHABLE = new Set(["TimeoutError", "AbortError", "EncodingError"]);
const isNetworkFailure = (error: unknown) =>
  error instanceof TypeError || (error instanceof DOMException && UNREACHABLE.has(error.name));

const limit = (init: RequestInit): AbortSignal => {
  const timeout = AbortSignal.timeout(init.timeoutMs ?? TIMEOUT_MS);
  return init.signal ? AbortSignal.any([timeout, init.signal]) : timeout;
};

async function send(path: string, init: RequestInit): Promise<Response> {
  const hasBody = init.body !== undefined;
  // A file goes as its own bytes; the browser states its length.
  const file = init.body instanceof Blob ? init.body : null;
  return await fetch(path, {
    method: init.method ?? "GET",
    // The server refuses an unsafe call without this header (CSRF); it is sent on every call.
    headers: {
      "X-Shoutory-Client": "web",
      // Mail a call causes is written in the language the person chose here.
      ...(document.documentElement.lang ? { "Accept-Language": document.documentElement.lang } : {}),
      ...(hasBody ? { "Content-Type": file ? "application/octet-stream" : "application/json" } : {}),
      ...(init.idempotencyKey ? { "Idempotency-Key": init.idempotencyKey } : {}),
      ...init.headers,
    },
    body: file ?? (hasBody ? JSON.stringify(init.body) : null),
    // The same signal also ends a stalled body read, so the limit covers the whole call.
    signal: limit(init),
  });
}

async function bodyOf(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

/** A call that leaves the browser: a lost connection or a time-out is the one network failure every screen knows. */
export async function overNetwork<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (isNetworkFailure(error)) throw new ApiError("network", 0, undefined, { cause: error });
    throw error;
  }
}

/** The call and the reading of its body: a connection lost in either is the same failure. */
const exchange = <B>(path: string, init: RequestInit, read: (response: Response) => Promise<B>) =>
  overNetwork(async () => {
    const response = await send(path, init);
    return { response, body: await read(response) };
  });

function refusalOf(response: Response, body: unknown): ApiError {
  const failure = errorEnvelope.safeParse(body);
  if (!failure.success) return new ApiError("invalid_response", response.status);
  const { code, requestId, details } = failure.data.error;
  return new ApiError(code, response.status, requestId, partsOf(details));
}

/** A file the server makes: its bytes, or its refusal as of any other call. */
export async function requestFile(path: string): Promise<Blob> {
  const { response, body } = await exchange<unknown>(path, { timeoutMs: FILE_TIMEOUT_MS }, (answer) =>
    answer.ok ? answer.blob() : bodyOf(answer),
  );
  if (!response.ok) throw refusalOf(response, body);
  return body as Blob;
}

export async function request<T>(schema: ZodType<T>, path: string, init: RequestInit = {}): Promise<T> {
  const { response, body } = await exchange(path, init, bodyOf);
  if (!response.ok) throw refusalOf(response, body);
  const bare = init.envelope === false;
  const answer = bare ? schema : z.object({ data: schema }).transform((envelope) => envelope.data);
  const parsed = answer.safeParse(body);
  if (!parsed.success) throw new ApiError("invalid_response", response.status);
  return parsed.data;
}

// 50 pages of 100 is far past any list a person reads; a list that does not end there is shown as an error, never cut.
const MAX_PAGES = 50;

/** Reads every page of a cursor-paged list by following `next_cursor`. */
export async function requestPages<T>(schema: ZodType<T[]>, path: string): Promise<T[]> {
  const page = z.object({ data: schema, meta: z.object({ next_cursor: z.string().nullable() }) });
  const rows: T[] = [];
  const seen = new Set<string>();
  let cursor: string | null = null;
  for (let read = 0; read < MAX_PAGES; read++) {
    const at: string =
      cursor === null ? path : `${path}${path.includes("?") ? "&" : "?"}cursor=${encodeURIComponent(cursor)}`;
    const answer = await request(page, at, { envelope: false });
    rows.push(...answer.data);
    cursor = answer.meta.next_cursor;
    if (cursor === null) return rows;
    if (seen.has(cursor)) break;
    seen.add(cursor);
  }
  throw new ApiError("invalid_response", 200);
}

/** A UUIDv7 (RFC 9562 section 5.7): 48 bits of milliseconds, then random bits. */
export function uuidv7(now = Date.now()): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const view = new DataView(bytes.buffer);
  view.setUint16(0, Math.floor(now / 2 ** 32));
  view.setUint32(2, now % 2 ** 32);
  view.setUint8(6, (view.getUint8(6) & 0x0f) | 0x70);
  view.setUint8(8, (view.getUint8(8) & 0x3f) | 0x80);
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

interface KeyedOptions {
  method?: string;
  headers?: Readonly<Record<string, string>>;
  /** Ends the call early, such as a save whose screen was closed. */
  signal?: AbortSignal;
}

/**
 * A write that is safe to retry: the same request keeps its key, so a retry after a lost answer finds what the first
 * try made instead of doing it twice. A different request, a success or any refusal the server gave (the password
 * check apart, which repeats the same request) starts a new key.
 */
export function keyedPost() {
  let last: { identity: string; key: string } | null = null;
  return async <T>(
    schema: ZodType<T>,
    path: string,
    body: unknown,
    { method = "POST", headers, signal }: KeyedOptions = {},
  ): Promise<T> => {
    const identity = JSON.stringify([method, path, body, headers]);
    if (last?.identity !== identity) last = { identity, key: uuidv7() };
    try {
      const answer = await request(schema, path, {
        method,
        body,
        idempotencyKey: last.key,
        ...(headers ? { headers } : {}),
        ...(signal ? { signal } : {}),
      });
      last = null;
      return answer;
    } catch (error) {
      const refused = error instanceof ApiError && error.status >= 400 && error.status < 500;
      if (refused && error.code !== "step_up_required") last = null;
      throw error;
    }
  };
}
