import type { AuthorizedScope } from "@shoutory/core/authz/scope";
import {
  type Anchor,
  type AnchorStanding,
  checkAnchor,
  commentChange,
  commentInput,
  standingOf,
} from "@shoutory/core/comments";
import { type Draft, draftSchema } from "@shoutory/core/content";
import type { ReasonCode } from "@shoutory/core/reasons/catalog";
import type { TenantTx } from "@shoutory/db/context";
import { z } from "zod";
import { callDefiner } from "../../errors/definer-refusal.js";
import { Refusal } from "../../errors/refusal.js";
import { type App, defineRoute, EDIT } from "../../http/define-route.js";
import { pageAnswer, pageQuery } from "../../http/input.js";
import { expectedVersion, livePost, staleRefusal } from "../../posts/preconditions.js";
import { type Providers, resolveDraft } from "../../posts/resolve.js";
import type { IpHmac } from "../labels/labels.js";
import { settled } from "../posts/posts.js";

// Members discuss a post in comments, anchored on a range of one variant's text in one version. Listing, writing and
// resolving need posts.view, so approvers and viewers can comment while they review; applying a suggestion needs
// posts.edit. The definers write and check the caller again.
const uuid = z.uuid().transform((id) => id.toLowerCase());
const postParams = z.strictObject({ workspace_id: uuid, post_id: uuid });
const VIEW = { workspace: "workspace_id", permission: "posts.view" } as const;
const commentParams = z.strictObject({ workspace_id: uuid, comment_id: uuid });
const BASE = "/api/v1/workspaces/{workspace_id}/posts/{post_id}/comments";
const ONE = "/api/v1/workspaces/{workspace_id}/comments/{comment_id}";
const PAGE_MAX = 50;
const listQuery = pageQuery.extend({
  limit: z
    .string()
    .regex(/^\d{1,3}$/)
    .transform(Number)
    .pipe(z.number().int().min(1).max(PAGE_MAX))
    .default(PAGE_MAX),
});

const COLUMNS = `c.id, c.version_id, c.anchor, c.visibility, c.author_kind, c.author_id, c.body, c.suggestion,
  c.applied_version_id, c.resolved_at, c.created_at, c.author_name, c.edited_at`;
const LIST = `SELECT ${COLUMNS} FROM app.content_comments AS c
  WHERE c.workspace_id = $1 AND c.post_id = $2 AND c.deleted_at IS NULL
    AND ($3::uuid IS NULL OR (c.created_at, c.id) > (SELECT k.created_at, k.id FROM app.content_comments AS k
      WHERE k.workspace_id = $1 AND k.post_id = $2 AND k.id = $3))
  ORDER BY c.created_at, c.id LIMIT $4`;

interface StoredComment extends Record<string, unknown> {
  anchor: Anchor | null;
  author_kind: string;
  author_id: string;
}
interface VariantText {
  channel_id: string;
  locale: string | null;
  text: string;
}

// The texts of one version's variants, or null when the version does not belong to the post.
async function variantTexts(
  tx: TenantTx,
  workspace: string,
  post: string,
  version: string,
): Promise<VariantText[] | null> {
  const found = await tx.query<{ variants: VariantText[] }>(
    `SELECT snapshot -> 'draft' -> 'variants' AS variants FROM app.post_versions
      WHERE workspace_id = $1 AND post_id = $2 AND id = $3`,
    [workspace, post, version],
  );
  return found.rows[0]?.variants ?? null;
}

const textOf = (variants: VariantText[], anchor: Anchor): string | null =>
  variants.find((v) => v.channel_id === anchor.variant.channel_id && v.locale === anchor.variant.locale)
    ?.text ?? null;

// Where each anchor stands is read against the text the post has now, so the list answers what a person sees. The
// author's id never leaves the server: the answer says only what this caller may do with the comment, and the definers
// check again. Its author changes its words and who sees it; settings.manage also changes who sees it; share.manage
// also deletes what a visitor of a link wrote.
async function withStanding(tx: TenantTx, scope: AuthorizedScope, post: string, rows: StoredComment[]) {
  const current = (await livePost(tx, scope, post)).current_version_id;
  const variants = (await variantTexts(tx, scope.workspaceId, post, current)) ?? [];
  return rows.map(({ author_id: author, ...row }) => {
    const own = row.author_kind === "member" && author === scope.principalId;
    const standing: AnchorStanding | null = standingOf(
      row.anchor,
      row.anchor ? textOf(variants, row.anchor) : null,
    );
    return {
      ...row,
      anchor_state: standing,
      can_change_visibility: own || scope.permissions.has("settings.manage"),
      can_edit: own,
      can_delete: own || (row.author_kind === "share" && scope.permissions.has("share.manage")),
    };
  });
}

