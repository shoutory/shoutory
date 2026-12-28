import { z } from "zod";
import { Refusal } from "../errors/refusal.js";
import { type App, defineRoute } from "../http/define-route.js";
import { requireMail } from "../mail/configured.js";
import { requestLocale } from "../mail/templates.js";
import { ADMIN_LINK_HANDLERS } from "./admin-link.js";
import type { AuthService } from "./auth.js";
import { avatarAtOf } from "./avatar.js";
import { CHOOSE_PASSWORD_HANDLERS } from "./choose-password.js";
import { liveSessionCookie } from "./cookie.js";
import { CREDENTIAL_HANDLERS } from "./credential-handlers.js";
import { cancelPending, EMAIL_CHANGE_HANDLERS } from "./email-change.js";
import { refusalFromLinkError } from "./error-map.js";
import {
  audit,
  type Ctx,
  forward,
  type Handler,
  pass,
  respond,
  sessionAfter,
  text,
  userIdByEmail,
} from "./forward.js";
import { INVITATION_JOIN_HANDLERS, standingInvitation } from "./invitation-join.js";
import { INVITATION_PEEK_HANDLERS } from "./invitation-peek.js";
import { LINK_HANDLERS } from "./link-handlers.js";
import { registrationBody } from "./oauth-provider/dcr.js";
import { DEVICE_DECISION_HANDLERS } from "./oauth-provider/device-decision.js";
import { DEVICE_HANDLERS } from "./oauth-provider/device-handlers.js";
import { FORM_BODY_BYTES, OAUTH_HANDLERS } from "./oauth-provider/handlers.js";
import { AUTH_BASE, AUTH_PATHS, type AuthPath } from "./paths.js";
import { listSessions, revokeOtherSessions, revokeSession } from "./sessions.js";
import { allowSignup } from "./signup-gate.js";
import { SOCIAL_HANDLERS } from "./social-handlers.js";
import { announceBreakGlass, refuseIfEnforced } from "./sso/enforcement.js";
import { SSO_HANDLERS, ssoCallback } from "./sso/handlers.js";
import { resendVerification } from "./verification-mail.js";

/**
 * A closed instance without an invitation for the address: the same throttles, password screen and one password hash
 * as an allowed sign-up, nothing created, one mail to the address, and the allowed sign-up's answer, so neither the
 * answer nor its timing tells an invitation or an account from nothing.
 */
async function answerClosed(ctx: Ctx, email: string): Promise<Response> {
  const context = await ctx.auth.library.$context;
  await context.password.hash(text(ctx, "password"));
  await ctx.auth.notifySignupClosed(email, requestLocale(ctx.c.req.raw.headers));
  return respond(ctx.c, { user: { name: text(ctx, "name"), email, emailVerified: false } }, []);
}

// An invited address has a limit of its own, so that others behind the same network cannot use up its sign-up.
async function spendSignUp(ctx: Ctx, email: string, token: unknown): Promise<void> {
  const invitation = typeof token === "string" ? await standingInvitation(ctx, token, email) : null;
  if (invitation) {
    await ctx.auth.throttle.spend("signup_invited", invitation.toString("hex"));
    return;
  }
  await ctx.auth.throttle.spend("verification_resend", email);
  await ctx.auth.throttle.spendIp("verification_resend", ctx.ip);
}

const signUp: Handler = async (ctx) => {
  requireMail(ctx.auth);
  const email = text(ctx, "email").toLowerCase();
  const { invitation_token: token, ...body } = ctx.body;
  await spendSignUp(ctx, email, token);
  const outcome = await ctx.auth.passwords.screen(text(ctx, "password"));
  if (!(await ctx.auth.signupGate(email))) return answerClosed(ctx, email);
  const answer = await allowSignup(email, () => pass({ ...ctx, body }));
  // An outage marks the new user for a re-check at the next sign-in. An existing email has no new password and
  // is marked as well: the extra check costs it nothing.
  const userId = outcome === "unavailable" ? await userIdByEmail(ctx, email) : undefined;
  if (userId) await ctx.auth.passwords.settle(userId, outcome);
  return answer;
};

/** A locked or unknown account pays for one password hash too, so no answer or timing tells the three failures apart. */
async function refuseLocked(ctx: Ctx): Promise<never> {
  const context = await ctx.auth.library.$context;
  await context.password.hash(text(ctx, "password"));
  throw new Refusal("invalid_credentials", "the account bucket is empty");
}

async function refuseBreached(ctx: Ctx, cookies: readonly string[]): Promise<never> {
  return refuseSignIn(
    ctx,
    cookies,
    new Refusal("password_reset_required", "the password is in a breach list"),
  );
}

/**
 * Takes one try for this attempt, from the known browser's own bucket or else the account's, and answers what gives
 * that bucket back; nothing when it is empty.
 */
