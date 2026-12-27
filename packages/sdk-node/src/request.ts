// The only file of this package that reaches the network.
import { randomUUID } from "node:crypto";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { createRequire } from "node:module";
import { setTimeout as sleep } from "node:timers/promises";
import { type Failed, ShoutoryError } from "./error.js";

const TIMEOUT_MS = 30_000;
const UPLOAD_TIMEOUT_MS = 10 * 60_000;
const MAX_ANSWER_BYTES = 8 * 1024 * 1024;
const MAX_ATTEMPTS = 3;
const MAX_WAIT_SECONDS = 60;
const MAX_TIMER_MS = 2_147_483_647;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1"]);
const VISIBLE_ASCII = /^[\x21-\x7e]+$/;
// Only these mean the request never left; after any other failure the server may have acted.
const NEVER_SENT = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT"]);
const IN_DOUBT = new Set(["idempotency_key_in_flight", "in_flight", "idempotency_key_consumed"]);

const { version } = createRequire(import.meta.url)("../package.json") as { version: string };
const USER_AGENT = `shoutory-node/${version}`;

export interface ShoutoryOptions {
  /** `https://host` with no path; `http` only for localhost and 127.0.0.1. */
  readonly server: string;
  readonly apiKey: string;
  /** The limit on one attempt, 30 seconds unless given. */
  readonly timeoutMs?: number;
}

export interface CallOptions {
  /** A key of your own, to make a repeat of this write safe across runs of your program. */
  readonly idempotencyKey?: string;
  readonly timeoutMs?: number;
  /** Ends the call, the wait between two attempts included. */
  readonly signal?: AbortSignal;
}

/** Where `upload` sends a file: the `{url, headers}` a register or part-URL call answered. */
export interface UploadTarget {
  readonly url: string;
  readonly headers: Readonly<Record<string, string | undefined>>;
}

export interface Spec {
  readonly method: string;
  readonly path: string;
  readonly query: readonly string[];
  readonly keyed: boolean;
  /** `"optional"`: the version is sent only when the call gives one. */
  readonly ifMatch?: boolean | "optional";
  readonly body?: boolean;
  /** The limit of this operation when the call gives none, longer than the client's own may be. */
  readonly limitMs?: number;
}

interface Prepared {
  readonly url: URL;
  readonly init: RequestInit;
  readonly write: boolean;
  readonly key: string | undefined;
}

type Attempt =
  | { readonly status: number; readonly retryAfter: string | null; readonly text: string }
  | { readonly failure: string; readonly sent: boolean; readonly repeatable: boolean };

function serverOf(text: string): URL {
  const url = URL.parse(text);
  const secure = url?.protocol === "https:" || (url?.protocol === "http:" && LOCAL_HOSTS.has(url.hostname));
  if (!url || !secure || url.href !== `${url.origin}/`)
    throw new ShoutoryError(
      "server must be https://host with no path (http only for localhost or 127.0.0.1)",
    );
  return url;
}

/** What a refusal says of a call that was never sent. */
const UNSENT: Failed = { outcome: "none" };

function visible(value: unknown, what: string, failed?: Failed): string {
  if (typeof value !== "string" || !VISIBLE_ASCII.test(value))
    throw new ShoutoryError(`${what} must be visible ASCII with no space`, failed);
  return value;
}

function limitOf(value: number, failed?: Failed): number {
  if (!Number.isFinite(value) || value <= 0 || value > MAX_TIMER_MS)
    throw new ShoutoryError(`timeoutMs must be a number above 0 and at most ${MAX_TIMER_MS}`, failed);
  return value;
}

function keyOf(spec: Spec, given: string | undefined): string | undefined {
  if (spec.keyed) return visible(given ?? randomUUID(), "the idempotency key", UNSENT);
  if (given === undefined) return undefined;
  throw new ShoutoryError("this method takes no idempotency key", UNSENT);
}

/** The version as an answer gave it: text, or a whole number. */
function versionOf(value: unknown): string {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return String(value);
  if (typeof value === "string" && VISIBLE_ASCII.test(value)) return value;
  throw new ShoutoryError("if_match must be the version from an answer: text or a whole number", {
    outcome: "none",
  });
}

// The error of `Headers` quotes the refused value, which may be a signature.
function listedHeaders(listed: UploadTarget["headers"]): Headers {
  const given = Object.entries(listed).filter(([, value]) => value !== undefined);
  try {
    return new Headers(given as [string, string][]);
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    throw new ShoutoryError("the upload target lists a header that cannot be sent", UNSENT);
  }
}

function pathOf(template: string, input: Readonly<Record<string, unknown>>): string {
  return template.replace(/\{(\w+)\}/g, (_match, name: string) => {
    const value = input[name] === undefined ? "" : String(input[name]);
    if (value === "" || value === "." || value === "..")
      throw new ShoutoryError(`${name} must not be empty, "." or ".."`, { outcome: "none" });
    return encodeURIComponent(value);
  });
}

/** An answer as it starts to arrive, the same from both paths. */
interface Reached {
  readonly status: number;
  readonly retryAfter: string | null;
  readonly body: AsyncIterable<Uint8Array> | null;
}

