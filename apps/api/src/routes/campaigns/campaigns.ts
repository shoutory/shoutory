import { campaignInput, campaignUpdateInput } from "@shoutory/core/content/labels";
import type { TenantTx } from "@shoutory/db/context";
import { z } from "zod";
import { callDefiner } from "../../errors/definer-refusal.js";
import { Refusal } from "../../errors/refusal.js";
import { type App, defineRoute, EDIT } from "../../http/define-route.js";
import { requireIdempotencyKey } from "../../http/idempotency-key.js";
import { boundSearch, foldedMatch, searchText } from "../../http/input.js";
import { audited, type IpHmac, type LabelOptions, VIEW } from "../labels/labels.js";

// Campaigns are archived, never deleted. An archived campaign keeps its posts and their schedule; the list hides it
// unless asked for.
const uuid = z.uuid().transform((id) => id.toLowerCase());
const workspaceParams = z.strictObject({ workspace_id: uuid });
const campaignParams = z.strictObject({ workspace_id: uuid, campaign_id: uuid });
const BASE = "/api/v1/workspaces/{workspace_id}/campaigns";
const noBody = z.strictObject({});
const listQuery = z.strictObject({
  archived: z.enum(["true", "false"]).optional(),
  q: searchText().optional(),
});

// The cap of 100 campaigns bounds the list, so it has no cursor.
const CAMPAIGNS = `SELECT c.id, c.name, c.colour, c.archived_at, c.version,
    (SELECT count(*)::int FROM app.posts AS p
      WHERE p.workspace_id = c.workspace_id AND p.campaign_id = c.id AND p.deleted_at IS NULL) AS post_count
  FROM app.campaigns AS c
  WHERE c.workspace_id = $1 AND ($2::uuid IS NULL OR c.id = $2::uuid) AND ($3::boolean OR c.archived_at IS NULL)
    AND ${foldedMatch("$4", "app.search_fold(c.name)")}
  ORDER BY lower(c.name), c.id LIMIT 100`;
const SAVE = "SELECT * FROM app.campaign_save($1, $2, $3, $4, $5)";

async function readCampaign(tx: TenantTx, workspaceId: string, campaignId: string) {
  const row = (await tx.query(CAMPAIGNS, [workspaceId, campaignId, true, null])).rows[0];
  if (row === undefined) throw new Refusal("not_found", "campaign row not visible");
  return row;
}

function registerWrites(app: App, ipHmac: IpHmac): void {
  defineRoute(app, {
    method: "post",
    path: BASE,
    policy: "session",
    access: EDIT,
    params: workspaceParams,
    body: campaignInput,
    status: 201,
    handler: async ({ c, tx, scope, body, clientAddress }) => {
      requireIdempotencyKey(c);
      const args = [scope.workspaceId, null, body.name, body.colour, null];
      const made = await callDefiner<{ campaign_id: string }>(tx, SAVE, args);
      const id = made.campaign_id;
      await audited(tx, { c, ipHmac, address: clientAddress }, ["campaign", "campaign.created", id]);
      return readCampaign(tx, scope.workspaceId, id);
    },
  });
  defineRoute(app, {
    method: "put",
    path: `${BASE}/{campaign_id}`,
    policy: "session",
    access: EDIT,
    params: campaignParams,
    body: campaignUpdateInput,
    handler: async ({ c, tx, scope, params, body, clientAddress }) => {
      const args = [scope.workspaceId, params.campaign_id, body.name, body.colour, body.version];
      await callDefiner(tx, SAVE, args);
      const id = params.campaign_id;
      await audited(tx, { c, ipHmac, address: clientAddress }, ["campaign", "campaign.updated", id]);
      return readCampaign(tx, scope.workspaceId, id);
    },
  });
}

function registerArchive(app: App, ipHmac: IpHmac): void {
  defineRoute(app, {
    method: "post",
    path: `${BASE}/{campaign_id}/archive`,
    policy: "session",
    access: EDIT,
    params: campaignParams,
    body: noBody,
    handler: async ({ c, tx, scope, params, clientAddress }) => {
      requireIdempotencyKey(c);
      const args = [scope.workspaceId, params.campaign_id];
      await callDefiner(tx, "SELECT app.campaign_archive($1, $2) AS version", args);
      const id = params.campaign_id;
      await audited(tx, { c, ipHmac, address: clientAddress }, ["campaign", "campaign.archived", id]);
      return readCampaign(tx, scope.workspaceId, id);
    },
  });
}

export function registerCampaigns(app: App, options: LabelOptions): void {
  registerWrites(app, options.auth.ipHmac);
  registerArchive(app, options.auth.ipHmac);
  defineRoute(app, {
    method: "get",
    path: BASE,
    policy: "session",
    access: VIEW,
    params: workspaceParams,
    query: listQuery,
    handler: async ({ c, tx, scope, query }) => {
      await boundSearch(tx, query.q);
      const found = await tx.query(CAMPAIGNS, [
        scope.workspaceId,
        null,
        query.archived === "true",
        query.q ?? null,
      ]);
      return c.json({ data: found.rows });
    },
  });
}
