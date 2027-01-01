import { postLabelsInput } from "@shoutory/core/content/labels";
import type { TenantTx } from "@shoutory/db/context";
import { z } from "zod";
import { workspaceDue } from "../../context/workspace-time.js";
import { callDefiner, definerRefusal } from "../../errors/definer-refusal.js";
import { Refusal } from "../../errors/refusal.js";
import { type App, defineRoute, EDIT, type Scoped } from "../../http/define-route.js";
import { livePost } from "../../posts/preconditions.js";

// Changes to many posts at once. Each post is judged by itself in a transaction of its own, so one refusal never
// takes back what was done for another, and the answer says for every post what happened to it.
const uuid = z.uuid().transform((id) => id.toLowerCase());
const params = z.strictObject({ workspace_id: uuid });
const postIds = z.array(uuid).min(1).max(100);
// Each post comes with the earliest waiting time the person saw, so a call sent twice does not move it twice.
const seenPost = z.strictObject({ post_id: uuid, first_due_at: z.iso.datetime({ offset: true }) });
const shiftBody = z.strictObject({
  posts: z.array(seenPost).min(1).max(100),
  shift_days: z
    .int()
    .min(-365)
    .max(365)
    .refine((days) => days !== 0),
  confirm_approval_reset: z.boolean().optional(),
});
const labelBody = z.strictObject({ post_ids: postIds, label_ids: postLabelsInput.shape.label_ids });

type IpHmac = (address: string) => Buffer;
interface BulkRow {
  post_id: string;
  outcome: "done" | "refused";
  reason?: string;
}
export interface Audit {
  requestId: string;
  ip: Buffer;
}
export type OnePost = (tx: TenantTx, workspaceId: string, postId: string) => Promise<object | undefined>;

function reasonOf(error: unknown): string {
  const refused = error instanceof Refusal ? error : definerRefusal(error);
  if (refused === undefined) throw error;
  const reason = refused.details?.reason;
  return typeof reason === "string" ? reason : refused.code;
}

export async function eachPost(
  scoped: Scoped,
  ids: readonly string[],
  one: OnePost,
  live = true,
): Promise<{ rows: BulkRow[] }> {
  // Whoever may not write here is refused before any post is looked at.
  await scoped(true, async () => undefined, { writesNothing: true });
  const rows: BulkRow[] = [];
  for (const postId of new Set(ids)) {
    try {
      const made = await scoped(true, async (tx, scope) => {
        if (live) await livePost(tx, scope, postId);
        return one(tx, scope.workspaceId, postId);
      });
      rows.push({ post_id: postId, outcome: "done", ...made });
    } catch (error) {
      rows.push({ post_id: postId, outcome: "refused", reason: reasonOf(error) });
    }
  }
  return scoped(true, async () => ({ rows }), { answer: true, writesNothing: true });
}

const audit = (tx: TenantTx, action: string, id: string, by: Audit, metadata: object) =>
  tx.query("SELECT app.audit_insert($1, 'post', $2, $3, $4, $5::jsonb)", [
    action,
    id,
    by.requestId,
    by.ip,
    JSON.stringify(metadata),
  ]);

// Every target of the post that has not gone out; the database decides whether they may still move.
const TARGETS = `SELECT id, to_char(local_due + make_interval(days => $3), 'YYYY-MM-DD"T"HH24:MI:SS') AS local_due,
    due_tz, due_disambiguation AS fold, due_at
  FROM app.post_variants
  WHERE workspace_id = $1 AND post_id = $2 AND schedule_state NOT IN ('draft', 'settled')
  ORDER BY id`;

interface Target {
  id: string;
  local_due: string | null;
  due_tz: string | null;
  fold: "earlier" | "later" | null;
  due_at: Date | null;
}

async function newTime(tx: TenantTx, workspaceId: string, target: Target) {
  const { local_due: local, due_tz: zone, due_at: was } = target;
  if (local === null || zone === null || was === null)
    throw new Refusal("conflict", "a target with no planned time is being sent", {
      details: { reason: "post_in_flight" },
    });
  const { chosen, ...due } = await workspaceDue(tx, workspaceId, local, target.fold ?? undefined, zone);
  return {
    ...due,
    ...(chosen === null ? {} : { due_disambiguation: chosen }),
    variant_id: target.id,
    expected_due_at: was.toISOString(),
  };
}

interface Shift {
  days: number;
  confirmed: boolean;
  seen: ReadonlyMap<string, string>;
}

