import { type ReviewerSteps, reviewerSteps } from "@shoutory/core/approval/view-model";
import type { Permission } from "@shoutory/core/authz";
import { POST_STATUSES } from "@shoutory/core/board";
import { draftSchema, OBJECT_OR_NULL, settingsSchema } from "@shoutory/core/content";
import { LABEL_LIMITS } from "@shoutory/core/content/labels";
import { AI_LEVELS } from "@shoutory/core/provenance";
import type { TenantTx } from "@shoutory/db/context";
import type { Context } from "hono";
import { z } from "zod";
import type { Throttle } from "../../auth/throttle.js";
import type { HealthProvider } from "../../channels/health.js";
import { callDefiner } from "../../errors/definer-refusal.js";
import { Refusal } from "../../errors/refusal.js";
import { type App, type AppEnv, callOrigin, defineRoute, EDIT } from "../../http/define-route.js";
import { boundSearch, pageAnswer, pageQuery, searchText, signedPageQuery } from "../../http/input.js";
import type { LinkDeps } from "../../links/short-links.js";
import { activityOf, activitySchema } from "../../posts/activity.js";
import { withAuthorNames } from "../../posts/author-names.js";
import { APPROVAL_NOTICE, LABELS_COLUMN, readPostsPage } from "../../posts/page.js";
import { expectedVersion, livePost, staleRefusal } from "../../posts/preconditions.js";
import { recordedDraft, resolveDraft, timeFields, verdictOf, verdictOutput } from "../../posts/resolve.js";
import { PageResult } from "../../public/v1/envelope.js";
import { registerBulk } from "./bulk.js";
import { registerDuplicate } from "./duplicate.js";
import { registerLateAnswers } from "./late-answers.js";
import { registerLateList } from "./late-list.js";
import {
  confirmingOperations,
  firstConfirmedPost,
  REQUESTERS_COLUMN,
  TARGETS_COLUMN,
  targetsWithActions,
} from "./post-detail.js";
import { registerPublish } from "./publish.js";
import { registerReschedule } from "./reschedule.js";

const uuid = z.uuid().transform((id) => id.toLowerCase());
const workspaceParams = z.strictObject({ workspace_id: uuid });
const postParams = z.strictObject({ workspace_id: uuid, post_id: uuid });
const versionParams = z.strictObject({ workspace_id: uuid, post_id: uuid, version_id: uuid });
const draftBody = z.strictObject({ draft: draftSchema });

type Providers = Readonly<Record<string, HealthProvider>>;
const BASE = "/api/v1/workspaces/{workspace_id}/posts";
const VIEW = { workspace: "workspace_id", permission: "posts.view" } as const;

const createdOutput = z.object({ id: z.string(), version_id: z.string(), state: z.enum(POST_STATUSES) });

function registerCreate(app: App, providers: Providers, now: () => Date): void {
  defineRoute(app, {
    method: "post",
    path: BASE,
    policy: "either",
    scope: "drafts:create",
    publicApi: true,
    idempotent: "store",
    output: createdOutput,
    access: EDIT,
    params: workspaceParams,
    body: draftBody,
    status: 201,
    handler: async ({ c, tx, scope, body }) => {
      const { snapshot, hash } = await resolveDraft(tx, scope.workspaceId, body.draft, providers, now());
      const made = await callDefiner(tx, "SELECT * FROM app.post_create($1, $2::jsonb, $3, $4)", [
        scope.workspaceId,
        JSON.stringify(snapshot),
        hash,
        callOrigin() ?? null,
      ]);
      c.header("ETag", `"${made.version_id}"`);
      c.header("Location", `${BASE.replace("{workspace_id}", scope.workspaceId)}/${made.post_id}`);
      return { id: made.post_id, version_id: made.version_id, state: "draft" };
    },
  });
}

