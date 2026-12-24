import type { AuthorizedScope } from "@shoutory/core/authz/scope";
import { POST_STATUSES } from "@shoutory/core/board";
import { type Draft, draftSchema, sentMediaIds, targetOf } from "@shoutory/core/content";
import { providersArgument } from "@shoutory/core/ledger/client";
import type { TenantTx } from "@shoutory/db/context";
import { z } from "zod";
import type { HealthProvider } from "../../channels/health.js";
import { Refusal } from "../../errors/refusal.js";
import { Answered } from "../../public/v1/envelope.js";
import { type App, defineRoute, EDIT } from "../define-route.js";
import { callDefiner, definerRefusal } from "../definer-refusal.js";
import { isPast, workspaceDue } from "../operations/operations.js";
import { expectedVersion, livePost, sentVersion, staleRefusal } from "./preconditions.js";
import { checkVariants, resolveDraft, timeFields } from "./resolve.js";
import { type LinkDeps, type LinkWarning, post, withShortLinks } from "./short-links.js";

// Schedule, Update schedule, publish now, unschedule (the Undo), edit and delete. The permission is posts.edit for all
// of them; the definers check the post, its targets and their channels under the post lock.
type Providers = Readonly<Record<string, HealthProvider>>;
const draftBody = z.strictObject({ draft: draftSchema });
const uuid = z.uuid().transform((id) => id.toLowerCase());
const postParams = z.strictObject({ workspace_id: uuid, post_id: uuid });
const targets = { variant_ids: z.array(uuid).min(1).max(100).optional() };
// Sends the post for approval even though its writer may publish it directly.
const ask = { require_approval: z.boolean().optional() };
const scheduleBody = z.strictObject({
  ...timeFields,
  ...targets,
  ...ask,
  // Lifts a client's hold on the named targets. The database refuses it to a key, an app and an agent, so the
  // document leaves it out.
  confirm_hold_release: z.boolean().optional().meta({ "x-refused": true }),
});
const targetsBody = z.strictObject(targets);
const publishBody = z.strictObject({ ...targets, ...ask });
const BASE = "/api/v1/workspaces/{workspace_id}/posts/{post_id}";

type IpHmac = (address: string) => Buffer;

// What the schedule definers answer: the targets, and whether they are scheduled or wait for approval under a request.
interface Scheduled {
  ids: string[];
  outcome: "scheduled" | "needs_approval";
  request_id: string | null;
  // The targets whose client hold a confirmed schedule lifted.
  released?: string[];
}
// What the edit and delete definers answer: the operations made now, or the request that holds the work for approval.
interface EditOrDelete {
  outcome: "ok" | "stale" | "needs_approval";
  version_id: string;
  operation_ids: string[];
  approval_request_id: string | null;
}
const SCHEDULED_COLUMNS = "variant_ids AS ids, outcome, request_id";

async function callSchedule(tx: TenantTx, args: unknown[]): Promise<Scheduled> {
  const done = await tx
    .query<Scheduled>(
      `SELECT ${SCHEDULED_COLUMNS}, released FROM app.post_schedule($1, $2, $3::uuid[], $4, $5, $6, false, $7, $8, $9, $10)`,
      args,
    )
    .catch((error: unknown) => {
      throw definerRefusal(error) ?? error;
    });
  return done.rows[0] ?? { ids: [], outcome: "scheduled", request_id: null };
}

// The audit rows of a schedule action: the action itself, and the request it opened when the post needs approval.
async function auditScheduled(
  tx: TenantTx,
  action: "post.scheduled" | "post.publish_now",
  done: Scheduled,
  audit: { postId: string; requestId: string; ip: Buffer },
): Promise<void> {
  await tx.query("SELECT app.audit_insert($5, 'post', $1, $2, $3, $4::jsonb)", [
    audit.postId,
    audit.requestId,
    audit.ip,
    JSON.stringify({ variants: done.ids, outcome: done.outcome }),
    action,
  ]);
  await auditReleased(tx, done.released ?? [], audit);
  await auditRequested(tx, done.request_id, audit);
}

