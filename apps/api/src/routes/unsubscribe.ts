import { createHmac, timingSafeEqual } from "node:crypto";
import type { SealedSecret } from "@shoutory/core/crypto";
import { pepperVersion } from "@shoutory/core/crypto/digest";
import { LABELLED_BY_FIRST } from "@shoutory/db/context/pepper";
import type { AppPool } from "@shoutory/db/pool";
import { z } from "zod";
import type { AuthService } from "../auth/auth.js";
import { emailDigest } from "../auth/throttle.js";
import { Refusal } from "../errors/refusal.js";
import { type App, defineRoute } from "./define-route.js";

// Stateless token: the HMAC under the pepper proves the mail sender minted it.
const mac = (pepper: SealedSecret, digest: string): string =>
  createHmac("sha256", Buffer.from(pepper.expose())).update(`unsubscribe:${digest}`).digest("base64url");

export function unsubscribeToken(pepper: SealedSecret, address: string): string {
  const digest = emailDigest(pepper, address);
  return `${Buffer.from(digest, "hex").toString("base64url")}.${mac(pepper, digest)}`;
}

const TOKEN = /^([A-Za-z0-9_-]{43})\.([A-Za-z0-9_-]{43})$/;

function digestOfToken(pepper: SealedSecret, token: string): string | undefined {
  const found = TOKEN.exec(token);
  if (!found) return undefined;
  const digest = Buffer.from(found[1] ?? "", "base64url").toString("hex");
  const given = Buffer.from(found[2] ?? "", "base64url");
  const expected = Buffer.from(mac(pepper, digest), "base64url");
  return given.length === expected.length && timingSafeEqual(given, expected) ? digest : undefined;
}

// The digest a link carries and the pepper that signed it, the one in use tried first.
function signerOf(peppers: readonly SealedSecret[], token: string) {
  for (const pepper of peppers) {
    const digest = digestOfToken(pepper, token);
    if (digest !== undefined) return { digest, pepper };
  }
  return undefined;
}

// A bad token is a 404, not a validation error: the path says nothing a client could correct.
const params = z.strictObject({ token: z.string().max(256) });

// Mailbox providers post one-click requests (RFC 8058) from shared source addresses, so a valid token costs no bucket
// token: only the pepper holder mints one and the write is idempotent. A bad token spends the client's bucket, which
// limits guessing.
export function registerUnsubscribe(app: App, auth: AuthService, pool: AppPool): void {
  defineRoute(app, {
    method: "post",
    path: "/api/v1/unsubscribe/{token}",
    policy: "public",
    access: "none",
    csrf: "token",
    params,
    handler: async ({ params: { token }, clientAddress }) => {
      const found = signerOf([auth.mail.pepper, ...(auth.mail.previousPeppers ?? [])], token);
      if (!found) {
        await auth.throttle.spendIp("unsubscribe", clientAddress);
        throw new Refusal("not_found", "no such unsubscribe link");
      }
      // The row is labelled with the pepper the link's digest was made with, which may be a previous one.
      await pool.query(`SELECT app.email_suppression_add($2, 'unsubscribe') ${LABELLED_BY_FIRST}`, [
        pepperVersion(found.pepper),
        found.digest,
      ]);
      return null;
    },
  });
}
