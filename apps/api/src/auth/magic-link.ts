import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import type { SealedSecret } from "@shoutory/core/crypto";
import { pepperDigest } from "@shoutory/core/crypto/digest";
import { createAuthMiddleware } from "better-auth/api";
import { deleteSessionCookie } from "better-auth/cookies";
import { MAGIC_LINK_MINUTES } from "../mail/templates.js";
import { noteTwoFactor } from "./social.js";

export const MAGIC_LINK_SECONDS = MAGIC_LINK_MINUTES * 60;
const CHALLENGE_SECONDS = 10 * 60;
const VERIFY_PATH = "/magic-link/verify";
const CALLBACK_PATH = "/callback/:id";

// The browser that asked for a link holds a nonce in a cookie. The stored digest of the token covers the nonce, so
// another browser, or a mail scanner with no cookie, computes a different digest and finds no link.
const nonces = new AsyncLocalStorage<string>();

export const withNonce = <T>(nonce: string, run: () => Promise<T>): Promise<T> => nonces.run(nonce, run);

/** Refuses to hash outside a nonce scope, so no other caller can store or look up an unbound token. */
export function boundTokenDigest(pepper: SealedSecret, token: string): string {
  const nonce = nonces.getStore();
  if (nonce === undefined) throw new Error("a sign-in link token is hashed only with the browser's nonce");
  return pepperDigest(pepper, "magic_link_token", `${nonce}:${token}`);
}

/**
 * The second-factor plugin challenges only the password sign-in paths, so a verified link would give a full session
 * to an account that has a second factor. This swaps the new session for the same challenge the plugin sets: a
 * signed cookie and its two verification rows, which the code check then reads.
 */
export const linkSecondFactor = createAuthMiddleware(async (ctx) => {
  if (ctx.path !== VERIFY_PATH && ctx.path !== CALLBACK_PATH) return;
  const signedIn = ctx.context.newSession;
  if (!signedIn?.user.twoFactorEnabled) return;
  deleteSessionCookie(ctx, true);
  await ctx.context.internalAdapter.deleteSession(signedIn.session.token);
  ctx.context.setNewSession(null);
  const cookie = ctx.context.createAuthCookie("two_factor", { maxAge: CHALLENGE_SECONDS });
  const identifier = `2fa-${randomBytes(15).toString("base64url")}`;
  const expiresAt = new Date(Date.now() + CHALLENGE_SECONDS * 1000);
  await ctx.context.internalAdapter.createVerificationValue({
    value: signedIn.user.id,
    identifier,
    expiresAt,
  });
  await ctx.context.internalAdapter.createVerificationValue({
    value: "0",
    identifier: `2fa-attempts-${identifier}`,
    expiresAt,
  });
  await ctx.setSignedCookie(cookie.name, identifier, ctx.context.secret, cookie.attributes);
  // A provider callback answers with a redirect the handler builds, so it only learns the challenge was set.
  if (ctx.path === CALLBACK_PATH) {
    noteTwoFactor(identifier);
    return;
  }
  return ctx.json({ twoFactorRedirect: true });
});
