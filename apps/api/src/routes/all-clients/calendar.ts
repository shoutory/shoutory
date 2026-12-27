import { z } from "zod";
import { type App, defineRoute } from "../../http/define-route.js";
import { idList } from "../posts/posts.js";
import { ACCESS, organizationParams } from "./paging.js";

// The roll-up calendar: the scheduled targets of every client the caller reaches whose time falls in [from, to), one
// card each with its client. It is read-only: it offers no action, a change is made in the client's own calendar.
const MAX_RANGE_MS = 62 * 86_400_000;
const MAX_ITEMS = 1000;
const instant = z.iso.datetime({ offset: true }).transform((text) => new Date(text));

const query = z
  .strictObject({ from: instant, to: instant, clients: idList })
  .refine((asked) => asked.to > asked.from && asked.to.getTime() - asked.from.getTime() <= MAX_RANGE_MS, {
    message: "the range is from before to, and at most 62 days",
  });

const ITEMS = `
  SELECT v.workspace_id, w.name AS workspace_name, w.colour AS workspace_colour, v.variant_id, v.post_id,
    v.channel_id, v.locale, v.due_at, v.local_due, v.due_tz, v.state, v.hold_reason, v.excerpt,
    v.unscheduled_change
  FROM app.calendar_items_v AS v JOIN app.workspaces AS w ON w.id = v.workspace_id
  WHERE w.archived_at IS NULL AND w.deletion_requested_at IS NULL
    AND v.due_at >= $1 AND v.due_at < $2 AND ($3::uuid[] IS NULL OR v.workspace_id = ANY ($3))
  ORDER BY v.due_at, v.variant_id
  LIMIT ${MAX_ITEMS + 1}`;

interface Row {
  workspace_id: string;
  workspace_name: string;
  workspace_colour: string | null;
  variant_id: string;
  post_id: string;
  channel_id: string;
  locale: string | null;
  due_at: Date;
  local_due: string;
  due_tz: string;
  state: string;
  hold_reason: string | null;
  excerpt: string | null;
  unscheduled_change: boolean;
}

export function registerCalendar(app: App): void {
  defineRoute(app, {
    method: "get",
    path: "/api/v1/organizations/{organization_id}/all-clients/calendar",
    policy: "session",
    access: ACCESS,
    params: organizationParams,
    query,
    handler: async ({ tx, query: asked }) => {
      const found = await tx.query<Row>(ITEMS, [asked.from, asked.to, asked.clients ?? null]);
      const items = found.rows
        .slice(0, MAX_ITEMS)
        .map((row) => ({ ...row, due_at: row.due_at.toISOString() }));
      return { items, truncated: found.rows.length > MAX_ITEMS };
    },
  });
}