async function overTls({ url, init }: Prepared, signal: AbortSignal): Promise<Reached> {
  const response = await fetch(url, { ...init, signal });
  const retryAfter = response.headers.get("retry-after");
  return { status: response.status, retryAfter, body: response.body };
}

// `fetch` and the global agent obey `NODE_USE_ENV_PROXY`, which would hand a plain call and its key to a proxy.
// A connection of its own does not. Nothing here follows a redirect.
async function overPlain({ url, init }: Prepared, signal: AbortSignal): Promise<Reached> {
  const headers = new Headers(init.headers);
  const body = init.body ? Buffer.from(await new Response(init.body).arrayBuffer()) : undefined;
  if (body) headers.set("content-length", String(body.byteLength));
  const options = { method: init.method, headers: Object.fromEntries(headers), agent: false, signal };
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    const outgoing = httpRequest(url, options, resolve);
    // Stays for the whole exchange: once the answer has begun, its own stream reports the failure.
    outgoing.on("error", reject);
    // A switch of protocols closes the connection with neither an answer nor an error.
    outgoing.on("close", () => reject(Object.assign(new Error(), { code: "closed_without_answer" })));
    outgoing.end(body);
  });
  const retryAfter = response.headers["retry-after"] ?? null;
  return { status: response.statusCode ?? 0, retryAfter, body: response };
}

// A name the operation does not have would be dropped, and a delete whose list of copies is dropped removes them all.
function checkInput(spec: Spec, input: Readonly<Record<string, unknown>>): void {
  const known = new Set([...spec.path.matchAll(/\{(\w+)\}/g)].map((match) => match[1]));
  for (const name of spec.query) known.add(name);
  if (spec.ifMatch) known.add("if_match");
  if (spec.body) known.add("body");
  const stray = Object.keys(input).find((name) => !known.has(name));
  if (stray !== undefined)
    throw new ShoutoryError(`this method takes no input named ${stray}`, { outcome: "none" });
  if (spec.body && input.body === undefined)
    throw new ShoutoryError("this method needs a body", { outcome: "none" });
}

async function textOf(body: Reached["body"]): Promise<string | undefined> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of body ?? []) {
    size += chunk.byteLength;
    if (size > MAX_ANSWER_BYTES) return undefined;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

interface Coded {
  readonly code?: unknown;
  readonly name: string;
  readonly cause?: { readonly code?: string; readonly errors?: { readonly code?: string }[] };
}

const codeOf = (error: unknown): string => {
  const { cause, code, name } = error as Coded;
  return cause?.code ?? cause?.errors?.[0]?.code ?? (typeof code === "string" ? code : name);
};

// The error of a failed exchange is never passed on: it can quote the address and the headers.
async function attempt(request: Prepared, timeoutMs: number, signal?: AbortSignal): Promise<Attempt> {
  // A timer takes whole milliseconds only.
  const limit = AbortSignal.timeout(Math.ceil(timeoutMs));
  const send = request.url.protocol === "http:" ? overPlain : overTls;
  try {
    const reached = await send(request, signal ? AbortSignal.any([limit, signal]) : limit);
    const text = await textOf(reached.body);
    if (text === undefined) return { failure: "answer_too_large", sent: true, repeatable: false };
    return { status: reached.status, retryAfter: reached.retryAfter, text };
  } catch (error) {
    // `fetch` rejects with whatever the caller gave as the reason, which says nothing about what was sent.
    if (signal?.aborted) return { failure: "aborted", sent: true, repeatable: false };
    const failure = limit.aborted ? "TimeoutError" : codeOf(error);
    return { failure, sent: !NEVER_SENT.has(failure), repeatable: true };
  }
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return undefined;
  }
}

interface Envelope {
  readonly error?: {
    readonly code?: string;
    readonly message?: string;
    readonly next_step?: string;
    readonly fix_url?: string | null;
    readonly requestId?: string;
    readonly details?: Readonly<Record<string, unknown>>;
  };
}

/** What every failure of one call says, given whether an earlier attempt got no answer. */
const failedOf = (request: Prepared, unknown: boolean): Failed => ({
  idempotencyKey: request.key,
  outcome: request.write ? (unknown ? "unknown" : "none") : undefined,
});

function refusalOf(request: Prepared, status: number, text: string, lost: boolean): ShoutoryError {
  const error = (parsed(text) as Envelope | undefined)?.error;
  const reason = error?.details?.reason;
  const unknown = lost || status >= 500 || IN_DOUBT.has(String(reason));
  return new ShoutoryError(error?.message ?? `the server answered ${status}`, {
    status,
    code: error?.code,
    requestId: error?.requestId,
    details: error?.details,
    nextStep: error?.next_step,
    fixUrl: error?.fix_url,
    ...failedOf(request, unknown),
  });
}

