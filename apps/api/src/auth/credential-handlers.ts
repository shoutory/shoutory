import { Refusal } from "../errors/refusal.js";
import { requireMail } from "../mail/configured.js";
import type { AccountSecurityEvent } from "../mail/templates.js";
import { mailChoosePassword } from "./choose-password.js";
import { challengeOf, liveSessionCookie } from "./cookie.js";
import { audit, type Ctx, forward, type Handler, pass, respond, sessionAfter, text } from "./forward.js";
import { AUTH_BASE } from "./paths.js";
import type { AuthSession } from "./session-check.js";
import { revokeOtherSessions, revokeSession, SAME_FACTOR, sessionStands } from "./sessions.js";
import { announceBreakGlass, keepLastBreakGlass, refuseIfEnforced } from "./sso/enforcement.js";
import { dropPending, findPending, type Pending, settle } from "./sso/settle.js";
import { mailStep } from "./verification-mail.js";

/**
 * Every check of the session holder's password spends a login bucket keyed by the user id and refunds it on success.
 * The sign-in bucket is keyed by the address, so an anonymous caller emptying it cannot refuse a signed-in user.
 */
const guarded =
  (inner: Handler): Handler =>
  async (ctx) => {
    const { userId } = ctx.c.get("session");
    await ctx.auth.throttle.spend("login_account", userId);
    const answer = await inner(ctx);
    await ctx.auth.throttle.refundAccount(userId);
    return answer;
  };

const verifyPassword = guarded(async (ctx) => {
  const answer = await pass(ctx);
  const session = ctx.c.get("session");
  await audit(ctx, "auth.step_up", session.userId, "password");
  await ctx.auth.stepUp.record(session, "password");
  return answer;
});

/**
 * The change is told after it has happened. A mail that cannot be queued is logged and never undoes the change or
 * fails the request: the factor is already changed, and a refused answer would leave the person unsure of it.
 */
async function tell(
  ctx: Ctx,
  who: { readonly userId: string; readonly email: string },
  event: AccountSecurityEvent,
): Promise<void> {
  try {
    await ctx.auth.notifyAccountSecurity(who.userId, who.email, event);
  } catch (error) {
    ctx.auth.logger.error(
      { event: "account_security_mail_failed", change: event, reason: (error as Error).name },
      "the account security mail was not queued",
    );
  }
}

const secondFactorChange = (event: AccountSecurityEvent | null) =>
  guarded(async (ctx) => {
    const { data, cookies } = await forward(ctx);
    const current = await sessionAfter(ctx, cookies);
    if (current) await revokeOtherSessions(ctx.auth, current);
    if (event) await tell(ctx, ctx.c.get("session"), event);
    return respond(ctx.c, data, cookies);
  });

const disableChange = secondFactorChange("factor_removed");
const secondFactorDisable: Handler = (ctx) =>
  keepLastBreakGlass(ctx, ctx.c.get("session").userId, () => disableChange(ctx));

const backupCodesChange = guarded(async (ctx) => {
  const answer = await pass(ctx);
  await tell(ctx, ctx.c.get("session"), "recovery_codes_regenerated");
  return answer;
});

// The factor of whoever the challenge names, read before the library checks the code against it.
async function factorOfChallenge(ctx: Ctx): Promise<string | undefined> {
  const challenge = challengeOf(ctx.c.req.raw.headers);
  if (challenge === undefined) return undefined;
  const context = await ctx.auth.library.$context;
  const row = await context.internalAdapter.findVerificationValue(challenge);
  if (!row) return undefined;
  const found = await ctx.auth.sso.pool.query<{ id: string }>(
    "SELECT id FROM auth.two_factor WHERE user_id = $1",
    [row.value],
  );
  return found.rows[0]?.id;
}

// A code that signed the person in makes the browser known.
async function afterLiveCode(ctx: Ctx, userId: string, hadSession: boolean, cookies: string[]) {
  if (!hadSession) cookies.push(await ctx.auth.knownBrowsers.remember(userId));
}

/**
 * A code of the second factor. With no live session it completes a sign-in. With one, the library lets the session win
 * over a leftover challenge cookie, so the code only proves identity again. The audit row comes before the step-up
 * record, and a backup code records `backup_code`, so a person without the device can still step up.
 */
const secondFactorCode =
  (method: "totp" | "backup_code"): Handler =>
  async (ctx: Ctx) => {
    const before = (await ctx.auth.resolveSession(ctx.c.req.raw.headers))?.session ?? null;
    const hadSession = before !== null;
    const signingIn = hadSession
      ? undefined
      : { pending: await findPending(ctx), factor: await factorOfChallenge(ctx) };
    const { data, cookies } = await forward(ctx);
    const session = await sessionAfter(ctx, cookies);
    if (session) {
      if (signingIn) await completeSignIn(ctx, session, signingIn.pending, signingIn.factor);
      await noteFactorUse(ctx, method, before, session);
      await audit(ctx, hadSession ? "auth.step_up" : "auth.sign_in", session.userId, method);
      await ctx.auth.stepUp.record(session, method);
      if (liveSessionCookie(cookies)) await afterLiveCode(ctx, session.userId, hadSession, cookies);
    }
    return respond(ctx.c, data, cookies);
  };

// The first code activates the second factor and swaps the session: every other one, one opened while the secret was
// being set up included, ends with the old one (a privilege change renews the sessions).
async function noteFactorUse(
  ctx: Ctx,
  method: "totp" | "backup_code",
  before: AuthSession | null,
  session: AuthSession,
): Promise<void> {
  if (method === "totp" && before && !before.twoFactorEnabled) {
    await revokeOtherSessions(ctx.auth, session);
    await tell(ctx, session, "factor_added");
  }
  if (method === "backup_code") await tell(ctx, session, "recovery_code_used");
}