async function takeTry(ctx: Ctx, email: string): Promise<(() => Promise<void>) | undefined> {
  const { throttle, knownBrowsers } = ctx.auth;
  const nonce = await knownBrowsers.recognise(email, ctx.c.req.raw.headers);
  if (nonce === undefined) {
    return (await throttle.tryAccount(email)) ? () => throttle.refundAccount(email) : undefined;
  }
  return (await throttle.tryTake("login_known", nonce)) ? () => throttle.refundKnown(nonce) : undefined;
}

const STORED_HASH = `SELECT a.password FROM auth."user" AS u
  JOIN auth.account AS a ON a.user_id = u.id AND a.provider_id = 'credential' WHERE u.email = $1`;

// One query whether or not the address has an account, so it tells the two apart by no timing.
const storedHash = async (ctx: Ctx, email: string): Promise<string | undefined> =>
  (await ctx.auth.sso.pool.query<{ password: string }>(STORED_HASH, [email.toLowerCase()])).rows[0]?.password;

/** Ends the session the library just made for this sign-in, if it made one, and refuses with `refusal`. */
async function refuseSignIn(ctx: Ctx, cookies: readonly string[], refusal: Refusal): Promise<never> {
  if (liveSessionCookie(cookies)) {
    const created = await sessionAfter(ctx, cookies);
    if (created) await revokeSession(ctx.auth, created, created.id);
  }
  throw refusal;
}

const signIn: Handler = async (ctx) => {
  const email = text(ctx, "email");
  await ctx.auth.throttle.spendIp("login_ip", ctx.ip);
  await refuseIfEnforced(ctx, email);
  const giveBack = await takeTry(ctx, email);
  if (!giveBack) return refuseLocked(ctx);
  const checked = await storedHash(ctx, email);
  const { data, cookies } = await forward(ctx);
  // The library checked the password before it wrote the session. An account taken over, or a password changed, in
  // between leaves that session to whoever held the old one, so it ends here and the try stays spent.
  // The second read cannot run ahead of a take-over that missed this session: once the session is written, the
  // library's session hook updates the person's row (`app.user_sign_in_note`), which waits for the take-over to commit.
  if (checked === undefined || (await storedHash(ctx, email)) !== checked) {
    return refuseSignIn(
      ctx,
      cookies,
      new Refusal("invalid_credentials", "the password changed during the check"),
    );
  }
  await giveBack();
  const userId = (data.user as { id: string } | undefined)?.id ?? (await userIdByEmail(ctx, email));
  if (userId && (await ctx.auth.passwords.recheckHit(userId, text(ctx, "password")))) {
    return refuseBreached(ctx, cookies);
  }
  if (data.twoFactorRedirect) return respond(ctx.c, data, cookies);
  const created = await sessionAfter(ctx, cookies);
  if (created) {
    // The row comes first: no cookie leaves and no step-up is recorded for a sign-in that has no audit row.
    await audit(ctx, "auth.sign_in", created.userId, "password");
    await announceBreakGlass(ctx, email);
    await ctx.auth.stepUp.record(created, "password");
    cookies.push(await ctx.auth.knownBrowsers.remember(created.userId));
  }
  return respond(ctx.c, data, cookies);
};

const verifyEmail: Handler = async (ctx) => {
  await ctx.auth.throttle.spendIp("link_confirm", ctx.ip);
  try {
    // In process with no request: the library's origin check, which guards only its router, is not run.
    await ctx.auth.library.api.verifyEmail({ query: { token: text(ctx, "token") } });
  } catch (error) {
    throw refusalFromLinkError(error);
  }
  return respond(ctx.c, { data: { verified: true } }, []);
};

const getSession: Handler = async (ctx) => {
  const { id, userId, name, email, emailVerified, expiresAt } = ctx.c.get("session");
  if (!ctx.inUserTx) throw new Error("get-session runs with a session");
  const own = await ctx.inUserTx(async (tx) => ({
    avatarAt: await avatarAtOf(tx, userId),
    // Null until the person chooses one: the web then keeps the language of the browser.
    locale: (await tx.query<{ locale: string | null }>("SELECT app.chosen_locale_of() AS locale")).rows[0]
      ?.locale,
  }));
  return respond(
    ctx.c,
    { data: { session: { id, expiresAt }, user: { id: userId, name, email, emailVerified, ...own } } },
    [],
  );
};

// The caller's own name and nothing else: the id comes from the session, never from the body.
const profile: Handler = async (ctx) => {
  const name = text(ctx, "name");
  const context = await ctx.auth.library.$context;
  await context.internalAdapter.updateUser(ctx.c.get("session").userId, { name });
  return respond(ctx.c, { data: { name } }, []);
};

