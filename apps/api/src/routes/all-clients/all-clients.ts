import { z } from "zod";
import type { HealthProvider } from "../../channels/health.js";
import { type App, defineRoute } from "../../http/define-route.js";
import { boundSearch, foldedMatch, searchText } from "../../http/input.js";
import { registerApprovals } from "./approvals.js";
import { registerCalendar } from "./calendar.js";
import { registerChannelHealth } from "./channels.js";
import { ACCESS, cursorOf, organizationParams, pageAnswer, pageLimit, permitted } from "./paging.js";

// One row for each client the caller reaches. Every figure is computed from the rows the caller reads, so an
// unreachable client adds to no count; a figure that cannot be computed (no scheduled post, no health check yet) is
// null, never zero. The channel cells are null for a client where the caller's role may not view channels.
const SEARCH_MAX = 100;
const key = z.strictObject({ u: z.int().min(0), n: z.string().max(300), id: z.uuid() });
const query = z.strictObject({
  q: searchText(SEARCH_MAX).optional(),
  limit: pageLimit,
  cursor: cursorOf(key),
});

const rowSchema = z.strictObject({
  workspace_id: z.uuid(),
  name: z.string(),
  colour: z.string().nullable(),
  needs_check: z.number().int(),
  failed: z.number().int(),
  reconnect: z.number().int().nullable(),
  approvals_waiting: z.number().int(),
  next_post_at: z.date().nullable(),
  last_result_at: z.date().nullable(),
  channel_health: z.enum(["ok", "degraded", "failing"]).nullable(),
  urgency: z.number().int(),
});

// Needs your check is the posts the rollup marks as needing attention or partly published; failed is failed or
// missed. The approval count asks the one function that decides whether the caller may decide a request.
const CLIENTS = `
  WITH scope AS (
    SELECT w.id, w.name, w.colour FROM app.workspaces AS w
    WHERE w.archived_at IS NULL AND w.deletion_requested_at IS NULL AND ${foldedMatch("$1", "app.search_fold(w.name)")}
  ), flagged AS (
    SELECT p.workspace_id, p.id, p.status FROM app.posts AS p
    WHERE p.workspace_id IN (SELECT id FROM scope) AND p.deleted_at IS NULL
      AND p.status IN ('needs_attention', 'partially_published', 'failed', 'missed')
    UNION
    -- A post held after a restore waits for a person whatever its status says.
    SELECT p.workspace_id, p.id, p.status FROM app.post_variants AS h
      JOIN app.posts AS p ON p.workspace_id = h.workspace_id AND p.id = h.post_id AND p.deleted_at IS NULL
    WHERE h.workspace_id IN (SELECT id FROM scope) AND h.restore_held_at IS NOT NULL
  ), post_counts AS (
    SELECT f.workspace_id,
      count(*) FILTER (WHERE f.status NOT IN ('failed', 'missed'))::integer AS needs_check,
      count(*) FILTER (WHERE f.status IN ('failed', 'missed'))::integer AS failed
    FROM flagged AS f
    GROUP BY f.workspace_id
  ), channel_counts AS (
    SELECT c.workspace_id,
      count(*) FILTER (WHERE c.connection_state IN ('needs_reconnect', 'disconnected', 'revoked_by_provider'))::integer
        AS reconnect,
      CASE WHEN bool_or(c.connection_state = 'connected' AND c.health = 'failing') THEN 'failing'
        WHEN bool_or(c.connection_state = 'connected' AND c.health = 'degraded') THEN 'degraded'
        WHEN bool_or(c.connection_state = 'connected' AND c.health = 'ok') THEN 'ok' END AS channel_health
    FROM app.channels AS c WHERE c.workspace_id IN (SELECT id FROM scope) AND c.workspace_id = ANY ($7::uuid[])
    GROUP BY c.workspace_id
  ), next_posts AS (
    SELECT v.workspace_id, min(v.due_at) AS next_post_at FROM app.post_variants AS v
    WHERE v.workspace_id IN (SELECT id FROM scope) AND v.schedule_state = 'scheduled' AND v.due_at >= clock_timestamp()
    GROUP BY v.workspace_id
  ), last_results AS (
    SELECT v.workspace_id, max(v.published_at) AS last_result_at FROM app.post_variants AS v
    WHERE v.workspace_id IN (SELECT id FROM scope) AND v.published_at IS NOT NULL GROUP BY v.workspace_id
  ), clients AS (
    SELECT s.id AS workspace_id, s.name, s.colour, coalesce(pc.needs_check, 0) AS needs_check,
      coalesce(pc.failed, 0) AS failed,
      CASE WHEN s.id = ANY ($7::uuid[]) THEN coalesce(cc.reconnect, 0) END AS reconnect,
      np.next_post_at, lr.last_result_at, cc.channel_health,
      coalesce(pc.needs_check, 0) + coalesce(pc.failed, 0) + coalesce(cc.reconnect, 0) AS urgency
    FROM scope AS s
    LEFT JOIN post_counts AS pc ON pc.workspace_id = s.id
    LEFT JOIN channel_counts AS cc ON cc.workspace_id = s.id
    LEFT JOIN next_posts AS np ON np.workspace_id = s.id
    LEFT JOIN last_results AS lr ON lr.workspace_id = s.id
  ), page AS (
    SELECT *, row_number() OVER (ORDER BY urgency DESC, name, workspace_id) AS seq FROM (
      SELECT * FROM clients
      WHERE $2::integer IS NULL OR (-urgency, name, workspace_id) > (-$2::integer, $3::text, $4::uuid)
      ORDER BY urgency DESC, name, workspace_id
      LIMIT $5
    ) AS found
  )
  SELECT page.*, CASE WHEN page.seq <= $6::integer
      THEN app.approval_decidable_count(page.workspace_id) ELSE 0 END AS approvals_waiting
  FROM page ORDER BY page.seq`;

function registerClients(app: App): void {
  defineRoute(app, {
    method: "get",
    path: "/api/v1/organizations/{organization_id}/all-clients",
    policy: "session",
    access: ACCESS,
    params: organizationParams,
    query,
    handler: async ({ c, tx, scope, query: asked }) => {
      await boundSearch(tx, asked.q);
      const after = asked.cursor;
      const channelsVisible = scope.workspaces
        .filter((one) => permitted(one.permissions, "channels.view"))
        .map((one) => one.workspace_id);
      const found = await tx.query(CLIENTS, [
        asked.q ?? null,
        after?.u ?? null,
        after?.n ?? null,
        after?.id ?? null,
        asked.limit + 1,
        asked.limit,
        channelsVisible,
      ]);
      const rows = found.rows.map(({ seq: _seq, ...row }) => rowSchema.parse(row));
      return pageAnswer(c, rows, asked.limit, (row) => ({
        u: row.urgency,
        n: row.name,
        id: row.workspace_id,
      }));
    },
  });
}

/** The all-clients reads of an organization: the clients table, the approvals queue, channel health and calendar. */
export function registerAllClients(app: App, providers: Readonly<Record<string, HealthProvider>>): void {
  registerClients(app);
  registerApprovals(app);
  registerChannelHealth(app, providers);
  registerCalendar(app);
}
