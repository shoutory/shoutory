import { z } from "zod";
import { type App, defineRoute } from "../define-route.js";
import { SENT_BODY } from "../posts/post-detail.js";

// The two post lists of the workspace home: the targets that go out next, and the last ones that ended. Both read the
// caller's calendar view, so row security decides what is there, and each takes the row's own channel text (the view's
// excerpt is the first channel's).
const ROWS = 5;
const COLUMNS = `v.variant_id, v.post_id, v.channel_id, coalesce(c.nickname, c.display_name) AS channel_name, v.state,
  left(coalesce(${SENT_BODY} ->> 'text', s.text), 140) AS excerpt,
  v.due_tz AS zone, v.hold_reason, v.unscheduled_change`;
const SOURCE = `app.calendar_items_v AS v
  JOIN app.post_variants AS s ON s.workspace_id = v.workspace_id AND s.id = v.variant_id
  JOIN app.posts AS p ON p.workspace_id = s.workspace_id AND p.id = s.post_id
  JOIN app.channels AS c ON c.workspace_id = v.workspace_id AND c.id = v.channel_id`;

const NEXT = `SELECT ${COLUMNS}, v.due_at AS at FROM ${SOURCE}
  WHERE v.workspace_id = $1 AND v.schedule_state = 'scheduled' AND v.due_at > $2
  ORDER BY v.due_at, v.variant_id LIMIT ${ROWS}`;

// A row is placed by when it was published, and by when it was to go out if it never was. Each half is read in the order
// of its own time, then the two are merged. One that never was is past its time, so the future posts are not walked.
const ended = (time: string, half: string) => `(SELECT ${COLUMNS}, ${time} AS at FROM ${SOURCE}
  WHERE v.workspace_id = $1 AND ${half} AND v.state IN ('published', 'failed', 'missed')
  ORDER BY ${time} DESC, v.variant_id DESC LIMIT ${ROWS})`;
const RECENT = `${ended("v.published_at", "v.published_at IS NOT NULL")}
  UNION ALL ${ended("v.due_at", "v.published_at IS NULL AND v.due_at <= $2")}
  ORDER BY at DESC, variant_id DESC LIMIT ${ROWS}`;

const row = z.object({
  post_id: z.string(),
  channel_id: z.string(),
  channel_name: z.string().nullable(),
  state: z.enum(["scheduled", "published", "failed", "missed"]),
  excerpt: z.string(),
  unscheduled_change: z.boolean(),
  at: z.date(),
  zone: z.string().nullable(),
  hold_reason: z.enum(["held_restore", "held_client", "held_media", "held_queue_paused"]).nullable(),
});

export function registerToday(app: App, now: () => number): void {
  defineRoute(app, {
    method: "get",
    path: "/api/v1/workspaces/{workspace_id}/today/posts",
    policy: "session",
    access: { workspace: "workspace_id", permission: "posts.view" },
    params: z.strictObject({ workspace_id: z.uuid().transform((id) => id.toLowerCase()) }),
    query: z.strictObject({ list: z.enum(["next", "recent"]) }),
    handler: async ({ tx, scope, query }) => {
      const found = await tx.query(query.list === "next" ? NEXT : RECENT, [
        scope.workspaceId,
        new Date(now()),
      ]);
      return { items: z.array(row).parse(found.rows) };
    },
  });
}
