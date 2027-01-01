import { CALENDAR_STATES } from "@shoutory/core/calendar";
import { z } from "zod";
import type { HealthProvider } from "../../channels/health.js";
import { type App, defineRoute } from "../../http/define-route.js";
import { VARIANT_TEXT } from "../../posts/page.js";
import { type EventsOptions, registerEvents } from "../events/events.js";
import { type ActionFacts, moveVerdict, providerFactsOf, targetActions } from "../posts/actions.js";
import { idList } from "../posts/posts.js";

// The calendar read: the scheduled targets whose time falls in [from, to), with the filters the screens offer and the
// actions the server allows each one. It reads the caller's view, so another workspace's rows are never there, and a
// filter naming something the caller cannot see matches nothing.
const MAX_RANGE_MS = 62 * 86_400_000;
const MAX_ITEMS = 1000;
const instant = z.iso.datetime({ offset: true }).transform((text) => new Date(text));
const states = z
  .string()
  .transform((text) => text.split(","))
  .pipe(z.array(z.enum(CALENDAR_STATES)).min(1).max(CALENDAR_STATES.length))
  .optional();
const authorKinds = z
  .string()
  .transform((text) => text.split(","))
  .pipe(
    z
      .array(z.enum(["user", "service"]))
      .min(1)
      .max(2),
  )
  .optional();

const calendarQuery = z
  .strictObject({
    from: instant,
    to: instant,
    channels: idList,
    labels: idList,
    campaigns: idList,
    states,
    author_kinds: authorKinds,
  })
  .refine((query) => query.to > query.from && query.to.getTime() - query.from.getTime() <= MAX_RANGE_MS, {
    message: "the range is from before to, and at most 62 days",
  });

// Coverage is asked once for the whole page, which asks the rule once for each kind of post in it.
const ITEMS = `
  WITH page AS MATERIALIZED (
    SELECT v.variant_id, v.post_id, v.channel_id, v.provider_id, v.due_at, v.local_due, v.due_tz, v.state,
      v.hold_reason, v.author_kind, v.author_id, v.labels, v.schedule_state, v.presence, v.published_at,
      -- What this channel sends or has sent; the view's own excerpt is the post's first channel's.
      (SELECT nullif(${VARIANT_TEXT}, '') FROM app.post_variants AS s
        JOIN app.posts AS p ON p.workspace_id = s.workspace_id AND p.id = s.post_id
        WHERE s.workspace_id = v.workspace_id AND s.id = v.variant_id) AS excerpt,
      v.operation_state, v.operation_effect, v.operation_kind, v.operation_reason_code, v.operation_part_index,
      v.locale, v.unscheduled_change,
      (SELECT coalesce(c.nickname, c.display_name) FROM app.channels AS c
        WHERE c.workspace_id = v.workspace_id AND c.id = v.channel_id) AS channel_name,
      coalesce((SELECT array_agg(x.requested_by) FROM app.approval_requests AS x
        WHERE x.workspace_id = v.workspace_id AND x.post_id = v.post_id AND x.state IN ('open', 'changes_requested')),
        '{}') AS requesters
    FROM app.calendar_items_v AS v
    WHERE v.workspace_id = $1 AND v.due_at >= $2 AND v.due_at < $3
      AND ($4::uuid[] IS NULL OR v.channel_id = ANY ($4))
      AND ($5::uuid[] IS NULL OR EXISTS (SELECT 1 FROM app.post_labels AS j
        WHERE j.workspace_id = v.workspace_id AND j.post_id = v.post_id AND j.label_id = ANY ($5)))
      AND ($6::uuid[] IS NULL OR v.campaign_id = ANY ($6))
      AND ($7::text[] IS NULL OR v.state = ANY ($7))
      AND ($8::text[] IS NULL OR v.author_kind = ANY ($8))
    ORDER BY v.due_at, v.variant_id
    LIMIT ${MAX_ITEMS + 1}),
  covers AS MATERIALIZED (
    SELECT c.post_id
    FROM app.approval_covered_posts($1, ARRAY(SELECT DISTINCT page.post_id FROM page)) AS c (post_id))
  SELECT page.variant_id, page.post_id, page.channel_id, page.provider_id, page.due_at, page.local_due, page.due_tz,
    page.state, page.hold_reason, page.author_kind, page.author_id, page.excerpt, page.labels, page.schedule_state,
    page.presence, page.published_at, page.operation_state, page.operation_effect, page.operation_kind,
    page.operation_reason_code, page.operation_part_index, page.locale, page.unscheduled_change,
    page.channel_name, page.requesters, covers.post_id IS NOT NULL AS approval_covers
  FROM page LEFT JOIN covers ON covers.post_id = page.post_id
  ORDER BY page.due_at, page.variant_id`;

