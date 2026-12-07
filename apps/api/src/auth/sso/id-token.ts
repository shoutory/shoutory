import { timingSafeEqual } from "node:crypto";
import { decodeProtectedHeader, errors, type JWTVerifyGetKey, jwtVerify } from "jose";
import { remoteKeys } from "./jwks.js";
import { SsoRefusal } from "./refusal.js";

export interface IdTokenCheck {
  readonly issuer: string;
  readonly clientId: string;
  /** The nonce this sign-in sent; the token must carry the same one. */
  readonly nonce: string;
  readonly keys: JWTVerifyGetKey;
  readonly now: () => number;
}

export interface IdTokenClaims {
  readonly iss: string;
  readonly sub: string;
  readonly aud: string | readonly string[];
  readonly exp: number;
  readonly nonce: string;
  readonly azp?: string;
  readonly email?: string;
  readonly email_verified?: unknown;
  readonly name?: string;
  readonly [claim: string]: unknown;
}

// Asymmetric algorithms only: a symmetric one would let anyone who holds the public key sign a token, and `none`
// is no signature at all.
const ALGORITHMS = ["ES256", "ES384", "ES512", "RS256", "RS384", "RS512", "PS256", "PS384", "PS512", "EdDSA"];

const sameText = (a: string, b: string): boolean => {
  const [left, right] = [Buffer.from(a), Buffer.from(b)];
  return left.length === right.length && timingSafeEqual(left, right);
};

function algorithmOf(token: string): string | undefined {
  try {
    return decodeProtectedHeader(token).alg;
  } catch (error) {
    if (error instanceof errors.JOSEError) throw new SsoRefusal("bad_signature");
    throw error;
  }
}

// What jose refused, in the words of the refusal list.
function reasonOf(error: unknown): SsoRefusal {
  if (error instanceof errors.JWTClaimValidationFailed) {
    if (error.claim === "iss") return new SsoRefusal("wrong_issuer");
    if (error.claim === "aud") return new SsoRefusal("wrong_audience");
    if (error.claim === "sub") return new SsoRefusal("subject_missing");
    return new SsoRefusal("expired");
  }
  if (error instanceof errors.JWTExpired) return new SsoRefusal("expired");
  if (error instanceof errors.JOSEAlgNotAllowed) return new SsoRefusal("alg_not_allowed");
  if (error instanceof errors.JOSEError) return new SsoRefusal("bad_signature");
  throw error;
}

export interface ProviderIdTokenCheck extends Omit<IdTokenCheck, "keys"> {
  readonly jwksUri: string;
  /** The egress fetch: the provider's keys are read through it and through nothing else. */
  readonly fetch: typeof fetch;
}

/** The same check, with the keys read from the provider's key set address. */
export async function verifyProviderIdToken(
  token: string,
  { jwksUri, fetch: fetchWith, ...rest }: ProviderIdTokenCheck,
): Promise<IdTokenClaims> {
  return verifyIdToken(token, { ...rest, keys: remoteKeys(jwksUri, fetchWith) });
}

/**
 * Checks the signature against the provider's keys, then the claims the specification names: issuer, audience,
 * authorized party, expiry (by the injected clock) and the nonce this sign-in sent.
 */
export async function verifyIdToken(token: string, check: IdTokenCheck): Promise<IdTokenClaims> {
  const alg = algorithmOf(token);
  if (alg === undefined || !ALGORITHMS.includes(alg)) throw new SsoRefusal("alg_not_allowed");
  let payload: Awaited<ReturnType<typeof jwtVerify>>["payload"];
  try {
    ({ payload } = await jwtVerify(token, check.keys, {
      algorithms: ALGORITHMS,
      issuer: check.issuer,
      audience: check.clientId,
      currentDate: new Date(check.now()),
      requiredClaims: ["iss", "sub", "aud", "exp"],
    }));
  } catch (error) {
    throw reasonOf(error);
  }
  if (typeof payload.sub !== "string" || payload.sub === "") throw new SsoRefusal("subject_missing");
  if (payload.azp !== undefined && payload.azp !== check.clientId)
    throw new SsoRefusal("wrong_authorized_party");
  if (typeof payload.nonce !== "string" || payload.nonce === "") throw new SsoRefusal("nonce_missing");
  if (!sameText(payload.nonce, check.nonce)) throw new SsoRefusal("nonce_mismatch");
  return payload as IdTokenClaims;
}
