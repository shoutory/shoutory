import type { Context } from "hono";
import { cookieValue } from "../../auth/cookie.js";
import { Refusal } from "../../errors/refusal.js";
import type { AppEnv } from "../../http/define-route.js";
import { newNonce, nonceCookie, nonceMatches, PORTAL_NONCE_COOKIE } from "../../portal/session.js";

/** A POST that opens a link must echo the nonce its page set in a cookie, so a request forged elsewhere cannot. */
export function checkNonce(c: Context<AppEnv>, nonce: string | undefined): void {
  if (nonce === undefined || !nonceMatches(cookieValue(c.req.raw.headers, PORTAL_NONCE_COOKIE), nonce)) {
    throw new Refusal("link_unusable", "the request did not come from the page that was loaded", {
      details: { reason: "no_nonce" },
    });
  }
}

/** The page that loads a link: a fresh nonce in a cookie and in the body. */
export function issueNonce(c: Context<AppEnv>): { nonce: string } {
  const nonce = newNonce();
  c.header("set-cookie", nonceCookie(nonce));
  return { nonce };
}

export const answer = (c: Context<AppEnv>, state: string, cookies: readonly string[] = []): Response => {
  for (const line of cookies) c.header("set-cookie", line, { append: true });
  return c.json({ data: { state } }, 200);
};
