import { z } from "zod";
import { Refusal } from "../../errors/refusal.js";

export const SORTS = ["newest", "oldest", "name", "size"] as const;
export type Sort = (typeof SORTS)[number];

// The longest name a file can have, four bytes a character, is about 1,450 characters as a cursor.
export const CURSOR_MAX = 1536;

interface Order {
  /** The ORDER BY list. */
  readonly by: string;
  /** What comes after the cursor's row: `$2` is its id and `$9` its sort value. */
  readonly after: string;
  /** The row's sort value, for an order that is not by id alone. */
  readonly value?: { readonly of: (row: Record<string, unknown>) => unknown; readonly read: z.ZodType };
}

// A file with no size yet counts as -1, which puts it after every file that has one.
const ORDERS: Record<Sort, Order> = {
  newest: { by: "a.id DESC", after: "a.id < $2::uuid" },
  oldest: { by: "a.id", after: "a.id > $2::uuid" },
  name: {
    by: "app.search_fold(a.file_name), a.id",
    after: "(app.search_fold(a.file_name), a.id) > (app.search_fold($9::text), $2::uuid)",
    value: { of: (row) => row.file_name, read: z.string().regex(/^[^\0]*$/) },
  },
  size: {
    by: "coalesce(a.byte_size, -1) DESC, a.id DESC",
    after: "(coalesce(a.byte_size, -1), a.id) < ($9::bigint, $2::uuid)",
    value: { of: (row) => row.byte_size ?? -1, read: z.number().int().min(-1) },
  },
};

export const orderOf = (sort: Sort): Order => ORDERS[sort];

const rowId = z.uuid().transform((id) => id.toLowerCase());

function decoded(cursor: string): unknown {
  try {
    return JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

/** Where a page starts. The newest first takes the row's id; every other cursor names its order. */
export function startOf(sort: Sort, cursor: string | undefined): { id: string | null; value: unknown } {
  if (cursor === undefined) return { id: null, value: null };
  const shape = z.strictObject({
    s: z.literal(sort),
    id: rowId,
    ...(ORDERS[sort].value ? { v: ORDERS[sort].value.read } : {}),
  });
  const read = sort === "newest" ? rowId.safeParse(cursor) : shape.safeParse(decoded(cursor));
  if (!read.success) throw new Refusal("validation_failed", "the cursor is not one this order gave");
  if (typeof read.data === "string") return { id: read.data, value: null };
  return { id: read.data.id, value: "v" in read.data ? read.data.v : null };
}

export function cursorAfter(sort: Sort, row: Record<string, unknown>): string {
  if (sort === "newest") return String(row.id);
  const value = ORDERS[sort].value;
  const key = { s: sort, id: row.id, ...(value ? { v: value.of(row) } : {}) };
  return Buffer.from(JSON.stringify(key)).toString("base64url");
}
