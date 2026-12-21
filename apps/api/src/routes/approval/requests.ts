import {
  type BulkAnswer,
  buildVariantViews,
  bulkAnswer,
  bulkInput,
  type ChannelFacts,
  decideAnswer,
  decideInput,
  type InboxItem,
  inboxAnswer,
  requestAnswer,
} from "@shoutory/core/approval/view-model";
import type { TenantTx } from "@shoutory/db/context";
import { z } from "zod";
import type { AuthService } from "../../auth/auth.js";
import type { HealthProvider } from "../../channels/health.js";
import { Refusal } from "../../errors/refusal.js";
import { type App, defineRoute } from "../define-route.js";
import { callDefiner, callDefinerRows, definerRefusal } from "../definer-refusal.js";
import { pageQuery } from "../input.js";
import { factsOf } from "../posts/publish.js";

// What a member does with approval requests. The Owner override needs a fresh step-up and a reason; every route acts
// on the request's state alone, so none takes an Idempotency-Key and a resend answers that the request is no longer
// open.
const params = z.strictObject({
  workspace_id: z.uuid().transform((id) => id.toLowerCase()),
  request_id: z.uuid().transform((id) => id.toLowerCase()),
});
const workspaceParams = params.pick({ workspace_id: true });
const overrideBody = z.strictObject({ reason: z.string().trim().min(1).max(2000) });
const ROOT = "/api/v1/workspaces/{workspace_id}/approval-requests";
const BASE = `${ROOT}/{request_id}`;
const VIEW = { workspace: "workspace_id", permission: "posts.view" } as const;

// The inbox pages by its sort key: the earliest due time of the request, then its id. The cursor carries both, and
// the due time stays text so that "infinity" (no due time) and the microseconds survive the round trip.
const DUE_TEXT = /^(infinity|\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d{1,6})?[+-]\d{2}(:\d{2})?)$/;
const cursorKey = z.strictObject({ due_at: z.string().regex(DUE_TEXT), id: z.uuid() });
const INBOX_PAGE_MAX = 50;
const inboxQuery = pageQuery.omit({ cursor: true }).extend({
  limit: pageQuery.shape.limit.pipe(z.number().max(INBOX_PAGE_MAX)),
  cursor: z
    .string()
    .max(200)
    .transform((raw, ctx) => {
      const found = cursorKey.safeParse(decodeCursor(raw));
      if (found.success) return found.data;
      ctx.addIssue({ code: "custom", message: "the cursor is not one this list gave" });
      return z.NEVER;
    })
    .optional(),
});

