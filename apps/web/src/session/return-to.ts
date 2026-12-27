const HOME = "/";
const BASE = "https://same-origin.invalid";

// A browser strips tabs and newlines, so `/<tab>/host` would become `//host`; an encoded slash or backslash would
// decode into the same forms.
const SAME_ORIGIN_PATH = /^\/(?![/\\])[^\\]*$/;
const ENCODED_SEPARATOR = /%(?:2f|5c)/i;
const DELETE = 0x7f;
const SPACE = 0x20;
const hasControlCharacter = (value: string) =>
  [...value].some((char) => (char.codePointAt(0) ?? 0) < SPACE || char.codePointAt(0) === DELETE);

// The authorization request the library sent to sign-in carries its callback address encoded, so it is the one path
// whose encoded slashes are allowed; it is only ever sent back to the server's own authorize address.
const AUTHORIZE = "/api/auth/oauth2/authorize?";

/** Where a person goes after signing in when the address carries a signed authorization request, else nothing. */
export function authorizeReturnOf(search: string): string | null {
  const params = new URLSearchParams(search);
  return params.has("sig") && params.has("client_id") ? `${AUTHORIZE}${search.replace(/^\?/, "")}` : null;
}

/** The sign-in page that brings a person back to where they were. */
export const signInPath = (returnTo: string): string => `/sign-in?return-to=${encodeURIComponent(returnTo)}`;

/** A browser navigation for the server's authorize address, the app's own router for every other path. */
export async function followReturn(navigate: (to: string) => unknown, path: string): Promise<void> {
  if (path.startsWith(AUTHORIZE)) window.location.assign(path);
  else await navigate(path);
}

export function safeReturnTo(value: string | null): string {
  if (value === null || !SAME_ORIGIN_PATH.test(value)) return HOME;
  const signedAuthorize = value.startsWith(AUTHORIZE) && /[?&]sig=/.test(value);
  // In an app address only the path can name a host; a query or fragment may hold an encoded slash as data.
  const checked = value.startsWith("/api/") ? value : (value.split(/[?#]/)[0] ?? value);
  if (hasControlCharacter(value) || (!signedAuthorize && ENCODED_SEPARATOR.test(checked))) return HOME;
  // Last check: whatever the URL parser resolves must stay on the base origin.
  return new URL(value, BASE).origin === BASE ? value : HOME;
}
