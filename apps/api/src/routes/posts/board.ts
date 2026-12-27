import { BOARD_COLUMNS, COLUMN_STATUSES } from "@shoutory/core/board";
import { z } from "zod";
import type { HealthProvider } from "../../channels/health.js";
import { type App, defineRoute } from "../../http/define-route.js";
import { pageQuery } from "../../http/input.js";
import { readPostsPage } from "../../posts/page.js";
import { type ActionFacts, heldByOthers, moveVerdict, targetActions } from "./actions.js";
import {
  actionFactsOf,
  type DetailFacts,
  type RawTarget,
  REQUESTERS_COLUMN,
  TARGETS_COLUMN,
} from "./post-detail.js";

// The board read: the posts of one column, newest change first, each with the moves the server has an action for. The
// only move is to draft, through the unschedule action, and only for a post whose every target lists it.
const boardQuery = pageQuery.extend({ column: z.enum(BOARD_COLUMNS) });
// What a post that cannot move says, the worst target first.
const REFUSALS = [
  "held_by_restore",
  "held_by_client",
  "post_unknown_state",
  "post_in_flight",
  "post_published",
] as const;

interface ListRow {
  id: string;
  status: string;
  author_kind: string;
  updated_at: string;
  excerpt: string | null;
  labels: unknown;
  published_count: number;
  target_count: number;
}

interface DetailRow {
  id: string;
  author_id: string | null;
  targets: RawTarget[];
  requesters: string[];
  request_id: string | null;
  approval_covers: boolean;
  request_view: unknown;
}

// The targets of the page with the live request that holds each post (open or waiting for changes), and coverage asked
// once for the whole page.
const DETAILS = `
  WITH page AS MATERIALIZED (
    SELECT p.id, p.author_id, ${TARGETS_COLUMN}, ${REQUESTERS_COLUMN},
      (SELECT x.id FROM app.approval_requests AS x
        WHERE x.workspace_id = p.workspace_id AND x.post_id = p.id AND x.state IN ('open', 'changes_requested')
        ORDER BY x.created_at DESC, x.id DESC LIMIT 1) AS request_id
    FROM app.posts AS p WHERE p.workspace_id = $1 AND p.id = ANY ($2::uuid[]) AND p.deleted_at IS NULL),
  covers AS MATERIALIZED (
    SELECT c.id FROM app.approval_covered_posts($1, ARRAY(SELECT page.id FROM page)) AS c (id))
  SELECT page.id, page.author_id, page.targets, page.requesters, page.request_id,
    covers.id IS NOT NULL AS approval_covers, held.view AS request_view
  FROM page LEFT JOIN covers ON covers.id = page.id
  LEFT JOIN LATERAL (SELECT app.approval_request_view($1, page.request_id) AS view
    WHERE page.request_id IS NOT NULL) AS held ON true`;

const requestView = z.object({
  kind: z.enum(["publish", "edit", "delete", "budget"]),
  state: z.string(),
  current_step: z.number(),
  steps: z.array(z.unknown()),
  stale: z.boolean(),
  can_withdraw: z.boolean(),
});

// A request that is no longer open leaves the card without approval facts.
function approvalOf(detail: DetailRow, mayEdit: boolean) {
  if (detail.request_id === null) return undefined;
  const view = requestView.parse(detail.request_view);
  if (view.state !== "open" && view.state !== "changes_requested") return undefined;
  return {
    request_id: detail.request_id,
    kind: view.kind,
    step: view.current_step,
    step_count: view.steps.length,
    stale: view.stale,
    can_withdraw: view.can_withdraw && mayEdit,
  };
}

function movesOf(allowed: readonly boolean[], reasons: readonly (string | null)[], variants: string[]) {
  const movable = allowed.filter(Boolean).length;
  if (movable > 0 && movable === allowed.length) {
    return { moves: [{ column: "draft", variant_ids: variants }], move_reason: null };
  }
  const reason = movable > 0 ? "post_in_flight" : (REFUSALS.find((one) => reasons.includes(one)) ?? null);
  return { moves: [], move_reason: reason };
}

