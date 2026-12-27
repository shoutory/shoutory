import { z } from "zod";
import { definerRefusal } from "../../errors/definer-refusal.js";
import { Refusal } from "../../errors/refusal.js";
import { type App, defineRoute } from "../../http/define-route.js";
import { VARIANT_TEXT } from "../../posts/page.js";
import type { ChannelCheck } from "./channels.js";

// What a channel's detail screen adds to the channel row: the last observed capabilities, the latest operations and the
// use of each quota the provider declares. A quota is read through a definer that refuses another workspace's rows, since
// the provider account may be connected in several workspaces. A provider the registry no longer holds has no quotas to
// show, which is said as null, never as zero.
const RECENT = 20;
const params = z.strictObject({
  workspace_id: z.uuid().transform((id) => id.toLowerCase()),
  channel_id: z.uuid().transform((id) => id.toLowerCase()),
});

const SNAPSHOT = `
  SELECT api_version, sunset_at, capabilities, observed_at FROM app.channel_capability_snapshots
  WHERE workspace_id = $1 AND channel_id = $2 ORDER BY epoch DESC LIMIT 1`;

// The text is for who may read posts: seeing channels does not by itself allow that.
const OPERATIONS = `
  SELECT o.id, o.kind, o.state, o.updated_at,
    CASE WHEN $3::boolean THEN (SELECT ${VARIANT_TEXT} FROM app.post_variants AS s
      JOIN app.posts AS p ON p.workspace_id = s.workspace_id AND p.id = s.post_id
      WHERE s.workspace_id = o.workspace_id AND s.id = o.variant_id) END AS excerpt
  FROM app.operations AS o
  WHERE o.workspace_id = $1 AND o.channel_id = $2 ORDER BY o.created_at DESC, o.id DESC LIMIT ${RECENT}`;

export function registerChannelDetail(app: App, check: ChannelCheck | undefined): void {
  defineRoute(app, {
    method: "get",
    path: "/api/v1/workspaces/{workspace_id}/channels/{channel_id}/detail",
    policy: "session",
    access: { workspace: "workspace_id", permission: "channels.view" },
    params,
    handler: async ({ tx, scope, params: ids }) => {
      const channel = await tx.query<{ provider_id: string; link_renewed_at: Date | null }>(
        "SELECT provider_id, link_renewed_at FROM app.channels WHERE workspace_id = $1 AND id = $2",
        [scope.workspaceId, ids.channel_id],
      );
      const providerId = channel.rows[0]?.provider_id;
      if (providerId === undefined) throw new Refusal("not_found", "channel row not visible");
      const snapshot = await tx.query(SNAPSHOT, [scope.workspaceId, ids.channel_id]);
      const reads = scope.permissions.has("posts.view");
      const operations = await tx.query(OPERATIONS, [scope.workspaceId, ids.channel_id, reads]);
      const manifest =
        check && Object.hasOwn(check.providers, providerId)
          ? check.providers[providerId]?.manifest
          : undefined;
      const quotas = manifest
        ? await Promise.all(
            manifest.quotas.map(async (quota) => {
              const used = await tx
                .query<{ used: number }>("SELECT app.channel_quota_used($1, $2, $3, $4) AS used", [
                  scope.workspaceId,
                  ids.channel_id,
                  quota.name,
                  quota.windowSeconds,
                ])
                .catch((error: unknown) => {
                  throw definerRefusal(error) ?? error;
                });
              return {
                name: quota.name,
                capacity: quota.max,
                window_seconds: quota.windowSeconds,
                used: used.rows[0]?.used ?? 0,
              };
            }),
          )
        : null;
      const linkRenewedAt = channel.rows[0]?.link_renewed_at?.toISOString() ?? null;
      return {
        snapshot: snapshot.rows[0] ?? null,
        operations: operations.rows,
        quotas,
        link_renewed_at: linkRenewedAt,
      };
    },
  });
}