// A check that changes nothing: no key is kept, no row is written, and it asks no provider and no shortener.
function registerValidate(app: App, providers: Providers): void {
  defineRoute(app, {
    method: "post",
    path: `${BASE}/validate`,
    policy: "either",
    scope: "posts:read",
    publicApi: true,
    effect: false,
    bucket: "api_validate",
    output: verdictOutput,
    access: VIEW,
    meta: {
      summary: "Check a post",
      description:
        "Lists every problem a create or a schedule would refuse, and writes nothing. In a workspace that shortens links, the check counts the long link.",
    },
    params: workspaceParams,
    body: draftBody.extend(z.strictObject(timeFields).partial().shape),
    handler: ({ tx, scope, body }) => {
      const mayEdit = scope.permissions.has("posts.edit");
      return verdictOf(tx, scope.workspaceId, body.draft, providers, { ...body, mayEdit });
    },
  });
}

// The post, its variants and their media in one statement: one snapshot, so the ETag (the current version) always names
// the content shown, whatever a concurrent autosave does between two reads.
const READ_POST = `
  SELECT p.id, p.status, p.current_version_id, p.author_kind, p.author_id, p.created_at, p.updated_at,
    coalesce((SELECT jsonb_agg(to_jsonb(v) - array_remove(ARRAY[CASE WHEN v.card IS NULL THEN 'card' END,
          CASE WHEN v.ai_assisted IS NULL THEN 'ai_assisted' END], NULL)
        ORDER BY v.id) FROM (
      SELECT s.id, s.channel_id, s.locale, s.post_type, s.text, s.parts, s.settings, s.card, s.ai_assisted,
        coalesce((SELECT json_agg(json_build_object('position', m.position, 'media_id', m.media_id,
            'alt_text', m.alt_text, 'crop', m.crop) ORDER BY m.position)
          FROM app.post_media AS m WHERE m.workspace_id = p.workspace_id AND m.variant_id = s.id
            AND m.role = 'attachment'), '[]'::json) AS media
      FROM app.post_variants AS s WHERE s.workspace_id = p.workspace_id AND s.post_id = p.id) AS v), '[]'::jsonb) AS variants,
    ${TARGETS_COLUMN},
    ${REQUESTERS_COLUMN},
    ${APPROVAL_NOTICE},
    ${LABELS_COLUMN},
    (SELECT jsonb_build_object('id', k.id, 'name', k.name, 'colour', k.colour, 'archived', k.archived_at IS NOT NULL)
      FROM app.campaigns AS k WHERE k.workspace_id = p.workspace_id AND k.id = p.campaign_id) AS campaign,
    (SELECT a.id FROM app.approval_requests AS a WHERE a.workspace_id = p.workspace_id AND a.post_id = p.id
      AND a.kind = 'edit' AND a.state = 'open') AS waiting_edit
  FROM app.posts AS p WHERE p.workspace_id = $1 AND p.id = $2 AND p.deleted_at IS NULL`;

// Comma-separated ids, at most ten. A post matches `labels` when it carries any of them; every filter must hold.
export const idList = z
  .string()
  .transform((text) => text.split(",").map((id) => id.toLowerCase()))
  .pipe(z.array(z.uuid()).min(1).max(LABEL_LIMITS.filterIds))
  .optional();
const listQuery = signedPageQuery.extend({
  status: z.enum(POST_STATUSES).optional(),
  labels: idList,
  campaigns: idList,
  q: searchText().optional(),
  changed_since: z.iso.datetime({ offset: true }).optional(),
});

const status = z.enum(POST_STATUSES);
const labelOutput = z.object({ id: z.string(), name: z.string(), colour: z.string() });
const nullableText = z.string().nullable();
const listedTarget = z.object({
  variant_id: z.string(),
  channel_id: z.string(),
  channel_name: nullableText,
  locale: nullableText,
  schedule_state: z.string(),
  due_at: nullableText,
  due_tz: nullableText,
  local_due: nullableText,
  due_disambiguation: nullableText,
  published_at: nullableText,
  presence: z.string(),
  hold_reason: nullableText,
  operation_state: nullableText,
  operation_kind: nullableText,
  unscheduled_change: z.boolean(),
});
const listedPost = z.object({
  id: z.string(),
  status,
  state: status,
  author_kind: z.string(),
  author_id: nullableText,
  updated_at: z.date(),
  current_version_id: z.string(),
  excerpt: nullableText,
  targets: z.array(listedTarget),
  published_count: z.number().int(),
  target_count: z.number().int(),
  labels: z.array(labelOutput),
});

