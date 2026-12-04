import { draftSchema } from "@shoutory/core/content";
import { providersArgument } from "@shoutory/core/ledger/client";
import type { TenantTx } from "@shoutory/db/context";
import { z } from "zod";
import type { HealthProvider } from "../../channels/health.js";
import { type App, defineRoute, EDIT } from "../define-route.js";
import { definerRefusal } from "../definer-refusal.js";
import { requireIdempotencyKey } from "../idempotency-key.js";
import { workspaceDue } from "../operations/operations.js";
import { expectedVersion, livePost, staleRefusal } from "./preconditions.js";
import { checkVariants, resolveDraft } from "./resolve.js";
import { type LinkDeps, type LinkWarning, post, withShortLinks } from "./short-links.js";

// Schedule, Update schedule, publish now, unschedule (the Undo), edit and delete. The permission is posts.edit for all
// of them; the definers check the post, its targets and their channels under the post lock.
type Providers = Readonly<Record<string, HealthProvider>>;
const draftBody = z.strictObject({ draft: draftSchema });
const uuid = z.uuid().transform((id) => id.toLowerCase());
const postParams = z.strictObject({ workspace_id: uuid, post_id: uuid });
const targets = { variant_ids: z.array(uuid).min(1).max(100).optional() };
const scheduleBody = z.strictObject({
  local_due: z.string().max(32),
  due_tz: z.string().max(64).optional(),
  fold: z.enum(["earlier", "later"]).optional(),
  ...targets,
});
const targetsBody = z.strictObject(targets);
const BASE = "/api/v1/workspaces/{workspace_id}/posts/{post_id}";

type IpHmac = (address: string) => Buffer;

// What the schedule definers answer: the targets, and whether they are scheduled or wait for approval under a request.
interface Scheduled {
  ids: string[];
  outcome: "scheduled" | "needs_approval";
  request_id: string | null;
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
      `SELECT ${SCHEDULED_COLUMNS} FROM app.post_schedule($1, $2, $3::uuid[], $4, $5, $6, false, $7, $8)`,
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
  await auditRequested(tx, done.request_id, audit);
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
  const past = await tx.query<{ past: boolean }>("SELECT $1::timestamptz <= clock_timestamp() AS past", [
    due.due_at,
  ]);
  if (past.rows[0]?.past) throw post("in_the_past", "SH422");
}

function registerSchedule(app: App, deps: Deps, ipHmac: IpHmac): void {
  defineRoute(app, {
    method: "post",
    path: `${BASE}/schedule`,
    policy: "session",
    access: EDIT_SPLIT,
    params: postParams,
    body: scheduleBody,
    handler: async ({ c, scoped, params, body, clientAddress }) => {
      requireIdempotencyKey(c);
      const precheck = (tx: TenantTx, scope: { workspaceId: string }) =>
        refusePastDue(tx, scope.workspaceId, body);
      const input = { postId: params.post_id, variantIds: body.variant_ids, precheck, ...deps };
      const { result, warnings } = await withShortLinks(
        scoped,
        deps.links,
        input,
        async (tx, scope, version) => {
          const { chosen, ...due } = await workspaceDue(
            tx,
            scope.workspaceId,
            body.local_due,
            body.fold,
            body.due_tz,
          );
          const done = await callSchedule(tx, [
            scope.workspaceId,
            params.post_id,
            body.variant_ids ?? null,
            due.local_due,
            due.due_tz,
            due.due_at,
            version,
            chosen,
          ]);
          await auditScheduled(tx, "post.scheduled", done, {
            postId: params.post_id,
            requestId: c.get("requestId"),
            ip: ipHmac(clientAddress),
          });
          return {
            post_id: params.post_id,
            variant_ids: done.ids,
            outcome: done.outcome,
            request_id: done.request_id,
            ...due,
            due_disambiguation: chosen,
          };
        },
      );
      return withWarnings(result, warnings);
    },
  });
}

const EDIT_SPLIT = { ...EDIT, split: true } as const;
const withWarnings = <T extends object>(result: T, warnings: LinkWarning[]) =>
  warnings.length === 0 ? result : { ...result, warnings };

