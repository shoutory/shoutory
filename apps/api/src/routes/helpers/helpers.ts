import type { AuditAction } from "@shoutory/core/audit/actions";
import type { AuthorizedScope } from "@shoutory/core/authz/scope";
import { type Draft, draftSchema } from "@shoutory/core/content";
import { GROUP_LIMITS, hashtagTag } from "@shoutory/core/content/hashtags";
import { VARIABLE_NAME } from "@shoutory/core/content/variables";
import type { TenantTx } from "@shoutory/db/context";
import { z } from "zod";
import { callDefiner } from "../../errors/definer-refusal.js";
import { Refusal } from "../../errors/refusal.js";
import { type App, defineRoute, EDIT } from "../../http/define-route.js";
import { requireIdempotencyKey } from "../../http/idempotency-key.js";
import { boundSearch, foldedMatch, pageAnswer, pageQuery, searchText } from "../../http/input.js";
import { livePost } from "../../posts/preconditions.js";
import { type Providers, recordedDraft, withAiMarks } from "../../posts/resolve.js";
import { audited, type IpHmac } from "../labels/labels.js";
import { registerDrafts } from "./drafts.js";

// The saved text of a workspace: snippets, signatures and variables (one table), hashtag groups, templates and ideas. Reads
// need posts.view and every write posts.edit; the definers write and check the caller again, and each write audits after
// the definer, so the audit lock comes last. A list answers a preview of each body and the page of a cursor.
const uuid = z.uuid().transform((id) => id.toLowerCase());
const workspaceParams = z.strictObject({ workspace_id: uuid });
const itemParams = z.strictObject({ workspace_id: uuid, id: uuid });
const VIEW = { workspace: "workspace_id", permission: "posts.view" } as const;
const listQuery = z.strictObject({
  cursor: pageQuery.shape.cursor,
  limit: pageQuery.shape.limit.removeDefault().default(50),
});
// Templates and ideas can be searched; snippets and hashtag groups refuse a `q`.
const searchableQuery = listQuery.extend({ q: searchText().optional() });
const unsearchableQuery = listQuery.extend({ q: z.never().optional() });
const version = z.int().positive();
const name = z.string().trim().min(1).max(60);

const snippetFields = {
  kind: z.enum(["snippet", "signature", "variable"]),
  name,
  body: z.string().min(1).max(2000),
};
const variableRule = [
  (one: { kind: string; name: string; body: string }) =>
    one.kind !== "variable" || (VARIABLE_NAME.test(one.name) && one.body.length <= 500),
  { message: "a variable has a lower-case name of at most 32 characters and a value of at most 500" },
] as const;
const snippetBody = z.strictObject(snippetFields).refine(...variableRule);
const snippetUpdate = z.strictObject({ ...snippetFields, version }).refine(...variableRule);
const groupBody = z.strictObject({
  name,
  tags: z.array(hashtagTag).min(1).max(GROUP_LIMITS.tags),
});
const templateFields = {
  name,
  draft: draftSchema,
  label_ids: z.array(uuid).max(10).default([]),
};
// `post_id` names the post a new template is made from, so its AI marks can be kept.
const templateBody = z.strictObject({ ...templateFields, post_id: uuid.optional() });
const templateUpdate = z.strictObject({ ...templateFields, draft: draftSchema.optional(), version });
const ideaBody = z.strictObject({
  title: z.string().trim().min(1).max(120),
  body: z.string().max(5000).default(""),
});

// The draft of the post a new template names, read by the person's own rights.
async function postDraft(tx: TenantTx, scope: AuthorizedScope, postId: string) {
  const post = await livePost(tx, scope, postId);
  return recordedDraft(tx, scope.workspaceId, postId, post.current_version_id);
}

async function storedDraft(tx: TenantTx, workspaceId: string, templateId: string) {
  const found = await tx.query<{ snapshot: unknown }>(
    "SELECT snapshot FROM app.templates WHERE workspace_id = $1 AND id = $2",
    [workspaceId, templateId],
  );
  return z.object({ variants: draftSchema.shape.variants }).safeParse(found.rows[0]?.snapshot).data;
}

// A template's marks are judged against the post it is made from, or against what it held before.
async function markedTemplate<B extends { draft?: Draft | undefined; post_id?: string | undefined }>(
  tx: TenantTx,
  scope: AuthorizedScope,
  target: string | null,
  body: B,
): Promise<B> {
  if (body.draft === undefined) return body;
  let source: Draft | undefined;
  if (target !== null) source = await storedDraft(tx, scope.workspaceId, target);
  else if (body.post_id !== undefined) source = await postDraft(tx, scope, body.post_id);
  return { ...body, draft: await withAiMarks(tx, scope.workspaceId, body.draft, source) };
}

