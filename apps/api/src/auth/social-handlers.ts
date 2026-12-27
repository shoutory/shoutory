import { isAPIError } from "better-auth/api";
import { isUnavailable, Refusal } from "../errors/refusal.js";
import { authCookies, liveSessionCookie } from "./cookie.js";
import { SUSPENDED_CODE } from "./error-map.js";
import { audit, type Ctx, type Handler, libraryHeaders, respond, sessionAfter, text } from "./forward.js";
import { AUTH_BASE } from "./paths.js";
import { LINKED_ACCOUNT, revokeSession, sessionStands } from "./sessions.js";
import { newSocialCell, type SocialCell, withSocialCell } from "./social.js";
import type { SocialId } from "./social-credentials.js";

const DONE_PATH = "/auth/social/done";
const FAILED_PATH = "/auth/social/error";
const MFA_PATH = "/mfa";
export const ERROR_HEADERS = Symbol.for("better-call:api-error-headers");

const NAMES: Readonly<Record<SocialId, string>> = { google: "Google", github: "GitHub" };

type Reason =
  | "sso_required"
  | "unverified"
  | "address_refused"
  | "not_linked"
  | "closed"
  | "state"
  | "provider_refused"
  | "account_suspended"
  | "denied"
  | "throttled"
  | "unavailable";

// The library's own error words; none is ever sent on, and an unknown one counts as the provider's refusal.
const LIBRARY_ERRORS: Readonly<Record<string, Reason>> = {
  state_mismatch: "state",
  state_not_found: "state",
  state_invalid: "state",
  access_denied: "denied",
  account_not_linked: "not_linked",
  unable_to_link_account: "not_linked",
  email_does_not_match: "not_linked",
  account_already_linked_to_different_user: "not_linked",
  email_not_verified: "unverified",
  [SUSPENDED_CODE]: "account_suspended",
};

/** The browser is sent to a fixed place of the web app; nothing the provider or the library said is put in it. */
export function sendTo(ctx: Ctx, path: string, cookies: readonly string[], reason?: string): Response {
  const target = new URL(path, ctx.auth.publicOrigin);
  if (reason !== undefined) target.searchParams.set("reason", reason);
  const response = new Response(null, { status: 302 });
  response.headers.set("location", target.toString());
  response.headers.set("cache-control", "no-store");
  for (const cookie of cookies) response.headers.append("set-cookie", cookie);
  return response;
}

// A refused sign-in never carries a live session cookie, whatever the library set before it refused.
export const withoutSession = (cookies: readonly string[]): string[] =>
  cookies.filter((line) => liveSessionCookie([line]) === undefined);

const refuse = (ctx: Ctx, reason: Reason, cookies: readonly string[] = []): Response =>
  sendTo(ctx, FAILED_PATH, withoutSession(cookies), reason);

// A provider's answer that is refused leaves one line: the closed word, never anything the provider or the
// person sent.
function refuseAnswer(ctx: Ctx, provider: SocialId, reason: Reason, cookies: readonly string[] = []) {
  const line = { event: "social_sign_in_refused", provider, reason };
  ctx.auth.logger.warn(line, "the provider sign-in was refused");
  return refuse(ctx, reason, cookies);
}

const configured = (ctx: Ctx, provider: string): provider is SocialId =>
  (ctx.auth.social.configured() as readonly string[]).includes(provider);

const providers: Handler = async (ctx) => {
  await ctx.auth.social.refresh();
  return respond(
    ctx.c,
    ctx.auth.social.configured().map((id) => ({ id, name: NAMES[id] })),
    [],
  );
};

const start: Handler = async (ctx) => {
  await ctx.auth.throttle.spendIp("login_ip", ctx.ip);
  await ctx.auth.social.refresh();
  const provider = text(ctx, "provider");
  if (!configured(ctx, provider)) throw new Refusal("not_found", "the provider is not configured");
  const { headers, response } = await ctx.auth.library.api.signInSocial({
    body: { provider, callbackURL: DONE_PATH, errorCallbackURL: FAILED_PATH, disableRedirect: true },
    headers: libraryHeaders(ctx),
    returnHeaders: true,
  });
  return respond(ctx.c, { url: response.url }, authCookies(headers));
};

// The library checks the session cookie and the recent step-up is checked by the route's policy before this runs.
const link: Handler = async (ctx) => {
  await ctx.auth.throttle.spendIp("login_ip", ctx.ip);
  await ctx.auth.social.refresh();
  const provider = text(ctx, "provider");
  if (!configured(ctx, provider)) throw new Refusal("not_found", "the provider is not configured");
  const { headers, response } = await ctx.auth.library.api.linkSocialAccount({
    body: { provider, callbackURL: DONE_PATH, errorCallbackURL: FAILED_PATH, disableRedirect: true },
    headers: libraryHeaders(ctx),
    returnHeaders: true,
  });
  return respond(ctx.c, { url: response.url }, authCookies(headers));
};

const accounts: Handler = async (ctx) =>
  respond(ctx.c, await ctx.auth.socialAccounts.list(ctx.c.get("session").userId), []);

const unlink: Handler = async (ctx) => {
  await ctx.auth.socialAccounts.unlink({
    userId: ctx.c.get("session").userId,
    accountId: text(ctx, "accountId"),
    requestId: ctx.c.get("requestId"),
    ipHmac: ctx.auth.ipHmac(ctx.ip),
  });
  return respond(ctx.c, { status: true }, []);
};

// The provider adds no parameter we read other than these, and each is bounded.
const CALLBACK_QUERY = ["code", "state", "error", "iss"] as const;
const MAX_QUERY_VALUE = 2048;

