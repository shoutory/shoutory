import type { AuthorizedScope } from "@shoutory/core/authz/scope";
import { CONNECTION_STATES, type ConnectionState } from "@shoutory/core/channels/state";
import type { StorageDriver } from "@shoutory/core/storage";
import type { TenantTx } from "@shoutory/db/context";
import { z } from "zod";
import type { CredentialService } from "../../channels/credentials.js";
import type { HealthChecker, HealthProvider } from "../../channels/health.js";
import { servePicture } from "../../channels/picture.js";
import {
  channelManifest,
  type StoredLimits,
  storedLimits,
  storedLimitsOf,
} from "../../channels/stored-limits.js";
import { definerRefusal } from "../../errors/definer-refusal.js";
import { Refusal } from "../../errors/refusal.js";
import { type App, defineRoute } from "../../http/define-route.js";
import { signedPageQuery } from "../../http/input.js";
import { nameOf } from "../../names.js";
import { PageResult } from "../../public/v1/envelope.js";
import { composerLimits } from "../providers/providers.js";
import { DEFAULT_COLUMNS, defaultsOutput, registerChannelDefaults } from "./defaults.js";
import { registerChannelDetail } from "./detail.js";
import { registerDisconnectRoutes } from "./disconnect.js";

const uuid = z.uuid().transform((id) => id.toLowerCase());
const workspaceParams = z.strictObject({ workspace_id: uuid });
const channelParams = z.strictObject({ workspace_id: uuid, channel_id: uuid });
const rename = z.strictObject({ nickname: nameOf(200).nullable() });

// An allowlist of columns: no credential or provider secret is ever a field of the answer.
const ANSWER = `id, provider_id, account_kind, display_name, handle, nickname, avatar, connection_state, state_reason,
  health, health_checked_at, token_expires_at, disconnected_at, reconnect_deadline, capability_epoch,
  ${DEFAULT_COLUMNS}`;

// What the caller may do, said by the server so a screen never derives it. `reconnect` also needs a provider with a
// connect side (start refuses one without), and `check` a connected channel.
const ACTION = z.enum([
  "connect",
  "reconnect",
  "check",
  "confirm",
  "disable",
  "enable",
  "rename",
  "disconnect",
]);
type Action = z.infer<typeof ACTION>;
const connectionState = z.enum(CONNECTION_STATES);
const channelOutput = z.object({
  id: z.string(),
  provider_id: z.string(),
  account_kind: z.string(),
  display_name: z.string(),
  handle: z.string().nullable(),
  nickname: z.string().nullable(),
  avatar: z.string().nullable(),
  connection_state: connectionState,
  state_reason: z.string().nullable(),
  health: z.string().nullable(),
  health_checked_at: z.date().nullable(),
  token_expires_at: z.date().nullable(),
  disconnected_at: z.date().nullable(),
  reconnect_deadline: z.date().nullable(),
  capability_epoch: z.number().int(),
  actions: z.array(ACTION),
  // What its network accepts; absent for a channel whose provider this instance no longer holds.
  capabilities: z.array(z.string()).optional(),
  limits: z
    .object({
      text_length: z.number().optional(),
      text_bytes: z.number().optional(),
      media_max_count: z.number().optional(),
      video_max_count: z.number().optional(),
      media_max_count_with_video: z.number().optional(),
      media_max_count_with_animation: z.number().optional(),
      hashtag_max_count: z.number().optional(),
      caption_length: z.number().optional(),
      alt_length: z.number().optional(),
    })
    .optional(),
});
// A signed-in reader's answer also carries the channel's defaults; a key's answer never does.
const signedInOutput = channelOutput.extend(defaultsOutput);
// What can be done to a channel in each state; `check` also needs a provider the registry holds and `reconnect` one with
// a connect side.
const BY_STATE: Readonly<Record<ConnectionState, readonly Action[]>> = {
  connected: ["check", "disable", "rename", "disconnect"],
  needs_reconnect: ["reconnect", "disable", "rename", "disconnect"],
  revoked_by_provider: ["reconnect", "disable", "rename", "disconnect"],
  disconnected: ["reconnect", "rename"],
  disabled: ["enable", "rename", "disconnect"],
  pending_confirmation: ["confirm", "rename", "disconnect"],
};

interface Viewer {
  readonly canManage: boolean;
  readonly check: ChannelCheck | undefined;
}

const viewerOf = (scope: AuthorizedScope, check: ChannelCheck | undefined): Viewer => ({
  canManage: scope.permissions.has("channels.manage"),
  check,
});

// Own keys only: a provider id read from a row is never looked up on the prototype.
function registered(check: ChannelCheck | undefined, providerId: string): HealthProvider | undefined {
  return check && Object.hasOwn(check.providers, providerId) ? check.providers[providerId] : undefined;
}

const actionRow = z.object({ provider_id: z.string(), connection_state: connectionState });

