import { createHash, randomBytes } from "node:crypto";

// shyo_ (access) and shyr_ (refresh), then 43 base64url characters (256 bits) and 6 characters of checksum over the
// prefix and the secret. The library stores only a hash of everything after the prefix; the checksum lets a secret
// scanner and our parser tell a token from random text before any lookup.
export const ACCESS_PREFIX = "shyo_";
export const REFRESH_PREFIX = "shyr_";
const SECRET_LENGTH = 43;
const CHECKSUM_LENGTH = 6;
const BODY_LENGTH = SECRET_LENGTH + CHECKSUM_LENGTH;

/** The patterns a secret scanner registers; the parser adds the checksum test. */
export const OAUTH_ACCESS_PATTERN = /^shyo_[A-Za-z0-9_-]{49}$/;
export const OAUTH_REFRESH_PATTERN = /^shyr_[A-Za-z0-9_-]{49}$/;

const checksumOf = (prefix: string, secret: string): string =>
  createHash("sha256").update(`${prefix}${secret}`).digest("base64url").slice(0, CHECKSUM_LENGTH);

function generate(prefix: string): string {
  const secret = randomBytes(32).toString("base64url");
  return `${secret}${checksumOf(prefix, secret)}`;
}

/** What the library is asked to store and hand out after its prefix: the secret and the checksum. */
export const generateAccessTokenBody = (): string => generate(ACCESS_PREFIX);
export const generateRefreshTokenBody = (): string => generate(REFRESH_PREFIX);

/** The hash the library keeps for a token body; the lookup definer compares it as text. */
export const storedHashOf = (body: string): string => createHash("sha256").update(body).digest("base64url");

/** The stored hash of a well-formed access token, or nothing; no database is reached before this answers. */
export function accessTokenHash(token: string): string | undefined {
  if (!OAUTH_ACCESS_PATTERN.test(token)) return undefined;
  const body = token.slice(ACCESS_PREFIX.length);
  const secret = body.slice(0, SECRET_LENGTH);
  if (body.length !== BODY_LENGTH || checksumOf(ACCESS_PREFIX, secret) !== body.slice(SECRET_LENGTH)) {
    return undefined;
  }
  return storedHashOf(body);
}