/** The seconds to wait before the next attempt, or undefined when this answer is the last one. */
function waitAfter(got: Attempt, request: Prepared, attempts: number): number | undefined {
  if (attempts >= MAX_ATTEMPTS) return undefined;
  if ("failure" in got) {
    const repeatable = got.sent && got.repeatable && (!request.write || request.key !== undefined);
    return repeatable ? attempts : undefined;
  }
  if ((got.status !== 429 && got.status !== 409) || !/^\d+$/.test(got.retryAfter ?? "")) return undefined;
  const seconds = Number(got.retryAfter);
  return seconds <= MAX_WAIT_SECONDS ? seconds : undefined;
}

function answerOf(request: Prepared, got: Attempt, lost: boolean): unknown {
  if ("failure" in got)
    throw new ShoutoryError(`the request got no answer (${got.failure})`, failedOf(request, lost));
  if (got.status === 204) return undefined;
  if (got.status < 200 || got.status >= 300) throw refusalOf(request, got.status, got.text, lost);
  const body = parsed(got.text);
  if (body === undefined) {
    const failed = { status: got.status, ...failedOf(request, true) };
    throw new ShoutoryError("the server's answer is not JSON", failed);
  }
  return body;
}

async function pause(seconds: number, request: Prepared, lost: boolean, signal?: AbortSignal): Promise<void> {
  try {
    await sleep(seconds * 1000, undefined, signal ? { signal } : {});
  } catch (error) {
    if (!signal?.aborted) throw error;
    throw new ShoutoryError("the call was aborted", failedOf(request, lost));
  }
}

async function exchange(request: Prepared, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
  let lost = false;
  for (let attempts = 1; ; attempts += 1) {
    if (signal?.aborted) throw new ShoutoryError("the call was aborted", failedOf(request, lost));
    const got = await attempt(request, timeoutMs, signal);
    lost ||= "failure" in got && got.sent;
    const wait = waitAfter(got, request, attempts);
    if (wait === undefined) return answerOf(request, got, lost);
    await pause(wait, request, lost, signal);
  }
}

export class Transport {
  readonly #server: URL;
  readonly #key: string;
  readonly #timeoutMs: number;

  constructor(options: ShoutoryOptions) {
    this.#server = serverOf(options.server);
    this.#key = visible(options.apiKey, "the API key");
    this.#timeoutMs = limitOf(options.timeoutMs ?? TIMEOUT_MS);
  }

  #prepare(spec: Spec, input: Readonly<Record<string, unknown>>, options: CallOptions): Prepared {
    checkInput(spec, input);
    const url = new URL(pathOf(spec.path, input), this.#server);
    for (const name of spec.query)
      if (input[name] !== undefined) url.searchParams.set(name, String(input[name]));
    const headers = new Headers({ authorization: `Bearer ${this.#key}`, "user-agent": USER_AGENT });
    const key = keyOf(spec, options.idempotencyKey);
    if (key !== undefined) headers.set("idempotency-key", key);
    const unsent = spec.ifMatch === "optional" && input.if_match === undefined;
    if (spec.ifMatch && !unsent) headers.set("if-match", `"${versionOf(input.if_match)}"`);
    const body = input.body === undefined ? undefined : JSON.stringify(input.body);
    if (body !== undefined) headers.set("content-type", "application/json");
    // A followed redirect could carry the key elsewhere, and "error" would look like a lost answer and be retried.
    const init: RequestInit = { method: spec.method, headers, redirect: "manual", body: body ?? null };
    return { url, init, key, write: spec.method !== "GET" };
  }

  protected async send<Answer>(spec: Spec, input: object = {}, options: CallOptions = {}): Promise<Answer> {
    const request = this.#prepare(spec, input as Record<string, unknown>, options);
    const timeoutMs = limitOf(options.timeoutMs ?? spec.limitMs ?? this.#timeoutMs, UNSENT);
    return (await exchange(request, timeoutMs, options.signal)) as Answer;
  }

  /** Sends a file's bytes where a register or part-URL call said. The key goes to the client's own server only. */
  async upload(target: UploadTarget, bytes: Uint8Array | Blob): Promise<void> {
    const url = URL.parse(target.url, this.#server);
    const own = url?.origin === this.#server.origin;
    const encrypted = url?.protocol === "https:";
    const plain = url?.protocol === "http:" && this.#server.protocol === "http:";
    if (!url || !(own || encrypted || plain))
      throw new ShoutoryError("the upload address is not one to send a file to", UNSENT);
    const headers = listedHeaders(target.headers);
    headers.set("user-agent", USER_AGENT);
    if (own) headers.set("authorization", `Bearer ${this.#key}`);
    const init: RequestInit = {
      method: "PUT",
      headers,
      redirect: "manual",
      body: bytes as NonNullable<RequestInit["body"]>,
    };
    const got = await attempt({ url, init, write: true, key: undefined }, UPLOAD_TIMEOUT_MS);
    if ("failure" in got) {
      const outcome = got.sent ? "unknown" : "none";
      throw new ShoutoryError(`the upload got no answer (${got.failure})`, { outcome });
    }
    if (got.status >= 200 && got.status < 300) return;
    // Only a 4xx says the store refused the file; after anything else it may have kept it.
    const outcome = got.status >= 400 && got.status < 500 ? "none" : "unknown";
    const failed = { status: got.status, outcome } as const;
    throw new ShoutoryError(`the upload was refused with status ${got.status}`, failed);
  }
}
