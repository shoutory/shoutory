import { type Permission, ROLE_PERMISSIONS, type WorkspaceRole } from "@shoutory/core/authz";
import type { Context } from "hono";
import { z } from "zod";
import type { AppEnv } from "../define-route.js";

export const permitted = (role: string, permission: Permission): boolean =>
  Object.hasOwn(ROLE_PERMISSIONS, role) && ROLE_PERMISSIONS[role as WorkspaceRole].includes(permission);

// The all-clients reads share one way in (an organization the caller reaches) and one way of paging: a keyset the
// last row carries, 50 rows at most, and no total, so a page never says how many clients lie beyond the caller's reach.
export const ACCESS = { organization: "organization_id" } as const;
export const organizationParams = z.strictObject({
  organization_id: z.uuid().transform((id) => id.toLowerCase()),
});

const PAGE_MAX = 50;
export const pageLimit = z
  .string()
  .regex(/^\d{1,3}$/)
  .transform(Number)
  .pipe(z.number().int().min(1).max(PAGE_MAX))
  .default(PAGE_MAX);

const MAX_CURSOR = 400;

function decode(raw: string): unknown {
  try {
    return JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

/** A cursor this list gave: base64url JSON of the last row's sort key, checked against `key`. */
export function cursorOf<K extends z.ZodType>(key: K) {
  return z
    .string()
    .max(MAX_CURSOR)
    .transform((raw, ctx): z.output<K> => {
      const found = key.safeParse(decode(raw));
      if (found.success) return found.data;
      ctx.addIssue({ code: "custom", message: "the cursor is not one this list gave" });
      return z.NEVER;
    })
    .optional();
}

const encodeCursor = (key: Record<string, unknown>): string =>
  Buffer.from(JSON.stringify(key)).toString("base64url");

/** `rows` holds up to one row more than `limit`; that extra row only says there is a next page. */
export function pageAnswer<Row extends Record<string, unknown>>(
  c: Context<AppEnv>,
  rows: readonly Row[],
  limit: number,
  keyOf: (row: Row) => Record<string, unknown>,
  show: (row: Row) => unknown = (row) => row,
  more: Record<string, unknown> = {},
): Response {
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  const next = rows.length > limit && last ? encodeCursor(keyOf(last)) : null;
  return c.json({ data: page.map(show), meta: { next_cursor: next, ...more } }, 200);
}
