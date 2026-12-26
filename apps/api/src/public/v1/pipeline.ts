import type { Context, MiddlewareHandler } from "hono";
import { Refusal } from "../../errors/refusal.js";
import { QUERY_KEYS } from "../../logging/redact-url.js";
import type { AppEnv } from "../../routes/define-route.js";
import { LimitRefusal, type RateLimiter, type Reading, rateLimitHeaders } from "./rate-limit.js";

// A part that is not valid percent-encoding can only mean what it says.
function decodedPart(raw: string): string {
  const spaced = raw.replaceAll("+", " ");
  try {
    return decodeURIComponent(spaced).toLowerCase();
  } catch (error) {
    if (error instanceof URIError) return spaced.toLowerCase();
    throw error;
  }
}

// A URL is logged, cached and shared, so a credential in it is refused: a listed name, whatever its case, however it
// is encoded and however often it is repeated, or a value that is an API key under any name.
function credentialInUrl(url: string): boolean {
  const query = url.split("#", 1)[0]?.split("?").slice(1).join("?") ?? "";
  return query.split("&").some((pair) => {
    const [name = "", ...value] = pair.split("=");
    return QUERY_KEYS.has(decodedPart(name)) || decodedPart(value.join("=")).startsWith("shy_");
  });
}

/** What the headers of every answer after this point state, errors included. */
function stamp(c: Context<AppEnv>, readings: readonly Reading[]): void {
  for (const [name, value] of Object.entries(rateLimitHeaders(readings))) c.header(name, value);
}

async function stamped<T>(c: Context<AppEnv>, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof LimitRefusal) stamp(c, error.readings);
    throw error;
  }
}

const urlRefusal = () => new Refusal("credential_in_url", "a credential was sent in the URL");

async function spendAddress(c: Context<AppEnv>, limiter: RateLimiter): Promise<void> {
  const readings = await stamped(c, () => limiter.spendAddress(c.get("clientAddress"))).catch(
    (error: unknown) => {
      // The mark keeps a flood out of the request log.
      if (error instanceof LimitRefusal && error.code === "too_many_requests") c.set("addressRefused", true);
      throw error;
    },
  );
  stamp(c, readings);
  c.set("limits", readings);
}

/**
 * For a route no member signs in to: the credential check and the token of the address bucket, before anything else.
 * The token is spent whatever follows, a refused URL included, and is never given back.
 */
export const publicEdge =
  (limiter: RateLimiter): MiddlewareHandler<AppEnv> =>
  async (c, next) => {
    const refused = credentialInUrl(c.req.url);
    await spendAddress(c, limiter);
    if (refused) throw urlRefusal();
    await next();
  };

/**
 * For a route that asks who is calling: the address pays only for a call in which no identity stood, once the answer is
 * known, so an empty address bucket never refuses a person or a key.
 */
export const unprovenEdge =
  (limiter: RateLimiter): MiddlewareHandler<AppEnv> =>
  async (c, next) => {
    c.set("limits", []);
    await next();
    if (!c.get("identified")) await spendAddress(c, limiter);
  };

export const refuseUrlCredential: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (credentialInUrl(c.req.url)) throw urlRefusal();
  await next();
};

/** The key's bucket and its creator's, taken after the key is known and before the permission check. */
export async function spendKey(
  c: Context<AppEnv>,
  limiter: RateLimiter,
  key: { readonly keyId: string; readonly creatorId: string | null },
): Promise<void> {
  const readings = await stamped(c, () => limiter.spendKey(key.keyId, key.creatorId, c.get("limits")));
  stamp(c, readings);
  c.set("limits", readings);
}

/** The validate bucket of a principal (a key id or a user id), taken right after that principal's own buckets. */
export async function spendValidate(
  c: Context<AppEnv>,
  limiter: RateLimiter,
  subject: string,
): Promise<void> {
  const readings = await stamped(c, () => limiter.spendValidate(subject, c.get("limits")));
  stamp(c, readings);
  c.set("limits", readings);
}

/** The signed-in person's bucket, taken after the session is read and before the step-up and permission checks. */
export async function spendSession(c: Context<AppEnv>, limiter: RateLimiter, userId: string): Promise<void> {
  const readings = await stamped(c, () => limiter.spendSession(userId));
  stamp(c, readings);
  c.set("limits", readings);
}

/** A person's automation bucket, for a connected app that reaches no workspace. */
export async function spendUser(c: Context<AppEnv>, limiter: RateLimiter, userId: string): Promise<void> {
  const readings = await stamped(c, () => limiter.spendUser(userId, c.get("limits")));
  stamp(c, readings);
  c.set("limits", readings);
}
