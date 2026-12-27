import { createHmac, timingSafeEqual } from "node:crypto";
import type { SealedSecret } from "@shoutory/core/crypto";
import { emailDigest } from "../auth/throttle.js";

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
export function signerOf(peppers: readonly SealedSecret[], token: string) {
  for (const pepper of peppers) {
    const digest = digestOfToken(pepper, token);
    if (digest !== undefined) return { digest, pepper };
  }
  return undefined;
}
