import type { TenantTx } from "@shoutory/db/context";
import { z } from "zod";
import { definerRefusal } from "../../errors/definer-refusal.js";
import { type App, defineRoute } from "../../http/define-route.js";
import { POST_TEXT } from "../../posts/page.js";
import { cursorOf, pageAnswer, pageLimitUpTo } from "../all-clients/paging.js";
import { withoutSecrets } from "../rss/feed-address.js";

// What a member does after a restore: look at what is coming, confirm that none of it has gone out, and say which held
// posts did. All of it needs the permission that answers for a send.
const ACCESS = { workspace: "workspace_id", permission: "publish.resolve" } as const;
const lowered = z.uuid().transform((id) => id.toLowerCase());
const params = z.strictObject({ workspace_id: lowered });
const key = z.strictObject({ at: z.iso.datetime(), id: z.uuid() });
// Longer than the other lists: a person reads this one to its end before anything is posted.
const query = z.strictObject({ limit: pageLimitUpTo(200), cursor: cursorOf(key) });

// Every post that would still be sent, soonest first. A time is compared to the millisecond, which is all a cursor keeps.
const COMING = `WITH coming AS (
    SELECT v.post_id, date_trunc('milliseconds', min(v.due_at)) AS due_at,
      bool_or(v.restore_held_at IS NOT NULL) AS held,
      bool_or(v.due_at + w.lateness_tolerance < now()) AS missed,
      bool_or(v.schedule_state = 'needs_approval') AS awaits_approval
    FROM app.post_variants AS v
    JOIN app.posts AS p ON p.workspace_id = v.workspace_id AND p.id = v.post_id AND p.deleted_at IS NULL
    JOIN app.workspaces AS w ON w.id = v.workspace_id
    WHERE v.workspace_id = $1 AND v.due_at IS NOT NULL
      AND v.schedule_state IN ('needs_approval', 'approved', 'scheduled', 'held', 'in_progress')
    GROUP BY v.post_id)
  SELECT c.post_id, c.due_at, c.held, c.missed, c.awaits_approval,
    (SELECT left(${POST_TEXT}, 140) FROM app.posts AS p WHERE p.workspace_id = $1 AND p.id = c.post_id) AS excerpt
  FROM coming AS c
  WHERE $2::timestamptz IS NULL OR (c.due_at, c.post_id) > ($2::timestamptz, $3::uuid)
  ORDER BY c.due_at, c.post_id LIMIT $4`;

// What will go on making posts once the workspace is confirmed. A paused queue takes none.
const SERIES = `SELECT id, name FROM app.recurrence_rules WHERE workspace_id = $1 AND active ORDER BY name, id LIMIT 100`;
const POOLS = `SELECT p.id, q.name FROM app.evergreen_pools AS p
  JOIN app.queues AS q ON q.workspace_id = p.workspace_id AND q.id = p.queue_id
  WHERE p.workspace_id = $1 AND q.paused_at IS NULL ORDER BY q.name, p.id LIMIT 20`;
const FEEDS = `SELECT f.id, f.url AS name FROM app.rss_feeds AS f
  JOIN app.queues AS q ON q.workspace_id = f.workspace_id AND q.id = f.queue_id
  WHERE f.workspace_id = $1 AND f.active AND q.paused_at IS NULL ORDER BY f.url, f.id LIMIT 20`;

async function makersOf(tx: TenantTx, workspaceId: string) {
  const series = await tx.query(SERIES, [workspaceId]);
  const pools = await tx.query(POOLS, [workspaceId]);
  const feeds = await tx.query<{ id: string; name: string }>(FEEDS, [workspaceId]);
  const shown = feeds.rows.map(({ id, name }) => ({ id, name: withoutSecrets(name) }));
  return { series: series.rows, pools: pools.rows, feeds: shown };
}

type Coming = {
  post_id: string;
  due_at: Date;
  held: boolean;
  missed: boolean;
  awaits_approval: boolean;
  excerpt: string | null;
};

function registerComing(app: App): void {
  defineRoute(app, {
    method: "get",
    path: "/api/v1/workspaces/{workspace_id}/restore-hold",
    policy: "session",
    access: ACCESS,
    params,
    query,
    handler: async ({ c, tx, scope, query: asked }) => {
      const after = asked.cursor;
      const page = [scope.workspaceId, after?.at ?? null, after?.id ?? null, asked.limit + 1];
      const found = await tx.query<Coming>(COMING, page);
      const makers = await makersOf(tx, scope.workspaceId);
      return pageAnswer(
        c,
        found.rows,
        asked.limit,
        (row) => ({ at: row.due_at.toISOString(), id: row.post_id }),
        (row) => row,
        makers,
      );
    },
  });
}

function registerConfirm(app: App, ipHmac: (address: string) => Buffer): void {
  defineRoute(app, {
    method: "post",
    path: "/api/v1/workspaces/{workspace_id}/restore-hold/confirm",
    policy: "session",
    access: ACCESS,
    params,
    body: z.strictObject({}),
    handler: async ({ c, tx, scope, clientAddress }) => {
      let lifted: boolean | undefined;
      try {
        const found = await tx.query<{ lifted: boolean }>("SELECT app.restore_confirm($1) AS lifted", [
          scope.workspaceId,
        ]);
        lifted = found.rows[0]?.lifted;
      } catch (error) {
        throw definerRefusal(error) ?? error;
      }
      // A workspace that was not held has nothing to say for itself.
      if (lifted)
        await tx.query("SELECT app.audit_insert('restore.confirmed', 'workspace', $1, $2, $3, '{}'::jsonb)", [
          scope.workspaceId,
          c.get("requestId"),
          ipHmac(clientAddress),
        ]);
      return { confirmed: true };
    },
  });
}

function registerWentOut(app: App, ipHmac: (address: string) => Buffer): void {
  defineRoute(app, {
    method: "post",
    path: "/api/v1/workspaces/{workspace_id}/posts/{post_id}/restore-hold/went-out",
    // A person's word that a post is out asks for a fresh password, as every such answer does.
    policy: "step_up",
    access: ACCESS,
    params: z.strictObject({ workspace_id: lowered, post_id: lowered }),
    body: z.strictObject({ variant_id: lowered }),
    handler: async ({ c, tx, scope, params: ids, body, clientAddress }) => {
      try {
        await tx.query("SELECT app.restore_went_out($1, $2, $3)", [
          scope.workspaceId,
          ids.post_id,
          body.variant_id,
        ]);
      } catch (error) {
        throw definerRefusal(error) ?? error;
      }
      await tx.query("SELECT app.audit_insert('post.went_out', 'post', $1, $2, $3, $4::jsonb)", [
        ids.post_id,
        c.get("requestId"),
        ipHmac(clientAddress),
        JSON.stringify({ variant_id: body.variant_id }),
      ]);
      return { post_id: ids.post_id, variant_id: body.variant_id };
    },
  });
}

export function registerRestoreHold(app: App, ipHmac: (address: string) => Buffer): void {
  registerComing(app);
  registerConfirm(app, ipHmac);
  registerWentOut(app, ipHmac);
}
