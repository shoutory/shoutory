import type { TenantTx } from "@shoutory/db/context";
import { z } from "zod";
import { boundSearch, foldedMatch, pageQuery, printable, searchText } from "../http/input.js";
import { CURSOR_MAX, orderOf, SORTS, startOf } from "./library-order.js";

// An allowlist of columns: the storage key, the uploader, the codec facts and the deletion stamp are never answered.
export const ANSWER = `a.id, a.file_name, a.mime, a.byte_size::float8 AS byte_size, a.width, a.height, a.duration_ms,
  encode(a.sha256, 'hex') AS sha256, a.state, a.reject_reason, a.in_library, a.tags, a.alt_text, a.source,
  a.created_at,
  (SELECT coalesce(jsonb_object_agg(d.profile, d.state), '{}') FROM app.media_derivatives AS d
    WHERE d.workspace_id = a.workspace_id AND d.media_id = a.id) AS derivatives`;

export const listQuery = z.strictObject({
  ...pageQuery.shape,
  cursor: z.string().max(CURSOR_MAX).optional(),
  sort: z.enum(SORTS).optional(),
  q: searchText(255).optional(),
  type: z.enum(["image", "video"]).optional(),
  state: z.enum(["pending_upload", "uploaded", "scanning", "processing", "ready", "rejected"]).optional(),
  tag: printable(64).optional(),
  in_library: z.enum(["true", "false"]).optional(),
});

export async function list(tx: TenantTx, workspaceId: string, query: z.infer<typeof listQuery>) {
  const sort = query.sort ?? "newest";
  const order = orderOf(sort);
  const start = startOf(sort, query.cursor);
  // An order by a value no index holds reads every row of the workspace, so it is bounded in time like a search.
  await boundSearch(tx, query.q ?? (order.value ? sort : undefined));
  const found = await tx.query(
    `SELECT ${ANSWER} FROM app.media_assets AS a
     WHERE a.workspace_id = $1 AND a.state <> 'deleted' AND ($2::uuid IS NULL OR ${order.after})
       AND ${foldedMatch("$3", "app.search_fold(a.file_name)")}
       AND ($4::text IS NULL OR a.mime LIKE $4 || '/%')
       AND ($5::text IS NULL OR a.state = $5)
       AND ($6::text IS NULL OR $6 = ANY (a.tags))
       AND ($7::boolean IS NULL OR a.in_library = $7)
     ORDER BY ${order.by} LIMIT $8`,
    [
      workspaceId,
      start.id,
      query.q ?? null,
      query.type ?? null,
      query.state ?? null,
      query.tag ?? null,
      query.in_library === undefined ? null : query.in_library === "true",
      query.limit,
      ...(order.value ? [start.value] : []),
    ],
  );
  return found.rows;
}
