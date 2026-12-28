import { z } from "zod";
import { callDefiner, holdSession } from "../../errors/definer-refusal.js";
import { Refusal } from "../../errors/refusal.js";
import { requestLocale } from "../../mail/templates.js";
import { type AuthService, CLIENT_IP_HEADER } from "../auth.js";
import { authCookies } from "../cookie.js";
import { answerCode, refusalFromAnswer } from "../error-map.js";
import { type Ctx, type Handler, libraryHeaders, respond } from "../forward.js";
import { AUTH_BASE } from "../paths.js";
import { register } from "./dcr.js";
import { deleteStepUp } from "./delete-step-up.js";
import { audiencesOf, grantableOf, NO_RIGHT, scopeForApp, scopesAsked } from "./provider.js";
import { withCaller } from "./registration-audit.js";
import { waitPage } from "./wait-page.js";

const AUTHORIZE = `GET ${AUTH_BASE}/oauth2/authorize`;
const CONSENT = `POST ${AUTH_BASE}/oauth2/consent`;

// The library runs as this caller, so a client document it fetches on their behalf is metered and audited against them.
const asLibrary = (ctx: Ctx, request: Request): Promise<Response> =>
  withCaller({ address: ctx.ip, requestId: ctx.c.get("requestId") }, () => ctx.auth.library.handler(request));

// Our checks come first: one audience we serve and no request object, which the library would answer to the app. The
// library checks PKCE and tells the app at its registered address. Consent is asked on every request, so a second flow
// for another workspace shows the page again.
function checkedQuery(ctx: Ctx): URLSearchParams | null {
  const query = new URL(ctx.c.req.url).searchParams;
  const { api, mcp } = audiencesOf(ctx.auth.publicOrigin);
  const resources = query.getAll("resource");
  if (resources.length !== 1 || ![api, mcp].includes(resources[0] ?? "")) return null;
  if (query.has("request") || query.has("request_uri")) return null;
  query.set("prompt", "consent");
  const scope = scopeForApp(query.get("scope"));
  if (scope !== null) query.set("scope", scope);
  return query;
}

const EXPIRED_PAGE = "/oauth/expired";
const ERROR_PAGE = "/oauth/error";
const CLIENT_NOT_FOUND = "client not found";

// The library's own error address becomes a page of ours that carries no query, so nothing the asker sent is echoed.
// A client that was purged, or never existed, is told to add the app again.
function ourPage(ctx: Ctx, location: string): string {
  const target = new URL(location, ctx.auth.publicOrigin);
  if (target.pathname !== `${AUTH_BASE}/error`) return location;
  const unknown =
    target.searchParams.get("error") === "invalid_client" &&
    target.searchParams.get("error_description") === CLIENT_NOT_FOUND;
  return unknown ? EXPIRED_PAGE : ERROR_PAGE;
}

const toErrorPage = () =>
  new Response(null, { status: 302, headers: { "cache-control": "no-store", location: ERROR_PAGE } });

// A person has an allowance of their own, so a flood from their address never refuses them; a call with no session is
// the address's. Answers the seconds to wait once it is spent; any other failure of the limiter is thrown on.
async function secondsToWait(ctx: Ctx, userId: string | undefined): Promise<number | null> {
  try {
    if (userId === undefined) await ctx.auth.throttle.spendIp("oauth_authorize_ip", ctx.ip);
    else await ctx.auth.throttle.spend("oauth_authorize_user", userId);
    return null;
  } catch (error) {
    if (!(error instanceof Refusal) || error.code !== "too_many_requests") throw error;
    return Math.max(1, error.retryAfterSeconds ?? 1);
  }
}

