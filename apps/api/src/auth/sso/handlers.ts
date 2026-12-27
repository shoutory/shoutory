import { isAPIError } from "better-auth/api";
import { Refusal } from "../../errors/refusal.js";
import { authCookies, liveSessionCookie } from "../cookie.js";
import { SUSPENDED_CODE } from "../error-map.js";
import { audit, type Ctx, type Handler, libraryHeaders, respond, sessionAfter, text } from "../forward.js";
import { AUTH_BASE } from "../paths.js";
import { LINKED_ACCOUNT, revokeSession, sessionStands } from "../sessions.js";
import { newSocialCell, type SocialCell, withSocialCell } from "../social.js";
import { callbackQuery, ERROR_HEADERS, sendTo, withoutSession } from "../social-handlers.js";
import { newSsoCell, type SsoCell, type SsoFailure, withSsoCell } from "./cell.js";
import { emailDomain } from "./domains.js";
import { keepPending, settle } from "./settle.js";

const DONE_PATH = "/sso/done";
const FAILED_PATH = "/sso/error";
const MFA_PATH = "/mfa";

// The library's own error words, in the words the browser is sent back with; an unknown one is the provider's refusal.
const LIBRARY_ERRORS: Readonly<Record<string, SsoFailure>> = {
  state_mismatch: "link_expired",
  state_not_found: "link_expired",
  state_invalid: "link_expired",
  no_code: "provider_refused",
  account_not_linked: "no_access",
  unable_to_link_account: "no_access",
  unable_to_create_user: "no_access",
  email_does_not_match: "no_access",
  [SUSPENDED_CODE]: "account_suspended",
};

const refuse = (ctx: Ctx, reason: SsoFailure, cookies: readonly string[] = []): Response =>
  sendTo(ctx, FAILED_PATH, withoutSession(cookies), reason);

// A provider's answer that is refused leaves one line, with the finer word of the step where one refused:
// closed words only, never anything the provider or person sent.
function refuseAnswer(ctx: Ctx, cell: SsoCell, reason: SsoFailure, cookies: readonly string[] = []) {
  const line = { event: "sso_sign_in_refused", provider: "sso", reason: cell.refusal ?? reason };
  ctx.auth.logger.warn(line, "the company sign-in was refused");
  return refuse(ctx, reason, cookies);
}

async function providerFor(ctx: Ctx, email: string): Promise<string | undefined> {
  const domain = emailDomain(email);
  if (domain === undefined) return undefined;
  const found = await ctx.auth.sso.pool.query<{ id: string | null }>(
    "SELECT app.sso_provider_for_domain($1) AS id",
    [domain],
  );
  return found.rows[0]?.id ?? undefined;
}

const discoverHandler: Handler = async (ctx) => {
  await ctx.auth.throttle.spendIp("sso_discover_ip", ctx.ip);
  const domain = emailDomain(text(ctx, "email"));
  const found =
    domain === undefined
      ? undefined
      : await ctx.auth.sso.pool.query<{ offered: boolean }>("SELECT app.sso_discover($1) AS offered", [
          domain,
        ]);
  return respond(ctx.c, { sso: found?.rows[0]?.offered === true }, []);
};

const startHandler: Handler = async (ctx) => {
  await ctx.auth.throttle.spendIp("sso_start_ip", ctx.ip);
  const providerId = await providerFor(ctx, text(ctx, "email"));
  if (providerId === undefined) throw new Refusal("not_found", "no company sign-in for this address");
  try {
    const { headers, response } = await withSsoCell(newSsoCell(providerId), () =>
      ctx.auth.library.api.signInSocial({
        body: {
          provider: "sso",
          callbackURL: DONE_PATH,
          errorCallbackURL: FAILED_PATH,
          disableRedirect: true,
        },
        headers: libraryHeaders(ctx),
        returnHeaders: true,
      }),
    );
    return respond(ctx.c, { url: response.url }, authCookies(headers));
  } catch (error) {
    if (error instanceof Refusal) throw error;
    ctx.auth.logger.error({ event: "sso_start_failed", err: error }, "the company sign-in could not start");
    throw new Refusal("service_unavailable", "the provider could not be reached");
  }
};

interface Returned {
  readonly error: string | undefined;
  readonly cookies: string[];
}