// What a template keeps of its draft: no media (and the text type where media went), and the label ids beside the variants.
const snapshotOf = (draft: z.infer<typeof draftSchema>, labelIds: string[]) =>
  JSON.stringify({
    variants: draft.variants.map((variant) => ({
      ...variant,
      channel_id: variant.channel_id.toLowerCase(),
      // A post of images or video with its media taken away is a text post.
      post_type: variant.media.length > 0 ? "text" : variant.post_type,
      media: [],
    })),
    label_ids: labelIds,
  });

const ACTIONS = {
  snippet: { created: "snippet.created", updated: "snippet.updated", deleted: "snippet.deleted" },
  hashtag_group: {
    created: "hashtag.group_created",
    updated: "hashtag.group_updated",
    deleted: "hashtag.group_deleted",
  },
  template: { created: "template.created", updated: "template.updated", deleted: "template.deleted" },
  idea: { created: "idea.created", updated: "idea.updated", deleted: "idea.deleted" },
} as const satisfies Record<string, Record<"created" | "updated" | "deleted", AuditAction>>;

type Args = [sql: string, params: unknown[]];
interface Kind<B extends z.ZodType> {
  /** The path segment, the audit name and the definer prefix: `snippet` is `snippets`, `app.snippet_save`. */
  readonly path: string;
  readonly noun: keyof typeof ACTIONS;
  readonly table: string;
  readonly idColumn: string;
  readonly body: B;
  readonly update: z.ZodType;
  readonly preview: string;
  /** The expression a list search matches, already folded; a kind without one has no search. */
  readonly search?: string;
  readonly full: string;
  /** What the server writes into a body before it is saved; `target` is null on a create. */
  readonly prepare?: (
    tx: TenantTx,
    scope: AuthorizedScope,
    target: string | null,
    body: z.infer<B>,
  ) => Promise<z.infer<B>>;
  readonly save: (
    workspaceId: string,
    target: string | null,
    body: z.infer<B>,
    version: number | null,
  ) => Args;
}

const KINDS = {
  snippet: {
    path: "snippets",
    noun: "snippet",
    table: "snippets",
    idColumn: "snippet_id",
    body: snippetBody,
    update: snippetUpdate,
    // A variable is short and travels whole: the composer writes its value into the text.
    preview:
      "id, kind, name, CASE WHEN kind = 'variable' THEN body ELSE left(body, 200) END AS body_preview, version, updated_at",
    full: "id, kind, name, body, version, updated_at",
    save: (ws, target, one, expected) => [
      "SELECT * FROM app.snippet_save($1, $2, $3, $4, $5, $6)",
      [ws, target, one.kind, one.name, one.body, expected],
    ],
  } satisfies Kind<typeof snippetBody>,
  group: {
    path: "hashtag-groups",
    noun: "hashtag_group",
    table: "hashtag_groups",
    idColumn: "group_id",
    body: groupBody,
    update: groupBody.extend({ version }),
    preview: "id, name, tags, version, updated_at",
    full: "id, name, tags, version, updated_at",
    save: (ws, target, one, expected) => [
      "SELECT * FROM app.hashtag_group_save($1, $2, $3, $4::text[], $5)",
      [ws, target, one.name, one.tags, expected],
    ],
  } satisfies Kind<typeof groupBody>,
  template: {
    path: "templates",
    noun: "template",
    table: "templates",
    idColumn: "template_id",
    body: templateBody,
    // A save with no draft only renames: the stored channels and labels are not looked at again.
    update: templateUpdate,
    prepare: markedTemplate,
    preview: `id, name, version, updated_at, jsonb_array_length(snapshot -> 'variants') AS variant_count,
      left(coalesce(snapshot #>> '{variants,0,text}', ''), 200) AS text_preview`,
    // The name, then each variant's text and the texts of its parts.
    search: `app.search_fold(name || ' ' || coalesce((SELECT string_agg(
        (v ->> 'text') || ' ' || coalesce((SELECT string_agg(part ->> 'text', ' ')
          FROM jsonb_array_elements(CASE WHEN jsonb_typeof(v -> 'parts') = 'array' THEN v -> 'parts' ELSE '[]' END) AS part), ''),
        ' ') FROM jsonb_array_elements(snapshot -> 'variants') AS v), ''))`,
    full: `id, name, version, updated_at, jsonb_build_object('variants', snapshot -> 'variants') AS draft,
      coalesce(snapshot -> 'label_ids', '[]'::jsonb) AS label_ids`,
    save: (ws, target, one, expected) => {
      const draft: z.infer<typeof draftSchema> | undefined = one.draft;
      return [
        "SELECT * FROM app.template_save($1, $2, $3, $4::jsonb, $5)",
        [ws, target, one.name, draft === undefined ? null : snapshotOf(draft, one.label_ids), expected],
      ];
    },
  } satisfies Kind<typeof templateBody>,
  idea: {
    path: "ideas",
    noun: "idea",
    table: "ideas",
    idColumn: "idea_id",
    body: ideaBody,
    update: ideaBody.extend({ version }),
    preview: "id, title, left(body, 200) AS body_preview, status, version, updated_at",
    search: "search_text",
    full: "id, title, body, status, version, updated_at",
    save: (ws, target, one, expected) => [
      "SELECT * FROM app.idea_save($1, $2, $3, $4, $5)",
      [ws, target, one.title, one.body, expected],
    ],
  } satisfies Kind<typeof ideaBody>,
};

