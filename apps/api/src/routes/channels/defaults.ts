import type { AuthorizedScope } from "@shoutory/core/authz/scope";
import type { TenantTx } from "@shoutory/db/context";
import { z } from "zod";
import { callDefiner } from "../../errors/definer-refusal.js";
import { type App, defineRoute } from "../../http/define-route.js";

// A channel's default signature and UTM preset: the columns, what a signed-in reader gets with them, and the one write.

/** Columns of a channel row, read with `FROM app.channels`. */
export const DEFAULT_COLUMNS = `default_signature_id, default_utm_preset_id,
  (SELECT s.body FROM app.snippets AS s
    WHERE s.workspace_id = channels.workspace_id AND s.id = channels.default_signature_id) AS default_signature,
  (SELECT jsonb_build_object('source', u.source, 'medium', u.medium, 'campaign', u.campaign, 'content', u.content,
      'term', u.term) FROM app.utm_presets AS u
    WHERE u.workspace_id = channels.workspace_id AND u.id = channels.default_utm_preset_id) AS default_utm`;

export const defaultsOutput = {
  default_signature_id: z.string().nullable(),
  default_utm_preset_id: z.string().nullable(),
  default_signature: z.string().nullable(),
  default_utm: z
    .object({
      source: z.string(),
      medium: z.string(),
      campaign: z.string(),
      content: z.string().nullable(),
      term: z.string().nullable(),
    })
    .nullable(),
};

const uuid = z.uuid().transform((id) => id.toLowerCase());
const channelParams = z.strictObject({ workspace_id: uuid, channel_id: uuid });
const defaultsBody = z.strictObject({ signature_id: uuid.nullable(), utm_preset_id: uuid.nullable() });

type IpHmac = (address: string) => Buffer;
type ReadChannel = (tx: TenantTx, scope: AuthorizedScope, channelId: string) => Promise<unknown>;

export function registerChannelDefaults(app: App, ipHmac: IpHmac, read: ReadChannel): void {
  defineRoute(app, {
    method: "put",
    path: "/api/v1/workspaces/{workspace_id}/channels/{channel_id}/defaults",
    policy: "session",
    access: { workspace: "workspace_id", permission: "channels.manage" },
    params: channelParams,
    body: defaultsBody,
    handler: async ({ c, tx, scope, params, body, clientAddress }) => {
      await callDefiner(tx, "SELECT app.channel_defaults_set($1, $2, $3, $4)", [
        scope.workspaceId,
        params.channel_id,
        body.signature_id,
        body.utm_preset_id,
      ]);
      await tx.query("SELECT app.audit_insert($1, 'channel', $2, $3, $4, $5::jsonb)", [
        "channel.defaults_set",
        params.channel_id,
        c.get("requestId"),
        ipHmac(clientAddress),
        JSON.stringify(body),
      ]);
      return read(tx, scope, params.channel_id);
    },
  });
}