function registerPublishNow(app: App, deps: Deps, ipHmac: IpHmac): void {
  defineRoute(app, {
    method: "post",
    path: `${BASE}/publish`,
    policy: "session",
    access: EDIT_SPLIT,
    params: postParams,
    body: targetsBody,
    handler: async ({ c, scoped, params, body, clientAddress }) => {
      requireIdempotencyKey(c);
      const input = { postId: params.post_id, variantIds: body.variant_ids, ...deps };
      const { result, warnings } = await withShortLinks(
        scoped,
        deps.links,
        input,
        async (tx, scope, version) => {
          const done = await tx
            .query<Scheduled>(
              `SELECT ${SCHEDULED_COLUMNS} FROM app.post_publish_now($1, $2, $3::uuid[], $4)`,
              [scope.workspaceId, params.post_id, body.variant_ids ?? null, version],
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
          return {
            post_id: params.post_id,
            variant_ids: row.ids,
            outcome: row.outcome,
            request_id: row.request_id,
          };
        },
      );
      return withWarnings(result, warnings);
    },
  });
}

function registerUnschedule(app: App, ipHmac: IpHmac): void {
  defineRoute(app, {
    method: "post",
    path: `${BASE}/unschedule`,
    policy: "session",
    access: EDIT,
    params: postParams,
    body: targetsBody,
    handler: async ({ c, tx, scope, params, body, clientAddress }) => {
      requireIdempotencyKey(c);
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
      return { post_id: params.post_id, variant_ids: ids };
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

// An edit writes the new version of a published post and admits one edit operation per changed target; the path and
// the definer, never a value the client sent, decide that it is an edit.
function registerEdit(app: App, deps: Deps, ipHmac: IpHmac): void {
  defineRoute(app, {
    method: "post",
    path: `${BASE}/edit`,
    policy: "session",
    access: EDIT,
    params: postParams,
    body: draftBody,
    handler: async ({ c, tx, scope, params, body, clientAddress }) => {
      requireIdempotencyKey(c);
      const expected = expectedVersion(c);
      await livePost(tx, scope, params.post_id);
      const { snapshot, hash } = await resolveDraft(
        tx,
        scope.workspaceId,
        body.draft,
        deps.providers,
        deps.now(),
      );
      await checkVariants(tx, scope.workspaceId, body.draft, deps.providers);
      const done = await tx
        .query<EditOrDelete>("SELECT * FROM app.post_edit($1, $2, $3, $4::jsonb, $5, $6::jsonb, $7, $8)", [
          scope.workspaceId,
          params.post_id,
          expected,
          JSON.stringify(snapshot),
          hash,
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
      c.header("ETag", `"${row.version_id}"`);
      return {
        id: params.post_id,
        version_id: row.version_id,
        operation_ids: row.operation_ids,
        outcome: row.outcome,
        request_id: row.approval_request_id,
      };
    },
  });
}

// A delete asks the provider to remove every published target of the post, or the targets named. It carries the post's
// version in If-Match like a save does.
function registerDelete(app: App, deps: Deps, ipHmac: IpHmac): void {
  defineRoute(app, {
    method: "delete",
    path: BASE,
    policy: "session",
    access: EDIT,
    params: postParams,
    body: targetsBody,
    optionalBody: true,
    handler: async ({ c, tx, scope, params, body, clientAddress }) => {
      requireIdempotencyKey(c);
      const expected = expectedVersion(c);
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
      return {
        post_id: params.post_id,
        operation_ids: row.operation_ids,
        outcome: row.outcome,
        request_id: row.approval_request_id,
      };
    },
  });
}

export function registerPublish(app: App, ipHmac: IpHmac, deps: Deps): void {
  registerSchedule(app, deps, ipHmac);
  registerPublishNow(app, deps, ipHmac);
  registerUnschedule(app, ipHmac);
  registerEdit(app, deps, ipHmac);
  registerDelete(app, deps, ipHmac);
}
