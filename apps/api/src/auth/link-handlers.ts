import { randomBytes } from "node:crypto";
import { Refusal } from "../errors/refusal.js";
import { requireMail } from "../mail/configured.js";
import { requestLocale } from "../mail/templates.js";
import { authCookies, cookieValue, LINK_NONCE_COOKIE, liveSessionCookie } from "./cookie.js";
import { refusalFromLinkError, refusalFromThrown } from "./error-map.js";
import { audit, type Ctx, type Handler, libraryHeaders, respond, sessionAfter, text } from "./forward.js";
import { MAGIC_LINK_SECONDS, withNonce } from "./magic-link.js";
import { AUTH_BASE } from "./paths.js";
import { revokeSession } from "./sessions.js";
import { announceBreakGlass, refuseIfEnforced } from "./sso/enforcement.js";

const NONCE_BYTES = 24;

const nonceLine = (value: string, seconds: number): string =>
  `${LINK_NONCE_COOKIE}=${value}; Max-Age=${seconds}; Path=/; HttpOnly; Secure; SameSite=Lax`;
const nonceCookie = (nonce: string): string => nonceLine(nonce, MAGIC_LINK_SECONDS);
const clearedNonce = nonceLine("", 0);

// The answer is the same for every address, so it never says whether an account exists. A known address gets the
// link and an unknown one gets a notice, which is the same work. A second request from the same browser replaces
// the nonce, so the link of the first one stops working.
const requestLink: Handler = async (ctx) => {
  requireMail(ctx.auth);
  const email = text(ctx, "email").toLowerCase();
  await ctx.auth.throttle.spend("magic_link_send_email", email);
  await ctx.auth.throttle.spendIp("magic_link_send_ip", ctx.ip);
  await refuseIfEnforced(ctx, email);
  const nonce = randomBytes(NONCE_BYTES).toString("base64url");
  try {
    await mailFor(ctx, email, nonce);
  } catch (error) {
    throw refusalFromThrown(error);
  }
  return respond(ctx.c, { status: true }, [nonceCookie(nonce)]);
};

// A link signs in only a verified account: for an unverified one the mail is the verification link, so a mailbox
// proof never replaces the account's password or sessions, and an unknown address is told there is no account.
async function mailFor(ctx: Ctx, email: string, nonce: string): Promise<void> {
  const context = await ctx.auth.library.$context;
  const found = await context.internalAdapter.findUserByEmail(email);
  if (!found) return ctx.auth.notifyNoAccount(email, requestLocale(ctx.c.req.raw.headers));
  if (!found.user.emailVerified) {
    const headers = libraryHeaders(ctx);
    // The mail callback reads the language from a request, which an in-process call has only when given one.
    const request = new Request(ctx.c.req.url, { method: "POST", headers });
    await ctx.auth.library.api.sendVerificationEmail({ body: { email }, headers, request });
    return;
  }
  await withNonce(nonce, () =>
    ctx.auth.library.api.signInMagicLink({ body: { email }, headers: libraryHeaders(ctx) }),
  );
}

// Only this POST consumes a link, and only from the browser that holds the nonce: a scanner that opens the mailed
// page has no cookie, so its POST spends only the guess bucket and burns no link. The library's verify runs in
// process with no callback address, so it answers JSON and never redirects.
const confirmLink: Handler = async (ctx) => {
  await ctx.auth.throttle.spendIp("magic_link_guess_ip", ctx.ip);
  const nonce = cookieValue(ctx.c.req.raw.headers, LINK_NONCE_COOKIE);
  if (nonce === undefined) {
    throw new Refusal("link_unusable", "the link was opened in another browser", {
      details: { reason: "no_nonce" },
    });
  }
  const existing = (await ctx.auth.resolveSession(ctx.c.req.raw.headers))?.session ?? null;
  const { headers, response } = await withNonce(nonce, () =>
    ctx.auth.library.api.magicLinkVerify({
      query: { token: text(ctx, "token") },
      headers: libraryHeaders(ctx),
      returnHeaders: true,
    }),
  ).catch((error: unknown) => {
    throw refusalFromLinkError(error);
  });
  const cookies = [...authCookies(headers), clearedNonce];
  if ("twoFactorRedirect" in response) {
    // The challenge answer never carries a live session, whatever the library set before the hook swapped it.
    const challenge = cookies.filter((line) => liveSessionCookie([line]) === undefined);
    return respond(ctx.c, { twoFactorRedirect: true }, challenge);
  }
  try {
    const created = await sessionAfter(ctx, cookies);
    if (!created) throw new Refusal("internal_error", "the link's session could not be read back");
    // A link sent before the domain was enforced is spent here and makes no session.
    await refuseIfEnforced(ctx, created.email);
    // The row comes first: no cookie leaves for a sign-in that has no audit row.
    await audit(ctx, "auth.sign_in", created.userId, "magic_link");
    await announceBreakGlass(ctx, created.email);
    if (existing) await revokeSession(ctx.auth, existing, existing.id);
    const known = await ctx.auth.knownBrowsers.remember(created.userId);
    const { name, email, emailVerified } = response.user;
    const user = { id: created.userId, name, email, emailVerified };
    return respond(ctx.c, { user }, [...cookies, known]);
  } catch (error) {
    // The link is spent and no cookie will reach the browser, so the session it made must not outlive the answer.
    await (await ctx.auth.library.$context).internalAdapter.deleteSession(response.token);
    throw error;
  }
};

export const LINK_HANDLERS: Readonly<Record<string, Handler>> = {
  [`POST ${AUTH_BASE}/sign-in/magic-link`]: requestLink,
  [`POST ${AUTH_BASE}/magic-link/confirm`]: confirmLink,
};
