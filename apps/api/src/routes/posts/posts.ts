import { type ReviewerSteps, reviewerSteps } from "@shoutory/core/approval/view-model";
import type { Permission } from "@shoutory/core/authz";
import { POST_STATUSES } from "@shoutory/core/board";
import { draftSchema } from "@shoutory/core/content";
import { LABEL_LIMITS } from "@shoutory/core/content/labels";
import type { TenantTx } from "@shoutory/db/context";
import type { Context } from "hono";
import { z } from "zod";
import type { Throttle } from "../../auth/throttle.js";
import type { HealthProvider } from "../../channels/health.js";
import { Refusal } from "../../errors/refusal.js";
import { type App, type AppEnv, defineRoute, EDIT } from "../define-route.js";
import { callDefiner } from "../definer-refusal.js";
import { boundSearch, foldedMatch, pageAnswer, pageQuery, searchText } from "../input.js";
import { registerDuplicate } from "./duplicate.js";
import {
  confirmingOperations,
  firstConfirmedPost,
  HOLD_REASON,
  REQUESTERS_COLUMN,
  TARGETS_COLUMN,
  targetsWithActions,
} from "./post-detail.js";
import { expectedVersion, livePost, staleRefusal } from "./preconditions.js";
import { registerPublish } from "./publish.js";
import { registerReschedule } from "./reschedule.js";
import { recordedDraft, resolveDraft } from "./resolve.js";
import type { LinkDeps } from "./short-links.js";

const uuid = z.uuid().transform((id) => id.toLowerCase());
const workspaceParams = z.strictObject({ workspace_id: uuid });
const postParams = z.strictObject({ workspace_id: uuid, post_id: uuid });
const versionParams = z.strictObject({ workspace_id: uuid, post_id: uuid, version_id: uuid });
const draftBody = z.strictObject({ draft: draftSchema });

type Providers = Readonly<Record<string, HealthProvider>>;
const BASE = "/api/v1/workspaces/{workspace_id}/posts";
const VIEW = { workspace: "workspace_id", permission: "posts.view" } as const;

const answer = (c: Context<AppEnv>, status: 200 | 201, data: unknown, version: string): Response =>
  c.json({ data }, status, { ETag: `"${version}"` });

function registerCreate(app: App, providers: Providers, now: () => Date): void {
  defineRoute(app, {
    method: "post",
    path: BASE,
    policy: "session",
    access: EDIT,
    params: workspaceParams,
    body: draftBody,
    status: 201,
    handler: async ({ c, tx, scope, body }) => {
      const { snapshot, hash } = await resolveDraft(tx, scope.workspaceId, body.draft, providers, now());
      const made = await callDefiner(tx, "SELECT * FROM app.post_create($1, $2::jsonb, $3)", [
        scope.workspaceId,
        JSON.stringify(snapshot),
        hash,
      ]);
      return answer(c, 201, { id: made.post_id, version_id: made.version_id }, made.version_id as string);
    },
  });
}

const LABELS_COLUMN = `coalesce((SELECT jsonb_agg(jsonb_build_object('id', l.id, 'name', l.name, 'colour', l.colour)
      ORDER BY lower(l.name), l.id)
    FROM app.post_labels AS j JOIN app.labels AS l ON l.workspace_id = j.workspace_id AND l.id = j.label_id
    WHERE j.workspace_id = p.workspace_id AND j.post_id = p.id), '[]'::jsonb) AS labels`;

// The post, its variants and their media in one statement: one snapshot, so the ETag (the current version) always names
// the content shown, whatever a concurrent autosave does between two reads.
const READ_POST = `
  SELECT p.id, p.status, p.current_version_id, p.author_kind, p.author_id, p.created_at, p.updated_at,
    coalesce((SELECT json_agg(v ORDER BY v.id) FROM (
      SELECT s.id, s.channel_id, s.locale, s.post_type, s.text, s.parts, s.settings,
        coalesce((SELECT json_agg(json_build_object('position', m.position, 'media_id', m.media_id,
            'alt_text', m.alt_text, 'crop', m.crop) ORDER BY m.position)
          FROM app.post_media AS m WHERE m.workspace_id = p.workspace_id AND m.variant_id = s.id), '[]'::json) AS media
      FROM app.post_variants AS s WHERE s.workspace_id = p.workspace_id AND s.post_id = p.id) AS v), '[]'::json) AS variants,
    ${TARGETS_COLUMN},
    ${REQUESTERS_COLUMN},
    ${LABELS_COLUMN},
    (SELECT jsonb_build_object('id', k.id, 'name', k.name, 'colour', k.colour, 'archived', k.archived_at IS NOT NULL)
      FROM app.campaigns AS k WHERE k.workspace_id = p.workspace_id AND k.id = p.campaign_id) AS campaign
  FROM app.posts AS p WHERE p.workspace_id = $1 AND p.id = $2 AND p.deleted_at IS NULL`;