function checkedAnchor(variants: VariantText[], anchor: Anchor): void {
  const text = textOf(variants, anchor);
  if (text === null) throw new Refusal("validation_failed", "the version has no such variant");
  if (!checkAnchor(anchor, text))
    throw new Refusal("validation_failed", "the anchor does not match the text");
}

export function registerComments(
  app: App,
  providers: Providers,
  options: { now?: () => number; auth: { ipHmac: IpHmac } },
): void {
  const { auth } = options;
  const now = () => new Date(options.now?.() ?? Date.now());
  defineRoute(app, {
    method: "get",
    path: BASE,
    policy: "session",
    access: VIEW,
    params: postParams,
    query: listQuery,
    handler: async ({ c, tx, scope, params, query }) => {
      await livePost(tx, scope, params.post_id);
      const found = await tx.query<StoredComment>(LIST, [
        scope.workspaceId,
        params.post_id,
        query.cursor ?? null,
        query.limit,
      ]);
      return pageAnswer(c, await withStanding(tx, scope, params.post_id, found.rows), query.limit);
    },
  });
  defineRoute(app, {
    method: "post",
    path: BASE,
    policy: "session",
    access: VIEW,
    params: postParams,
    body: commentInput,
    status: 201,
    handler: async ({ tx, scope, params, body }) => {
      await livePost(tx, scope, params.post_id);
      const variants = await variantTexts(tx, scope.workspaceId, params.post_id, body.version_id);
      if (variants === null) throw new Refusal("not_found", "version of another post");
      if (body.anchor) checkedAnchor(variants, body.anchor);
      const made = await callDefiner<{ id: string }>(
        tx,
        "SELECT app.comment_create($1, $2, $3, $4::jsonb, $5, $6, $7::jsonb) AS id",
        [
          scope.workspaceId,
          params.post_id,
          body.version_id,
          body.anchor && JSON.stringify(body.anchor),
          body.visibility,
          body.body,
          body.suggestion && JSON.stringify(body.suggestion),
        ],
      );
      return readComment(tx, scope, made.id);
    },
  });
  registerChanges(app, auth);
  registerApply(app, providers, now);
}

interface OpenSuggestion {
  post: string;
  anchor: Anchor | null;
  suggestion: { replacement: string } | null;
  applied_version_id: string | null;
  resolved_at: Date | null;
}

const conflict = (reason: ReasonCode) =>
  new Refusal("conflict", `comment refused: ${reason}`, { details: { reason } });

// The new draft is the current one with the stored replacement in the stored range of the anchored variant; a
// client never sends text. The definer checks again, under the post lock, that the quote still sits in that range.
function spliced(draft: Draft, anchor: Anchor, replacement: string): Draft {
  const at = draft.variants.findIndex(
    (v) =>
      v.channel_id.toLowerCase() === anchor.variant.channel_id.toLowerCase() &&
      v.locale === anchor.variant.locale,
  );
  const variant = draft.variants[at];
  if (variant === undefined) throw conflict("anchor_moved");
  const points = Array.from(variant.text);
  const text = [...points.slice(0, anchor.start), replacement, ...points.slice(anchor.end)].join("");
  return { ...draft, variants: draft.variants.map((v, i) => (i === at ? { ...v, text } : v)) };
}

