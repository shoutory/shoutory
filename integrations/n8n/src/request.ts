// The one function of this package that calls the server.
import { createHash } from "node:crypto";
import type { Context, Values } from "./host";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1"]);
// Far above the largest answer of the API.
const MAX_ANSWER_BYTES = 8 * 1024 * 1024;

export interface Call {
  readonly method: "GET" | "POST" | "DELETE";
  /** Under `/api/v1/workspaces/{workspace}`. */
  readonly path: string;
  readonly body?: unknown;
  readonly key?: string;
  readonly ifMatch?: unknown;
}

/** An answer that is not a success. It carries the server's code and request id, never its message. */
export class Refusal extends Error {
  constructor(
    readonly status: number,
    code: string,
    requestId: string,
    readonly reason: unknown,
  ) {
    super(`the server answered ${status}, code ${code}, request ${requestId}`);
  }
}

interface Envelope {
  data?: unknown;
  error?: { code?: unknown; requestId?: unknown; details?: { reason?: unknown } };
}

export const keyOf = (...parts: unknown[]): string =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex");

/** A value as one segment of a path. */
export function segment(value: unknown, name: string): string {
  const text = String(value ?? "").trim();
  if (text === "" || text === "." || text === "..") throw new Error(`${name} must name one`);
  return encodeURIComponent(text);
}

function originOf(value: unknown): string {
  const refused = "the server URL must be https://host with no path (http only for localhost or 127.0.0.1)";
  let url: URL;
  try {
    url = new URL(String(value));
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    throw new Error(refused);
  }
  const secure = url.protocol === "https:" || (url.protocol === "http:" && LOCAL_HOSTS.has(url.hostname));
  if (!secure || url.href !== `${url.origin}/`) throw new Error(refused);
  return url.origin;
}

function headersOf(apiKey: unknown, call: Call): Record<string, string> {
  if (typeof apiKey !== "string" || !/^[\x21-\x7e]+$/.test(apiKey))
    throw new Error("the API key must be visible ASCII with no space");
  return {
    authorization: `Bearer ${apiKey}`,
    ...(call.body === undefined ? {} : { "content-type": "application/json" }),
    ...(call.key === undefined ? {} : { "idempotency-key": call.key }),
    ...(call.ifMatch === undefined ? {} : { "if-match": `"${Number(call.ifMatch)}"` }),
  };
}

const word = (value: unknown): string =>
  typeof value === "string" && /^[\w.-]{1,100}$/.test(value) ? value : "unknown";

interface Answer {
  statusCode: number;
  body: unknown;
}

async function send(context: Context, call: Call, credentials: Values): Promise<Answer> {
  const workspace = segment(credentials.workspaceId, "the workspace id");
  const options = {
    url: `${originOf(credentials.serverUrl)}/api/v1/workspaces/${workspace}${call.path}`,
    method: call.method,
    headers: headersOf(credentials.apiKey, call),
    ...(call.body === undefined ? {} : { body: call.body }),
    timeout: 30_000,
    maxResponseBodyBytes: MAX_ANSWER_BYTES,
    disableFollowRedirect: true,
    ignoreHttpStatusErrors: true,
    returnFullResponse: true,
  };
  try {
    return (await context.helpers.httpRequest(options)) as Answer;
  } catch (error) {
    // The host's error carries the whole request, the key included.
    const { cause, code } = error as { cause?: { code?: unknown }; code?: unknown };
    throw new Error(`the request got no answer (${word(cause?.code ?? code)})`);
  }
}

/** The `data` of a successful answer. */
export async function call(context: Context, request: Call): Promise<unknown> {
  const answer = await send(context, request, await context.getCredentials("shoutoryApi"));
  const body = answer.body as Envelope | undefined;
  if (answer.statusCode >= 200 && answer.statusCode < 300) return body?.data;
  const { code, requestId, details } = body?.error ?? {};
  throw new Refusal(answer.statusCode, word(code), word(requestId), details?.reason);
}