// Comma-separated ids, at most ten. A post matches `labels` when it carries any of them; every filter must hold.
export const idList = z
  .string()
  .transform((text) => text.split(",").map((id) => id.toLowerCase()))
  .pipe(z.array(z.uuid()).min(1).max(LABEL_LIMITS.filterIds))
  .optional();
const listQuery = pageQuery.extend({
  status: z.enum(POST_STATUSES).optional(),
  labels: idList,
  campaigns: idList,
  q: searchText().optional(),
});

// One row per post: the excerpt comes from the current version's draft, and a target carries only its schedule facts,
// the held reason and the state of its latest operation, never an operation's code or a provider's words. The cursor is a
// post id resolved to its position, so a foreign or unknown id resolves to nothing and the page is empty.
const LIST_POSTS = `
  SELECT p.id, p.status, p.author_kind, p.author_id, p.updated_at, p.current_version_id,
    (SELECT left(v.snapshot -> 'draft' -> 'variants' -> 0 ->> 'text', 140) FROM app.post_versions AS v
      WHERE v.workspace_id = p.workspace_id AND v.id = p.current_version_id) AS excerpt,
    t.targets, t.published_count, t.target_count, ${LABELS_COLUMN}
  FROM app.posts AS p
  LEFT JOIN app.posts AS c ON c.workspace_id = $1 AND c.id = $3
  CROSS JOIN LATERAL (
    SELECT coalesce(jsonb_agg(jsonb_build_object(
        'variant_id', s.id, 'channel_id', s.channel_id, 'locale', s.locale, 'schedule_state', s.schedule_state,
        'due_at', s.due_at,
        'due_tz', s.due_tz, 'local_due', to_char(s.local_due, 'YYYY-MM-DD"T"HH24:MI'),
        'due_disambiguation', s.due_disambiguation, 'published_at', s.published_at, 'presence', s.presence, 'hold_reason', ${HOLD_REASON},
        'operation_state', (SELECT o.state FROM app.operations AS o
          WHERE o.workspace_id = s.workspace_id AND o.variant_id = s.id ORDER BY o.created_at DESC, o.id DESC LIMIT 1))
      ORDER BY s.id), '[]'::jsonb) AS targets,
      count(*)::int AS target_count, count(s.published_at)::int AS published_count
    FROM app.post_variants AS s WHERE s.workspace_id = p.workspace_id AND s.post_id = p.id) AS t
  WHERE p.workspace_id = $1 AND p.deleted_at IS NULL AND ($4::text[] IS NULL OR p.status = ANY ($4))
    AND ($3::uuid IS NULL OR (p.updated_at <= c.updated_at AND (p.updated_at < c.updated_at OR p.id < c.id)))
    AND ($5::uuid[] IS NULL OR EXISTS (SELECT 1 FROM app.post_labels AS j
      WHERE j.workspace_id = p.workspace_id AND j.post_id = p.id AND j.label_id = ANY ($5)))
    AND ($6::uuid[] IS NULL OR p.campaign_id = ANY ($6))
    AND ($7::text IS NULL OR EXISTS (SELECT 1 FROM app.post_variants AS m
      WHERE m.workspace_id = p.workspace_id AND m.post_id = p.id AND ${foldedMatch("$7", "m.search_text")}))
  ORDER BY p.updated_at DESC, p.id DESC
  LIMIT $2`;

interface PostsPage {
  readonly limit: number;
  readonly cursor?: string | undefined;
  /** The statuses a post may have, or all of them when absent: one list read for the posts list and the board. */
  readonly statuses?: readonly string[] | undefined;
  readonly labels?: string[] | undefined;
  readonly campaigns?: string[] | undefined;
  readonly q?: string | undefined;
}