const approvalNotice = z.object({
  kind: z.enum(["changes_requested", "rejected", "no_approver"]),
  request_id: z.string(),
});
// Only a signed-in person reads why a request ended and who wrote the post; a key's answer carries neither.
const signedInListed = listedPost.extend({
  approval_notice: approvalNotice.nullable(),
  author_name: nullableText,
  excerpt_channel_id: nullableText,
  confirmed_by_person: z.boolean(),
});

function registerList(app: App): void {
  defineRoute(app, {
    method: "get",
    path: BASE,
    policy: "either",
    scope: "posts:read",
    publicApi: true,
    page: true,
    output: listedPost,
    sessionOutput: signedInListed,
    access: VIEW,
    params: workspaceParams,
    query: listQuery,
    handler: async ({ c, tx, scope, query, position }) => {
      await boundSearch(tx, query.q);
      const found = await readPostsPage(tx, scope.workspaceId, {
        ...query,
        cursor: position?.id,
        statuses: query.status === undefined ? undefined : [query.status],
      });
      const person = c.get("apiKey") === undefined;
      const named = person ? await withAuthorNames(tx, scope.workspaceId, found) : found;
      const rows = named.map((row) => ({ ...row, state: row.status }));
      return new PageResult(rows, query.limit, (row) => ({ createdAt: "", id: String(row.id) }));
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

// What the detail says about approval: whether the post waits for one, whether it was asked for and by whom it may be
// taken back, and who would be asked.
async function approvalOf(
  tx: TenantTx,
  call: { workspaceId: string; postId: string; mayEdit: boolean; bySession: boolean },
) {
  const { workspaceId, postId } = call;
  const covers = await tx.query<{ covered: boolean }>("SELECT app.approval_covers($1, $2) AS covered", [
    workspaceId,
    postId,
  ]);
  const ask = await callDefiner<{ asked: boolean; askable: boolean; cancellable: boolean }>(
    tx,
    "SELECT * FROM app.approval_ask_view($1, $2)",
    [workspaceId, postId],
  );
  const approval_covers = covers.rows[0]?.covered === true;
  const can_ask_approval = ask.askable && !approval_covers && call.mayEdit;
  // The reviewers are named for the composer's submit button, which only a person's session shows.
  const reviewers =
    (approval_covers || can_ask_approval) && call.bySession ? await reviewersOf(tx, workspaceId) : null;
  return {
    approval_covers,
    approval_asked: ask.asked,
    can_ask_approval,
    can_cancel_ask: ask.cancellable,
    ...(reviewers ? { approval_reviewers: reviewers } : {}),
  };
}

const sentBack = new Set(["request_changes", "reject"]);

interface Decided {
  readonly decision: string;
  readonly comment: string | null;
  readonly name: string | null;
  readonly former_member: boolean;
  readonly via: string | null;
}

// The note is read from the request the way the request's own page reads it, so the same people see it.
async function noticeWithNote(tx: TenantTx, workspace: string, found: unknown) {
  const notice = approvalNotice.nullable().parse(found);
  if (notice === null || notice.kind === "no_approver") return notice && { ...notice, note: null };
  const { view } = await callDefiner<{ view: { decisions: Decided[] } }>(
    tx,
    "SELECT app.approval_request_view($1, $2) AS view",
    [workspace, notice.request_id],
  );
  const said = view.decisions.filter((one) => sentBack.has(one.decision)).at(-1);
  // The request holds more about a decision than the post's page shows.
  const note = said && {
    comment: said.comment,
    name: said.name,
    former_member: said.former_member,
    via: said.via,
  };
  return { ...notice, note: note ?? null };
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

const operationOutput = z.object({
  id: z.string(),
  kind: z.string(),
  state: z.string(),
  effect: z.string(),
  reason_code: nullableText,
  part_index: z.number().int(),
  already_published: z.boolean(),
  resolutions: z.array(z.object({ kind: z.string(), step_up: z.boolean() })),
});
const TARGET_ACTION = z.enum([
  "schedule",
  "publish_now",
  "unschedule",
  "cancel",
  "resolve",
  "edit",
  "delete",
  "duplicate",
]);
const targetOutput = z.object({
  variant_id: z.string(),
  channel_id: z.string(),
  channel_name: nullableText,
  locale: nullableText,
  schedule_state: z.string(),
  presence: z.string(),
  published_at: nullableText,
  due_at: nullableText,
  due_tz: nullableText,
  settings: settingsSchema,
  local_due: nullableText,
  due_disambiguation: nullableText,
  hold_reason: nullableText,
  unscheduled_change: z.boolean(),
  // What the channel sends or has sent, only where the post has changed since.
  sent: z.object({ text: z.string(), settings: settingsSchema }).nullable(),
  copy_failed: z.boolean().optional(),
  operation: operationOutput.nullable(),
  // A thread's parts and how each stands; a send of one text has none.
  parts: z.array(z.object({ part_index: z.number().int(), state: z.string() })).optional(),
  evidence: z
    .array(
      z.object({
        kind: z.string(),
        level: z.string(),
        outcome_kind: nullableText,
        permalink: nullableText,
        observed_at: z.string(),
      }),
    )
    .optional(),
  attempts: z
    .array(
      z.object({
        attempt_no: z.number().int(),
        step: z.string(),
        effect: z.string(),
        http_status: z.number().int().nullable(),
        error_class: nullableText,
        started_at: z.string(),
        finished_at: nullableText,
      }),
    )
    .optional(),
  actions: z.array(TARGET_ACTION),
  confirms: z.boolean(),
  confirming: z.boolean(),
});
const variantOutput = z.object({
  id: z.string(),
  channel_id: z.string(),
  locale: nullableText,
  post_type: z.string(),
  text: z.string(),
  parts: z.array(z.object({ kind: z.string(), text: z.string() })),
  settings: settingsSchema,
  media: z.array(
    z.object({
      position: z.number().int(),
      media_id: z.string(),
      alt_text: nullableText,
      crop: settingsSchema.nullable().meta(OBJECT_OR_NULL),
    }),
  ),
  card: z
    .object({
      uri: z.string(),
      title: z.string(),
      description: z.string(),
      image: z.object({ media_id: z.string(), sha256: z.string() }).optional(),
    })
    .optional(),
  ai_assisted: z.object({ level: z.enum(AI_LEVELS), generation_ids: z.array(z.string()) }).optional(),
});
const postOutput = z.object({
  id: z.string(),
  status,
  state: status,
  current_version_id: z.string(),
  author_kind: z.string(),
  author_id: nullableText,
  created_at: z.date(),
  updated_at: z.date(),
  variants: z.array(variantOutput),
  targets: z.array(targetOutput),
  labels: z.array(labelOutput),
  campaign: z
    .object({ id: z.string(), name: z.string(), colour: z.string(), archived: z.boolean() })
    .nullable(),
  first_confirmed: z.boolean(),
  activity: activitySchema,
  approval_covers: z.boolean(),
  approval_asked: z.boolean(),
  can_ask_approval: z.boolean(),
  can_cancel_ask: z.boolean(),
  approval_reviewers: z
    .array(
      z.object({
        step_no: z.number().int(),
        kind: z.enum(["members", "role", "portal"]),
        min_approvals: z.number().int(),
        role_label: nullableText,
        names: z.array(z.string()),
      }),
    )
    .optional(),
});
// Only a signed-in person may release a client's hold or lift it from under a restore's, so a key's answer
// carries neither.
const signedInPost = postOutput.extend({
  // The open request under which an edit of the post waits; the composer holds its writing while one does.
  waiting_edit: z.string().nullable(),
  // With the note of whoever sent it back or rejected it, read as the approval request itself is.
  approval_notice: approvalNotice
    .extend({
      note: z
        .object({
          comment: nullableText,
          name: nullableText,
          former_member: z.boolean(),
          via: nullableText,
        })
        .nullable(),
    })
    .nullable(),
  targets: z.array(
    targetOutput.extend({
      actions: z.array(z.enum([...TARGET_ACTION.options, "release"])),
      client_held: z.boolean().optional(),
      may_have_gone_out: z.boolean().optional(),
      no_remote_id: z.boolean().optional(),
      confirmed_by_person: z.boolean().optional(),
      video_refused: z.boolean().optional(),
    }),
  ),
});

function registerGet(app: App, providers: Providers, now: () => Date): void {
  defineRoute(app, {
    method: "get",
    path: `${BASE}/{post_id}`,
    policy: "either",
    scope: "posts:read",
    publicApi: true,
    output: postOutput,
    sessionOutput: signedInPost,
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
      const { requesters, approval_notice, ...post } = read.rows[0];
      const person = c.get("apiKey") === undefined;
      const targets = targetsWithActions(post.targets, {
        scope,
        providers,
        authorId: post.author_id,
        requesters,
        person,
        now: now(),
      });
      const approval = await approvalOf(tx, {
        workspaceId: scope.workspaceId,
        postId: params.post_id,
        mayEdit: sees("posts.edit"),
        bySession: person,
      });
      const notice = person ? await noticeWithNote(tx, scope.workspaceId, approval_notice) : null;
      const first_confirmed = (await firstConfirmedPost(tx, scope.workspaceId)) === params.post_id;
      const waiting = await confirmingOperations(tx, scope.workspaceId);
      const shown = targets.map((target) => ({
        ...target,
        confirming: target.confirms && target.operation !== null && waiting.has(target.operation.id),
      }));
      c.header("ETag", `"${post.current_version_id}"`);
      return {
        ...post,
        state: post.status,
        targets: shown,
        first_confirmed,
        ...approval,
        ...(person ? { approval_notice: notice } : {}),
        activity: await activityOf(tx, scope.workspaceId, params.post_id, now()),
      };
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
  postId: string,
  extra: Record<string, unknown> = {},
) {
  const version = outcome.version_id as string;
  if (outcome.outcome === "stale") throw staleRefusal(version);
  c.header("ETag", `"${version}"`);
  return { id: postId, version_id: version, ...extra, pending_changes: outcome.pending_changes };
}

const changedOutput = z.object({
  id: z.string(),
  version_id: z.string(),
  pending_changes: z.array(z.string()),
});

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
    ...(kind === "autosave"
      ? ({
          policy: "either",
          scope: "drafts:create",
          publicApi: true,
          output: changedOutput,
          ifMatch: true,
        } as const)
      : ({ policy: "session" } as const)),
    access: EDIT,
    params: postParams,
    body: draftBody,
    handler: async ({ c, tx, scope, params, body }) => {
      const expected = expectedVersion(c);
      // A key is held to its own request budget; the autosave bucket is a person's.
      if (kind === "autosave" && !c.get("apiKey"))
        await throttle.spend("post_autosave", c.get("session").userId);
      const { snapshot, hash } = await resolveDraft(tx, scope.workspaceId, body.draft, providers, now(), {
        postId: params.post_id,
      });
      const outcome = await callDefiner(tx, CHANGES[kind], [
        scope.workspaceId,
        params.post_id,
        expected,
        JSON.stringify(snapshot),
        hash,
      ]);
      return settled(outcome, c, params.post_id);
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
      await resolveDraft(tx, scope.workspaceId, draft, providers, now(), { source: draft });
      const outcome = await callDefiner(tx, "SELECT * FROM app.post_restore($1, $2, $3, $4)", [
        scope.workspaceId,
        params.post_id,
        expected,
        params.version_id,
      ]);
      return settled(outcome, c, params.post_id);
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
  registerValidate(app, providers);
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
  registerBulk(app, options.auth.ipHmac);
  registerLateList(app);
  registerLateAnswers(app, options.auth.ipHmac);
}
