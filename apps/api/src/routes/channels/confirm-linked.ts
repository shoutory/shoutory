import { z } from "zod";
import type { ConnectService } from "../../channels/connect.js";
import { definerRefusal } from "../../errors/definer-refusal.js";
import { type App, defineRoute } from "../../http/define-route.js";
import { type ChannelCheck, read } from "./channels.js";

const channelParams = z.strictObject({
  workspace_id: z.uuid().transform((id) => id.toLowerCase()),
  channel_id: z.uuid().transform((id) => id.toLowerCase()),
});

/**
 * A member lets a channel a client connected go live. The look at the channel's health follows the confirm and never
 * undoes it: a failed look is logged and the next check records the health.
 */
export function registerConfirmLinked(
  app: App,
  ipHmac: (address: string) => Buffer,
  connect: ConnectService,
  check: ChannelCheck,
): void {
  defineRoute(app, {
    method: "post",
    path: "/api/v1/workspaces/{workspace_id}/channels/{channel_id}/confirm",
    policy: "session",
    access: { workspace: "workspace_id", permission: "channels.manage", split: true },
    params: channelParams,
    handler: async ({ c, scoped, params, clientAddress }) => {
      const found = await scoped(true, async (tx, scope) => {
        try {
          await tx.query("SELECT app.confirm_linked_channel($1, $2, $3, $4)", [
            scope.workspaceId,
            params.channel_id,
            c.get("requestId"),
            ipHmac(clientAddress),
          ]);
        } catch (error) {
          throw definerRefusal(error) ?? error;
        }
        const row = await tx.query<{ provider_id: string }>(
          "SELECT provider_id FROM app.channels WHERE workspace_id = $1 AND id = $2",
          [scope.workspaceId, params.channel_id],
        );
        return { workspaceId: scope.workspaceId, providerId: row.rows[0]?.provider_id };
      });
      const { providers } = check;
      const provider =
        found.providerId !== undefined && Object.hasOwn(providers, found.providerId)
          ? providers[found.providerId]
          : undefined;
      if (provider !== undefined) {
        await connect.recordHealthOnce(
          { principalKind: "user", principalId: c.get("session").userId },
          found.workspaceId,
          params.channel_id,
          provider,
        );
      }
      return scoped(false, (tx, scope) => read(tx, scope, params.channel_id, check));
    },
  });
}
