import { createHash } from "node:crypto";
import type { TenantTx } from "@shoutory/db/context";
import { z } from "zod";
import { definerRefusal } from "../../errors/definer-refusal.js";
import { Refusal } from "../../errors/refusal.js";
import { type App, defineRoute } from "../../http/define-route.js";
import type { ChannelCheck } from "../channels/channels.js";

// The mention picker's lookup of one connected channel. Cached rows answer it when they hold ten fresh ones for the
// prefix; otherwise the provider is asked, through the egress policy, with the query encoded by the adapter, no
// transaction open while it answers, and a bucket of 60 calls per channel in 5 minutes spent first. A provider that
// cannot look accounts up answers none. A failure is a refusal, never an empty list, and the query is never logged.
const params = z.strictObject({
  workspace_id: z.uuid().transform((id) => id.toLowerCase()),
  channel_id: z.uuid().transform((id) => id.toLowerCase()),
});
const query = z.strictObject({ q: z.string().trim().min(2).max(64) });
const LIMIT = 10;
const MAX_RETRY_SECONDS = 300;
const LOOKUP_TIMEOUT_MS = 5000;

interface Found {
  provider_user_id: string;
  handle: string;
  display_name: string;
}

const likePrefix = (text: string) => `${text.toLowerCase().replaceAll(/[\\%_]/g, "\\$&")}%`;

async function cachedFor(tx: TenantTx, workspaceId: string, channelId: string, q: string): Promise<Found[]> {
  const found = await tx.query<Found>(
    `SELECT provider_user_id, handle, display_name FROM app.mention_cache
      WHERE workspace_id = $1 AND channel_id = $2 AND lower(handle) LIKE $3 ESCAPE '\\'
        AND fetched_at > clock_timestamp() - interval '30 days'
      ORDER BY lower(handle), provider_user_id LIMIT ${LIMIT}`,
    [workspaceId, channelId, likePrefix(q)],
  );
  return found.rows;
}

// Takes one token of the channel's bucket; the key is a digest, so the table holds no channel id.
async function spendToken(tx: TenantTx, workspaceId: string, channelId: string): Promise<void> {
  const key = createHash("sha256").update(`mention_lookup\0${workspaceId}\0${channelId}`).digest("hex");
  const taken = await tx.query<{ allowed: boolean; retry_after_seconds: number }>(
    "SELECT * FROM app.bucket_take($1, 'mention_lookup', 1)",
    [key],
  );
  const row = taken.rows[0];
  if (row?.allowed !== true) {
    throw new Refusal("too_many_requests", "too many lookups on this channel", {
      retryAfterSeconds: Math.max(1, row?.retry_after_seconds ?? 1),
    });
  }
}

type Plan =
  | { readonly kind: "none" }
  | { readonly kind: "cache"; readonly hits: Found[] }
  | { readonly kind: "fetch"; readonly hits: Found[]; readonly providerId: string };

// The cause is the class of the failure only: no query, no token and no answer body.
const failed = (why: string) =>
  new Refusal("service_unavailable", "the provider could not look accounts up", {
    cause: new Error(why),
    details: { reason: "mention_lookup_failed" },
  });

// What the request needs: nothing, the cache, or the provider (with the cached rows to merge the answer into).
async function planOf(
  tx: TenantTx,
  workspaceId: string,
  channelId: string,
  q: string,
  providers: ChannelCheck["providers"],
): Promise<Plan> {
  const channel = await tx.query<{ provider_id: string; connection_state: string }>(
    "SELECT provider_id, connection_state FROM app.channels WHERE workspace_id = $1 AND id = $2",
    [workspaceId, channelId],
  );
  const row = channel.rows[0];
  if (!row) throw new Refusal("not_found", "channel row not visible");
  const provider = Object.hasOwn(providers, row.provider_id) ? providers[row.provider_id] : undefined;
  if (!provider?.adapter.lookupMentions || !provider.manifest.capabilities.includes("mentions_lookup")) {
    return { kind: "none" };
  }
  if (row.connection_state !== "connected") {
    throw new Refusal("conflict", "the channel is not connected", {
      details: { reason: "channel_not_connected" },
    });
  }
  const hits = await cachedFor(tx, workspaceId, channelId, q);
  if (hits.length >= LIMIT) return { kind: "cache", hits };
  await spendToken(tx, workspaceId, channelId);
  return { kind: "fetch", hits, providerId: row.provider_id };
}

