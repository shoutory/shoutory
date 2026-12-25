export const SESSION_COOKIE = "__Host-shoutory_session";

// The library mints a session token with 32 alphanumeric characters, never a colon. The stored form (`h1:` and a
// digest) is passed through by the token wrapper, so a client must never be able to present it.
const TOKEN_SHAPE = /^[A-Za-z0-9]{32}$/;

function wellFormed(value: string): boolean {
  try {
    return TOKEN_SHAPE.test(decodeURIComponent(value).split(".")[0] ?? "");
  } catch (error) {
    if (error instanceof URIError) return false;
    throw error;
  }
}

// The one place a client token enters. A token not in the library's shape counts as absent: session routes answer
// 401 and public routes are served.
export function withoutForgedSession(headers: Headers): Headers {
  const cookie = headers.get("cookie");
  if (cookie === null) return headers;
  const kept = cookie.split(";").filter((pair) => {
    const [name = "", ...rest] = pair.trim().split("=");
    return name !== SESSION_COOKIE || wellFormed(rest.join("="));
  });
  const clean = new Headers(headers);
  if (kept.length === 0) clean.delete("cookie");
  else clean.set("cookie", kept.map((pair) => pair.trim()).join("; "));
  return clean;
}

export const TWO_FACTOR_COOKIE = "__Host-shoutory_two_factor";
export const LINK_NONCE_COOKIE = "__Host-shoutory_link_nonce";
export const OAUTH_STATE_COOKIE = "__Host-shoutory_oauth_state";

export function cookieValue(headers: Headers, name: string): string | undefined {
  for (const pair of (headers.get("cookie") ?? "").split(";")) {
    const [key = "", ...rest] = pair.trim().split("=");
    if (key === name && rest.length > 0) return rest.join("=");
  }
  return undefined;
}

/** The second-factor challenge the cookie names. It is read unsigned: the library checks the signature itself. */
export function challengeOf(headers: Headers): string | undefined {
  const raw = cookieValue(headers, TWO_FACTOR_COOKIE);
  if (raw === undefined) return undefined;
  let challenge: string;
  try {
    challenge = decodeURIComponent(raw).split(".")[0] ?? "";
  } catch (error) {
    if (error instanceof URIError) return undefined;
    throw error;
  }
  return challenge.startsWith("2fa-") && challenge.length <= 64 ? challenge : undefined;
}

const AUTH_COOKIES = [SESSION_COOKIE, TWO_FACTOR_COOKIE, OAUTH_STATE_COOKIE];

/** Only our own cookies leave a library answer: it also expires cookies of features we do not use. */
export const authCookies = (headers: Headers): string[] =>
  headers.getSetCookie().filter((line) => AUTH_COOKIES.some((name) => line.startsWith(`${name}=`)));

export const sessionCookies = (headers: Headers): string[] =>
  headers.getSetCookie().filter((line) => line.startsWith(`${SESSION_COOKIE}=`));

export const liveSessionCookie = (lines: readonly string[]): string | undefined =>
  lines.find((line) => new RegExp(`^${SESSION_COOKIE}=[^;]`).test(line));
