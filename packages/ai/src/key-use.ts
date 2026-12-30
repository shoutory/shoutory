import type { AiProvider, AiProviderKind } from "@shoutory/core/ai";
import { aiKeyAad } from "@shoutory/core/ai/key-aad";
import type { AiVendorKind } from "@shoutory/core/ai/key-source";
import { open, type SealedSecret, type StoredSecret } from "@shoutory/core/crypto";
import type { KeyProvider } from "@shoutory/core/keys";
import { createAiProvider } from "./vercel-adapter.js";

// The one file that opens a stored AI key: whatever it opens leaves it only inside a client bound to one host.

const VENDOR_BASE_URLS: Readonly<Record<AiVendorKind, string>> = {
  openai: "https://api.openai.com/v1",
  anthropic: "https://api.anthropic.com/v1",
  groq: "https://api.groq.com/openai/v1",
  deepseek: "https://api.deepseek.com",
};

/** A customer's own server, as its stored entry names it. */
export interface AiServer {
  readonly scheme: "http" | "https";
  readonly host: string;
  readonly port: number;
  readonly basePath: string;
}

export interface StoredAiKey {
  readonly id: string;
  readonly kind: AiProviderKind;
  /** The workspace that owns the key, or the organization. */
  readonly scopeId: string;
  readonly generation: number;
  readonly salt: Uint8Array;
  readonly sealed: StoredSecret;
  /** Present exactly for a key of a customer's own server. */
  readonly server: AiServer | null;
}

/** The `fetch` of one call, bound by the caller to this address. */
export type FetchFor = (base: URL) => typeof fetch;

function baseOf(kind: AiProviderKind, server: AiServer | null): URL {
  if (kind !== "openai_compatible") return new URL(VENDOR_BASE_URLS[kind]);
  if (!server) throw new Error("a key of a server needs its entry");
  return new URL(`${server.scheme}://${server.host}:${server.port}${server.basePath}`);
}

/** The address the client asks and the address its `fetch` is bound to are this one value. */
const clientAt = (kind: AiProviderKind, base: URL, apiKey: SealedSecret, fetchFor: FetchFor): AiProvider =>
  createAiProvider({ kind, baseURL: base.href.replace(/\/$/, ""), apiKey, fetch: fetchFor(base) });

export function openKeyClient(key: StoredAiKey, keys: KeyProvider, fetchFor: FetchFor): AiProvider {
  const base = baseOf(key.kind, key.server);
  const aad = aiKeyAad(key.scopeId, key.id, key.generation);
  return clientAt(key.kind, base, open(key.sealed, aad, keys, key.salt), fetchFor);
}

/** The client of a key that is not stored here, typed in or handed over: the same addresses as a stored one. */
export const unstoredKeyClient = (
  kind: AiProviderKind,
  server: AiServer | null,
  secret: SealedSecret,
  fetchFor: FetchFor,
): AiProvider => clientAt(kind, baseOf(kind, server), secret, fetchFor);

/** A key source's handle goes through the same vendor list as a stored key. */
export const sourceKeyClient = (kind: AiVendorKind, secret: SealedSecret, fetchFor: FetchFor): AiProvider =>
  unstoredKeyClient(kind, null, secret, fetchFor);
