import { createHash } from "node:crypto";
import { resolveVariables } from "@shoutory/core/content/variables";
import { type ChannelRef, cleanTitle, itemKey, normalizeLink, snapshotOfItem } from "@shoutory/core/rss/item";
import type { FeedItem } from "@shoutory/core/rss/parse";
import { nextRun } from "@shoutory/core/rss/schedule";
import { withSystem } from "@shoutory/db/context/system";
import type { AppPool } from "@shoutory/db/pool";
import { nameZoneOffsets } from "../context/named-offsets.js";
import { type FeedFailure, type FeedFetch, type FeedRead, readFeed } from "../feeds/read.js";
import type { Logger } from "../logging/logger.js";
import { type FeedProviders, holdOf, type QueueFacts, queuePlan } from "./rss-queue.js";

// Each minute the feeds that are due are claimed for two minutes (the claim commits before any fetch), read through the
// egress client and recorded under the feed row by the definers, which write nothing when the claim is no longer the feed's.
// Nothing here fetches an item's link or body: a new item becomes a draft, which the definer puts into the feed's queue
// when it has one.

const CLAIM_LIMIT = 10;
// Ten feeds in two groups of five, each read within 30 seconds, end well inside the two-minute lease.
const CONCURRENCY = 5;

export interface FeedJobDeps {
  readonly pool: AppPool;
  readonly logger: Logger;
  readonly getFeed: FeedFetch;
  readonly now: () => Date;
  /** The manifest digest of each provider the registry lists; a channel of another provider is left out of a draft. */
  readonly manifestDigests: Readonly<Record<string, string>>;
  /** What the items of a feed with a queue are checked against. */
  readonly providers: FeedProviders;
  readonly closing?: AbortSignal | undefined;
}

interface Claimed extends QueueFacts {
  id: string;
  workspace_id: string;
  url: string;
  etag: string | null;
  last_modified: string | null;
  interval_minutes: number;
  failures: number;
  first_run: boolean;
  claim_token: string;
  /** The workspace's variables by name, given only for a feed that adds signatures. */
  variables: Readonly<Record<string, string>>;
}

const CLAIM = "SELECT * FROM app.rss_feeds_claim($1)";
const RECORD = "SELECT * FROM app.record_feed_items($1, $2, $3, $4::jsonb)";
const FAILED = "SELECT app.rss_feed_failed($1, $2, $3, $4, $5::timestamptz)";

const emptyKey = (item: FeedItem) =>
  createHash("sha256")
    .update(`empty\n${item.guid ?? ""}`, "utf8")
    .digest();

interface Recorded {
  guid_hash: string;
  link: string | null;
  link_norm: string | null;
  snapshot: unknown;
  snapshot_hash: string | null;
  hold?: string | undefined;
}

// The title and the link go into the post; an item with neither has no content and is recorded as seen.
// A link that is not a web link, holds a control character or is too long once normal counts as no link.
function recordOf(
  item: FeedItem,
  channels: readonly ChannelRef[],
  { row, providers }: { row: Claimed; providers: FeedProviders },
): Recorded {
  const linkNorm = item.link === null ? null : normalizeLink(item.link);
  const link = linkNorm === null ? null : item.link;
  const key = itemKey({ ...item, link }) ?? emptyKey(item);
  const title = item.title === null ? null : cleanTitle(item.title);
  const hasContent = !row.first_run && channels.length > 0 && (title !== null || linkNorm !== null);
  const built = hasContent ? snapshotOfItem({ title, link: linkNorm }, channels) : null;
  const hold =
    built === null || row.queue_tz === null
      ? undefined
      : holdOf(built.snapshot.draft.variants, row.channels, providers);
  return {
    hold,
    guid_hash: key.toString("hex"),
    link,
    link_norm: linkNorm,
    snapshot: built?.snapshot ?? null,
    snapshot_hash: built?.hash.toString("hex") ?? null,
  };
}