export function registerMentions(app: App, { providers, credentials }: ChannelCheck): void {
  defineRoute(app, {
    method: "get",
    path: "/api/v1/workspaces/{workspace_id}/channels/{channel_id}/mentions",
    policy: "session",
    access: { workspace: "workspace_id", permission: "posts.edit", split: true },
    params,
    query,
    handler: async ({ c, scoped, params: path, query: asked }) => {
      const plan = await scoped(true, (tx, scope) =>
        planOf(tx, scope.workspaceId, path.channel_id, asked.q, providers),
      );
      if (plan.kind === "none") return c.json({ data: [] });
      if (plan.kind === "cache") return c.json({ data: plan.hits });
      return c.json({ data: await fetchAndCache(plan, path, asked.q, { providers, credentials }, scoped) });
    },
  });
}

type Scoped = <T>(
  write: boolean,
  run: (tx: TenantTx, scope: { workspaceId: string }) => Promise<T>,
) => Promise<T>;

async function fetchAndCache(
  plan: Extract<Plan, { kind: "fetch" }>,
  path: { workspace_id: string; channel_id: string },
  q: string,
  { providers, credentials }: Pick<ChannelCheck, "providers" | "credentials">,
  scoped: Scoped,
): Promise<Found[]> {
  const provider = providers[plan.providerId];
  const lookup = provider?.adapter.lookupMentions;
  if (!provider || !lookup) throw failed("the provider has no lookup");
  const usable = await credentials.usable(path.workspace_id, path.channel_id);
  if (usable.kind === "revoked") {
    throw new Refusal("conflict", "the channel is not connected", {
      details: { reason: "channel_not_connected" },
    });
  }
  if (usable.kind !== "ok") throw failed(`the credential is ${usable.kind}`);
  // A member is waiting on the picker, so a provider that stalls is cut off well before the usual provider timeout.
  const egress = await credentials.egressFor(path.workspace_id, path.channel_id, provider, LOOKUP_TIMEOUT_MS);
  const answer = await lookup.call(
    provider.adapter,
    { fetch: egress.fetch, now: () => new Date(), resolveTxt: egress.resolveTxt },
    {
      accessToken: usable.accessToken,
      ...(egress.instanceHost === undefined ? {} : { instanceHost: egress.instanceHost }),
      query: q,
      limit: LIMIT,
    },
  );
  if (!answer.ok) {
    if (answer.errorClass === "rate_limited") {
      const wait = Math.ceil((answer.retryAfterMs ?? 1000) / 1000);
      throw new Refusal("too_many_requests", "the provider limits lookups for now", {
        retryAfterSeconds: Math.min(Math.max(wait, 1), MAX_RETRY_SECONDS),
      });
    }
    throw failed(`the provider answered ${answer.errorClass}`);
  }
  const found: Found[] = (answer.mentions ?? []).slice(0, LIMIT).map((one) => ({
    provider_user_id: one.providerUserId,
    handle: one.handle,
    display_name: one.displayName,
  }));
  if (found.length === 0) return plan.hits;
  await scoped(true, async (tx, scope) => {
    await tx
      .query("SELECT app.mention_cache_put($1, $2, $3::jsonb)", [
        scope.workspaceId,
        path.channel_id,
        JSON.stringify(found),
      ])
      .catch((error: unknown) => {
        throw definerRefusal(error) ?? error;
      });
  });
  const seen = new Set(found.map((one) => one.provider_user_id));
  return [...found, ...plan.hits.filter((one) => !seen.has(one.provider_user_id))].slice(0, LIMIT);
}