// The library's redirect, with its own cookies, is the answer: it goes to sign-in, the consent page, the app, or a
// page of ours. A person is never shown a refusal as data.
const authorize: Handler = async (ctx) => {
  const query = checkedQuery(ctx);
  if (query === null) return toErrorPage();
  // The library reads the cookie by itself, so a session that must end is ended here first.
  const session = await ctx.auth.resolveSession(ctx.c.req.raw.headers);
  const wait = await secondsToWait(ctx, session?.session.userId);
  if (wait !== null) return waitPage(requestLocale(ctx.c.req.raw.headers), wait, session?.cookies ?? []);
  const answer = await asLibrary(
    ctx,
    new Request(`${ctx.auth.publicOrigin}${AUTH_BASE}/oauth2/authorize?${query}`, {
      method: "GET",
      headers: libraryHeaders(ctx),
      redirect: "manual",
    }),
  );
  if (answer.status >= 400 && answer.status < 500) return toErrorPage();
  const headers = new Headers({ "cache-control": "no-store" });
  const location = answer.headers.get("location");
  if (location !== null) headers.set("location", ourPage(ctx, location));
  const type = answer.headers.get("content-type");
  if (type !== null) headers.set("content-type", type);
  // A refresh made by the read above is sent on; the library's own cookies come after it.
  for (const cookie of [...(session?.cookies ?? []), ...authCookies(answer.headers)])
    headers.append("set-cookie", cookie);
  return new Response(answer.status === 302 ? null : await answer.text(), { status: answer.status, headers });
};

/** How long a person has to decide on the consent page; the library signs the same span into the request. */
const AUTHORIZATION_STATE_MAX_AGE_MS = 10 * 60 * 1000;

// The library checks the expiry against the system clock; this check uses the app's clock and runs before any grant.
function signedQuery(ctx: Ctx): { clientId: string; scopes: string[] } {
  const query = new URLSearchParams(String(ctx.body.oauth_query));
  const clientId = query.get("client_id");
  if (clientId === null) throw new Refusal("validation_failed", "the signed request names no client");
  const issuedAt = Number(query.get("ba_iat"));
  if (!Number.isFinite(issuedAt) || ctx.auth.now() - issuedAt > AUTHORIZATION_STATE_MAX_AGE_MS) {
    throw new Refusal("validation_failed", "the authorization request is too old; start again");
  }
  return { clientId, scopes: scopesAsked(query.get("scope")) };
}

// Deciding approvals is granted by a box of its own, never by allowing the app.
const DECIDE = "approvals:decide";

// A request that named no scope reaches here with the client's own list, so what only a key holds is dropped again.
function grantedScopes(ctx: Ctx, asked: string[]): string[] {
  const grantable = grantableOf(asked);
  const granted =
    ctx.body.decide_approvals === true ? grantable : grantable.filter((scope) => scope !== DECIDE);
  if (granted.length < asked.length && granted.every((scope) => NO_RIGHT.has(scope))) {
    throw new Refusal("validation_failed", "nothing is left to grant", {
      details: { reason: "invalid_scope" },
    });
  }
  return granted;
}

// `scope` narrows the library's consent to what was granted; absent, it keeps everything the request asked for.
async function libraryConsent(ctx: Ctx, scope?: string): Promise<string> {
  const headers = libraryHeaders(ctx);
  const answer = await asLibrary(
    ctx,
    new Request(`${ctx.auth.publicOrigin}${AUTH_BASE}/oauth2/consent`, {
      method: "POST",
      headers,
      body: JSON.stringify({ accept: ctx.body.accept, oauth_query: ctx.body.oauth_query, scope }),
    }),
  );
  if (!answer.ok) throw refusalFromAnswer(answer.status, await answerCode(answer));
  const { url } = (await answer.json()) as { url?: unknown };
  if (typeof url !== "string") throw new Refusal("internal_error", "the consent answer names no address");
  return url;
}

