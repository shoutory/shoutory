import type { SealedSecret } from "@shoutory/core/crypto";

export type Effect = "none" | "possible" | "confirmed";

export type ProviderErrorClass =
  | "retryable_before_send"
  | "retryable_after_send"
  | "rate_limited"
  | "auth_revoked"
  | "permanent"
  | "unknown";

// As RFC 6749 section 5.1 answers them. A token the provider never expires has no `expiresInSeconds`, and the credential
// is stored with no expiry.
export interface RefreshedCredential {
  readonly accessToken: SealedSecret;
  readonly refreshToken?: SealedSecret;
  readonly expiresInSeconds?: number;
  /** The key a token is bound to, kept in the sealed token with it. */
  readonly dpopPrivateJwk?: SealedSecret;
  readonly issuer?: string;
}

/** Why a word that reached a chat cannot be used yet. */
export type HeldReason = "bot_cannot_post" | "private_chat";

/**
 * What a read of a bot's updates found: the offset to ask from next, the messages that carry text, and the words that
 * reached a chat the bot cannot use yet (the challenge stays open).
 */
export interface ChallengePoll {
  readonly nextOffset: number;
  readonly messages: readonly { readonly text: string; readonly chatId: string; readonly title: string }[];
  readonly held?: readonly { readonly word: string; readonly reason: HeldReason }[];
}

export interface AccountIdentity {
  readonly providerAccountId: string;
  readonly accountKind: string;
  readonly displayName: string;
  readonly handle?: string;
  /** The address of the account's picture: one anyone may read, never one that holds a secret. */
  readonly avatar?: string;
  /** The server the account lives on, for a provider that finds it from the account (no host was typed). */
  readonly instanceHost?: string;
}

export interface ReadLimit {
  readonly value: number;
  readonly source: string;
  readonly checked: string;
}

export interface RegisteredApp {
  readonly clientId: string;
  readonly clientSecret: SealedSecret;
}

/** An account a lookup found, as the picker lists it: the provider's id, the handle a mention token carries, and a name. */
export interface Mention {
  readonly providerUserId: string;
  readonly handle: string;
  readonly displayName: string;
}

export interface ProviderResult {
  readonly ok: boolean;
  /** Present on a successful mention lookup, in the provider's order. */
  readonly mentions?: readonly Mention[];
  readonly app?: RegisteredApp;
  /** Present on a successful identity or channel read of a provider whose instances state their own limits. */
  readonly limits?: Readonly<Record<string, ReadLimit>>;
  /** The limits the instance left out or stated beyond bound, so the manifest's documented value stands for them. */
  readonly limitsFromManifest?: readonly string[];
  readonly credential?: RefreshedCredential;
  readonly identity?: AccountIdentity;
  readonly poll?: ChallengePoll;
  /** Present on a successful channel read: what the provider's answer says of the channel (`ok` when absent). */
  readonly health?: "ok" | "degraded";
  /**
   * Present on a channel read that saw it: the address of the account's picture as `AccountIdentity.avatar` holds it, or
   * null where the account has none.
   */
  readonly avatar?: string | null;
  /** Present on a successful `picture` call for an account that has one. */
  readonly picture?: { readonly bytes: Uint8Array; readonly type: string };
  readonly effect: Effect;
  readonly externalId?: string;
  readonly permalink?: string;
  /** What a source read found: the text the post holds now and the post settings the adapter can read back, under the keys of its own settings. */
  readonly content?: {
    readonly text: string;
    readonly settings: Readonly<Record<string, string | number | boolean>>;
  };
  readonly errorClass?: ProviderErrorClass;
  readonly retryAfterMs?: number;
  /** The wait of a rate limit holds this post only: what was used up is not needed by the provider's other posts. */
  readonly postOnlyWait?: true;
  /** A final refusal that the network's own answer lays on a file of the post; nothing was posted. */
  readonly fileRefused?: true;
  readonly providerCode?: string;
  /** The HTTP status of a failed answer, so core can compare it with the manifest's `absentAnswers`. */
  readonly httpStatus?: number;
  /** A read-back whose answer is itself "the post is not there" (no status says so). */
  readonly absent?: boolean;
  /** The answer of a media poll: every medium is ready, or one is still processing and the next look is due. */
  readonly mediaPoll?: {
    readonly ready: boolean;
    readonly checkInSeconds?: number;
    /** The provider gave the medium up and takes the file again. */
    readonly resend?: boolean;
  };
  /** A medium the provider accepted; `processing` when it is still working on it and says when to look again. */
  readonly upload?: {
    readonly mediaId: string;
    readonly processing?: { readonly checkInSeconds: number };
  };
}

// The class is the adapter's call, never read from a body.
export interface ErrorInput {
  readonly effect: Effect;
  readonly errorClass: ProviderErrorClass;
  readonly providerCode?: string;
  readonly retryAfterMs?: number;
}

const SAFE_CODE = /^[A-Za-z0-9_.:-]{1,64}$/;

// An error that may have taken effect can only be unknown or retried after a read-back; a confirmed effect is not an error.
const CLASSES_AFTER_POSSIBLE_EFFECT: readonly ProviderErrorClass[] = ["unknown", "retryable_after_send"];

export const MAX_RETRY_DELAY_MS = 86_400_000;

// A delay that is not a whole number of milliseconds is dropped, so the ledger uses its own back-off; one above a day is
// reported as a day, so the ledger still pauses the provider instead of retrying at once.
function usableDelay(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isInteger(value) || value < 0) return undefined;
  return Math.min(value, MAX_RETRY_DELAY_MS);
}

function assertPair({ effect, errorClass }: ErrorInput): void {
  const valid =
    effect === "none" || (effect === "possible" && CLASSES_AFTER_POSSIBLE_EFFECT.includes(errorClass));
  if (!valid) throw new Error(`an error with effect ${effect} cannot have class ${errorClass}`);
}

/** A result marked as a refusal of a file; only a final one with nothing posted takes the mark. */
export const refusingFile = (result: ProviderResult): ProviderResult =>
  result.effect === "none" && result.errorClass === "permanent" ? { ...result, fileRefused: true } : result;

// It reads nothing from a response body: whatever a body holds as an id is not proof that anything was created, so it
// carries no `externalId` or `permalink`.
export function errorResult(input: ErrorInput): ProviderResult {
  assertPair(input);
  const { effect, errorClass, providerCode } = input;
  const retryAfterMs = usableDelay(input.retryAfterMs);
  return {
    ok: false,
    effect,
    errorClass,
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    ...(providerCode !== undefined && SAFE_CODE.test(providerCode) ? { providerCode } : {}),
  };
}
