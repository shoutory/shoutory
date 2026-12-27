import type { Context } from "hono";
import { Refusal } from "../errors/refusal.js";

const MAX_LENGTH = 255;
// Visible ASCII characters (no space).
const VISIBLE = /^[\x21-\x7e]+$/;

// The server names its own content keys with this prefix, so a client key may not.
export const RESERVED_PREFIX = "fb:";

function faultOfKey(key: string) {
  if (key.startsWith(RESERVED_PREFIX)) return "idempotency_key_reserved";
  if (key.length > MAX_LENGTH) return "idempotency_key_too_long";
  return VISIBLE.test(key) ? undefined : "idempotency_key_invalid";
}

export function requireIdempotencyKey(c: Context): string {
  const key = c.req.header("idempotency-key");
  const reason = key ? faultOfKey(key) : "idempotency_key_required";
  if (!key || reason !== undefined) {
    throw new Refusal(
      "validation_failed",
      `the request needs an Idempotency-Key of 1 to ${MAX_LENGTH} printable characters that does not start with ${RESERVED_PREFIX}`,
      { details: { reason: reason ?? "idempotency_key_required" } },
    );
  }
  return key;
}
