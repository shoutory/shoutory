import {
  type Aad,
  EnvelopeError,
  FORMAT_VERSION,
  open,
  type SealedSecret,
  seal,
} from "@shoutory/core/crypto";
import { z } from "zod";
import { cookieValue, TWO_FACTOR_COOKIE } from "../cookie.js";
import type { Ctx } from "../forward.js";
import type { SsoDecision } from "./cell.js";
import { SsoRefusal } from "./refusal.js";

/** What a finished company sign-in writes once its session exists: the identity, the role and the registration. */
export interface Settling {
  readonly providerId: string | undefined;
  readonly decision: SsoDecision | undefined;
  readonly refreshToken: string | undefined;
}

const sessionAad = (organizationId: string, sessionId: string): Aad => ({
  formatVersion: FORMAT_VERSION,
  scopeId: organizationId,
  ownerId: sessionId,
  credentialKind: "sso_refresh_token",
  generation: 0,
});

/**
 * The session is registered with the provider first (lifetime cap and sweep); only then are the identity bound and the
 * mapped role applied, so a sign-in that cannot be registered leaves neither behind.
 */
export async function settle(ctx: Ctx, settling: Settling, userId: string, sessionId: string): Promise<void> {
  const { decision, providerId } = settling;
  if (decision === undefined || providerId === undefined) throw new SsoRefusal("token_answer_invalid");
  const pool = ctx.auth.sso.pool;
  const config = await ctx.auth.sso.provider(providerId);
  if (!config) throw new SsoRefusal("token_answer_invalid");
  const sealed =
    settling.refreshToken === undefined
      ? undefined
      : seal(
          settling.refreshToken,
          sessionAad(config.organizationId, sessionId),
          ctx.auth.mail.keys,
          config.salt,
        );
  await pool.query("SELECT app.sso_session_register($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)", [
    sessionId,
    providerId,
    sealed?.formatVersion ?? null,
    sealed?.keyId ?? null,
    sealed?.iv ?? null,
    sealed?.ciphertext ?? null,
    sealed?.tag ?? null,
    sealed?.wrapIv ?? null,
    sealed?.wrapTag ?? null,
    sealed?.wrappedDek ?? null,
  ]);
  if (decision.outcome !== "existing") {
    await pool.query("SELECT app.sso_identity_bind($1, $2, $3)", [providerId, userId, decision.sub]);
  }
  await pool.query("SELECT app.sso_membership_apply($1, $2, $3::text[])", [
    providerId,
    userId,
    decision.groups,
  ]);
}

const CHALLENGE_SECONDS = 10 * 60;
const pendingKey = (challenge: string) => `2fa-sso-${challenge}`;

const stored = z.object({
  providerId: z.uuid(),
  outcome: z.enum(["existing", "link", "create"]),
  sub: z.string(),
  groups: z.array(z.string()),
  refresh: z.record(z.string(), z.string()).nullable(),
});

function parseStored(value: string): z.infer<typeof stored> | undefined {
  try {
    const parsed = stored.safeParse(JSON.parse(value));
    return parsed.success ? parsed.data : undefined;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

const BUFFER_FIELDS = ["iv", "ciphertext", "tag", "wrapIv", "wrapTag", "wrappedDek"] as const;

function sealedToJson(secret: ReturnType<typeof seal>): Record<string, string> {
  return {
    formatVersion: String(secret.formatVersion),
    keyId: secret.keyId,
    ...Object.fromEntries(BUFFER_FIELDS.map((field) => [field, secret[field].toString("base64")])),
  };
}

function sealedFromJson(fields: Record<string, string>): Parameters<typeof open>[0] {
  const buffer = (field: (typeof BUFFER_FIELDS)[number]) => Buffer.from(fields[field] ?? "", "base64");
  return {
    formatVersion: Number(fields.formatVersion),
    keyId: fields.keyId ?? "",
    iv: buffer("iv"),
    ciphertext: buffer("ciphertext"),
    tag: buffer("tag"),
    wrapIv: buffer("wrapIv"),
    wrapTag: buffer("wrapTag"),
    wrappedDek: buffer("wrappedDek"),
  };
}

/**
 * A second factor stands between the provider's answer and the session. The decision waits beside the library's own
 * challenge row, with the refresh token sealed, until the code arrives; nothing is bound or applied before then.
 */
export async function keepPending(ctx: Ctx, settling: Settling, challenge: string): Promise<void> {
  const { decision, providerId } = settling;
  if (decision === undefined || providerId === undefined) throw new SsoRefusal("token_answer_invalid");
  const config = await ctx.auth.sso.provider(providerId);
  if (!config) throw new SsoRefusal("token_answer_invalid");
  const refresh =
    settling.refreshToken === undefined
      ? null
      : sealedToJson(
          seal(
            settling.refreshToken,
            sessionAad(config.organizationId, challenge),
            ctx.auth.mail.keys,
            config.salt,
          ),
        );
  const context = await ctx.auth.library.$context;
  await context.internalAdapter.createVerificationValue({
    identifier: pendingKey(challenge),
    value: JSON.stringify({
      providerId,
      outcome: decision.outcome,
      sub: decision.sub,
      groups: decision.groups,
      refresh,
    }),
    expiresAt: new Date(Date.now() + CHALLENGE_SECONDS * 1000),
  });
}

export interface Pending {
  readonly challenge: string;
  readonly settling: Settling;
}

/**
 * The company sign-in a code is about to complete, if the challenge cookie names one. The cookie is read unsigned: the
 * library checks its signature when it checks the code, and a row is found only under a challenge it made.
 */
export async function findPending(ctx: Ctx): Promise<Pending | undefined> {
  const raw = cookieValue(ctx.c.req.raw.headers, TWO_FACTOR_COOKIE);
  if (raw === undefined) return undefined;
  let challenge: string;
  try {
    challenge = decodeURIComponent(raw).split(".")[0] ?? "";
  } catch (error) {
    if (error instanceof URIError) return undefined;
    throw error;
  }
  if (!challenge.startsWith("2fa-") || challenge.length > 64) return undefined;
  const context = await ctx.auth.library.$context;
  const row = await context.internalAdapter.findVerificationValue(pendingKey(challenge));
  if (!row || row.expiresAt < new Date()) return undefined;
  const parsed = parseStored(row.value);
  if (!parsed) return undefined;
  const { providerId, outcome, sub, groups, refresh } = parsed;
  const config = await ctx.auth.sso.provider(providerId);
  let secret: SealedSecret | undefined;
  try {
    secret =
      refresh === null || !config
        ? undefined
        : open(
            sealedFromJson(refresh),
            sessionAad(config.organizationId, challenge),
            ctx.auth.mail.keys,
            config.salt,
          );
  } catch (error) {
    if (error instanceof EnvelopeError) return undefined;
    throw error;
  }
  return {
    challenge,
    settling: {
      providerId,
      decision: { outcome, userId: undefined, sub, groups },
      refreshToken: secret?.expose(),
    },
  };
}

export async function dropPending(ctx: Ctx, pending: Pending): Promise<void> {
  const context = await ctx.auth.library.$context;
  await context.internalAdapter.deleteVerificationByIdentifier(pendingKey(pending.challenge));
}