function actionOf(kind: Kind<z.ZodType>, event: "created" | "updated" | "deleted"): AuditAction {
  return ACTIONS[kind.noun][event];
}

const rowSql = (kind: Kind<z.ZodType>, columns: string) =>
  `SELECT ${columns} FROM app.${kind.table} WHERE workspace_id = $1 AND id = $2`;

function registerWrites<B extends z.ZodType>(app: App, kind: Kind<B>, ipHmac: IpHmac): void {
  const base = `/api/v1/workspaces/{workspace_id}/${kind.path}`;
  const writer = async (tx: TenantTx, [sql, params]: Args): Promise<string> =>
    String((await callDefiner(tx, sql, params))[kind.idColumn]);
  defineRoute(app, {
    method: "post",
    path: base,
    policy: "session",
    access: EDIT,
    params: workspaceParams,
    body: kind.body as never,
    status: 201,
    handler: async ({ c, tx, scope, body, clientAddress }) => {
      requireIdempotencyKey(c);
      const given = body as z.infer<B>;
      const written = kind.prepare ? await kind.prepare(tx, scope, null, given) : given;
      const id = await writer(tx, kind.save(scope.workspaceId, null, written, null));
      await audited(tx, { c, ipHmac, address: clientAddress }, [kind.noun, actionOf(kind, "created"), id]);
      return (await tx.query(rowSql(kind, kind.full), [scope.workspaceId, id])).rows[0];
    },
  });
  defineRoute(app, {
    method: "put",
    path: `${base}/{id}`,
    policy: "session",
    access: EDIT,
    params: itemParams,
    body: kind.update as never,
    handler: async ({ c, tx, scope, params, body, clientAddress }) => {
      const { version: expected, ...rest } = body as { version: number } & z.infer<B>;
      const given = rest as z.infer<B>;
      const written = kind.prepare ? await kind.prepare(tx, scope, params.id, given) : given;
      await writer(tx, kind.save(scope.workspaceId, params.id, written, expected));
      await audited(tx, { c, ipHmac, address: clientAddress }, [
        kind.noun,
        actionOf(kind, "updated"),
        params.id,
      ]);
      return (await tx.query(rowSql(kind, kind.full), [scope.workspaceId, params.id])).rows[0];
    },
  });
  defineRoute(app, {
    method: "delete",
    path: `${base}/{id}`,
    policy: "session",
    access: EDIT,
    params: itemParams,
    handler: async ({ c, tx, scope, params, clientAddress }) => {
      await callDefiner(tx, `SELECT app.${kind.noun}_delete($1, $2)`, [scope.workspaceId, params.id]);
      await audited(tx, { c, ipHmac, address: clientAddress }, [
        kind.noun,
        actionOf(kind, "deleted"),
        params.id,
      ]);
      return { id: params.id };
    },
  });
}

function registerReads<B extends z.ZodType>(app: App, kind: Kind<B>): void {
  const base = `/api/v1/workspaces/{workspace_id}/${kind.path}`;
  defineRoute(app, {
    method: "get",
    path: base,
    policy: "session",
    access: VIEW,
    params: workspaceParams,
    query: kind.search === undefined ? unsearchableQuery : searchableQuery,
    handler: async ({ c, tx, scope, query }) => {
      const q = query.q;
      await boundSearch(tx, q);
      const match = kind.search === undefined ? "" : `AND ${foldedMatch("$4", kind.search)}`;
      const rows = await tx.query(
        `SELECT ${kind.preview} FROM app.${kind.table}
          WHERE workspace_id = $1 AND ($2::uuid IS NULL OR id < $2::uuid) ${match} ORDER BY id DESC LIMIT $3`,
        [
          scope.workspaceId,
          query.cursor ?? null,
          query.limit,
          ...(kind.search === undefined ? [] : [q ?? null]),
        ],
      );
      return pageAnswer(c, rows.rows, query.limit);
    },
  });
  defineRoute(app, {
    method: "get",
    path: `${base}/{id}`,
    policy: "session",
    access: VIEW,
    params: itemParams,
    handler: async ({ tx, scope, params }) => {
      const row = (await tx.query(rowSql(kind, kind.full), [scope.workspaceId, params.id])).rows[0];
      if (row === undefined) throw new Refusal("not_found", `${kind.noun} row not visible`);
      return row;
    },
  });
}

export function registerHelpers(
  app: App,
  providers: Providers,
  options: { now?: () => number; auth: { ipHmac: IpHmac } },
): void {
  const { ipHmac } = options.auth;
  for (const kind of Object.values(KINDS) as Kind<z.ZodType>[]) {
    registerReads(app, kind);
    registerWrites(app, kind, ipHmac);
  }
  registerDrafts(app, providers, ipHmac, () => new Date(options.now?.() ?? Date.now()));
}
