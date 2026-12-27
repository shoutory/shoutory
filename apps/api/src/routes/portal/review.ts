import { isIP } from "node:net";
import { bulkAnswer, bulkInput, decideAnswer } from "@shoutory/core/approval/view-model";
import {
  claimedIdentity,
  holdChannels,
  type PortalViewRow,
  portalDecideInput,
  portalHoldAnswer,
  portalHoldInput,
  portalListItem,
  portalRequestAnswer,
  portalShell,
  variantsOf,
} from "@shoutory/core/portal/view-model";
import type { TenantTx } from "@shoutory/db/context";
import type { AppPool } from "@shoutory/db/pool";
import type { Context } from "hono";
import { z } from "zod";
import type { AuthService } from "../../auth/auth.js";
import type { HealthProvider } from "../../channels/health.js";
import { callDefiner, callDefinerRows } from "../../errors/definer-refusal.js";
import { Refusal } from "../../errors/refusal.js";
import { type App, type AppEnv, defineRoute } from "../../http/define-route.js";
import { pageAnswer } from "../../http/input.js";
import type { Logger } from "../../logging/logger.js";
import { type PortalSession, requirePortal, withPortal } from "../../portal/session.js";
import { approveEach, NOT_PUBLISH } from "../approval/requests.js";
import { factsOf } from "../posts/publish.js";

// What a client sees and does with the requests that wait on them. Every route answers only to a live review session;
// a request the grant does not show is refused as one that does not exist. A decision and an undo spend from one
// bucket of the grant; reads spend nothing.
const requestId = z.uuid().transform((id) => id.toLowerCase());
const requestParams = z.strictObject({ request_id: requestId });
const listQuery = z.strictObject({
  decided: z.enum(["true", "false"]).default("false"),
  // The posts this contact approved that have not gone out, the ones on hold among them.
  unsent: z.enum(["true", "false"]).default("false"),
  cursor: requestId.optional(),
});
const bulkBody = claimedIdentity.extend({ request_ids: bulkInput.shape.request_ids });
const LIST_PAGE = 50;
const HAS_OPEN_COMMENT = "has_open_comment";

const VIEW = "SELECT app.portal_review_view($1, $2) AS view";
const DECIDE = "SELECT * FROM app.portal_decide($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9, $10)";
const HOLD = "SELECT * FROM app.portal_hold($1, $2, $3, $4, $5)";

/** One request as the definer shows it to the grant. */
export async function readView(
  tx: TenantTx,
  session: PortalSession,
  request: string,
): Promise<PortalViewRow> {
  const { view } = await callDefiner<{ view: PortalViewRow }>(tx, VIEW, [session.workspaceId, request]);
  return view;
}

interface Deps {
  readonly auth: AuthService;
  readonly pool: AppPool;
  readonly providers: Readonly<Record<string, HealthProvider>>;
  readonly logger: Logger;
}

interface ListRow extends Record<string, unknown> {
  request_id: string;
  due_at: Date | null;
  preview: string | null;
  decided_at: Date | null;
}

function registerReads(app: App, { pool, providers }: Deps): void {
  defineRoute(app, {
    method: "get",
    path: "/api/portal/shell",
    policy: "portal",
    access: "none",
    handler: async ({ portal }) => {
      const session = await requirePortal(portal, "review");
      return withPortal(pool, session, async (tx) => {
        const { view } = await callDefiner<{ view: unknown }>(tx, "SELECT app.portal_shell($1) AS view", [
          session.workspaceId,
        ]);
        return portalShell.parse(view);
      });
    },
  });
  defineRoute(app, {
    method: "get",
    path: "/api/portal/review",
    policy: "portal",
    access: "none",
    query: listQuery,
    handler: async ({ c, portal, query }) => {
      const session = await requirePortal(portal, "review");
      const rows = await withPortal(pool, session, (tx) =>
        callDefinerRows<ListRow>(tx, "SELECT * FROM app.portal_review_list($1, $2, $3::jsonb, $4)", [
          session.workspaceId,
          query.decided === "true",
          query.cursor === undefined ? null : JSON.stringify({ request_id: query.cursor }),
          query.unsent === "true",
        ]),
      );
      const items = rows.map((row) =>
        portalListItem.parse({
          ...row,
          due_at: row.due_at?.toISOString() ?? null,
          preview: row.preview ?? "",
          decided_at: row.decided_at?.toISOString() ?? null,
        }),
      );
      return pageAnswer(c, items, LIST_PAGE, "request_id");
    },
  });
  defineRoute(app, {
    method: "get",
    path: "/api/portal/review/{request_id}",
    policy: "portal",
    access: "none",
    params: requestParams,
    handler: async ({ portal, params }) => {
      const session = await requirePortal(portal, "review");
      return withPortal(pool, session, async (tx) => {
        const view = await readView(tx, session, params.request_id);
        return portalRequestAnswer(view, variantsOf(view), providers);
      });
    },
  });
}

interface Decision {
  readonly decision: "approve" | "request_changes";
  readonly note: string | null;
  readonly name: string;
  readonly email: string;
}

