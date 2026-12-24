import type { AuthorizedScope } from "@shoutory/core/authz/scope";
import { altTextSchema } from "@shoutory/core/content";
import { isImageType, isVideoType } from "@shoutory/core/media";
import type { StorageDriver } from "@shoutory/core/storage";
import type { TenantTx } from "@shoutory/db/context";
import { z } from "zod";
import { storedLimitsOf } from "../../channels/stored-limits.js";
import { Refusal } from "../../errors/refusal.js";
import { type App, defineRoute } from "../define-route.js";
import { boundSearch, foldedMatch, pageAnswer, pageQuery, printable, searchText } from "../input.js";
import { channelFit, type Providers, readyMediaOf } from "../posts/resolve.js";
import { CURSOR_MAX, cursorAfter, orderOf, SORTS, startOf } from "./library-order.js";
import { rangedAnswer } from "./range.js";
import {
  assetOf,
  BASE,
  callDefiner,
  conflict,
  EDIT_SPLIT,
  mediaParams,
  VIEW_SPLIT,
  workspaceParams,
} from "./shared.js";

// An allowlist of columns: the storage key, the uploader, the codec facts and the deletion stamp are never answered.
const ANSWER = `a.id, a.file_name, a.mime, a.byte_size::float8 AS byte_size, a.width, a.height, a.duration_ms,
  encode(a.sha256, 'hex') AS sha256, a.state, a.reject_reason, a.in_library, a.tags, a.alt_text, a.source,
  a.created_at,
  (SELECT coalesce(jsonb_object_agg(d.profile, d.state), '{}') FROM app.media_derivatives AS d
    WHERE d.workspace_id = a.workspace_id AND d.media_id = a.id) AS derivatives`;

const listQuery = z.strictObject({
  ...pageQuery.shape,
  cursor: z.string().max(CURSOR_MAX).optional(),
  sort: z.enum(SORTS).optional(),
  q: searchText(255).optional(),
  type: z.enum(["image", "video"]).optional(),
  state: z.enum(["pending_upload", "uploaded", "scanning", "processing", "ready", "rejected"]).optional(),
  tag: printable(64).optional(),
  in_library: z.enum(["true", "false"]).optional(),
});

// The bounds of the tags column, checked here so a long tag is a refusal of the input, never a failed statement.
const metadataBody = z
  .strictObject({
    file_name: printable(255).optional(),
    tags: z.array(printable(64)).max(32).optional(),
    add_tags: z.array(printable(64)).max(32).optional(),
    in_library: z.boolean().optional(),
    // The file's default; null clears it.
    alt_text: altTextSchema.nullable().optional(),
  })
  .refine((body) => Object.keys(body).length > 0, { message: "nothing to change" });

/** A copy that may be asked for by name: the thumbnail, the plain copy, or one fitted to a channel's limits. */
export const servedProfile = z.union([z.enum(["thumb", "stripped"]), z.string().regex(/^fit-\d+-\d+$/)]);
const derivativeParams = z.strictObject({ ...mediaParams.shape, profile: servedProfile });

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

// Delete is offered only in the states the delete definer accepts.
const DELETABLE = new Set(["ready", "rejected"]);

function actionsOf(scope: AuthorizedScope, state: unknown): string[] {
  if (!scope.permissions.has("library.edit")) return [];
  return typeof state === "string" && DELETABLE.has(state) ? ["edit", "delete"] : ["edit"];
}

// What one medium answers to a browser, a key or a token alike.
const mediumOutput = z.object({
  id: z.string(),
  file_name: z.string(),
  mime: z.string().nullable(),
  byte_size: z.number().int().nullable(),
  width: z.number().int().nullable(),
  height: z.number().int().nullable(),
  duration_ms: z.number().int().nullable(),
  sha256: z.string().nullable(),
  state: z.enum(["pending_upload", "uploaded", "scanning", "processing", "ready", "rejected"]),
  reject_reason: z.string().nullable(),
  in_library: z.boolean(),
  tags: z.array(z.string()),
  alt_text: z.string().nullable().describe("The default text a new use of the file copies."),
  source: z.enum(["upload", "url_import", "ai", "editor"]),
  created_at: z.date(),
  derivatives: z.object({ thumb: z.string().optional(), stripped: z.string().optional() }),
  post_count: z.number().int(),
  actions: z.array(z.enum(["edit", "delete"])),
});

async function one(tx: TenantTx, scope: AuthorizedScope, id: string) {
  const found = await tx.query(
    `SELECT ${ANSWER}, (SELECT count(DISTINCT v.post_id)::int FROM app.post_media AS m
       JOIN app.post_variants AS v ON v.workspace_id = m.workspace_id AND v.id = m.variant_id
       WHERE m.workspace_id = a.workspace_id AND m.media_id = a.id) AS post_count
     FROM app.media_assets AS a WHERE a.workspace_id = $1 AND a.id = $2 AND a.state <> 'deleted'`,
    [scope.workspaceId, id],
  );
  const row = found.rows[0];
  if (!row) throw new Refusal("not_found", "media row not visible");
  return { ...row, actions: actionsOf(scope, row.state) };
}

function registerList(app: App): void {
  defineRoute(app, {
    method: "get",
    path: BASE,
    policy: "session",
    access: VIEW_SPLIT,
    params: workspaceParams,
    query: listQuery,
    handler: async ({ c, scoped, query }) => {
      const rows = await scoped(false, async (tx, scope) =>
        (await list(tx, scope.workspaceId, query)).map((row) => ({
          ...row,
          actions: actionsOf(scope, row.state),
        })),
      );
      const last = rows.length === query.limit ? rows.at(-1) : undefined;
      const next = last ? cursorAfter(query.sort ?? "newest", last) : null;
      return c.json({ data: rows, meta: { next_cursor: next } }, 200);
    },
  });
  defineRoute(app, {
    method: "get",
    path: `${BASE}/{media_id}`,
    policy: "either",
    scope: "media:read",
    publicApi: true,
    output: mediumOutput,
    access: VIEW_SPLIT,
    params: mediaParams,
    handler: ({ scoped, params }) => scoped(false, (tx, scope) => one(tx, scope, params.media_id)),
  });
}