// The grants and the library's consent are one unit: the grants are written first inside the member's transaction,
// and the answer leaves only if the library accepted the signed request as well, so any refusal rolls them back.
const consent: Handler = async (ctx) => {
  if (ctx.body.accept !== true) return respond(ctx.c, { url: await libraryConsent(ctx) }, []);
  const ids = ctx.body.workspace_ids;
  if (!Array.isArray(ids) || ids.length === 0 || !ctx.inUserTx) {
    throw new Refusal("validation_failed", "an approval names the workspaces it covers");
  }
  const { clientId, scopes: asked } = signedQuery(ctx);
  const scopes = grantedScopes(ctx, asked);
  const stale = await deleteStepUp(ctx, scopes);
  const url = await ctx.inUserTx(async (tx) => {
    await holdSession(tx, ctx.c.get("session").id);
    await callDefiner(tx, "SELECT app.grant_workspace_consent($1, $2, $3, $4, $5)", [
      clientId,
      ids,
      scopes,
      ctx.c.get("requestId"),
      ctx.auth.ipHmac(ctx.ip),
    ]);
    if (stale) throw stale;
    return libraryConsent(ctx, scopes.length < asked.length ? scopes.join(" ") : undefined);
  });
  return respond(ctx.c, { url }, []);
};

const EXPIRED_TOKEN_ANSWER = JSON.stringify({
  error: "invalid_client",
  error_description: "this app's registration expired; register again",
});

// A wrong secret is also invalid_client, so only the library's "client not found" is rewritten.
const isUnknownClientAnswer = (text: string): boolean => {
  try {
    const body = JSON.parse(text) as { error?: unknown; error_description?: unknown };
    return body.error === "invalid_client" && body.error_description === CLIENT_NOT_FOUND;
  } catch {
    return false;
  }
};

/** The token endpoint is called by a program with a small form; this bounds it. */
export const FORM_BODY_BYTES = 8 * 1024;

// No cookie, no CSRF check and its own bucket per address, because a client has no session to meter. Only the
// answer's status, type and body leave.
const token: Handler = async (ctx) => {
  await ctx.auth.throttle.spendIp("oauth_token_ip", ctx.ip);
  const headers = new Headers({
    "content-type": "application/x-www-form-urlencoded",
    [CLIENT_IP_HEADER]: ctx.ip,
  });
  const credentials = ctx.c.req.header("authorization");
  if (credentials !== undefined) headers.set("authorization", credentials);
  const answer = await asLibrary(
    ctx,
    new Request(`${ctx.auth.publicOrigin}${AUTH_BASE}/oauth2/token`, {
      method: "POST",
      headers,
      body: await ctx.c.req.text(),
    }),
  );
  const text = await answer.text();
  const expired = isUnknownClientAnswer(text);
  return new Response(expired ? EXPIRED_TOKEN_ANSWER : text, {
    status: expired ? 401 : answer.status,
    headers: {
      "content-type": answer.headers.get("content-type") ?? "application/json",
      "cache-control": "no-store",
      pragma: "no-cache",
    },
  });
};

const METADATA_CACHE = "public, max-age=3600";
const SERVER_METADATA = "/.well-known/oauth-authorization-server";

// The library also names the methods of secrets and keys, and an introspection we do not serve. Every client here is
// public: it authenticates with nothing, for a token and for a revocation.
function ofPublicClients(document: string): string {
  const stated = Object.entries(z.record(z.string(), z.unknown()).parse(JSON.parse(document))).filter(
    ([key]) => !key.startsWith("introspection_") && !key.endsWith("_auth_signing_alg_values_supported"),
  );
  return JSON.stringify({
    ...Object.fromEntries(stated),
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint_auth_methods_supported: ["none"],
  });
}

/** The library's authorization server document (RFC 8414). */
export async function serverMetadata(auth: AuthService): Promise<Response> {
  const answer = await auth.library.handler(
    new Request(`${auth.publicOrigin}${AUTH_BASE}${SERVER_METADATA}`, { method: "GET" }),
  );
  const text = await answer.text();
  return new Response(answer.ok ? ofPublicClients(text) : text, {
    status: answer.status,
    headers: { "content-type": "application/json", "cache-control": METADATA_CACHE },
  });
}

export const OAUTH_HANDLERS: Readonly<Record<string, Handler>> = {
  [`POST ${AUTH_BASE}/oauth2/register`]: register,
  [AUTHORIZE]: authorize,
  [CONSENT]: consent,
  [`POST ${AUTH_BASE}/oauth2/token`]: token,
  [`GET ${AUTH_BASE}${SERVER_METADATA}`]: (ctx) => serverMetadata(ctx.auth),
};