function shiftPost({ days, confirmed, seen }: Shift, by: Audit): OnePost {
  return async (tx, workspaceId, postId) => {
    const found = await tx.query<Target>(TARGETS, [workspaceId, postId, days]);
    const targets = [];
    for (const target of found.rows) targets.push(await newTime(tx, workspaceId, target));
    const done = await callDefiner<{ outcome: string; request_id: string | null }>(
      tx,
      "SELECT outcome, request_id FROM app.post_shift($1, $2, $3, $4::jsonb, $5)",
      [workspaceId, postId, seen.get(postId), JSON.stringify(targets), confirmed],
    );
    await audit(tx, "post.rescheduled", postId, by, { outcome: done.outcome });
    if (done.request_id !== null)
      await tx.query(
        "SELECT app.audit_insert('approval.requested', 'approval_request', $1, $2, $3, $4::jsonb)",
        [done.request_id, by.requestId, by.ip, JSON.stringify({ post_id: postId })],
      );
    return { state: done.outcome };
  };
}

function labelPost(labelIds: readonly string[], by: Audit): OnePost {
  return async (tx, workspaceId, postId) => {
    await callDefiner(tx, "SELECT app.post_labels_set($1, $2, $3::uuid[], true)", [
      workspaceId,
      postId,
      labelIds,
    ]);
    await audit(tx, "post.labels_set", postId, by, {});
    return undefined;
  };
}

const discardPost: OnePost = async (tx, workspaceId, postId) => {
  await callDefiner(tx, "SELECT app.post_bulk_discard($1, $2)", [workspaceId, postId]);
  return undefined;
};

// The post is deleted, so it is not looked up first: the database answers whether there is anything to take back.
const undoPost: OnePost = async (tx, workspaceId, postId) => {
  const done = await callDefiner<{ outcome: string; gone: string | null }>(
    tx,
    "SELECT outcome, gone FROM app.post_undiscard($1, $2)",
    [workspaceId, postId],
  );
  return { restored: done.outcome, ...(done.gone === null ? {} : { gone: done.gone }) };
};

const BASE = "/api/v1/workspaces/{workspace_id}/post-bulk";
const idsBody = z.strictObject({ post_ids: postIds });
const row = z.object({
  post_id: z.string(),
  outcome: z.enum(["done", "refused"]),
  reason: z.string().optional(),
});
export const rowsOutput = z.object({ rows: z.array(row) });
export const movedOutput = z.object({
  rows: z.array(
    row.extend({
      state: z
        .enum(["scheduled", "needs_approval"])
        .optional()
        .describe("How a moved post stands: scheduled for its new time, or waiting for approval first."),
    }),
  ),
});

function registerRemoval(app: App): void {
  defineRoute(app, {
    method: "post",
    path: `${BASE}/delete`,
    policy: "either",
    scope: "posts:delete",
    publicApi: true,
    output: rowsOutput,
    access: { ...EDIT, split: true },
    params,
    body: idsBody,
    idempotent: "store",
    handler: ({ scoped, body }) => eachPost(scoped, body.post_ids, discardPost),
  });
  defineRoute(app, {
    method: "post",
    path: `${BASE}/undo`,
    policy: "session",
    access: { ...EDIT, split: true },
    params,
    body: idsBody,
    idempotent: "store",
    handler: ({ scoped, body }) => eachPost(scoped, body.post_ids, undoPost, false),
  });
}

export function registerBulk(app: App, ipHmac: IpHmac): void {
  registerRemoval(app);
  defineRoute(app, {
    method: "post",
    path: `${BASE}/reschedule`,
    policy: "either",
    scope: "posts:schedule",
    publicApi: true,
    output: movedOutput,
    access: { ...EDIT, split: true },
    params,
    body: shiftBody,
    idempotent: "store",
    handler: ({ c, scoped, body, clientAddress }) => {
      const by = { requestId: c.get("requestId"), ip: ipHmac(clientAddress) };
      const seen = new Map(body.posts.map((one) => [one.post_id, one.first_due_at]));
      const shift = { days: body.shift_days, confirmed: body.confirm_approval_reset === true, seen };
      return eachPost(scoped, [...seen.keys()], shiftPost(shift, by));
    },
  });
  defineRoute(app, {
    method: "post",
    path: `${BASE}/label`,
    policy: "either",
    scope: "drafts:create",
    publicApi: true,
    output: rowsOutput,
    access: { ...EDIT, split: true },
    params,
    body: labelBody,
    idempotent: "store",
    handler: ({ c, scoped, body, clientAddress }) => {
      const by = { requestId: c.get("requestId"), ip: ipHmac(clientAddress) };
      return eachPost(scoped, body.post_ids, labelPost(body.label_ids, by));
    },
  });
}
