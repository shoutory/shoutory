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

export type LinkKind = "review" | "calendar" | "preview" | "connect";

export interface PortalSession {
  /** The id of the review grant, or of the share link for a share session. */
  readonly grantId: string;
  readonly linkKind: LinkKind;
  /** The digest of the device cookie this request presented. */
  readonly device: Buffer;
  readonly workspaceId: string;
  readonly organizationId: string;
  readonly expiresAt: Date;
}

const reviewRow = z.object({
  grant_id: z.uuid(),
  workspace_id: z.uuid(),
  organization_id: z.uuid(),
  expires_at: z.coerce.date(),
});

const shareRow = z.object({
  link_id: z.uuid(),
  workspace_id: z.uuid(),
  organization_id: z.uuid(),
  kind: z.enum(["calendar", "preview", "connect"]),
  expires_at: z.coerce.date(),
});

/** The live session of a route for one kind of link, or the one refusal every dead or other-kind cookie gets. */
export async function requirePortal(
  portal: () => Promise<PortalSession | undefined>,
  kind: LinkKind,
): Promise<PortalSession> {
  const session = await portal();
  if (session?.linkKind !== kind) throw new Refusal("unauthenticated", "no live session");
  return session;
}

/** The live session of a share link of any kind; a review session or no session gets the one refusal. */
export async function requireShare(portal: () => Promise<PortalSession | undefined>): Promise<PortalSession> {
  const session = await portal();
  if (session === undefined || session.linkKind === "review") {
    throw new Refusal("unauthenticated", "no live session");
  }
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
      portalLinkKind: session.linkKind,
      organizationId: session.organizationId,
      workspaceIds: [session.workspaceId],
    },
    run,
  );

/** The live review grant or share link behind the device cookie of a request, or undefined; the last link opened wins. */
export async function resolvePortal(pool: AppPool, headers: Headers): Promise<PortalSession | undefined> {
  const device = presentedDevice(headers);
  if (device === undefined) return undefined;
  const review = await withSystem(pool, "portal_context", (tx) =>
    tx.query("SELECT * FROM app.portal_context($1)", [device]),
  );
  if (review.rows[0] !== undefined) {
    const parsed = reviewRow.parse(review.rows[0]);
    return {
      grantId: parsed.grant_id,
      linkKind: "review",
      device,
      workspaceId: parsed.workspace_id,
      organizationId: parsed.organization_id,
      expiresAt: parsed.expires_at,
    };
  }
  const share = await withSystem(pool, "share_context", (tx) =>
    tx.query("SELECT * FROM app.share_context($1)", [device]),
  );
  if (share.rows[0] === undefined) return undefined;
  const parsed = shareRow.parse(share.rows[0]);
  return {
    grantId: parsed.link_id,
    linkKind: parsed.kind,
    device,
    workspaceId: parsed.workspace_id,
    organizationId: parsed.organization_id,
    expiresAt: parsed.expires_at,
  };
}