// A stripped copy keeps the type of its original only when that is a media type; a thumbnail is always WebP.
export const typeOf = (profile: string, mime: string | null) => {
  if (profile === "thumb") return "image/webp";
  return mime !== null && (isImageType(mime) || isVideoType(mime)) ? mime : "application/octet-stream";
};

interface Derivative {
  object_key: string;
  sha256: string;
  byte_size: number;
  mime: string | null;
}

function registerDerivative(app: App, storage: StorageDriver): void {
  defineRoute(app, {
    method: "get",
    path: `${BASE}/{media_id}/derivatives/{profile}`,
    policy: "session",
    access: VIEW_SPLIT,
    params: derivativeParams,
    handler: async ({ c, scoped, params }) => {
      const found = await scoped(false, (tx, scope) =>
        tx.query<Derivative>(
          `SELECT d.object_key, encode(d.sha256, 'hex') AS sha256, d.byte_size::float8 AS byte_size, a.mime
           FROM app.media_derivatives AS d JOIN app.media_assets AS a
             ON a.workspace_id = d.workspace_id AND a.id = d.media_id
           WHERE d.workspace_id = $1 AND d.media_id = $2 AND d.profile = $3 AND d.state = 'ready'
             AND a.state = 'ready'`,
          [scope.workspaceId, params.media_id, params.profile],
        ),
      );
      const derivative = found.rows[0];
      if (!derivative) throw new Refusal("not_found", "derivative not ready");
      const answer = await rangedAnswer(c.req.raw, {
        size: derivative.byte_size,
        sha256: derivative.sha256,
        headers: {
          "content-type": typeOf(params.profile, derivative.mime),
          "x-content-type-options": "nosniff",
          "cache-control": "private, no-cache",
        },
        open: (range) => storage.get(derivative.object_key, range),
      });
      if (answer === null) throw new Refusal("not_found", "derivative object is missing");
      return answer;
    },
  });
}

function registerChanges(app: App): void {
  defineRoute(app, {
    method: "patch",
    path: `${BASE}/{media_id}`,
    policy: "session",
    access: EDIT_SPLIT,
    params: mediaParams,
    body: metadataBody,
    handler: ({ scoped, params, body }) =>
      scoped(true, async (tx, scope) => {
        const set = await callDefiner<{ added: boolean }>(
          tx,
          "SELECT app.media_set_metadata($1, $2, $3, $4, $5, $6, $7) AS added",
          [
            scope.workspaceId,
            params.media_id,
            body.file_name ?? null,
            body.tags ?? null,
            body.in_library ?? null,
            body.add_tags ?? null,
            // The definer keeps the text on null and clears it on an empty string.
            body.alt_text === undefined ? null : (body.alt_text ?? ""),
          ],
        );
        return { ...(await one(tx, scope, params.media_id)), tags_added: set.added };
      }),
  });
  // The medium leaves the library and is deleted unless a post, a pending publish or the avatar still holds it; its
  // files are removed later by the media cleanup.
  defineRoute(app, {
    method: "delete",
    path: `${BASE}/{media_id}`,
    policy: "session",
    access: EDIT_SPLIT,
    params: mediaParams,
    handler: async ({ scoped, params }) => {
      await scoped(true, (tx, scope) =>
        callDefiner(tx, "SELECT app.media_delete($1, $2)", [scope.workspaceId, params.media_id]),
      );
      return new Response(null, { status: 204 });
    },
  });
}

async function fitOf(
  tx: TenantTx,
  workspaceId: string,
  id: string,
  providers: Providers,
  page: z.infer<typeof pageQuery>,
) {
  if ((await assetOf(tx, workspaceId, id)).state === "deleted")
    throw new Refusal("not_found", "media row not visible");
  const medium = (await readyMediaOf(tx, workspaceId, [id])).get(id);
  if (!medium) throw conflict("not_ready");
  const channels = await tx.query<{ id: string; provider_id: string }>(
    `SELECT id, provider_id FROM app.channels
     WHERE workspace_id = $1 AND connection_state = 'connected' AND ($2::uuid IS NULL OR id > $2::uuid)
     ORDER BY id LIMIT $3`,
    [workspaceId, page.cursor ?? null, page.limit],
  );
  const ids = channels.rows.map((channel) => channel.id);
  const stored = await storedLimitsOf(tx, workspaceId, ids);
  return channels.rows.map((channel) => ({
    channel_id: channel.id,
    ...channelFit(medium, providers, channel.provider_id, stored.get(channel.id)),
  }));
}

function registerFit(app: App, providers: Providers): void {
  defineRoute(app, {
    method: "get",
    path: `${BASE}/{media_id}/fit`,
    policy: "session",
    access: VIEW_SPLIT,
    params: mediaParams,
    query: pageQuery,
    handler: async ({ c, scoped, params, query }) => {
      const rows = await scoped(false, (tx, scope) =>
        fitOf(tx, scope.workspaceId, params.media_id, providers, query),
      );
      return pageAnswer(c, rows, query.limit, "channel_id");
    },
  });
}

export function registerLibrary(app: App, storage: StorageDriver, providers: Providers): void {
  registerList(app);
  registerDerivative(app, storage);
  registerChanges(app);
  registerFit(app, providers);
}