// One row when a client's hold was lifted, by the release or by a confirmed schedule.
async function auditReleased(
  tx: TenantTx,
  variants: string[],
  audit: { postId: string; requestId: string; ip: Buffer },
): Promise<void> {
  if (variants.length === 0) return;
  await tx.query("SELECT app.audit_insert('post.released', 'post', $1, $2, $3, $4::jsonb)", [
    audit.postId,
    audit.requestId,
    audit.ip,
    JSON.stringify({ variants }),
  ]);
}

async function auditRequested(
  tx: TenantTx,
  approvalRequestId: string | null,
  audit: { postId: string; requestId: string; ip: Buffer },
): Promise<void> {
  if (approvalRequestId === null) return;
  await tx.query("SELECT app.audit_insert('approval.requested', 'approval_request', $1, $2, $3, $4::jsonb)", [
    approvalRequestId,
    audit.requestId,
    audit.ip,
    JSON.stringify({ post_id: audit.postId }),
  ]);
}

async function refusePastDue(
  tx: TenantTx,
  workspaceId: string,
  body: z.infer<typeof scheduleBody>,
): Promise<void> {
  const due = await workspaceDue(tx, workspaceId, body.local_due, body.fold, body.due_tz);
  if (await isPast(tx, due.due_at)) throw post("in_the_past", "SH422");
}

function registerSchedule(app: App, deps: Deps, ipHmac: IpHmac): void {
  defineRoute(app, {
    method: "post",
    path: `${BASE}/schedule`,
    policy: "either",
    scope: "posts:schedule",
    publicApi: true,
    idempotent: "store",
    ifMatch: "optional",
    output: scheduledOutput,
    access: EDIT_SPLIT,
    params: postParams,
    body: scheduleBody,
    handler: async ({ c, scoped, params, body, clientAddress }) => {
      const precheck = (tx: TenantTx, scope: { workspaceId: string }) =>
        refusePastDue(tx, scope.workspaceId, body);
      const sent = sentVersion(c);
      const input = { postId: params.post_id, variantIds: body.variant_ids, sent, precheck, ...deps };
      const { result } = await withShortLinks(
        scoped,
        deps.links,
        input,
        (tx, scope, version, warnings) =>
          writeSchedule(tx, scope.workspaceId, {
            postId: params.post_id,
            body,
            version,
            warnings,
            audit: { postId: params.post_id, requestId: c.get("requestId"), ip: ipHmac(clientAddress) },
          }),
        { answer: true },
      );
      return result;
    },
  });
}

async function writeSchedule(
  tx: TenantTx,
  workspaceId: string,
  call: {
    postId: string;
    body: z.infer<typeof scheduleBody>;
    version: string;
    warnings: LinkWarning[];
    audit: { postId: string; requestId: string; ip: Buffer };
  },
) {
  const { body, postId } = call;
  const { chosen, ...due } = await workspaceDue(tx, workspaceId, body.local_due, body.fold, body.due_tz);
  const done = await callSchedule(tx, [
    workspaceId,
    postId,
    body.variant_ids ?? null,
    due.local_due,
    due.due_tz,
    due.due_at,
    call.version,
    chosen,
    body.require_approval === true,
    body.confirm_hold_release === true,
  ]);
  await auditScheduled(tx, "post.scheduled", done, call.audit);
  return withWarnings(
    {
      post_id: postId,
      variant_ids: done.ids,
      outcome: done.outcome,
      request_id: done.request_id,
      state: await statusOf(tx, workspaceId, postId),
      ...due,
      due_disambiguation: chosen,
    },
    call.warnings,
  );
}

const postState = z.enum(POST_STATUSES);
const outcome = z.enum(["scheduled", "needs_approval"]);
const warningsOutput = z
  .array(z.object({ reason: z.literal("shortener_failed"), variant: z.string(), count: z.number().int() }))
  .optional();
