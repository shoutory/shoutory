import type { TenantTx } from "@shoutory/db/context";
import { z } from "zod";
import { workspaceDue } from "../../context/workspace-time.js";
import { callDefiner } from "../../errors/definer-refusal.js";
import { Refusal } from "../../errors/refusal.js";
import { type App, defineRoute, EDIT } from "../../http/define-route.js";
import { type Audit, eachPost, movedOutput, type OnePost, rowsOutput } from "./bulk.js";

// One answer for many late posts of a channel: new times, or back to drafts. Each post is judged by itself, and only
// for the sends the person saw, so a second press and a post somebody answered meanwhile act on nothing.
const uuid = z.uuid().transform((id) => id.toLowerCase());
const params = z.strictObject({ workspace_id: uuid });
const latePost = z.strictObject({ post_id: uuid, operation_ids: z.array(uuid).min(1).max(100) });
const dropBody = z.strictObject({ channel_id: uuid, posts: z.array(latePost).min(1).max(100) });
const moveBody = dropBody.extend({
  shift_days: z.int().min(1).max(365),
  confirm_approval_reset: z.boolean().optional(),
});

// The sends named, with the local time each would move to: the same hour of a later day, in its own zone.
const SEEN = `SELECT o.id, o.state, o.reason_code, o.part_index, v.id AS variant_id, v.due_tz,
    v.due_disambiguation AS fold,
    to_char(v.local_due + make_interval(days => $5), 'YYYY-MM-DD"T"HH24:MI:SS') AS local_due
  FROM app.operations AS o
  JOIN app.post_variants AS v ON v.workspace_id = o.workspace_id AND v.id = o.variant_id
  WHERE o.workspace_id = $1 AND v.post_id = $2 AND o.channel_id = $3 AND o.id = ANY ($4::uuid[]) AND o.kind = 'publish'
  ORDER BY o.part_index`;

interface Seen {
  id: string;
  state: string;
  reason_code: string | null;
  part_index: number;
  variant_id: string;
  due_tz: string;
  fold: "earlier" | "later" | null;
  local_due: string;
}

const stillWaits = (send: Seen) =>
  (send.state === "needs_human" && send.reason_code === "past_due_after_reconnect") ||
  (send.state === "missed" && send.part_index > 0);

interface Asked {
  channelId: string;
  sends: ReadonlyMap<string, readonly string[]>;
  by: Audit;
}

async function seenSends(tx: TenantTx, workspaceId: string, postId: string, asked: Asked, days: number) {
  const ids = [...new Set(asked.sends.get(postId))];
  const { rows } = await tx.query<Seen>(SEEN, [workspaceId, postId, asked.channelId, ids, days]);
  if (rows.length !== ids.length) throw new Refusal("not_found", "no such send of this post on this channel");
  if (!rows.every(stillWaits)) {
    throw new Refusal("conflict", "the send no longer waits", { details: { reason: "version_changed" } });
  }
  return rows;
}

async function resolve(
  tx: TenantTx,
  call: { workspaceId: string; operationId: string; kind: "reschedule" | "drop"; args: object; by: Audit },
): Promise<void> {
  await callDefiner(tx, "SELECT app.resolve_operation($1, $2, $3, $4::jsonb)", [
    call.workspaceId,
    call.operationId,
    call.kind,
    JSON.stringify(call.args),
  ]);
  await tx.query("SELECT app.audit_insert('operation.resolved', 'operation', $1, $2, $3, $4::jsonb)", [
    call.operationId,
    call.by.requestId,
    call.by.ip,
    JSON.stringify({ kind: call.kind }),
  ]);
}

function movePost(asked: Asked, days: number, confirmed: boolean): OnePost {
  return async (tx, workspaceId, postId) => {
    const sends = await seenSends(tx, workspaceId, postId, asked, days);
    for (const send of sends) {
      const zoned = await workspaceDue(tx, workspaceId, send.local_due, send.fold ?? undefined, send.due_tz);
      const { chosen, ...due } = zoned;
      const args = {
        ...due,
        ...(chosen === null ? {} : { due_disambiguation: chosen }),
        ...(confirmed ? { confirm_approval_reset: true } : {}),
      };
      await resolve(tx, { workspaceId, operationId: send.id, kind: "reschedule", args, by: asked.by });
    }
    const now = await tx.query<{ state: string }>(
      "SELECT schedule_state AS state FROM app.post_variants WHERE workspace_id = $1 AND id = $2",
      [workspaceId, sends[0]?.variant_id],
    );
    return { state: now.rows[0]?.state };
  };
}

function dropPost(asked: Asked): OnePost {
  return async (tx, workspaceId, postId) => {
    for (const send of await seenSends(tx, workspaceId, postId, asked, 0)) {
      await resolve(tx, { workspaceId, operationId: send.id, kind: "drop", args: {}, by: asked.by });
    }
    return undefined;
  };
}

const askedOf = (body: z.infer<typeof dropBody>, by: Audit): Asked => ({
  channelId: body.channel_id,
  sends: new Map(body.posts.map((post) => [post.post_id, post.operation_ids])),
  by,
});

const BASE = "/api/v1/workspaces/{workspace_id}/post-bulk";

export function registerLateAnswers(app: App, ipHmac: (address: string) => Buffer): void {
  defineRoute(app, {
    method: "post",
    path: `${BASE}/late-move`,
    policy: "session",
    output: movedOutput,
    access: { ...EDIT, split: true },
    params,
    body: moveBody,
    idempotent: "store",
    handler: ({ c, scoped, body, clientAddress }) => {
      const asked = askedOf(body, { requestId: c.get("requestId"), ip: ipHmac(clientAddress) });
      const move = movePost(asked, body.shift_days, body.confirm_approval_reset === true);
      return eachPost(scoped, [...asked.sends.keys()], move);
    },
  });
  defineRoute(app, {
    method: "post",
    path: `${BASE}/drop`,
    policy: "session",
    output: rowsOutput,
    access: { ...EDIT, split: true },
    params,
    body: dropBody,
    idempotent: "store",
    handler: ({ c, scoped, body, clientAddress }) => {
      const asked = askedOf(body, { requestId: c.get("requestId"), ip: ipHmac(clientAddress) });
      return eachPost(scoped, [...asked.sends.keys()], dropPost(asked));
    },
  });
}
