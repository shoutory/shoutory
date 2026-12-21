import type { Context } from "hono";
import { Refusal } from "../errors/refusal.js";

// 1 to 255 visible ASCII characters (no space).
const KEY = /^[\x21-\x7e]{1,255}$/;

// The server names its own content keys with this prefix, so a client key may not.
export const RESERVED_PREFIX = "fb:";

export function requireIdempotencyKey(c: Context): string {
  const key = c.req.header("idempotency-key");
  if (key?.startsWith(RESERVED_PREFIX)) {
    throw new Refusal("validation_failed", `an Idempotency-Key may not start with ${RESERVED_PREFIX}`, {
      details: { reason: "idempotency_key_reserved" },
    });
  }
  if (key === undefined || !KEY.test(key)) {
    throw new Refusal(
      "validation_failed",
      "the request needs an Idempotency-Key of 1 to 255 printable characters",
      {
        details: { reason: "idempotency_key_required" },
      },
    );
  }
  return key;
}