function actionsOf(row: Record<string, unknown>, viewer: Viewer): Action[] {
  const { provider_id: providerId, connection_state: state } = actionRow.parse(row);
  if (!viewer.canManage) return [];
  const provider = registered(viewer.check, providerId);
  return BY_STATE[state].filter((action) => {
    if (action === "check") return provider !== undefined;
    if (action === "reconnect") return provider?.adapter.connect !== undefined;
    if (action === "disconnect") return viewer.check !== undefined;
    return true;
  });
}

// A channel row as the caller sees it: the columns, what they may do and what its network accepts.
function answerOf(row: Record<string, unknown>, viewer: Viewer, stored: Map<string, StoredLimits>) {
  const provider = registered(viewer.check, String(row.provider_id));
  const network = provider && {
    capabilities: provider.manifest.capabilities,
    limits: composerLimits({ manifest: channelManifest(provider.manifest, stored.get(String(row.id))) }),
  };
  return { ...row, ...network, actions: actionsOf(row, viewer) };
}

const pageActionsOf = ({ canManage, check }: Viewer): Action[] =>
  canManage && Object.values(check?.providers ?? {}).some(({ adapter }) => adapter.connect !== undefined)
    ? [ACTION.enum.connect]
    : [];

export async function read(tx: TenantTx, scope: AuthorizedScope, channelId: string, check?: ChannelCheck) {
  const found = await tx.query(`SELECT ${ANSWER} FROM app.channels WHERE workspace_id = $1 AND id = $2`, [
    scope.workspaceId,
    channelId,
  ]);
  const row = found.rows[0];
  if (!row) throw new Refusal("not_found", "channel row not visible");
  const stored = await storedLimitsOf(tx, scope.workspaceId, [channelId]);
  return answerOf(row, viewerOf(scope, check), stored);
}

type IpHmac = (address: string) => Buffer;

function registerReads(app: App, check?: ChannelCheck): void {
  defineRoute(app, {
    method: "get",
    path: "/api/v1/workspaces/{workspace_id}/channels",
    policy: "either",
    scope: "channels:read",
    publicApi: true,
    page: true,
    output: channelOutput,
    sessionOutput: signedInOutput,
    pageMeta: z.object({ actions: z.array(ACTION) }),
    access: { workspace: "workspace_id", permission: "channels.view" },
    params: workspaceParams,
    query: signedPageQuery,
    handler: async ({ tx, scope, query, position }) => {
      const found = await tx.query(
        `SELECT ${ANSWER} FROM app.channels WHERE workspace_id = $1 AND ($2::uuid IS NULL OR id > $2::uuid)
         ORDER BY id LIMIT $3`,
        [scope.workspaceId, position?.id ?? null, query.limit],
      );
      const viewer = viewerOf(scope, check);
      const ids = found.rows.map((row) => String(row.id));
      const stored = await storedLimitsOf(tx, scope.workspaceId, ids);
      const rows = found.rows.map((row) => answerOf(row, viewer, stored));
      return new PageResult(rows, query.limit, (row) => ({ createdAt: "", id: String(row.id) }), {
        actions: pageActionsOf(viewer),
      });
    },
  });
  defineRoute(app, {
    method: "get",
    path: "/api/v1/workspaces/{workspace_id}/channels/{channel_id}",
    policy: "either",
    scope: "channels:read",
    publicApi: true,
    output: channelOutput,
    sessionOutput: signedInOutput,
    access: { workspace: "workspace_id", permission: "channels.view" },
    params: channelParams,
    handler: ({ tx, scope, params }) => read(tx, scope, params.channel_id, check),
  });
}

function registerRename(app: App, ipHmac: IpHmac, check?: ChannelCheck): void {
  defineRoute(app, {
    method: "patch",
    path: "/api/v1/workspaces/{workspace_id}/channels/{channel_id}",
    policy: "either",
    scope: "channels:manage",
    publicApi: true,
    output: channelOutput,
    sessionOutput: signedInOutput,
    access: { workspace: "workspace_id", permission: "channels.manage" },
    params: channelParams,
    body: rename,
    handler: async ({ c, tx, scope, params, body, clientAddress }) => {
      try {
        await tx.query("SELECT app.channel_rename($1, $2, $3)", [
          scope.workspaceId,
          params.channel_id,
          body.nickname,
        ]);
      } catch (error) {
        throw definerRefusal(error) ?? error;
      }
      await tx.query("SELECT app.audit_insert('channel.renamed', 'channel', $1, $2, $3, '{}'::jsonb)", [
        params.channel_id,
        c.get("requestId"),
        ipHmac(clientAddress),
      ]);
      return read(tx, scope, params.channel_id, check);
    },
  });
}

// The two definers, by fixed text: the path decides which one runs, never a value the client sent.
const MOVES = {
  disable: "SELECT app.channel_disable($1, $2, $3, $4)",
  enable: "SELECT app.channel_enable($1, $2, $3, $4)",
} as const;

