import { postCampaignInput, postLabelsInput } from "@shoutory/core/content/labels";
import { z } from "zod";
import { callDefiner } from "../../errors/definer-refusal.js";
import { type App, defineRoute, EDIT } from "../../http/define-route.js";
import { registerCampaigns } from "../campaigns/campaigns.js";
import { audited, type IpHmac, type LabelOptions, registerLabels } from "./labels.js";

// A post's labels and campaign are attributes of the post outside its draft: setting them never changes a version.
const uuid = z.uuid().transform((id) => id.toLowerCase());
const postParams = z.strictObject({ workspace_id: uuid, post_id: uuid });
const BASE = "/api/v1/workspaces/{workspace_id}/posts/{post_id}";

function registerLabelsOfPost(app: App, ipHmac: IpHmac): void {
  defineRoute(app, {
    method: "put",
    path: `${BASE}/labels`,
    policy: "session",
    access: EDIT,
    params: postParams,
    body: postLabelsInput,
    handler: async ({ c, tx, scope, params, body, clientAddress }) => {
      const args = [scope.workspaceId, params.post_id, body.label_ids];
      await callDefiner(tx, "SELECT app.post_labels_set($1, $2, $3::uuid[])", args);
      await audited(tx, { c, ipHmac, address: clientAddress }, ["post", "post.labels_set", params.post_id]);
      const labels = await tx.query(
        `SELECT l.id, l.name, l.colour FROM app.post_labels AS j
           JOIN app.labels AS l ON l.workspace_id = j.workspace_id AND l.id = j.label_id
          WHERE j.workspace_id = $1 AND j.post_id = $2 ORDER BY lower(l.name), l.id`,
        [scope.workspaceId, params.post_id],
      );
      return { labels: labels.rows };
    },
  });
}

function registerCampaignOfPost(app: App, ipHmac: IpHmac): void {
  defineRoute(app, {
    method: "put",
    path: `${BASE}/campaign`,
    policy: "session",
    access: EDIT,
    params: postParams,
    body: postCampaignInput,
    handler: async ({ c, tx, scope, params, body, clientAddress }) => {
      const args = [scope.workspaceId, params.post_id, body.campaign_id];
      await callDefiner(tx, "SELECT app.post_campaign_set($1, $2, $3)", args);
      await audited(tx, { c, ipHmac, address: clientAddress }, ["post", "post.campaign_set", params.post_id]);
      return { campaign_id: body.campaign_id };
    },
  });
}

export function registerLabelling(app: App, options: LabelOptions): void {
  registerLabels(app, options);
  registerCampaigns(app, options);
  registerLabelsOfPost(app, options.auth.ipHmac);
  registerCampaignOfPost(app, options.auth.ipHmac);
}