interface Row {
  variant_id: string;
  post_id: string;
  channel_id: string;
  provider_id: string;
  due_at: Date;
  local_due: string;
  due_tz: string;
  state: string;
  hold_reason: string | null;
  author_kind: string;
  author_id: string;
  excerpt: string | null;
  labels: unknown;
  schedule_state: string;
  presence: string;
  published_at: Date | null;
  operation_state: string | null;
  operation_effect: string | null;
  operation_kind: string | null;
  operation_reason_code: string | null;
  operation_part_index: number | null;
  locale: string | null;
  unscheduled_change: boolean;
  channel_name: string;
  approval_covers: boolean;
  requesters: string[];
}

// The provider and the author stay out of the answer: a screen works from the actions, not from who the provider is.
function itemOf(
  row: Row,
  providers: Readonly<Record<string, HealthProvider>>,
  scope: { readonly principalId: string; readonly permissions: ActionFacts["permissions"] },
  now: Date,
) {
  const manifest = Object.hasOwn(providers, row.provider_id)
    ? providers[row.provider_id]?.manifest
    : undefined;
  const facts: ActionFacts = {
    scheduleState: row.schedule_state,
    presence: row.presence,
    publishedAt: row.published_at,
    operation:
      row.operation_state === null
        ? null
        : {
            state: row.operation_state,
            effect: row.operation_effect ?? "none",
            kind: row.operation_kind ?? "publish",
            reason_code: row.operation_reason_code,
            part_index: row.operation_part_index ?? 0,
          },
    postAuthorId: row.author_id,
    principalId: scope.principalId,
    permissions: scope.permissions,
    provider: providerFactsOf(manifest),
    requesters: row.requesters,
    onHold: row.hold_reason === "held_client",
    restoreHeld: row.hold_reason === "held_restore",
    // The route takes a session only.
    person: true,
    now,
  };
  const move = moveVerdict(facts);
  return {
    variant_id: row.variant_id,
    post_id: row.post_id,
    channel_id: row.channel_id,
    channel_name: row.channel_name,
    locale: row.locale,
    due_at: row.due_at.toISOString(),
    local_due: row.local_due,
    due_tz: row.due_tz,
    state: row.state,
    hold_reason: row.hold_reason,
    author_kind: row.author_kind,
    excerpt: row.excerpt,
    unscheduled_change: row.unscheduled_change,
    labels: row.labels,
    actions: [...targetActions(facts), ...(move.allowed ? ["move"] : [])],
    move_reason: move.reason,
    approval_covers: row.approval_covers,
  };
}

/** The calendar: the range read, and the live stream of its state changes. */
export function registerCalendar(
  app: App,
  providers: Readonly<Record<string, HealthProvider>>,
  options: EventsOptions,
): void {
  registerEvents(app, options);
  defineRoute(app, {
    method: "get",
    path: "/api/v1/workspaces/{workspace_id}/calendar",
    policy: "session",
    access: { workspace: "workspace_id", permission: "posts.view" },
    params: z.strictObject({ workspace_id: z.uuid().transform((id) => id.toLowerCase()) }),
    query: calendarQuery,
    handler: async ({ tx, scope, query }) => {
      const found = await tx.query<Row>(ITEMS, [
        scope.workspaceId,
        query.from,
        query.to,
        query.channels ?? null,
        query.labels ?? null,
        query.campaigns ?? null,
        query.states ?? null,
        query.author_kinds ?? null,
      ]);
      const now = new Date(options.now?.() ?? Date.now());
      const items = found.rows.slice(0, MAX_ITEMS).map((row) => itemOf(row, providers, scope, now));
      return { items, truncated: found.rows.length > MAX_ITEMS };
    },
  });
}