export async function readPostsPage(tx: TenantTx, workspace: string, page: PostsPage) {
  const found = await tx.query(LIST_POSTS, [
    workspace,
    page.limit,
    page.cursor ?? null,
    page.statuses ?? null,
    page.labels ?? null,
    page.campaigns ?? null,
    page.q ?? null,
  ]);
  return found.rows;
}

function registerList(app: App): void {
  defineRoute(app, {
    method: "get",
    path: BASE,
    policy: "session",
    access: VIEW,
    params: workspaceParams,
    query: listQuery,
    handler: async ({ c, tx, scope, query }) => {
      await boundSearch(tx, query.q);
      const rows = await readPostsPage(tx, scope.workspaceId, {
        ...query,
        statuses: query.status === undefined ? undefined : [query.status],
      });
      return pageAnswer(c, rows, query.limit);
    },
  });
}

function registerVersion(app: App): void {
  defineRoute(app, {
    method: "get",
    path: `${BASE}/{post_id}/versions/{version_id}`,
    policy: "session",
    access: VIEW,
    params: versionParams,
    handler: async ({ tx, scope, params }) => {
      const found = await tx.query(
        `SELECT v.id, v.version_no, v.kind, v.created_by, v.created_at, v.snapshot -> 'draft' AS draft
         FROM app.post_versions AS v JOIN app.posts AS p ON p.workspace_id = v.workspace_id AND p.id = v.post_id
         WHERE v.workspace_id = $1 AND v.post_id = $2 AND v.id = $3 AND p.deleted_at IS NULL`,
        [scope.workspaceId, params.post_id, params.version_id],
      );
      if (!found.rows[0]) throw new Refusal("not_found", "version row not visible");
      return found.rows[0];
    },
  });
}

// The steps of the active policy with the names of their active members, for the composer's "Submit for approval".
async function reviewersOf(tx: TenantTx, workspace: string): Promise<ReviewerSteps | null> {
  const { reviewers } = await callDefiner<{ reviewers: unknown }>(
    tx,
    "SELECT app.approval_reviewers($1) AS reviewers",
    [workspace],
  );
  return reviewers === null ? null : reviewerSteps.parse(reviewers);
}

function registerGet(app: App, providers: Providers, now: () => Date): void {
  defineRoute(app, {
    method: "get",
    path: `${BASE}/{post_id}`,
    policy: "session",
    access: VIEW,
    params: postParams,
    handler: async ({ c, tx, scope, params }) => {
      const sees = (permission: Permission) => scope.permissions.has(permission);
      const read = await tx.query(READ_POST, [
        scope.workspaceId,
        params.post_id,
        sees("posts.edit"),
        sees("publish.resolve"),
      ]);
      if (!read.rows[0]) throw new Refusal("not_found", "post row not visible");
      const { requesters, ...post } = read.rows[0];
      const targets = targetsWithActions(post.targets, {
        scope,
        providers,
        authorId: post.author_id,
        requesters,
        now: now(),
      });
      const covers = await tx.query<{ covered: boolean }>(
        "SELECT app.approval_covers($1, p.origin) AS covered FROM app.posts AS p WHERE p.workspace_id = $1 AND p.id = $2",
        [scope.workspaceId, params.post_id],
      );
      const first_confirmed = (await firstConfirmedPost(tx, scope.workspaceId)) === params.post_id;
      const waiting = await confirmingOperations(tx, scope.workspaceId);
      const shown = targets.map((target) => ({
        ...target,
        confirming: target.confirms && target.operation !== null && waiting.has(target.operation.id),
      }));
      const approval_covers = covers.rows[0]?.covered === true;
      const approval_reviewers = approval_covers ? await reviewersOf(tx, scope.workspaceId) : undefined;
      return answer(
        c,
        200,
        {
          ...post,
          targets: shown,
          first_confirmed,
          approval_covers,
          ...(approval_reviewers ? { approval_reviewers } : {}),
        },
        post.current_version_id,
      );
    },
  });
}

