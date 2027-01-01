import type { TenantTx } from "@shoutory/db/context";
import { z } from "zod";
import { type App, defineRoute } from "../../http/define-route.js";
import { leftByPerson } from "../../posts/page.js";

// The posts of one channel whose time passed while it was away, the oldest first: those that wait for a new time, the
// threads already half out, and those nobody approved in time.
const PAGE = 100;
const uuid = z.uuid().transform((id) => id.toLowerCase());

const LATE = `
  WITH waiting AS (
    SELECT o.variant_id, array_agg(o.id ORDER BY o.part_index) AS operations, max(o.part_index) > 0 AS thread
      FROM app.operations AS o
      WHERE o.workspace_id = $1 AND o.channel_id = $2 AND o.kind = 'publish'
        AND ((o.state = 'needs_human' AND o.reason_code = 'past_due_after_reconnect')
          OR (o.state = 'missed' AND o.part_index > 0 AND NOT ${leftByPerson("o")}))
      GROUP BY o.variant_id),
  late AS (
    SELECT v.id, v.post_id, v.due_at, v.due_tz, v.local_due, v."text",
        CASE WHEN w.thread THEN 'half_sent' ELSE 'late' END AS grouped, w.operations
      FROM waiting AS w JOIN app.post_variants AS v ON v.workspace_id = $1 AND v.id = w.variant_id
    UNION ALL
    SELECT v.id, v.post_id, v.due_at, v.due_tz, v.local_due, v."text", 'not_approved', '{}'::uuid[]
      FROM app.post_variants AS v
      WHERE v.workspace_id = $1 AND v.channel_id = $2 AND v.schedule_state = 'needs_approval' AND v.due_at <= now())
  SELECT l.id AS variant_id, l.post_id, l.grouped AS "group", l.due_at, l.due_tz,
      to_char(l.local_due, 'YYYY-MM-DD"T"HH24:MI') AS local_due, left(l."text", 140) AS excerpt,
      l.operations AS operation_ids, coalesce(p.author_kind = 'user' AND p.author_id = $4, false) AS wrote
    FROM late AS l JOIN app.posts AS p ON p.workspace_id = $1 AND p.id = l.post_id AND p.deleted_at IS NULL
    WHERE $3::uuid IS NULL OR (l.due_at, l.id) > (SELECT c.due_at, c.id FROM app.post_variants AS c
      WHERE c.workspace_id = $1 AND c.id = $3)
    ORDER BY l.due_at, l.id
    LIMIT $5`;

const AHEAD = `SELECT count(*)::int AS ahead FROM app.post_variants AS v
  JOIN app.posts AS p ON p.workspace_id = v.workspace_id AND p.id = v.post_id AND p.deleted_at IS NULL
  WHERE v.workspace_id = $1 AND v.channel_id = $2 AND v.schedule_state IN ('scheduled', 'in_progress')
    AND v.due_at > now()`;

interface Found {
  variant_id: string;
  post_id: string;
  group: "late" | "half_sent" | "not_approved";
  due_at: Date;
  due_tz: string;
  local_due: string;
  excerpt: string;
  operation_ids: string[];
  wrote: boolean;
}

interface Reader {
  workspaceId: string;
  principalId: string;
  permissions: ReadonlySet<string>;
}

async function lateOf(tx: TenantTx, reader: Reader, channelId: string, cursor: string | undefined) {
  const { rows } = await tx.query<Found>(LATE, [
    reader.workspaceId,
    channelId,
    cursor ?? null,
    reader.principalId,
    PAGE + 1,
  ]);
  const ahead = await tx.query<{ ahead: number }>(AHEAD, [reader.workspaceId, channelId]);
  const edits = reader.permissions.has("posts.edit");
  const resolves = reader.permissions.has("publish.resolve");
  const page = rows.slice(0, PAGE);
  return {
    data: page.map(({ wrote, ...row }) => ({ ...row, may_answer: edits && (resolves || wrote) })),
    meta: {
      ahead: ahead.rows[0]?.ahead ?? 0,
      next_cursor: rows.length > PAGE ? (page[page.length - 1]?.variant_id ?? null) : null,
    },
  };
}

export function registerLateList(app: App): void {
  defineRoute(app, {
    method: "get",
    path: "/api/v1/workspaces/{workspace_id}/late-posts",
    policy: "session",
    access: { workspace: "workspace_id", permission: "posts.view" },
    params: z.strictObject({ workspace_id: uuid }),
    query: z.strictObject({ channel_id: uuid, cursor: uuid.optional() }),
    handler: async ({ c, tx, scope, query }) =>
      c.json(await lateOf(tx, scope, query.channel_id, query.cursor), 200),
  });
}