const scheduledOutput = z.object({
  post_id: z.string(),
  variant_ids: z.array(z.string()),
  outcome,
  request_id: z.string().nullable(),
  state: postState,
  local_due: z.string(),
  due_tz: z.string(),
  due_at: z.string(),
  due_disambiguation: z.enum(["earlier", "later"]).nullable(),
  warnings: warningsOutput,
});
const publishedOutput = z.object({
  post_id: z.string(),
  variant_ids: z.array(z.string()),
  outcome,
  request_id: z.string().nullable(),
  state: postState,
  warnings: warningsOutput,
});
const unscheduledOutput = z.object({
  post_id: z.string(),
  variant_ids: z.array(z.string()),
  state: postState,
});

async function statusOf(
  tx: TenantTx,
  workspace: string,
  post: string,
): Promise<(typeof POST_STATUSES)[number]> {
  const found = await tx.query<{ status: (typeof POST_STATUSES)[number] }>(
    "SELECT status FROM app.posts WHERE workspace_id = $1 AND id = $2",
    [workspace, post],
  );
  return found.rows[0]?.status ?? "draft";
}

const EDIT_SPLIT = { ...EDIT, split: true } as const;
const withWarnings = <T extends object>(result: T, warnings: LinkWarning[]) =>
  warnings.length === 0 ? result : { ...result, warnings };

function registerPublishNow(app: App, deps: Deps, ipHmac: IpHmac): void {
  defineRoute(app, {
    method: "post",
    path: `${BASE}/publish`,
    policy: "either",
    scope: "posts:schedule",
    publicApi: true,
    idempotent: "store",
    ifMatch: "optional",
    output: publishedOutput,
    access: EDIT_SPLIT,
    params: postParams,
    body: publishBody,
    handler: async ({ c, scoped, params, body, clientAddress }) => {
      const sent = sentVersion(c);
      const input = { postId: params.post_id, variantIds: body.variant_ids, sent, ...deps };
      const { result } = await withShortLinks(
        scoped,
        deps.links,
        input,
        async (tx, scope, version, warnings) => {
          const done = await tx
            .query<Scheduled>(
              `SELECT ${SCHEDULED_COLUMNS} FROM app.post_publish_now($1, $2, $3::uuid[], $4, $5)`,
              [
                scope.workspaceId,
                params.post_id,
                body.variant_ids ?? null,
                version,
                body.require_approval === true,
              ],
            )
            .catch((error: unknown) => {
              throw definerRefusal(error) ?? error;
            });
          const row = done.rows[0] ?? { ids: [], outcome: "scheduled" as const, request_id: null };
          await auditScheduled(tx, "post.publish_now", row, {
            postId: params.post_id,
            requestId: c.get("requestId"),
            ip: ipHmac(clientAddress),
          });
          return withWarnings(
            {
              post_id: params.post_id,
              variant_ids: row.ids,
              outcome: row.outcome,
              request_id: row.request_id,
              state: await statusOf(tx, scope.workspaceId, params.post_id),
            },
            warnings,
          );
        },
        { answer: true },
      );
      return result;
    },
  });
}

// Takes back a post sent for approval. The definer decides who may; a member who may edit posts and may not take
// this one back is told so, and not that the post is missing.
function registerCancelAsk(app: App, ipHmac: IpHmac): void {
  defineRoute(app, {
    method: "post",
    path: `${BASE}/approval-ask/cancel`,
    policy: "session",
    access: EDIT,
    params: postParams,
    body: z.strictObject({}),
    handler: async ({ c, tx, scope, params, clientAddress }) => {
      await livePost(tx, scope, params.post_id);
      const seen = await callDefiner<{ asked: boolean; cancellable: boolean }>(
        tx,
        "SELECT * FROM app.approval_ask_view($1, $2)",
        [scope.workspaceId, params.post_id],
      );
      if (seen.asked && !seen.cancellable)
        throw new Refusal("forbidden", "not the one who may cancel the ask");
      await callDefiner(tx, "SELECT app.post_approval_cancel($1, $2, $3, $4)", [
        scope.workspaceId,
        params.post_id,
        c.get("requestId"),
        ipHmac(clientAddress),
      ]);
      return { post_id: params.post_id, state: await statusOf(tx, scope.workspaceId, params.post_id) };
    },
  });
}