function registerVersions(app: App): void {
  defineRoute(app, {
    method: "get",
    path: `${BASE}/{post_id}/versions`,
    policy: "session",
    access: VIEW,
    params: postParams,
    query: pageQuery,
    handler: async ({ c, tx, scope, params, query }) => {
      const post = await livePost(tx, scope, params.post_id);
      // The cursor is a version id, read here as its number.
      const found = await tx.query(
        `SELECT v.id, v.version_no, v.kind, v.created_by, v.created_at FROM app.post_versions AS v
         WHERE v.workspace_id = $1 AND v.post_id = $2 AND ($3::uuid IS NULL OR v.version_no < (
           SELECT c.version_no FROM app.post_versions AS c WHERE c.workspace_id = $1 AND c.post_id = $2 AND c.id = $3))
         ORDER BY v.version_no DESC LIMIT $4`,
        [scope.workspaceId, params.post_id, query.cursor ?? null, query.limit],
      );
      const page = pageAnswer(c, found.rows, query.limit);
      page.headers.set("etag", `"${post.current_version_id}"`);
      return page;
    },
  });
}

// The pending variants are scheduled or approved ones whose change publishes only once they are scheduled again.
export function settled(
  outcome: Record<string, unknown>,
  c: Context<AppEnv>,
  status: 200 | 201,
  postId: string,
  extra: Record<string, unknown> = {},
) {
  const version = outcome.version_id as string;
  if (outcome.outcome === "stale") throw staleRefusal(version);
  const data = { id: postId, version_id: version, ...extra, pending_changes: outcome.pending_changes };
  return answer(c, status, data, version);
}

// The two definers, by fixed text: the path decides which one runs, never a value the client sent.
const CHANGES = {
  autosave: "SELECT * FROM app.post_autosave($1, $2, $3, $4::jsonb, $5)",
  save: "SELECT * FROM app.post_save($1, $2, $3, $4::jsonb, $5)",
} as const;

function registerChange(
  app: App,
  providers: Providers,
  now: () => Date,
  kind: keyof typeof CHANGES,
  throttle: Throttle,
): void {
  defineRoute(app, {
    method: kind === "autosave" ? "patch" : "post",
    path: kind === "autosave" ? `${BASE}/{post_id}` : `${BASE}/{post_id}/save`,
    policy: "session",
    access: EDIT,
    params: postParams,
    body: draftBody,
    handler: async ({ c, tx, scope, params, body }) => {
      const expected = expectedVersion(c);
      if (kind === "autosave") await throttle.spend("post_autosave", c.get("session").userId);
      const { snapshot, hash } = await resolveDraft(tx, scope.workspaceId, body.draft, providers, now());
      const outcome = await callDefiner(tx, CHANGES[kind], [
        scope.workspaceId,
        params.post_id,
        expected,
        JSON.stringify(snapshot),
        hash,
      ]);
      return settled(outcome, c, 200, params.post_id);
    },
  });
}

// The definer copies the recorded snapshot, which stays the historical record; the route first checks that the draft in
// it still resolves (medium, channel, settings), so a restore is refused for the same reasons an autosave would be.
function registerRestore(app: App, providers: Providers, now: () => Date): void {
  defineRoute(app, {
    method: "post",
    path: `${BASE}/{post_id}/versions/{version_id}/restore`,
    policy: "session",
    access: EDIT,
    params: versionParams,
    status: 201,
    handler: async ({ c, tx, scope, params }) => {
      const expected = expectedVersion(c);
      const draft = await recordedDraft(tx, scope.workspaceId, params.post_id, params.version_id);
      await resolveDraft(tx, scope.workspaceId, draft, providers, now());
      const outcome = await callDefiner(tx, "SELECT * FROM app.post_restore($1, $2, $3, $4)", [
        scope.workspaceId,
        params.post_id,
        expected,
        params.version_id,
      ]);
      return settled(outcome, c, 201, params.post_id);
    },
  });
}

export function registerPosts(
  app: App,
  providers: Providers,
  options: {
    now?: () => number;
    links: LinkDeps | undefined;
    auth: { throttle: Throttle; ipHmac: (address: string) => Buffer };
  },
): void {
  const now = () => new Date(options.now?.() ?? Date.now());
  const { throttle } = options.auth;
  registerCreate(app, providers, now);
  registerList(app);
  registerGet(app, providers, now);
  registerVersions(app);
  registerVersion(app);
  registerChange(app, providers, now, "autosave", throttle);
  registerChange(app, providers, now, "save", throttle);
  registerRestore(app, providers, now);
  registerDuplicate(app, providers, now);
  registerPublish(app, options.auth.ipHmac, { providers, now, links: options.links });
  registerReschedule(app, options.auth.ipHmac);
}
