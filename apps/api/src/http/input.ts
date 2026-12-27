import type { TenantTx } from "@shoutory/db/context";
import type { Context } from "hono";
import { z } from "zod";
import { Refusal } from "../errors/refusal.js";
import { nameOf } from "../names.js";
import type { AppEnv } from "./define-route.js";

export const nameSchema = nameOf(128);

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

export const pageQuery = z.strictObject({
  cursor: z
    .uuid()
    .transform((id) => id.toLowerCase())
    .optional(),
  // Digits only: `Number()` would take "0x10", "1e1" and "5.0" as 16, 10 and 5.
  limit: z
    .string()
    .regex(/^\d{1,3}$/)
    .transform(Number)
    .pipe(z.number().int().min(1).max(MAX_LIMIT))
    // The document would otherwise say "a string": it sees the input of the pipe, not the number it must spell.
    .meta({ type: "integer", minimum: 1, maximum: MAX_LIMIT, default: DEFAULT_LIMIT })
    .default(DEFAULT_LIMIT),
});

/** The query of a list answered in the page envelope: its cursor is the signed one the previous page carried. */
export const signedPageQuery = pageQuery.extend({ cursor: z.string().max(512).optional() });

/** Visible text of 1 to `max` characters: no control character, so a NUL never reaches the database. */
export const printable = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .regex(/^[^\p{Cc}]+$/u);

/** The `q` of a list: trimmed, then 1 to `max` printable characters. */
export const searchText = (max = 64) => z.string().trim().pipe(printable(max));

/**
 * The condition of a search over one expression that is already folded; `param` is the SQL parameter holding q, NULL
 * for no search. A needle that folds to nothing matches nothing, and the needle is a plain string, so `%` and `_` in it
 * are ordinary characters.
 */
export const foldedMatch = (param: string, folded: string): string =>
  `(${param}::text IS NULL OR (app.search_fold(${param}::text) <> '' AND position(app.search_fold(${param}::text) IN ${folded}) > 0))`;

/** A search is bounded in time, whatever the size of the workspace. */
export const boundSearch = (tx: TenantTx, q: string | undefined) =>
  q === undefined ? undefined : tx.query("SET LOCAL statement_timeout = '5s'");

const createKeySchema = z
  .uuid({ version: "v7" })
  .transform((id) => id.toLowerCase())
  .optional();

/** A create's optional `Idempotency-Key`: a UUIDv7 that becomes the new row's id, so a retry finds the row it made. */
export function createKey(c: Context<AppEnv>): string | null {
  const parsed = createKeySchema.safeParse(c.req.header("idempotency-key"));
  if (!parsed.success) throw new Refusal("validation_failed", "Idempotency-Key is not a UUIDv7");
  return parsed.data ?? null;
}

export const createdAnswer = (
  c: Context<AppEnv>,
  data: Record<string, unknown>,
  replayed: boolean,
): Response => c.json({ data }, replayed ? 200 : 201);

export function pageAnswer(
  c: Context<AppEnv>,
  rows: Array<Record<string, unknown>>,
  limit: number,
  cursorField = "id",
  extraMeta: Record<string, unknown> = {},
): Response {
  const last = rows[rows.length - 1];
  const next = rows.length === limit && last ? String(last[cursorField]) : null;
  return c.json({ data: rows, meta: { ...extraMeta, next_cursor: next } }, 200);
}