function targetOf(raw: RawTarget, facts: ActionFacts, actions: string[]) {
  return {
    variant_id: raw.variant_id,
    channel_id: raw.channel_id,
    locale: raw.locale,
    schedule_state: raw.schedule_state,
    due_at: raw.due_at,
    due_tz: raw.due_tz,
    local_due: raw.local_due,
    published_at: raw.published_at,
    hold_reason: raw.hold_reason,
    operation_state: facts.operation?.state ?? null,
    actions,
  };
}

function cardOf(row: ListRow, detail: DetailRow, facts: DetailFacts) {
  const judged = detail.targets.map((raw) => {
    const actionFacts = actionFactsOf(raw, {
      ...facts,
      authorId: detail.author_id,
      requesters: detail.requesters,
    });
    const actions = targetActions(actionFacts);
    return { raw, actionFacts, actions, reason: moveVerdict(actionFacts).reason };
  });
  const asked = judged.some((one) => heldByOthers(one.actionFacts));
  const { moves, move_reason: why } = movesOf(
    judged.map((one) => one.actions.includes("unschedule")),
    judged.map((one) => one.reason),
    detail.targets.map((raw) => raw.variant_id),
  );
  const move_reason = why === null && moves.length === 0 && asked ? "not_requester" : why;
  return {
    id: row.id,
    status: row.status,
    author_kind: row.author_kind,
    updated_at: row.updated_at,
    excerpt: row.excerpt,
    labels: row.labels,
    published_count: row.published_count,
    target_count: row.target_count,
    targets: judged.map((one) => targetOf(one.raw, one.actionFacts, one.actions)),
    approval_covers: detail.approval_covers,
    moves,
    move_reason,
  };
}

/** The board: one column a call, a page of cards with their moves and, in review, the approval facts. */
export function registerBoard(
  app: App,
  providers: Readonly<Record<string, HealthProvider>>,
  options: { readonly now?: (() => number) | undefined },
): void {
  defineRoute(app, {
    method: "get",
    path: "/api/v1/workspaces/{workspace_id}/board",
    policy: "session",
    access: { workspace: "workspace_id", permission: "posts.view" },
    params: z.strictObject({ workspace_id: z.uuid().transform((id) => id.toLowerCase()) }),
    query: boardQuery,
    handler: async ({ c, tx, scope, query }) => {
      const rows = (await readPostsPage(tx, scope.workspaceId, {
        limit: query.limit,
        cursor: query.cursor,
        statuses: COLUMN_STATUSES[query.column],
      })) as unknown as ListRow[];
      const found = await tx.query<DetailRow>(DETAILS, [
        scope.workspaceId,
        rows.map((row) => row.id),
        false,
        false,
      ]);
      const details = new Map(found.rows.map((row) => [row.id, row]));
      const now = new Date(options.now?.() ?? Date.now());
      const facts = { scope, providers, authorId: null, requesters: [], person: true, now };
      const mayEdit = scope.permissions.has("posts.edit");
      const cards = [];
      for (const row of rows) {
        const detail = details.get(row.id);
        if (!detail) continue;
        const approval = approvalOf(detail, mayEdit);
        cards.push({ ...cardOf(row, detail, facts), ...(approval ? { approval } : {}) });
      }
      const policy = await tx.query<{ covered: boolean }>(
        "SELECT EXISTS (SELECT 1 FROM app.approval_policies WHERE workspace_id = $1 AND active) AS covered",
        [scope.workspaceId],
      );
      // The cursor comes from the rows the list read, so a post that went between the two reads never ends the paging.
      const next = rows.length === query.limit ? (rows[rows.length - 1]?.id ?? null) : null;
      return c.json(
        { data: cards, meta: { approval_policy: policy.rows[0]?.covered === true, next_cursor: next } },
        200,
      );
    },
  });
}