function channelsOf(row: Claimed, digests: FeedJobDeps["manifestDigests"]): ChannelRef[] {
  return row.channels.flatMap((channel) => {
    const manifestDigest = Object.hasOwn(digests, channel.provider_id)
      ? digests[channel.provider_id]
      : undefined;
    if (manifestDigest === undefined) return [];
    const { signature, utm } = channel;
    const defaults = { signature: signature ? resolveVariables(signature, row.variables) : null, utm };
    return [{ id: channel.id, manifestDigest, defaults }];
  });
}

// The class of a failure is all that is logged: its message can hold a value of the feed.
const classOf = (error: unknown): string => {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string") return code;
  return error instanceof Error ? error.name : typeof error;
};

async function recordFailure(
  deps: FeedJobDeps,
  row: Claimed,
  reason: FeedFailure | "record_failed",
): Promise<void> {
  const after = nextRun(
    deps.now(),
    { failures: row.failures, interval: row.interval_minutes, ttl: null },
    { kind: "failure" },
  );
  await withSystem(deps.pool, "maintenance", (tx) =>
    tx.query(FAILED, [row.workspace_id, row.id, row.claim_token, reason, after.nextFetchAt.toISOString()]),
  );
  deps.logger.warn({ feed: row.id, reason, failures: after.failures }, "a feed could not be read");
}

async function recordRead(deps: FeedJobDeps, row: Claimed, read: Exclude<FeedRead, { kind: "failed" }>) {
  const feed = read.kind === "feed" ? read : null;
  const after = nextRun(
    deps.now(),
    { failures: row.failures, interval: row.interval_minutes, ttl: feed?.ttlMinutes ?? null },
    { kind: feed === null ? "not_modified" : "fetched" },
  );
  const channels = channelsOf(row, deps.manifestDigests);
  const { providers } = deps;
  const queued = queuePlan(row, providers, deps.now());
  const result = {
    ...queued,
    outcome: feed === null ? "not_modified" : "fetched",
    etag: feed?.etag ?? null,
    last_modified: feed?.lastModified ?? null,
    next_fetch_at: after.nextFetchAt.toISOString(),
    items: feed?.items.map((item) => recordOf(item, channels, { row, providers })) ?? [],
  };
  const done = await withSystem(deps.pool, "maintenance", async (tx) => {
    if (row.queue_tz !== null) await nameZoneOffsets(tx, row.queue_tz, queued.candidates ?? []);
    const made = await tx.query<{ created: number; failed: number }>(RECORD, [
      row.workspace_id,
      row.id,
      row.claim_token,
      JSON.stringify(result),
    ]);
    return made.rows[0];
  });
  if (done !== undefined && (done.created > 0 || done.failed > 0)) {
    deps.logger.info({ feed: row.id, created: done.created, failed: done.failed }, "a feed was read");
  }
}

async function readOne(deps: FeedJobDeps, row: Claimed): Promise<void> {
  const read = await readFeed(deps.getFeed, row.url, {
    validators: { etag: row.etag, lastModified: row.last_modified },
  });
  if (read.kind === "failed") return recordFailure(deps, row, read.reason);
  // A result that cannot be recorded would otherwise be read again at once, for ever: it ends as a failure of its own.
  try {
    await recordRead(deps, row, read);
  } catch (error) {
    deps.logger.error({ feed: row.id, errorClass: classOf(error) }, "a feed could not be recorded");
    await recordFailure(deps, row, "record_failed");
  }
}

export async function fetchDueFeeds(deps: FeedJobDeps): Promise<{ feeds: number }> {
  const due = await withSystem(
    deps.pool,
    "maintenance",
    async (tx) => (await tx.query<Claimed>(CLAIM, [CLAIM_LIMIT])).rows,
  );
  const failures: unknown[] = [];
  // A claimed feed a stop leaves unread is read on a later run.
  for (let start = 0; start < due.length && !deps.closing?.aborted; start += CONCURRENCY) {
    await Promise.all(
      due.slice(start, start + CONCURRENCY).map(async (row) => {
        try {
          await readOne(deps, row);
        } catch (error) {
          failures.push(error);
          deps.logger.error({ feed: row.id, errorClass: classOf(error) }, "a feed could not be read");
        }
      }),
    );
  }
  if (failures.length > 0) throw new AggregateError(failures, "some feeds could not be recorded");
  return { feeds: due.length };
}