function decodeCursor(raw: string): unknown {
  try {
    return JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}
const encodeCursor = (key: z.infer<typeof cursorKey>): string =>
  Buffer.from(JSON.stringify(key)).toString("base64url");

interface InboxRow {
  request_id: string;
  post_id: string;
  kind: InboxItem["kind"];
  version_no: number;
  current_step: number;
  step_count: number;
  due_key: string;
  stale: boolean;
  created_at: Date;
  version_id: string;
}

// What a row shows of the frozen content: the first variant's text, the names of the channels and the first medium.
const CONTENT = `
  SELECT v.id, left(v.snapshot -> 'draft' -> 'variants' -> 0 ->> 'text', 140) AS preview,
    (SELECT coalesce(jsonb_agg(c.display_name ORDER BY c.display_name), '[]'::jsonb) FROM app.channels AS c
      WHERE c.workspace_id = v.workspace_id AND c.id IN (SELECT (e ->> 'channel_id')::uuid
        FROM jsonb_array_elements(v.snapshot -> 'draft' -> 'variants') AS e)) AS channels,
    (SELECT (m ->> 'media_id')::uuid FROM jsonb_array_elements(v.snapshot -> 'draft' -> 'variants' -> 0 -> 'media') AS m
      LIMIT 1) AS thumb_media_id
  FROM app.post_versions AS v WHERE v.workspace_id = $1 AND v.id = ANY ($2::uuid[])`;

async function inboxItems(tx: TenantTx, workspace: string, rows: InboxRow[]): Promise<InboxItem[]> {
  const content = await tx.query<{
    id: string;
    preview: string | null;
    channels: string[];
    thumb_media_id: string | null;
  }>(CONTENT, [workspace, rows.map((row) => row.version_id)]);
  const byVersion = new Map(content.rows.map((row) => [row.id, row]));
  return rows.map((row) => {
    const shown = byVersion.get(row.version_id);
    return {
      request_id: row.request_id,
      post_id: row.post_id,
      kind: row.kind,
      version_no: row.version_no,
      current_step: row.current_step,
      step_count: row.step_count,
      due_at: row.due_key === "infinity" ? null : new Date(row.due_key).toISOString(),
      stale: row.stale,
      created_at: row.created_at.toISOString(),
      preview: shown?.preview ?? "",
      channels: shown?.channels ?? [],
      thumb_media_id: shown?.thumb_media_id ?? null,
    };
  });
}

function registerInbox(app: App): void {
  defineRoute(app, {
    method: "get",
    path: ROOT,
    policy: "session",
    access: VIEW,
    params: workspaceParams,
    query: inboxQuery,
    handler: async ({ tx, scope, query }) => {
      const found = await inboxRows(tx, scope.workspaceId, query.cursor, query.limit + 1);
      const page = found.slice(0, query.limit);
      const last = page[page.length - 1];
      return inboxAnswer.parse({
        items: await inboxItems(tx, scope.workspaceId, page),
        next_cursor:
          found.length > query.limit && last
            ? encodeCursor({ due_at: last.due_key, id: last.request_id })
            : null,
      });
    },
  });
}

async function inboxRows(tx: TenantTx, workspace: string, key: unknown, limit: number): Promise<InboxRow[]> {
  try {
    const found = await tx.query<InboxRow>(
      "SELECT i.*, i.due_at::text AS due_key FROM app.approval_inbox($1, $2::jsonb, $3) AS i",
      [workspace, key ? JSON.stringify(key) : null, limit],
    );
    return found.rows;
  } catch (error) {
    throw definerRefusal(error) ?? error;
  }
}

interface ViewedRequest extends Record<string, unknown> {
  targets: Parameters<typeof buildVariantViews>[1];
  successor_request_id: string | null;
  version_id: string;
  can_withdraw: boolean;
}

async function readRequest(tx: TenantTx, workspace: string, request: string, mayEdit: boolean) {
  const { view } = await callDefiner<{ view: ViewedRequest }>(
    tx,
    "SELECT app.approval_request_view($1, $2) AS view",
    [workspace, request],
  );
  const snapshot = await tx.query<{ snapshot: unknown }>(
    "SELECT snapshot FROM app.post_versions WHERE workspace_id = $1 AND id = $2",
    [workspace, view.version_id],
  );
  const channels = await tx.query<{ id: string } & ChannelFacts>(
    "SELECT id, display_name, handle FROM app.channels WHERE workspace_id = $1 AND id = ANY ($2::uuid[])",
    [workspace, view.targets.map((target) => target.channel_id)],
  );
  const successor = view.successor_request_id
    ? await tx.query<{ version_no: number }>(
        `SELECT f.version_no FROM app.approval_requests AS x JOIN app.post_versions AS f
           ON f.workspace_id = x.workspace_id AND f.id = x.version_id WHERE x.workspace_id = $1 AND x.id = $2`,
        [workspace, view.successor_request_id],
      )
    : undefined;
  const facts = Object.fromEntries(channels.rows.map(({ id, ...rest }) => [id, rest]));
  return requestAnswer.parse({
    ...view,
    can_withdraw: view.can_withdraw && mayEdit,
    successor_version_no: successor?.rows[0]?.version_no ?? null,
    variants: buildVariantViews(snapshot.rows[0]?.snapshot, view.targets, facts),
  });
}

function registerRead(app: App): void {
  defineRoute(app, {
    method: "get",
    path: BASE,
    policy: "session",
    access: VIEW,
    params,
    handler: ({ tx, scope, params: ids }) =>
      readRequest(tx, scope.workspaceId, ids.request_id, scope.permissions.has("posts.edit")),
  });
}

const decideSql = "SELECT * FROM app.decide_approval_step($1, $2, $3, $4, $5::jsonb, $6, $7)";

function registerDecide(
  app: App,
  auth: AuthService,
  providers: Readonly<Record<string, HealthProvider>>,
): void {
  defineRoute(app, {
    method: "post",
    path: `${BASE}/decide`,
    policy: "either",
    scope: "approvals:decide",
    publicApi: true,
    idempotent: "store",
    output: z.object(decideAnswer.shape),
    access: VIEW,
    params,
    body: decideInput,
    handler: async ({ c, tx, scope, params: ids, body }) =>
      decideAnswer.parse(
        await callDefiner(tx, decideSql, [
          scope.workspaceId,
          ids.request_id,
          body.decision,
          body.note ?? null,
          factsOf(providers),
          c.get("requestId"),
          auth.ipHmac(c.get("clientAddress")),
        ]),
      ),
  });
}

interface BulkRow extends Record<string, unknown> {
  request_id: string;
  outcome: string;
  sqlstate: string | null;
  message: string | null;
}

// One definer call decides every item in a single transaction: a refused item leaves the others as they were, and an
// error that is not a refusal answers 500 with nothing decided. A caller outside the workspace is refused for the whole
// call by the access check, never item by item.
function registerBulk(app: App, auth: AuthService): void {
  defineRoute(app, {
    method: "post",
    path: `${ROOT}/bulk-approve`,
    policy: "session",
    access: { ...VIEW, split: true },
    params: workspaceParams,
    body: bulkInput,
    handler: async ({ c, scoped, body }) => {
      const results = await scoped(true, async (tx, scope) => {
        const rows = await callDefinerRows<BulkRow>(
          tx,
          "SELECT * FROM app.approval_bulk_decide($1, $2::uuid[], $3, $4)",
          [scope.workspaceId, body.request_ids, c.get("requestId"), auth.ipHmac(c.get("clientAddress"))],
        );
        return rows.map(bulkResult);
      });
      return bulkAnswer.parse({ results });
    },
  });
}

function bulkResult(row: BulkRow): BulkAnswer["results"][number] {
  const request_id = row.request_id;
  if (row.outcome === "approved" || row.outcome === "recorded") return { request_id, outcome: row.outcome };
  if (row.outcome === "stale_version") return { request_id, outcome: "refused", reason: "stale_version" };
  if (row.outcome === NOT_PUBLISH) return { request_id, outcome: "refused", reason: NOT_PUBLISH };
  const refusal =
    row.outcome === "refused" ? definerRefusal({ code: row.sqlstate, message: row.message }) : undefined;
  if (refusal === undefined) throw new Error(`the bulk approval answered an item with ${row.outcome}`);
  return { request_id, outcome: "refused", reason: String(refusal.details?.reason ?? refusal.code) };
}

// A failure that is not a refusal of the item (the database, a bug) stops the run: the items done stay done, the failed
// one and the rest are named so the screen shows where it stopped.
export async function approveEach(
  requests: readonly string[],
  attempt: (request: string) => Promise<unknown>,
  onFailure: (error: unknown) => void,
): Promise<BulkAnswer["results"]> {
  const results: BulkAnswer["results"] = [];
  for (const request of requests) {
    try {
      results.push(await approveOne(request, () => attempt(request)));
    } catch (error) {
      onFailure(error);
      results.push({ request_id: request, outcome: "failed" });
      for (const rest of requests.slice(results.length)) {
        results.push({ request_id: rest, outcome: "not_attempted" });
      }
      return results;
    }
  }
  return results;
}

// A bulk approval is for requests to publish; an edit or a delete is decided on its own screen, where its window shows.
export const NOT_PUBLISH = "not_publish";
const ENDS_RUN = new Set(["internal_error", "service_unavailable"]);

async function approveOne(
  request: string,
  attempt: () => Promise<unknown>,
): Promise<BulkAnswer["results"][number]> {
  try {
    const answer = await attempt();
    if (typeof answer === "string") return { request_id: request, outcome: "refused", reason: answer };
    const { outcome } = decideAnswer.parse(answer);
    if (outcome === "stale_version")
      return { request_id: request, outcome: "refused", reason: "stale_version" };
    return { request_id: request, outcome: outcome === "approved" ? "approved" : "recorded" };
  } catch (error) {
    if (!(error instanceof Refusal) || ENDS_RUN.has(error.code)) throw error;
    return { request_id: request, outcome: "refused", reason: String(error.details?.reason ?? error.code) };
  }
}

function registerUndo(app: App, auth: AuthService): void {
  defineRoute(app, {
    method: "post",
    path: `${BASE}/undo`,
    policy: "session",
    access: VIEW,
    params,
    handler: async ({ c, tx, scope, params: ids }) => {
      await callDefiner(tx, "SELECT app.undo_approval_decision($1, $2, $3, $4)", [
        scope.workspaceId,
        ids.request_id,
        c.get("requestId"),
        auth.ipHmac(c.get("clientAddress")),
      ]);
      return { request_id: ids.request_id, state: "open" };
    },
  });
}

function registerOverride(
  app: App,
  auth: AuthService,
  providers: Readonly<Record<string, HealthProvider>>,
): void {
  defineRoute(app, {
    method: "post",
    path: `${BASE}/override`,
    policy: "step_up",
    access: { workspace: "workspace_id", permission: "publish.override" },
    params,
    body: overrideBody,
    handler: async ({ c, tx, scope, params: ids, body }) => {
      await callDefiner(tx, "SELECT app.owner_override_publish($1, $2, $3, $4::jsonb, $5, $6) AS outcome", [
        scope.workspaceId,
        ids.request_id,
        body.reason,
        factsOf(providers),
        c.get("requestId"),
        auth.ipHmac(c.get("clientAddress")),
      ]);
      return { request_id: ids.request_id, state: "approved" };
    },
  });
}

function registerWithdraw(app: App, auth: AuthService): void {
  defineRoute(app, {
    method: "post",
    path: `${BASE}/withdraw`,
    policy: "session",
    access: { workspace: "workspace_id", permission: "posts.edit" },
    params,
    handler: async ({ c, tx, scope, params: ids }) => {
      await callDefiner(tx, "SELECT app.withdraw_approval_request($1, $2, $3, $4)", [
        scope.workspaceId,
        ids.request_id,
        c.get("requestId"),
        auth.ipHmac(c.get("clientAddress")),
      ]);
      return { request_id: ids.request_id, state: "withdrawn" };
    },
  });
}

export function registerApprovalRequests(
  app: App,
  auth: AuthService,
  providers: Readonly<Record<string, HealthProvider>>,
): void {
  registerInbox(app);
  registerRead(app);
  registerDecide(app, auth, providers);
  registerUndo(app, auth);
  registerBulk(app, auth);
  registerOverride(app, auth, providers);
  registerWithdraw(app, auth);
}
