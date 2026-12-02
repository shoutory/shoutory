import { type Aad, EnvelopeError, FORMAT_VERSION, NIL_SCOPE, open, seal } from "@shoutory/core/crypto";
import type { KeyProvider } from "@shoutory/core/keys";
import type { AppPool } from "@shoutory/db/pool";
import { z } from "zod";
import { Refusal } from "../errors/refusal.js";
import type { Logger } from "../logging/logger.js";

export const SOCIAL_PROVIDERS = ["google", "github"] as const;
export type SocialId = (typeof SOCIAL_PROVIDERS)[number];

export const GITHUB_API_HOST = "api.github.com";

/** The address a provider sends the browser back to; the operator registers this one, and the sign-in sends this one. */
export const socialRedirectUri = (publicOrigin: string, id: SocialId): string =>
  `${publicOrigin}/api/auth/callback/${id}`;

// Other processes see a change within this time; the process that saved it sees it at once.
const CACHE_MS = 30_000;
const MAX_READS = 3;

const secretKey = (id: SocialId) => `social_${id}_client_secret`;
const aadOf = (id: SocialId, generation: number): Aad => ({
  formatVersion: FORMAT_VERSION,
  scopeId: NIL_SCOPE,
  ownerId: secretKey(id),
  credentialKind: "social_client_secret",
  generation,
});

const envelope = z.object({
  formatVersion: z.number().int(),
  keyId: z.string(),
  iv: z.string(),
  ciphertext: z.string(),
  tag: z.string(),
  wrapIv: z.string(),
  wrapTag: z.string(),
  wrappedDek: z.string(),
  generation: z.number().int(),
});
const bytes = (value: string) => Buffer.from(value, "base64");
const text = (value: Uint8Array) => Buffer.from(value).toString("base64");

/** The value kept in the instance settings: the sealed envelope with its bytes as base64 and its generation. */
export function sealClientSecret(keys: KeyProvider, id: SocialId, secret: string, generation: number) {
  const sealed = seal(secret, aadOf(id, generation), keys);
  return {
    formatVersion: sealed.formatVersion,
    keyId: sealed.keyId,
    iv: text(sealed.iv),
    ciphertext: text(sealed.ciphertext),
    tag: text(sealed.tag),
    wrapIv: text(sealed.wrapIv),
    wrapTag: text(sealed.wrapTag),
    wrappedDek: text(sealed.wrappedDek),
    generation,
  };
}

function openClientSecret(keys: KeyProvider, id: SocialId, value: unknown): string {
  const found = envelope.parse(value);
  const stored = {
    formatVersion: found.formatVersion,
    keyId: found.keyId,
    iv: bytes(found.iv),
    ciphertext: bytes(found.ciphertext),
    tag: bytes(found.tag),
    wrapIv: bytes(found.wrapIv),
    wrapTag: bytes(found.wrapTag),
    wrappedDek: bytes(found.wrappedDek),
  };
  return open(stored, aadOf(id, found.generation), keys).expose();
}

interface Credential {
  readonly clientId: string;
  readonly clientSecret: string;
}

export interface SocialCredentials {
  /** Loads the credentials when the cache is older than its lifetime; throws when the database cannot answer. */
  refresh(): Promise<void>;
  /** The next `refresh` reads the database. */
  invalidate(): void;
  configured(): readonly SocialId[];
  /** The library reads these at the moment it uses them; an unknown provider has empty ones. */
  clientId(id: SocialId): string;
  clientSecret(id: SocialId): string;
}

const isSocialId = (value: string): value is SocialId =>
  (SOCIAL_PROVIDERS as readonly string[]).includes(value);

export function createSocialCredentials(
  pool: AppPool,
  keys: KeyProvider,
  logger: Logger,
  now: () => number,
): SocialCredentials {
  let loaded = new Map<SocialId, Credential>();
  let loadedAt: number | undefined;
  let epoch = 0;
  let pending: Promise<void> | undefined;

  async function load(): Promise<void> {
    const started = epoch;
    const rows = (await pool.query("SELECT provider, client_id, secret FROM app.social_providers_runtime()"))
      .rows as Array<{ provider: string; client_id: string; secret: unknown }>;
    const next = new Map<SocialId, Credential>();
    for (const row of rows) {
      if (!isSocialId(row.provider)) continue;
      try {
        next.set(row.provider, {
          clientId: row.client_id,
          clientSecret: openClientSecret(keys, row.provider, row.secret),
        });
      } catch (error) {
        if (!(error instanceof EnvelopeError) && !(error instanceof z.ZodError)) throw error;
        logger.warn(
          { event: "social_credential_unreadable", provider: row.provider },
          "a stored client secret cannot be opened; save it again in the admin settings",
        );
      }
    }
    if (started !== epoch) return;
    loaded = next;
    loadedAt = now();
  }

  return {
    async refresh() {
      // A save during a read throws that read away, so the read is repeated, a few times at most.
      for (let attempt = 0; attempt < MAX_READS; attempt++) {
        if (loadedAt !== undefined && now() - loadedAt < CACHE_MS) return;
        pending ??= load().finally(() => {
          pending = undefined;
        });
        try {
          await pending;
        } catch (error) {
          logger.error(
            { event: "social_credentials_unavailable", err: error },
            "the sign-in credentials could not be read",
          );
          throw new Refusal("service_unavailable", "the sign-in credentials could not be read", {
            cause: error,
          });
        }
      }
      throw new Refusal("service_unavailable", "the sign-in credentials kept changing while they were read");
    },
    invalidate() {
      epoch += 1;
      loadedAt = undefined;
    },
    configured: () => SOCIAL_PROVIDERS.filter((id) => loaded.has(id)),
    clientId: (id) => loaded.get(id)?.clientId ?? "",
    clientSecret: (id) => loaded.get(id)?.clientSecret ?? "",
  };
}
