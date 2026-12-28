import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { SCOPES, type Scope } from "@shoutory/core/authz/scopes";
import { z } from "zod";
import { SCOPE_NAMES } from "../api-keys/api-keys-data";

export const displaySchema = z.object({
  client_id: z.string(),
  name: z.string().nullable(),
  publisher_host: z.string().nullable(),
  redirect_host: z.string().nullable(),
  redirect_local: z.boolean(),
  verified: z.boolean(),
  // Nothing when the request's signature or expiry does not hold.
  scopes: z.array(z.string()).nullable(),
  // The workspaces the app reaches already, with the policy it holds in each.
  reached: z.array(
    z.object({
      workspace_id: z.string(),
      mode: z.enum(["bounded", "supervised"]),
      daily_post_cap: z.number(),
    }),
  ),
});
export type ClientDisplay = z.infer<typeof displaySchema>;

/** Which way of sending the request asks a token for: the signed query names the one server it is for. */
export function originOf(oauthQuery: string): "api" | "mcp" {
  const resource = new URLSearchParams(oauthQuery).get("resource") ?? "";
  return resource.endsWith("/mcp") ? "mcp" : "api";
}

export const consentAnswer = z.object({ url: z.string() });

export const displayPath = (clientId: string, oauthQuery: string) =>
  `/api/oauth/client-display?client_id=${encodeURIComponent(clientId)}&oauth_query=${encodeURIComponent(oauthQuery)}`;
export const CONSENT_PATH = "/api/auth/oauth2/consent";

const OFFLINE: MessageDescriptor = msg({
  id: "oauth.scope.offline_access",
  message: "Stay connected until you remove it",
});

const isScope = (code: string): code is Scope => (SCOPES as readonly string[]).includes(code);

/** A scope in plain words; a code this screen has no words for shows the code, never nothing. */
export function scopeWords(code: string): MessageDescriptor | string {
  if (code === "offline_access") return OFFLINE;
  return isScope(code) ? SCOPE_NAMES[code] : code;
}

// The browser follows only an address the server built from a registered callback. A script or data address, or one
// with no scheme, is never followed, so a defect on the server cannot turn into script on this page.
const NEVER_FOLLOWED = new Set(["javascript:", "data:", "vbscript:", "file:", "blob:", "about:"]);

export function callbackAddress(value: string): string | null {
  try {
    const url = new URL(value);
    return NEVER_FOLLOWED.has(url.protocol) ? null : url.href;
  } catch (error) {
    if (error instanceof TypeError) return null;
    throw error;
  }
}

/** The signed request as the sign-in redirect left it in the address, without the leading question mark. */
export function signedRequestOf(search: string): { clientId: string; oauthQuery: string } | null {
  const params = new URLSearchParams(search);
  const clientId = params.get("client_id");
  if (clientId === null || clientId === "" || !params.has("sig")) return null;
  return { clientId, oauthQuery: search.replace(/^\?/, "") };
}
