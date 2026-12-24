import { createHmac } from "node:crypto";
import type { SealedSecret } from "./envelope.js";

/** A pepper's name: it can be written down and shown, and the pepper cannot be had from it. */
export function pepperVersion(pepper: SealedSecret): string {
  return createHmac("sha256", Buffer.from(pepper.expose())).update("version").digest("hex").slice(0, 8);
}

// The purpose keeps the uses of one pepper apart.
export function pepperDigest(pepper: SealedSecret, purpose: string, value: string): string {
  return createHmac("sha256", Buffer.from(pepper.expose())).update(`${purpose}:${value}`).digest("hex");
}
