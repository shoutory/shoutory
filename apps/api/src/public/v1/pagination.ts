import { createHash, createHmac, hkdfSync, timingSafeEqual } from "node:crypto";
import type { KeyProvider } from "@shoutory/core/keys";
import { z } from "zod";
import { Refusal } from "../../errors/refusal.js";

const LIFETIME_MS = 24 * 60 * 60 * 1000;
const MAX_CURSOR_LENGTH = 512;
const SUBKEY_INFO = "shoutory:cursor";
const SUBKEY_BYTES = 32;

/** The sort key of a list: equal timestamps never skip or repeat a row because the id breaks the tie; a list ordered by id alone has no timestamp. */
const positionSchema = z.strictObject({ createdAt: z.string().max(40).optional(), id: z.uuid() });
type Position = z.infer<typeof positionSchema>;

interface CursorBinding {
  readonly workspaceId: string;
  /** The route template, never the raw path. */
  readonly route: string;
}

const payloadSchema = z.strictObject({
  w: z.uuid(),
  r: z.string().length(16),
  p: positionSchema,
  e: z.number().int(),
});

const routeDigest = (route: string): string => createHash("sha256").update(route).digest("hex").slice(0, 16);

// A cursor is signed, not secret: it carries a position the caller could have read from the list. The subkey is derived
// from the key ring's key, so a rotation reaches cursors the way it reaches sealed secrets, with no new credential kind.
const subkeyOf = (keys: KeyProvider, keyId: string): Buffer =>
  Buffer.from(hkdfSync("sha256", keys.getKey(keyId), Buffer.alloc(0), SUBKEY_INFO, SUBKEY_BYTES));

const signature = (keys: KeyProvider, keyId: string, signed: string): Buffer =>
  createHmac("sha256", subkeyOf(keys, keyId)).update(signed).digest();

function refused(): never {
  throw new Refusal("validation_failed", "cursor refused", { details: { target: "cursor" } });
}

// The encoded payload of a cursor whose signature holds under a loaded key (the active one or an earlier one).
function signedBody(keys: KeyProvider, cursor: string): string {
  const parts = cursor.length <= MAX_CURSOR_LENGTH ? cursor.split(".") : [];
  const [keyId, body, mac] = parts;
  if (parts.length !== 3 || keyId === undefined || body === undefined || mac === undefined) return refused();
  if (!keys.has(keyId)) return refused();
  // The exact text that was written: a decoder lenient about the unused bits of the last character would accept a
  // second spelling of the same signature.
  const expected = Buffer.from(signature(keys, keyId, `${keyId}.${body}`).toString("base64url"));
  const given = Buffer.from(mac);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return refused();
  return body;
}

export interface CursorCodec {
  seal(binding: CursorBinding, position: Position): string;
  /** The position of a cursor this codec signed for this workspace and route; anything else is one refusal. */
  open(cursor: string, binding: CursorBinding): Position;
}

export function createCursorCodec(options: { keys: KeyProvider; now: () => number }): CursorCodec {
  const { keys, now } = options;
  return {
    seal(binding, position) {
      const keyId = keys.activeKeyId();
      const payload = {
        w: binding.workspaceId,
        r: routeDigest(binding.route),
        p: position,
        e: now() + LIFETIME_MS,
      };
      const signed = `${keyId}.${Buffer.from(JSON.stringify(payload)).toString("base64url")}`;
      return `${signed}.${signature(keys, keyId, signed).toString("base64url")}`;
    },
    open(cursor, binding) {
      const body = signedBody(keys, cursor);
      const payload = payloadSchema.safeParse(JSON.parse(Buffer.from(body, "base64url").toString("utf8")));
      if (!payload.success) return refused();
      const { w, r, p, e } = payload.data;
      if (w !== binding.workspaceId || r !== routeDigest(binding.route) || now() > e) return refused();
      return p;
    },
  };
}
