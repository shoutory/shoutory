import type { AuditAction } from "@shoutory/core/audit/actions";
import type { TenantTx } from "@shoutory/db/context";
import type { Context } from "hono";
import { z } from "zod";
import { callDefiner } from "../../errors/definer-refusal.js";
import { Refusal } from "../../errors/refusal.js";
import { type FeedFailure, type FeedFetch, readFeed } from "../../feeds/read.js";
import { type App, type AppEnv, defineRoute, type Scoped } from "../../http/define-route.js";
import { requireIdempotencyKey } from "../../http/idempotency-key.js";
import { inFlightLimit } from "../in-flight.js";

// A feed's new items become draft posts. Reads need posts.view and every write posts.edit; the definers write and check the
// caller again. A save reads the feed before any transaction (no external call inside one) and keeps no item: the first run
// of the job is the baseline. Every fetch goes through the egress client, and a refusal says a fixed reason, never the host.
const uuid = z.uuid().transform((id) => id.toLowerCase());
const workspaceParams = z.strictObject({ workspace_id: uuid });
const feedParams = z.strictObject({ workspace_id: uuid, feed_id: uuid });
const BASE = "/api/v1/workspaces/{workspace_id}/rss-feeds";
const VIEW = { workspace: "workspace_id", permission: "posts.view" } as const;
const EDIT = { workspace: "workspace_id", permission: "posts.edit" } as const;
const EDIT_SPLIT = { ...EDIT, split: true } as const;
type IpHmac = (address: string) => Buffer;

export interface FeedRouteOptions {
  readonly feedFetch?: FeedFetch | undefined;
  readonly auth: { ipHmac: IpHmac };
}

const DEFAULT_CAP = 10;
const createBody = z.strictObject({
  url: z.string().min(1).max(2048),
  interval_minutes: z.number().int().min(15).max(1440).default(60),
  channel_ids: z.array(uuid).min(1).max(20),
  queue_id: uuid.nullable().default(null),
  daily_cap: z.number().int().min(1).max(50).default(DEFAULT_CAP),
  add_signature: z.boolean().default(false),
});
const changeBody = z
  .strictObject({
    expected_version: z.number().int().min(1),
    active: z.boolean().optional(),
    // Null turns the feed back to drafts.
    queue_id: uuid.nullable().optional(),
    daily_cap: z.number().int().min(1).max(50).optional(),
    add_signature: z.boolean().optional(),
  })
  .refine(
    ({ expected_version, ...changes }) => Object.values(changes).some((value) => value !== undefined),
    "nothing to change",
  );
type Change = z.infer<typeof changeBody>;

// A save fetches the feed and holds its body in memory for the whole read: four at a time, and a fifth is told to retry.
const takeSlot = inFlightLimit(4, "too many feeds are being read");

const FEEDS = `SELECT f.id, f.url, f.interval_minutes, f.active, f.pause_reason, f.failures, f.last_status,
    f.last_counts, f.last_fetched_at, f.next_fetch_at, f.version, f.created_at, f.queue_id, f.daily_cap,
    f.add_signature,
    coalesce((SELECT jsonb_agg(jsonb_build_object('id', c.id, 'name', coalesce(c.nickname, c.display_name)) ORDER BY c.id)
      FROM app.rss_feed_channels AS fc
      JOIN app.channels AS c ON c.workspace_id = fc.workspace_id AND c.id = fc.channel_id
      WHERE fc.workspace_id = f.workspace_id AND fc.feed_id = f.id), '[]') AS channels
  FROM app.rss_feeds AS f
  WHERE f.workspace_id = $1 AND ($2::uuid IS NULL OR f.id = $2::uuid)
  ORDER BY f.created_at, f.id LIMIT 20`;

async function readRows(tx: TenantTx, workspaceId: string, feedId: string | null) {
  return (await tx.query(FEEDS, [workspaceId, feedId])).rows;
}

async function readOne(tx: TenantTx, workspaceId: string, feedId: string) {
  const [row] = await readRows(tx, workspaceId, feedId);
  if (row === undefined) throw new Refusal("not_found", "feed row not visible");
  return row;
}

const audited = (
  tx: TenantTx,
  request: { c: Context<AppEnv>; ipHmac: IpHmac; address: string },
  action: AuditAction,
  id: string,
) =>
  tx.query("SELECT app.audit_insert($1, 'rss_feed', $2, $3, $4, '{}'::jsonb)", [
    action,
    id,
    request.c.get("requestId"),
    request.ipHmac(request.address),
  ]);

type SaveReason = FeedFailure | "http_not_allowed";
const refused = (reason: SaveReason) =>
  new Refusal("unprocessable_content", `feed refused: ${reason}`, { details: { reason } });