/** The library answers a callback with a redirect it throws; only its error word and our own cookies are read. */
async function runLibraryCallback(ctx: Ctx, cell: SsoCell, social: SocialCell): Promise<Returned> {
  const query = callbackQuery(ctx);
  cell.responseIssuer = query.iss;
  try {
    await withSocialCell(social, () =>
      withSsoCell(cell, () =>
        ctx.auth.library.api.callbackOAuth({
          params: { id: "sso" },
          query,
          headers: libraryHeaders(ctx),
          method: "GET",
        }),
      ),
    );
  } catch (error) {
    if (!isAPIError(error) || error.statusCode !== 302) throw error;
    const hooked = (error as unknown as Record<symbol, Headers | undefined>)[ERROR_HEADERS];
    const headers = new Headers(hooked ?? error.headers);
    const location = headers.get("location") ?? "";
    const named = new URL(location, ctx.auth.publicOrigin).searchParams.get("error") ?? undefined;
    return { error: named, cookies: authCookies(headers) };
  }
  return { error: "no_redirect", cookies: [] };
}

const reasonOf = (cell: SsoCell, error: string): SsoFailure =>
  cell.failure ?? LIBRARY_ERRORS[error] ?? "provider_refused";

// The row comes first: no cookie leaves for a sign-in that has no audit row, and a session made for it is removed.
async function finishSignIn(ctx: Ctx, cell: SsoCell, cookies: string[]): Promise<Response> {
  const created = await sessionAfter(ctx, cookies);
  if (!created) throw new Refusal("internal_error", "the company sign-in's session could not be read back");
  try {
    const way = [created.userId, "sso", cell.accountKey];
    if (!(await sessionStands(ctx.auth, created, LINKED_ACCOUNT, way))) {
      return refuseAnswer(ctx, cell, "no_access");
    }
    await settle(ctx, cell, created.userId, created.id);
    await audit(ctx, "auth.sign_in", created.userId, "sso");
    if (cell.decision?.outcome === "link") await audit(ctx, "auth.sso_link", created.userId, "sso");
    const earlier = (await ctx.auth.resolveSession(ctx.c.req.raw.headers))?.session;
    if (earlier && earlier.id !== created.id) await revokeSession(ctx.auth, earlier, earlier.id);
    const known = await ctx.auth.knownBrowsers.remember(created.userId);
    return sendTo(ctx, DONE_PATH, [...cookies, known]);
  } catch (error) {
    await revokeSession(ctx.auth, created, created.id);
    ctx.auth.logger.warn({ event: "sso_sign_in_refused", err: error }, "the company sign-in left no session");
    return refuse(ctx, "no_access");
  }
}

async function challenge(ctx: Ctx, cell: SsoCell, social: SocialCell, cookies: string[]): Promise<Response> {
  try {
    if (social.challenge === undefined) throw new Error("the second factor set no challenge");
    await keepPending(ctx, cell, social.challenge);
  } catch (error) {
    ctx.auth.logger.warn({ event: "sso_sign_in_refused", err: error }, "the company sign-in left no session");
    return refuse(ctx, "no_access", cookies);
  }
  return sendTo(ctx, MFA_PATH, withoutSession(cookies));
}

export async function ssoCallback(ctx: Ctx): Promise<Response> {
  try {
    await ctx.auth.throttle.spendIp("login_ip", ctx.ip);
    const [cell, social] = [newSsoCell(), newSocialCell()];
    cell.caller = { requestId: ctx.c.get("requestId"), ipHmac: ctx.auth.ipHmac(ctx.ip) };
    const returned = await runLibraryCallback(ctx, cell, social);
    if (social.twoFactor) return await challenge(ctx, cell, social, returned.cookies);
    if (returned.error !== undefined) {
      return refuseAnswer(ctx, cell, reasonOf(cell, returned.error), returned.cookies);
    }
    if (!liveSessionCookie(returned.cookies)) return refuseAnswer(ctx, cell, "provider_refused");
    return await finishSignIn(ctx, cell, returned.cookies);
  } catch (error) {
    if (error instanceof Refusal && error.code === "too_many_requests") return refuse(ctx, "unavailable");
    ctx.auth.logger.error({ event: "sso_callback_failed", err: error }, "the company sign-in failed");
    return refuse(ctx, "unavailable");
  }
}

export const SSO_HANDLERS: Readonly<Record<string, Handler>> = {
  [`POST ${AUTH_BASE}/sso/discover`]: discoverHandler,
  [`POST ${AUTH_BASE}/sso/start`]: startHandler,
};
