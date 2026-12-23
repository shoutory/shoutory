import type { AccountAccess, AdapterContext } from "@shoutory/provider-sdk/adapter";
import { z } from "zod";
import { call } from "./http.js";
import { dpopFetch, keyOf, type PrivateJwk } from "./oauth.js";

export interface Access {
  readonly did: string;
  readonly host: string;
  readonly token: string;
  readonly key: PrivateJwk;
}

export function accessOf(account: AccountAccess | undefined): Access | undefined {
  if (account?.instanceHost === undefined || account.providerAccountId === undefined) return undefined;
  if (account.dpopKey === undefined) return undefined;
  return {
    did: account.providerAccountId,
    host: account.instanceHost,
    token: account.accessToken.expose(),
    key: keyOf(account.dpopKey),
  };
}

export const blobRef = z.object({
  $type: z.literal("blob"),
  ref: z.object({ $link: z.string().min(1).max(256) }),
  mimeType: z.string().max(255),
  size: z.int().nonnegative(),
});

interface XrpcInit {
  readonly method: "GET" | "POST";
  readonly query?: Record<string, string>;
  readonly json?: unknown;
  readonly raw?: { readonly bytes: Uint8Array; readonly mime: string };
}

// An XRPC call to the account's PDS, bound to the account's key. `sent` marks a call that changes something.
export function xrpc(context: AdapterContext, access: Access, name: string, init: XrpcInit, sent: boolean) {
  const query = init.query === undefined ? "" : `?${new URLSearchParams(init.query)}`;
  const url = `https://${access.host}/xrpc/${name}${query}`;
  const body = init.raw?.bytes ?? (init.json === undefined ? undefined : JSON.stringify(init.json));
  const contentType = init.raw?.mime ?? (init.json === undefined ? undefined : "application/json");
  const headers = contentType === undefined ? undefined : { "content-type": contentType };
  const request = {
    key: access.key,
    url,
    accessToken: access.token,
    init: { method: init.method, ...(headers ? { headers } : {}), ...(body === undefined ? {} : { body }) },
  };
  return call(context.now, () => dpopFetch(context, request), sent);
}
