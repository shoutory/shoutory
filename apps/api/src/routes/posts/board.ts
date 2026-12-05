import { BOARD_COLUMNS, COLUMN_STATUSES } from "@shoutory/core/board";
import type { TenantTx } from "@shoutory/db/context";
import { z } from "zod";
import type { HealthProvider } from "../../channels/health.js";
import { type App, defineRoute } from "../define-route.js";
import { pageQuery } from "../input.js";
import { type ActionFacts, heldByOthers, moveVerdict, targetActions } from "./actions.js";
import {
  actionFactsOf,
  type DetailFacts,
  type RawTarget,
  REQUESTERS_COLUMN,
  TARGETS_COLUMN,
} from "./post-detail.js";
import { readPostsPage } from "./posts.js";

// The board read: the posts of one column, newest change first, each with the moves the server has an action for. The
// only move is to draft, through the unschedule action, and only for a post whose every target lists it.
const boardQuery = pageQuery.extend({ column: z.enum(BOARD_COLUMNS) });
// What a post that cannot move says, the worst target first.
const REFUSALS = ["post_unknown_state", "post_in_flight", "post_published"] as const;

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
}

// The targets of the page with the live request that holds each post (open or waiting for changes), and coverage asked
// once for each distinct origin.
const DETAILS = `
  WITH page AS MATERIALIZED (
    SELECT p.id, p.origin, p.author_id, ${TARGETS_COLUMN}, ${REQUESTERS_COLUMN},
      (SELECT x.id FROM app.approval_requests AS x
        WHERE x.workspace_id = p.workspace_id AND x.post_id = p.id AND x.state IN ('open', 'changes_requested')
        ORDER BY x.created_at DESC, x.id DESC LIMIT 1) AS request_id
    FROM app.posts AS p WHERE p.workspace_id = $1 AND p.id = ANY ($2::uuid[]) AND p.deleted_at IS NULL),
  covers AS MATERIALIZED (
    SELECT d.origin, app.approval_covers($1, d.origin) AS covered
    FROM (SELECT DISTINCT page.origin FROM page) AS d)
  SELECT page.id, page.author_id, page.targets, page.requesters, page.request_id, covers.covered AS approval_covers
  FROM page JOIN covers ON covers.origin IS NOT DISTINCT FROM page.origin`;

const requestView = z.object({
  state: z.string(),
  current_step: z.number(),
  steps: z.array(z.unknown()),
  stale: z.boolean(),
  can_withdraw: z.boolean(),
});

// The definer's own refusal for a request that is not there. Row security refuses with the same code, and that, like
// every other error, fails the read.
export const isRefusedRequest = (error: unknown): boolean =>
  error instanceof Object &&
  "code" in error &&
  error.code === "42501" &&
  "message" in error &&
  error.message === "approval: refused";

// A request that went between the two reads leaves the card without approval facts, not the page without cards. The
// savepoint keeps the refusal from ending the transaction; any other failure propagates.
async function approvalOf(tx: TenantTx, workspace: string, request: string, mayEdit: boolean) {
  await tx.query("SAVEPOINT board_request");
  try {
    const { rows } = await tx.query("SELECT app.approval_request_view($1, $2) AS view", [workspace, request]);
    await tx.query("RELEASE SAVEPOINT board_request");
    const view = requestView.parse(rows[0]?.view);
    if (view.state !== "open" && view.state !== "changes_requested") return undefined;
    return {
      request_id: request,
      step: view.current_step,
      step_count: view.steps.length,
      stale: view.stale,
      can_withdraw: view.can_withdraw && mayEdit,
    };
  } catch (error) {
    if (!isRefusedRequest(error)) throw error;
    await tx.query("ROLLBACK TO SAVEPOINT board_request");
    return undefined;
  }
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
      const facts = { scope, providers, authorId: null, requesters: [], now };
      const mayEdit = scope.permissions.has("posts.edit");
      const cards = [];
      for (const row of rows) {
        const detail = details.get(row.id);
        if (!detail) continue;
        const approval = detail.request_id
          ? await approvalOf(tx, scope.workspaceId, detail.request_id, mayEdit)
          : undefined;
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