// What can be said about an address before any connection: it must be a web address with no credentials in it, and only
// https is read. The egress client then refuses every private, loopback, link-local and metadata address, redirects included.
function addressProblem(text: string): SaveReason | null {
  if (!URL.canParse(text)) return "address_not_allowed";
  const url = new URL(text);
  if (url.protocol === "http:") return "http_not_allowed";
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "") return "address_not_allowed";
  return null;
}

interface Create {
  c: Context<AppEnv>;
  scoped: Scoped;
  getFeed: FeedFetch;
  ipHmac: IpHmac;
  address: string;
  body: z.infer<typeof createBody>;
}

const MAX_FEEDS = 20;
const KEPT = `SELECT f.id, f.created_by, f.interval_minutes, f.queue_id, f.daily_cap, f.add_signature,
    coalesce((SELECT array_agg(fc.channel_id ORDER BY fc.channel_id) FROM app.rss_feed_channels AS fc
      WHERE fc.workspace_id = f.workspace_id AND fc.feed_id = f.id), '{}') AS channel_ids
  FROM app.rss_feeds AS f WHERE f.workspace_id = $1 AND f.url = $2`;

interface Kept extends Record<string, unknown> {
  id: string;
  created_by: string;
  interval_minutes: number;
  queue_id: string | null;
  daily_cap: number;
  add_signature: boolean;
  channel_ids: string[];
}

const sameSettings = (found: Kept, principal: string, body: z.infer<typeof createBody>) =>
  found.created_by === principal &&
  found.interval_minutes === body.interval_minutes &&
  found.queue_id === body.queue_id &&
  found.daily_cap === body.daily_cap &&
  found.add_signature === body.add_signature &&
  [...body.channel_ids].sort().join() === found.channel_ids.join();

// The queue is the workspace's and serves every channel of the feed; the definer checks both again.
async function checkQueue(tx: TenantTx, workspaceId: string, queueId: string, channelIds: readonly string[]) {
  const found = await tx.query<{ served: number }>(
    `SELECT (SELECT count(*)::int FROM app.queue_channels AS qc
        WHERE qc.workspace_id = q.workspace_id AND qc.queue_id = q.id AND qc.channel_id = ANY ($3::uuid[])) AS served
      FROM app.queues AS q WHERE q.workspace_id = $1 AND q.id = $2`,
    [workspaceId, queueId, channelIds],
  );
  if (found.rows[0] === undefined) throw new Refusal("not_found", "queue row not visible");
  if (found.rows[0].served !== new Set(channelIds).size) {
    throw new Refusal("unprocessable_content", "the queue does not serve a channel of the feed", {
      details: { reason: "channel_not_in_queue" },
    });
  }
}

// The checks that need the database and no outbound call, so a feed that would be refused is never read: the channels
// are the workspace's, the queue serves them, a feed already kept at this address is the same feed only when this member
// made it with the same settings (a retried save) and a refusal otherwise, and a workspace holds at most 20 feeds.
async function beforeFetch({ scoped, body }: Pick<Create, "scoped" | "body">) {
  return scoped(false, async (tx, scope) => {
    const channels = await tx.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM app.channels WHERE workspace_id = $1 AND id = ANY ($2::uuid[])",
      [scope.workspaceId, body.channel_ids],
    );
    if (channels.rows[0]?.n !== new Set(body.channel_ids).size) {
      throw new Refusal("not_found", "channel row not visible");
    }
    if (body.queue_id !== null) await checkQueue(tx, scope.workspaceId, body.queue_id, body.channel_ids);
    const kept = await tx.query<Kept>(KEPT, [scope.workspaceId, body.url]);
    const found = kept.rows[0];
    if (found !== undefined) {
      if (!sameSettings(found, scope.principalId, body)) {
        throw new Refusal("conflict", "a feed is already kept at this address", {
          details: { reason: "duplicate_address" },
        });
      }
      return readOne(tx, scope.workspaceId, found.id);
    }
    const count = await tx.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM app.rss_feeds WHERE workspace_id = $1",
      [scope.workspaceId],
    );
    if ((count.rows[0]?.n ?? 0) >= MAX_FEEDS) {
      throw new Refusal("too_many_requests", "a workspace holds at most 20 feeds", {
        details: { reason: "feed_cap" },
      });
    }
    return null;
  });
}

async function save({ c, scoped, getFeed, ipHmac, address, body }: Create) {
  const problem = addressProblem(body.url);
  if (problem !== null) throw refused(problem);
  const replay = await beforeFetch({ scoped, body });
  if (replay !== null) return replay;
  const release = takeSlot();
  try {
    const read = await readFeed(getFeed, body.url, { signal: c.req.raw.signal });
    if (read.kind !== "feed") throw refused(read.kind === "failed" ? read.reason : "fetch_failed");
  } finally {
    release();
  }
  return scoped(true, async (tx, scope) => {
    const made = await callDefiner<{ id: string }>(
      tx,
      "SELECT app.rss_feed_save($1, $2, $3, $4::uuid[], $5) AS id",
      [scope.workspaceId, body.url, body.interval_minutes, body.channel_ids, body.add_signature],
    );
    // A new feed is at version 1; one with no queue and the usual cap needs no second write.
    if (body.queue_id !== null || body.daily_cap !== DEFAULT_CAP) {
      await callDefiner(tx, SET_QUEUE, [scope.workspaceId, made.id, 1, body.queue_id, body.daily_cap, null]);
    }
    await audited(tx, { c, ipHmac, address }, "feed.created", made.id);
    return readOne(tx, scope.workspaceId, made.id);
  });
}