function registerUnschedule(app: App, ipHmac: IpHmac): void {
  defineRoute(app, {
    method: "post",
    path: `${BASE}/unschedule`,
    policy: "either",
    scope: "posts:schedule",
    publicApi: true,
    idempotent: "store",
    output: unscheduledOutput,
    access: EDIT,
    params: postParams,
    body: targetsBody,
    handler: async ({ c, tx, scope, params, body, clientAddress }) => {
      const done = await tx
        .query<{ ids: string[] }>("SELECT app.post_unschedule($1, $2, $3::uuid[]) AS ids", [
          scope.workspaceId,
          params.post_id,
          body.variant_ids ?? null,
        ])
        .catch((error: unknown) => {
          throw definerRefusal(error) ?? error;
        });
      const ids = done.rows[0]?.ids ?? [];
      await tx.query("SELECT app.audit_insert('post.unscheduled', 'post', $1, $2, $3, $4::jsonb)", [
        params.post_id,
        c.get("requestId"),
        ipHmac(clientAddress),
        JSON.stringify({ variants: ids }),
      ]);
      return {
        post_id: params.post_id,
        variant_ids: ids,
        state: await statusOf(tx, scope.workspaceId, params.post_id),
      };
    },
  });
}

// Sends what the client held, as approved and at its time. Only a signed-in member; the definer refuses anyone else.
function registerRelease(app: App, ipHmac: IpHmac): void {
  defineRoute(app, {
    method: "post",
    path: `${BASE}/release`,
    policy: "session",
    access: EDIT,
    params: postParams,
    body: z.strictObject({}),
    handler: async ({ c, tx, scope, params, clientAddress }) => {
      await livePost(tx, scope, params.post_id);
      const { ids } = await callDefiner<{ ids: string[] }>(tx, "SELECT app.post_release($1, $2) AS ids", [
        scope.workspaceId,
        params.post_id,
      ]);
      await auditReleased(tx, ids, {
        postId: params.post_id,
        requestId: c.get("requestId"),
        ip: ipHmac(clientAddress),
      });
      return {
        post_id: params.post_id,
        variant_ids: ids,
        state: await statusOf(tx, scope.workspaceId, params.post_id),
      };
    },
  });
}

// The content fields a resume names only to refuse them with their own reason.
// The document leaves them out, so a generated client cannot send what is always refused.
const content = z.unknown().optional().meta({ "x-refused": true });
const resumeBody = z.strictObject({
  channel_id: uuid,
  variant_id: uuid.optional(),
  text: content,
  parts: content,
  media: content,
  settings: content,
  schedule: content,
  post_type: content,
  draft: content,
  variants: content,
  local_due: content,
  due_tz: content,
});
const resumedOutput = z.object({
  post_id: z.string(),
  outcome: z.enum(["resumed", "needs_approval"]),
  variants: z.array(
    z.object({ variant_id: z.string(), locale: z.string().nullable(), next_part_index: z.number().int() }),
  ),
  state: postState,
  reason: z.enum(["needs_approval"]).nullable(),
});
interface Resumed {
  outcome: "resumed" | "needs_approval";
  variant_id: string;
  locale: string | null;
  next_part_index: number;
}