function decideAs(
  { auth, providers }: Deps,
  tx: TenantTx,
  session: PortalSession,
  c: Context<AppEnv>,
  request: string,
  what: Decision,
) {
  const address = c.get("clientAddress");
  if (isIP(address) === 0)
    throw new Refusal("validation_failed", "the address of the caller is not an IP address");
  return callDefiner(tx, DECIDE, [
    session.workspaceId,
    request,
    what.decision,
    what.note,
    factsOf(providers),
    c.get("requestId"),
    auth.ipHmac(address),
    address,
    what.name,
    what.email,
  ]);
}

function registerDecide(app: App, deps: Deps): void {
  const { auth, pool } = deps;
  defineRoute(app, {
    method: "post",
    path: "/api/portal/review/{request_id}/decide",
    policy: "portal",
    access: "none",
    params: requestParams,
    body: portalDecideInput,
    handler: async ({ c, portal, params, body }) => {
      const session = await requirePortal(portal, "review");
      if (body.decision === "reject") {
        throw new Refusal("unprocessable_content", "a client can approve or ask for changes, not refuse");
      }
      await auth.throttle.spend("portal_decide", session.grantId);
      const { decision, note, name, email } = body;
      return withPortal(pool, session, async (tx) =>
        decideAnswer.parse(
          await decideAs(deps, tx, session, c, params.request_id, {
            decision,
            note: note ?? null,
            name,
            email,
          }),
        ),
      );
    },
  });
}

// A bulk approval is for requests to publish with nothing still open in the comments; the others are decided on
// their own page. The comments are the ones the client sees.
async function refusalOf(tx: TenantTx, session: PortalSession, view: PortalViewRow): Promise<string | null> {
  if (view.kind !== "publish") return NOT_PUBLISH;
  const { open } = await callDefiner<{ open: boolean }>(
    tx,
    "SELECT app.portal_has_open_comment($1, $2, $3) AS open",
    [session.workspaceId, view.post_id, view.version_id],
  );
  return open ? HAS_OPEN_COMMENT : null;
}

// A request outside the grant ends the whole call as not found, so an id is never told apart from an unknown one by
// an item's answer. Each attempted item then takes one token and is its own transaction.
function registerBulk(app: App, deps: Deps): void {
  const { auth, pool, logger } = deps;
  defineRoute(app, {
    method: "post",
    path: "/api/portal/review/bulk-approve",
    policy: "portal",
    access: "none",
    body: bulkBody,
    handler: async ({ c, portal, body }) => {
      const session = await requirePortal(portal, "review");
      const refusals = await withPortal(pool, session, async (tx) => {
        const found = new Map<string, string>();
        for (const id of body.request_ids) {
          const reason = await refusalOf(tx, session, await readView(tx, session, id));
          if (reason !== null) found.set(id, reason);
        }
        return found;
      });
      const attempt = async (request: string) => {
        const refused = refusals.get(request);
        if (refused !== undefined) return refused;
        await auth.throttle.spend("portal_decide", session.grantId);
        return withPortal(pool, session, (tx) =>
          decideAs(deps, tx, session, c, request, {
            decision: "approve",
            note: null,
            name: body.name,
            email: body.email,
          }),
        );
      };
      const onFailure = (error: unknown) =>
        logger.error({ requestId: c.get("requestId"), err: error }, "the bulk approval stopped at an item");
      return bulkAnswer.parse({ results: await approveEach(body.request_ids, attempt, onFailure) });
    },
  });
}

function registerHold(app: App, { auth, pool }: Deps): void {
  defineRoute(app, {
    method: "post",
    path: "/api/portal/review/{request_id}/hold",
    policy: "portal",
    access: "none",
    params: requestParams,
    body: portalHoldInput,
    handler: async ({ c, portal, params, body }) => {
      const session = await requirePortal(portal, "review");
      await auth.throttle.spend("portal_decide", session.grantId);
      const channels = await withPortal(pool, session, async (tx) => {
        const rows = await callDefinerRows<{ variant_id: string; answer: string }>(tx, HOLD, [
          session.workspaceId,
          params.request_id,
          body.note,
          c.get("requestId"),
          auth.ipHmac(c.get("clientAddress")),
        ]);
        return holdChannels(variantsOf(await readView(tx, session, params.request_id)), rows);
      });
      return portalHoldAnswer.parse({ request_id: params.request_id, channels });
    },
  });
}

function registerUndo(app: App, { auth, pool }: Deps): void {
  defineRoute(app, {
    method: "post",
    path: "/api/portal/review/{request_id}/undo",
    policy: "portal",
    access: "none",
    params: requestParams,
    handler: async ({ c, portal, params }) => {
      const session = await requirePortal(portal, "review");
      await auth.throttle.spend("portal_decide", session.grantId);
      const { state } = await withPortal(pool, session, (tx) =>
        callDefiner<{ state: string }>(tx, "SELECT app.portal_undo($1, $2, $3, $4) AS state", [
          session.workspaceId,
          params.request_id,
          c.get("requestId"),
          auth.ipHmac(c.get("clientAddress")),
        ]),
      );
      return { request_id: params.request_id, state };
    },
  });
}

export function registerPortalReview(
  app: App,
  auth: AuthService,
  pool: AppPool,
  providers: Readonly<Record<string, HealthProvider>>,
  logger: Logger,
): void {
  const deps = { auth, pool, providers, logger };
  registerReads(app, deps);
  registerDecide(app, deps);
  registerBulk(app, deps);
  registerHold(app, deps);
  registerUndo(app, deps);
}
