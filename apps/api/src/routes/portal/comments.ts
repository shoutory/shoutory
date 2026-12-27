import type { VariantView } from "@shoutory/core/approval/view-model";
import type { Anchor } from "@shoutory/core/comments";
import { anchorForRange, portalAnchor, portalCommentOf, variantsOf } from "@shoutory/core/portal/view-model";
import type { TenantTx } from "@shoutory/db/context";
import type { AppPool } from "@shoutory/db/pool";
import { z } from "zod";
import type { AuthService } from "../../auth/auth.js";
import { callDefiner, callDefinerRows } from "../../errors/definer-refusal.js";
import { Refusal } from "../../errors/refusal.js";
import { type App, defineRoute } from "../../http/define-route.js";
import { pageAnswer, pageQuery } from "../../http/input.js";
import { type PortalSession, requirePortal, withPortal } from "../../portal/session.js";
import { readView } from "./review.js";

// The comments of a client on a request. The page names a variant by its number, the server turns it into the
// channel and locale it stores, and no id of a channel, variant or author leaves.
const params = z.strictObject({ request_id: z.uuid().transform((id) => id.toLowerCase()) });
const commentBody = z.strictObject({
  body: z.string().trim().min(1).max(2000),
  anchor: portalAnchor.optional(),
});

/** Asked when a client has used up their comments; it answers whether to let one more through. */
export type CommentChallenge = (who: { grantId: string; clientAddress: string }) => Promise<boolean>;
const refuse: CommentChallenge = async () => false;

interface CommentRow extends Record<string, unknown> {
  id: string;
  body: string;
  anchor: Anchor | null;
  resolved: boolean;
  created_at: Date;
  mine: boolean;
  from_team: boolean;
  edited: boolean;
}

const PAGE = 50;
const listQuery = z.strictObject({
  cursor: pageQuery.shape.cursor,
  limit: z
    .string()
    .regex(/^\d{1,2}$/)
    .transform(Number)
    .pipe(z.number().int().min(1).max(PAGE))
    .default(PAGE),
});

async function commentsOf(
  tx: TenantTx,
  session: PortalSession,
  view: { post_id: string; version_id: string },
  views: readonly VariantView[],
  page: { after: string | null; limit: number },
) {
  const rows = await callDefinerRows<CommentRow>(
    tx,
    "SELECT * FROM app.portal_comments($1, $2, $3, $4::uuid, $5::int)",
    [session.workspaceId, view.post_id, view.version_id, page.after, page.limit],
  );
  return rows.map((row) => portalCommentOf(row, views));
}

// A version holds at most 200 comments, so the comment just written is found within four pages.
async function commentMade(
  tx: TenantTx,
  session: PortalSession,
  view: { post_id: string; version_id: string },
  views: readonly VariantView[],
  made: string,
) {
  let after: string | null = null;
  for (let page = 0; page < 4; page += 1) {
    const rows = await commentsOf(tx, session, view, views, { after, limit: PAGE });
    const own = rows.find((comment) => comment.id === made);
    if (own !== undefined) return own;
    after = rows.at(-1)?.id ?? null;
    if (after === null) break;
  }
  throw new Error("the comment just written is not in the list");
}

export function registerPortalComments(
  app: App,
  auth: AuthService,
  pool: AppPool,
  challenge: CommentChallenge = refuse,
): void {
  defineRoute(app, {
    method: "get",
    path: "/api/portal/review/{request_id}/comments",
    policy: "portal",
    access: "none",
    params,
    query: listQuery,
    handler: async ({ c, portal, params: ids, query }) => {
      const session = await requirePortal(portal, "review");
      const rows = await withPortal(pool, session, async (tx) => {
        const view = await readView(tx, session, ids.request_id);
        return commentsOf(tx, session, view, variantsOf(view), {
          after: query.cursor ?? null,
          limit: query.limit,
        });
      });
      return pageAnswer(c, rows, query.limit);
    },
  });
  defineRoute(app, {
    method: "post",
    path: "/api/portal/review/{request_id}/comments",
    policy: "portal",
    access: "none",
    params,
    body: commentBody,
    handler: async ({ c, portal, params: ids, body }) => {
      const session = await requirePortal(portal, "review");
      const who = { grantId: session.grantId, clientAddress: c.get("clientAddress") };
      await spendComment(auth, challenge, who);
      return withPortal(pool, session, async (tx) => {
        const view = await readView(tx, session, ids.request_id);
        const views = variantsOf(view);
        const anchor = body.anchor === undefined ? null : anchorForRange(views, body.anchor);
        if (body.anchor !== undefined && anchor === null) {
          throw new Refusal("validation_failed", "the anchor does not match the text of the request");
        }
        const { made } = await callDefiner<{ made: string }>(
          tx,
          "SELECT app.portal_comment($1, $2, $3, $4::jsonb, $5, $6, $7) AS made",
          [
            session.workspaceId,
            view.post_id,
            view.version_id,
            anchor === null ? null : JSON.stringify(anchor),
            body.body,
            c.get("requestId"),
            auth.ipHmac(who.clientAddress),
          ],
        );
        return commentMade(tx, session, view, views, made);
      });
    },
  });
}

// One token of the grant and one of the address; past either, the challenge may let this one through.
export async function spendComment(
  auth: AuthService,
  challenge: CommentChallenge,
  who: { grantId: string; clientAddress: string },
  scope: "portal_comment" | "share_comment" = "portal_comment",
): Promise<void> {
  try {
    await auth.throttle.spend(scope, who.grantId);
    await auth.throttle.spendIp(scope, who.clientAddress);
  } catch (error) {
    if (error instanceof Refusal && error.code === "too_many_requests" && (await challenge(who))) return;
    throw error;
  }
}