// A resume continues what the first publish started: it takes the channel, and the one language to resume where the
// channel has several. A body that carries content is refused before the ledger is asked.
function registerResume(app: App): void {
  defineRoute(app, {
    method: "post",
    path: `${BASE}/resume`,
    policy: "either",
    scope: "posts:schedule",
    publicApi: true,
    idempotent: "store",
    output: resumedOutput,
    status: 202,
    responses: { 200: "An approval no longer matches: nothing was sent, the state is in_review" },
    access: EDIT,
    params: postParams,
    body: resumeBody,
    handler: async ({ tx, scope, params, body }) => {
      const { channel_id: channel, variant_id: named, ...refused } = body;
      if (Object.values(refused).some((value) => value !== undefined)) {
        throw new Refusal("unprocessable_content", "resume takes no content", {
          details: { reason: "resume_cannot_edit" },
        });
      }
      const done = await tx
        .query<Resumed>("SELECT * FROM app.resume_target_parts($1, $2, $3, $4)", [
          scope.workspaceId,
          params.post_id,
          channel,
          named ?? null,
        ])
        .catch((error: unknown) => {
          throw definerRefusal(error) ?? error;
        });
      const variants = done.rows.map((row) => ({
        variant_id: row.variant_id,
        locale: row.locale,
        next_part_index: row.next_part_index,
      }));
      const held = done.rows[0]?.outcome === "needs_approval";
      return new Answered(held ? 200 : 202, {
        post_id: params.post_id,
        outcome: done.rows[0]?.outcome ?? "resumed",
        variants,
        state: held ? "in_review" : await statusOf(tx, scope.workspaceId, params.post_id),
        reason: held ? "needs_approval" : null,
      });
    },
  });
}

interface Deps {
  readonly links: LinkDeps | undefined;
  readonly providers: Providers;
  readonly now: () => Date;
}

// The provider facts the definers read: the leases, which say what a provider can do, and the edit window.
export const factsOf = (providers: Providers): string =>
  JSON.stringify(providersArgument(Object.values(providers).map((provider) => provider.manifest)));

// The part of the draft the edit changes, so only that is held to the strict checks. The definer takes the edit's locks
// and keeps them, so the set cannot change before the write.
async function changedTargets(
  tx: TenantTx,
  at: { workspaceId: string; postId: string; expected: string },
  draft: Draft,
  snapshot: unknown,
): Promise<Draft> {
  const found = await tx
    .query<{ channel_id: string; locale: string | null }>(
      "SELECT * FROM app.post_changed_targets($1, $2, $3, $4::jsonb)",
      [at.workspaceId, at.postId, at.expected, JSON.stringify(snapshot)],
    )
    .catch((error: unknown) => {
      throw definerRefusal(error) ?? error;
    });
  const changed = new Set(found.rows.map(targetOf));
  return { variants: draft.variants.filter((variant) => changed.has(targetOf(variant))) };
}

// The draft as the edit stores it, with the changed targets held to the strict checks.
async function resolveEdit(
  tx: TenantTx,
  deps: Deps,
  at: { workspaceId: string; postId: string; expected: string },
  draft: Draft,
) {
  const resolved = await resolveDraft(tx, at.workspaceId, draft, deps.providers, deps.now(), {
    postId: at.postId,
  });
  const changed = await changedTargets(tx, at, resolved.snapshot.draft, resolved.snapshot);
  await checkVariants(tx, at.workspaceId, changed, deps.providers);
  return resolved;
}

// A picture first added in an edit has no smaller copy yet, and a refused edit would roll its queueing back, so the
// copy is asked for in a transaction of its own.
async function copiesPending(
  tx: TenantTx,
  deps: Deps,
  scope: AuthorizedScope,
  postId: string,
  draft: Draft,
): Promise<boolean> {
  await livePost(tx, scope, postId);
  const { snapshot } = await resolveDraft(tx, scope.workspaceId, draft, deps.providers, deps.now(), {
    postId,
  });
  const found = await tx
    .query<{ waiting: boolean }>("SELECT app.post_media_fits_queue($1, $2::jsonb) AS waiting", [
      scope.workspaceId,
      JSON.stringify(snapshot),
    ])
    .catch((error: unknown) => {
      throw definerRefusal(error) ?? error;
    });
  return found.rows[0]?.waiting === true;
}