function registerApply(app: App, providers: Providers, now: () => Date): void {
  defineRoute(app, {
    method: "post",
    path: `${ONE}/apply`,
    policy: "session",
    access: EDIT,
    params: commentParams,
    handler: async ({ c, tx, scope, params }) => {
      const expected = expectedVersion(c);
      const found = await tx.query<OpenSuggestion>(
        `SELECT c.post_id AS post, c.anchor, c.suggestion, c.applied_version_id, c.resolved_at
           FROM app.content_comments AS c WHERE c.workspace_id = $1 AND c.id = $2 AND c.deleted_at IS NULL`,
        [scope.workspaceId, params.comment_id],
      );
      const row = found.rows[0];
      if (row === undefined) throw new Refusal("not_found", "comment row not visible");
      if (!row.suggestion || !row.anchor || row.applied_version_id !== null || row.resolved_at !== null) {
        throw conflict("not_open_suggestion");
      }
      const current = (await livePost(tx, scope, row.post)).current_version_id;
      if (current !== expected) throw staleRefusal(current);
      const raw = await tx.query<{ draft: unknown }>(
        "SELECT snapshot -> 'draft' AS draft FROM app.post_versions WHERE workspace_id = $1 AND id = $2",
        [scope.workspaceId, expected],
      );
      const draft = spliced(draftSchema.parse(raw.rows[0]?.draft), row.anchor, row.suggestion.replacement);
      const { snapshot, hash } = await resolveDraft(tx, scope.workspaceId, draft, providers, now(), {
        postId: row.post,
      });
      const outcome = await callDefiner(tx, "SELECT * FROM app.apply_suggestion($1, $2, $3, $4::jsonb, $5)", [
        scope.workspaceId,
        params.comment_id,
        expected,
        JSON.stringify(snapshot),
        hash,
      ]);
      const written = await tx.query<{ version_no: number }>(
        "SELECT version_no FROM app.post_versions WHERE workspace_id = $1 AND id = $2",
        [scope.workspaceId, outcome.version_id],
      );
      return settled(outcome, c, row.post, { version_no: written.rows[0]?.version_no });
    },
  });
}

// One comment as the list shows it; the post it sits on is read here and never answered.
async function readComment(tx: TenantTx, scope: AuthorizedScope, id: string) {
  const found = await tx.query<StoredComment & { post: string }>(
    `SELECT ${COLUMNS}, c.post_id AS post FROM app.content_comments AS c
      WHERE c.workspace_id = $1 AND c.id = $2 AND c.deleted_at IS NULL`,
    [scope.workspaceId, id],
  );
  const { post, ...stored } = found.rows[0] ?? {};
  if (post === undefined) throw new Refusal("not_found", "comment row not visible");
  return (await withStanding(tx, scope, post, [stored as StoredComment]))[0];
}

// A change names the comment alone: the definers find its post, and a comment of another workspace is not found.
function registerChanges(app: App, auth: { ipHmac: IpHmac }): void {
  defineRoute(app, {
    method: "patch",
    path: ONE,
    policy: "session",
    access: VIEW,
    params: commentParams,
    body: commentChange,
    handler: async ({ c, tx, scope, params, body, clientAddress }) => {
      if (body.body !== undefined) {
        await callDefiner(tx, "SELECT app.comment_edit($1, $2, $3)", [
          scope.workspaceId,
          params.comment_id,
          body.body,
        ]);
      } else {
        await callDefiner(tx, "SELECT app.comment_set_visibility($1, $2, $3, $4, $5)", [
          scope.workspaceId,
          params.comment_id,
          body.visibility,
          c.get("requestId"),
          auth.ipHmac(clientAddress),
        ]);
      }
      return readComment(tx, scope, params.comment_id);
    },
  });
  registerDelete(app, auth);
  for (const [action, resolved] of [
    ["resolve", true],
    ["reopen", false],
  ] as const) {
    defineRoute(app, {
      method: "post",
      path: `${ONE}/${action}`,
      policy: "session",
      access: VIEW,
      params: commentParams,
      handler: async ({ tx, scope, params }) => {
        await callDefiner(tx, "SELECT app.comment_resolve($1, $2, $3)", [
          scope.workspaceId,
          params.comment_id,
          resolved,
        ]);
        return readComment(tx, scope, params.comment_id);
      },
    });
  }
}

// The words go and the row stays, so a thread keeps its place and the audit log names it.
function registerDelete(app: App, auth: { ipHmac: IpHmac }): void {
  defineRoute(app, {
    method: "delete",
    path: ONE,
    policy: "session",
    access: VIEW,
    params: commentParams,
    handler: async ({ c, tx, scope, params, clientAddress }) => {
      await callDefiner(tx, "SELECT app.comment_delete($1, $2, $3, $4)", [
        scope.workspaceId,
        params.comment_id,
        c.get("requestId"),
        auth.ipHmac(clientAddress),
      ]);
      return { id: params.comment_id };
    },
  });
}