export function callbackQuery(ctx: Ctx): Record<string, string> {
  const query: Record<string, string> = {};
  for (const key of CALLBACK_QUERY) {
    const value = ctx.c.req.query(key);
    if (value !== undefined && value.length <= MAX_QUERY_VALUE) query[key] = value;
  }
  return query;
}

interface Returned {
  readonly error: string | undefined;
  readonly cookies: string[];
}

/** The library answers a callback with a redirect it throws; only its error word and our own cookies are read. */
async function runLibraryCallback(ctx: Ctx, provider: SocialId, cell: SocialCell): Promise<Returned> {
  try {
    await withSocialCell(cell, () =>
      ctx.auth.library.api.callbackOAuth({
        params: { id: provider },
        query: callbackQuery(ctx),
        headers: libraryHeaders(ctx),
        method: "GET",
      }),
    );
  } catch (error) {
    if (!isAPIError(error) || error.statusCode !== 302) throw error;
    // The cookies the hooks set after the handler travel only on this symbol, not on the error's own headers.
    const hooked = (error as unknown as Record<symbol, Headers | undefined>)[ERROR_HEADERS];
    const headers = new Headers(hooked ?? error.headers);
    const location = headers.get("location") ?? "";
    const named = new URL(location, ctx.auth.publicOrigin).searchParams.get("error") ?? undefined;
    return { error: named, cookies: authCookies(headers) };
  }
  return { error: "no_redirect", cookies: [] };
}

function reasonOf(cell: SocialCell, error: string): Reason {
  if (cell.enforced) return "sso_required";
  if (cell.unverified) return "unverified";
  if (cell.addressRefused) return "address_refused";
  if (error === "unable_to_create_user" && cell.email !== undefined && !cell.open) return "closed";
  return LIBRARY_ERRORS[error] ?? "provider_refused";
}

// The row comes first: no cookie leaves for a sign-in that has no audit row, and a session made for it is removed.
async function finishSignIn(ctx: Ctx, provider: SocialId, cell: SocialCell, cookies: string[]) {
  const created = await sessionAfter(ctx, cookies);
  if (!created) throw new Refusal("internal_error", "the provider sign-in's session could not be read back");
  try {
    const way = [created.userId, provider, cell.accountId];
    if (!(await sessionStands(ctx.auth, created, LINKED_ACCOUNT, way)))
      return refuseAnswer(ctx, provider, "provider_refused");
    await audit(ctx, "auth.sign_in", created.userId, "social", provider);
    if (cell.linked) await audit(ctx, "auth.social_link", created.userId, "social", provider);
    const earlier = (await ctx.auth.resolveSession(ctx.c.req.raw.headers))?.session;
    if (earlier && earlier.id !== created.id) await revokeSession(ctx.auth, earlier, earlier.id);
    const known = await ctx.auth.knownBrowsers.remember(created.userId);
    return sendTo(ctx, DONE_PATH, [...cookies, known]);
  } catch (error) {
    await revokeSession(ctx.auth, created, created.id);
    throw error;
  }
}

async function finishLink(ctx: Ctx, provider: SocialId, cell: SocialCell, cookies: string[]) {
  const browser = (await ctx.auth.resolveSession(ctx.c.req.raw.headers))?.session;
  if (cell.linked && browser) await audit(ctx, "auth.social_link", browser.userId, "social", provider);
  return sendTo(ctx, DONE_PATH, cookies);
}

async function complete(ctx: Ctx, provider: SocialId): Promise<Response> {
  const cell = newSocialCell();
  const returned = await runLibraryCallback(ctx, provider, cell);
  if (cell.twoFactor) {
    // No sign-in happened yet, but the provider is already attached to the account.
    if (cell.linkedUserId !== undefined) {
      await audit(ctx, "auth.social_link", cell.linkedUserId, "social", provider);
    }
    return sendTo(ctx, MFA_PATH, withoutSession(returned.cookies));
  }
  if (returned.error !== undefined) {
    return refuseAnswer(ctx, provider, reasonOf(cell, returned.error), returned.cookies);
  }
  if (liveSessionCookie(returned.cookies)) return finishSignIn(ctx, provider, cell, returned.cookies);
  return finishLink(ctx, provider, cell, returned.cookies);
}

const callback: Handler = async (ctx) => {
  try {
    await ctx.auth.throttle.spendIp("login_ip", ctx.ip);
    await ctx.auth.social.refresh();
    const provider = ctx.c.req.param("id") ?? "";
    if (!configured(ctx, provider)) return refuse(ctx, "provider_refused");
    return await complete(ctx, provider);
  } catch (error) {
    if (error instanceof Refusal && error.code === "too_many_requests") return refuse(ctx, "throttled");
    // The browser is on a provider's redirect: a JSON error would strand it, so every other failure is a return too.
    if (!(error instanceof Refusal && error.code === "service_unavailable") && !isUnavailable(error)) {
      ctx.auth.logger.error({ event: "social_callback_failed", err: error }, "the provider sign-in failed");
    }
    return refuse(ctx, "unavailable");
  }
};

export const SOCIAL_HANDLERS: Readonly<Record<string, Handler>> = {
  [`GET ${AUTH_BASE}/social/providers`]: providers,
  [`POST ${AUTH_BASE}/social/start`]: start,
  [`POST ${AUTH_BASE}/social/link`]: link,
  [`POST ${AUTH_BASE}/social/unlink`]: unlink,
  [`GET ${AUTH_BASE}/social/accounts`]: accounts,
  [`GET ${AUTH_BASE}/callback/{id}`]: callback,
};