function registerMoves(app: App, ipHmac: IpHmac, check?: ChannelCheck): void {
  for (const move of ["disable", "enable"] as const) {
    defineRoute(app, {
      method: "post",
      path: `/api/v1/workspaces/{workspace_id}/channels/{channel_id}/${move}`,
      policy: "session",
      access: { workspace: "workspace_id", permission: "channels.manage" },
      params: channelParams,
      handler: async ({ c, tx, scope, params, clientAddress }) => {
        try {
          await tx.query(MOVES[move], [
            scope.workspaceId,
            params.channel_id,
            c.get("requestId"),
            ipHmac(clientAddress),
          ]);
        } catch (error) {
          throw definerRefusal(error) ?? error;
        }
        return read(tx, scope, params.channel_id, check);
      },
    });
  }
}

function refuseUncheckable(found: { connection_state: string; wait_seconds: number | null }): void {
  if (found.connection_state !== "connected") {
    throw new Refusal("conflict", "the channel is not connected", {
      details: { reason: "channel_not_connected" },
    });
  }
  if (found.wait_seconds !== null) {
    const retryAfterSeconds = Math.max(1, Math.ceil(found.wait_seconds));
    throw new Refusal("too_many_requests", "the channel was checked a moment ago", { retryAfterSeconds });
  }
}

// Short transactions around one provider read, none open while the provider answers.
function registerCheck(app: App, { checker, providers, credentials }: ChannelCheck): void {
  defineRoute(app, {
    method: "post",
    path: "/api/v1/workspaces/{workspace_id}/channels/{channel_id}/check",
    policy: "session",
    access: { workspace: "workspace_id", permission: "channels.manage", split: true },
    params: channelParams,
    handler: async ({ scoped, params }) => {
      // The definer takes the once-a-minute slot under the row lock, so two simultaneous checks never both call out.
      const found = await scoped(true, async (tx, scope) => {
        const answer = await tx
          .query<{ provider_id: string; connection_state: string; wait_seconds: number | null }>(
            "SELECT * FROM app.channel_check_begin($1, $2)",
            [scope.workspaceId, params.channel_id],
          )
          .catch((error: unknown) => {
            throw definerRefusal(error) ?? error;
          });
        const row = answer.rows[0];
        if (!row) throw new Error("channel_check_begin answered no row");
        const stored = await storedLimits(tx, scope.workspaceId, params.channel_id);
        return { ...row, workspaceId: scope.workspaceId, stored };
      });
      refuseUncheckable(found);
      // Own keys only: a provider id read from the row is never looked up on the prototype.
      const provider = Object.hasOwn(providers, found.provider_id) ? providers[found.provider_id] : undefined;
      if (!provider) {
        throw new Refusal("conflict", "no adapter for the provider", {
          details: { reason: "provider_unavailable" },
        });
      }
      const { health, snapshot, refused } = await checker.confirmed(
        found.workspaceId,
        params.channel_id,
        provider,
        found.stored,
      );
      await scoped(true, (tx, scope) =>
        tx.query("SELECT app.channel_health_record($1, $2, $3, $4, $5, $6, $7, $8, $9)", [
          scope.workspaceId,
          params.channel_id,
          health,
          snapshot.manifestDigest,
          snapshot.apiVersion,
          snapshot.sunsetAt,
          JSON.stringify(snapshot.capabilities),
          JSON.stringify(snapshot.limits),
          refused,
        ]),
      );
      return scoped(false, (tx, scope) =>
        read(tx, scope, params.channel_id, { checker, providers, credentials }),
      );
    },
  });
}

export interface ChannelCheck {
  readonly checker: HealthChecker;
  readonly providers: Readonly<Record<string, HealthProvider>>;
  readonly credentials: CredentialService;
}

/**
 * Our copy of the account's picture, for whoever may see the channel: in the list of channels, or on a post that names
 * it.
 */
export function registerChannelPicture(app: App, storage: StorageDriver): void {
  defineRoute(app, {
    method: "get",
    path: "/api/v1/workspaces/{workspace_id}/channels/{channel_id}/picture",
    policy: "session",
    access: { workspace: "workspace_id" },
    params: channelParams,
    handler: async ({ c, tx, scope, params }) => {
      if (!scope.permissions.has("channels.view") && !scope.permissions.has("posts.view")) {
        throw new Refusal("forbidden", "the role shows neither channels nor posts");
      }
      const found = await tx.query<{ picture_key: string | null }>(
        "SELECT picture_key FROM app.channels WHERE workspace_id = $1 AND id = $2",
        [scope.workspaceId, params.channel_id],
      );
      return servePicture(storage, found.rows[0]?.picture_key, c.req.raw);
    },
  });
}

export function registerChannels(app: App, ipHmac: IpHmac, check?: ChannelCheck): void {
  registerReads(app, check);
  registerChannelDetail(app, check);
  registerRename(app, ipHmac, check);
  registerChannelDefaults(app, ipHmac, (tx, scope, channelId) => read(tx, scope, channelId, check));
  registerMoves(app, ipHmac, check);
  registerDisconnectRoutes(app, ipHmac, check);
  if (check) registerCheck(app, check);
}
