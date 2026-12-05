import { z } from "zod";
import { type App, defineRoute } from "../define-route.js";
import { definerRefusal } from "../definer-refusal.js";
import { pageAnswer, pageQuery } from "../input.js";

const workspace = z.uuid().transform((id) => id.toLowerCase());
const params = z.strictObject({ workspace_id: workspace });
const itemParams = z.strictObject({ workspace_id: workspace, notification_id: workspace });
const BASE = "/api/v1/workspaces/{workspace_id}/notifications";

// A person is told about a thing once: a notification of the same kind and subject at a later level (a token that
// nears its end) replaces the earlier ones, so the list and the count show the newest of each. The policy of the table
// keeps the reader to their own rows. The cursor is a notice id resolved to its position among those rows, so another
// reader's id resolves to nothing and the page is empty.
const NEWEST = `
  SELECT DISTINCT ON (n.kind, n.subject_id) n.id, n.kind, n.subject_id, n.level, n.vars, n.created_at, n.read_at
  FROM app.notifications n
  WHERE n.workspace_id = $1
  ORDER BY n.kind, n.subject_id, n.created_at DESC, n.id DESC`;

const PAGE = `
  WITH newest AS (${NEWEST})
  SELECT h.id, h.kind, h.subject_id, h.level, h.vars, h.created_at, h.read_at
  FROM newest h
  LEFT JOIN app.notifications c ON c.workspace_id = $1 AND c.id = $3
  WHERE $3::uuid IS NULL OR (h.created_at <= c.created_at AND (h.created_at < c.created_at OR h.id < c.id))
  ORDER BY h.created_at DESC, h.id DESC
  LIMIT $2`;

const COUNT = `SELECT count(*)::int AS unread FROM (${NEWEST}) AS newest WHERE read_at IS NULL`;

export function registerNotices(app: App): void {
  defineRoute(app, {
    method: "get",
    path: BASE,
    policy: "session",
    access: { workspace: "workspace_id" },
    params,
    query: pageQuery,
    handler: async ({ c, tx, scope, query }) => {
      const found = await tx.query(PAGE, [scope.workspaceId, query.limit, query.cursor ?? null]);
      return pageAnswer(c, found.rows, query.limit, "id");
    },
  });
  defineRoute(app, {
    method: "get",
    path: `${BASE}/count`,
    policy: "session",
    access: { workspace: "workspace_id" },
    params,
    handler: async ({ tx, scope }) => {
      const found = await tx.query<{ unread: number }>(COUNT, [scope.workspaceId]);
      return { unread: found.rows[0]?.unread ?? 0 };
    },
  });
  registerReadState(app);
}

// Marking is the one change a reader makes to a notification, and only the definers make it: each answers how many items
// it changed, 0 for one that is not the caller's, so a refused id says nothing about whether it exists. Every role that
// can see the workspace's posts holds the permission the change asks for.
function registerReadState(app: App): void {
  defineRoute(app, {
    method: "post",
    path: `${BASE}/{notification_id}/read`,
    policy: "session",
    access: { workspace: "workspace_id", permission: "posts.view" },
    params: itemParams,
    handler: async ({ tx, scope, params: ids }) => {
      try {
        const done = await tx.query<{ changed: number }>(
          "SELECT app.notification_mark_read($1, $2) AS changed",
          [scope.workspaceId, ids.notification_id],
        );
        return { changed: done.rows[0]?.changed ?? 0 };
      } catch (error) {
        throw definerRefusal(error) ?? error;
      }
    },
  });
  defineRoute(app, {
    method: "post",
    path: `${BASE}/read`,
    policy: "session",
    access: { workspace: "workspace_id", permission: "posts.view" },
    params,
    handler: async ({ tx, scope }) => {
      try {
        const done = await tx.query<{ changed: number }>(
          "SELECT app.notification_mark_all_read($1) AS changed",
          [scope.workspaceId],
        );
        return { changed: done.rows[0]?.changed ?? 0 };
      } catch (error) {
        throw definerRefusal(error) ?? error;
      }
    },
  });
}
