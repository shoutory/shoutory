import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { type TenantTx, withTenant } from "@shoutory/db/context";
import { withSystem } from "@shoutory/db/context/system";
import type { AppPool } from "@shoutory/db/pool";
import { z } from "zod";
import { cookieValue } from "../auth/cookie.js";
import { Refusal } from "../errors/refusal.js";

const PORTAL_COOKIE = "__Host-shoutory-portal";
export const PORTAL_NONCE_COOKIE = "__Host-shoutory-portal-nonce";

const NONCE_SECONDS = 600;
const NONCE_BYTES = 16;
const SECRET_BYTES = 32;
const DAY_SECONDS = 86_400;
const REMEMBER_DAYS = 30;

// 32 random bytes in base64url: 43 characters whose last one carries only four bits, so the last character is one of
// sixteen, a value has one spelling and a bucket or digest keyed on it cannot be reached through another.
const SECRET_SHAPE = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
export const secretSchema = z.string().regex(SECRET_SHAPE);

/** A random value for a link token or a device cookie. */
export const newSecret = (): string => randomBytes(SECRET_BYTES).toString("base64url");

/** What the database stores for a link token or a device cookie: the digest of the bytes, never the value. */
export const digestOfSecret = (value: string): Buffer =>
  createHash("sha256").update(Buffer.from(value, "base64url")).digest();

export const newNonce = (): string => randomBytes(NONCE_BYTES).toString("base64url");

export function nonceMatches(cookie: string | undefined, body: string): boolean {
  if (cookie === undefined) return false;
  const left = Buffer.from(cookie);
  const right = Buffer.from(body);
  return left.length === right.length && timingSafeEqual(left, right);
}

export const nonceCookie = (nonce: string): string =>
  `${PORTAL_NONCE_COOKIE}=${nonce}; Max-Age=${NONCE_SECONDS}; Path=/; HttpOnly; Secure; SameSite=Strict`;
export const clearedNonceCookie = `${PORTAL_NONCE_COOKIE}=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Strict`;

// A remembered device keeps its cookie for up to 30 days, never past the end of the grant; otherwise it is a session
// cookie.
export function deviceCookie(value: string, remember: boolean, expiresAt: Date, now: number): string {
  const left = Math.floor((expiresAt.getTime() - now) / 1000);
  const age = Math.max(1, Math.min(REMEMBER_DAYS * DAY_SECONDS, left));
  return `${PORTAL_COOKIE}=${value}${remember ? `; Max-Age=${age}` : ""}; Path=/; HttpOnly; Secure; SameSite=Lax`;
}

/** The device digest a request presents, or undefined when it presents none or one that is not ours. */
export function presentedDevice(headers: Headers): Buffer | undefined {
  const value = cookieValue(headers, PORTAL_COOKIE);
  return value !== undefined && SECRET_SHAPE.test(value) ? digestOfSecret(value) : undefined;
}

export interface PortalSession {
  readonly grantId: string;
  readonly workspaceId: string;
  readonly organizationId: string;
  readonly expiresAt: Date;
}

const sessionRow = z.object({
  grant_id: z.uuid(),
  workspace_id: z.uuid(),
  organization_id: z.uuid(),
  expires_at: z.coerce.date(),
});

/** The live session of a review route, or the one refusal every dead cookie gets. */
export async function requirePortal(
  portal: () => Promise<PortalSession | undefined>,
): Promise<PortalSession> {
  const session = await portal();
  if (session === undefined) throw new Refusal("unauthenticated", "no live review session");
  return session;
}

/** Runs as the portal principal of a live review session: its workspace and its grant, and nothing else. */
export const withPortal = <T>(
  pool: AppPool,
  session: PortalSession,
  run: (tx: TenantTx) => Promise<T>,
): Promise<T> =>
  withTenant(
    pool,
    {
      principalKind: "portal",
      portalGrantId: session.grantId,
      portalLinkKind: "review",
      organizationId: session.organizationId,
      workspaceIds: [session.workspaceId],
    },
    run,
  );

/** The live grant behind the device cookie of a request, or undefined. */
export async function resolvePortal(pool: AppPool, headers: Headers): Promise<PortalSession | undefined> {
  const device = presentedDevice(headers);
  if (device === undefined) return undefined;
  const found = await withSystem(pool, "portal_context", (tx) =>
    tx.query("SELECT * FROM app.portal_context($1)", [device]),
  );
  const row = found.rows[0];
  if (row === undefined) return undefined;
  const parsed = sessionRow.parse(row);
  return {
    grantId: parsed.grant_id,
    workspaceId: parsed.workspace_id,
    organizationId: parsed.organization_id,
    expiresAt: parsed.expires_at,
  };
}