function registerCreate(app: App, options: FeedRouteOptions, getFeed: FeedFetch): void {
  defineRoute(app, {
    method: "post",
    path: BASE,
    policy: "session",
    access: EDIT_SPLIT,
    params: workspaceParams,
    body: createBody,
    status: 201,
    handler: async ({ c, scoped, body, clientAddress }) => {
      requireIdempotencyKey(c);
      // The first scoped call is the authorization: nothing is fetched for a caller who may not save a feed.
      await scoped(true, async () => undefined);
      return save({ c, scoped, getFeed, ipHmac: options.auth.ipHmac, address: clientAddress, body });
    },
  });
}

function registerRead(app: App): void {
  defineRoute(app, {
    method: "get",
    path: BASE,
    policy: "session",
    access: VIEW,
    params: workspaceParams,
    handler: async ({ tx, scope }) => {
      const rows = await readRows(tx, scope.workspaceId, null);
      const policy = await tx.query<{ active: boolean }>(
        "SELECT EXISTS (SELECT 1 FROM app.approval_policies WHERE workspace_id = $1 AND active) AS active",
        [scope.workspaceId],
      );
      const items = scope.permissions.has("posts.edit")
        ? rows
        : rows.map((row) => ({ ...row, url: withoutSecrets(String(row.url)) }));
      return { items, approval_policy: policy.rows[0]?.active === true };
    },
  });
}

// A feed address can carry a token in its query, so a reader who cannot edit sees only where it points.
function withoutSecrets(address: string): string {
  const parsed = URL.parse(address);
  return parsed === null ? "" : `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
}

function registerChange(app: App, ipHmac: IpHmac): void {
  defineRoute(app, {
    method: "patch",
    path: `${BASE}/{feed_id}`,
    policy: "session",
    access: EDIT,
    params: feedParams,
    body: changeBody,
    handler: async ({ c, tx, scope, params, body, clientAddress }) => {
      const request = { c, ipHmac, address: clientAddress };
      const feed = { workspaceId: scope.workspaceId, id: params.feed_id };
      let version = body.expected_version;
      if ([body.queue_id, body.daily_cap, body.add_signature].some((value) => value !== undefined)) {
        version = await setQueue(tx, feed, body);
        await audited(tx, request, "feed.updated", feed.id);
      }
      if (body.active !== undefined) {
        const sql = body.active
          ? "SELECT app.rss_feed_resume($1, $2, $3)"
          : "SELECT app.rss_feed_pause($1, $2, $3)";
        await callDefiner(tx, sql, [feed.workspaceId, feed.id, version]);
        await audited(tx, request, body.active ? "feed.resumed" : "feed.paused", feed.id);
      }
      return readOne(tx, feed.workspaceId, feed.id);
    },
  });
}

const SET_QUEUE = "SELECT app.rss_feed_queue_set($1, $2, $3, $4, $5, $6) AS version";

// What the body leaves out stays as it is.
async function setQueue(tx: TenantTx, feed: { workspaceId: string; id: string }, body: Change) {
  const held = await readOne(tx, feed.workspaceId, feed.id);
  const queue = body.queue_id === undefined ? held.queue_id : body.queue_id;
  const set = await callDefiner<{ version: number }>(tx, SET_QUEUE, [
    feed.workspaceId,
    feed.id,
    body.expected_version,
    queue,
    body.daily_cap ?? held.daily_cap,
    body.add_signature ?? null,
  ]);
  return set.version;
}

function registerDelete(app: App, ipHmac: IpHmac): void {
  defineRoute(app, {
    method: "delete",
    path: `${BASE}/{feed_id}`,
    policy: "session",
    access: EDIT,
    params: feedParams,
    handler: async ({ c, tx, scope, params, clientAddress }) => {
      await callDefiner(tx, "SELECT app.rss_feed_delete($1, $2)", [scope.workspaceId, params.feed_id]);
      await audited(tx, { c, ipHmac, address: clientAddress }, "feed.deleted", params.feed_id);
      return new Response(null, { status: 204 });
    },
  });
}

export function registerRss(app: App, options: FeedRouteOptions): void {
  if (options.feedFetch === undefined) return;
  registerRead(app);
  registerCreate(app, options, options.feedFetch);
  registerChange(app, options.auth.ipHmac);
  registerDelete(app, options.auth.ipHmac);
}
