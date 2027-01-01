import { refreshAnswerSchema } from "@shoutory/core/channels";
import { SealedSecret } from "@shoutory/core/crypto";
import {
  type AdapterContext,
  type CommitInput,
  type ConnectAdapter,
  type InspectInput,
  type LinkedChannel,
  linkPath,
  type ProviderAdapter,
  type RefreshInput,
  type RemotePost,
} from "@shoutory/provider-sdk/adapter";
import { errorResult, type ProviderResult } from "@shoutory/provider-sdk/result";
import { z } from "zod";
import { fixtureManifest } from "./manifest.js";

interface FailureInput {
  readonly status: number;
  readonly code: string | undefined;
  readonly retryAfter: string | undefined;
  readonly now: Date;
  /** True for a call that can change something at the provider. */
  readonly write: boolean;
}

function retryDelayMs(value: string, now: Date): number | undefined {
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  const at = Date.parse(value);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now.getTime());
}

function mapFailure({ status, code, retryAfter, now, write }: FailureInput): ProviderResult {
  if (status === 429) {
    const retryAfterMs = retryAfter === undefined ? undefined : retryDelayMs(retryAfter, now);
    return errorResult({
      effect: "none",
      errorClass: "rate_limited",
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    });
  }
  if (status >= 500) {
    return write
      ? errorResult({ effect: "possible", errorClass: "unknown" })
      : errorResult({ effect: "none", errorClass: "retryable_before_send" });
  }
  // A duplicate means an earlier send may have created the post: only a read-back can tell.
  if (code === "duplicate")
    return errorResult({ effect: "possible", errorClass: "unknown", providerCode: code });
  const errorClass = status === 401 || code === "grant_revoked" ? "auth_revoked" : "permanent";
  return errorResult({ effect: "none", errorClass, ...(code === undefined ? {} : { providerCode: code }) });
}

export interface FixtureAdapterOptions {
  readonly baseUrl: string;
  /** A test passes a wrong mapper to see the fault matrix refuse it. */
  readonly mapFailure?: typeof mapFailure | undefined;
  /** The adapter refreshes tokens only when this is set. */
  readonly clientId?: string | undefined;
  /** The issuer a connect callback must carry; a connect with none expected accepts any. */
  readonly issuer?: string | undefined;
  /** The answers that mean a post is gone; the fixture manifest's by default. */
  readonly absentAnswers?: readonly { readonly status: number }[] | undefined;
}

const oauthError = z.object({ error: z.string() });

const created = z.object({ id: z.string() });
const failure = z.object({ error: z.object({ code: z.string() }) });

type Answer =
  | { readonly ok: true; readonly json: unknown }
  // `status` is the provider's answer, absent when there was none (a network failure).
  | { readonly ok: false; readonly result: ProviderResult; readonly status?: number };

// A connection that never opened sent nothing; the others may have been cut after the request went out.
const NOT_SENT = new Set(["UND_ERR_CONNECT_TIMEOUT", "ECONNREFUSED"]);
const CUT_OFF = new Set([
  "UND_ERR_SOCKET",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "ECONNRESET",
  "EPIPE",
]);

const networkCode = (error: Error): string | undefined => {
  const code = (error.cause as { code?: unknown } | undefined)?.code;
  return typeof code === "string" ? code : undefined;
};

// Only a coded failure, or a deadline we set, is an outcome to report; anything else is a bug and throws.
function networkFailure(error: unknown, write: boolean): ProviderResult {
  if (!(error instanceof Error)) throw error;
  const code = networkCode(error);
  if (code !== undefined && NOT_SENT.has(code))
    return errorResult({ effect: "none", errorClass: "retryable_before_send" });
  const deadline = error.name === "TimeoutError" || error.name === "AbortError";
  if (!deadline && !(code !== undefined && CUT_OFF.has(code))) throw error;
  return write
    ? errorResult({ effect: "possible", errorClass: "unknown" })
    : errorResult({ effect: "none", errorClass: "retryable_before_send" });
}

function textToJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

async function request(
  options: FixtureAdapterOptions,
  context: AdapterContext,
  method: string,
  path: string,
  send: {
    readonly body?: unknown;
    readonly key?: string;
    readonly token?: SealedSecret;
    /** False for a call that changes nothing at the provider though it is not a GET (a validation). */
    readonly write?: boolean;
  } = {},
): Promise<Answer> {
  const write = send.write ?? method !== "GET";
  try {
    const response = await context.fetch(`${options.baseUrl}${path}`, {
      method,
      headers: {
        ...(send.body === undefined ? {} : { "content-type": "application/json" }),
        ...(send.key === undefined ? {} : { "idempotency-key": send.key }),
        ...(send.token === undefined ? {} : { authorization: `Bearer ${send.token.expose()}` }),
      },
      ...(send.body === undefined ? {} : { body: JSON.stringify(send.body) }),
    });
    const json = textToJson(await response.text());
    if (response.ok) return { ok: true, json };
    const code = failure.safeParse(json).data?.error.code;
    const retryAfter = response.headers.get("retry-after") ?? undefined;
    const map = options.mapFailure ?? mapFailure;
    return {
      ok: false,
      status: response.status,
      // The status is the provider's answer, kept whatever the mapper says of the failure.
      result: {
        ...map({ status: response.status, code, retryAfter, now: context.now(), write }),
        httpStatus: response.status,
      },
    };
  } catch (error) {
    return { ok: false, result: networkFailure(error, write) };
  }
}