// An edit writes the new version of a published post and admits one edit operation per changed target; the path and
// the definer, never a value the client sent, decide that it is an edit.
interface EditRequest {
  readonly at: { workspaceId: string; postId: string; expected: string };
  readonly draft: Draft;
  readonly requestId: string;
  readonly ip: Buffer;
}

async function editPost(tx: TenantTx, deps: Deps, { at, draft, requestId, ip }: EditRequest) {
  const { snapshot, hash } = await resolveEdit(tx, deps, at, draft);
  const done = await tx
    .query<EditOrDelete>("SELECT * FROM app.post_edit($1, $2, $3, $4::jsonb, $5, $6::jsonb, $7, $8)", [
      at.workspaceId,
      at.postId,
      at.expected,
      JSON.stringify(snapshot),
      hash,
      factsOf(deps.providers),
      requestId,
      ip,
    ])
    .catch((error: unknown) => {
      throw definerRefusal(error) ?? error;
    });
  const row = done.rows[0];
  if (!row || row.outcome === "stale") throw staleRefusal(row?.version_id ?? at.expected);
  await auditRequested(tx, row.approval_request_id, { postId: at.postId, requestId, ip });
  // A waiting edit has not replaced anything, so the version to send next is still the one the caller read.
  const current = row.outcome === "needs_approval" ? at.expected : row.version_id;
  return {
    id: at.postId,
    version_id: current,
    operation_ids: row.operation_ids,
    outcome: row.outcome,
    request_id: row.approval_request_id,
  };
}

function registerEdit(app: App, deps: Deps, ipHmac: IpHmac): void {
  defineRoute(app, {
    method: "post",
    path: `${BASE}/edit`,
    policy: "either",
    scope: "posts:schedule",
    publicApi: true,
    idempotent: "store",
    ifMatch: true,
    output: editedOutput,
    access: EDIT_SPLIT,
    params: postParams,
    body: draftBody,
    handler: async ({ c, scoped, params, body, clientAddress }) => {
      const expected = expectedVersion(c);
      const withFiles = body.draft.variants.some((variant) => sentMediaIds(variant).length > 0);
      const waiting =
        withFiles &&
        (await scoped(true, (tx, scope) => copiesPending(tx, deps, scope, params.post_id, body.draft), {
          writesNothing: true,
        }));
      if (waiting)
        throw new Refusal("unprocessable_content", "a smaller copy is still being made", {
          details: { reason: "media_preparing" },
        });
      return scoped(
        true,
        async (tx, scope) => {
          await livePost(tx, scope, params.post_id);
          const at = { workspaceId: scope.workspaceId, postId: params.post_id, expected };
          const request = { at, draft: body.draft, requestId: c.get("requestId"), ip: ipHmac(clientAddress) };
          const edited = await editPost(tx, deps, request);
          c.header("ETag", `"${edited.version_id}"`);
          return edited;
        },
        { answer: true },
      );
    },
  });
}

