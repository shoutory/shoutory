import { createRemoteJWKSet, customFetch, type JWTVerifyGetKey } from "jose";

const MAX_SETS = 64;
const FETCH_TIMEOUT_MS = 5_000;
const CACHE_MAX_AGE_MS = 10 * 60_000;
const COOLDOWN_MS = 30_000;

// One key set per address; its own cache holds the keys. The oldest set goes when the bound is reached.
const sets = new Map<string, JWTVerifyGetKey>();

/**
 * The provider's keys, fetched through the egress client the caller passes (redirects refused there), never through
 * the global one. The key fetch is the only place the library is allowed to reach out.
 */
export function remoteKeys(jwksUri: string, fetchWith: typeof fetch): JWTVerifyGetKey {
  const held = sets.get(jwksUri);
  if (held) return held;
  const made = createRemoteJWKSet(new URL(jwksUri), {
    [customFetch]: fetchWith,
    timeoutDuration: FETCH_TIMEOUT_MS,
    cacheMaxAge: CACHE_MAX_AGE_MS,
    cooldownDuration: COOLDOWN_MS,
  });
  sets.set(jwksUri, made);
  while (sets.size > MAX_SETS) {
    const oldest = sets.keys().next().value;
    if (oldest === undefined) break;
    sets.delete(oldest);
  }
  return made;
}
