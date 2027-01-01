import type { TenantTx } from "@shoutory/db/context";
import { z } from "zod";
import { nameSlotOffsets } from "../../context/named-offsets.js";
import { definerRefusal } from "../../errors/definer-refusal.js";
import { Refusal } from "../../errors/refusal.js";
import { type App, defineRoute, EDIT } from "../../http/define-route.js";
import { POST_TEXT } from "../../posts/page.js";

// Moves posts of a queue to other slots. The definer makes every move of the call or none of them; a refusal that is
// about one post, or about approvals, says which post or how many.
const uuid = z.uuid().transform((id) => id.toLowerCase());
const params = z.strictObject({ workspace_id: uuid, queue_id: uuid });
const body = z.strictObject({
  version: z.int().min(1),
  moves: z
    .array(z.strictObject({ post_id: uuid, slot_at: z.iso.datetime() }))
    .min(1)
    .max(100),
  confirm_approval_reset: z.boolean().optional(),
});

const arranged = z.object({
  version: z.int().optional(),
  moved: z.array(z.object({ post_id: z.string(), slot_at: z.string(), outcome: z.string() })),
});

interface Moved {
  post_id: string;
  slot_at: Date;
  outcome: string;
  request_id: string | null;
}

// What the database's detail of a refusal stands for, by the reason it comes with.
const DETAIL_KEYS: Readonly<Record<string, string>> = {
  approval_reset_needs_confirm: "count",
  held_by_client: "post_id",
  held_by_restore: "post_id",
  post_in_flight: "post_id",
  post_unknown_state: "post_id",
  slot_passed: "post_id",
  not_a_slot: "post_id",
  slot_taken: "post_id",
};

function withDetail(error: unknown): unknown {
  const refused = definerRefusal(error);
  const reason = refused?.details?.reason;
  const key = typeof reason === "string" ? DETAIL_KEYS[reason] : undefined;
  const detail = (error as { detail?: unknown }).detail;
  if (refused === undefined) return error;
  if (key === undefined || typeof detail !== "string") return refused;
  return new Refusal(refused.code, refused.message, {
    cause: error,
    // Details are text: the web client keeps no other kind.
    details: { ...refused.details, [key]: detail },
  });
}

interface Audit {
  queueId: string;
  requestId: string;
  ip: Buffer;
}

async function auditMoves(tx: TenantTx, moved: readonly Moved[], audit: Audit): Promise<void> {
  for (const one of moved) {
    await tx.query("SELECT app.audit_insert('post.rescheduled', 'post', $1, $2, $3, $4::jsonb)", [
      one.post_id,
      audit.requestId,
      audit.ip,
      JSON.stringify({ queue_id: audit.queueId, outcome: one.outcome }),
    ]);
    if (one.request_id === null) continue;
    await tx.query(
      "SELECT app.audit_insert('approval.requested', 'approval_request', $1, $2, $3, $4::jsonb)",
      [one.request_id, audit.requestId, audit.ip, JSON.stringify({ post_id: one.post_id })],
    );
  }
}

// The coming slots of a queue with their posts. A post a client or a restore holds cannot be moved, and neither can one
// that has gone on to be sent.
const QUEUED = `SELECT c.post_id, c.slot_at,
    left(${POST_TEXT}, 140) AS excerpt,
    CASE
      WHEN EXISTS (SELECT 1 FROM app.post_variants AS v WHERE v.workspace_id = c.workspace_id
        AND v.post_id = c.post_id AND (v.held_at IS NOT NULL OR v.restore_held_at IS NOT NULL)) THEN 'held'
      WHEN EXISTS (SELECT 1 FROM app.post_variants AS v WHERE v.workspace_id = c.workspace_id
        AND v.post_id = c.post_id AND v.schedule_state NOT IN ('draft', 'scheduled', 'needs_approval')) THEN 'left'
    END AS fixed
  FROM app.queue_slot_claims AS c
  JOIN app.posts AS p ON p.workspace_id = c.workspace_id AND p.id = c.post_id AND p.deleted_at IS NULL
  WHERE c.workspace_id = $1 AND c.queue_id = $2 AND c.slot_at > now()
  ORDER BY c.slot_at LIMIT $3`;

const SHOWN = 100;

interface Queued {
  post_id: string;
  slot_at: Date;
  excerpt: string | null;
  fixed: "held" | "left" | null;
}

function registerQueued(app: App): void {
  defineRoute(app, {
    method: "get",
    path: "/api/v1/workspaces/{workspace_id}/queues/{queue_id}/posts",
    policy: "session",
    access: { workspace: "workspace_id", permission: "posts.view" },
    params,
    handler: async ({ tx, scope, params: ids }) => {
      const queue = await tx.query<{ version: number }>(
        "SELECT version FROM app.queues WHERE workspace_id = $1 AND id = $2",
        [scope.workspaceId, ids.queue_id],
      );
      const version = queue.rows[0]?.version;
      if (version === undefined) throw new Refusal("not_found", "queue row not visible");
      // One more than is shown tells whether the list goes on.
      const found = await tx.query<Queued>(QUEUED, [scope.workspaceId, ids.queue_id, SHOWN + 1]);
      const shown = found.rows.slice(0, SHOWN);
      return {
        version,
        posts: shown.map((one) => ({ ...one, slot_at: one.slot_at.toISOString() })),
        more: found.rows.length > SHOWN,
      };
    },
  });
}

export function registerArrange(app: App, ipHmac: (address: string) => Buffer): void {
  registerQueued(app);
  defineRoute(app, {
    method: "post",
    path: "/api/v1/workspaces/{workspace_id}/queues/{queue_id}/arrange",
    policy: "either",
    scope: "posts:schedule",
    publicApi: true,
    output: arranged,
    access: EDIT,
    params,
    body,
    idempotent: "store",
    handler: async ({ c, tx, scope, params: ids, body: asked, clientAddress }) => {
      const targets = asked.moves.map((move) => move.slot_at);
      await nameSlotOffsets(tx, scope.workspaceId, new Map([[ids.queue_id, targets]]));
      const answer = await tx
        .query<Moved>("SELECT * FROM app.queue_arrange($1, $2, $3, $4::jsonb, $5)", [
          scope.workspaceId,
          ids.queue_id,
          asked.version,
          JSON.stringify(asked.moves),
          asked.confirm_approval_reset === true,
        ])
        .catch((error: unknown) => {
          throw withDetail(error);
        });
      await auditMoves(tx, answer.rows, {
        queueId: ids.queue_id,
        requestId: c.get("requestId"),
        ip: ipHmac(clientAddress),
      });
      // The next move from the same screen has to name the version this one made.
      const queue = await tx.query<{ version: number }>(
        "SELECT version FROM app.queues WHERE workspace_id = $1 AND id = $2",
        [scope.workspaceId, ids.queue_id],
      );
      return {
        version: queue.rows[0]?.version,
        moved: answer.rows.map((one) => ({
          post_id: one.post_id,
          slot_at: one.slot_at.toISOString(),
          outcome: one.outcome,
        })),
      };
    },
  });
}