// Whether the second factor is on and how many recovery codes are left. The count is all that leaves: no HTTP route
// of ours shows a code, and the library's own view route is server-only.
const twoFactorStatus: Handler = async (ctx) => {
  const { userId } = ctx.c.get("session");
  const context = await ctx.auth.library.$context;
  const user = await context.adapter.findOne<{ twoFactorEnabled?: boolean | null }>({
    model: "user",
    where: [{ field: "id", value: userId }],
  });
  const enabled = user?.twoFactorEnabled === true;
  const codes = enabled ? await ctx.auth.library.api.viewBackupCodes({ body: { userId } }) : null;
  return respond(ctx.c, { data: { enabled, recovery_codes_left: codes?.backupCodes.length ?? null } }, []);
};

const sessions: Handler = async (ctx) =>
  respond(ctx.c, { data: await listSessions(ctx.auth, ctx.c.get("session")) }, []);

const revoke: Handler = async (ctx) => {
  await revokeSession(ctx.auth, ctx.c.get("session"), text(ctx, "id"));
  return respond(ctx.c, { data: { revoked: true } }, []);
};

const revokeOthers: Handler = async (ctx) => {
  const session = ctx.c.get("session");
  await revokeOtherSessions(ctx.auth, session);
  await cancelPending(ctx, session.userId);
  const known = await ctx.auth.knownBrowsers.forgetOthers(session.userId, ctx.c.req.raw.headers);
  return respond(ctx.c, { data: { revoked: true } }, known === undefined ? [] : [known]);
};

// One return address for every provider: the company sign-in has its own steps after the library's.
const CALLBACK = `GET ${AUTH_BASE}/callback/{id}`;
const callback: Handler = (ctx) =>
  ctx.c.req.param("id") === "sso" ? ssoCallback(ctx) : (SOCIAL_HANDLERS[CALLBACK] as Handler)(ctx);

const HANDLERS: Readonly<Record<string, Handler>> = {
  ...ADMIN_LINK_HANDLERS,
  ...CHOOSE_PASSWORD_HANDLERS,
  ...CREDENTIAL_HANDLERS,
  ...EMAIL_CHANGE_HANDLERS,
  ...INVITATION_JOIN_HANDLERS,
  ...INVITATION_PEEK_HANDLERS,
  ...LINK_HANDLERS,
  ...SOCIAL_HANDLERS,
  ...SSO_HANDLERS,
  ...OAUTH_HANDLERS,
  ...DEVICE_HANDLERS,
  ...DEVICE_DECISION_HANDLERS,
  [CALLBACK]: callback,
  [`POST ${AUTH_BASE}/sign-up/email`]: signUp,
  [`POST ${AUTH_BASE}/sign-in/email`]: signIn,
  [`POST ${AUTH_BASE}/sign-out`]: pass,
  [`POST ${AUTH_BASE}/send-verification-email`]: resendVerification,
  [`POST ${AUTH_BASE}/verify-email`]: verifyEmail,
  [`GET ${AUTH_BASE}/get-session`]: getSession,
  [`POST ${AUTH_BASE}/profile`]: profile,
  [`GET ${AUTH_BASE}/two-factor/status`]: twoFactorStatus,
  [`GET ${AUTH_BASE}/sessions`]: sessions,
  [`POST ${AUTH_BASE}/sessions/revoke`]: revoke,
  [`POST ${AUTH_BASE}/sessions/revoke-others`]: revokeOthers,
};

// A program's call carries no cookie, so it has no CSRF check: a form for the token endpoint, JSON for registration.
const programBodyOf = (auth: AuthService, row: AuthPath) => {
  if (row.form) return { csrf: "none", formBody: { maxBytes: FORM_BODY_BYTES } } as const;
  if (row.json) return { csrf: "none", jsonBody: registrationBody(auth) } as const;
  return {};
};

export function registerAuthRoutes(app: App, auth: AuthService): void {
  for (const row of AUTH_PATHS) {
    const handler = HANDLERS[`${row.method} ${row.path}`];
    if (!handler) throw new Error(`no handler for ${row.method} ${row.path}`);
    defineRoute(app, {
      method: row.method === "GET" ? "get" : "post",
      path: row.path,
      policy: row.policy,
      access: row.policy === "public" ? "none" : "user",
      cookieOnly: true,
      ...(row.looseQuery ? { looseQuery: true, query: z.object({}) } : {}),
      ...programBodyOf(auth, row),
      ...(row.path.includes("{id}") ? { params: z.strictObject({ id: z.string().max(32) }) } : {}),
      ...(row.body ? { body: row.body } : {}),
      handler: ({ body, c, clientAddress, inUserTx }) =>
        handler({ auth, row, body: (body ?? {}) as Record<string, unknown>, c, ip: clientAddress, inUserTx }),
    });
  }
}