// A grant changes nothing at the network, so a failure is never "possible"; the provider's own error code is kept for
// the manifest's map.
async function tokenGrant(
  options: FixtureAdapterOptions,
  context: AdapterContext,
  fields: Record<string, string>,
): Promise<ProviderResult> {
  try {
    const response = await context.fetch(`${options.baseUrl}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(fields).toString(),
    });
    const json = textToJson(await response.text());
    if (!response.ok) {
      const retryAfter = response.headers.get("retry-after") ?? undefined;
      const code = oauthError.safeParse(json).data?.error;
      return (options.mapFailure ?? mapFailure)({
        status: response.status,
        code,
        retryAfter,
        now: context.now(),
        write: false,
      });
    }
    // A success answer that cannot be used may have spent a rotating token: the outcome is unknown, never a refusal.
    const answer = refreshAnswerSchema.safeParse(json);
    if (!answer.success) return errorResult({ effect: "possible", errorClass: "unknown" });
    return {
      ok: true,
      effect: "none",
      credential: {
        accessToken: new SealedSecret(answer.data.access_token),
        ...(answer.data.refresh_token === undefined
          ? {}
          : { refreshToken: new SealedSecret(answer.data.refresh_token) }),
        expiresInSeconds: answer.data.expires_in,
      },
    };
  } catch (error) {
    return networkFailure(error, false);
  }
}

// A success that is not an account may be a garbled answer, so what it says of the channel is unknown.
async function inspectAccount(
  options: FixtureAdapterOptions,
  context: AdapterContext,
  input: InspectInput,
): Promise<ProviderResult> {
  const answer = await request(options, context, "GET", "/v1/account", { token: input.accessToken });
  if (!answer.ok) return answer.result;
  const isAccount = typeof answer.json === "object" && answer.json !== null && !Array.isArray(answer.json);
  return isAccount
    ? { ok: true, effect: "none", health: "ok" }
    : errorResult({ effect: "none", errorClass: "unknown" });
}

const account = z.object({ id: z.string().min(1).max(256) });

function connectOf(options: FixtureAdapterOptions & { readonly clientId: string }): ConnectAdapter {
  return {
    ...(options.issuer === undefined ? {} : { issuer: options.issuer }),
    authorize: async (_context, input) => ({
      url: `${options.baseUrl}/authorize?${new URLSearchParams({
        response_type: "code",
        client_id: options.clientId,
        redirect_uri: input.redirectUri,
        state: input.state,
        code_challenge: input.codeChallenge,
        code_challenge_method: "S256",
      })}`,
    }),
    exchangeCode: (context, input) =>
      tokenGrant(options, context, {
        grant_type: "authorization_code",
        code: input.code,
        code_verifier: input.codeVerifier.expose(),
        client_id: options.clientId,
        redirect_uri: input.redirectUri,
      }),
    identity: async (context, input) => {
      const answer = await request(options, context, "GET", "/v1/me", { token: input.accessToken });
      if (!answer.ok) return answer.result;
      const parsed = account.safeParse(answer.json);
      if (!parsed.success) return errorResult({ effect: "none", errorClass: "unknown" });
      return {
        ok: true,
        effect: "none",
        identity: {
          providerAccountId: parsed.data.id,
          accountKind: "profile",
          displayName: `Account ${parsed.data.id}`,
        },
      };
    },
  };
}

const isAbsent = (options: FixtureAdapterOptions, status: number | undefined): boolean =>
  (options.absentAnswers ?? fixtureManifest.absentAnswers).some((answer) => answer.status === status);

// A post's link is `https://fixture.example/<account>/<id>`.
function externalIdOf(link: string, { providerAccountId }: LinkedChannel): string | undefined {
  const [account, id, ...more] = linkPath(link, "fixture.example") ?? [];
  return account === providerAccountId && more.length === 0 ? id : undefined;
}

export function createFixtureAdapter(options: FixtureAdapterOptions): ProviderAdapter {
  const call = (
    context: AdapterContext,
    method: string,
    path: string,
    send?: { readonly body?: unknown; readonly key?: string; readonly write?: boolean },
  ) => request(options, context, method, path, send);

  // A success answer with no id (cut short, or garbled) is an unknown outcome.
  function withId(answer: Answer, effect: "confirmed", write: boolean): ProviderResult {
    if (!answer.ok) return answer.result;
    const id = created.safeParse(answer.json);
    if (id.success) return { ok: true, effect, externalId: id.data.id };
    return errorResult(
      write ? { effect: "possible", errorClass: "unknown" } : { effect: "none", errorClass: "permanent" },
    );
  }

  const target = (post: RemotePost) => `/v1/posts/${encodeURIComponent(post.externalId ?? "")}`;
  const done = (answer: Answer): ProviderResult => (answer.ok ? { ok: true, effect: "none" } : answer.result);

  return {
    externalIdOf,
    prepare: async (context: AdapterContext, input: CommitInput) =>
      done(await call(context, "POST", "/v1/validate", { body: { text: input.text }, write: false })),
    commit: async (context, input) =>
      withId(
        await call(context, "POST", "/v1/posts", {
          body: {
            text: input.text,
            ...(input.replyToExternalId === undefined ? {} : { replyTo: input.replyToExternalId }),
          },
          key: input.idempotencyKey,
        }),
        "confirmed",
        true,
      ),
    readBack: async (context, post) => withId(await call(context, "GET", target(post)), "confirmed", false),
    delete: async (context, post) => {
      const answer = await call(context, "DELETE", target(post));
      if (answer.ok) return { ok: true, effect: "confirmed" };
      return isAbsent(options, answer.status) ? { ok: true, effect: "none" } : answer.result;
    },
    edit: async (context, post, input) =>
      withId(await call(context, "PATCH", target(post), { body: { text: input.text } }), "confirmed", true),
    inspect: (context, input) => inspectAccount(options, context, input),
    ...(options.clientId === undefined
      ? {}
      : {
          refresh: (context: AdapterContext, input: RefreshInput) =>
            tokenGrant(options, context, {
              grant_type: "refresh_token",
              refresh_token: input.refreshToken.expose(),
              client_id: options.clientId as string,
            }),
          connect: connectOf({ ...options, clientId: options.clientId }),
        }),
  };
}
