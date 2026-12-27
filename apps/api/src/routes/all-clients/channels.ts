import { z } from "zod";
import type { HealthProvider } from "../../channels/health.js";
import { type App, defineRoute } from "../../http/define-route.js";
import { ACCESS, cursorOf, organizationParams, pageAnswer, pageLimit, permitted } from "./paging.js";

// The channels of the caller's clients that need a person: waiting for a reconnect with the deadline, or connected with
// a token that ends within 7 days and cannot renew itself. A client where the caller may not see channels adds no
// row. Both sets are bounded by the same cap and merged by the time that presses, soonest first.
const CAP = 500;
const key = z.strictObject({ d: z.int().nullable(), id: z.uuid() });
const query = z.strictObject({ limit: pageLimit, cursor: cursorOf(key) });

type Found = {
  workspace_id: string;
  channel_id: string;
  workspace_name: string;
  workspace_colour: string | null;
  display_name: string;
  nickname: string | null;
  provider_id: string;
  connection_state: string;
  state_reason: string | null;
  reconnect_deadline: Date | null;
  token_expires_at: Date | null;
};

const columns = (tokenEnd: string) => `c.workspace_id, c.id AS channel_id, w.name AS workspace_name,
  w.colour AS workspace_colour, c.display_name, c.nickname, c.provider_id, c.connection_state, c.state_reason,
  c.reconnect_deadline, ${tokenEnd} AS token_expires_at`;

const WAITING = `
  SELECT ${columns("NULL::timestamptz")}
  FROM app.channels AS c JOIN app.workspaces AS w ON w.id = c.workspace_id
  WHERE c.workspace_id = ANY ($1::uuid[]) AND c.connection_state IN ('needs_reconnect', 'disconnected', 'revoked_by_provider')
  ORDER BY c.reconnect_deadline NULLS LAST, c.id LIMIT ${CAP + 1}`;

const EXPIRING = `
  SELECT ${columns("k.access_expires_at")}
  FROM app.channels_expiring_unrefreshable() AS k
  JOIN app.channels AS c ON c.workspace_id = k.workspace_id AND c.id = k.channel_id
  JOIN app.workspaces AS w ON w.id = c.workspace_id
  WHERE c.workspace_id = ANY ($1::uuid[])`;

const dueOf = (row: Found): number =>
  (row.reconnect_deadline ?? row.token_expires_at)?.getTime() ?? Number.POSITIVE_INFINITY;

function pressing(rows: readonly Found[], after: z.infer<typeof key> | undefined): Found[] {
  const cut = after === undefined ? undefined : { d: after.d ?? Number.POSITIVE_INFINITY, id: after.id };
  return rows
    .filter((row) => !cut || dueOf(row) > cut.d || (dueOf(row) === cut.d && row.channel_id > cut.id))
    .sort((a, b) => dueOf(a) - dueOf(b) || (a.channel_id < b.channel_id ? -1 : 1));
}

export function registerChannelHealth(app: App, providers: Readonly<Record<string, HealthProvider>>): void {
  defineRoute(app, {
    method: "get",
    path: "/api/v1/organizations/{organization_id}/all-clients/channels",
    policy: "session",
    access: ACCESS,
    params: organizationParams,
    query,
    handler: async ({ c, tx, scope, query: asked }) => {
      const held = new Map(scope.workspaces.map((one) => [one.workspace_id, one.permissions]));
      const visible = [...held].filter(([, codes]) => permitted(codes, "channels.view")).map(([id]) => id);
      const waiting = await tx.query<Found>(WAITING, [visible]);
      const expiring = await tx.query<Found>(EXPIRING, [visible]);
      const truncated = waiting.rows.length > CAP || expiring.rows.length > CAP;
      const merged = pressing([...waiting.rows.slice(0, CAP), ...expiring.rows.slice(0, CAP)], asked.cursor);
      const providerOf = (row: Found) =>
        Object.hasOwn(providers, row.provider_id) ? providers[row.provider_id] : undefined;
      const connect = (row: Found) =>
        permitted(held.get(row.workspace_id) ?? [], "channels.manage") &&
        providerOf(row)?.adapter.connect !== undefined;
      const pasted = (row: Found) => {
        const method = providerOf(row)?.manifest.auth.method;
        return method === "bot_token" || method === "webhook_url" ? method : null;
      };
      return pageAnswer(
        c,
        merged.slice(0, asked.limit + 1),
        asked.limit,
        (row) => ({ d: Number.isFinite(dueOf(row)) ? dueOf(row) : null, id: row.channel_id }),
        (row) => ({
          ...row,
          provider_name: providerOf(row)?.manifest.displayName ?? row.provider_id,
          secret_kind: pasted(row),
          can_reconnect: connect(row),
        }),
        { truncated },
      );
    },
  });
}