// A delete asks the provider to remove every published target of the post, or the targets named. It carries the post's
// version in If-Match like a save does.
function registerDelete(app: App, deps: Deps, ipHmac: IpHmac): void {
  defineRoute(app, {
    method: "delete",
    path: BASE,
    policy: "either",
    scope: "posts:delete",
    publicApi: true,
    idempotent: "store",
    output: deletedOutput,
    status: 202,
    ifMatch: true,
    responses: { 204: "The post was never published and is removed, or was already removed" },
    access: EDIT,
    params: postParams,
    body: targetsBody,
    optionalBody: true,
    handler: async ({ c, tx, scope, params, body, clientAddress }) => {
      const expected = expectedVersion(c);
      if (body.variant_ids === undefined) {
        const removed = await removeUnpublished(tx, scope.workspaceId, params.post_id, expected);
        if (removed) return removed;
      }
      const done = await tx
        .query<EditOrDelete>("SELECT * FROM app.post_delete($1, $2, $3, $4::uuid[], $5::jsonb, $6, $7)", [
          scope.workspaceId,
          params.post_id,
          expected,
          body.variant_ids ?? null,
          factsOf(deps.providers),
          c.get("requestId"),
          ipHmac(clientAddress),
        ])
        .catch((error: unknown) => {
          throw definerRefusal(error) ?? error;
        });
      const row = done.rows[0];
      if (!row || row.outcome === "stale") throw staleRefusal(row?.version_id ?? expected);
      await auditRequested(tx, row.approval_request_id, {
        postId: params.post_id,
        requestId: c.get("requestId"),
        ip: ipHmac(clientAddress),
      });
      const status = await tx.query<{ status: (typeof POST_STATUSES)[number] }>(
        "SELECT status FROM app.posts WHERE workspace_id = $1 AND id = $2",
        [scope.workspaceId, params.post_id],
      );
      return new Answered(202, {
        post_id: params.post_id,
        operation_ids: row.operation_ids,
        outcome: row.outcome,
        request_id: row.approval_request_id,
        state: status.rows[0]?.status ?? "published",
      });
    },
  });
}

const editedOutput = z.object({
  id: z.string(),
  version_id: z.string(),
  operation_ids: z.array(z.string()),
  outcome: z.enum(["ok", "needs_approval"]),
  request_id: z.string().nullable(),
});

const deletedOutput = z.object({
  post_id: z.string(),
  operation_ids: z.array(z.string()),
  outcome: z.enum(["ok", "needs_approval"]),
  request_id: z.string().nullable(),
  state: z.enum(POST_STATUSES),
});

// A post that is not published, or never was, has no provider to ask: it is removed from the workspace, and removing
// it again answers the same. An id that does not exist in the workspace is not found, as for every read.
interface Standing {
  readonly deleted: boolean;
  readonly version: string;
  readonly published: boolean;
}
async function standingOf(tx: TenantTx, workspace: string, post: string): Promise<Standing> {
  const found = await tx.query<Standing>(
    `SELECT p.deleted_at IS NOT NULL AS deleted, p.current_version_id AS version,
         EXISTS (SELECT 1 FROM app.post_variants AS v WHERE v.workspace_id = p.workspace_id AND v.post_id = p.id
           AND (v.published_at IS NOT NULL OR v.schedule_state IN ('held', 'in_progress'))) AS published
       FROM app.posts AS p WHERE p.workspace_id = $1 AND p.id = $2`,
    [workspace, post],
  );
  const row = found.rows[0];
  if (!row) throw new Refusal("not_found", "post row not visible");
  return row;
}

// The version is compared here so a stale one answers 412 with the current version; the definer checks it again under
// its lock, which only a write racing this call can trip.
async function removeUnpublished(
  tx: TenantTx,
  workspace: string,
  post: string,
  expected: string,
): Promise<Answered | undefined> {
  const standing = await standingOf(tx, workspace, post);
  if (standing.deleted) return new Answered(204);
  if (standing.version !== expected) throw staleRefusal(standing.version);
  if (standing.published) return undefined;
  await tx
    .query("SELECT app.post_discard($1, $2, $3)", [workspace, post, expected])
    .catch((error: unknown) => {
      throw definerRefusal(error) ?? error;
    });
  return new Answered(204);
}

export function registerPublish(app: App, ipHmac: IpHmac, deps: Deps): void {
  registerSchedule(app, deps, ipHmac);
  registerPublishNow(app, deps, ipHmac);
  registerCancelAsk(app, ipHmac);
  registerUnschedule(app, ipHmac);
  registerRelease(app, ipHmac);
  registerResume(app);
  registerEdit(app, deps, ipHmac);
  registerDelete(app, deps, ipHmac);
}
