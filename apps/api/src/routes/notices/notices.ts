import { z } from "zod";
import { Refusal } from "../../errors/refusal.js";
import { type App, defineRoute } from "../../http/define-route.js";
import { pageAnswer, pageQuery } from "../../http/input.js";

const workspace = z.uuid().transform((id) => id.toLowerCase());
const params = z.strictObject({ workspace_id: workspace });
const itemParams = z.strictObject({ workspace_id: workspace, notification_id: workspace });
// What the screen showed: the snapshot its list was read in, and the newest time on it. A row that committed after the
// snapshot has not been seen, so it stays unread; a row from before transaction ids were recorded goes by the time.
// Invalid text representation and a number out of range, the two ways the cast to a snapshot refuses a value.
const INVALID_SNAPSHOT: ReadonlySet<string> = new Set(["22P02", "22003"]);
const SNAPSHOT = /^\d{1,20}:\d{1,20}:(\d{1,20}(,\d{1,20}){0,999})?$/;
const markAll = z.strictObject({ up_to: z.iso.datetime(), snapshot: z.string().regex(SNAPSHOT) });
const BASE = "/api/v1/workspaces/{workspace_id}/notifications";

// A person is told about a thing once: a notification of the same kind and subject at a later level (a token that
// nears its end) replaces the earlier ones, so the list and the count show the newest of each. The policy of the table
// keeps the reader to their own rows. The cursor is a notice id resolved to its position among those rows, so another
// reader's id resolves to nothing and the page is empty. A newest level the member switched off in the app hides the
// thing, so the switch is read after the newest is chosen, never before.
const NEWEST = `
  SELECT * FROM (
    SELECT DISTINCT ON (n.kind, n.subject_id) n.id, n.kind, n.subject_id, n.level, n.vars, n.created_at, n.read_at,
      n.in_app
    FROM app.notifications n
    WHERE n.workspace_id = $1
    ORDER BY n.kind, n.subject_id, n.created_at DESC, n.id DESC) AS chosen
  WHERE chosen.in_app`;

// The snapshot is read in the statement that reads the page, so it is exactly what the page could see.
const PAGE = `
  WITH newest AS (${NEWEST})
  SELECT h.id, h.kind, h.subject_id, h.level, h.vars, h.created_at, h.read_at, pg_current_snapshot()::text AS snapshot
  FROM newest h
  LEFT JOIN app.notifications c ON c.workspace_id = $1 AND c.id = $3
  WHERE $3::uuid IS NULL OR (h.created_at <= c.created_at AND (h.created_at < c.created_at OR h.id < c.id))
  ORDER BY h.created_at DESC, h.id DESC
  LIMIT $2`;

export const COUNT = `SELECT count(*)::int AS unread FROM (${NEWEST}) AS newest WHERE read_at IS NULL`;

export function registerNotices(app: App): void {
  defineRoute(app, {
    method: "get",
    path: BASE,
    policy: "session",
    access: { workspace: "workspace_id" },
    params,
    query: pageQuery,
    handler: async ({ c, tx, scope, query }) => {
      const found = await tx.query<{ snapshot: string }>(PAGE, [
        scope.workspaceId,
        query.limit,
        query.cursor ?? null,
      ]);
      const snapshot = found.rows[0]?.snapshot;
      const rows = found.rows.map(({ snapshot: _seen, ...row }) => row);
      return pageAnswer(c, rows, query.limit, "id", snapshot === undefined ? {} : { snapshot });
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
// it changed, 0 for one that is not the caller's, so a refused id says nothing about whether it exists. The definers
// check that the caller is an active member, so the route asks for no permission: a role with no view of posts still
// has a bell, only without live updates.
function registerReadState(app: App): void {
  defineRoute(app, {
    method: "post",
    path: `${BASE}/{notification_id}/read`,
    policy: "session",
    access: "user",
    params: itemParams,
    handler: async ({ inUserTx, params: ids }) => {
      const done = await inUserTx((tx) =>
        tx.query<{ changed: number }>("SELECT app.notification_mark_read($1, $2) AS changed", [
          ids.workspace_id,
          ids.notification_id,
        ]),
      );
      return { changed: done.rows[0]?.changed ?? 0 };
    },
  });
  defineRoute(app, {
    method: "post",
    path: `${BASE}/read`,
    policy: "session",
    access: "user",
    params,
    body: markAll,
    handler: async ({ inUserTx, params: ids, body }) => {
      const done = await inUserTx((tx) =>
        tx.query<{ changed: number }>(
          "SELECT app.notification_mark_all_read($1, $2, $3::pg_snapshot) AS changed",
          [ids.workspace_id, body.up_to, body.snapshot],
        ),
      ).catch((error: unknown) => {
        // The shape passes the schema but the database refuses numbers it cannot hold: that is the caller's input.
        if (INVALID_SNAPSHOT.has((error as { code?: string }).code ?? "")) {
          throw new Refusal("validation_failed", "the snapshot is not one the database holds");
        }
        throw error;
      });
      return { changed: done.rows[0]?.changed ?? 0 };
    },
  });
}