async function completeSignIn(
  ctx: Ctx,
  session: AuthSession,
  pending: Pending | undefined,
  factor: string | undefined,
): Promise<void> {
  if (!(await sessionStands(ctx.auth, session, SAME_FACTOR, [factor, session.userId]))) {
    throw new Refusal("invalid_credentials", "the second factor was removed during the check");
  }
  await settleSignIn(ctx, session, pending);
}

// A second-factor sign-in is the last step of a password sign-in: a domain enforced since the first step makes no
// session, and a break-glass Owner who got in is announced.
async function settleSignIn(ctx: Ctx, session: AuthSession, pending: Pending | undefined): Promise<void> {
  try {
    if (pending) await finishCompanySignIn(ctx, session, pending);
    else await refuseIfEnforced(ctx, session.email);
  } catch (error) {
    await revokeSession(ctx.auth, session, session.id);
    throw error;
  }
  if (!pending) await announceBreakGlass(ctx, session.email);
}

// The provider already vouched for the person and the domain rules were applied when it answered, so enforcement is
// not asked again here; the session is registered, then the identity and the role are written.
async function finishCompanySignIn(ctx: Ctx, session: AuthSession, pending: Pending): Promise<void> {
  try {
    await settle(ctx, pending.settling, session.userId, session.id);
  } catch (error) {
    ctx.auth.logger.warn({ event: "sso_sign_in_refused", err: error }, "the company sign-in left no session");
    throw new Refusal("forbidden", "the company sign-in could not be completed");
  } finally {
    await dropPending(ctx, pending);
  }
  if (pending.settling.decision?.outcome === "link") await audit(ctx, "auth.sso_link", session.userId, "sso");
}

/** The answer of a password write also makes this browser known again, as the write forgot every browser. */
async function remembered(ctx: Ctx, answer: Response, userId: string): Promise<Response> {
  answer.headers.append("set-cookie", await ctx.auth.knownBrowsers.remember(userId));
  return answer;
}

const changePassword = guarded(async (ctx) => {
  const outcome = await ctx.auth.passwords.screen(text(ctx, "newPassword"));
  const answer = await pass(ctx);
  const { userId } = ctx.c.get("session");
  await ctx.auth.passwords.settle(userId, outcome);
  return remembered(ctx, answer, userId);
});

/** One answer for a known and an unknown email: both spend the same buckets and get the same words. */
const requestReset: Handler = async (ctx) => {
  requireMail(ctx.auth);
  const email = text(ctx, "email").toLowerCase();
  await ctx.auth.throttle.spend("password_reset", email);
  await ctx.auth.throttle.spendIp("password_reset", ctx.ip);
  const context = await ctx.auth.library.$context;
  const found = await context.internalAdapter.findUserByEmail(email);
  // A reset would leave whatever a stranger set up in an account nobody confirmed.
  await mailStep(ctx, () =>
    !found || found.user.emailVerified ? pass(ctx) : mailChoosePassword(ctx, found.user),
  );
  return respond(ctx.c, { status: true }, []);
};

const resetPassword: Handler = async (ctx) => {
  await ctx.auth.throttle.spendIp("link_confirm", ctx.ip);
  // The token is looked up first: a link that is unknown, used or expired is `link_unusable` whatever the new
  // password is, never reported as a refused password. It names the user, and the library consumes it, so the user is
  // read here too.
  const context = await ctx.auth.library.$context;
  const token = await context.internalAdapter.findVerificationValue(`reset-password:${text(ctx, "token")}`);
  if (!token || token.expiresAt < new Date())
    throw new Refusal("link_unusable", "the reset link is unusable");
  const user = await context.internalAdapter.findUserById(token.value);
  // The link stays unspent: a person of an enforced domain has no password to set.
  if (user) await refuseIfEnforced(ctx, user.email);
  const outcome = await ctx.auth.passwords.screen(text(ctx, "newPassword"));
  const answer = await pass(ctx);
  await ctx.auth.passwords.settle(token.value, outcome);
  // A completed recovery unlocks the address, as the sign-in bucket's lockout would otherwise outlast it.
  if (user) await ctx.auth.throttle.refundAccount(user.email);
  return user ? remembered(ctx, answer, user.id) : answer;
};

export const CREDENTIAL_HANDLERS: Readonly<Record<string, Handler>> = {
  [`POST ${AUTH_BASE}/verify-password`]: verifyPassword,
  [`POST ${AUTH_BASE}/change-password`]: changePassword,
  [`POST ${AUTH_BASE}/request-password-reset`]: requestReset,
  [`POST ${AUTH_BASE}/reset-password`]: resetPassword,
  [`POST ${AUTH_BASE}/two-factor/enable`]: secondFactorChange(null),
  [`POST ${AUTH_BASE}/two-factor/disable`]: secondFactorDisable,
  [`POST ${AUTH_BASE}/two-factor/get-totp-uri`]: guarded(pass),
  [`POST ${AUTH_BASE}/two-factor/generate-backup-codes`]: backupCodesChange,
  [`POST ${AUTH_BASE}/two-factor/verify-totp`]: secondFactorCode("totp"),
  [`POST ${AUTH_BASE}/two-factor/verify-backup-code`]: secondFactorCode("backup_code"),
};
